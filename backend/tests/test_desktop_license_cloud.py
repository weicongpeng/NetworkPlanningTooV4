"""桌面版在线授权（服务端）单元测试：激活码生命周期 / 绑定换机 / 续期 / 禁用 / 申请批准。"""
from __future__ import annotations

import base64
import json
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.database import get_db
from app.core.security import get_current_admin_user
from app.models.database import Base

MACHINE_A = "AAAA-BBBB-CCCC-DDDD"
MACHINE_B = "1111-2222-3333-4444"


@pytest.fixture(autouse=True)
def _reset_rate_limit():
    """限流桶是模块级字典，跨用例累计会把后续用例顶到 429。"""
    from app.api.v1.endpoints import desktop_cloud

    desktop_cloud._rl_buckets.clear()
    yield
    desktop_cloud._rl_buckets.clear()


@pytest.fixture()
def cloud_env(tmp_path, monkeypatch):
    """临时 SQLite + 临时 Ed25519 密钥对 + 最小 FastAPI 应用。"""
    from app.api.v1.endpoints import desktop_cloud, desktop_licenses
    from app.core.config import settings

    private_key = Ed25519PrivateKey.generate()
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode()
    public_hex = (
        private_key.public_key()
        .public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        .hex()
    )

    monkeypatch.setenv("NPT_LICENSE_PRIVATE_KEY", private_pem)
    monkeypatch.setenv("NPT_LICENSE_PUBLIC_KEY_HEX", public_hex)
    monkeypatch.setattr(settings, "NPT_DESKTOP_ACTIVATION_MODE", "precreate")
    monkeypatch.setattr(settings, "NPT_DESKTOP_LEASE_DAYS", 30)

    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(bind=engine)
    TestingSession = sessionmaker(bind=engine, autoflush=False, autocommit=False)

    def override_db():
        db = TestingSession()
        try:
            yield db
        finally:
            db.close()

    app = FastAPI()
    app.include_router(desktop_cloud.router, prefix="/api/v1/desktop-cloud")
    app.include_router(desktop_licenses.router, prefix="/api/v1/desktop-licenses")
    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_admin_user] = lambda: SimpleNamespace(
        username="admin", is_admin=True
    )

    client = TestClient(app)
    yield SimpleNamespace(
        client=client,
        session_factory=TestingSession,
        private_key=private_key,
        public_hex=public_hex,
        settings=settings,
        monkeypatch=monkeypatch,
    )


def _create(client, name="张三", lease_days=30) -> dict:
    resp = client.post(
        "/api/v1/desktop-licenses",
        json={"licensee_username": name, "organization": "某市网优中心", "lease_days": lease_days},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]


def _activate(client, code, machine=MACHINE_A) -> dict:
    return client.post(
        "/api/v1/desktop-cloud/license/activate",
        json={"activation_code": code, "machine_code": machine, "hostname": "PC-01"},
    )


def _license_payload(cloud_env, license_file: str) -> dict:
    from app.services.desktop_signing import verify_license

    return verify_license(license_file)


def test_create_and_activate(cloud_env):
    record = _create(cloud_env.client)
    assert record["activation_code"].startswith("NPT-")
    assert len(record["activation_code"]) == len("NPT-XXXX-XXXX-XXXX-XXXX")
    assert record["status"] == "issued"

    resp = _activate(cloud_env.client, record["activation_code"])
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["machine_code"] == MACHINE_A
    assert data["lease_days"] == 30
    assert 29 <= data["remaining_days"] <= 30

    payload = _license_payload(cloud_env, data["license_file"])
    assert payload["license_id"] == record["id"]
    assert payload["subject"] == "张三"
    assert payload["machine_code"] == MACHINE_A
    assert payload["issued_via"] == "online"
    expire = datetime.strptime(payload["expire_date"], "%Y-%m-%d").date()
    assert 29 <= (expire - date.today()).days <= 31

    # 激活码输入容错：小写 + 无分隔符
    resp2 = _activate(cloud_env.client, record["activation_code"].replace("-", "").lower())
    assert resp2.status_code == 200


