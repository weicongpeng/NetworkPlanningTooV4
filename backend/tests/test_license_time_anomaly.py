"""许可证时间回拨校验：一次时钟校正自愈，短时间内连续回拨才锁定。"""
from datetime import datetime, timedelta

import pytest


@pytest.fixture()
def time_check(tmp_path, monkeypatch):
    from app.core.config import settings
    from app.services.license_service import license_service

    monkeypatch.setattr(settings, "LICENSE_DIR", tmp_path)
    return {"service": license_service, "dir": tmp_path}


def _write_last_time(directory, value: datetime) -> None:
    (directory / ".last_time.dat").write_text(value.isoformat(), encoding="utf-8")


def _write_anomaly(directory, seen_at: datetime) -> None:
    import json

    (directory / ".time_anomaly.json").write_text(
        json.dumps({"seen_at": seen_at.isoformat()}), encoding="utf-8"
    )


def test_first_rollback_self_heals(time_check):
    directory = time_check["dir"]
    _write_last_time(directory, datetime.now() + timedelta(days=1))

    ok, message = time_check["service"]._check_time_anomaly()

    assert ok is True, message
    written = datetime.fromisoformat((directory / ".last_time.dat").read_text())
    assert abs((datetime.now() - written).total_seconds()) < 5
    assert (directory / ".time_anomaly.json").exists()


def test_continuous_rollback_is_locked(time_check):
    directory = time_check["dir"]
    now = datetime.now()
    _write_last_time(directory, now + timedelta(days=1))
    _write_anomaly(directory, now - timedelta(hours=2))

    ok, message = time_check["service"]._check_time_anomaly()

    assert ok is False
    assert "持续异常回退" in message


def test_rollback_after_observation_window_self_heals(time_check):
    directory = time_check["dir"]
    now = datetime.now()
    _write_last_time(directory, now + timedelta(days=1))
    _write_anomaly(directory, now - timedelta(days=2))

    ok, message = time_check["service"]._check_time_anomaly()

    assert ok is True, message


def test_normal_time_passes_without_anomaly(time_check):
    directory = time_check["dir"]
    _write_last_time(directory, datetime.now() - timedelta(days=1))

    ok, message = time_check["service"]._check_time_anomaly()

    assert ok is True, message
    assert not (directory / ".time_anomaly.json").exists()


def test_corrupt_time_file_is_rebuilt(time_check):
    directory = time_check["dir"]
    (directory / ".last_time.dat").write_text("not-a-time", encoding="utf-8")

    ok, message = time_check["service"]._check_time_anomaly()

    assert ok is True, message
    written = datetime.fromisoformat((directory / ".last_time.dat").read_text())
    assert abs((datetime.now() - written).total_seconds()) < 5


def test_corrupt_anomaly_file_is_ignored(time_check):
    directory = time_check["dir"]
    _write_last_time(directory, datetime.now() + timedelta(days=1))
    (directory / ".time_anomaly.json").write_text("garbage", encoding="utf-8")

    ok, message = time_check["service"]._check_time_anomaly()

    assert ok is True, message
