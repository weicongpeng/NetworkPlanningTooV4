"""网优助手 API

- POST   /assistant/datasets/upload/start|chunk|complete|cancel  分块上传（后台解析入库）
- GET    /assistant/datasets         数据集列表
- DELETE /assistant/datasets/{id}    删除数据集（含行数据与文件）
- POST   /assistant/chat             对话（function calling）
- GET    /assistant/config           模型配置状态
"""
import asyncio
import logging
import re
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, Response

from app.core.config import settings
from app.core.security import require_assistant
from app.services import chunk_upload_service, im_desktop_proxy
from app.services.assistant import (
    chat_service, diagnosis, ingest_service, llm_client, llm_config, planning_config,
    query_service, rule_admin, share_link,
)

router = APIRouter()
logger = logging.getLogger(__name__)

_UPLOAD_STATUS: Dict[str, Dict[str, Any]] = {}
_LOCATION_RE = re.compile(r"^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$")


@router.get("/config")
async def get_config(current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """大模型配置（api_key 脱敏，不回传明文）"""
    pub = llm_config.public_config()
    return {"configured": llm_client.is_configured(), **pub}


@router.put("/config")
async def update_config(payload: Dict[str, Any], current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """保存大模型配置（需导入/管理权限）。api_key 传空串表示不修改。"""
    allowed = {k: payload[k] for k in ("protocol", "base_url", "api_key", "model", "timeout") if k in payload}
    if "timeout" in allowed:
        try:
            allowed["timeout"] = max(5, int(allowed["timeout"]))
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="超时必须是整数秒")
    llm_config.save_config(allowed)
    return {"success": True, "config": llm_config.public_config(),
            "configured": llm_client.is_configured()}


@router.post("/config/test")
async def test_config(current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """用当前配置发一条极简对话，验证连通性"""
    try:
        msg = llm_client.chat(
            [{"role": "user", "content": "ping，回复 OK"}], tools=None, temperature=0)
        return {"success": True, "reply": (msg.get("content") or "")[:50]}
    except Exception as e:
        return {"success": False, "error": str(e)}


@router.post("/datasets/upload/start")
async def start_dataset_upload(
    filename: str = Form(...),
    total_chunks: int = Form(...),
    total_size: int = Form(...),
    data_type: str = Form(...),  # station_params / station_metrics / station_alarms / station_neighbors
    current_user=Depends(require_assistant),
):
    """初始化助手数据集分块上传会话（大文件规避代理 524 超时，支持进度/重试/取消）。"""
    if data_type not in ingest_service.DATASET_TYPES:
        raise HTTPException(
            status_code=400,
            detail="data_type 必须是 " + " / ".join(ingest_service.DATASET_TYPES))
    suffix = Path(filename).suffix.lower()
    if suffix not in (".xlsx", ".xls", ".xlsm", ".csv", ".txt", ".zip"):
        raise HTTPException(status_code=400, detail="仅支持 .xlsx/.xls/.xlsm/.csv/.txt/.zip 文件")

    session = chunk_upload_service.create_session(
        filename=filename,
        total_chunks=total_chunks,
        total_size=total_size,
        user_id=current_user.id,
        extra={"data_type": data_type},
    )
    return {"success": True, "data": {"id": session["id"], "total_chunks": total_chunks}}


@router.post("/datasets/upload/{data_id}/chunk")
async def upload_dataset_chunk(
    data_id: str,
    chunk_index: int = Form(...),
    file: UploadFile = File(...),
    current_user=Depends(require_assistant),
):
    """上传单个分块（流式落盘，不整文件进内存）。"""
    session = chunk_upload_service.get_owned_session(data_id, current_user.id)
    if not session:
        raise HTTPException(status_code=404, detail="上传会话不存在或已过期")
    received = await chunk_upload_service.save_chunk(session, chunk_index, file)
    return {"chunk_index": chunk_index, "received": received,
            "total": session["total_chunks"]}


@router.post("/datasets/upload/{data_id}/complete")
async def complete_dataset_upload(
    data_id: str,
    filename: str = Form(...),
    current_user=Depends(require_assistant),
):
    """重组分块并后台解析入库，返回轮询键（与旧版 upload-status 契约一致）。"""
    session = chunk_upload_service.get_owned_session(data_id, current_user.id)
    if not session:
        raise HTTPException(status_code=404, detail="上传会话不存在或已过期")
    data_type = session.get("data_type")
    if data_type not in ingest_service.DATASET_TYPES:
        chunk_upload_service.remove_session(data_id)
        raise HTTPException(status_code=400, detail="会话缺少有效的 data_type")

    safe_name = session["filename"]
    suffix = Path(safe_name).suffix.lower()
    tmp_dir = Path(tempfile.mkdtemp(dir=str(settings.UPLOAD_DIR)))
    raw_path = tmp_dir / f"raw{suffix}"
    try:
        chunk_upload_service.assemble(session, str(raw_path))
    finally:
        chunk_upload_service.remove_session(data_id)

    uid = current_user.id if hasattr(current_user, "id") else None
    # 轮询键按用户前缀隔离，避免同名文件互相看到对方的上传结果
    poll_key = f"{uid}:{safe_name}"

    async def _process():
        try:
            result = await run_in_threadpool(
                ingest_service.ingest_file, str(raw_path), safe_name, uid,
                current_user.city, current_user.operator, data_type)
            _UPLOAD_STATUS[poll_key] = {"status": "ready", "result": result}
        except Exception as e:
            logger.exception("assistant ingest failed")
            _UPLOAD_STATUS[poll_key] = {"status": "error", "error": str(e)}

    _UPLOAD_STATUS[poll_key] = {"status": "processing"}
    asyncio.create_task(_process())

    return {"success": True, "filename": safe_name, "status": "processing",
            "pollKey": poll_key}


@router.post("/datasets/upload/{data_id}/cancel")
async def cancel_dataset_upload(data_id: str, current_user=Depends(require_assistant)):
    """取消分块上传并清理临时分块。"""
    session = chunk_upload_service.get_owned_session(data_id, current_user.id)
    if session:
        chunk_upload_service.remove_session(data_id)
        return {"success": True, "message": "上传已取消"}
    return {"success": True, "message": "会话不存在，无需取消"}


@router.get("/datasets/upload-status")
async def upload_status(poll_key: str, current_user=Depends(require_assistant)) -> Dict[str, Any]:
    uid = current_user.id if hasattr(current_user, "id") else None
    if not poll_key.startswith(f"{uid}:"):
        return {"status": "unknown"}
    st = _UPLOAD_STATUS.get(poll_key)
    if not st:
        return {"status": "unknown"}
    return st


@router.get("/datasets")
async def list_datasets(current_user=Depends(require_assistant)) -> Dict[str, Any]:
    items = ingest_service.list_datasets(current_user)
    return {"success": True, "data": items, "total": len(items)}


@router.delete("/datasets/{dataset_id}")
async def delete_dataset(dataset_id: str, current_user=Depends(require_assistant)) -> Dict[str, Any]:
    ok = ingest_service.delete_dataset(dataset_id, current_user)
    if not ok:
        raise HTTPException(status_code=404, detail="数据集不存在或类型不匹配")
    return {"success": True}


@router.post("/external-check")
async def external_check(payload: Dict[str, Any] = None,
                         current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """外部数据一致性核查：外部小区表 vs 本地全量工参（单向，组隔离）。

    可选 workbook_id 限定单个邻区数据集；缺省核查本组全部外部小区数据。
    """
    from app.services.assistant.external_check import checker
    workbook_id = (payload or {}).get("workbook_id")
    result = await run_in_threadpool(checker.run_check, current_user, workbook_id)
    return {"success": True, "data": result}


@router.get("/rules")
async def list_rules(current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """诊断规则卡列表（内置 + 用户覆盖，含启停态与改动标记）。"""
    if im_desktop_proxy.is_shared_desktop():
        data = await run_in_threadpool(im_desktop_proxy.forward, "assistant_rules_list", {})
    else:
        data = rule_admin.list_rules()
    return {"success": True, "data": data}


@router.put("/rules/{rule_id}")
async def update_rule(rule_id: str, payload: Dict[str, Any],
                      current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """保存规则卡覆盖：阈值/运算符/逻辑/严重度/制式/启停，写用户目录并热重载。"""
    try:
        if im_desktop_proxy.is_shared_desktop():
            rules = await run_in_threadpool(
                im_desktop_proxy.forward, "assistant_rule_update",
                {"rule_id": rule_id, "patch": payload})
        else:
            rules = rule_admin.update_rule(rule_id, payload)
    except KeyError:
        raise HTTPException(status_code=404, detail="规则不存在，仅支持调整内置规则")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"success": True, "data": rules}


@router.post("/rules/{rule_id}/reset")
async def reset_rule(rule_id: str, current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """恢复单条规则的内置默认（删除该条用户覆盖）。"""
    if im_desktop_proxy.is_shared_desktop():
        data = await run_in_threadpool(
            im_desktop_proxy.forward, "assistant_rule_reset", {"rule_id": rule_id})
    else:
        data = rule_admin.reset_rule(rule_id)
    return {"success": True, "data": data}


@router.get("/planning-config")
async def get_planning_config(current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """规划核查参数（当前为宏站 PCI 最小复用距离门限）。"""
    if im_desktop_proxy.is_shared_desktop():
        data = await run_in_threadpool(
            im_desktop_proxy.forward, "assistant_planning_config_get", {})
    else:
        data = planning_config.get_config()
    return {"success": True, "data": data}


@router.put("/planning-config")
async def update_planning_config(payload: Dict[str, Any],
                                 current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """保存规划核查参数覆盖，写用户目录，下次诊断立即生效。"""
    try:
        if im_desktop_proxy.is_shared_desktop():
            config = await run_in_threadpool(
                im_desktop_proxy.forward, "assistant_planning_config_update",
                {"patch": payload})
        else:
            config = planning_config.update_config(payload)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"success": True, "data": config}


@router.post("/planning-config/reset")
async def reset_planning_config(current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """规划核查参数恢复内置默认。"""
    if im_desktop_proxy.is_shared_desktop():
        data = await run_in_threadpool(
            im_desktop_proxy.forward, "assistant_planning_config_reset", {})
    else:
        data = planning_config.reset_config()
    return {"success": True, "data": data}


@router.get("/cells/search")
async def search_cells(keyword: str, limit: int = 20,
                       current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """诊断入口小区模糊检索：复用查询/更新的工参级匹配，保持原响应结构。"""
    keyword = keyword.strip()
    if not keyword:
        return {"success": True, "cells": [], "count": 0}
    from app.services.data_service import data_service

    # 与查询/更新页同一套：小区名/站点名/网元ID/基站ID，前缀加权排序，按组定位工参
    items = await run_in_threadpool(
        data_service.search_cells, keyword, None, min(max(limit, 1), 50), None,
        current_user.city, current_user.operator,
    )
    cells: List[Dict[str, Any]] = []
    seen = set()
    for it in items:
        name = it.get("cellName") or ""
        if not name or name in seen:
            continue
        seen.add(name)
        cells.append({
            "rowKey": it.get("rowKey") or "",
            "networkType": it.get("networkType") or "",
            "cellName": name,
            "siteName": it.get("siteName") or "",
        })
    return {"success": True, "cells": cells, "count": len(cells)}


@router.post("/diagnose")
async def diagnose(payload: Dict[str, Any], current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """生成小区诊断报告（确定性取数 + 规则评估；结论段按需调用大模型）。"""
    cell_name = str(payload.get("cell_name") or "").strip()
    if not cell_name:
        raise HTTPException(status_code=400, detail="缺少小区名称")
    try:
        if im_desktop_proxy.is_shared_desktop():
            # 共享模式本机库不保证有指标/工参口径：回服务器按真实用户组取数，与网页端一致。
            report = await run_in_threadpool(
                im_desktop_proxy.forward, "assistant_diagnose",
                {"cell_name": cell_name, "start": payload.get("start"),
                 "end": payload.get("end")}, 60.0)
        else:
            report = await run_in_threadpool(
                diagnosis.service.build_report, cell_name, current_user,
                payload.get("start"), payload.get("end"))
    except Exception as e:
        logger.exception("assistant diagnose failed")
        raise HTTPException(status_code=500, detail=str(e))
    return {"success": bool(report.get("ok")), **report}


@router.post("/diagnose/kpi")
async def recompute_kpi(payload: Dict[str, Any],
                        current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """切换 KPI 口径（忙时/全天）：只重算指标槽位，规则结论保持原报告快照。"""
    cell_name = str(payload.get("cell_name") or "").strip()
    granularity = str(payload.get("granularity") or "")
    if not cell_name:
        raise HTTPException(status_code=400, detail="缺少小区名称")
    if granularity not in ("busy_hour", "day"):
        raise HTTPException(status_code=400, detail="指标口径仅支持 busy_hour 或 day")
    try:
        if im_desktop_proxy.is_shared_desktop():
            kpi = await run_in_threadpool(
                im_desktop_proxy.forward, "assistant_kpi",
                {"cell_name": cell_name, "granularity": granularity,
                 "start": payload.get("start"), "end": payload.get("end")}, 60.0)
        else:
            kpi = await run_in_threadpool(
                diagnosis.service.recompute_kpi, cell_name, granularity, current_user,
                payload.get("start"), payload.get("end"))
    except Exception as e:
        logger.exception("assistant kpi recompute failed")
        raise HTTPException(status_code=500, detail=str(e))
    return {"success": True, "kpi": kpi}


@router.get("/reports")
async def list_reports(cell_name: str | None = None,
                       current_user=Depends(require_assistant)) -> Dict[str, Any]:
    if im_desktop_proxy.is_shared_desktop():
        items = await run_in_threadpool(
            im_desktop_proxy.forward, "assistant_reports_list",
            {"cell_name": cell_name, "limit": 50})
    else:
        items = diagnosis.service.list_reports(current_user, cell_name)
    return {"success": True, "data": items, "total": len(items)}


@router.delete("/reports/{report_id}")
async def delete_report(report_id: int,
                        current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """删除单份历史报告（桌面共享模式经 relay 回服务器删，保持组隔离）。"""
    if im_desktop_proxy.is_shared_desktop():
        result = await run_in_threadpool(
            im_desktop_proxy.forward, "assistant_reports_delete",
            {"report_ids": [report_id]})
    else:
        result = diagnosis.service.delete_reports([report_id], current_user)
    if not result.get("deleted"):
        raise HTTPException(status_code=404, detail="报告不存在或不属于当前数据组")
    return {"success": True, **result}


@router.post("/reports/batch-delete")
async def batch_delete_reports(payload: Dict[str, Any],
                               current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """批量删除历史报告；返回的 missing 为未找到或越权的 id。"""
    report_ids = payload.get("report_ids")
    if not isinstance(report_ids, list) or not report_ids or len(report_ids) > 100:
        raise HTTPException(status_code=400, detail="report_ids 须为 1~100 个报告 id")
    if im_desktop_proxy.is_shared_desktop():
        result = await run_in_threadpool(
            im_desktop_proxy.forward, "assistant_reports_delete",
            {"report_ids": report_ids})
    else:
        result = diagnosis.service.delete_reports(report_ids, current_user)
    return {"success": True, **result}


@router.get("/reports/{report_id}")
async def get_report(report_id: int, from_im: int = 0,
                     current_user=Depends(require_assistant)) -> Dict[str, Any]:
    # 桌面共享模式本机库不同步 assistant_reports（IM 分享的报告、本机代理生成的
    # 报告都只在服务器库），一律经 relay 回服务器按真实用户和数据组读取；
    # 单机模式没有服务器可回源，仍查本机库。
    if im_desktop_proxy.is_shared_desktop():
        report = im_desktop_proxy.forward("assistant_report_get", {"report_id": report_id})
    else:
        report = diagnosis.service.get_report(report_id, current_user)
    if report is None:
        raise HTTPException(status_code=404, detail="报告不存在或不属于当前数据组")
    return {"success": True, **report}


@router.get("/reports/{report_id}/markdown")
async def report_markdown(report_id: int, granularity: str | None = None,
                          current_user=Depends(require_assistant)) -> Dict[str, Any]:
    report = diagnosis.service.get_report(report_id, current_user)
    if report is None:
        raise HTTPException(status_code=404, detail="报告不存在或不属于当前数据组")
    if granularity in ("busy_hour", "day") and report.get("cell_name"):
        window = report.get("window") or {}
        kpi = await run_in_threadpool(
            diagnosis.service.recompute_kpi, report["cell_name"], granularity, current_user,
            window.get("start"), window.get("end"))
        if kpi:
            report = {**report, "kpi": kpi}
    return {"success": True,
            "markdown": diagnosis.report_schema.to_markdown(report)}


@router.post("/reports/{report_id}/share-html")
async def publish_report_html(report_id: int, payload: Dict[str, Any],
                              current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """发布报告 HTML 快照，返回匿名可访问的分享令牌（7 天有效）。"""
    report = diagnosis.service.get_report(report_id, current_user)
    if report is None:
        raise HTTPException(status_code=404, detail="报告不存在或不属于当前数据组")
    html = payload.get("html")
    if not isinstance(html, str):
        raise HTTPException(status_code=400, detail="缺少报告内容")
    result = share_link.publish(html, report_id, current_user.username)
    return {"success": True, **result}


@router.post("/reports/{report_id}/share")
async def publish_report_data(report_id: int, payload: Dict[str, Any],
                              current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """发布报告 JSON + 视图状态，接收方用同一套组件还原（含地图视野与 KPI 口径）。"""
    report = diagnosis.service.get_report(report_id, current_user)
    if report is None:
        raise HTTPException(status_code=404, detail="报告不存在或不属于当前数据组")
    shared_report = payload.get("report") or report
    view_state = payload.get("view_state") or {}
    if not isinstance(shared_report, dict) or not isinstance(view_state, dict):
        raise HTTPException(status_code=400, detail="分享内容格式无效")
    result = share_link.publish_data(shared_report, view_state, report_id,
                                     current_user.username)
    return {"success": True, **result}


@router.get("/shared/{token}/data")
async def get_shared_report_data(token: str) -> Dict[str, Any]:
    """匿名读取分享的报告快照；只认高熵令牌，不含任何用户标识。"""
    return {"success": True, "data": share_link.read_data(token)}


@router.get("/shared/{token}", response_class=HTMLResponse)
async def get_shared_report(token: str) -> HTMLResponse:
    """微信等外部浏览器打开分享链接：只认高熵令牌，不暴露任何用户数据。"""
    return HTMLResponse(
        content=share_link.read(token),
        headers={"Cache-Control": "public, max-age=3600", "Referrer-Policy": "no-referrer"},
    )


@router.get("/static-map")
async def static_map(location: str, zoom: int = 15,
                     current_user=Depends(require_assistant)) -> Response:
    """代理高德静态地图：Web 服务 Key 只留在后端，手机端不直接请求高德。"""
    if not _LOCATION_RE.fullmatch(location):
        raise HTTPException(status_code=400, detail="地图中心点格式错误")
    zoom = max(10, min(17, zoom))
    query = urllib.parse.urlencode({
        "location": location, "zoom": zoom, "size": "640*300",
        "key": settings.NPT_AMAP_API_KEY,
    })
    url = f"https://restapi.amap.com/v3/staticmap?{query}"

    def _fetch() -> bytes:
        with urllib.request.urlopen(url, timeout=10) as response:
            return response.read()

    try:
        content = await run_in_threadpool(_fetch)
    except Exception:
        logger.warning("amap staticmap failed", exc_info=True)
        raise HTTPException(status_code=502, detail="地图服务暂不可用") from None
    if not content.startswith(b"\x89PNG"):
        raise HTTPException(status_code=502, detail="地图服务暂不可用")
    return Response(content=content, media_type="image/png",
                    headers={"Cache-Control": "public, max-age=86400"})


@router.get("/map/nearby")
async def map_nearby(cell_name: str, radius_km: float = 1.0,
                     current_user=Depends(require_assistant)) -> Dict[str, Any]:
    """诊断迷你地图：中心小区 + 周边 4G/5G 扇区完整工参（PCI/TAC/频点/方位角）。"""
    name = cell_name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="缺少小区名称")
    radius = min(max(radius_km, 0.2), 20.0)  # 与诊断小地图半径选项一致，避免一次拉全区
    try:
        result = await run_in_threadpool(
            query_service.find_nearby_sectors_map, name, radius, current_user)
    except Exception as e:
        logger.exception("assistant map nearby failed")
        raise HTTPException(status_code=500, detail=str(e))
    return {"success": bool(result.get("found")), **result}


@router.post("/chat")
async def chat(payload: Dict[str, Any], current_user=Depends(require_assistant)) -> Dict[str, Any]:
    history: List[Dict[str, str]] = payload.get("messages") or []
    # 只保留 role/content，过滤异常结构
    history = [{"role": m.get("role", "user"), "content": m.get("content", "")}
               for m in history if m.get("content")]
    if not history:
        raise HTTPException(status_code=400, detail="消息不能为空")
    try:
        result = await run_in_threadpool(chat_service.chat, history, current_user)
        return {"success": True, **result}
    except Exception as e:
        logger.exception("assistant chat failed")
        raise HTTPException(status_code=500, detail=str(e))
