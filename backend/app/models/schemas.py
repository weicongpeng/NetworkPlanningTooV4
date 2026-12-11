"""
数据模型定义
"""

from pydantic import BaseModel, Field, field_validator, model_validator
from typing import Optional, List, Dict, Any, TypeVar, Generic, Union
from datetime import datetime
from enum import Enum

T = TypeVar("T")


class NetworkType(str, Enum):
    """网络类型枚举"""

    LTE = "LTE"
    NR = "NR"


class TaskStatus(str, Enum):
    """任务状态枚举"""

    PENDING = "pending"
    PROCESSING = "processing"
    COMPLETED = "completed"
    FAILED = "failed"


class DataType(str, Enum):
    """数据类型枚举"""

    EXCEL = "excel"
    MAP = "map"


class DataStatus(str, Enum):
    """数据状态枚举"""

    PROCESSING = "processing"
    READY = "ready"
    ERROR = "error"
    PARTIAL = "partial"  # 部分图层解析成功/失败（MapInfo 多文件导入时）


# ============== 许可证相关 ==============
class LicenseStatus(BaseModel):
    """许可证状态"""

    valid: bool
    expiryDate: str
    licensee: str
    licenseKey: Optional[str] = None
    features: Optional[List[str]] = None
    version: Optional[str] = None
    errorMessage: Optional[str] = None
    remainingDays: Optional[int] = None


class LicenseActivateRequest(BaseModel):
    """许可证激活请求"""

    license_key: str


class LicenseResponse(BaseModel):
    """许可证响应"""

    success: bool
    message: Optional[str] = None


class CellCreateRequest(BaseModel):
    """新站录入请求"""

    networkType: NetworkType
    managedElementId: str = Field(..., description="管理网元ID")
    siteId: str = Field(..., description="eNodeB标识(LTE) 或 gNodeB标识(NR)")
    cellId: str = Field(..., description="小区标识")
    cellName: str = Field(..., description="小区名称")
    longitude: float = Field(..., description="小区经度")
    latitude: float = Field(..., description="小区纬度")
    azimuth: float = Field(..., description="天线方向角")
    height: Optional[float] = Field(default=None, description="天线挂高(站高)")
    frequency: Optional[str] = Field(default=None, description="LTE下行链路的中心载频")
    ssbFrequency: Optional[str] = Field(default=None, description="NR填写SSB频点")
    cellCoverType: int = Field(default=1, ge=1, le=4, description="小区覆盖类型: 1=室外, 4=室内")
    mcc: Optional[str] = Field(default=None, description="移动国家码")
    mnc: Optional[str] = Field(default=None, description="移动网络码")


class CellBatchCreateRequest(BaseModel):
    """批量新站录入请求"""

    cells: List[CellCreateRequest]


class CellDupCheckItem(BaseModel):
    """批量查重单项：siteId + cellId + 面板制式（NR 额外带 mcc/mnc 构成 PLMN 唯一键）

    networkType 决定唯一键口径：LTE = 基站_小区；NR = MCC_MNC_基站_小区（共享小区区分）。
    networkType 默认 LTE 以避免旧请求 422。
    """

    siteId: str
    cellId: str
    networkType: NetworkType = NetworkType.LTE
    mcc: Optional[str] = None
    mnc: Optional[str] = None


class CellDupCheckRequest(BaseModel):
    """批量查重请求"""

    cells: List[CellDupCheckItem]


class CellSearchRequest(BaseModel):
    """查询/更新：智能搜索请求"""

    query: str = Field(..., min_length=1, max_length=100, description="搜索词")
    networkType: Optional[NetworkType] = Field(default=None, description="限定制式；None=全部")
    limit: int = Field(default=20, ge=1, le=100, description="返回条数上限")


