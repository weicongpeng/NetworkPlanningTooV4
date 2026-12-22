"""
应用配置
"""

import os
import sys
from typing import List, Optional
from pathlib import Path
from pydantic_settings import BaseSettings
from pydantic import field_validator

from app.core.desktop_profiles import normalize_profile, profile_root_for


def _parse_cors_origins(v: Optional[str]) -> List[str]:
    """解析CORS配置字符串"""
    if v is None:
        return ["http://localhost:5173", "http://127.0.0.1:5173", "http://0.0.0.0:5173"]
    if isinstance(v, str):
        return [origin.strip() for origin in v.split(",")]
    return v


def _bundle_dir() -> Path:
    """只读资源根：PyInstaller 冻结时为解包目录（sys._MEIPASS），否则为仓库根。"""
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
    return Path(__file__).parent.parent.parent.parent


def _data_root() -> Path:
    """可写数据根：NPT_DATA_ROOT 优先；桌面版（NPT_DESKTOP=1）默认
    %APPDATA%/NetworkPlanningTool；其余（服务器/开发）保持仓库根，行为不变。"""
    env_root = os.environ.get("NPT_DATA_ROOT")
    if env_root:
        return Path(env_root)
    if os.environ.get("NPT_DESKTOP", "").strip().lower() in ("1", "true", "yes"):
        appdata = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        return Path(appdata) / "NetworkPlanningTool"
    return _bundle_dir()


# 桌面版没有 .env：默认沿用生产部署的地市清单（广东 21 市），NPT_CITY_PRESETS 仍可覆盖
_DESKTOP_DEFAULT_CITY_PRESETS = (
    "广州,韶关,深圳,珠海,汕头,佛山,江门,湛江,茂名,肇庆,惠州,梅州,"
    "汕尾,河源,阳江,清远,东莞,中山,潮州,揭阳,云浮"
)


def _city_presets_default() -> str:
    if os.environ.get("NPT_DESKTOP", "").strip().lower() in ("1", "true", "yes"):
        return _DESKTOP_DEFAULT_CITY_PRESETS
    return ""


_BUNDLE_DIR = _bundle_dir()
_DATA_ROOT = _data_root()
# 移动端 APK 默认目录：Gradle release 构建输出；可用 NPT_APKS_DIR 覆盖
_MOBILE_APK_DIR = _BUNDLE_DIR / "mobile-app" / "android" / "app" / "build" / "outputs" / "apk" / "release"


def _is_desktop_env() -> bool:
    return os.environ.get("NPT_DESKTOP", "").strip().lower() in ("1", "true", "yes")


def _profile_root() -> Path:
    """业务数据根：桌面形态按运行模式分档（共享/单机物理隔离）；其余形态即 DATA_ROOT。

    配置档由 launcher 读 active_profile.json 后以 NPT_DESKTOP_PROFILE 注入；
    licenses / updates / webview 等机器级数据仍直接放 DATA_ROOT，不在档内。
    """
    if not _is_desktop_env():
        return _DATA_ROOT
    return profile_root_for(_DATA_ROOT, normalize_profile(os.environ.get("NPT_DESKTOP_PROFILE")))


_PROFILE_ROOT = _profile_root()
_DESKTOP_PROFILE = (
    normalize_profile(os.environ.get("NPT_DESKTOP_PROFILE")) if _is_desktop_env() else ""
)