def test_activation_code_invalid_and_format(cloud_env):
    resp = _activate(cloud_env.client, "NPT-XXXX-XXXX-XXXX-XXXX")
    assert resp.status_code == 404
    resp = _activate(cloud_env.client, "not-a-code")
    assert resp.status_code == 400


def test_machine_mismatch_conflicts(cloud_env):
    record = _create(cloud_env.client)
    assert _activate(cloud_env.client, record["activation_code"]).status_code == 200
    resp = _activate(cloud_env.client, record["activation_code"], machine=MACHINE_B)
    assert resp.status_code == 409


def test_renew_extends_and_tamper_rejected(cloud_env):
    record = _create(cloud_env.client)
    license_file = _activate(cloud_env.client, record["activation_code"]).json()["data"]["license_file"]

    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": license_file, "machine_code": MACHINE_A},
    )
    assert resp.status_code == 200, resp.text
    renewed = resp.json()["data"]
    assert renewed["license_file"] != license_file
    old_payload = _license_payload(cloud_env, license_file)
    new_payload = _license_payload(cloud_env, renewed["license_file"])
    assert new_payload["expire_date"] >= old_payload["expire_date"]
    assert new_payload["renew_count"] == 1

    # 管理端可见续期次数
    listing = cloud_env.client.get("/api/v1/desktop-licenses").json()["data"]
    assert listing["items"][0]["renewal_count"] == 1

    # 篡改：改 payload 但保留旧签名
    package = json.loads(base64.b64decode(license_file))
    package["payload"]["expire_date"] = "2099-01-01"
    tampered = base64.b64encode(json.dumps(package).encode()).decode()
    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": tampered, "machine_code": MACHINE_A},
    )
    assert resp.status_code == 400

    # 离线许可（无 license_id）不能在线续期
    from app.services.desktop_signing import sign_license

    offline = sign_license(
        {"v": 1, "machine_code": MACHINE_A, "expire_date": "2099-01-01", "licensee": "离线"}
    )
    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": offline, "machine_code": MACHINE_A},
    )
    assert resp.status_code == 400


def test_update_lease_refreshes_expire_date(cloud_env):
    """编辑租约后到期日期立即按新租约重算（列表不再停留在旧值）。"""
    record = _create(cloud_env.client, lease_days=30)
    activated = _activate(cloud_env.client, record["activation_code"]).json()["data"]
    old_expire = datetime.strptime(activated["expire_date"], "%Y-%m-%d").date()
    assert 29 <= (old_expire - date.today()).days <= 31

    resp = cloud_env.client.put(
        f"/api/v1/desktop-licenses/{record['id']}", json={"lease_days": 90}
    )
    assert resp.status_code == 200, resp.text
    updated = resp.json()["data"]
    assert updated["lease_days"] == 90
    new_expire = datetime.strptime(updated["expire_date"], "%Y-%m-%d").date()
    assert 89 <= (new_expire - date.today()).days <= 91

    # 租约不变（只改备注）不应重签到未来：把库里的到期日改成过去值验证不被覆盖
    from app.models.database import DesktopLicense

    db = cloud_env.session_factory()
    try:
        row = db.query(DesktopLicense).filter(DesktopLicense.id == record["id"]).first()
        row.expire_date = "2000-01-01"
        db.commit()
    finally:
        db.close()
    resp = cloud_env.client.put(
        f"/api/v1/desktop-licenses/{record['id']}",
        json={"lease_days": 90, "note": "只改备注"},
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["expire_date"] == "2000-01-01"


def test_disabled_license_stays_visible_when_sibling_is_active(cloud_env):
    """同账号同机器有 active 兄弟行时，禁用行仍须出现在管理列表并可启用。"""
    from app.models.database import DesktopLicense
    from app.services.desktop_license_service import desktop_license_service

    now = datetime.now(timezone.utc).isoformat()
    with cloud_env.session_factory() as db:
        active = DesktopLicense(licensee_username="k20", username="k20",
                                machine_code=MACHINE_A, mode="shared", status="active",
                                created_at=now, activated_at=now)
        disabled = DesktopLicense(licensee_username="k20", username="k20",
                                  machine_code=MACHINE_A, mode="standalone",
                                  status="disabled", disabled_at=now,
                                  review_note="该授权已被管理员禁用，请联系管理员重新启用",
                                  created_at=now)
        db.add_all([active, disabled])
        db.commit()
        _, rows = desktop_license_service.list_licenses(db, 1, 20)
        assert {row.status for row in rows} == {"active", "disabled"}

        disabled_row = next(row for row in rows if row.status == "disabled")
        desktop_license_service.enable(db, disabled_row.id)
        assert disabled_row.review_note is None


def test_disable_blocks_activate_and_renew(cloud_env):
    record = _create(cloud_env.client)
    license_file = _activate(cloud_env.client, record["activation_code"]).json()["data"]["license_file"]

    assert (
        cloud_env.client.post(f"/api/v1/desktop-licenses/{record['id']}/disable").status_code == 200
    )
    resp = _activate(cloud_env.client, record["activation_code"])
    assert resp.status_code == 403
    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": license_file, "machine_code": MACHINE_A},
    )
    assert resp.status_code == 403

    # 恢复后旧许可依旧无效（禁用已轮换凭证），必须用激活码重新激活拿新许可
    assert cloud_env.client.post(f"/api/v1/desktop-licenses/{record['id']}/enable").status_code == 200
    denied = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": license_file, "machine_code": MACHINE_A},
    )
    assert denied.status_code == 403
    reissued = _activate(cloud_env.client, record["activation_code"])
    assert reissued.status_code == 200
    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": reissued.json()["data"]["license_file"], "machine_code": MACHINE_A},
    )
    assert resp.status_code == 200


