"""
SQLAlchemy ORM 模型定义
"""
import json
from datetime import datetime, timezone
from sqlalchemy import (
    Column, Integer, String, Boolean, DateTime, Float, ForeignKey, Index, LargeBinary, Text
)
from sqlalchemy.orm import relationship
from app.core.database import Base


def _utcnow():
    return datetime.now(timezone.utc)


def _serialize_dt(dt: datetime | None) -> str | None:
    """序列化 datetime 为 ISO 字符串，确保时区信息不丢失

    SQLite 存储 datetime 时会丢失 tzinfo，导致 .isoformat() 输出无时区后缀。
    此函数为无时区信息的 datetime 添加 UTC 标记，使前端能正确转换时区。
    """
    if dt is None:
        return None
    if dt.tzinfo is None:
        # SQLite 丢失了时区信息，假定为 UTC
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, autoincrement=True)
    username = Column(String(50), unique=True, nullable=False, index=True)
    password_hash = Column(String(255), nullable=False)
    is_admin = Column(Boolean, default=False, nullable=False)
    is_active = Column(Boolean, default=True, nullable=False)
    # 服务器为桌面端创建的影子账号（不可登录），用于承载桌面端同步上来数据的归属
    is_desktop_shadow = Column(Boolean, default=False, nullable=False)
    must_change_password = Column(Boolean, default=False, nullable=False)
    license_expiry = Column(DateTime, nullable=True)
    # 到期日来源：server=「用户管理」下发（唯一真源）/ license_file=本机授权文件兜底
    # 桌面端启动会用授权文件补缺，但绝不能覆盖 server 值（否则管理员改短的期限失效）
    license_expiry_source = Column(String(16), nullable=True)
    total_usage_seconds = Column(Integer, default=0, nullable=False)
    last_login = Column(DateTime, nullable=True)
    last_login_ip = Column(String(45), nullable=True)
    created_at = Column(DateTime, default=_utcnow, nullable=False)
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    user_type = Column(String(10), default='pc', nullable=False)
    # 用户头像：前端裁剪后的 data:image/...;base64 字符串（限 256KB），NULL 为默认首字母头像
    avatar = Column(Text, nullable=True)
    # 协作沟通昵称：仅 IM 展示名使用，不改动登录账号 username；NULL/空串回落 username
    nickname = Column(String(64), nullable=True)
    # 桌面版登录时选择的运行模式：shared=共享模式（权限/分组与网页端一致）
    # / standalone=单机模式（数据本机私有；权限同样按下方权限位，与网页端一致）。网页端恒为 NULL。
    desktop_run_mode = Column(String(16), nullable=True)
    # 共享模式镜像账号对应的服务器上 user.id。本机 users.id 由本机 SQLite 分配，
    # 与 IM 消息 sender_id / 会话 other_user.id（服务器端 id）不一致会导致气泡左右错位、
    # 头像串号；IM 身份一律用这个字段。
    im_user_id = Column(Integer, nullable=True)

    # 细粒度权限（数据管理/功能页面操作权限，默认全部关闭，管理员自动拥有全部权限）
    # 由管理员在「用户管理 → 编辑」设置，网页端与桌面端（含单机模式）一致生效
    can_data_import = Column(Boolean, default=False, nullable=False)
    can_data_delete = Column(Boolean, default=False, nullable=False)
    can_data_update = Column(Boolean, default=False, nullable=False)
    can_cell_entry = Column(Boolean, default=False, nullable=False)
    can_cell_query_update = Column(Boolean, default=False, nullable=False)
    # 网优助手功能权限（对话/基站参数·指标数据集/大模型配置），管理员自动拥有
    can_assistant = Column(Boolean, default=False, nullable=False)

    sessions = relationship("UserSession", back_populates="user", lazy="dynamic")

    def to_dict(self):
        return {
            "id": self.id,
            "username": self.username,
            "is_admin": self.is_admin,
            "is_active": self.is_active,
            "must_change_password": self.must_change_password,
            "license_expiry": _serialize_dt(self.license_expiry),
            "total_usage_seconds": self.total_usage_seconds,
            "last_login": _serialize_dt(self.last_login),
            "last_login_ip": self.last_login_ip,
            "created_at": _serialize_dt(self.created_at),
            "city": self.city,
            "operator": self.operator,
            "user_type": self.user_type,
            "avatar": self.avatar,
            "nickname": self.nickname,
            "is_desktop_shadow": self.is_desktop_shadow,
            "desktop_run_mode": self.desktop_run_mode,
            # 桌面共享模式：本机镜像账号 id 与服务器账号 id 不同，IM 身份必须用后者
            "im_user_id": getattr(self, "im_user_id", None),
            "can_data_import": self.can_data_import,
            "can_data_delete": self.can_data_delete,
            "can_data_update": self.can_data_update,
            "can_cell_entry": self.can_cell_entry,
            "can_cell_query_update": self.can_cell_query_update,
            "can_assistant": self.can_assistant,
        }


class UserSession(Base):
    __tablename__ = "user_sessions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    token_jti = Column(String(255), unique=True, nullable=False, index=True)
    ip_address = Column(String(45), nullable=True)
    client_type = Column(String(10), default='pc', nullable=False)
    login_time = Column(DateTime, default=_utcnow, nullable=False)
    logout_time = Column(DateTime, nullable=True)
    last_activity = Column(DateTime, default=_utcnow, nullable=False)
    # 使用时长已结算到该时刻（增量结算标记，避免重复累加；与登录态无关）
    usage_accounted_at = Column(DateTime, nullable=True)

    # IM 在线状态每次会话列表 / 通讯录 / 群成员都要按 logout_time + last_activity 扫描
    __table_args__ = (
        Index("idx_session_online", "logout_time", "last_activity"),
    )

    user = relationship("User", back_populates="sessions")

    def to_dict(self):
        return {
            "id": self.id,
            "user_id": self.user_id,
            "token_jti": self.token_jti,
            "login_time": _serialize_dt(self.login_time),
            "logout_time": _serialize_dt(self.logout_time),
            "last_activity": _serialize_dt(self.last_activity),
            "ip_address": self.ip_address,
            "client_type": self.client_type,
        }