class CellSearchItem(BaseModel):
    """查询/更新：搜索命中结果（含 rowKey 供批量更新定位）"""

    rowKey: str = Field(..., description="库内定位键: '{site_id}:{sector_id}'（DB 主键）")
    networkType: str
    siteId: str
    cellId: str
    cellName: str
    siteName: Optional[str] = None
    managedElementId: Optional[str] = None
    mcc: Optional[str] = None
    mnc: Optional[str] = None
    longitude: Optional[float] = None
    latitude: Optional[float] = None
    azimuth: Optional[float] = None
    height: Optional[float] = None
    frequency: Optional[float] = None
    ssbFrequency: Optional[float] = None
    cellCoverType: int = 1


class CellUpdateItem(BaseModel):
    """查询/更新：单行更新（fields 为可选字段，未提供的字段保持不变）"""

    rowKey: str
    networkType: NetworkType
    fields: Dict[str, Any] = Field(default_factory=dict, description="待更新字段键值")


class CellDeleteItem(BaseModel):
    """查询/更新：单行删除"""

    rowKey: str
    networkType: NetworkType


class CellBulkUpdateRequest(BaseModel):
    """查询/更新：批量更新 + 删除请求（一次事务执行）"""

    updates: List[CellUpdateItem] = Field(default_factory=list)
    deletes: List[CellDeleteItem] = Field(default_factory=list)


class CellBulkUpdateResultItem(BaseModel):
    """查询/更新：逐行执行结果"""

    rowKey: str
    type: str = Field(..., description="'update' | 'delete' | 'conflict'")
    success: bool
    message: str = ""


class UpdateParametersRequest(BaseModel):
    """工参更新请求"""

    fullParamId: str
    currentParamId: str
    # 默认只输出常用列；开启后输出全部列（含中兴内部引用列）
    outputAllColumns: bool = False
    # 场景图层数据ID：未传(None)=自动匹配默认场景图层；空串=不加载；非空=用户指定图层
    sceneLayerId: Optional[str] = None


class MergeCurrentParamsZteRequest(BaseModel):
    """现网工参合并（中兴）请求"""

    fullParamId: str
    currentParamId: str
    outputAllColumns: bool = False


class ImportPointsRequest(BaseModel):
    """导入点数据请求"""

    file_path: str


# ============== 数据管理相关 ==============
class UploadResponse(BaseModel):
    """上传响应"""

    id: str
    name: str
    status: str


class DataItem(BaseModel):
    """数据项"""

    id: str
    name: str
    type: DataType
    fileType: Optional[str] = None  # 添加fileType字段
    originalPath: Optional[str] = None  # 原始文件路径
    size: int
    uploadDate: str
    status: DataStatus
    metadata: Optional[Dict[str, Any]] = None
    geometryType: Optional[str] = None  # 几何类型：point, sector, polygon
    errorMessage: Optional[str] = None  # 处理失败时的错误详情（用于前端透传真实原因）
    excelSynced: Optional[bool] = None  # Excel 是否已从 SQLite 同步更新
    inplaceUpdated: Optional[bool] = None  # 文件是否已原地更新（PCI/TAC应用）
    city: Optional[str] = None  # 数据所属组：地市（归属快照）
    operator: Optional[str] = None  # 数据所属组：运营商（归属快照）


class SectorData(BaseModel):
    """小区数据"""

    id: str
    siteId: str
    name: str
    longitude: float
    latitude: float
    azimuth: float
    beamwidth: float = Field(default=65)
    height: float = Field(default=30)
    pci: Optional[int] = None
    earfcn: Optional[int] = None
    arfcn: Optional[int] = None
    cell_cover_type: Optional[int] = Field(
        default=1, description="小区覆盖类型: 1=室外小区, 4=室内小区"
    )
    is_shared: Optional[str] = None


class SiteData(BaseModel):
    """基站数据"""

    id: str
    name: str
    longitude: float
    latitude: float
    networkType: NetworkType
    pci: Optional[int] = None
    earfcn: Optional[int] = None
    arfcn: Optional[int] = None
    sectors: List[SectorData] = []


