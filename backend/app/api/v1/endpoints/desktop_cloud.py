"""桌面版在线授权/OTA 客户端公开接口 + 共享模式数据同步。

调用方是桌面客户端（经本机后端代理），不使用站点 JWT：
- 激活：凭证是激活码
- 续期：凭证是上一次签发的许可文件（Ed25519 验签）
- 数据同步：凭证同样是许可文件（服务器据此识别是哪一台桌面端）
- 申请：返回一次性 apply_token 轮询结果
- 版本：完全公开
统一做轻量内存限流，防暴力猜码。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import secrets
import shutil
import threading
import time
import urllib.parse
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.services.desktop_license_service import (
    DesktopLicenseError,
    desktop_license_service,
    ensure_shadow_user,
)

router = APIRouter(tags=["桌面客户端在线接口"])

_rl_buckets: Dict[str, List[float]] = defaultdict(list)

# 服务端对外公布的「内网直连地址」（Tailscale）。握手时下发给客户端，
# 客户端探测通了就用它下载 OTA，绕开公网隧道。探测有开销，缓存结果。
_lan_url_cache: Dict[str, Any] = {"url": "", "checked_at": 0.0}


def _server_lan_url() -> str:
    """返回本服务器可用的内网直连 URL；未接入 Tailscale/无配置时为空。

    优先管理员显式配置的 NPT_SERVER_LAN_URL；否则尝试 `tailscale ip -4`
    取本机 tailnet IPv4。只在本机执行一次并缓存（Tailscale IP 基本稳定）。
    """
    explicit = (getattr(settings, "NPT_SERVER_LAN_URL", "") or "").strip().rstrip("/")
    if explicit.startswith(("http://", "https://")):
        return explicit
    now = time.monotonic()
    if now - _lan_url_cache["checked_at"] < 600 and _lan_url_cache["url"]:
        return _lan_url_cache["url"]
    url = ""
    try:
        import subprocess

        out = subprocess.run(
            ["tailscale", "ip", "-4"], capture_output=True, text=True, timeout=3
        )
        ip = (out.stdout or "").strip().splitlines()
        if out.returncode == 0 and ip:
            url = f"http://{ip[0].strip()}:{settings.PORT}"
    except Exception:  # noqa: BLE001 - 未装 tailscale / 超时都不影响正常握手
        url = ""
    _lan_url_cache.update(url=url, checked_at=now)
    return url


def _gbk_safe(message: str) -> str:
    return str(message).encode("gbk", "replace").decode("gbk")


def _rate_limit(key: str, limit: int = 20, window: int = 300) -> None:
    now = time.time()
    bucket = [t for t in _rl_buckets.get(key, []) if now - t < window]
    if len(bucket) >= limit:
        raise HTTPException(status_code=429, detail="请求过于频繁，请稍后再试")
    bucket.append(now)
    _rl_buckets[key] = bucket


def _client_ip(request: Request) -> str:
    # 生产经 Cloudflare Tunnel：CF-Connecting-IP 才是真实客户端 IP，
    # XFF 首段可能被伪造，优先取不可被客户端覆盖的头。
    cf = request.headers.get("cf-connecting-ip") or ""
    if cf.strip():
        return cf.strip()
    forwarded = request.headers.get("x-forwarded-for") or ""
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def _account_payload(db: Session, record) -> Optional[Dict[str, Any]]:
    """授权绑定的网页端账号载荷（含 effective_license_expiry）；未绑定返回 None。

    客户端心跳/续期拿到它才能把「用户管理」里的最新期限镜像回本机：离线登录
    进来的机器没有云端 session_jti，这条通道是它唯一能感知管理员改短期限的路径。
    """
    user = desktop_license_service._bound_user(db, record)
    if user is None:
        return None
    from app.services.auth_service import auth_service

    return auth_service.user_payload(user)


def _account_expired(db: Session, record) -> bool:
    """授权绑定账号在「用户管理」里是否已过期（管理员不受期限约束）。"""
    user = desktop_license_service._bound_user(db, record)
    if user is None or getattr(user, "is_admin", False):
        return False
    from app.services.auth_service import auth_service

    expiry = auth_service.effective_license_expiry(user)
    if expiry is None:
        return False
    if expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=timezone.utc)
    return expiry < datetime.now(timezone.utc)


def _payload_data(record, license_file: str, expire_date: str) -> Dict[str, Any]:
    return {
        "license_file": license_file,
        "license_id": record.id,
        "licensee": record.licensee_username,
        "organization": record.organization,
        "machine_code": record.machine_code,
        "lease_days": record.lease_days,
        "expire_date": expire_date,
        "remaining_days": desktop_license_service.remaining_days(expire_date),
    }


class ActivateRequest(BaseModel):
    activation_code: str
    machine_code: str
    client_version: Optional[str] = None
    hostname: Optional[str] = None


class RenewRequest(BaseModel):
    license_file: str
    machine_code: str
    client_version: Optional[str] = None


class ApplyRequest(BaseModel):
    machine_code: str
    applicant_name: str = Field(..., description="申请人/单位名称")
    organization: Optional[str] = None
    note: Optional[str] = None
    client_version: Optional[str] = None
    hostname: Optional[str] = None


class LoginRequest(BaseModel):
    """桌面端账号登录：与网页端同一套账号，共享模式直接放行、单机模式需授权。"""

    username: str
    password: str
    mode: str = Field(default="standalone", description="shared=共享模式 / standalone=单机模式")
    machine_code: str
    client_version: Optional[str] = None
    hostname: Optional[str] = None
    offline_logins: Optional[int] = Field(
        default=None, ge=1, le=1000, description="离线期间累计的登录次数（补报）"
    )


class LogoutRequest(BaseModel):
    """桌面端退出登录：结束服务器侧的会话记账。"""

    license_file: str
    machine_code: str
    session_jti: str = ""


class PollLoginRequest(BaseModel):
    """单机模式授权申请轮询：管理员批准后当场签许可。"""

    username: str
    machine_code: str


class SessionCheckRequest(BaseModel):
    """登录态校验：确认本次登录仍是该账号的最后一次登录。"""

    license_file: str
    machine_code: str
    session_jti: str
    # 客户端当前版本（心跳顺带上报：「桌面授权」页的「当前版本」列据此保持最新）
    client_version: str = ""


class RegisterRequest(BaseModel):
    """桌面端注册：规则与网页端注册一致（账号创建在服务器，注册不允许自封管理员）。"""

    username: str
    password: str
    confirm_password: str
    city: str
    operator: str


@router.post("/auth/login")
async def desktop_login(
    payload: LoginRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """桌面端账号登录（公开 + 限流，凭证是网页端用户名/密码）。"""
    _rate_limit(f"login:{_client_ip(request)}", limit=20, window=300)
    try:
        result, data = desktop_license_service.login(
            db,
            username=payload.username,
            password=payload.password,
            mode=payload.mode,
            machine_code=payload.machine_code,
            client_version=payload.client_version,
            hostname=payload.hostname,
        )
    except DesktopLicenseError as exc:
        raise HTTPException(status_code=exc.status_code, detail=_gbk_safe(exc.message))

    # 单机模式的登录态只属于本机：不写云端会话（也就不会与网页端/共享模式互踢），
    # 不广播上线（网页端因此不会弹上线气泡、不会响敲门声）。许可校验仍照常执行。
    # 共享模式沿用原来的会话记账与 presence 广播。
    standalone_login = payload.mode == "standalone"
    if result == "ok" and not standalone_login:
        try:
            from app.services.auth_service import auth_service

            user_id = int((data.get("user") or {}).get("id") or data.get("user_id") or 0)
            if user_id:
                jti = secrets.token_urlsafe(16)
                auth_service.record_session(db, user_id, jti, _client_ip(request), "desktop")
                auth_service.revoke_other_sessions(db, user_id, jti)
                data["session_jti"] = jti
        except Exception as exc:  # noqa: BLE001
            print(f"[DesktopCloud] 会话记账失败（不影响登录）：{exc}")

        # 上线提醒：桌面端上线同样广播给「除自身外的其他用户端」（气泡 + 敲门声）
        try:
            from app.services.presence_service import notify_user_online_from_payload

            notify_user_online_from_payload(
                data.get("user") or {}, client_type="desktop"
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[DesktopCloud] 上线广播失败（不影响登录）：{exc}")

    # 单机模式断网期间在本机登录的次数，联机时补报（不影响本次登录本身）
    if result == "ok" and payload.offline_logins:
        try:
            data["login_count"] = desktop_license_service.report_offline_logins(
                db, int(data.get("license_id") or 0), int(payload.offline_logins)
            )
        except DesktopLicenseError:
            pass  # 补报失败不阻断登录
    return {"success": True, "data": {"result": result, **data}}


@router.post("/auth/poll")
async def desktop_login_poll(
    payload: PollLoginRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """单机模式：轮询授权申请结果（approved 时直接返回许可）。"""
    _rate_limit(f"poll:{_client_ip(request)}", limit=120, window=300)
    try:
        result, data = desktop_license_service.poll_login(
            db, username=payload.username, machine_code=payload.machine_code
        )
    except DesktopLicenseError as exc:
        raise HTTPException(status_code=exc.status_code, detail=_gbk_safe(exc.message))
    return {"success": True, "data": {"result": result, **data}}




@router.post("/auth/session-check")
async def desktop_session_check(
    payload: SessionCheckRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """校验桌面端登录是否仍然有效（同一账号被其它端登录时返回 valid=False）。

    客户端周期性调用：一旦失效就本机登出，实现"网页端/桌面端不能同时在线"。
    网络不可达时返回 valid=True（不因断网把人踢下线）。

    这也是桌面端的心跳（默认每 60s 一次）：必须刷新 last_activity，否则用户
    空闲超过 5 分钟后会被「用户管理」的在线判定（5 分钟活跃窗口）误报为离线。

    valid=True 时一并返回账号当前信息（含权限位）：管理员在「用户管理 → 编辑」
    改了权限后，客户端心跳时即可同步到本机，保持桌面端与网页端权限一致。
    """
    from app.models.database import User, UserSession

    _rate_limit(f"session:{_client_ip(request)}", limit=120, window=300)
    try:
        record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    except HTTPException as exc:
        if exc.status_code in (400, 403, 404, 409):
            return {
                "success": True,
                "data": {
                    "valid": False,
                    "reason": _gbk_safe(str(exc.detail)),
                    "license_invalid": True,
                },
            }
        raise

    jti = (payload.session_jti or "").strip()
    if not jti:
        return {"success": True, "data": {"valid": False, "reason": "缺少会话标识，请重新登录"}}

    session = db.query(UserSession).filter(UserSession.token_jti == jti).first()
    if session is None or session.logout_time is not None:
        return {
            "success": True,
            "data": {"valid": False, "reason": "该账号已在其它设备登录，本机已退出登录"},
        }
    if record.user_id and session.user_id != record.user_id:
        return {"success": True, "data": {"valid": False, "reason": "会话与授权不匹配，请重新登录"}}

    # 心跳即活跃：刷新会话时间，供「用户管理」的桌面端在线状态判定
    session.last_activity = datetime.now(timezone.utc)
    # 顺带刷新客户端版本：OTA 升级后不必等下次登录，「桌面授权」页立即显示新版本。
    # 版本是「这台机器上装的桌面端」的属性：同机器可能有共享/单机两条记录，
    # 客户端只会报给当前使用的那条，因此按机器码镜像到全部记录（否则默认的
    # 单机视图会停在升级前的旧版本）
    desktop_license_service.mirror_client_version(db, record, payload.client_version)
    db.commit()

    # 心跳即在线：同步广播到服务器内存 presence，纠正云 WS 抖动被广播 offline
    # 导致「桌面在线、网页显示离线」。DB session 已是权威，这里只是即时校准。
    try:
        from app.services.websocket_manager import websocket_manager

        websocket_manager.notify_im_presence(
            {"user_id": session.user_id, "online": True})
    except Exception:  # noqa: BLE001 - presence 广播非关键，失败不影响会话有效性
        pass

    data: Dict[str, Any] = {"valid": True}
    user = db.query(User).filter(User.id == session.user_id).first()
    if user is not None:
        from app.services.auth_service import auth_service

        data["user"] = auth_service.user_payload(user)
    return {"success": True, "data": data}


@router.post("/auth/logout")
async def desktop_logout(
    payload: LogoutRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """桌面端退出登录（公开 + 限流）：结束本次登录占用的服务器会话。

    桌面端登录会在服务器建一条 client_type='desktop' 的会话，「用户管理」据此判定
    在线；本机退出若不通知服务器，心跳会一直刷新 last_activity，管理员就会看到
    「已退出却仍在线」。失败一律返回 ended=False，绝不影响本机登出。
    """
    from app.models.database import UserSession

    _rate_limit(f"session:{_client_ip(request)}", limit=120, window=300)
    try:
        record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    except HTTPException as exc:
        if exc.status_code in (400, 403, 404, 409):
            return {"success": True, "data": {"ended": False, "reason": _gbk_safe(str(exc.detail))}}
        raise

    jti = (payload.session_jti or "").strip()
    session = (
        db.query(UserSession).filter(UserSession.token_jti == jti).first() if jti else None
    )
    if session is None or session.logout_time is not None:
        return {"success": True, "data": {"ended": False, "reason": "会话不存在或已结束"}}
    if record.user_id and session.user_id != record.user_id:
        return {"success": True, "data": {"ended": False, "reason": "会话与授权不匹配"}}

    from app.services.auth_service import auth_service

    auth_service.end_session(db, jti)
    return {"success": True, "data": {"ended": True}}


@router.post("/auth/register")
async def desktop_register(
    payload: RegisterRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """桌面端注册（公开 + 限流）：与网页端注册同一套校验，注册后即可登录。"""
    from app.services.auth_service import auth_service
    from app.services.data_group import validate_group

    _rate_limit(f"register:{_client_ip(request)}", limit=10, window=300)

    username = (payload.username or "").strip()
    if len(username) < 3:
        raise HTTPException(status_code=400, detail="用户名长度至少3位")
    if len(payload.password or "") < 6:
        raise HTTPException(status_code=400, detail="密码长度至少6位")
    if payload.password != payload.confirm_password:
        raise HTTPException(status_code=400, detail="两次输入的密码不一致")
    group_error = validate_group(payload.city, payload.operator)
    if group_error:
        raise HTTPException(status_code=400, detail=_gbk_safe(group_error))

    user, error = auth_service.create_user(
        db=db,
        username=username,
        password=payload.password,
        is_admin=False,  # 安全：注册不允许自封管理员
        city=(payload.city or "").strip(),
        operator=(payload.operator or "").strip(),
    )
    if error:
        raise HTTPException(status_code=400, detail=_gbk_safe(error))
    return {"success": True, "data": {"username": user.username}, "message": "注册成功"}


@router.get("/config")
async def client_config() -> Dict[str, Any]:
    """客户端握手：激活模式/默认租约/更新渠道（公开，供客户端决定展示哪种激活方式）。"""
    return {
        "success": True,
        "data": {
            "activation_mode": (settings.NPT_DESKTOP_ACTIVATION_MODE or "precreate").lower(),
            "lease_days": int(settings.NPT_DESKTOP_LEASE_DAYS or 30),
            "channel": settings.NPT_DESKTOP_CHANNEL or "stable",
            "server_url": settings.NPT_SERVER_URL,
            # 内网直连地址（Tailscale）：客户端探测通了就用它下载 OTA，绕开公网隧道
            "lan_url": _server_lan_url(),
            "signing_configured": True,  # 私有实现细节不暴露；签发失败时激活接口会返回 503
        },
    }


@router.post("/license/activate")
async def activate_license(
    payload: ActivateRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    _rate_limit(f"activate:{_client_ip(request)}", limit=20, window=300)
    try:
        record, license_file, expire_date = desktop_license_service.activate(
            db,
            activation_code=payload.activation_code,
            machine_code=payload.machine_code,
            client_version=payload.client_version,
            hostname=payload.hostname,
        )
    except DesktopLicenseError as exc:
        raise HTTPException(status_code=exc.status_code, detail=_gbk_safe(exc.message))
    return {"success": True, "data": _payload_data(record, license_file, expire_date)}


@router.post("/license/check")
async def check_license(
    payload: RenewRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """只校验授权当前状态，不续期；供没有云端会话标识的本机登录心跳使用。"""
    _rate_limit(f"session:{_client_ip(request)}", limit=120, window=300)
    try:
        record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    except HTTPException as exc:
        if exc.status_code in (400, 403, 404, 409):
            return {
                "success": True,
                "data": {
                    "valid": False,
                    "reason": _gbk_safe(str(exc.detail)),
                    "license_invalid": True,
                },
            }
        raise
    # 机器许可有效不代表账号还有效：账号期限过期要和网页端一样拦住，
    # 否则离线登录进来的桌面端会一直显示可用
    if _account_expired(db, record):
        return {
            "success": True,
            "data": {
                "valid": False,
                "reason": "授权已过期，请联系管理员",
                "license_invalid": True,
                "user": _account_payload(db, record),
            },
        }
    data: Dict[str, Any] = {"valid": True}
    account = _account_payload(db, record)
    if account is not None:
        data["user"] = account
    return {"success": True, "data": data}


@router.post("/license/renew")
async def renew_license(
    payload: RenewRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    _rate_limit(f"renew:{_client_ip(request)}", limit=60, window=300)
    try:
        record, license_file, expire_date = desktop_license_service.renew(
            db,
            license_text=payload.license_file,
            machine_code=payload.machine_code,
            client_version=payload.client_version,
        )
    except DesktopLicenseError as exc:
        raise HTTPException(status_code=exc.status_code, detail=_gbk_safe(exc.message))
    data = _payload_data(record, license_file, expire_date)
    # 续期顺手带回账号期限/权限位：客户端据此把「用户管理」的真值镜像回本机
    account = _account_payload(db, record)
    if account is not None:
        data["user"] = account
    return {"success": True, "data": data}


@router.post("/license/apply")
async def apply_license(
    payload: ApplyRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    _rate_limit(f"apply:{_client_ip(request)}", limit=10, window=600)
    try:
        record = desktop_license_service.apply(
            db,
            machine_code=payload.machine_code,
            applicant_name=payload.applicant_name,
            organization=payload.organization,
            note=payload.note,
            client_version=payload.client_version,
            hostname=payload.hostname,
        )
    except DesktopLicenseError as exc:
        raise HTTPException(status_code=exc.status_code, detail=_gbk_safe(exc.message))
    return {
        "success": True,
        "data": {
            "request_id": record.id,
            "apply_token": record.request_token,
            "status": record.status,
            "activation_mode": settings.NPT_DESKTOP_ACTIVATION_MODE,
        },
    }


@router.get("/license/apply/{request_id}")
async def poll_apply(
    request_id: int,
    token: str = Query(...),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    try:
        result = desktop_license_service.poll(db, request_id, token)
    except DesktopLicenseError as exc:
        raise HTTPException(status_code=exc.status_code, detail=_gbk_safe(exc.message))
    return {"success": True, "data": result}


# ------------------------------------------------- 共享模式：数据同步（凭证=许可文件）
#
# 服务器是数据真源，桌面端保留本地全量镜像，按「数据集」粒度双向同步：
#   manifest → 比对修订号 → pull(下载整包) / push(上传整包) / 冲突提示
# 同一数据集并发编辑不合并行，采用「最后写入者胜 + 显式冲突」。

class SyncCredential(BaseModel):
    license_file: str = Field(..., description="本机 Ed25519 签名许可")
    machine_code: str = Field("", description="本机机器码")


class SessionRequest(SyncCredential):
    city: Optional[str] = None
    operator: Optional[str] = None


class ChangesRequest(SyncCredential):
    """组内数据变更监听（长轮询）。since 为空表示「只要当前指纹」。"""

    since: Optional[str] = None
    wait_seconds: int = Field(default=25, ge=0, le=60)


class _Group:
    """供 index_entry_visible 使用的轻量组对象。"""

    def __init__(self, city: Optional[str], operator: Optional[str]):
        self.city = city
        self.operator = operator


def _verify_license(license_file: str, machine_code: str, db: Session):
    """验签 → 定位授权记录。桌面端没有账号，这份签名许可就是它的身份。"""
    from app.models.database import DesktopLicense
    from app.services import desktop_signing
    from app.utils.machine_code import normalize_machine_code

    try:
        payload = desktop_signing.verify_license(license_file or "")
    except desktop_signing.LicenseInvalid as exc:
        raise HTTPException(status_code=400, detail=_gbk_safe(f"许可校验失败：{exc}"))

    license_id = payload.get("license_id")
    if not license_id:
        raise HTTPException(status_code=400, detail="该许可不支持数据共享，请重新在线激活")
    record = db.query(DesktopLicense).filter(DesktopLicense.id == int(license_id)).first()
    if record is None:
        raise HTTPException(status_code=404, detail="授权记录不存在，请联系管理员")
    if int(payload.get("credential_version") or 1) != int(record.credential_version or 1):
        raise HTTPException(
            status_code=403,
            detail="授权已禁用/解绑或激活码已重发，请在系统设置 → 桌面授权重新输入激活码",
        )
    if record.status == "disabled":
        raise HTTPException(status_code=403, detail="该授权已被禁用，请联系管理员")
    if record.status != "active" or not record.machine_code:
        raise HTTPException(status_code=403, detail="该授权已解绑或尚未激活，请重新激活")

    machine = normalize_machine_code(machine_code)
    stored = normalize_machine_code(record.machine_code)
    if not stored or stored != machine:
        raise HTTPException(status_code=409, detail="许可与机器码不匹配")
    return record, payload


def _license_group(record):
    """桌面端所属数据组；未绑定 → None（客户端须上报自己的组来绑定）。"""
    if record.city and record.operator:
        return record.city, record.operator
    return None


def _owner_user(db: Session, record):
    """同步上来数据的归属用户：优先用授权绑定的网页端账号，其次才是影子账号。

    共享模式登录时桌面端用的就是真实账号，数据也应归到该账号名下
    （老授权没有绑定账号时才退回影子账号 `desktop-{license_id}`）。
    """
    from app.models.database import User

    if record.user_id:
        user = db.query(User).filter(User.id == record.user_id).first()
        if user is not None:
            return user
    return ensure_shadow_user(db, record)


@router.post("/data/session")
async def data_session(
    payload: SessionRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """同步握手：验签 → 确定组 → 返回服务器时间与组是否锁定。

    授权记录未绑定组时，把客户端上报的组写进授权记录（管理员可在桌面授权页改/解绑）；
    已绑定则以服务器为准并回传 group_locked=True，客户端必须纠正本地组。
    """
    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)

    group = _license_group(record)
    group_locked = group is not None
    if group is None:
        city = (payload.city or "").strip()
        operator = (payload.operator or "").strip()
        from app.services.data_group import validate_group

        error = validate_group(city, operator)
        if error:
            raise HTTPException(
                status_code=400, detail=_gbk_safe(f"尚未指定数据组，请先在本机选择地市与运营商（{error}）")
            )
        record.city = city
        record.operator = operator
        db.commit()
        group = (city, operator)
    else:
        city, operator = group

    owner = _owner_user(db, record)
    db.commit()

    return {
        "success": True,
        "data": {
            "license_id": record.id,
            "licensee": record.licensee_username,
            "group": {"city": city, "operator": operator},
            "group_locked": group_locked,
            "shadow_user_id": owner.id if owner else None,
            "server_time": time.strftime("%Y-%m-%dT%H:%M:%S"),
        },
    }


def _parse_naive_iso(value: Any) -> Optional[datetime]:
    """解析本系统内部使用的 ISO 时间串（统一成无时区；失败返回 None）。"""
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", ""))
    except (TypeError, ValueError):
        return None
    return parsed.replace(tzinfo=None) if parsed.tzinfo else parsed


def _collect_manifest(city: str, operator: str) -> List[Dict[str, Any]]:
    """列出该组的数据集清单（含删除墓碑），并为无记录的数据集补建初始修订号。"""
    from app.services import dataset_revision_service as revs
    from app.services.data_group import index_entry_visible
    from app.services.data_service import data_service

    # 先清残余条目（空目录/导入失败残留）：它们列在网页端删不干净，
    # 下发到桌面端又会每次打包失败 → 永久「同步异常」
    data_service.prune_residual_entries()

    group = _Group(city, operator)
    entries = {}
    for data_id, entry in data_service.index.items():
        if index_entry_visible(entry, group):
            entries[data_id] = entry

    rev_map = revs.ensure(
        {did: {"city": e.get("city"), "operator": e.get("operator")} for did, e in entries.items()}
    )
    # 修订记录的写入时间（服务器时间轴）：客户端按"最后更新时间"选边时用
    rev_rows = {row.get("data_id"): row for row in revs.list_group(city, operator)}

    items: List[Dict[str, Any]] = []
    for data_id, entry in entries.items():
        meta = entry.get("metadata") or {}
        items.append({
            "data_id": data_id,
            "name": entry.get("name") or "",
            "type": entry.get("type") or "",
            "file_type": entry.get("fileType") or "",
            "size": entry.get("size") or 0,
            "status": entry.get("status") or "",
            "layer_count": meta.get("layerCount") or 0,
            "updated_at": entry.get("uploadDate") or "",
            "rev": rev_map.get(data_id, 0),
            # 最后一次服务器写入时间（修订号推进时间）：LWW 选边依据
            "server_updated_at": (rev_rows.get(data_id) or {}).get("updated_at") or "",
            "deleted": False,
        })

    # 墓碑：服务器上已删除、客户端本地还留着镜像的数据集
    for row in revs.list_group(city, operator):
        if row.get("deleted") and row.get("data_id") not in entries:
            items.append({
                "data_id": row["data_id"],
                "rev": row.get("rev") or 0,
                "server_updated_at": row.get("updated_at") or "",
                "deleted": True,
            })
    return items


@router.post("/data/manifest")
async def data_manifest(
    payload: SyncCredential,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """该桌面端所属组的数据集清单（含修订号，客户端据此判断谁需要同步）。"""
    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")
    return {
        "success": True,
        "data": {
            "group": {"city": group[0], "operator": group[1]},
            "items": _collect_manifest(group[0], group[1]),
            "server_time": time.strftime("%Y-%m-%dT%H:%M:%S"),
        },
    }


def _shared_tasks_fingerprint(city: str, operator: str) -> str:
    """组内共享任务历史的指纹：新增 / 删除 / 「已应用」标记变化都会改变它。

    任务历史不写 `dataset_revisions`，长轮询只盯数据集指纹时，同组另一端的
    删除/新任务/应用标记最长要等 `sync_loop` 的 1 分钟兜底轮询才同步
    （用户报"B 端过一会才同步"）。这里并进长轮询指纹，秒级唤醒另一端的同步。
    """
    from sqlalchemy import func

    from app.core.database import SessionLocal
    from app.models.database import TaskResult
    from app.services.task_manager import TaskManager

    db = SessionLocal()
    try:
        count, newest, applied = (
            db.query(
                func.count(TaskResult.task_id),
                func.max(TaskResult.created_at),
                func.sum(func.coalesce(TaskResult.is_applied, 0)),
            )
            .filter(
                TaskResult.task_type.in_(TaskManager.SHARED_TASK_TYPES),
                TaskResult.city == city,
                TaskResult.operator == operator,
            )
            .first()
        )
        return f"tasks:{int(count or 0)}:{newest or ''}:{int(applied or 0)}"
    except Exception:  # noqa: BLE001
        return "tasks:?"
    finally:
        db.close()


def _group_fingerprint(city: str, operator: str) -> str:
    """组内数据集指纹：任何新增 / 删除 / 修订号推进都会改变它。

    只查 dataset_revisions 与内存索引的可见条目（不打包、不清残余），可以高频调用。
    末尾附组内共享任务历史的指纹（任务的新增/删除/应用标记同样要即时唤醒同组桌面端）。
    """
    from app.services import dataset_revision_service as revs
    from app.services.data_group import index_entry_visible
    from app.services.data_service import data_service

    group = _Group(city, operator)
    entries = {
        data_id: {"city": e.get("city"), "operator": e.get("operator")}
        for data_id, e in data_service.index.items()
        if index_entry_visible(e, group)
    }
    rev_map = revs.ensure(entries)
    parts = [f"{data_id}:{rev_map.get(data_id, 0)}" for data_id in sorted(entries)]
    # 墓碑：服务器上已删、客户端本地可能还留着镜像的数据集
    for row in revs.list_group(city, operator):
        if row.get("deleted") and row.get("data_id") not in entries:
            parts.append(f"{row.get('data_id')}@del:{row.get('rev') or 0}")
    parts.append(_shared_tasks_fingerprint(city, operator))
    return hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()


@router.post("/data/changes")
async def data_changes(
    payload: ChangesRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """组内数据变更监听（长轮询）：指纹变化立刻返回，否则挂起至 wait_seconds。

    把「服务器 → 桌面端」从定时轮询改成即时推送：客户端带上自己已知的指纹，
    期间同组任何写入（上传 / 编辑 / 删除）都会让下一次比对命中并立即返回，
    客户端随即触发一次同步；无变化则到时返回，客户端重新挂起。

    注意：读完授权与组信息后立刻归还连接。连接池只有 15 个，多个桌面端各挂
    一个 25 秒长轮询就会把连接占满，网页端所有请求跟着排队超时。
    """
    from starlette.concurrency import run_in_threadpool

    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    group = _license_group(record)
    db.close()
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")

    since = (payload.since or "").strip()
    fingerprint = await run_in_threadpool(_group_fingerprint, group[0], group[1])
    if since and since != fingerprint:
        return {"success": True, "data": {"fingerprint": fingerprint, "changed": True}}

    deadline = time.time() + int(payload.wait_seconds or 0)
    while time.time() < deadline:
        await asyncio.sleep(2)
        fingerprint = await run_in_threadpool(_group_fingerprint, group[0], group[1])
        if fingerprint != since:
            break
    return {
        "success": True,
        "data": {
            "fingerprint": fingerprint,
            "changed": bool(since) and fingerprint != since,
        },
    }


class PresenceRequest(SyncCredential):
    """用户上线事件长轮询（桌面端中继用）。since=已收到的最大事件序号。"""

    since: int = Field(default=0, ge=0)
    wait_seconds: int = Field(default=25, ge=0, le=60)


@router.post("/presence/online")
async def presence_online(
    payload: PresenceRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """「有人上线」事件长轮询：桌面端拉回去后在本机 WS 广播一遍。

    桌面壳内的渲染进程只连本机后端（127.0.0.1），云端登录广播的 ``user_online``
    到不了那里 —— 表现为「网页端有人登录会响敲门声，桌面端完全没反应」。
    桌面端用本接口按游标补齐事件（无事件则挂起到 wait_seconds），再用本机
    WebSocketManager 广播，前端气泡 / 敲门声逻辑无需改动。

    注意：读完授权后立刻归还连接，理由同 /data/changes。
    """
    from app.services import presence_service

    _rate_limit(f"presence:{_client_ip(request)}", limit=120, window=300)
    _verify_license(payload.license_file, payload.machine_code, db)
    db.close()

    since = max(0, int(payload.since or 0))
    batch = presence_service.events_since(since)
    deadline = time.time() + int(payload.wait_seconds or 0)
    while not batch.get("events") and time.time() < deadline:
        await asyncio.sleep(1)
        batch = presence_service.events_since(since)
    return {"success": True, "data": batch}


@router.get("/data/dataset/{data_id}/package")
async def download_dataset_package(
    data_id: str,
    license_file: str = Query(...),
    machine_code: str = Query(default=""),
    request: Request = None,
    db: Session = Depends(get_db),
):
    """下载数据集整包（zip）。桌面端 pull 用；支持 Range 断点续传。"""
    from fastapi.responses import FileResponse, Response
    from starlette.concurrency import run_in_threadpool

    from app.services import dataset_revision_service as revs
    from app.services.desktop_dataset_packager import DatasetPackageError
    from app.services.data_group import index_entry_visible
    from app.services.data_service import data_service

    _rate_limit(f"pull:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(license_file, machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")

    entry = data_service.index.get(data_id)
    if entry is None:
        raise HTTPException(status_code=404, detail="数据集不存在")
    if not index_entry_visible(entry, _Group(group[0], group[1])):
        # 跨组访问一律 404，不泄露数据是否存在
        raise HTTPException(status_code=404, detail="数据集不存在")

    try:
        current = revs.get(data_id) or {}
        package = await run_in_threadpool(
            _cached_build_package, data_id, int(current.get("rev") or 0)
        )
    except DatasetPackageError as exc:
        raise HTTPException(status_code=400, detail=_gbk_safe(str(exc)))

    # 只回写内容摘要、不推进修订号：pull 是读操作，bump 会让同组其它客户端反复重拉
    current_rev = revs.set_sha(
        data_id, package["sha256"], city=group[0], operator=group[1]
    ) or 0

    zip_path = package["path"]
    file_size = package["size"]
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store, max-age=0",
        "Content-Disposition": f"attachment; filename*=UTF-8''{urllib.parse.quote(data_id)}.zip",
        "X-Dataset-Rev": str(current_rev),
    }

    range_header = request.headers.get("range") if request else None
    if range_header:
        import re as _re

        match = _re.match(r"bytes=(\d+)-(\d*)", range_header)
        if not match:
            return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{file_size}"})
        start = int(match.group(1))
        end = int(match.group(2)) if match.group(2) else file_size - 1
        if start >= file_size or end < start:
            return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{file_size}"})
        end = min(end, file_size - 1)

        def _read_range() -> bytes:
            with open(zip_path, "rb") as f:
                f.seek(start)
                return f.read(end - start + 1)

        data = await run_in_threadpool(_read_range)
        return Response(
            content=data,
            status_code=206,
            media_type="application/zip",
            headers={
                **headers,
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Content-Length": str(len(data)),
            },
        )

    return FileResponse(
        zip_path, media_type="application/zip", headers=headers
    )


# ---------------------------------------------------------------- 打包产物缓存

_pkg_cache_locks: Dict[str, threading.Lock] = {}
_pkg_cache_locks_guard = threading.Lock()


def _pkg_cache_dir() -> Path:
    d = Path(settings.DATA_DIR) / ".pkg-cache"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _pkg_cache_lock(data_id: str) -> threading.Lock:
    with _pkg_cache_locks_guard:
        lock = _pkg_cache_locks.get(data_id)
        if lock is None:
            lock = threading.Lock()
            _pkg_cache_locks[data_id] = lock
        return lock


def _pkg_cache_get(data_id: str, rev: int) -> Optional[Dict[str, Any]]:
    cache = _pkg_cache_dir()
    zip_path = cache / f"{data_id}-{rev}.zip"
    meta_path = cache / f"{data_id}-{rev}.json"
    if not (zip_path.is_file() and meta_path.is_file()):
        return None
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None
    meta["path"] = zip_path
    meta["size"] = zip_path.stat().st_size
    return meta


def _prune_pkg_cache(data_id: str, keep_zip: Path) -> None:
    """清掉该数据集旧 rev 的缓存；超出总容量时按修改时间淘汰最旧包。"""
    cache = _pkg_cache_dir()
    keep_meta = keep_zip.with_suffix(".json")
    with _pkg_cache_locks_guard:
        for f in cache.iterdir():
            if f.name.startswith(f"{data_id}-") and f not in (keep_zip, keep_meta):
                f.unlink(missing_ok=True)
        max_bytes = int(os.environ.get("NPT_PKG_CACHE_MAX_MB") or "2048") * 1024 * 1024
        zips = sorted(cache.glob("*.zip"), key=lambda p: p.stat().st_mtime)
        total = sum(p.stat().st_size for p in zips)
        for p in zips:
            if total <= max_bytes:
                break
            if p == keep_zip:
                continue
            total -= p.stat().st_size
            p.unlink(missing_ok=True)
            p.with_suffix(".json").unlink(missing_ok=True)


def _cached_build_package(data_id: str, rev: int) -> Dict[str, Any]:
    """按 (data_id, rev) 缓存打包产物：同组多端拉同一版本只打包一次，rev 变则失效重打。"""
    from app.services.desktop_dataset_packager import build_package

    with _pkg_cache_lock(data_id):
        cached = _pkg_cache_get(data_id, rev)
        if cached is not None:
            return cached
        package = build_package(data_id)
        cache = _pkg_cache_dir()
        target = cache / f"{data_id}-{rev}.zip"
        meta_path = cache / f"{data_id}-{rev}.json"
        src = Path(package["path"])
        try:
            try:
                os.replace(src, target)
            except OSError:
                shutil.copy2(src, target)
            meta = {
                "sha256": package.get("sha256"),
                "type": package.get("type"),
                "entry": package.get("entry"),
            }
            meta_path.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        finally:
            # 只清理 build_package 自己的临时根（固定 npt-pkg- 前缀），不误删外部目录
            if src.parent.name.startswith("npt-pkg-"):
                shutil.rmtree(src.parent, ignore_errors=True)
        _prune_pkg_cache(data_id, target)
        return {
            "path": target,
            "size": target.stat().st_size,
            "sha256": package.get("sha256"),
            "type": package.get("type"),
            "entry": package.get("entry"),
        }


@router.post("/data/dataset/{data_id}/package")
async def upload_dataset_package(
    data_id: str,
    license_file: str = Form(...),
    machine_code: str = Form(default=""),
    base_rev: Optional[int] = Form(default=None),
    changed_at: Optional[str] = Form(default=None),
    file: UploadFile = File(...),
    request: Request = None,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """上传数据集整包（push）。桌面端贡献数据给同组的其它桌面端与网页端用户。

    base_rev 为乐观锁：服务器当前修订号与之不符 → 409 冲突。
    冲突时按「最后更新时间」选边（LWW）：客户端可以携带本地改动的服务器时间轴
    时间戳 changed_at，只有晚于服务器最后一次写入才接受覆盖；否则 409，
    避免旧数据反向覆盖新数据（两端来回覆盖的乒乓）。
    """
    from starlette.concurrency import run_in_threadpool

    from app.services import dataset_revision_service as revs
    from app.services.desktop_dataset_packager import DatasetPackageError, install_package
    from app.services.data_group import index_entry_visible
    from app.services.data_service import data_service

    _rate_limit(f"push:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(license_file, machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")
    city, operator = group

    import tempfile

    tmp_path = Path(tempfile.gettempdir()) / f"npt-push-{data_id}-{int(time.time())}.zip"
    try:
        with tmp_path.open("wb") as out:
            while chunk := await file.read(1024 * 1024):
                out.write(chunk)
    finally:
        await file.close()

    try:
        existing = data_service.index.get(data_id)
        if existing is not None and not index_entry_visible(existing, _Group(city, operator)):
            raise HTTPException(status_code=403, detail="不能覆盖其它数据组的数据集")

        current = revs.get(data_id)
        current_rev = int((current or {}).get("rev") or 0)
        # 数据集已在服务器且客户端基线落后 → 冲突。
        # 无基线（base_rev=None）但服务器已有版本、且客户端声明了本地改动时间时，
        # 若声明的时间比服务器旧，同样按旧数据拒绝（防止旧副本反向覆盖新数据）。
        # 显式 force（不带 base_rev 也不带 changed_at，如用户手动"覆盖服务器"）保持原语义。
        base_mismatch = base_rev is not None and current_rev and current_rev != int(base_rev)
        stale_unbased = base_rev is None and current_rev > 0 and bool(changed_at)
        if base_mismatch or stale_unbased:
            client_time = _parse_naive_iso(changed_at)
            server_time = _parse_naive_iso((current or {}).get("updated_at"))
            lww_allows = bool(client_time and server_time and client_time > server_time)
            if not lww_allows:
                detail = (
                    f"服务器上的「{existing.get('name') if existing else data_id}」已被更新"
                    f"（本地基线 rev={base_rev if base_rev is not None else '无'}，服务器 rev={current_rev}），"
                    "请先拉取最新版本"
                )
                if changed_at:
                    detail += "；本机改动时间不晚于服务器更新时间"
                raise HTTPException(status_code=409, detail=_gbk_safe(detail))

        owner = _owner_user(db, record)
        db.commit()
        try:
            await run_in_threadpool(
                install_package,
                tmp_path,
                user_id=owner.id,
                city=city,
                operator=operator,
                username=record.licensee_username,
            )
        except DatasetPackageError as exc:
            raise HTTPException(status_code=400, detail=_gbk_safe(str(exc)))

        # 必须推进修订号：否则同组其它桌面端比对 rev 无变化，永远拉不到这次改动
        new_rev = revs.bump(
            data_id, updated_by=record.licensee_username,
            deleted=False,  # 重新推上来要清掉墓碑，否则服务器仍当它已删除
            city=city, operator=operator,
        )
        updated = revs.get(data_id) or {}
        return {
            "success": True,
            "data": {"data_id": data_id, "rev": int(new_rev or 0),
                     "updated_at": updated.get("updated_at")},
            "message": "已同步到服务器",
        }
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


@router.delete("/data/dataset/{data_id}")
async def delete_dataset(
    data_id: str,
    payload: SyncCredential,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """删除服务器上的数据集（客户端侧删除的传播）。"""
    from app.services.data_group import index_entry_visible
    from app.services.data_service import data_service

    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")

    entry = data_service.index.get(data_id)
    if entry is not None:
        if not index_entry_visible(entry, _Group(group[0], group[1])):
            raise HTTPException(status_code=404, detail="数据集不存在")
        data_service.delete_data(data_id, force=True)
    from app.services import dataset_revision_service as revs

    revs.bump(data_id, deleted=True, sha256="", city=group[0], operator=group[1])
    return {"success": True, "message": "已在服务器删除"}


# ---------------------------------------------------------------- 同组任务历史（共享）

class SharedTaskUpload(BaseModel):
    """桌面端上行任务（同组共享）：元数据 + 完整结果。"""

    license_file: str
    machine_code: str = ""
    task: Dict[str, Any]
    result: Optional[Dict[str, Any]] = None


@router.post("/data/tasks/manifest")
async def data_tasks_manifest(
    payload: SyncCredential,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """同组共享的任务历史清单（只含元数据，结果查看时按需拉取）。"""
    from app.services.task_manager import task_manager

    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")
    items = task_manager.list_shared_tasks(group[0], group[1])
    return {
        "success": True,
        "data": {
            "group": {"city": group[0], "operator": group[1]},
            "items": items,
            # 总数：清单有 LIMIT 截断，桌面端只有拿到完整清单才能安全地按清单删除本地镜像
            "total": task_manager.count_shared_tasks(group[0], group[1]),
        },
    }


@router.get("/data/tasks/{task_id}/result")
async def download_shared_task_result(
    task_id: str,
    license_file: str = Query(...),
    machine_code: str = Query(default=""),
    request: Request = None,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """组内任务结果（桌面端查看/导出时按需拉取，跨组一律 404）。"""
    from starlette.concurrency import run_in_threadpool

    from app.services.task_manager import task_manager

    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(license_file, machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")
    result = await run_in_threadpool(
        task_manager.get_shared_task_result, task_id, group[0], group[1]
    )
    if result is None:
        raise HTTPException(status_code=404, detail="任务结果不存在或不属于本组")
    return {"success": True, "data": {"task_id": task_id, "result": result}}


@router.post("/data/tasks/{task_id}")
async def upload_shared_task(
    task_id: str,
    payload: SharedTaskUpload,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """桌面端上行任务（新建或更新，同组共享；组以服务器授权记录为准）。"""
    from starlette.concurrency import run_in_threadpool

    from app.services.task_manager import task_manager

    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")

    task = dict(payload.task or {})
    task["task_id"] = task_id
    task["result"] = payload.result
    if not task.get("user_name"):
        task["user_name"] = record.username or record.licensee_username
    try:
        meta = await run_in_threadpool(
            task_manager.upsert_shared_task, task, city=group[0], operator=group[1]
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=_gbk_safe(str(exc)))
    return {"success": True, "data": meta}


@router.post("/data/tasks/{task_id}/delete")
async def delete_shared_task(
    task_id: str,
    payload: SyncCredential,
    request: Request,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """删除组内任务（桌面端删除的传播，幂等）。"""
    from starlette.concurrency import run_in_threadpool

    from app.services.task_manager import task_manager

    _rate_limit(f"sync:{_client_ip(request)}", limit=120, window=300)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    group = _license_group(record)
    if group is None:
        raise HTTPException(status_code=409, detail="尚未绑定数据组，请先调用 /data/session")
    removed = await run_in_threadpool(
        task_manager.delete_shared_task, task_id, group[0], group[1]
    )
    return {"success": True, "data": {"deleted": bool(removed)}}


# ---------------------------------------------------------------- OTA 版本

def _release_version_key(version: str) -> tuple:
    import re as _re

    key = []
    for part in _re.split(r"[.\-_+]", (version or "").strip()):
        key.append((0, int(part)) if part.isdigit() else (1, part))
    return tuple(key)


@router.get("/releases/latest")
async def latest_release(
    current: str = Query(default=""),
    channel: str = Query(default="stable"),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """返回指定渠道的最新桌面版（公开）。update_available 由服务端按版本比较给出。"""
    from app.models.database import DesktopRelease

    from pathlib import Path

    channel = (channel or "stable").strip() or "stable"
    record = (
        db.query(DesktopRelease)
        .filter(DesktopRelease.channel == channel, DesktopRelease.is_latest == True)  # noqa: E712
        .order_by(DesktopRelease.id.desc())
        .first()
    )
    # 文件已被删掉/迁移（目录手工清理）时不能返回它：客户端下载会 404，
    # 回退到同渠道里文件仍在的最高版本
    if record is not None and not (record.file_path and Path(record.file_path).is_file()):
        record = None
    if record is None:
        candidates = (
            db.query(DesktopRelease)
            .filter(DesktopRelease.channel == channel)
            .order_by(DesktopRelease.id.desc())
            .all()
        )
        usable = [r for r in candidates if r.file_path and Path(r.file_path).is_file()]
        record = max(usable, key=lambda r: _release_version_key(r.version)) if usable else None
    if record is None:
        return {"success": True, "data": None}

    # 客户端没上报当前版本时不能默认「有更新」：会把手装了更高版本的客户端
    # 反向推送一个更旧的安装包（用户看到"更新版本比当前还低"）。
    update_available = False
    if current:
        update_available = _release_version_key(record.version) > _release_version_key(current)

    return {
        "success": True,
        "data": {
            "id": record.id,
            "version": record.version,
            "channel": record.channel,
            "file_size": record.file_size,
            "file_size_display": (
                f"{record.file_size / (1024 * 1024):.1f} MB" if record.file_size else "未知"
            ),
            "sha256": record.sha256,
            "release_notes": record.release_notes,
            "published_at": record.created_at,
            "update_available": update_available,
            "download_url": f"/api/v1/desktop-cloud/releases/download/{record.id}",
            # 内网直连地址（Tailscale）：客户端探测通后改用它下载，绕开公网隧道
            "lan_url": _server_lan_url(),
        },
    }


@router.get("/releases/download/{release_id}")
async def download_release(
    release_id: int,
    request: Request,
    db: Session = Depends(get_db),
):
    """安装包下载：支持 Range（客户端断点续传），仅完整 GET 计数。"""
    import re as _re
    from pathlib import Path

    from fastapi.responses import FileResponse, Response, StreamingResponse
    from starlette.concurrency import run_in_threadpool

    from app.models.database import DesktopRelease

    record = db.query(DesktopRelease).filter(DesktopRelease.id == release_id).first()
    if record is None:
        raise HTTPException(status_code=404, detail="版本不存在")
    path = Path(record.file_path)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="安装包文件不存在")

    file_size = path.stat().st_size
    range_header = request.headers.get("range")
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store, max-age=0",
        "Content-Disposition": f"attachment; filename*=UTF-8''{urllib.parse.quote(record.filename)}",
    }

    if request.method == "GET" and not range_header:
        record.download_count = (record.download_count or 0) + 1
        db.commit()
        return FileResponse(path, media_type="application/octet-stream", headers=headers)

    if range_header:
        match = _re.match(r"bytes=(\d+)-(\d*)", range_header)
        if not match:
            return Response(
                status_code=416, headers={**headers, "Content-Range": f"bytes */{file_size}"}
            )
        start = int(match.group(1))
        end = int(match.group(2)) if match.group(2) else file_size - 1
        if start >= file_size or end < start:
            return Response(
                status_code=416, headers={**headers, "Content-Range": f"bytes */{file_size}"}
            )
        end = min(end, file_size - 1)

        # 分块流式返回：安装包约 320MB，整段读进内存会让每次续传先等上十几秒
        # （首字节迟迟不到）并占掉数百 MB 常驻内存（生产 MemoryMax=2G）
        chunk_size = 1024 * 1024

        async def _iter_range():
            handle = await run_in_threadpool(path.open, "rb")
            try:
                await run_in_threadpool(handle.seek, start)
                remaining = end - start + 1
                while remaining > 0:
                    data = await run_in_threadpool(handle.read, min(chunk_size, remaining))
                    if not data:
                        break
                    remaining -= len(data)
                    yield data
            finally:
                await run_in_threadpool(handle.close)

        return StreamingResponse(
            _iter_range(),
            status_code=206,
            media_type="application/octet-stream",
            headers={
                **headers,
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Content-Length": str(end - start + 1),
            },
        )

    return FileResponse(path, media_type="application/octet-stream", headers=headers)


# ------------------------------------------------- 协作沟通（IM）relay
#
# 桌面共享模式的前端只连本机后端，IM 请求由 im_desktop_proxy 转发到这里。
# 凭证仍是签名许可 + 机器码（body 字段，不是自定义头），身份一律从许可
# 绑定的网页账号解析，忽略客户端自报 user_id；只接受 im_ops 白名单操作。

class ImRelayRequest(SyncCredential):
    op: str = Field(..., max_length=64)
    args: Dict[str, Any] = Field(default_factory=dict)


def _relay_user_id(db: Session, record) -> int:
    from app.models.database import User

    uid = getattr(record, "user_id", None)
    if uid:
        user = db.query(User).filter(
            User.id == int(uid), User.is_active == True  # noqa: E712
        ).first()
        if user is not None:
            return int(user.id)
    username = getattr(record, "username", None)
    if username:
        user = db.query(User).filter(
            User.username == username, User.is_active == True  # noqa: E712
        ).first()
        if user is not None:
            return int(user.id)
    raise HTTPException(status_code=403, detail="IM_RELAY_NO_USER")


# 桌面 IM relay 即活跃证明；分钟级节流，避免 1.5s 轮询反复写库和广播 presence
_relay_activity_writes: Dict[int, datetime] = {}


def _touch_relay_session_activity(db: Session, user_id: int) -> None:
    """保持桌面会话活跃，否则通讯录按 5 分钟窗口把已登录的桌面端判为离线。

    离线登录 / 重启恢复 token 时本机可能没有 session_jti，session_guard_loop
    不会刷新云端会话；IM relay 通讯录轮询（20s）是最稳定的兜底心跳。
    """
    from app.models.database import UserSession

    now = datetime.now(timezone.utc)
    last = _relay_activity_writes.get(user_id)
    if last is not None and (now - last).total_seconds() < 60:
        return
    updated = db.query(UserSession).filter(
        UserSession.user_id == user_id,
        UserSession.logout_time.is_(None),
        UserSession.client_type == "desktop",
    ).update({UserSession.last_activity: now}, synchronize_session=False)
    # 零命中 UPDATE 同样会开启写事务并持有 SQLite 写锁（WAL 下亦然），必须立刻结束，
    # 否则长 relay 操作（如 build_report 独立会话提交）会等待本会话的锁直到 busy timeout。
    db.commit()
    _relay_activity_writes[user_id] = now
    if updated:
        try:
            from app.services.websocket_manager import websocket_manager

            websocket_manager.notify_im_presence({"user_id": user_id, "online": True})
        except Exception:  # noqa: BLE001 - presence 广播失败不影响 relay 业务
            pass


@router.post("/im/relay")
def im_relay(payload: ImRelayRequest, request: Request,
             db: Session = Depends(get_db)):
    """桌面共享模式 IM 操作中继：验签 → 解析真实用户 → 执行白名单 op。"""
    # 桌面端会话列表 1.5s 轮询（约 40 次/分钟/客户端），同一公网出口下多台桌面端
    # 叠加时旧阈值 180 次/分钟会把读请求打回 429，导致未读红点丢失；仍保留限流防滥用。
    client_ip = _client_ip(request)
    # 同一公网出口多台桌面端共享一个 IP 限流桶会互相挤掉：机器码纳入 key 让每台
    # 桌面端独立配额；再保留一个按 IP 的总量阈值，防止伪造机器码绕过限流。
    machine = str(payload.machine_code or "")[:64]
    _rate_limit(f"im-relay:{client_ip}:{machine}", limit=600, window=60)
    _rate_limit(f"im-relay-ip:{client_ip}", limit=1800, window=60)
    record, _ = _verify_license(payload.license_file, payload.machine_code, db)
    user_id = _relay_user_id(db, record)
    _touch_relay_session_activity(db, user_id)
    from app.services import im_ops

    data = im_ops.run_local_op(db, user_id, payload.op, payload.args)
    return {"success": True, "data": data}
