"""桌面端本机端口必须稳定：端口决定 WebView2 的 origin，随机端口会清空 localStorage。

现象（2026-10-10 用户报「系统设置应用后无法保存配置」）：语言、主题、登录态等
都写在 localStorage 里，而 localStorage 按 scheme+host+port 隔离；启动器每次
绑定随机端口 → 每次启动都是新 origin → 设置永远保存不住。
"""
from __future__ import annotations

import importlib.util
import json
import threading
import time
from pathlib import Path


def _load_launcher():
    """按路径加载 desktop/launcher.py（CI 从 backend/ 目录跑 pytest，模块不在 sys.path 上）。"""
    path = Path(__file__).resolve().parents[2] / "desktop" / "launcher.py"
    spec = importlib.util.spec_from_file_location("desktop_launcher_port", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_bound_port_is_stable_across_restarts(tmp_path):
    launcher = _load_launcher()

    sock, port = launcher._create_bound_socket(tmp_path)
    sock.close()
    saved = json.loads((tmp_path / launcher.PORT_STATE_FILE).read_text(encoding="utf-8"))

    # 端口写入状态文件，供下次启动复用
    assert saved["port"] == port

    # 重启：优先复用上次端口（origin 不变 → 本地设置保留）
    sock2, port2 = launcher._create_bound_socket(tmp_path)
    sock2.close()
    assert port2 == port


def test_profiles_use_different_ports_and_state_files(tmp_path, monkeypatch):
    """共享/单机必须用不同 origin，否则 WebView2 存储会跨档串数据。"""
    launcher = _load_launcher()
    monkeypatch.delenv("NPT_DESKTOP_PROFILE", raising=False)

    monkeypatch.setenv("NPT_DESKTOP_PROFILE", "shared")
    sock1, port1 = launcher._create_bound_socket(tmp_path)
    sock1.close()
    monkeypatch.setenv("NPT_DESKTOP_PROFILE", "standalone")
    sock2, port2 = launcher._create_bound_socket(tmp_path)
    sock2.close()

    shared_base = launcher.PROFILE_PREFERRED_PORT["shared"]
    standalone_base = launcher.PROFILE_PREFERRED_PORT["standalone"]
    # 端口被占用时会在本档区段内向上找，不能要求精确等于基准值
    assert shared_base <= port1 < shared_base + launcher.PREFERRED_PORT_TRIES
    assert standalone_base <= port2 < standalone_base + launcher.PREFERRED_PORT_TRIES
    assert port1 != port2
    assert (tmp_path / launcher.PORT_STATE_FILE).is_file()  # shared 沿用旧路径
    assert (tmp_path / "profiles" / "standalone" / launcher.PORT_STATE_FILE).is_file()


def test_app_url_keeps_bundled_backend_without_dev_flag(monkeypatch):
    launcher = _load_launcher()
    monkeypatch.delenv("NPT_DESKTOP_DEV_URL", raising=False)
    monkeypatch.setattr(launcher, "_asset_version", lambda: "12345")

    assert launcher._app_url(18789) == "http://127.0.0.1:18789/?v=12345"
    assert launcher._app_url(18789, "") == "http://127.0.0.1:18789/?v=12345"


def test_app_url_uses_dev_url_when_explicit(monkeypatch):
    launcher = _load_launcher()
    monkeypatch.setattr(launcher, "_asset_version", lambda: "12345")

    # 命令行参数优先
    assert launcher._app_url(18789, "http://127.0.0.1:5173/") == "http://127.0.0.1:5173/"
    # 环境变量同样生效，且 dev URL 不追加 ?v= 缓存参数
    monkeypatch.setenv("NPT_DESKTOP_DEV_URL", "http://127.0.0.1:5173")
    assert launcher._app_url(18789) == "http://127.0.0.1:5173"
    # 空白值回落到正常路径
    monkeypatch.setenv("NPT_DESKTOP_DEV_URL", "   ")
    assert launcher._app_url(18789) == "http://127.0.0.1:18789/?v=12345"


def test_saved_port_file_is_ignored_when_corrupt(tmp_path):
    launcher = _load_launcher()
    (tmp_path / launcher.PORT_STATE_FILE).write_text("not-json", encoding="utf-8")

    sock, port = launcher._create_bound_socket(tmp_path)
    sock.close()
    assert port > 0


def test_boot_server_publishes_handles(monkeypatch):
    launcher = _load_launcher()
    server, thread = object(), object()
    monkeypatch.setattr(launcher, "_start_server", lambda sock: (server, thread))

    launcher._boot_server(object())

    assert launcher._SERVER is server
    assert launcher._SERVER_THREAD is thread
    assert launcher._STARTUP_FAILED is False


def test_boot_server_records_failure(monkeypatch):
    launcher = _load_launcher()

    def _fail(sock):
        raise RuntimeError("backend import failed")

    monkeypatch.setattr(launcher, "_start_server", _fail)

    launcher._boot_server(object())

    assert launcher._STARTUP_FAILED is True
    assert launcher._SERVER is None


def test_wait_ready_keeps_waiting_while_backend_is_loading(monkeypatch):
    """冻结包导入可能数分钟：导入期间不能被 120 秒就绪超时误判。"""
    launcher = _load_launcher()
    release = threading.Event()
    boot = threading.Thread(target=release.wait, daemon=True)
    boot.start()
    monkeypatch.setattr(launcher, "_BACKEND_BOOT_THREAD", boot)
    monkeypatch.setattr(launcher, "_BACKEND_BOOT_AT", time.monotonic())
    monkeypatch.setattr(launcher, "_EXIT_REQUESTED", False)
    monkeypatch.setattr(launcher.urllib.request, "urlopen", _always_offline)

    threading.Timer(0.5, release.set).start()
    started = time.monotonic()
    assert launcher._wait_ready(18789, timeout=0.2) is False
    assert time.monotonic() - started >= 0.4


def test_wait_ready_stops_when_user_closes_window(monkeypatch):
    """启动页期间用户关窗：导航等待线程必须立即退出。"""
    launcher = _load_launcher()
    monkeypatch.setattr(launcher, "_EXIT_REQUESTED", True)
    monkeypatch.setattr(launcher.urllib.request, "urlopen", _always_offline)

    started = time.monotonic()
    assert launcher._wait_ready(18789, timeout=10) is False
    assert time.monotonic() - started < 0.2


def _always_offline(*_args, **_kwargs):
    raise OSError("backend not ready")
