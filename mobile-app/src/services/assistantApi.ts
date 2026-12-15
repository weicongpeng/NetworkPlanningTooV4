/**
 * 网优助手 API：复用后端 /assistant 契约。
 * AI Key/模型配置由后端按当前账号会话持有（GET/PUT /assistant/config），App 不持有密钥。
 */
import { apiService } from './api';

/** 与网页端诊断迷你地图共用半径档位，分享快照按当前档位取数。 */
export const MINI_MAP_RADIUS_OPTIONS = [0.5, 1, 2, 3, 5, 10, 20];
export const DEFAULT_MINI_MAP_RADIUS_KM = 1;

/** 报告基础工参字段中文标签：后端 key 保持英文，展示按移动端既有中文风格映射。 */
export const IDENTITY_LABELS: Record<string, string> = {
  cell_name: '小区名称', cell_id: '小区ID', network_type: '制式',
  site_name: '基站名称', site_id: '基站ID', longitude: '经度', latitude: '纬度',
  azimuth: '方位角', height: '高度', pci: 'PCI', tac: 'TAC', frequency: '频点',
};

export const PLAN_CHECK_LABELS: Record<string, string> = {
  reuse_distance: 'PCI复用距离过小', collision: 'PCI冲突', confusion: 'PCI混淆',
  mod3_same_site: '同站模3冲突', mod3_facing: '对打模3冲突', mod30_same_site: '同站模30冲突',
};

export interface AssistantChart {
  type: string;
  title?: string;
  note?: string;
  x?: { label?: string; categories?: string[] };
  y?: { label?: string; unit?: string };
  series?: { name?: string; data?: (number | null)[] }[];
  values?: { x: string; y: string; v: number | null }[];
  value?: number;
  label?: string;
  unit?: string;
  points?: unknown[];
}

export interface PlanningConflict {
  check_type: string;
  check_label?: string;
  reason: string;
  cell_name: string;
  distance_m?: number;
  pci?: number | null;
  frequency?: number | null;
}

export interface PlanningNeighborAssoc {
  status?: string;
  checked_neighbors?: number;
  skipped_neighbors?: number;
  message?: string;
  note?: string;
}

export interface PlanningNeighborRelations {
  found?: boolean;
  source?: 'nms' | 'geo';
  message?: string;
  note?: string;
  count?: number;
  external_count?: number;
  reverse_count?: number;
  is_nr_source?: boolean;
  nr_lte_count?: number;
  rows?: {
    source_key?: string | null;
    source_site_id?: string | null;
    source_cell_name?: string | null;
    cell_name?: string;
    target_key?: string;
    relation_type?: string;
    source_vendor?: string | null;
    target_vendor?: string | null;
    is_external?: boolean;
    distance_km?: number;
    pci?: number | null;
  }[];
}

export interface AssistantPlanning {
  found?: boolean;
  message?: string;
  search_radius_km?: number;
  nearby_count?: number;
  pci?: {
    status?: string;
    target_pci?: number | null;
    target_frequency?: number | null;
    reuse_gate_m?: number;
    nearest_same_pci_distance_m?: number | null;
    nearest_same_pci_cell?: string | null;
    checked_neighbors?: number;
    neighbor_assoc?: PlanningNeighborAssoc;
    conflicts?: PlanningConflict[];
    note?: string;
    message?: string;
  };
  tac?: {
    status?: string;
    target_tac?: number | null;
    layer_tac?: number | string | null;
    layer_status?: 'unavailable' | 'matched' | 'unmatched';
    dominant_tac?: number | null;
    diff_tac_ratio?: number | null;
    valid_neighbor_count?: number;
    is_singularity?: boolean;
    neighbor_tac_distribution?: { tac: number; count: number }[];
    note?: string;
    message?: string;
  };
  neighbor_relations?: PlanningNeighborRelations;
}

export interface DiagnosisFinding {
  id: string;
  rule_id?: string;
  scene: string;
  status: string;
  status_label?: string;
  threshold_status?: string;
  evidence?: {
    id: string;
    label?: string;
    value?: number;
    unit?: string;
    op?: string;
    threshold?: number;
  }[];
  suggestions?: string[];
  root_causes?: string[];
}