def test_unbind_allows_new_machine(cloud_env):
    record = _create(cloud_env.client)
    activated = _activate(cloud_env.client, record["activation_code"])
    assert activated.status_code == 200
    old_license = activated.json()["data"]["license_file"]
    assert (
        cloud_env.client.post(f"/api/v1/desktop-licenses/{record['id']}/unbind").status_code == 200
    )

    # 旧机器持有的签名许可必须随解绑失效，续期不得把它悄悄绑回原机器。
    denied = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": old_license, "machine_code": MACHINE_A},
    )
    assert denied.status_code == 403
    assert "解绑" in denied.json()["detail"]

    resp = _activate(cloud_env.client, record["activation_code"], machine=MACHINE_B)
    assert resp.status_code == 200
    assert resp.json()["data"]["machine_code"] == MACHINE_B


def test_regenerate_code_and_delete(cloud_env):
    record = _create(cloud_env.client)
    resp = cloud_env.client.post(f"/api/v1/desktop-licenses/{record['id']}/regenerate-code")
    assert resp.status_code == 200
    new_code = resp.json()["data"]["activation_code"]
    assert new_code != record["activation_code"]
    assert _activate(cloud_env.client, record["activation_code"]).status_code == 404
    assert _activate(cloud_env.client, new_code).status_code == 200

    assert cloud_env.client.delete(f"/api/v1/desktop-licenses/{record['id']}").status_code == 200
    resp = cloud_env.client.get("/api/v1/desktop-licenses")
    assert resp.json()["data"]["total"] == 0


def test_regenerate_code_invalidates_existing_license(cloud_env):
    """重发激活码即轮换凭证：对端旧 .nptlic 不能再续期/校验，必须重新输入新码激活。"""
    record = _create(cloud_env.client)
    old = _activate(cloud_env.client, record["activation_code"])
    assert old.status_code == 200
    old_license = old.json()["data"]["license_file"]

    resp = cloud_env.client.post(f"/api/v1/desktop-licenses/{record['id']}/regenerate-code")
    assert resp.status_code == 200
    new_code = resp.json()["data"]["activation_code"]

    denied = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": old_license, "machine_code": MACHINE_A},
    )
    assert denied.status_code == 403
    assert "激活码" in denied.json()["detail"]

    checked = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/check",
        json={"license_file": old_license, "machine_code": MACHINE_A},
    )
    assert checked.json()["data"]["valid"] is False
    assert "激活码" in checked.json()["data"]["reason"]

    new = _activate(cloud_env.client, new_code)
    assert new.status_code == 200
    checked = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/check",
        json={"license_file": new.json()["data"]["license_file"], "machine_code": MACHINE_A},
    )
    assert checked.json()["data"]["valid"] is True