# ============== PCI规划相关 ==============
class PCIRange(BaseModel):
    """PCI范围 - 增强验证"""

    min: int = Field(default=0, ge=0, description="PCI最小值")
    max: int = Field(default=503, ge=0, description="PCI最大值")

    @field_validator('max')
    @classmethod
    def max_must_be_greater_than_min(cls, v: int, info) -> int:
        """验证最大值必须大于最小值"""
        if 'min' in info.data and v <= info.data['min']:
            raise ValueError(
                f'PCI最大值({v})必须大于最小值({info.data["min"]})'
            )
        return v

    @field_validator('min', 'max')
    @classmethod
    def validate_non_negative(cls, v: int) -> int:
        """验证PCI值非负"""
        if v < 0:
            raise ValueError('PCI值不能为负数')
        return v


class PCIConfig(BaseModel):
    """PCI规划配置 - 增强验证"""

    taskName: Optional[str] = Field(
        default=None, description="任务名称"
    )
    networkType: NetworkType
    distanceThreshold: float = Field(
        default=3.0,
        ge=0.1,
        le=50.0,
        description="复用距离阈值(公里)，范围0.1-50.0"
    )
    pciModulus: int = Field(
        default=3,
        ge=1,
        le=50,
        description="PCI模数，LTE通常为3，NR通常为30"
    )
    inheritModulus: bool = Field(
        default=False,
        description="是否继承全量工参小区对应的模3或模30"
    )
    pciRange: Optional[PCIRange] = Field(
        default=None,
        description="自定义PCI范围"
    )
    enableTACPlanning: bool = Field(
        default=False,
        description="是否同步执行TAC规划"
    )
    useMod6: bool = Field(
        default=True,
        description="LTE 同站/对打同频小区模6不相等约束（优先级低于模3）"
    )
    useMod4: bool = Field(
        default=True,
        description="NR 同站/对打同频小区模4不相等约束（优先级低于模30）"
    )
    selectedCellIds: Optional[List[str]] = Field(
        default=None,
        description="选中的小区ID列表（格式：siteId_sectorId），当提供时使用选中小区的数据而非待规划小区文件"
    )
    customRules: Optional[List[Dict[str, Any]]] = None

    @field_validator('pciModulus')
    @classmethod
    def pci_modulus_must_match_network_type(
        cls, v: int, info
    ) -> int:
        """验证PCI模数与网络类型匹配"""
        if 'networkType' in info.data:
            network_type = info.data['networkType']
            if network_type == NetworkType.LTE and v not in [1, 3]:
                raise ValueError(
                    f'LTE网络pciModulus必须为1或3，当前值为{v}'
                )
            if network_type == NetworkType.NR and v not in [1, 3, 30]:
                raise ValueError(
                    f'NR网络pciModulus必须为1、3或30，当前值为{v}'
                )
        return v

    @model_validator(mode='after')
    def validate_pci_range_for_network(self) -> 'PCIConfig':
        """验证PCI范围与网络类型匹配"""
        if self.pciRange:
            LTE_MAX = 503
            NR_MAX = 1007

            if self.networkType == NetworkType.LTE:
                if self.pciRange.min > LTE_MAX or self.pciRange.max > LTE_MAX:
                    raise ValueError(
                        f'LTE网络PCI范围必须在0-{LTE_MAX}之间，'
                        f'当前范围为{self.pciRange.min}-{self.pciRange.max}'
                    )
            elif self.networkType == NetworkType.NR:
                if self.pciRange.min > NR_MAX or self.pciRange.max > NR_MAX:
                    raise ValueError(
                        f'NR网络PCI范围必须在0-{NR_MAX}之间，'
                        f'当前范围为{self.pciRange.min}-{self.pciRange.max}'
                    )

            # 验证min < max (已在PCIRange中验证，这里作为双重保障)
            if self.pciRange.min >= self.pciRange.max:
                raise ValueError(
                    f'PCI最小值({self.pciRange.min})必须小于最大值({self.pciRange.max})'
                )

        return self


class PCIConflict(BaseModel):
    """PCI冲突"""

    type: str  # 'collision' or 'confusion'
    sector1: str
    sector2: str
    pci: int