class Workbook(Base):
    """工参工作簿元数据"""
    __tablename__ = "workbooks"

    id = Column(String(36), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True, index=True)
    operator = Column(String(50), nullable=True)
    name = Column(String(255), nullable=False)
    file_type = Column(String(50), nullable=False)
    network_types = Column(Text, nullable=True)
    status = Column(String(20), nullable=False, default="processing")
    size = Column(Integer, nullable=True)
    original_path = Column(Text, nullable=True)
    metadata_json = Column(Text, nullable=True)
    error_message = Column(Text, nullable=True)
    remark = Column(Text, nullable=True)
    created_at = Column(String(30), nullable=False)
    updated_at = Column(String(30), nullable=True)
    # 软删除标记：非空表示已从列表移除、行数据正由后台分批物理清理。
    # 大表（station_metric_rows 可达数百万行）不能在一次请求里同步删完，
    # 先打标记让列表立即消失，再交给后台小事务清理。
    deleted_at = Column(String(30), nullable=True)

    __table_args__ = (
        Index("idx_workbooks_user_type", "user_id", "file_type"),
    )


class Site(Base):
    """站点"""
    __tablename__ = "sites"

    id = Column(Integer, primary_key=True, autoincrement=True)
    workbook_id = Column(String(36), ForeignKey("workbooks.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True, index=True)
    operator = Column(String(50), nullable=True)
    site_id = Column(String(100), nullable=False)
    name = Column(String(255), nullable=True)
    longitude = Column(Float, nullable=True)
    latitude = Column(Float, nullable=True)
    network_type = Column(String(10), nullable=False)
    managed_element_id = Column(String(100), nullable=True)
    mcc = Column(String(10), nullable=True)
    mnc = Column(String(10), nullable=True)

    __table_args__ = (
        Index("idx_sites_user_workbook", "user_id", "workbook_id"),
        Index("idx_sites_network_coords", "network_type", "latitude", "longitude"),
    )


class Sector(Base):
    """扇区"""
    __tablename__ = "sectors"

    id = Column(Integer, primary_key=True, autoincrement=True)
    site_id_fk = Column(Integer, ForeignKey("sites.id"), nullable=True)
    workbook_id = Column(String(36), ForeignKey("workbooks.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True, index=True)
    operator = Column(String(50), nullable=True)
    operator_name = Column(String(50), nullable=True)  # 全量工参「运营商」列，仅用于展示
    sector_id = Column(String(100), nullable=False)
    name = Column(String(255), nullable=True)
    longitude = Column(Float, nullable=True)
    latitude = Column(Float, nullable=True)
    azimuth = Column(Float, nullable=True)
    beamwidth = Column(Float, nullable=True, default=65.0)
    height = Column(Float, nullable=True)
    pci = Column(Integer, nullable=True)
    tac = Column(Integer, nullable=True)
    frequency = Column(Float, nullable=True)
    # 外部数据一致性核查用（工参侧）：上行载频/上下行系统带宽/SSB频点。
    # frequency 对 LTE 是下行 EARFCN、对 NR 是 SSB 频点；ssb_frequency 显式存 NR SSB，
    # 避免核查引擎按制式猜测。源列当前可能为空，用户补值后重新导入生效。
    ul_frequency = Column(Float, nullable=True)
    ul_bandwidth = Column(String(32), nullable=True)
    dl_bandwidth = Column(String(32), nullable=True)
    ssb_frequency = Column(Float, nullable=True)
    cell_cover_type = Column(Integer, nullable=True, default=1)
    is_shared = Column(String(10), nullable=True)
    first_group = Column(String(100), nullable=True)
    second_group = Column(String(100), nullable=True)
    mcc = Column(String(10), nullable=True)
    mnc = Column(String(10), nullable=True)
    # 诊断用功率/天线通道（全量工参原值）：4G 功率单位 dBm，5G 功率单位 0.1dBm；
    # tx_antenna_ports 为 4G 发射天线端口配置原文（如 "1;0;0;1"），aau_channels 为 5G AAU 信道数
    tx_antenna_ports = Column(String(32), nullable=True)
    aau_channels = Column(Integer, nullable=True)
    rs_power = Column(Float, nullable=True)
    max_tx_power = Column(Float, nullable=True)
    actual_tx_power = Column(Float, nullable=True)

    __table_args__ = (
        Index("idx_sectors_user_workbook", "user_id", "workbook_id"),
        Index("idx_sectors_site", "site_id_fk"),
        Index("idx_sectors_pci", "workbook_id", "pci"),
        Index("idx_sectors_name", "name"),
    )


class GeoFile(Base):
    """地理化数据文件元数据"""
    __tablename__ = "geo_files"

    id = Column(String(36), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    filename = Column(String(255), nullable=False)
    file_path = Column(Text, nullable=False)
    geometry_type = Column(String(20), nullable=False)
    field_mapping = Column(Text, nullable=True)
    point_count = Column(Integer, nullable=True)
    bbox = Column(Text, nullable=True)
    file_size = Column(Integer, nullable=True)
    # 导入提醒（JSON 数组，如 coord_zero）：非致命问题，前端黄色提示；NULL=存量未检查
    import_warnings = Column(Text, nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_geo_files_user", "user_id"),
    )


class Layer(Base):
    """图层文件元数据"""
    __tablename__ = "layers"

    id = Column(String(36), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    name = Column(String(255), nullable=False)
    file_path = Column(Text, nullable=False)
    layer_type = Column(String(20), nullable=False)
    geometry_type = Column(String(20), nullable=False)
    feature_count = Column(Integer, nullable=True)
    bbox = Column(Text, nullable=True)
    file_size = Column(Integer, nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_layers_user", "user_id"),
    )


class UserSettings(Base):
    """用户个性化设置（地图图层状态等）"""
    __tablename__ = "user_settings"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    settings_json = Column(Text, nullable=False, default="{}")
    updated_at = Column(String(30), nullable=False)

    user = relationship("User", backref="settings", uselist=False)

    def to_dict(self):
        return {
            "user_id": self.user_id,
            "settings": json.loads(self.settings_json) if self.settings_json else {},
            "updated_at": self.updated_at,
        }


class SystemSetting(Base):
    """全局系统设置（键值对，全站唯一一份，非按用户）。

    当前用于承载全局授权期限：授权是对**所有用户**生效的系统级设置，
    不能存在某个用户行上（否则管理员改自己的期限不影响别人）。
    个别用户的例外期限仍放在 users.license_expiry。
    """
    __tablename__ = "system_settings"

    key = Column(String(64), primary_key=True)
    value = Column(Text, nullable=True)
    updated_at = Column(String(30), nullable=False)


class TaskResult(Base):
    """规划任务结果持久化"""
    __tablename__ = "task_results"

    id = Column(Integer, primary_key=True, autoincrement=True)
    task_id = Column(String(36), unique=True, nullable=False, index=True)
    task_type = Column(String(50), nullable=False)
    task_name = Column(String(255), nullable=True)
    user_name = Column(String(50), nullable=True)
    # 任务发起时的组快照（执行线程不反查用户表）；NULL=存量任务
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    config_json = Column(Text, nullable=True)
    result_json = Column(Text, nullable=True)
    # 历史列表专用轻量元数据：避免为了摘要/已应用状态解析整份 result_json
    summary_json = Column(Text, nullable=True)
    applied_values_json = Column(Text, nullable=True)
    # 明细行索引是否已建好（0/1）；旧任务由后台回填
    rows_ready = Column(Integer, nullable=False, default=0)
    status = Column(String(20), nullable=False, default="completed")
    progress = Column(Float, default=100.0)
    error_message = Column(Text, nullable=True)
    is_applied = Column(Integer, default=0)  # 0=未应用, 1=已应用
    # 参与规划的小区数量（列表展示用；镜像任务无本机 result_json 时靠它显示「小区数量」）
    cell_count = Column(Integer, nullable=True)
    created_at = Column(String(30), nullable=False)
    completed_at = Column(String(30), nullable=True)
    # 任务来源：local=本机创建 / shared=同组共享同步进来的镜像（桌面端用；
    # 镜像行只读，结果在查看/导出时按需从服务器拉取，不参与上行推送）
    origin = Column(String(10), nullable=False, default="local")

    __table_args__ = (
        Index("idx_task_results_type", "task_type"),
        Index("idx_task_results_created", "created_at"),
    )


class TaskResultRow(Base):
    """任务结果明细行索引：把大 JSON 拆成可按页/按条件查询的行。

    大结果仍保留在 result_json/sidecar 供导出与旧客户端使用；本表只服务
    结果页分页、搜索与地图按需加载，避免每次查看都解析整份 JSON。
    """
    __tablename__ = "task_result_rows"

    id = Column(Integer, primary_key=True, autoincrement=True)
    task_id = Column(String(36), nullable=False)
    seq = Column(Integer, nullable=False)
    # PCI 核查按类别分 Tab；其余任务为 NULL
    category = Column(String(40), nullable=True)
    # 邻区规划（扁平关系行）
    relation_type = Column(String(40), nullable=True)
    source_site = Column(String(64), nullable=True)
    source_cell = Column(String(64), nullable=True)
    source_name = Column(String(255), nullable=True)
    source_pci = Column(String(40), nullable=True)
    source_freq = Column(String(40), nullable=True)
    target_site = Column(String(64), nullable=True)
    target_cell = Column(String(64), nullable=True)
    target_name = Column(String(255), nullable=True)
    target_pci = Column(String(40), nullable=True)
    target_freq = Column(String(40), nullable=True)
    distance = Column(String(40), nullable=True)
    # 邻区核查（结果表搜索列）
    a_site_name = Column(String(255), nullable=True)
    b_site_name = Column(String(255), nullable=True)
    a_vendor = Column(String(100), nullable=True)
    b_vendor = Column(String(100), nullable=True)
    a_coverage_type = Column(String(40), nullable=True)
    b_coverage_type = Column(String(40), nullable=True)
    neighbor_count = Column(String(40), nullable=True)
    rule = Column(String(100), nullable=True)
    cell_key = Column(String(100), nullable=True)
    field = Column(String(100), nullable=True)
    external_value = Column(String(100), nullable=True)
    workparams_value = Column(String(100), nullable=True)
    source_file = Column(String(255), nullable=True)
    reason = Column(String(500), nullable=True)
    # TAC 核查/规划（小区行）
    first_group = Column(String(100), nullable=True)
    site_id = Column(String(64), nullable=True)
    site_name = Column(String(255), nullable=True)
    sector_id = Column(String(64), nullable=True)
    sector_name = Column(String(255), nullable=True)
    network_type = Column(String(20), nullable=True)
    longitude = Column(String(40), nullable=True)
    latitude = Column(String(40), nullable=True)
    tac = Column(String(40), nullable=True)
    existing_tac = Column(String(40), nullable=True)
    tac_consistent = Column(String(20), nullable=True)
    is_singularity = Column(String(20), nullable=True)
    suggested_tac = Column(String(40), nullable=True)
    matched = Column(String(20), nullable=True)
    # 完整行（zlib 压缩）：覆盖搜索列之外的展示字段与地图附加信息
    record_blob = Column(LargeBinary, nullable=False)

    __table_args__ = (
        Index("idx_task_result_rows_task_seq", "task_id", "seq", unique=True),
        Index("idx_task_result_rows_task_source", "task_id", "source_site", "source_cell"),
        Index("idx_task_result_rows_task_category", "task_id", "category", "seq"),
        Index("idx_task_result_rows_task_site", "task_id", "site_id", "sector_id"),
    )


class TaskResultSourceGroup(Base):
    """邻区结果的源小区分组索引（供结果表按源小区快速分页）。"""
    __tablename__ = "task_result_source_groups"

    id = Column(Integer, primary_key=True, autoincrement=True)
    task_id = Column(String(36), nullable=False)
    seq = Column(Integer, nullable=False)
    source_site = Column(String(64), nullable=True)
    source_cell = Column(String(64), nullable=True)
    source_name = Column(String(255), nullable=True)
    source_pci = Column(String(40), nullable=True)
    source_freq = Column(String(40), nullable=True)
    relation_type = Column(String(40), nullable=True)
    row_count = Column(Integer, nullable=False, default=0)
    first_seq = Column(Integer, nullable=False, default=0)

    __table_args__ = (
        Index("idx_task_result_groups_task_seq", "task_id", "seq", unique=True),
    )


class AppVersion(Base):
    """APP 版本记录"""
    __tablename__ = "app_versions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    version = Column(String(20), nullable=False, index=True)
    changelog = Column(Text, nullable=True)
    apk_filename = Column(String(255), nullable=False)
    apk_path = Column(Text, nullable=False)
    file_size = Column(Integer, nullable=True)
    is_latest = Column(Boolean, default=False, nullable=False)
    download_count = Column(Integer, default=0, nullable=True)
    created_at = Column(String(30), nullable=False)
    updated_at = Column(String(30), nullable=True)

    def to_dict(self):
        return {
            "id": self.id,
            "version": self.version,
            "changelog": self.changelog,
            "apk_filename": self.apk_filename,
            "apk_path": self.apk_path,
            "file_size": self.file_size,
            "is_latest": self.is_latest,
            "download_count": self.download_count or 0,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


class DesktopLicense(Base):
    """桌面版在线授权记录（按用户授权，许可文件绑定机器码，租约制）

    两种来源：precreate（管理员预建激活码）/ approve（客户端申请后管理员批准）。
    状态：pending（待批准）/ issued（已生成激活码待激活）/ active（已绑定机器）/
          rejected（已拒绝）/ disabled（已禁用）。
    """
    __tablename__ = "desktop_licenses"

    id = Column(Integer, primary_key=True, autoincrement=True)
    activation_code = Column(String(32), nullable=True, unique=True, index=True)
    licensee_username = Column(String(100), nullable=False)
    organization = Column(String(200), nullable=True)
    machine_code = Column(String(64), nullable=True, index=True)
    # 运行模式：standalone=单机授权（需管理员批准）/ shared=共享模式登录时自动签发
    mode = Column(String(16), nullable=False, default="standalone", index=True)
    # 绑定的网页端账号：桌面端与网页端共用同一账号权限与数据组
    username = Column(String(100), nullable=True, index=True)
    user_id = Column(Integer, nullable=True, index=True)
    status = Column(String(16), nullable=False, default="issued", index=True)
    # 凭证轮换号：禁用 / 解绑 / 重发激活码时递增，写进签名许可。
    # 服务端验签时比对，旧 .nptlic 即使没过期也不能再用于登录、续期和数据访问。
    credential_version = Column(Integer, nullable=False, default=1)
    source = Column(String(10), nullable=False, default="precreate")
    lease_days = Column(Integer, nullable=False, default=30)
    expire_date = Column(String(10), nullable=True)
    # 该桌面端所属数据组（地市+运营商）：为空时由桌面端自选并在首次同步时绑定，
    # 非空时以服务器为准（管理员可在「桌面授权」页修改/解绑）。
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    request_token = Column(String(64), nullable=True, unique=True)
    applied_note = Column(Text, nullable=True)
    review_note = Column(Text, nullable=True)
    note = Column(Text, nullable=True)
    created_by = Column(String(100), nullable=True)
    approved_by = Column(String(100), nullable=True)
    client_version = Column(String(30), nullable=True)
    hostname = Column(String(100), nullable=True)
    renewal_count = Column(Integer, nullable=False, default=0)
    # 历史登录次数（单机模式每次登录累加）与最近登录时间
    login_count = Column(Integer, nullable=False, default=0)
    last_login_at = Column(String(30), nullable=True)
    # 单机用户无操作自动退出登录的时长（天），默认 2 天，随许可下发到本机
    idle_logout_days = Column(Integer, nullable=False, default=2)
    created_at = Column(String(30), nullable=False)
    activated_at = Column(String(30), nullable=True)
    machine_bound_at = Column(String(30), nullable=True)
    last_renewed_at = Column(String(30), nullable=True)
    disabled_at = Column(String(30), nullable=True)
    updated_at = Column(String(30), nullable=True)

    def to_dict(self):
        return {
            "id": self.id,
            "activation_code": self.activation_code,
            "licensee_username": self.licensee_username,
            "organization": self.organization,
            "machine_code": self.machine_code,
            "mode": self.mode,
            "username": self.username,
            "user_id": self.user_id,
            "status": self.status,
            "credential_version": self.credential_version or 1,
            "source": self.source,
            "lease_days": self.lease_days,
            "login_count": self.login_count or 0,
            "last_login_at": self.last_login_at,
            "idle_logout_days": self.idle_logout_days if self.idle_logout_days is not None else 2,
            "expire_date": self.expire_date,
            "city": self.city,
            "operator": self.operator,
            "request_id": self.request_token,
            "applied_note": self.applied_note,
            "review_note": self.review_note,
            "note": self.note,
            "created_by": self.created_by,
            "approved_by": self.approved_by,
            "client_version": self.client_version,
            "hostname": self.hostname,
            "renewal_count": self.renewal_count or 0,
            "created_at": self.created_at,
            "activated_at": self.activated_at,
            "machine_bound_at": self.machine_bound_at,
            "last_renewed_at": self.last_renewed_at,
            "disabled_at": self.disabled_at,
            "updated_at": self.updated_at,
        }


class DesktopRelease(Base):
    """Windows 桌面版安装包版本记录（OTA 分发）"""
    __tablename__ = "desktop_releases"

    id = Column(Integer, primary_key=True, autoincrement=True)
    version = Column(String(30), nullable=False, index=True)
    channel = Column(String(20), nullable=False, default="stable", index=True)
    filename = Column(String(255), nullable=False)
    file_path = Column(Text, nullable=False)
    file_size = Column(Integer, nullable=True)
    sha256 = Column(String(64), nullable=True)
    release_notes = Column(Text, nullable=True)
    # 强制更新已下线（新版本只提示、可关闭）；列保留仅因 SQLite 不便下线，不再读写
    is_latest = Column(Boolean, nullable=False, default=False)
    download_count = Column(Integer, nullable=True, default=0)
    created_by = Column(String(100), nullable=True)
    created_at = Column(String(30), nullable=False)
    updated_at = Column(String(30), nullable=True)

    def to_dict(self):
        return {
            "id": self.id,
            "version": self.version,
            "channel": self.channel,
            "filename": self.filename,
            "file_path": self.file_path,
            "file_size": self.file_size,
            "sha256": self.sha256,
            "release_notes": self.release_notes,
            "is_latest": bool(self.is_latest),
            "download_count": self.download_count or 0,
            "created_by": self.created_by,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


class DatasetRevision(Base):
    """数据集修订号：桌面端共享模式下判断「服务器上的数据是否更新过」的唯一依据。

    一个数据集（index.json 中的数据条目 id）一条记录。
    rev 单调递增，任何改变数据集内容的写入都要 bump（详见 dataset_revision_service）：
    上传完成 / 图层整层与增量保存 / PCI·TAC 应用到工参 / 小区批量更新 / 删除（墓碑）/ 组迁移。
    deleted 为墓碑：不写墓碑的话，客户端本地删除会被当成「本地新建」被再次推上来。
    """
    __tablename__ = "dataset_revisions"

    data_id = Column(String(36), primary_key=True)
    rev = Column(Integer, nullable=False, default=0)
    sha256 = Column(String(64), nullable=True)
    deleted = Column(Boolean, nullable=False, default=False)
    updated_by = Column(String(100), nullable=True)
    updated_at = Column(String(30), nullable=True)
    # 组归属快照：删除后数据集不再出现在索引里，只有靠这里才知道墓碑属于哪个组，
    # 桌面端才能在清单里收到"服务器上这条已被删除"。
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)

    def to_dict(self):
        return {
            "data_id": self.data_id,
            "rev": self.rev,
            "sha256": self.sha256,
            "deleted": bool(self.deleted),
            "updated_by": self.updated_by,
            "updated_at": self.updated_at,
            "city": self.city,
            "operator": self.operator,
        }


class StationParamRow(Base):
    """网优助手-基站无线参数（一行一个小区，参数为动态 KV）

    全量工参(Site/Sector)是小区基础规划数据；本表存网管配置的无线参数
    （功率、切换门限、重选参数等），列随网管版本变化，故动态参数存 params_json。
    """
    __tablename__ = "station_param_rows"

    id = Column(Integer, primary_key=True, autoincrement=True)
    workbook_id = Column(String(36), ForeignKey("workbooks.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    cell_name = Column(String(255), nullable=True, index=True)
    site_id = Column(String(100), nullable=True)
    cell_id = Column(String(100), nullable=True)
    network_type = Column(String(10), nullable=True)
    # 统一主键（RANCM 真实导出）：LTE=(enb_id,cell_id)，NR=(mcc,mnc,gnb_id,cell_id)
    enb_id = Column(String(100), nullable=True)
    gnb_id = Column(String(100), nullable=True)
    mcc = Column(String(10), nullable=True)
    mnc = Column(String(10), nullable=True)
    ne_type = Column(String(20), nullable=True)  # SDR / ITBBU
    ldn = Column(Text, nullable=True)
    params_json = Column(Text, nullable=False, default="{}")
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_param_rows_user_cell", "user_id", "cell_name"),
        Index("idx_param_rows_lte_key", "city", "operator", "enb_id", "cell_id"),
        Index("idx_param_rows_nr_key", "city", "operator", "mcc", "mnc", "gnb_id", "cell_id"),
    )


class StationMetricRow(Base):
    """网优助手-基站性能指标（长表：一行 = 小区 × 时间 × 指标）

    长表而非宽表：指标列随网管/粒度（月/天/小时/忙时）变化，
    宽表要频繁改表结构；长表 + 索引在 SQLite 百万级下查询足够快。
    """
    __tablename__ = "station_metric_rows"

    id = Column(Integer, primary_key=True, autoincrement=True)
    workbook_id = Column(String(36), ForeignKey("workbooks.id"), nullable=False, index=True)
    # user_id 单列索引被 idx_metric_rows_query(user_id, ...) 前缀覆盖，不再单独建
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=False)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    cell_name = Column(String(255), nullable=False, index=True)
    site_id = Column(String(100), nullable=True)
    cell_id = Column(String(100), nullable=True)
    granularity = Column(String(10), nullable=True)  # hour/day/month/busy_hour
    metric_time = Column(DateTime, nullable=False, index=True)
    metric_name = Column(String(100), nullable=False, index=True)
    # 口径 ID（来自指标注册表，如 call_drop_rate）；解析不出的列留空，按原始列名查询
    metric_id = Column(String(64), nullable=True, index=True)
    metric_value = Column(Float, nullable=True)
    # 制式快照（LTE/NR）：入库时按小区名从全量工参回填，基线查询可直接过滤，
    # 不必对千万行长表做 sectors 窗口函数关联（诊断基线 >30s 超时的根因修复）
    network_type = Column(String(10), nullable=True)
    # 统一主键（RANCM 指标）：LTE 取 eNodeBId 列，NR 取 网元ID(gNodeB)+DU物理小区ID
    enb_id = Column(String(100), nullable=True)
    gnb_id = Column(String(100), nullable=True)
    mcc = Column(String(10), nullable=True)
    mnc = Column(String(10), nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_metric_rows_query", "user_id", "cell_name", "metric_name", "metric_time"),
        # 单小区诊断/趋势覆盖索引：组+小区+粒度+时间窗定位，尾部带 metric_id/metric_value，
        # 聚合全程索引扫描不回表（1780 万行同组时 summary/trend 毫秒级）
        Index("idx_metric_rows_cell_cov",
              "city", "operator", "cell_name", "granularity", "metric_time",
              "metric_id", "metric_value"),
        # 同制式基线覆盖索引：同制式全分区聚合（基线窗口常等于全量分区）同样不回表
        Index("idx_metric_rows_nt_cov",
              "city", "operator", "network_type", "granularity", "metric_time",
              "metric_id", "metric_value"),
    )


class StationAlarmRow(Base):
    """网优助手-历史告警（网管导出，一行一条告警）

    小区身份：仅小区级告警（object_type=CELL）填 cell_name；站点/BBU/单板级告警 cell_name 为空，
    查询时经 ne_id 与全量工参站点关联到小区（LTE 用 sites.managed_element_id，NR 用 sites.site_id）。
    """
    __tablename__ = "station_alarm_rows"

    id = Column(Integer, primary_key=True, autoincrement=True)
    workbook_id = Column(String(36), ForeignKey("workbooks.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    cell_name = Column(String(255), nullable=True)
    # LTE / NR / NBIOT；平台与 BBU 公共告警为空
    network_type = Column(String(10), nullable=True)
    # 告警对象类型：CELL / RU / SDR / ITBBU / PHUB
    object_type = Column(String(20), nullable=True)
    object_name = Column(String(255), nullable=True)
    # 网元 ID（eNBId / gNBId），站点级告警靠它关联工参站点
    ne_id = Column(String(100), nullable=True)
    ne_name = Column(String(255), nullable=True)
    alarm_name = Column(String(255), nullable=False)
    alarm_code = Column(String(64), nullable=True)
    # 1=严重 2=主要 3=次要 4=警告；无法识别为空（原文在 extra_json.severity_raw）
    severity = Column(Integer, nullable=True)
    occur_time = Column(DateTime, nullable=False)
    clear_time = Column(DateTime, nullable=True)
    duration_min = Column(Integer, nullable=True)
    fault_l1 = Column(String(100), nullable=True)
    fault_l2 = Column(String(100), nullable=True)
    # 根因分析结果 / 站点名称(局向) / 定位信息 / DN / 资源类型 等原文
    extra_json = Column(Text, nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_alarm_rows_cell", "city", "operator", "cell_name", "occur_time"),
        Index("idx_alarm_rows_ne", "city", "operator", "ne_id", "occur_time"),
    )


class StationNeighborRow(Base):
    """网优助手-邻区关系（一行一条源→目标邻区对）

    表头口径与邻区规划结果导出一致（task_manager.export_result / NEIGHBOR 分支），
    频点和 PCI 存原文字符串，避免 Excel 数值读成 '880.0' 后丢失身份口径。
    """
    __tablename__ = "station_neighbor_rows"

    id = Column(Integer, primary_key=True, autoincrement=True)
    workbook_id = Column(String(36), ForeignKey("workbooks.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # 数据所属组（地市+运营商）归属快照；NULL=存量数据，仅管理员可见
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    relation_type = Column(String(32), nullable=True)
    source_site_id = Column(String(100), nullable=True)
    source_cell_id = Column(String(100), nullable=True)
    source_cell_name = Column(String(255), nullable=True, index=True)
    source_frequency = Column(String(64), nullable=True)
    source_pci = Column(String(64), nullable=True)
    target_site_id = Column(String(100), nullable=True)
    target_cell_id = Column(String(100), nullable=True)
    target_cell_name = Column(String(255), nullable=True, index=True)
    target_frequency = Column(String(64), nullable=True)
    target_pci = Column(String(64), nullable=True)
    distance_km = Column(Float, nullable=True)
    bearing = Column(Float, nullable=True)
    # 统一主键（RANCM 真实导出，按 sheet 分派）：LTE=(enb_id,cell_id)，NR=(mcc,mnc,gnb_id,cell_id)
    source_enb_id = Column(String(100), nullable=True)
    source_gnb_id = Column(String(100), nullable=True)
    source_mcc = Column(String(10), nullable=True)
    source_mnc = Column(String(10), nullable=True)
    target_enb_id = Column(String(100), nullable=True)
    target_gnb_id = Column(String(100), nullable=True)
    target_mcc = Column(String(10), nullable=True)
    target_mnc = Column(String(10), nullable=True)
    relation_sheet = Column(String(64), nullable=True)  # 来源 sheet 名
    is_external = Column(Integer, nullable=True, default=0)  # 目标小区不在本地工参=1
    # 未映射的原文列（网管导出多出的列按原文保真，不丢数据）
    extra_json = Column(Text, nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_neighbor_rows_source", "city", "operator", "source_cell_name"),
        Index("idx_neighbor_rows_target", "city", "operator", "target_cell_name"),
        Index("idx_neighbor_rows_src_lte", "city", "operator", "source_enb_id", "source_cell_id"),
        Index("idx_neighbor_rows_src_nr", "city", "operator", "source_mcc", "source_mnc",
              "source_gnb_id", "source_cell_id"),
        # 反向邻区（单向核查/反向计数）按目标主键查询，无索引时百万行全表扫描
        Index("idx_neighbor_rows_tgt_lte", "city", "operator", "target_enb_id", "target_cell_id"),
        Index("idx_neighbor_rows_tgt_nr", "city", "operator", "target_gnb_id", "target_cell_id"),
    )


class StationExternalRow(Base):
    """网优助手-外部小区（RANCM External* sheet，供外部数据一致性核查）

    一行一个外部小区配置快照。主键：LTE=(enb_id,cell_id)，NR=(mcc,mnc,gnb_id,cell_id)。
    比对字段存原文（频点/带宽/PCI/TAC/PLMN/SSB），核查时归一化后与工参比对。
    本期只入库存储，核查引擎下一期实现。
    """
    __tablename__ = "station_external_rows"

    id = Column(Integer, primary_key=True, autoincrement=True)
    workbook_id = Column(String(36), ForeignKey("workbooks.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    relation_sheet = Column(String(64), nullable=True)  # ExternalEUtranCellFDDLTE 等
    network_type = Column(String(10), nullable=True)  # 外部小区制式 LTE/NR
    # 源基站（哪个基站定义了这个外部邻区），主键仍为下面的目标外部小区
    source_enb_id = Column(String(100), nullable=True)
    source_gnb_id = Column(String(100), nullable=True)
    source_mcc = Column(String(10), nullable=True)
    source_mnc = Column(String(10), nullable=True)
    # 主键
    enb_id = Column(String(100), nullable=True)
    gnb_id = Column(String(100), nullable=True)
    cell_id = Column(String(100), nullable=True)
    mcc = Column(String(10), nullable=True)
    mnc = Column(String(10), nullable=True)
    plmn = Column(String(20), nullable=True)  # 原文 PLMN（460-01）
    cell_name = Column(String(255), nullable=True)  # 用户标识/小区名（如有）
    # 比对字段原文
    ul_freq = Column(String(64), nullable=True)
    dl_freq = Column(String(64), nullable=True)
    ul_bw = Column(String(64), nullable=True)
    dl_bw = Column(String(64), nullable=True)
    pci = Column(String(64), nullable=True)
    tac = Column(String(64), nullable=True)
    ssb_freq = Column(String(64), nullable=True)
    extra_json = Column(Text, nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_external_rows_lte", "city", "operator", "enb_id", "cell_id"),
        Index("idx_external_rows_nr", "city", "operator", "mcc", "mnc", "gnb_id", "cell_id"),
        Index("idx_external_rows_source_lte", "city", "operator", "source_enb_id"),
        Index("idx_external_rows_source_nr", "city", "operator", "source_gnb_id"),
    )


class AssistantReport(Base):
    """网优助手诊断报告（按地市+运营商组隔离，作为历史案例库）。"""
    __tablename__ = "assistant_reports"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=True, index=True)
    username = Column(String(50), nullable=True)
    city = Column(String(100), nullable=True, index=True)
    operator = Column(String(50), nullable=True)
    cell_name = Column(String(255), nullable=False, index=True)
    network_type = Column(String(10), nullable=True)
    window_start = Column(String(30), nullable=True)
    window_end = Column(String(30), nullable=True)
    report_json = Column(Text, nullable=False)
    rule_ids_json = Column(Text, nullable=True)
    model = Column(String(100), nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_assistant_reports_group_cell", "city", "operator", "cell_name"),
    )


class AssistantCallLog(Base):
    """网优助手调用日志（审计与评测集积累；按地市+运营商组隔离）。"""
    __tablename__ = "assistant_call_logs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=True, index=True)
    username = Column(String(50), nullable=True)
    city = Column(String(100), nullable=True, index=True)
    operator = Column(String(50), nullable=True)
    kind = Column(String(20), nullable=False)          # chat / diagnose
    question = Column(Text, nullable=True)
    tools_json = Column(Text, nullable=True)
    report_id = Column(Integer, nullable=True)
    model = Column(String(100), nullable=True)
    elapsed_ms = Column(Integer, nullable=True)
    error = Column(Text, nullable=True)
    created_at = Column(String(30), nullable=False)

    __table_args__ = (
        Index("idx_assistant_call_logs_group", "city", "operator", "created_at"),
    )


def _utcnow_iso() -> str:
    """协作沟通模块统一时间格式（与业务表 String(30) 约定一致）。"""
    return datetime.now(timezone.utc).isoformat()


class ImConversation(Base):
    """协作沟通 - 会话。

    kind: direct(单聊) / auto_group(按地市+运营商自动群) / custom_group(自建跨组群)
    group_key 为幂等唯一键：direct = d:<小uid>:<大uid>，
    auto_group = g:<city>:<operator>；custom_group 为 NULL。
    """
    __tablename__ = "im_conversations"

    id = Column(Integer, primary_key=True, autoincrement=True)
    kind = Column(String(20), nullable=False, index=True)
    group_key = Column(String(191), nullable=True)
    name = Column(String(128), nullable=True)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    # 群头像（仅自建群可改）：前端裁剪后的 data:image/...;base64 字符串，NULL 为默认群图标
    avatar = Column(Text, nullable=True)
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    last_message_id = Column(Integer, nullable=True)
    last_message_at = Column(String(30), nullable=True, index=True)
    created_at = Column(String(30), nullable=False, default=_utcnow_iso)

    __table_args__ = (
        Index("idx_im_conv_group_key", "group_key", unique=True),
    )


class ImConversationMember(Base):
    """协作沟通 - 会话成员（IM 自身的可见性边界，与业务数据组隔离解耦）。"""
    __tablename__ = "im_conversation_members"

    id = Column(Integer, primary_key=True, autoincrement=True)
    conversation_id = Column(Integer, ForeignKey("im_conversations.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    role = Column(String(16), nullable=False, default="member")
    last_read_message_id = Column(Integer, nullable=False, default=0)
    # 冗余未读计数：列表读路径不再逐会话跑 COUNT(*) 相关子查询。
    # 发送/系统消息时 +1、已读时按服务端游标重算，全部与消息落库在同一事务内。
    unread_count = Column(Integer, nullable=False, default=0, server_default="0")
    muted = Column(Boolean, nullable=False, default=False)
    joined_at = Column(String(30), nullable=False, default=_utcnow_iso)
    # 入群时的消息游标：新成员只看 id 大于该值的消息。0 = 旧数据，维持可读全历史。
    joined_message_id = Column(Integer, nullable=False, default=0, server_default="0")

    __table_args__ = (
        Index("idx_im_member_conv_user", "conversation_id", "user_id", unique=True),
        Index("idx_im_member_user", "user_id"),
    )


class ImAttachment(Base):
    """协作沟通 - 附件（先上传后发消息，落盘于 NPT_IM_ATTACHMENT_DIR）。"""
    __tablename__ = "im_attachments"

    id = Column(Integer, primary_key=True, autoincrement=True)
    conversation_id = Column(Integer, ForeignKey("im_conversations.id"), nullable=False, index=True)
    uploader_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    original_name = Column(String(255), nullable=False)
    stored_name = Column(String(255), nullable=False)
    mime = Column(String(128), nullable=False, default="application/octet-stream")
    size_bytes = Column(Integer, nullable=False, default=0)
    storage_path = Column(String(512), nullable=False)
    thumb_path = Column(String(512), nullable=True)
    created_at = Column(String(30), nullable=False, default=_utcnow_iso)


class ImMessage(Base):
    """协作沟通 - 消息（id 单调递增，直接作为增量拉取游标）。"""
    __tablename__ = "im_messages"

    id = Column(Integer, primary_key=True, autoincrement=True)
    conversation_id = Column(Integer, ForeignKey("im_conversations.id"), nullable=False)
    sender_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    kind = Column(String(16), nullable=False, default="text")
    content_text = Column(Text, nullable=True)
    attachment_id = Column(Integer, ForeignKey("im_attachments.id"), nullable=True)
    client_msg_id = Column(String(64), nullable=True)
    # 引用回复：指向同会话的历史消息，删除被引用消息时置空而不是级联删除回复
    reply_to_id = Column(Integer, ForeignKey("im_messages.id"), nullable=True)
    # 是否 @所有人；具体被点名成员固化在 im_message_mentions，成员后续增减不改历史归属
    mention_all = Column(Boolean, nullable=False, default=False)
    # 撤回时间（UTC ISO）：非空即已撤回，原正文/附件仍保留在库里，仅对发送者可见
    recalled_at = Column(String(30), nullable=True)
    created_at = Column(String(30), nullable=False, default=_utcnow_iso)

    __table_args__ = (
        Index("idx_im_msg_conv_id", "conversation_id", "id"),
        # 支撑未读计数回填 / mark_read 精算时的按会话范围扫描
        Index("idx_im_msg_sender_conv_id", "conversation_id", "sender_id", "id"),
        Index("idx_im_msg_client", "conversation_id", "sender_id", "client_msg_id", unique=True),
    )


class ImMessageHidden(Base):
    """协作沟通 - 消息的单用户隐藏记录。

    删除消息只对自己生效：写入一条 (message_id, user_id) 墓碑，消息行本身保留，
    对方的消息列表 / 未读 / 会话预览完全不受影响。
    """
    __tablename__ = "im_message_hidden"

    id = Column(Integer, primary_key=True, autoincrement=True)
    message_id = Column(Integer, ForeignKey("im_messages.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    created_at = Column(String(30), nullable=False, default=_utcnow_iso)

    __table_args__ = (
        Index("idx_im_hidden_msg_user", "message_id", "user_id", unique=True),
        Index("idx_im_hidden_user", "user_id"),
    )


class ImMessageMention(Base):
    """协作沟通 - 被 @ 的成员（发送时刻展开后的用户 id 快照）。"""
    __tablename__ = "im_message_mentions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    message_id = Column(Integer, ForeignKey("im_messages.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)

    __table_args__ = (
        Index("idx_im_mention_msg_user", "message_id", "user_id", unique=True),
        Index("idx_im_mention_user", "user_id"),
    )


class ImGroupMeta(Base):
    """协作沟通 - 群元信息（自动群标记与成员数冗余）。"""
    __tablename__ = "im_group_meta"

    conversation_id = Column(Integer, ForeignKey("im_conversations.id"), primary_key=True)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    is_auto = Column(Boolean, nullable=False, default=False)
    city = Column(String(100), nullable=True)
    operator = Column(String(50), nullable=True)
    member_count = Column(Integer, nullable=False, default=0)


class ImUserRemark(Base):
    """协作沟通 - 我给其他用户设的私人备注（仅 owner 可见，不改对方资料）。

    复合主键即唯一约束；remark 为空时删行，展示回落到昵称 / username。
    """
    __tablename__ = "im_user_remarks"

    owner_id = Column(Integer, ForeignKey("users.id"), primary_key=True)
    target_user_id = Column(Integer, ForeignKey("users.id"), primary_key=True)
    remark = Column(String(64), nullable=False)
    created_at = Column(String(30), nullable=False, default=_utcnow_iso)
    updated_at = Column(String(30), nullable=False, default=_utcnow_iso)
