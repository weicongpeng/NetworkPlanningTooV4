"""
分块上传会话服务（数据管理与网优助手共用）。

大文件经 Cloudflare Tunnel 等慢链路整文件上传会触发代理 524 超时，
统一走「start → chunk*N → complete/cancel」会话机制：分块直接流式落盘，
complete 时按序合并，避免一次性把整个文件读进内存。

会话只存内存：服务重启后丢失，客户端重新上传即可。
"""
from __future__ import annotations

import os
import re
import shutil
import time
import uuid
from typing import Any, Dict, Optional

from fastapi import HTTPException, UploadFile, status

from app.core.config import settings

# 内存中的分块上传会话存储（data_id -> 会话字典）
_sessions: Dict[str, Dict[str, Any]] = {}

# 会话保留时长：超时未 complete 的分块目录可被清理
_CHUNK_TTL_SECONDS = 24 * 3600


def _safe_filename(filename: str) -> str:
    """清洗文件名并限制长度，防止路径穿越。"""
    safe = re.sub(r'[<>:"/\\|?*]', "_", filename or "upload.bin")
    if len(safe) > 100:
        name_part, ext = os.path.splitext(safe)
        safe = name_part[:90] + ext
    return safe


def create_session(
    filename: str,
    total_chunks: int,
    total_size: int,
    user_id: int,
    extra: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """创建分块上传会话，返回会话字典（含 id）。"""
    if total_chunks <= 0 or total_size < 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="分块参数非法")

    data_id = str(uuid.uuid4())
    chunks_dir = settings.UPLOAD_DIR / f"chunks_{data_id}"
    chunks_dir.mkdir(parents=True, exist_ok=True)

    session: Dict[str, Any] = {
        "id": data_id,
        "filename": _safe_filename(filename),
        "chunks_dir": str(chunks_dir),
        "total_chunks": total_chunks,
        "total_size": total_size,
        "received": set(),
        "created_at": time.time(),
        # 会话属主：data_id 是上传会话 ID，不能用组门禁；
        # 归属校验为会话级——仅创建者本人可续传/完成/取消
        "user_id": user_id,
    }
    if extra:
        session.update(extra)
    _sessions[data_id] = session
    return session


def get_owned_session(data_id: str, user_id: int) -> Optional[Dict[str, Any]]:
    """取属主为当前用户的会话；不存在或非属主返回 None。"""
    session = _sessions.get(data_id)
    if session is None or session.get("user_id") != user_id:
        return None
    return session


async def save_chunk(session: Dict[str, Any], chunk_index: int, upload_file: UploadFile) -> int:
    """单个分块流式落盘，返回已接收分块数。"""
    total = session["total_chunks"]
    if chunk_index < 0 or chunk_index >= total:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="分块序号越界")

    chunk_path = os.path.join(session["chunks_dir"], f"chunk_{chunk_index:06d}")
    # 流式写入：单块通常 500KB~5MB，避免分块也整体进内存
    with open(chunk_path, "wb") as out:
        shutil.copyfileobj(upload_file.file, out)
    session["received"].add(chunk_index)
    return len(session["received"])


def is_complete(session: Dict[str, Any]) -> bool:
    return len(session["received"]) == session["total_chunks"]


def assemble(session: Dict[str, Any], dest_path: str) -> str:
    """按序号合并全部分块到 dest_path，返回目标路径。分块缺失则 400。"""
    if not is_complete(session):
        missing = session["total_chunks"] - len(session["received"])
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"分块不完整，缺少 {missing} 块",
        )

    os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
    with open(dest_path, "wb") as merged:
        for i in range(session["total_chunks"]):
            chunk_path = os.path.join(session["chunks_dir"], f"chunk_{i:06d}")
            if not os.path.exists(chunk_path):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"分块 {i} 丢失，请重新上传",
                )
            with open(chunk_path, "rb") as part:
                shutil.copyfileobj(part, merged)
    return dest_path


def remove_session(data_id: str) -> None:
    """删除会话及其分块目录（cancel 与 complete 后调用）。"""
    session = _sessions.pop(data_id, None)
    if not session:
        return
    chunks_dir = session.get("chunks_dir")
    if chunks_dir and os.path.isdir(chunks_dir):
        shutil.rmtree(chunks_dir, ignore_errors=True)


def cleanup_stale() -> int:
    """清理超过 TTL 仍未完成的会话，返回清理数量。"""
    now = time.time()
    stale_ids = [
        data_id
        for data_id, session in _sessions.items()
        if now - float(session.get("created_at", 0)) > _CHUNK_TTL_SECONDS
    ]
    for data_id in stale_ids:
        remove_session(data_id)
    return len(stale_ids)