class SectorPCIResult(BaseModel):
    """小区PCI规划结果"""

    sectorId: str
    sectorName: str
    originalPCI: Optional[int] = None
    newPCI: int
    collisionCount: int = 0
    confusionCount: int = 0
    tac: Optional[str] = Field(
        default=None,
        description="TAC规划值"
    )


class SitePCIResult(BaseModel):
    """基站PCI规划结果"""

    siteId: str
    siteName: str
    sectors: List[SectorPCIResult]
    conflicts: Optional[List[PCIConflict]] = None


class PCIResult(BaseModel):
    """PCI规划结果"""

    taskId: str
    status: TaskStatus
    progress: float = Field(ge=0, le=100)
    totalSites: int
    collisions: int
    confusions: int
    results: List[SitePCIResult] = []
    startTime: str
    endTime: Optional[str] = None


# ============== 邻区规划相关 ==============
class NeighborConfig(BaseModel):
    """邻区规划配置 - 增强验证"""

    planningType: str = Field(
        default="LTE-LTE", description="邻区规划类型: LTE-LTE, NR-NR, NR-LTE"
    )
    maxDistance: Optional[float] = Field(
        default=3.0,
        ge=0.1,
        le=100.0,
        description="已弃用，改用覆盖圆算法"
    )
    maxNeighbors: int = Field(
        default=32,
        ge=1,
        le=512,
        description="每小区最大邻区数，受规划类型限制"
    )
    coverageDistanceFactor: float = Field(
        default=0.5,
        ge=0.1,
        le=2.0,
        description="覆盖圆距离系数(k)，范围0.1-2.0，默认0.5"
    )
    coverageRadiusFactor: float = Field(
        default=0.5,
        ge=0.1,
        le=2.0,
        description="覆盖圆半径系数(m)，范围0.1-2.0，默认0.5"
    )
    denseSpacingThreshold: float = Field(
        default=1.0,
        ge=0.1,
        le=10.0,
        description="密集/稀疏门限(公里)：平均站间距<该值按密集场景，默认1.0"
    )
    denseMultiplier: float = Field(
        default=1.3,
        ge=1.0,
        le=5.0,
        description="密集场景全量添加半径倍数（×站间距），默认1.3"
    )
    outdoorToIndoorMaxDistance: float = Field(
        default=0.6,
        ge=0.1,
        le=3.0,
        description="室外→室分最大距离(公里)，默认0.6（600米）"
    )
    indoorToIndoorRadius: float = Field(
        default=0.35,
        ge=0.05,
        le=2.0,
        description="室分→室分添加距离(公里)，默认0.35（350米）"
    )
    indoorToOutdoorMultiplier: float = Field(
        default=1.5,
        ge=1.0,
        le=5.0,
        description="室分→室外全量半径倍数（×站间距），默认1.5"
    )
    outdoorSpacingSiteCount: int = Field(
        default=11,
        ge=1,
        le=30,
        description="室外源站间距取最近N个室外站点，默认11"
    )
    customRules: Optional[List[Dict[str, Any]]] = None
    selectedCellIds: Optional[List[str]] = Field(
        default=None,
        description="前端选中的小区ID列表（格式：siteId_sectorId）。如有值则不使用待规划小区文件，直接使用选中的小区进行规划"
    )

    @field_validator('planningType')
    @classmethod
    def validate_planning_type(cls, v: str) -> str:
        """验证规划类型"""
        valid_types = ['LTE-LTE', 'NR-NR', 'NR-LTE']
        if v not in valid_types:
            raise ValueError(
                f'规划类型必须是以下之一: {", ".join(valid_types)}，当前值为{v}'
            )
        return v

    @model_validator(mode='after')
    def validate_max_neighbors_for_planning_type(self) -> 'NeighborConfig':
        """验证最大邻区数与规划类型匹配"""
        # 根据规划类型设置最大邻区数限制
        max_neighbors_limits = {
            'LTE-LTE': 256,
            'NR-NR': 512,
            'NR-LTE': 512
        }

        limit = max_neighbors_limits.get(self.planningType, 512)

        if self.maxNeighbors > limit:
            raise ValueError(
                f'{self.planningType}规划类型最多配置{limit}条邻区关系，'
                f'当前值为{self.maxNeighbors}'
            )

        return self

    @model_validator(mode='after')
    def validate_coverage_factors(self) -> 'NeighborConfig':
        """验证覆盖圆系数的合理性"""
        # 验证距离系数和半径系数的合理性
        # 覆盖圆系数过小会导致覆盖范围过小，可能找不到邻区
        # 覆盖圆系数过大会导致覆盖范围过大，可能产生过多无效邻区

        if self.coverageDistanceFactor < 0.1:
            raise ValueError(
                f'覆盖圆距离系数不能小于0.1，当前值为{self.coverageDistanceFactor}'
            )
        if self.coverageDistanceFactor > 2.0:
            raise ValueError(
                f'覆盖圆距离系数不能大于2.0，当前值为{self.coverageDistanceFactor}'
            )

        if self.coverageRadiusFactor < 0.1:
            raise ValueError(
                f'覆盖圆半径系数不能小于0.1，当前值为{self.coverageRadiusFactor}'
            )
        if self.coverageRadiusFactor > 2.0:
            raise ValueError(
                f'覆盖圆半径系数不能大于2.0，当前值为{self.coverageRadiusFactor}'
            )

        # 验证两个系数的乘积不应过大（避免覆盖范围过大）
        # 覆盖圆的实际影响与两个系数的乘积相关
        factor_product = self.coverageDistanceFactor * self.coverageRadiusFactor
        if factor_product > 3.0:
            raise ValueError(
                f'覆盖圆距离系数和半径系数的乘积({factor_product:.2f})过大，'
                f'可能导致覆盖范围过大而产生过多无效邻区。建议减小其中一个或两个系数。'
            )

        return self

    @property
    def sourceType(self) -> NetworkType:
        """从planningType解析源网络类型"""
        return NetworkType(self.planningType.split("-")[0])

    @property
    def targetType(self) -> NetworkType:
        """从planningType解析目标网络类型"""
        return NetworkType(self.planningType.split("-")[1])