/** 后端 report_schema 固定槽位（与网页端 DiagnosisReport 同源） */
export interface DiagnosisReport {
  success?: boolean;
  ok?: boolean;
  error?: string;
  message?: string;
  candidates?: unknown[];
  report_id?: number;
  created_at?: string;
  cell_name?: string;
  network_type?: string;
  window?: { start?: string | null; end?: string | null };
  identity?: { found?: boolean; message?: string; [key: string]: any };
  params?: {
    found?: boolean;
    message?: string;
    note?: string;
    rows?: { name: string; value: any; anomaly?: string | null }[];
    anomalies?: any[];
  };
  alarms?: {
    available?: boolean;
    message?: string;
    note?: string | null;
    cell_alarms?: Record<string, any>[];
    site_alarms?: Record<string, any>[];
  };
  kpi?: {
    rows?: { metric_id: string; name: string; value: number; unit?: string }[];
    /** 按日趋势行：键含「时间(日)」与各 metric_id */
    trend?: Record<string, unknown>[];
    granularity?: string | null;
    granularity_label?: string;
    charts?: AssistantChart[];
    notes?: string[];
  };
  planning?: AssistantPlanning;
  findings?: DiagnosisFinding[];
  narrative?: {
    conclusion?: string;
    suggestions?: { text: string; evidence?: string[] }[];
    source?: string;
    reason?: string;
  };
  similar_cases?: { report_id: number; cell_name: string; created_at: string; overlap: number }[];
}

/** 周边扇区（后端 /assistant/map/nearby，坐标为 WGS84） */
export interface MapSector {
  cell_name: string;
  site_name?: string | null;
  network_type?: string | null;
  longitude: number;
  latitude: number;
  azimuth?: number | null;
  beamwidth?: number | null;
  height?: number | null;
  pci?: number | null;
  tac?: number | null;
  frequency?: number | null;
  cell_cover_type?: number | null;
  distance_km: number;
  is_target: boolean;
}

export interface NearbyMapResponse {
  success?: boolean;
  found: boolean;
  message?: string;
  cell_name?: string;
  /** [lon, lat]，WGS84 */
  center?: [number, number];
  radius_km?: number;
  count?: number;
  truncated?: boolean;
  sectors?: MapSector[];
}

/** 本地缓存列表项：报告全文另存单文件，列表只读摘要 */
export interface DiagnosisReportSummary {
  local_id: string;
  report_id?: number;
  cell_name: string;
  network_type?: string;
  created_at: string;
  saved_at: string;
  conclusion?: string;
  hit_count: number;
}

export const assistantApi = {
  /** 诊断耗时可能较长（含 LLM 生成），单独放宽超时 */
  diagnose(cellName: string): Promise<DiagnosisReport> {
    return apiService.request<DiagnosisReport>({
      method: 'POST',
      url: '/assistant/diagnose',
      timeout: 300000,
      data: { cell_name: cellName },
    });
  },

  /** KPI 口径切换：只重算 KPI 槽位，不改规则结论、不新增报告 */
  recomputeKpi(cellName: string, granularity: 'busy_hour' | 'day',
    start?: string | null, end?: string | null): Promise<{
      success?: boolean; kpi?: DiagnosisReport['kpi'];
    }> {
    return apiService.request({
      method: 'POST',
      url: '/assistant/diagnose/kpi',
      data: {
        cell_name: cellName,
        granularity,
        start: start || undefined,
        end: end || undefined,
      },
    });
  },

  /** 单份报告详情：IM 报告卡片按 report_id 拉取，后端按数据组鉴权 */
  getReport(reportId: number): Promise<DiagnosisReport> {
    return apiService.request<DiagnosisReport>({
      method: 'GET',
      url: `/assistant/reports/${reportId}`,
    });
  },

  /** 与网页端共用后端 Markdown 导出，保证分享出去的报告内容一致 */
  reportMarkdown(reportId: number): Promise<{ success?: boolean; markdown?: string }> {
    return apiService.request({
      method: 'GET',
      url: `/assistant/reports/${reportId}/markdown`,
    });
  },

  /** 发布报告 HTML 快照，换取微信等外部浏览器可直接打开的分享链接 */
  publishSharedReport(reportId: number, html: string): Promise<{
    success?: boolean; token?: string; expires_at?: string;
  }> {
    return apiService.request({
      method: 'POST',
      url: `/assistant/reports/${reportId}/share-html`,
      data: { html },
      timeout: 60000,
    });
  },

  /** 基础工参小地图：只取周边扇区几何与标识，底图由 App 内 WebView 绘制 */
  getNearbyMap(cellName: string, radiusKm = 1): Promise<NearbyMapResponse> {
    return apiService.request<NearbyMapResponse>({
      method: 'GET',
      url: '/assistant/map/nearby',
      params: { cell_name: cellName, radius_km: radiusKm },
    });
  },
};