class Settings(BaseSettings):
    """应用配置类"""

    # 项目信息
    PROJECT_NAME: str = "网优引擎"
    VERSION: str = "3.0.0"

    # API配置
    API_V1_STR: str = "/api/v1"

    # CORS配置 - 从环境变量读取
    NPT_CORS_ORIGINS: Optional[str] = None

    # 服务器配置 - 从环境变量读取
    NPT_HOST: str = "0.0.0.0"
    NPT_PORT: int = 8000

    # 目录配置：BUNDLE_DIR 为只读资源根（冻结时 _MEIPASS），DATA_ROOT 为全局可写根
    # 桌面形态下业务数据按配置档隔离（PROFILE_ROOT=DATA_ROOT/profiles/<profile>）：
    # data/uploads/outputs/exports 在档内；授权、OTA、webview 等机器级数据仍在 DATA_ROOT
    BUNDLE_DIR: Path = _BUNDLE_DIR
    DATA_ROOT: Path = _DATA_ROOT
    PROFILE_ROOT: Path = _PROFILE_ROOT
    UPLOAD_DIR: Path = _PROFILE_ROOT / "uploads"
    OUTPUT_DIR: Path = _PROFILE_ROOT / "outputs"
    EXPORT_DIR: Path = _PROFILE_ROOT / "exports"
    LICENSE_DIR: Path = _DATA_ROOT / "licenses"
    DATA_DIR: Path = _PROFILE_ROOT / "data"
    # 移动端 APK 目录默认指向构建输出，环境变量 NPT_APKS_DIR 可覆盖
    NPT_APKS_DIR: Optional[str] = None
    APKS_DIR: Path = _MOBILE_APK_DIR
    DESKTOP_RELEASES_DIR: Path = _DATA_ROOT / "desktop_releases"
    TEMPLATE_DIR: Path = _BUNDLE_DIR / "template"

    # 桌面端当前配置档（shared/standalone），由 NPT_DESKTOP_PROFILE 注入；非桌面为空
    DESKTOP_PROFILE: str = _DESKTOP_PROFILE

    # 许可证配置 - 从环境变量读取
    NPT_LICENSE_SECRET_KEY: str = "network-planning-tool-secret-key-2024"
    NPT_LICENSE_EXPIRY_DAYS: int = 365

    # JWT 认证配置 - 从环境变量读取
    NPT_JWT_SECRET_KEY: str = "network-planning-tool-jwt-secret-key-2024"
    NPT_JWT_ALGORITHM: str = "HS256"
    NPT_JWT_ACCESS_TOKEN_EXPIRE_MINUTES: int = 1440

    # App 端会话有效期（分钟）：移动端关闭后重开/隔夜免登录，默认 365 天。
    # 同时作为 App 端 JWT 有效期与空闲超时阈值；只有用户主动退出才清凭证。
    NPT_APP_SESSION_LIFETIME_MINUTES: int = 525600

    # IM 附件签名直链：共享桌面模式用短时 token 换取二进制流，避免 base64 JSON 膨胀。
    # 未单独配置时回退 JWT 密钥，防止生产漏配导致历史图片全部空白。
    NPT_IM_ATTACHMENT_URL_SECRET: Optional[str] = None
    NPT_IM_ATTACHMENT_URL_TTL_SECONDS: int = 900
    NPT_IM_ATTACHMENT_CACHE_SECONDS: int = 300

    # 会话空闲超时（分钟）：连续无任何请求（含心跳）超过该时长才要求重新登录。
    # 期间换网络/IP（含 IPv4/IPv6 切换）不打断登录态；仅在新设备登录时踢掉旧会话。
    NPT_SESSION_IDLE_TIMEOUT_MINUTES: int = 180

    # 任务配置 - 从环境变量读取
    NPT_MAX_TASKS: int = 10
    NPT_TASK_TIMEOUT: int = 3600
    NPT_MAX_WORKERS: int = 3  # 进程池 Worker 数（4 核 ARM 留 1 核给系统）

    # 高德地图配置 - 从环境变量读取
    NPT_AMAP_API_KEY: str = ""
    NPT_AMAP_SECURITY_CODE: str = ""

    # 百度地图服务端 AK（仅后端代理地名搜索用；浏览器端 AK 不能调 Web 服务）
    NPT_BAIDU_SERVER_AK: str = ""

    # 腾讯位置服务 WebService Key（后端代理搜索/定位/路径规划用）
    NPT_TENCENT_API_KEY: str = ""

    # 运行模式配置 - 从环境变量读取
    NPT_RELOAD: bool = False
    NPT_WORKERS: int = 1

    # 运行形态：桌面离线版（desktop/launcher.py 注入 NPT_DESKTOP=1）
    NPT_DESKTOP: bool = False

    # ===== 桌面版在线授权与 OTA（服务器侧签发 / 客户端侧消费）=====
    # 签发私钥（Ed25519 PEM）：优先环境变量，其次 LICENSE_DIR/license_private_key.pem
    NPT_LICENSE_PRIVATE_KEY: str = ""
    # 授权流程：precreate=管理员预建激活码（默认）；approve=客户端申请→管理员批准
    NPT_DESKTOP_ACTIVATION_MODE: str = "precreate"
    # 默认租约天数（管理员创建授权时可用 lease_days 覆盖）
    NPT_DESKTOP_LEASE_DAYS: int = 30
    # 客户端使用的服务器地址（桌面版 launcher 注入；服务器侧不用）
    NPT_SERVER_URL: str = "https://app.pengwc.asia"
    # 客户端内网直连地址（Tailscale）。留空则自动采用服务端握手公布的 lan_url。
    # 探测通过后才启用，探测失败回退 NPT_SERVER_URL（公网域名）。
    NPT_SERVER_LAN_URL: str = ""
    # 是否允许云端流量（授权/OTA/同步）优先走已探测通的内网直连。
    NPT_LAN_PREFER: bool = True
    # OTA 下载并发分块数（1 = 关闭并行、走单连接）。服务端需支持 Range（已支持）。
    NPT_OTA_CHUNKS: int = 4
    # 客户端更新渠道
    NPT_DESKTOP_CHANNEL: str = "stable"
    # 客户端构建版本（launcher 从打包内的 version.json 注入）
    NPT_DESKTOP_VERSION: str = ""
    # 共享模式后台同步轮询间隔（分钟）：兜底用，正常由 /data/changes 长轮询即时触发
    NPT_DESKTOP_SYNC_INTERVAL_MINUTES: int = 1
    # 本地数据改动后触发上行的防抖秒数（连续写入只同步一次）
    NPT_DESKTOP_SYNC_DEBOUNCE_SECONDS: int = 1

    # ===== 协作沟通（IM）=====
    # 附件目录必须挂 PROFILE_ROOT 下，才能与桌面 shared/standalone 配置档隔离一致
    NPT_IM_ATTACHMENT_DIR: Path = _PROFILE_ROOT / "uploads" / "im"
    # 聊天附件上限：分片上传（2MB/片）后可承载安装包/数据集等大文件；
    # 生产可用 NPT_IM_MAX_FILE_MB 覆盖，注意同时受 relay 每分钟分片数限制。
    NPT_IM_MAX_FILE_MB: int = 512
    # 桌面共享模式：云端附件首次下载后在本地保留的 LRU 上限（MB），0=关闭本地缓存
    NPT_IM_LOCAL_ATTACHMENT_CACHE_MB: int = 2048
    NPT_IM_MESSAGE_PAGE_SIZE: int = 30
    NPT_IM_MAX_MEMBERS_PER_GROUP: int = 200
    # 降级轮询间隔（云 WS 不可用/旧服务端时由 ImHost 使用，单位毫秒）
    NPT_IM_DESKTOP_POLL_MS: int = 1500
    # 桌面共享模式是否启用直连云端 WS 的 IM 推送；关闭后完全退回 relay 轮询
    NPT_IM_CLOUD_WS_ENABLED: bool = True
    # 云 WS 许可鉴权超时（前端与服务端各自有超时，取较小者生效）
    NPT_IM_CLOUD_WS_AUTH_TIMEOUT_MS: int = 8000
    # IM 垃圾自动清理：只清临时/孤儿文件，不动仍被消息引用的合法附件
    NPT_IM_CLEANUP_ENABLED: bool = True
    NPT_IM_CLEANUP_INTERVAL_HOURS: int = 24
    NPT_IM_CLEANUP_INITIAL_DELAY_SECONDS: int = 300
    NPT_IM_ORPHAN_RETENTION_DAYS: int = 90
    NPT_IM_PART_RETENTION_DAYS: int = 7
    NPT_IM_THUMB_RETENTION_DAYS: int = 7
    NPT_IM_SCREENSHOT_RETENTION_DAYS: int = 7

    # 地图默认配置
    DEFAULT_MAP_CENTER: tuple = (39.9042, 116.4074)  # 北京
    DEFAULT_MAP_ZOOM: int = 10

    # PCI规划默认配置
    DEFAULT_PCI_DISTANCE_THRESHOLD: float = 3.0
    DEFAULT_PCI_MODULUS: int = 3

    # 邻区规划默认配置
    DEFAULT_NEIGHBOR_MAX_DISTANCE: float = 10.0
    DEFAULT_NEIGHBOR_MAX_COUNT: int = 32

    # 网优助手 LLM 配置（OpenAI 兼容协议，均可留空=未配置）=====
    # 兼容 DeepSeek/通义千问/豆包/本地 vLLM·Ollama 等任意 OpenAI 协议端点
    NPT_LLM_BASE_URL: str = ""       # 如 https://api.deepseek.com/v1
    NPT_LLM_API_KEY: str = ""
    NPT_LLM_MODEL: str = ""          # 如 deepseek-chat / qwen-plus
    NPT_LLM_TIMEOUT: int = 60        # 单次对话超时（秒）

    # 同类数据集保留份数（同 file_type + 粒度 + 制式）：导入新文件后自动软删更旧的。
    # 0 = 关闭自动清理，全部保留。
    NPT_DATASET_KEEP_LATEST: int = 3

    # 地市预设清单（逗号分隔）：注册/用户管理"地市"下拉的数据源。
    # 生产必须在 .env 中配置（如 NPT_CITY_PRESETS=郑州,洛阳,开封）；
    # 桌面版（NPT_DESKTOP=1）无 .env 时使用默认清单（见 _city_presets_default）。
    NPT_CITY_PRESETS: str = _city_presets_default()

    # APK 下载缓存配置（秒）
    # 默认 3600（1 小时），Cloudflare 边缘节点缓存后同区域下载秒级完成
    # APK 版本很少更新，可以设置较长缓存时间
    APK_CACHE_MAX_AGE: int = 3600

    # 计算属性
    @property
    def BACKEND_CORS_ORIGINS(self) -> List[str]:
        return _parse_cors_origins(self.NPT_CORS_ORIGINS)

    @property
    def HOST(self) -> str:
        return self.NPT_HOST

    @property
    def PORT(self) -> int:
        return self.NPT_PORT

    @property
    def LICENSE_SECRET_KEY(self) -> str:
        return self.NPT_LICENSE_SECRET_KEY

    @property
    def LICENSE_EXPIRY_DAYS(self) -> int:
        return self.NPT_LICENSE_EXPIRY_DAYS

    @property
    def JWT_SECRET_KEY(self) -> str:
        return self.NPT_JWT_SECRET_KEY

    @property
    def IM_ATTACHMENT_URL_SECRET(self) -> str:
        return self.NPT_IM_ATTACHMENT_URL_SECRET or self.JWT_SECRET_KEY

    @property
    def IM_ATTACHMENT_URL_TTL_SECONDS(self) -> int:
        return max(60, int(self.NPT_IM_ATTACHMENT_URL_TTL_SECONDS))

    @property
    def IM_ATTACHMENT_CACHE_SECONDS(self) -> int:
        return max(0, int(self.NPT_IM_ATTACHMENT_CACHE_SECONDS))

    @property
    def JWT_ALGORITHM(self) -> str:
        return self.NPT_JWT_ALGORITHM

    @property
    def JWT_ACCESS_TOKEN_EXPIRE_MINUTES(self) -> int:
        return self.NPT_JWT_ACCESS_TOKEN_EXPIRE_MINUTES

    @property
    def APP_SESSION_LIFETIME_MINUTES(self) -> int:
        return self.NPT_APP_SESSION_LIFETIME_MINUTES

    @property
    def SESSION_IDLE_TIMEOUT_MINUTES(self) -> int:
        return self.NPT_SESSION_IDLE_TIMEOUT_MINUTES

    @property
    def MAX_TASKS(self) -> int:
        return self.NPT_MAX_TASKS

    @property
    def TASK_TIMEOUT(self) -> int:
        return self.NPT_TASK_TIMEOUT

    @property
    def MAX_WORKERS(self) -> int:
        return self.NPT_MAX_WORKERS

    @property
    def AMAP_API_KEY(self) -> str:
        return self.NPT_AMAP_API_KEY

    @property
    def AMAP_SECURITY_CODE(self) -> str:
        return self.NPT_AMAP_SECURITY_CODE

    @property
    def BAIDU_SERVER_AK(self) -> str:
        return self.NPT_BAIDU_SERVER_AK

    @property
    def TENCENT_API_KEY(self) -> str:
        return self.NPT_TENCENT_API_KEY

    @property
    def CITY_PRESETS(self) -> List[str]:
        return [c.strip() for c in (self.NPT_CITY_PRESETS or "").split(",") if c.strip()]

    @field_validator("APKS_DIR", mode="before")
    @classmethod
    def resolve_apks_dir(cls, v, info):
        override = (info.data.get("NPT_APKS_DIR") or "").strip()
        return Path(override) if override else v

    @field_validator("NPT_CORS_ORIGINS", mode="before")
    @classmethod
    def validate_cors_origins(cls, v):
        if v is None:
            # 开发环境默认值
            return "http://localhost:5173,http://127.0.0.1:5173,http://0.0.0.0:5173"
        return v

    @field_validator("NPT_AMAP_API_KEY", mode="before")
    @classmethod
    def validate_amap_key(cls, v):
        if not v:
            # 开发环境使用默认密钥
            return "5299af602f4ee3cd7351c1bc7f32b1cb"
        return v

    @field_validator("NPT_BAIDU_SERVER_AK", mode="before")
    @classmethod
    def validate_baidu_server_ak(cls, v):
        if not v:
            # 出厂默认服务端 AK（仅后端代理地名搜索用）
            return "WGcUlCYkQMVP8HzWVxQPJpd90Rd8FDTp"
        return v

    @field_validator("NPT_TENCENT_API_KEY", mode="before")
    @classmethod
    def validate_tencent_key(cls, v):
        if not v:
            # 出厂默认腾讯 WebService Key（生产环境请用 NPT_TENCENT_API_KEY 覆盖）
            return "JB7BZ-K4GCT-QIKX7-LTZYH-CSNBE-DDFJW"
        return v

    @field_validator("NPT_LICENSE_SECRET_KEY", mode="before")
    @classmethod
    def validate_license_key(cls, v):
        if not v:
            return "network-planning-tool-secret-key-2024"
        return v

    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"
        case_sensitive = True
        extra = "ignore"


settings = Settings()