class NeighborRelation(BaseModel):
    """邻区关系"""

    sourceSector: str
    targetSector: str
    targetSite: str
    distance: float
    relationType: str  # 'LTE-LTE', 'LTE-NR', 'NR-LTE', 'NR-NR'


class SectorNeighborResult(BaseModel):
    """小区邻区规划结果"""

    sectorId: str
    sectorName: str
    neighbors: List[NeighborRelation] = []


class SiteNeighborResult(BaseModel):
    """基站邻区规划结果"""

    siteId: str
    siteName: str
    sectors: List[SectorNeighborResult]


class NeighborResult(BaseModel):
    """邻区规划结果"""

    taskId: str
    status: TaskStatus
    progress: float = Field(ge=0, le=100)
    totalSites: int
    totalNeighbors: int
    avgNeighbors: float
    results: List[SiteNeighborResult] = []
    startTime: str
    endTime: Optional[str] = None


# ============== TAC规划相关 ==============
class TACConfig(BaseModel):
    """TAC规划配置"""

    networkType: NetworkType = Field(
        default=NetworkType.LTE, description="网络类型: LTE 或 NR"
    )
    enableSingularityCheck: bool = Field(
        default=True, description="是否启用TAC插花检测"
    )
    singularityConfig: Optional[Dict[str, Any]] = Field(
        default={
            "spacing_factor": 2.0,
            "singularity_threshold": 0.5,
        },
        description="TAC插花检测配置：spacing_factor=站间距系数（搜索半径=系数×该物理点平均站间距）",
    )
    selectedCellIds: Optional[List[str]] = Field(
        default=None,
        description="选中的小区ID列表（格式：siteId_sectorId），当提供时使用选中小区的数据而非待规划小区文件"
    )


