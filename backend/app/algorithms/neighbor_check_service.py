"""
邻区核查服务

对勾选小区按七类规则核查：过远邻区 / 邻区漏配 / 无邻区 / 邻区过少 / 单向邻区 /
邻区过多 / 外部数据不一致。现网邻区对与外部小区快照来自网优助手导入的
station_neighbor_rows / station_external_rows（按组隔离）；漏配的「应配」参考集
复用邻区规划 V1 算法（与邻区规划页面默认参数同口径），内存预规划用完即弃。

核查口径：
- 制式单选，核查小区=勾选小区，对照池=全量工参同制式小区
- 邻区计数按「源小区作为 source 的关系行数」（含外部目标，真实网管配置），
  NR 共享小区按物理键去重防双计；源/目标主键→工参键与 selectedCellIds 同口径
- 过远：已配邻区对距离 > 门限（目标在工参且有坐标）
- 漏配：应配集（规划 V1）− 已配集（目标解析到工参键）
- 单向：A→B 已配且 B→A 未配，两端均可解析到工参（源侧限勾选）
- 外部不一致：外部行主键命中勾选小区且归一化后字段不等（复用外部核查引擎同口径）
"""

import logging
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from sqlalchemy import and_, func, or_, select

from app.algorithms.distance_calculator import DistanceCalculator
from app.algorithms.neighbor_planning_v1_service import (
    NeighborConfig as PlanningConfig,
    run_neighbor_planning,
)
from app.algorithms.pci_check_candidates import (
    coerce_azimuth,
    coerce_coord,
    coerce_float,
    coerce_int,
    meters,
)
from app.algorithms.pci_check_types import NEIGHBOR_DEFAULT_PARAMS
from app.algorithms.neighbor_check_types import (
    CheckType,
    NeighborCheckParams,
    build_cell_row,
    build_external_row,
    build_pair_row,
    display_mnc,
)
from app.models.database import StationExternalRow, StationNeighborRow, Workbook
from app.services.assistant.active_datasets import active_workbook_ids
from app.services.assistant.external_check import checker as external_checker
from app.services.assistant.identity import cell_key, workparams_index
from app.services.data_group import group_sql_filter

logger = logging.getLogger(__name__)

# 外部小区 57 万行不能整对象 ORM 物化：只取核查需要的列
_EXTERNAL_COLUMNS = (
    "id", "workbook_id", "relation_sheet", "network_type",
    "source_enb_id", "source_gnb_id", "source_mcc", "source_mnc",
    "enb_id", "gnb_id", "cell_id", "mcc", "mnc", "plmn", "cell_name",
    "ul_freq", "dl_freq", "ul_bw", "dl_bw", "pci", "tac", "ssb_freq",
)


def _session_factory():
    """运行时取当前 SessionLocal（测试会 monkeypatch 引擎到 tmp 库）。"""
    from app.core import database as _db
    return _db.SessionLocal


