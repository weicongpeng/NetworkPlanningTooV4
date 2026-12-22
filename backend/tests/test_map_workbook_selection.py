"""地图工参选择：软删 / 空壳 workbook 不得压过有站点的最新可用工参。

现象：桌面端全量工参已同步到「已导入数据」（index.json 为 ready），但地图没有扇区。
根因之一：删除只写 Workbook.deleted_at 并清掉 Site/Sector，status 仍为 ready；
地图按 created_at 取最新 ready 工参时既不过滤 deleted_at，也不检查是否有站点，
于是选中一份空工参返回空集。本文件守护修复后的选择逻辑。
"""
from __future__ import annotations

from datetime import datetime, timedelta

import pytest


@pytest.fixture()
def map_db(assistant_db, monkeypatch):
    """复用 assistant_db 的隔离 SQLite，并把 data_service.SessionLocal 指过去。"""
    from app.core.config import settings
    from app.services import data_service as ds_module

    monkeypatch.setattr(ds_module, "SessionLocal", assistant_db["session"], raising=False)
    monkeypatch.setattr(settings, "DATA_DIR", assistant_db["tmp"], raising=False)
    return assistant_db


class _User:
    id = 1
    city = "河源"
    operator = "移动"
    is_admin = False


def _add_workbook(session, wb_id, created, *, deleted=False, status="ready"):
    from app.models.database import Workbook

    db = session()
    try:
        db.add(Workbook(
            id=wb_id, user_id=1, city="河源", operator="移动",
            name=wb_id, file_type="full_params", status=status,
            created_at=created.isoformat(),
            deleted_at=created.isoformat() if deleted else None,
        ))
        db.commit()
    finally:
        db.close()


def _add_site(session, wb_id, site_id="9001"):
    from app.models.database import Site

    db = session()
    try:
        db.add(Site(
            workbook_id=wb_id, user_id=1, city="河源", operator="移动",
            site_id=site_id, name="站点", longitude=114.0, latitude=22.5,
            network_type="LTE",
        ))
        db.commit()
    finally:
        db.close()


def test_map_skips_deleted_workbook(map_db):
    from app.api.v1.endpoints.map import _load_map_data_from_files
    from app.services.data_service import data_service

    now = datetime.now()
    _add_workbook(map_db["session"], "wb-deleted", now, deleted=True)
    _add_site(map_db["session"], "wb-deleted")

    data = _load_map_data_from_files(data_service, _User())
    assert data["sites"] == []


def test_map_falls_back_to_newest_workbook_with_sites(map_db):
    from app.api.v1.endpoints.map import _load_map_data_from_files
    from app.services.data_service import data_service

    now = datetime.now()
    # 最新一份：ready 但还没有站点行（刚导入/导入失败）
    _add_workbook(map_db["session"], "wb-empty-new", now)
    # 较早但真正有站点
    _add_workbook(map_db["session"], "wb-good-old", now - timedelta(days=1))
    _add_site(map_db["session"], "wb-good-old")

    data = _load_map_data_from_files(data_service, _User())
    assert len(data["sites"]) == 1
    assert data["sites"][0]["id"] == "9001"


def test_map_picks_latest_when_multiple_have_sites(map_db):
    from app.api.v1.endpoints.map import _load_map_data_from_files
    from app.services.data_service import data_service

    now = datetime.now()
    _add_workbook(map_db["session"], "wb-old", now - timedelta(days=1))
    _add_site(map_db["session"], "wb-old", "old-site")
    _add_workbook(map_db["session"], "wb-new", now)
    _add_site(map_db["session"], "wb-new", "new-site")

    data = _load_map_data_from_files(data_service, _User())
    assert len(data["sites"]) == 1
    assert data["sites"][0]["id"] == "new-site"