class CellTACResult(BaseModel):
    """小区TAC分配结果"""

    sectorId: str
    sectorName: str
    siteId: str
    siteName: str
    networkType: NetworkType
    longitude: float
    latitude: float
    tac: Optional[str] = None
    existingTac: Optional[str] = None
    firstGroup: Optional[str] = None
    tacAreaName: Optional[str] = None
    matched: bool = False
    isSingularity: bool = Field(default=False, description="是否是TAC插花小区")
    singularityDetails: Optional[Dict[str, Any]] = Field(
        default=None, description="TAC插花详情"
    )


class TACResult(BaseModel):
    """TAC规划结果"""

    taskId: str
    status: TaskStatus
    progress: float = Field(ge=0, le=100)
    totalCells: int = 0
    matchedCells: int = 0
    unmatchedCells: int = 0
    singularityCount: int = Field(default=0, description="TAC插花小区数量")
    results: List[CellTACResult] = []
    startTime: str
    endTime: Optional[str] = None
    error: Optional[str] = None


# ============== PCI核查相关 ==============
class PCICheckConfig(BaseModel):
    """PCI核查配置"""

    networkType: NetworkType = Field(
        default=NetworkType.LTE, description="网络类型: LTE 或 NR（一次任务只核查一个制式）"
    )
    macroPairDistance: float = Field(
        default=200.0,
        ge=10.0,
        le=5000.0,
        description="宏站到宏站对打距离门限(米)，默认200"
    )
    mixedPairDistance: float = Field(
        default=100.0,
        ge=10.0,
        le=5000.0,
        description="宏站到室分对打距离门限(米)，默认100"
    )
    indoorPairDistance: float = Field(
        default=50.0,
        ge=10.0,
        le=5000.0,
        description="室分到室分对打距离门限(米)，默认50"
    )
    minReuseDistanceMacro: float = Field(
        default=2000.0,
        ge=100.0,
        le=50000.0,
        description="宏站PCI最小复用距离门限(米)，默认2000"
    )
    minReuseDistanceIndoor: float = Field(
        default=500.0,
        ge=100.0,
        le=50000.0,
        description="室分PCI最小复用距离门限(米)，默认500"
    )
    macroFacingAngle: float = Field(
        default=90.0,
        ge=10.0,
        le=180.0,
        description="宏站对打小区夹角门限(度)，默认90"
    )
    indoorFacingAngle: float = Field(
        default=60.0,
        ge=10.0,
        le=180.0,
        description="室分对打小区夹角门限(度)，默认60"
    )
    reuseCheck: bool = Field(default=True, description="是否核查PCI复用距离")
    collisionCheck: bool = Field(default=True, description="是否核查PCI冲突")
    confusionCheck: bool = Field(default=True, description="是否核查PCI混淆")
    mod3Check: bool = Field(default=True, description="是否核查PCI模3，LTE/NR通用")
    mod30Check: bool = Field(default=True, description="是否核查PCI模30（仅NR生效）")
    neighborAssoc: bool = Field(
        default=True,
        description="邻区关联开关：打开后冲突/混淆/模值邻区核查基于预规划同频邻区对",
    )
    selectedCellIds: Optional[List[str]] = Field(
        default=None,
        description="选中的小区ID列表（格式：siteId_sectorId）"
    )