def test_approve_flow(cloud_env):
    cloud_env.monkeypatch.setattr(cloud_env.settings, "NPT_DESKTOP_ACTIVATION_MODE", "approve")
    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/apply",
        json={"machine_code": MACHINE_A, "applicant_name": "李四", "organization": "某单位"},
    )
    assert resp.status_code == 200, resp.text
    request = resp.json()["data"]
    assert request["status"] == "pending"

    # 待批准时用申请接口是幂等的
    again = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/apply",
        json={"machine_code": MACHINE_A, "applicant_name": "李四"},
    )
    assert again.json()["data"]["request_id"] == request["request_id"]

    poll = cloud_env.client.get(
        f"/api/v1/desktop-cloud/license/apply/{request['request_id']}",
        params={"token": request["apply_token"]},
    )
    assert poll.json()["data"]["status"] == "pending"

    approve = cloud_env.client.post(f"/api/v1/desktop-licenses/{request['request_id']}/approve", json={})
    assert approve.status_code == 200, approve.text
    code = approve.json()["data"]["activation_code"]

    poll = cloud_env.client.get(
        f"/api/v1/desktop-cloud/license/apply/{request['request_id']}",
        params={"token": request["apply_token"]},
    )
    assert poll.json()["data"]["status"] == "issued"
    assert poll.json()["data"]["activation_code"] == code
    assert _activate(cloud_env.client, code).status_code == 200

    # 错误 token 不能读取
    bad = cloud_env.client.get(
        f"/api/v1/desktop-cloud/license/apply/{request['request_id']}", params={"token": "bad"}
    )
    assert bad.status_code == 404


def test_apply_rejected_when_precreate(cloud_env):
    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/apply",
        json={"machine_code": MACHINE_A, "applicant_name": "王五"},
    )
    assert resp.status_code == 403


def test_signing_not_configured(cloud_env, monkeypatch):
    record = _create(cloud_env.client)
    monkeypatch.delenv("NPT_LICENSE_PRIVATE_KEY", raising=False)
    from app.core.config import settings

    monkeypatch.setattr(settings, "NPT_LICENSE_PRIVATE_KEY", "")
    # 防止误读真实服务器私钥文件
    monkeypatch.setattr(settings, "LICENSE_DIR", settings.LICENSE_DIR / "__not_exists__")

    resp = _activate(cloud_env.client, record["activation_code"])
    assert resp.status_code == 503
    # 管理端列表仍可用（不影响其它接口）
    assert cloud_env.client.get("/api/v1/desktop-licenses").status_code == 200


def test_renew_requires_matching_machine(cloud_env):
    record = _create(cloud_env.client)
    license_file = _activate(cloud_env.client, record["activation_code"]).json()["data"]["license_file"]
    resp = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": license_file, "machine_code": MACHINE_B},
    )
    assert resp.status_code == 409


def test_logout_ends_desktop_session(cloud_env):
    """桌面端退出必须结束服务器会话，否则「用户管理」一直显示在线。"""
    from app.models.database import UserSession
    from app.services.auth_service import auth_service

    client = cloud_env.client
    license_file = _activate(client, _create(client)["activation_code"]).json()["data"]["license_file"]

    db = cloud_env.session_factory()
    try:
        user, _ = auth_service.create_user(
            db=db, username="desktop_user", password="pass1234", is_admin=False,
            city="广州", operator="移动",
        )
        auth_service.record_session(db, user.id, "jti-desktop-1", "127.0.0.1", "desktop")
    finally:
        db.close()

    def _logout(jti):
        return client.post(
            "/api/v1/desktop-cloud/auth/logout",
            json={"license_file": license_file, "machine_code": MACHINE_A, "session_jti": jti},
        )

    resp = _logout("jti-desktop-1")
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["ended"] is True

    db = cloud_env.session_factory()
    try:
        session = db.query(UserSession).filter(UserSession.token_jti == "jti-desktop-1").first()
        assert session.logout_time is not None
    finally:
        db.close()

    # 幂等：重复退出与错误 jti 都不报错
    assert _logout("jti-desktop-1").json()["data"]["ended"] is False
    assert _logout("not-exist").json()["data"]["ended"] is False


