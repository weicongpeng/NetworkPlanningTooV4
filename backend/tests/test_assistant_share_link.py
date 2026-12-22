"""报告 HTML 分享链接：随机令牌、有效期、路径校验与过期清理。"""
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from app.core.config import settings
from app.services.assistant import share_link


@pytest.fixture()
def share_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "DATA_DIR", tmp_path)
    return tmp_path / "shared_reports"


def test_publish_and_read_by_token(share_dir):
    result = share_link.publish('<html lang="zh">报告</html>', 7, "alice")
    assert len(result["token"]) == 24
    assert share_link.read(result["token"]) == '<html lang="zh">报告</html>'
    assert (share_dir / f"{result['token']}.html").exists()


def test_publish_and_read_report_data(share_dir):
    """网页分享保存报告 JSON + 视图状态，匿名读取后与发布内容一致。"""
    report = {"cell_name": "A1", "kpi": {"granularity": "busy_hour"}}
    view_state = {"map_view": {"center": [23.1, 114.2], "zoom": 15},
                  "kpi_granularity": "busy_hour"}
    result = share_link.publish_data(report, view_state, 9, "alice")
    data = share_link.read_data(result["token"])
    assert data["report"] == report
    assert data["view_state"] == view_state


def test_invalid_token_is_rejected(share_dir):
    with pytest.raises(HTTPException) as exc:
        share_link.read("../etc/passwd")
    assert exc.value.status_code == 404


def test_expired_snapshot_is_removed(share_dir):
    result = share_link.publish("<html>过期</html>", 7, "alice")
    meta_path = share_dir / f"{result['token']}.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["expires_at"] = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    meta_path.write_text(json.dumps(meta), encoding="utf-8")
    with pytest.raises(HTTPException) as exc:
        share_link.read(result["token"])
    assert exc.value.status_code == 404
    assert not (share_dir / f"{result['token']}.html").exists()


def test_publish_cleanups_expired_snapshots(share_dir):
    old = share_link.publish("<html>旧</html>", 7, "alice")
    meta_path = share_dir / f"{old['token']}.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["expires_at"] = (datetime.now(timezone.utc) - timedelta(days=8)).isoformat()
    meta_path.write_text(json.dumps(meta), encoding="utf-8")
    share_link.publish("<html>新</html>", 8, "alice")
    assert not (share_dir / f"{old['token']}.html").exists()