# ============== 邻区核查相关 ==============
class NeighborCheckConfig(BaseModel):
    """邻区核查配置（邻区六规则 + 外部数据一致性）"""

    networkType: NetworkType = Field(
        default=NetworkType.LTE, description="网络类型: LTE 或 NR（一次任务只核查一个制式）"
    )
    maxNeighborDistanceM: float = Field(
        default=3000.0,
        ge=100.0,
        le=50000.0,
        description="过远邻区距离门限(米)，已配邻区距离超过即判过远，默认3000"
    )
    minNeighborCount: int = Field(
        default=3,
        ge=1,
        le=64,
        description="邻区过少门限：源邻区数小于该值(且>0)判过少，默认3"
    )
    maxNeighborCount: int = Field(
        default=64,
        ge=1,
        le=256,
        description="邻区过多门限：源邻区数大于该值判过多，默认64"
    )
    tooFarCheck: bool = Field(default=True, description="是否核查过远邻区")
    missingCheck: bool = Field(
        default=True, description="是否核查邻区漏配（应配参考集复用邻区规划V1算法）"
    )
    noneCheck: bool = Field(default=True, description="是否核查无邻区")
    tooFewCheck: bool = Field(default=True, description="是否核查邻区过少")
    oneWayCheck: bool = Field(default=True, description="是否核查单向邻区")
    tooManyCheck: bool = Field(default=True, description="是否核查邻区过多")
    externalCheck: bool = Field(
        default=True, description="是否核查外部数据不一致（频点/TAC/PCI/带宽/PLMN，范围限勾选小区）"
    )
    selectedCellIds: Optional[List[str]] = Field(
        default=None,
        description="选中的小区ID列表（格式：siteId_sectorId）"
    )


# ============== 地图相关 ==============
class OnlineMapConfig(BaseModel):
    """在线地图配置"""

    provider: str = Field(default="openstreetmap")
    apiKey: Optional[str] = None
    style: str = Field(default="standard")


class OfflineMapConfig(BaseModel):
    """离线地图配置"""

    path: str
    format: str = Field(default="mbtiles")
    minZoom: int = Field(default=0, ge=0, le=20)
    maxZoom: int = Field(default=18, ge=0, le=20)


class MapBounds(BaseModel):
    """地图边界"""

    north: float
    south: float
    east: float
    west: float


class MapCenter(BaseModel):
    """地图中心"""

    latitude: float
    longitude: float


class MapData(BaseModel):
    """地图数据"""

    sites: List[SiteData] = []
    bounds: MapBounds
    center: MapCenter


# ============== 通用响应 ==============
class ApiResponse(BaseModel, Generic[T]):
    """通用API响应"""

    success: bool
    data: Optional[T] = None
    message: Optional[str] = None
    code: Optional[int] = None


# ============== 认证相关 ==============
class UserCreate(BaseModel):
    """用户注册/创建请求"""

    username: str = Field(min_length=3, max_length=50, description="用户名，3-50字符")
    password: str = Field(min_length=6, max_length=128, description="密码，至少6字符")
    confirm_password: str = Field(min_length=6, max_length=128, description="确认密码")
    is_admin: bool = Field(default=False, description="是否设置为管理员")
    license_expiry: Optional[str] = Field(default=None, description="授权截止日期 (ISO格式)")
    city: str = Field(min_length=1, max_length=100, description="地市（必填，须在后端预设清单中）")
    operator: str = Field(min_length=1, max_length=50, description="运营商（必填）")
    @model_validator(mode="after")
    def passwords_match(self) -> "UserCreate":
        if self.password != self.confirm_password:
            raise ValueError("两次输入的密码不一致")
        return self


class UserLogin(BaseModel):
    """用户登录请求"""

    username: str = Field(min_length=1, description="用户名")
    password: str = Field(min_length=1, description="密码")
    client_type: str = Field(default='pc', description="客户端类型: pc/app")


class ChangePasswordRequest(BaseModel):
    """修改密码请求"""

    old_password: str = Field(min_length=1, description="旧密码")
    new_password: str = Field(min_length=6, max_length=128, description="新密码，至少6字符")
    confirm_password: str = Field(min_length=1, description="确认新密码")

    @model_validator(mode="after")
    def passwords_match(self) -> "ChangePasswordRequest":
        if self.new_password != self.confirm_password:
            raise ValueError("两次输入的新密码不一致")
        return self


class ResetPasswordRequest(BaseModel):
    """管理员重置密码请求"""

    new_password: str = Field(min_length=6, max_length=128, description="新密码，至少6字符")


