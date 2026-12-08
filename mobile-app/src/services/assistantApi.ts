/**
 * 网优助手 API：复用后端 /assistant 契约。
 * AI Key/模型配置由后端按当前账号会话持有（GET/PUT /assistant/config），App 不持有密钥。
 */
import { apiService } from './api';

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
    conflicts?: PlanningConflict[];
    note?: string;
    message?: string;
  };
  tac?: {
    status?: string;
    target_tac?: number | null;
    dominant_tac?: number | null;
    diff_tac_ratio?: number | null;
    valid_neighbor_count?: number;
    is_singularity?: boolean;
    neighbor_tac_distribution?: { tac: number; count: number }[];
    note?: string;
    message?: string;
  };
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

  /** 提交异步诊断任务：立即返回 task_id，避免长连接被代理 120 秒读超时打断。 */
  startDiagnose(cellName: string, start?: string | null, end?: string | null): Promise<{
    success?: boolean; task_id?: string; status?: string;
  }> {
    return apiService.request({
      method: 'POST', url: '/assistant/diagnose/async',
      data: { cell_name: cellName, start: start || undefined, end: end || undefined },
      timeout: 30000,
    });
  },

  /** 轮询诊断任务状态；完成后用 report_id 调 getReport 拉正文。 */
  diagnoseTaskStatus(taskId: string): Promise<{
    success?: boolean; task_id?: string; status: string; cell_name?: string;
    report_id?: number | null; error?: string | null;
  }> {
    return apiService.request({
      method: 'GET', url: `/assistant/diagnose/tasks/${encodeURIComponent(taskId)}`,
      timeout: 30000,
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