def test_data_changes_reports_group_change(cloud_env):
    """长轮询：无变化返回原指纹，同组写入后立刻报 changed。"""
    from app.services import dataset_revision_service as revs
    from app.services.data_service import data_service

    client = cloud_env.client
    record = _create(client)
    license_file = _activate(client, record["activation_code"]).json()["data"]["license_file"]

    db = cloud_env.session_factory()
    try:
        from app.models.database import DesktopLicense

        row = db.query(DesktopLicense).filter(DesktopLicense.id == record["id"]).first()
        row.city, row.operator = "广州", "移动"
        db.commit()
    finally:
        db.close()

    cred = {"license_file": license_file, "machine_code": MACHINE_A}
    resp = client.post("/api/v1/desktop-cloud/data/changes", json={**cred, "wait_seconds": 0})
    assert resp.status_code == 200, resp.text
    baseline = resp.json()["data"]
    assert baseline["changed"] is False and baseline["fingerprint"]

    data_service.index["ds-test-1"] = {
        "name": "测试工参", "city": "广州", "operator": "移动", "type": "workbook",
    }
    try:
        revs.bump("ds-test-1", city="广州", operator="移动")
        resp = client.post(
            "/api/v1/desktop-cloud/data/changes",
            json={**cred, "since": baseline["fingerprint"], "wait_seconds": 0},
        )
        data = resp.json()["data"]
        assert data["changed"] is True
        assert data["fingerprint"] != baseline["fingerprint"]
    finally:
        data_service.index.pop("ds-test-1", None)
        revs.remove("ds-test-1")


def _bind_account(cloud_env, license_id: int, *, username: str = "张三", days: int | None = -1):
    """把授权记录绑定到「用户管理」里的账号，模拟桌面端共享模式登录后的状态。"""
    from app.models.database import DesktopLicense, User

    db = cloud_env.session_factory()
    try:
        user = User(
            username=username,
            password_hash="x",
            is_active=True,
            license_expiry=None if days is None else datetime.now() + timedelta(days=days),
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        record = db.query(DesktopLicense).filter(DesktopLicense.id == license_id).first()
        record.username = username
        record.user_id = user.id
        db.commit()
        return user.id
    finally:
        db.close()


def test_expired_account_blocks_check_and_renew(cloud_env):
    """机器许可仍有效但账号在「用户管理」里已过期：心跳/续期都要拒绝。

    回归：桌面端离线登录后只做 license/check（不碰账号），账号过期也照常可用。
    """
    record = _create(cloud_env.client)
    license_file = _activate(cloud_env.client, record["activation_code"]).json()["data"]["license_file"]
    _bind_account(cloud_env, record["id"], days=-1)

    checked = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/check",
        json={"license_file": license_file, "machine_code": MACHINE_A},
    )
    assert checked.status_code == 200, checked.text
    data = checked.json()["data"]
    assert data["valid"] is False
    assert "过期" in data["reason"]
    assert data["license_invalid"] is True

    renewed = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": license_file, "machine_code": MACHINE_A},
    )
    assert renewed.status_code == 403, renewed.text
    assert "过期" in renewed.json()["detail"]


def test_check_returns_account_payload_for_expiry_mirroring(cloud_env):
    """心跳/续期回传账号载荷（含 effective_license_expiry）：客户端据此镜像到本机。"""
    record = _create(cloud_env.client)
    license_file = _activate(cloud_env.client, record["activation_code"]).json()["data"]["license_file"]
    _bind_account(cloud_env, record["id"], days=10)

    checked = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/check",
        json={"license_file": license_file, "machine_code": MACHINE_A},
    )
    assert checked.status_code == 200, checked.text
    payload = checked.json()["data"]
    assert payload["valid"] is True
    assert payload["user"]["effective_license_expiry"]

    renewed = cloud_env.client.post(
        "/api/v1/desktop-cloud/license/renew",
        json={"license_file": license_file, "machine_code": MACHINE_A},
    )
    assert renewed.status_code == 200, renewed.text
    assert renewed.json()["data"]["user"]["effective_license_expiry"]