class UserResponse(BaseModel):
    """用户信息响应"""

    id: int
    username: str
    is_admin: bool
    is_active: bool
    is_online: Optional[bool] = None
    must_change_password: bool
    license_expiry: Optional[str] = None
    total_usage_seconds: int
    last_login: Optional[str] = None
    last_login_ip: Optional[str] = None
    created_at: Optional[str] = None
    city: Optional[str] = None
    operator: Optional[str] = None
    can_data_import: bool = False
    can_data_delete: bool = False
    can_data_update: bool = False
    can_cell_entry: bool = False
    can_cell_query_update: bool = False
    can_assistant: bool = False


class TokenResponse(BaseModel):
    """登录/注册令牌响应"""

    access_token: str
    token_type: str = "bearer"
    user: UserResponse


class UserUpdate(BaseModel):
    """管理员更新用户请求"""

    is_active: Optional[bool] = None
    is_admin: Optional[bool] = None
    license_expiry: Optional[str] = None
    must_change_password: Optional[bool] = None
    city: Optional[str] = None
    operator: Optional[str] = None
    # 组（地市+运营商）变更时的历史数据迁移范围：user=仅本人数据，group=整个旧组
    migrate_scope: Optional[str] = None
    can_data_import: Optional[bool] = None
    can_data_delete: Optional[bool] = None
    can_data_update: Optional[bool] = None
    can_cell_entry: Optional[bool] = None
    can_cell_query_update: Optional[bool] = None
    can_assistant: Optional[bool] = None


class UserSessionResponse(BaseModel):
    """用户会话响应"""

    id: int
    user_id: int
    token_jti: str
    login_time: Optional[str] = None
    logout_time: Optional[str] = None
    last_activity: Optional[str] = None


class UserDetailResponse(UserResponse):
    """用户详情（含会话历史）"""

    sessions: List[UserSessionResponse] = []


class UserListResponse(BaseModel):
    """用户列表响应"""

    total: int
    users: List[UserResponse]


# ============== SQL 数据响应模型 ==============
class WorkbookOut(BaseModel):
    id: str
    user_id: int
    name: str
    file_type: str
    network_types: Optional[List[str]] = None
    status: str
    size: Optional[int] = None
    original_path: Optional[str] = None
    metadata: Optional[dict] = None
    error_message: Optional[str] = None
    created_at: str
    updated_at: Optional[str] = None


class SectorPreview(BaseModel):
    """扇区预览（分页返回）"""
    id: int
    sector_id: str
    name: Optional[str] = None
    pci: Optional[int] = None
    tac: Optional[int] = None
    azimuth: Optional[float] = None
    longitude: Optional[float] = None
    latitude: Optional[float] = None
    network_type: Optional[str] = None
    cell_cover_type: Optional[int] = None


class WorkbookPreview(BaseModel):
    workbook: WorkbookOut
    sectors: List[SectorPreview]
    total: int
    page: int
    page_size: int


class GeoFileOut(BaseModel):
    id: str
    user_id: int
    filename: str
    file_path: str
    geometry_type: str
    point_count: Optional[int] = None
    bbox: Optional[List[float]] = None
    file_size: Optional[int] = None
    created_at: str


class LayerOut(BaseModel):
    id: str
    user_id: int
    name: str
    file_path: str
    layer_type: str
    geometry_type: str
    feature_count: Optional[int] = None
    bbox: Optional[List[float]] = None
    file_size: Optional[int] = None
    created_at: str


# ============== APP 版本管理 ==============
class AppVersionCreate(BaseModel):
    """创建 APP 版本请求"""
    version: str = Field(min_length=1, max_length=20, description="版本号，如 1.2.0")
    changelog: Optional[str] = Field(default=None, description="更新说明")
    is_latest: bool = Field(default=False, description="是否标记为最新版本")


class AppVersionUpdate(BaseModel):
    """更新 APP 版本请求"""
    version: Optional[str] = Field(default=None, max_length=20)
    changelog: Optional[str] = None
    is_latest: Optional[bool] = None


class AppVersionOut(BaseModel):
    """APP 版本响应"""
    id: int
    version: str
    changelog: Optional[str] = None
    apk_filename: str
    file_size: Optional[int] = None
    is_latest: bool
    download_count: int = 0
    created_at: str
    updated_at: Optional[str] = None