class NeighborCheckService:
    """邻区核查服务（纯内存计算，不写文件、不建任务）"""

    def __init__(self) -> None:
        self.last_load_skipped: List[Dict] = []
        self._progress: Callable[[float], Any] = lambda progress: None
        self._city: Optional[str] = None
        self._operator: Optional[str] = None

    # ============================== 入口 ==============================

    def run(
        self,
        sites: List[Dict],
        selected_keys: List[str],
        params: NeighborCheckParams,
        city: Optional[str],
        operator: Optional[str],
        progress_callback: Optional[Callable[[float], Any]] = None,
    ) -> Dict[str, Any]:
        """执行邻区核查。

        Args:
            sites: 全量工参中本制式的站点列表（[{id, name, latitude, longitude, sectors: [...]}]）
            selected_keys: 勾选小区 id 列表（``siteId_sectorId`` 或裸 ``sectorId``）
            params: 核查参数（制式、门限、开关）
            city/operator: 任务组快照（邻区/外部数据按组过滤）
            progress_callback: 进度回调（0-100）
        """
        self._progress = progress_callback or (lambda progress: None)
        self._city, self._operator = city, operator
        cells = self._load_cells(sites, params.network_type)
        if not cells:
            skipped = f"（{len(self.last_load_skipped)} 个小区因工参数据不全被跳过）" if self.last_load_skipped else ""
            raise ValueError(f"全量工参中没有可核查的{params.network_type}小区数据{skipped}")

        selected_set = {str(key) for key in selected_keys or []}
        selected = [c for c in cells if c["key"] in selected_set or c["sectorId"] in selected_set]
        if not selected:
            raise ValueError("选中的小区均未在当前工参中匹配到，无可核查小区")
        by_key = {c["key"]: c for c in cells}
        self._progress(5)

        neighbor_rows, external_rows, wb_names, has_nbr, has_ext = self._load_db_rows(
            city, operator, params.network_type, selected)
        self._progress(8)
        index = workparams_index.WorkparamsIndex(city, operator)
        pairs = self._resolve_pairs(neighbor_rows, index)
        configured = {(s, t) for s, t, _ in pairs}
        self._progress(10)

        rows: Dict[CheckType, List[Dict]] = {}
        notes: List[str] = []
        self._check_counts(selected, pairs, params, rows)
        self._progress(15)
        if params.enable_too_far:
            rows[CheckType.TOO_FAR] = self._check_too_far(pairs, by_key, params, selected)
        if params.enable_one_way:
            rows[CheckType.ONE_WAY] = self._check_one_way(pairs, by_key, index, selected)
        self._progress(20)
        if params.enable_missing:
            rows[CheckType.MISSING] = self._check_missing(selected, sites, by_key, configured, params)
        self._progress(80)
        if params.enable_external:
            rows[CheckType.EXTERNAL_MISMATCH], ext_notes = self._check_external(
                selected, by_key, external_rows, wb_names, index, has_ext, params.network_type)
            notes.extend(ext_notes)
        if not has_nbr:
            notes.append("本组尚未导入该制式的网管邻区关系数据：无邻区按 0 配置核查，"
                         "过远/单向/漏配无现网对照，请在【数据管理】导入邻区关系包")
        self._progress(99)

        summary = {check_type.value: len(rows[check_type]) for check_type in rows}
        logger.info(
            "[NeighborCheck] 核查完成: 制式=%s, 核查小区=%d, 对照池=%d, 分类命中=%s",
            params.network_type, len(selected), len(cells), summary,
        )
        return {
            "networkType": params.network_type,
            "maxNeighborDistanceM": meters(params.max_neighbor_distance_km),
            "minNeighborCount": params.min_neighbor_count,
            "maxNeighborCount": params.max_neighbor_count,
            "tooFarCheck": params.enable_too_far,
            "missingCheck": params.enable_missing,
            "noneCheck": params.enable_none,
            "tooFewCheck": params.enable_too_few,
            "oneWayCheck": params.enable_one_way,
            "tooManyCheck": params.enable_too_many,
            "externalCheck": params.enable_external,
            "totalCells": len(selected),
            "poolCells": len(cells),
            "matchedKeys": [c["key"] for c in selected],
            # 本次加载的相关行数（源=勾选 ∪ 目标=勾选；外部=勾选主键），非全组总量
            "neighborRelationCount": len(neighbor_rows),
            "externalRowCount": len(external_rows),
            "hasNeighborData": has_nbr,
            "hasExternalData": has_ext,
            "skippedCells": self.last_load_skipped,
            "skippedCount": len(self.last_load_skipped),
            "notes": notes,
            "summary": summary,
            "results": {check_type.value: rows[check_type] for check_type in rows},
        }

    # ============================== 数据准备 ==============================

    def _load_cells(self, sites: List[Dict], network_type: str) -> List[Dict]:
        """展平站点为小区列表，按「站点ID&小区ID」去重；缺标识/缺坐标记录跳过（频点缺失不算）"""
        self.last_load_skipped = []
        seen: set = set()
        cells: List[Dict] = []
        for site in sites or []:
            site_id = site.get("id", "")
            site_name = site.get("name", "")
            for sector in site.get("sectors", []) or []:
                sector_id = sector.get("id", "")
                sector_name = sector.get("name", "")
                if not site_id or not sector_id:
                    self._record_skipped(site_id, site_name, sector_id, sector_name, "missing_ids")
                    continue
                longitude = coerce_coord(sector.get("longitude"))
                latitude = coerce_coord(sector.get("latitude"))
                if longitude is None or latitude is None:
                    self._record_skipped(site_id, site_name, sector_id, sector_name, "missing_coordinates")
                    continue
                unique_key = f"{site_id}&{sector_id}"
                if unique_key in seen:
                    continue
                seen.add(unique_key)
                cells.append({
                    "siteId": str(site_id),
                    "siteName": "" if site_name is None else str(site_name),
                    "sectorId": str(sector_id),
                    "sectorName": "" if sector_name is None else str(sector_name),
                    "networkType": network_type,
                    "mcc": str(sector.get("mcc") or site.get("mcc") or "").strip(),
                    "mnc": str(sector.get("mnc") or site.get("mnc") or "").strip(),
                    "key": f"{site_id}_{sector_id}",
                    "longitude": longitude,
                    "latitude": latitude,
                    "pci": coerce_int(sector.get("pci")),
                    "frequency": coerce_float(
                        sector.get("earfcn") or sector.get("frequency") or sector.get("ssb_frequency")
                    ),
                    "vendor": str(sector.get("first_group") or sector.get("firstGroup") or "").strip(),
                    "azimuth": coerce_azimuth(sector.get("azimuth")),
                    "isIndoor": self._is_indoor(sector),
                    "raw": sector,
                })
        logger.info("[NeighborCheck] 加载小区 %d 个，跳过 %d 个", len(cells), len(self.last_load_skipped))
        return cells

    @staticmethod
    def _is_indoor(sector: Dict) -> bool:
        """小区覆盖类型 4 为室分（与邻区规划/PCI核查口径一致）"""
        try:
            return int(float(sector.get("cell_cover_type", 1))) == 4
        except (TypeError, ValueError):
            return False

    def _record_skipped(self, site_id, site_name, sector_id, sector_name, reason) -> None:
        self.last_load_skipped.append({
            "siteId": "" if site_id is None else str(site_id),
            "siteName": "" if site_name is None else str(site_name),
            "sectorId": "" if sector_id is None else str(sector_id),
            "sectorName": "" if sector_name is None else str(sector_name),
            "reason": reason,
        })

    def _load_db_rows(self, city, operator, network_type, selected):
        """按组+勾选小区主键读取现网邻区对/外部小区快照（detach 后供线程内使用）。

        百万行级邻区表绝不能全组物化成 ORM 对象（分钟级耗时+GB级内存，GIL 下
        会拖垮整个进程的所有请求）：只取核查需要的列、按源/目标主键索引下推过滤。
        邻区取「源=勾选」（过远/单向/计数）∪「目标=勾选」（漏配的已配对照）；
        外部行按勾选小区主键取（核查范围本就限勾选）。
        """
        group = workparams_index._GroupUser(city, operator)
        enbs, gnbs = self._selected_site_ids(selected)
        nbr_cols = (
            StationNeighborRow.source_enb_id, StationNeighborRow.source_gnb_id,
            StationNeighborRow.source_mcc, StationNeighborRow.source_mnc,
            StationNeighborRow.source_cell_id,
            StationNeighborRow.target_enb_id, StationNeighborRow.target_gnb_id,
            StationNeighborRow.target_mcc, StationNeighborRow.target_mnc,
            StationNeighborRow.target_cell_id,
            StationNeighborRow.relation_type, StationNeighborRow.workbook_id,
        )
        with _session_factory()() as db:
            active_ids = active_workbook_ids(db, "station_neighbors", group)

            def _base(model):
                q = db.query(model).filter(model.workbook_id.in_(active_ids))
                f = group_sql_filter(model.city, model.operator, group)
                return q.filter(f) if f is not None else q

            def _sides(model, side):
                conds = []
                if enbs:
                    conds.append(getattr(model, f"{side}_enb_id").in_(enbs))
                if gnbs:
                    conds.append(getattr(model, f"{side}_gnb_id").in_(gnbs))
                return or_(*conds) if conds else None

            neighbor_rows: List = []
            seen_ids: set = set()
            for side in ("source", "target"):
                cond = _sides(StationNeighborRow, side)
                if cond is None:
                    continue
                q = _base(StationNeighborRow).filter(cond).with_entities(
                    StationNeighborRow.id, *nbr_cols)
                for row in q.all():
                    if row.id not in seen_ids:
                        seen_ids.add(row.id)
                        neighbor_rows.append(row)
            has_nbr = _base(StationNeighborRow).filter(
                StationNeighborRow.relation_type.like(f"{network_type}%")).first() is not None

            ext_cond = None
            conds = []
            # 外部邻区按「源基站」归集：勾选哪些基站，就核查这些基站定义的外部小区
            if enbs:
                conds.append(StationExternalRow.source_enb_id.in_(enbs))
            if gnbs:
                conds.append(StationExternalRow.source_gnb_id.in_(gnbs))
            if conds:
                ext_cond = or_(*conds)
            external_rows: List[Any] = []
            if ext_cond is not None:
                # External唯一键=源PLMN+源基站+目标PLMN+目标基站+目标小区；
                # 同一唯一键多次导入只取最新一行（NR/LTE 三类表同口径）。
                latest_ids = (
                    _base(StationExternalRow).filter(ext_cond)
                    .with_entities(func.max(StationExternalRow.id).label("latest_id"))
                    .group_by(
                        StationExternalRow.source_mcc,
                        StationExternalRow.source_mnc,
                        StationExternalRow.source_enb_id,
                        StationExternalRow.source_gnb_id,
                        StationExternalRow.mcc,
                        StationExternalRow.mnc,
                        StationExternalRow.enb_id,
                        StationExternalRow.gnb_id,
                        StationExternalRow.cell_id,
                        StationExternalRow.network_type,
                        StationExternalRow.relation_sheet,
                    )
                    .subquery()
                )
                ext_entities = [getattr(StationExternalRow, name) for name in _EXTERNAL_COLUMNS]
                external_rows = [
                    SimpleNamespace(**dict(zip(_EXTERNAL_COLUMNS, row)))
                    for row in _base(StationExternalRow).filter(
                        ext_cond,
                        StationExternalRow.id.in_(select(latest_ids.c.latest_id)),
                    ).with_entities(*ext_entities).yield_per(5000)
                ]
            has_ext = _base(StationExternalRow).first() is not None

            wb_ids = {r.workbook_id for r in neighbor_rows} | {r.workbook_id for r in external_rows}
            wb_names = {w.id: w.name for w in db.query(Workbook).filter(
                Workbook.id.in_(wb_ids), Workbook.deleted_at.is_(None)).all()} if wb_ids else {}
            db.expunge_all()
        return neighbor_rows, external_rows, wb_names, has_nbr, has_ext

    @staticmethod
    def _selected_site_ids(selected) -> Tuple[set, set]:
        """勾选小区 → (LTE 基站ID集合, NR 基站ID集合)，按小区制式归集。"""
        enbs: set = set()
        gnbs: set = set()
        for cell in selected:
            if cell["networkType"] == "NR":
                gnbs.add(cell["siteId"])
            else:
                enbs.add(cell["siteId"])
        return enbs, gnbs

    def _resolve_pairs(self, neighbor_rows, index) -> List[Tuple[str, str, Any]]:
        """邻区行 → (源工参键, 目标工参键, 行)。两端均解析到工参才保留。"""
        pairs: List[Tuple[str, str, Any]] = []
        for row in neighbor_rows:
            src, tgt = self._side_key(row, "source"), self._side_key(row, "target")
            if not src or not tgt:
                continue
            src_key = index.resolve_cell_key(*src)
            tgt_key = index.resolve_cell_key(*tgt)
            if src_key and tgt_key:
                pairs.append((src_key, tgt_key, row))
        return pairs

    @staticmethod
    def _row_cell_key(row, side: str, check_network: str) -> str:
        """4G只显示基站+小区；5G显示制式+PLMN+基站+小区。"""
        gnb = getattr(row, f"{side}_gnb_id", None)
        enb = getattr(row, f"{side}_enb_id", None)
        site_cell = f"{gnb or enb or ''}_{getattr(row, f'{side}_cell_id', None) or ''}"
        if check_network == "LTE":
            return site_cell
        net = "NR" if gnb else "LTE"
        mcc = str(getattr(row, f"{side}_mcc", None) or "").strip()
        mnc = display_mnc(getattr(row, f"{side}_mnc", None))
        return f"{net}:{mcc}_{mnc}_{site_cell}"

    @staticmethod
    def _side_key(row, side: str) -> Optional[Tuple[str, tuple]]:
        """邻区行源/目标主键（NR 用忽略 MNC 的物理键，共享小区去重）"""
        gnb = getattr(row, f"{side}_gnb_id", None)
        enb = getattr(row, f"{side}_enb_id", None)
        cell = getattr(row, f"{side}_cell_id", None)
        if gnb and cell:
            mcc = str(getattr(row, f"{side}_mcc", None) or "").strip()
            return ("NR", (mcc, cell_key.norm_id(gnb), cell_key.norm_id(cell)))
        if enb and cell:
            return ("LTE", (cell_key.norm_id(enb), cell_key.norm_id(cell)))
        return None

    # ============================== 核查规则 ==============================

    def _check_counts(self, selected, pairs, params, rows) -> None:
        """无邻区/过少/过多：按源小区已配邻区数（含外部目标）比对门限。
        NR 共享小区双 PLMN 关系行按物理对去重防双计。"""
        counts: Dict[str, int] = {}
        seen: Set[Tuple[str, str]] = set()
        for src_key, tgt_key, _ in pairs:
            if (src_key, tgt_key) in seen:
                continue
            seen.add((src_key, tgt_key))
            counts[src_key] = counts.get(src_key, 0) + 1
        if params.enable_none:
            rows[CheckType.NONE] = []
        if params.enable_too_few:
            rows[CheckType.TOO_FEW] = []
        if params.enable_too_many:
            rows[CheckType.TOO_MANY] = []
        for cell in selected:
            count = counts.get(cell["key"], 0)
            if params.enable_none and count == 0:
                rows[CheckType.NONE].append(build_cell_row(
                    CheckType.NONE, cell, neighbor_count=0, reason="该小区没有作为源的邻区配置"))
            elif params.enable_too_few and count < params.min_neighbor_count:
                rows[CheckType.TOO_FEW].append(build_cell_row(
                    CheckType.TOO_FEW, cell, neighbor_count=count,
                    reason=f"已配邻区 {count} 个，少于门限 {params.min_neighbor_count} 个"))
            if params.enable_too_many and count > params.max_neighbor_count:
                rows[CheckType.TOO_MANY].append(build_cell_row(
                    CheckType.TOO_MANY, cell, neighbor_count=count,
                    reason=f"已配邻区 {count} 个，超过门限 {params.max_neighbor_count} 个"))

    def _check_too_far(self, pairs, by_key, params, selected) -> List[Dict]:
        """过远邻区：勾选小区作为源的已配邻区对距离 > 门限（目标在工参且有坐标）"""
        selected_keys = {c["key"] for c in selected}
        seen: Set[Tuple[str, str]] = set()
        rows: List[Dict] = []
        for src_key, tgt_key, row in pairs:
            if src_key not in selected_keys:
                continue
            pair = (src_key, tgt_key)
            if pair in seen:
                continue
            seen.add(pair)
            source, target = by_key.get(src_key), by_key.get(tgt_key)
            if source is None or target is None:
                continue
            dist_km = DistanceCalculator.calculate_distance(
                source["longitude"], source["latitude"], target["longitude"], target["latitude"])
            if dist_km <= params.max_neighbor_distance_km:
                continue
            rows.append(build_pair_row(
                CheckType.TOO_FAR, source, target, distance_m=meters(dist_km),
                relation_type=row.relation_type or "",
                source_key=self._row_cell_key(row, "source", source["networkType"]),
                target_key=self._row_cell_key(row, "target", source["networkType"]),
                reason=f"已配邻区距离 {meters(dist_km)} 米，超过门限 {meters(params.max_neighbor_distance_km)} 米"))
        return rows

    def _check_one_way(self, pairs, by_key, index, selected) -> List[Dict]:
        """单向邻区：A→B 已配且 B→A 未配（源侧限勾选，两端均在工参）。
        反向存在性按目标主键索引逐对点查（勾选小区数×邻区数量级，毫秒级），
        不再全组扫描建反向集合。"""
        selected_keys = {c["key"] for c in selected}
        seen: Set[Tuple[str, str]] = set()
        rows: List[Dict] = []
        group = workparams_index._GroupUser(self._city, self._operator)
        with _session_factory()() as db:
            active_ids = active_workbook_ids(db, "station_neighbors", group)
            base = db.query(StationNeighborRow.id).filter(
                StationNeighborRow.workbook_id.in_(active_ids))
            f = group_sql_filter(StationNeighborRow.city, StationNeighborRow.operator, group)
            if f is not None:
                base = base.filter(f)
            for src_key, tgt_key, row in pairs:
                if src_key not in selected_keys:
                    continue
                pair = (src_key, tgt_key)
                if pair in seen:
                    continue
                seen.add(pair)
                source, target = by_key.get(src_key), by_key.get(tgt_key)
                if source is None or target is None:
                    continue
                if self._has_reverse(db, base, source, target):
                    continue
                dist_km = DistanceCalculator.calculate_distance(
                    source["longitude"], source["latitude"], target["longitude"], target["latitude"])
                rows.append(build_pair_row(
                    CheckType.ONE_WAY, source, target, distance_m=meters(dist_km),
                    relation_type=row.relation_type or "",
                    source_key=self._row_cell_key(row, "source", source["networkType"]),
                    target_key=self._row_cell_key(row, "target", source["networkType"]),
                    reason=f"{source['sectorName']} → {target['sectorName']} 已配，反向未配置"))
        return rows

    @staticmethod
    def _has_reverse(db, base, source: Dict, target: Dict) -> bool:
        """B→A 是否已配：按目标侧（=A）主键索引点查，源侧（=B）主键匹配。
        NR 用物理键（忽略 MNC，共享小区任一 PLMN 配了反向即算已配）。"""
        def _side_filter(model, side, cell):
            if cell["networkType"] == "NR":
                return and_(getattr(model, f"{side}_gnb_id") == cell["siteId"],
                            getattr(model, f"{side}_cell_id") == cell["sectorId"])
            return and_(getattr(model, f"{side}_enb_id") == cell["siteId"],
                        getattr(model, f"{side}_cell_id") == cell["sectorId"])

        q = base.filter(_side_filter(StationNeighborRow, "source", target),
                        _side_filter(StationNeighborRow, "target", source))
        return db.query(q.exists()).scalar()

    def _check_missing(self, selected, sites, by_key, configured, params) -> List[Dict]:
        """邻区漏配：应配参考集（邻区规划 V1 默认参数）− 已配集"""
        source_sites = self._build_sites(selected)
        target_sites = self._build_sites(list(by_key.values()))

        def on_planning_progress(value: float) -> None:
            self._progress(20 + max(0.0, min(float(value), 100.0)) * 0.6)

        planning = run_neighbor_planning(
            PlanningConfig(source_type=params.network_type, target_type=params.network_type,
                           **NEIGHBOR_DEFAULT_PARAMS),
            source_sites, target_sites, on_planning_progress,
        )
        rows: List[Dict] = []
        for rel in planning.get("results", []):
            src_key = f"{rel['sourceSiteId']}_{rel['sourceCellId']}"
            tgt_key = f"{rel['targetSiteId']}_{rel['targetCellId']}"
            if (src_key, tgt_key) in configured:
                continue
            source, target = by_key.get(src_key), by_key.get(tgt_key)
            if source is None or target is None:
                continue
            rows.append(build_pair_row(
                CheckType.MISSING, source, target,
                distance_m=meters(rel.get("distance") or 0.0),
                relation_type=rel.get("relationType", ""),
                reason="按邻区规划算法应配而未配置（参考集为规划口径，非网管真值）"))
        return rows

    @staticmethod
    def _build_sites(cells: List[Dict]) -> List[Dict]:
        """由已加载小区重建站点结构，保证预规划与核查用同一份去重后的数据"""
        by_site: Dict[str, Dict] = {}
        for cell in cells:
            site = by_site.get(cell["siteId"])
            if site is None:
                site = {"id": cell["siteId"], "name": cell["siteName"],
                        "latitude": cell["latitude"], "longitude": cell["longitude"],
                        "sectors": []}
                by_site[cell["siteId"]] = site
            site["sectors"].append(cell["raw"])
        return list(by_site.values())

    def _check_external(self, selected, by_key, external_rows, wb_names, index, has_ext,
                        network_type: str):
        """外部数据不一致：源基站对目标外部小区定义的字段与工参目标小区不一致。"""
        source_by_site: Dict[str, Dict] = {}
        for cell in selected:
            source_by_site.setdefault(str(cell["siteId"]), cell)
        rows: List[Dict] = []
        notes: List[str] = []
        skipped_cells = 0
        seen: set = set()
        for row in external_rows:
            row._wb_name = wb_names.get(row.workbook_id, "")
            rule_name, net, field_rules = external_checker._resolve_rule(row)
            if not field_rules:
                continue
            # 外部表按来源制式归口：5G包里的「5G到4G外部数据」不应出现在 LTE 核查结果
            if network_type == "LTE" and rule_name.startswith("5G"):
                continue
            if network_type == "NR" and rule_name.startswith("4G"):
                continue
            source = source_by_site.get(str(row.source_enb_id or row.source_gnb_id or ""))
            if source is None:
                continue
            key = external_checker._external_key(row)
            cell_key_str = (index.resolve_cell_key("NR", (key[1][0], key[1][2], key[1][3]))
                            if net == "NR" else index.resolve_cell_key("LTE", key[1]))
            if not cell_key_str:
                continue
            # 按 External 完整唯一键去重：源PLMN+源基站+目标PLMN+目标基站+目标小区
            dedup_key = (
                row.source_mcc, row.source_mnc, row.source_enb_id, row.source_gnb_id,
                row.mcc, row.mnc, row.enb_id, row.gnb_id, row.cell_id,
                row.relation_sheet, row.network_type,
            )
            if dedup_key in seen:
                continue
            seen.add(dedup_key)
            target = by_key.get(cell_key_str)
            info = (index.resolve_nr(*key[1]) if net == "NR" else index.resolve_lte(*key[1]))
            if target is None or info is None:
                continue
            # 工参侧取值与旧外部核查引擎同源（WorkparamsIndex，含 SSB 回退口径）
            mismatches, skipped = external_checker.compare_external_row(row, info, field_rules)
            if skipped:
                skipped_cells += 1
            for mismatch in mismatches:
                item = build_external_row(
                    CheckType.EXTERNAL_MISMATCH, source, target, rule=rule_name,
                    cell_key=external_checker._key_str(key), field=mismatch["field"],
                    external=mismatch["external"], workparams=mismatch["workparams"],
                    source_file=row._wb_name)
                if network_type == "NR":
                    if row.source_gnb_id:
                        src_mcc = str(row.source_mcc or "")
                        src_mnc = display_mnc(row.source_mnc)
                        item["aSiteId"] = f"NR:{src_mcc}_{src_mnc}_{row.source_gnb_id}"
                    # 外部小区主键按 External 表的目标 PLMN + 目标基站 + 小区展示
                    target_id = row.gnb_id if net == "NR" else row.enb_id
                    if target_id:
                        item["cellKey"] = (
                            f"{net}:{row.mcc or ''}_{display_mnc(row.mnc)}_{target_id}_{row.cell_id}"
                        )
                rows.append(item)
        if not has_ext:
            notes.append("尚未导入外部小区数据（随邻区关系包导入），外部核查未执行")
        if skipped_cells:
            notes.append(f"{skipped_cells} 个目标小区的部分工参字段为空（上行载频/带宽/SSB），"
                         "对应比对项标「工参未提供」，补全工参列值并重新导入后可完整核查")
        return rows, notes
