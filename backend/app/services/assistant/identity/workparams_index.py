"""全量工参主键查找索引：跨源关联的唯一真源。

从 Site/Sector 构建组内 (city, operator) 的两张查找表：
    LTE: (eNodeB标识, 小区标识) → 小区信息
    NR:  (MCC, MNC, gNodeB标识, 小区标识) → 小区信息

Sector.sector_id 存量格式为 f"{site_id}_{cell_id}"（data_service 写入口径），
末段即小区标识；Site.site_id 即 eNodeB/gNodeB 标识。
索引按组隔离构建，查询方传入 user 的组快照，绝不跨组。
"""
from typing import Any, Dict, List, Optional, Tuple

from app.models.database import Sector, Site
from app.services.data_group import group_sql_filter

from .cell_key import norm_id


def _norm_mnc(value: Any) -> str:
    """MNC 索引键归一化：01 与 1 视为同一个 PLMN 分支。"""
    text = str(value or "").strip()
    return str(int(text)) if text.isdigit() else text


def _session_factory():
    """运行时取当前 SessionLocal（测试会 monkeypatch 引擎到 tmp 库）。"""
    from app.core import database as _db
    return _db.SessionLocal


class WorkparamsIndex:
    """组内工参主键索引（一次构建，多次解析）。"""

    def __init__(self, city: Optional[str], operator: Optional[str]):
        self.city = city
        self.operator = operator
        self._lte: Dict[Tuple[str, str], Dict[str, Any]] = {}
        self._nr: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
        # NR 物理小区索引（忽略 MNC）：共享小区按 PLMN 拆多行，物理小区同一个，
        # 参数/邻区按 (mcc,gnb,cell) 定位物理小区，MNC 前导零差异（01/1）不影响命中。
        self._nr_phys: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._by_name: Dict[str, Dict[str, Any]] = {}
        # 物理键反查：(制式, 主键元组) → siteId_sectorId（外部/邻区行映射到勾选小区用）
        self._cell_key_of: Dict[Tuple[str, tuple], str] = {}
        self._build()

    def _build(self) -> None:
        with _session_factory()() as db:
            q = db.query(Sector, Site).join(Site, Site.id == Sector.site_id_fk)
            f = group_sql_filter(Sector.city, Sector.operator,
                                 _GroupUser(self.city, self.operator))
            if f is not None:
                q = q.filter(f)
            for sec, site in q.all():
                cell_id = _cell_id_of(sec.sector_id)
                info = {
                    "cell_name": sec.name, "site_id": site.site_id,
                    "cell_id": cell_id, "network_type": site.network_type,
                    "mcc": sec.mcc or site.mcc, "mnc": sec.mnc or site.mnc,
                    "pci": sec.pci, "tac": sec.tac, "frequency": sec.frequency,
                    # 外部核查用：上行载频/上下行带宽/SSB频点（存量工参可能为空）
                    "ul_frequency": sec.ul_frequency,
                    "ul_bandwidth": sec.ul_bandwidth,
                    "dl_bandwidth": sec.dl_bandwidth,
                    "ssb_frequency": sec.ssb_frequency if sec.ssb_frequency is not None
                    else (sec.frequency if site.network_type == "NR" else None),
                    "sector_pk": sec.id, "site_pk": site.id,
                }
                cell_key_str = f"{site.site_id}_{cell_id}"
                if site.network_type == "LTE":
                    lte_k = (norm_id(site.site_id), norm_id(cell_id))
                    self._lte[lte_k] = info
                    self._cell_key_of[("LTE", lte_k)] = cell_key_str
                elif site.network_type == "NR":
                    mcc = str(sec.mcc or site.mcc or "").strip()
                    mnc = _norm_mnc(sec.mnc or site.mnc)
                    self._nr[(mcc, mnc, norm_id(site.site_id), norm_id(cell_id))] = info
                    phys_k = (mcc, norm_id(site.site_id), norm_id(cell_id))
                    self._nr_phys.setdefault(phys_k, info)
                    self._cell_key_of.setdefault(("NR", phys_k), cell_key_str)
                if sec.name:
                    self._by_name.setdefault(sec.name, info)

    def resolve_lte(self, enb_id: Any, cell_id: Any) -> Optional[Dict[str, Any]]:
        return self._lte.get((norm_id(enb_id), norm_id(cell_id)))

    def resolve_nr(self, mcc: Any, mnc: Any, gnb_id: Any,
                   cell_id: Any) -> Optional[Dict[str, Any]]:
        mcc_s, mnc_s = str(mcc or "").strip(), _norm_mnc(mnc)
        gnb_s, cell_s = norm_id(gnb_id), norm_id(cell_id)
        info = self._nr.get((mcc_s, mnc_s, gnb_s, cell_s))
        if info is not None:
            return info
        # MNC 缺失时才允许按物理小区回退；有明确 PLMN 时禁止跨运营商串数据
        if not mnc_s:
            return self._nr_phys.get((mcc_s, gnb_s, cell_s))
        return None

    def resolve_name(self, cell_name: str) -> Optional[Dict[str, Any]]:
        return self._by_name.get(cell_name)

    def resolve_cell_key(self, network: str, parts: tuple) -> Optional[str]:
        """物理主键 → siteId_sectorId（与 selectedCellIds 同口径）。
        NR 传忽略 MNC 的物理键 (mcc, gnb, cell)，MNC 前导零差异不影响命中。"""
        if network == "NR":
            mcc, gnb, cell = parts
            norm_parts = (str(mcc or "").strip(), norm_id(gnb), norm_id(cell))
        else:
            norm_parts = tuple(norm_id(p) for p in parts)
        return self._cell_key_of.get((network, norm_parts))

    def hit_stats(self, keys: List[Tuple[str, tuple]]) -> Dict[str, int]:
        """统计一批主键的工参命中数。keys=[('LTE', (enb,cell)) | ('NR', (mcc,mnc,gnb,cell))]。"""
        hit = miss = 0
        for net, key in keys:
            info = self.resolve_lte(*key) if net == "LTE" else self.resolve_nr(*key)
            if info:
                hit += 1
            else:
                miss += 1
        return {"hit": hit, "miss": miss, "total": hit + miss}


class _GroupUser:
    """group_sql_filter 只需要 city/operator 属性，这里给个轻量载体。"""

    def __init__(self, city: Optional[str], operator: Optional[str]):
        self.city = city
        self.operator = operator
        self.is_admin = False


def _cell_id_of(sector_id: Any) -> str:
    """sector_id 存量格式 f"{site_id}_{cell_id}"，取末段；无下划线则原样。"""
    text = str(sector_id or "")
    return text.rsplit("_", 1)[-1] if "_" in text else text


def build_index(user: Any) -> WorkparamsIndex:
    """按用户组构建工参索引（组缺失时返回空索引，不跨组）。"""
    city = getattr(user, "city", None)
    operator = getattr(user, "operator", None)
    return WorkparamsIndex(city, operator)
