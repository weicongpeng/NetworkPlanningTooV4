import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react'
import { Upload, FileSpreadsheet, Trash2, Download, Loader2, AlertCircle, RefreshCw, CheckCircle2, Layers, FileDown, MapPin, Navigation, CheckSquare, Square, ScrollText, Maximize2, Minimize2, RadioTower, BarChart3, Search, Database, ChevronDown, ChevronRight, BellRing, Network } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useDataStore } from '../store/dataStore'
import { dataApi, assistantApi, getStoredAuthToken } from '../services/api'
import type { CellRow, DataItem } from '@shared/types'
import { DATA_REFRESH_EVENT, triggerDataRefresh } from '../store/dataStore'
import { DESKTOP_SYNCED_EVENT } from '../store/desktopSyncStore'
import { mapDataService } from '../services/mapDataService'
import { indexedDBService } from '../services/indexedDBService'
import { CellParamsTable } from '../components/DataTable/CellParamsTable'
import { CellQueryUpdateContent } from '../components/DataTable/CellQueryUpdateCard'
import { cellDedupKey } from '../utils/cellDedup'
import { formatIdRangeSample, formatImportWarning, formatImportWarningTitle } from '../utils/importWarnings'
import type { ImportWarning } from '../utils/importWarnings'
import { useDownloadStore } from '../store/downloadStore'
import { useTranslation } from 'react-i18next'
import { useAuthStore } from '../store/authStore'

// ===== 数据图标（导入区与已导入列表共用同一份映射，保证同类文件图标完全一致） =====

/** 网优助手数据集类型（与后端 ingest_service.DATASET_TYPES 一致） */
type StationDatasetType = 'station_params' | 'station_metrics' | 'station_alarms' | 'station_neighbors'

const STATION_DATASET_LABEL_KEY: Record<StationDatasetType, string> = {
  station_params: 'data.stationParamsLabel',
  station_metrics: 'data.stationMetricsLabel',
  station_alarms: 'data.stationAlarmsLabel',
  station_neighbors: 'data.stationNeighborsLabel',
}

/** 图标种类：按数据条目形态归类 */
type DataIconKind =
  | 'station_params'   // 基站参数
  | 'station_metrics'  // 基站指标
  | 'station_alarms'   // 历史告警（网管导出）
  | 'station_neighbors' // 邻区关系（网管/规划导出）
  | 'geo_point'        // 地理化数据（点）
  | 'geo_sector'       // 地理化数据（扇区）
  | 'excel'            // Excel 类工参（全量工参/待规划/普通 Excel）
  | 'layers'           // 图层文件（MapInfo / 图层包）
  | 'current_params'   // 现网工参（网管导出包，与图层文件同为 ZIP，需区分）
  | 'archive'          // 未知来源的压缩包

/** 种类 → 图标与配色（列表与导入区共用） */
const DATA_ICONS: Record<DataIconKind, { Icon: LucideIcon; color: string }> = {
  station_params: { Icon: RadioTower, color: 'text-primary' },
  station_metrics: { Icon: BarChart3, color: 'text-primary' },
  station_alarms: { Icon: BellRing, color: 'text-primary' },
  station_neighbors: { Icon: Network, color: 'text-primary' },
  geo_point: { Icon: MapPin, color: 'text-primary' },
  geo_sector: { Icon: Navigation, color: 'text-primary' },
  excel: { Icon: FileSpreadsheet, color: 'text-primary' },
  layers: { Icon: Layers, color: 'text-primary' },
  current_params: { Icon: FileSpreadsheet, color: 'text-primary' },
  archive: { Icon: Upload, color: 'text-muted-foreground' },
}

/** 网管现网工参导出包文件名契约：BaselineLab*（与后端 CURRENT_PARAMS_PREFIX 一致） */
export function isCurrentParamsFilename(name?: string): boolean {
  return (name || '').trim().toLowerCase().startsWith('baselinelab')
}

/** 已导入条目 → 图标种类（优先按用户导入路径 fileType 判定） */
function dataItemIconKind(item: DataItem): DataIconKind {
  // fileType 的共享类型未覆盖助手数据集类型（station_params/station_metrics），此处按字符串比较
  const fileType = item.fileType as string | undefined
  if (fileType === 'station_params') return 'station_params'
  if (fileType === 'station_metrics') return 'station_metrics'
  if (fileType === 'station_alarms') return 'station_alarms'
  if (fileType === 'station_neighbors') return 'station_neighbors'
  if (fileType === 'geo_data') {
    return item.geometryType === 'sector' ? 'geo_sector' : 'geo_point'
  }
  if (fileType === 'full_params') return 'excel'
  if (fileType === 'target_cells') return 'excel'
  // 现网工参合并（中兴）产物按「现网工参」归类展示
  if (fileType === 'merged_current_params') return 'current_params'
  // 现网工参：网管导出包与图层文件同为 ZIP。包名以 BaselineLab 开头时以包名为准，
  // 覆盖存量索引里被误标成 map_layer / 没有 fileType 的条目（桌面同步包、旧前端上传）。
  if (fileType === 'current_params' || isCurrentParamsFilename(item.name)) return 'current_params'
  // 图层文件：用户从「图层文件」入口上传（图层包 / MapInfo）
  if (fileType === 'map_layer' || fileType === 'tac_layer' || fileType === 'mapinfo_layer') return 'layers'
  if (item.type === 'excel') return 'excel'
  // 历史条目没有导入路径：按内容兜底（map 类型默认图层文件）
  if (item.type === 'map') return 'layers'
  return 'archive'
}

/** 导入区上传类型 → 图标种类（与该类型导入后生成的条目图标一致） */
const UPLOAD_ICON_KIND: Record<string, DataIconKind> = {
  full_params: 'excel',
  current_params: 'current_params',
  map_layer: 'layers',
  geo_data: 'geo_point',
  station_params: 'station_params',
  station_metrics: 'station_metrics',
  station_alarms: 'station_alarms',
  station_neighbors: 'station_neighbors',
}

/** 统一的图标渲染 */
function DataIcon({ kind, size = 16 }: { kind: DataIconKind; size?: number }) {
  const { Icon, color } = DATA_ICONS[kind]
  return <Icon size={size} className={color} />
}

// ===== 已导入数据：按「导入数据」的各入口分类 =====

/** 数据大类，顺序与「导入数据」框一致 */
type DataGroupKey =
  | 'full_params'
  | 'current_params'
  | 'map_layer'
  | 'geo_data'
  | 'station_params'
  | 'station_metrics'
  | 'station_alarms'
  | 'station_neighbors'

interface DataGroupDef {
  key: DataGroupKey
  /** 分组标题的 i18n key */
  labelKey: string
  /** 中文兜底文案 */
  label: string
  /** 分组图标：与「导入数据」框中该入口的图标完全一致 */
  icon: DataIconKind
}

/** 分组定义（标题 + 图标），图标直接复用导入区的种类映射 */
export const DATA_GROUPS: DataGroupDef[] = [
  { key: 'full_params', labelKey: 'data.fullParams', label: '全量工参', icon: UPLOAD_ICON_KIND.full_params },
  { key: 'current_params', labelKey: 'data.currentParams', label: '现网工参', icon: UPLOAD_ICON_KIND.current_params },
  { key: 'map_layer', labelKey: 'data.mapLayer', label: '图层文件', icon: UPLOAD_ICON_KIND.map_layer },
  { key: 'geo_data', labelKey: 'data.geoData', label: '地理化数据', icon: UPLOAD_ICON_KIND.geo_data },
  { key: 'station_params', labelKey: 'data.stationParamsLabel', label: '基站参数', icon: UPLOAD_ICON_KIND.station_params },
  { key: 'station_metrics', labelKey: 'data.stationMetricsLabel', label: '基站指标', icon: UPLOAD_ICON_KIND.station_metrics },
  { key: 'station_alarms', labelKey: 'data.stationAlarmsLabel', label: '历史告警', icon: UPLOAD_ICON_KIND.station_alarms },
  { key: 'station_neighbors', labelKey: 'data.stationNeighborsLabel', label: '邻区关系', icon: UPLOAD_ICON_KIND.station_neighbors },
]

/** 图标种类 → 数据大类（图标种类已按导入路径判定，故分组口径与其天然一致） */
const ICON_KIND_GROUP: Record<DataIconKind, DataGroupKey> = {
  station_params: 'station_params',
  station_metrics: 'station_metrics',
  station_alarms: 'station_alarms',
  station_neighbors: 'station_neighbors',
  geo_point: 'geo_data',
  geo_sector: 'geo_data',
  excel: 'full_params',
  layers: 'map_layer',
  current_params: 'current_params',
  archive: 'full_params',
}

/**
 * 数据条目 → 各大类（优先按用户导入路径 fileType，历史条目按内容兜底）。
 * 直接复用 dataItemIconKind 的判定，保证分类与「导入数据」框的图标口径完全一致。
 */
export function dataGroupKeyOf(item: DataItem): DataGroupKey {
  return ICON_KIND_GROUP[dataItemIconKind(item)]
}

/** 把过滤后的文件按各大类归桶（保持原有列表顺序，空类也保留） */
export function groupDataItems(items: DataItem[]): Map<DataGroupKey, DataItem[]> {
  const groups = new Map<DataGroupKey, DataItem[]>()
  DATA_GROUPS.forEach(g => groups.set(g.key, []))
  items.forEach(item => {
    groups.get(dataGroupKeyOf(item))!.push(item)
  })
  return groups
}

const STATION_POLL_FAILED = 'data.stationPollFailed'

/** 等待网优助手上传解析结束；unknown 视为失败，避免批量导入卡住。 */
async function waitStationUpload(pollKey: string): Promise<{
  status: string
  error?: string
  result?: { noData?: boolean; skippedFiles?: { name: string; reason: string }[] }
}> {
  let status = ''
  let pollFailures = 0
  while (status !== 'ready' && status !== 'error' && status !== 'unknown') {
    try {
      const st: any = await assistantApi.uploadStatus(pollKey)
      pollFailures = 0
      if (st.status === 'ready' || st.status === 'error' || st.status === 'unknown') return st
      status = st.status
    } catch {
      pollFailures += 1
      if (pollFailures >= 3) return { status: 'error', error: STATION_POLL_FAILED }
    }
    await new Promise(resolve => setTimeout(resolve, 1500))
  }
  return { status }
}

export function DataPage() {
  const { t } = useTranslation()
  // 细粒度权限：管理员自动拥有全部权限
  const currentUser = useAuthStore((s) => s.user)
  const isAdmin = !!currentUser?.is_admin
  const permImport = isAdmin || !!currentUser?.can_data_import
  const permDelete = isAdmin || !!currentUser?.can_data_delete
  const permUpdate = isAdmin || !!currentUser?.can_data_update
  const permCellEntry = isAdmin || !!currentUser?.can_cell_entry
  const permCellQueryUpdate = isAdmin || !!currentUser?.can_cell_query_update
  const permAssistant = isAdmin || !!currentUser?.can_assistant

  const [selectedId, setSelectedId] = useState<string | null>(null)

  // 批量选择状态
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [batchDeleting, setBatchDeleting] = useState(false)

  // 工参更新相关状态
  const [selectedFullParamId, setSelectedFullParamId] = useState<string>('')
  const [selectedCurrentParamId, setSelectedCurrentParamId] = useState<string>('')
  const [updateSuccess, setUpdateSuccess] = useState<string | null>(null)
  const [outputAllColumns, setOutputAllColumns] = useState(false)
  // 工参更新(中兴)使用的场景图层；空串表示不加载，touched 标记防止刷新列表覆盖用户选择
  const [selectedSceneLayerId, setSelectedSceneLayerId] = useState<string>('')
  const [sceneLayerTouched, setSceneLayerTouched] = useState(false)

  // 上传成功消息
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null)

  // 上传失败详细错误（透传后端真实原因，不再只显示"上传失败"）
  const [uploadError, setUploadError] = useState<string | null>(null)

  // 号段越界提醒默认只展示前几条，点击可展开/收起全部（按文件+提醒索引记忆）
  const [expandedIdWarnings, setExpandedIdWarnings] = useState<Set<string>>(new Set())

  // 各上传项的状态
  const [uploadStatus, setUploadStatus] = useState<Record<string, 'idle' | 'success' | 'error'>>({
    full_params: 'idle',
    current_params: 'idle',
    map_layer: 'idle',
    geo_data: 'idle',
    station_params: 'idle',
    station_metrics: 'idle',
    station_alarms: 'idle',
    station_neighbors: 'idle',
  })

  // 下载状态跟踪
  const downloadStore = useDownloadStore()

  // 操作日志（模块级按账号分桶：页面切换保留、刷新后消失；同一设备切换/注册账号互不串日志）
  interface LogEntry {
    id: number
    time: string
    type: 'upload' | 'download' | 'delete' | 'update' | 'terminal' | 'info' | 'error'
    message: string
    detail?: string
    status?: 'running' | 'success' | 'error'
    // 用于去重覆盖的 key（同一操作的多次状态变更共用同一 key）
    opKey?: string
  }
  interface LogBucket { entries: LogEntry[]; id: number }
  const _buckets: Record<string, LogBucket> =
    (window as any).__nptLogByUser || ((window as any).__nptLogByUser = {})

  // 按当前账号取桶；addLog 经 ref 读取，保证换账号后闭包指向新账号的桶
  const logUsername = currentUser?.username || '__anonymous__'
  const currentBucket = () => _buckets[logUsername] || (_buckets[logUsername] = { entries: [], id: 0 })
  const bucketRef = useRef<LogBucket>(currentBucket())
  bucketRef.current = currentBucket()

  const [logs, setLogs] = useState<LogEntry[]>(() => [...bucketRef.current.entries])
  const logEndRef = useRef<HTMLDivElement>(null)

  // 账号变化（含同一设备注册新用户）时切到该账号自己的日志桶
  useEffect(() => {
    setLogs([...bucketRef.current.entries])
  }, [logUsername])

  // 退出登录时清空当前账号日志（事件由 authStore.logout 派发）
  useEffect(() => {
    const handleLogout = () => {
      bucketRef.current.entries = []
      setLogs([])
    }
    window.addEventListener('auth:logout', handleLogout)
    return () => window.removeEventListener('auth:logout', handleLogout)
  }, [])

  const addLog = useCallback((
    type: LogEntry['type'],
    message: string,
    status?: LogEntry['status'],
    detail?: string,
    opKey?: string,
  ) => {
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
    const store = bucketRef.current
    store.id += 1
    const entry: LogEntry = { id: store.id, time, type, message, status, detail, opKey }

    // 直接在当前账号的桶上操作，避免 React 闭包问题
    const arr = store.entries
    let replaced = false
    if (opKey && arr.length > 0) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].opKey === opKey) { arr[i] = entry; replaced = true; break }
      }
    }
    if (!replaced) {
      if (arr.length >= 200) arr.shift()
      arr.push(entry)
    }
    // 用新数组引用触发 React 重渲染
    setLogs([...arr])
  }, [])

  // 自动滚动到最新日志
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs.length])

  const {
    items,
    loading,
    uploadingType,
    isUpdating,
    error,
    fetchList,
    uploadExcel,
    uploadMap,
    uploadGeoData,
    deleteItem,
    updateParameters,
  } = useDataStore()

  // 已导入数据中的图层（含用户自由选择的其他场景图层）；首次加载默认选中名为「场景图层」的条目
  const sceneLayerFiles = items.filter(i => i.fileType === 'map_layer')
  useEffect(() => {
    if (sceneLayerTouched || selectedSceneLayerId) return
    const files = items.filter(i => i.fileType === 'map_layer')
    const preferred = files.find(i => i.name === '场景图层')
      || files.find(i => i.name.includes('场景'))
    if (preferred) setSelectedSceneLayerId(preferred.id)
  }, [items, sceneLayerTouched, selectedSceneLayerId])

  // 打开数据页时刷新用户权限（感知管理员的最新权限配置）
  useEffect(() => {
    useAuthStore.getState().fetchUser()
  }, [])

  // 初始化数据列表 + 监听跨页面刷新事件
  useEffect(() => {
    fetchList(1, 50, true)  // forceRefresh=true 跳过 IndexedDB 缓存，确保同步状态最新

    // 监听数据刷新事件（从其他页面触发，如PCI应用后）
    const handleDataRefresh = () => {
      console.log('[DataPage] 收到数据刷新事件，正在刷新列表...')
      fetchList(1, 50, true)
    }

    window.addEventListener(DATA_REFRESH_EVENT, handleDataRefresh)
    // 桌面端共享模式同步落地后刷新：避免正在用的数据仍是旧版本
    const handleDesktopSynced = () => {
      console.log('[DataPage] 桌面端同步完成，正在刷新列表...')
      fetchList(1, 50, true)
    }
    window.addEventListener(DESKTOP_SYNCED_EVENT, handleDesktopSynced)

    return () => {
      window.removeEventListener(DATA_REFRESH_EVENT, handleDataRefresh)
      window.removeEventListener(DESKTOP_SYNCED_EVENT, handleDesktopSynced)
    }
  }, [])

  // 定时轮询：挂载后始终运行，每 5 秒检查是否有需要同步的文件
  // 只有检测到 excelSynced===false 时才发起带 forceRefresh 的 API 请求
  // 从不自终止（避免缓存导致误判），组件卸载时自动清理
  useEffect(() => {
    const timer = setInterval(() => {
      const current = useDataStore.getState().items
      if (current.some(item => item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined))) {
        fetchList(1, 50, true)  // forceRefresh=true 跳过 IndexedDB 缓存
      }
    }, 5000)

    return () => clearInterval(timer)
  }, [fetchList])

  // 后台解析中的数据集（status=processing）：每 10 秒强制刷新列表，
  // 解析完成（ready/error）后自动停止轮询并更新状态徽标。
  // 解析在后端线程运行，离开页面再回来靠此轮询恢复进度反馈。
  const hasProcessing = items.some(item => item.status === 'processing')
  useEffect(() => {
    if (!hasProcessing) return
    const timer = setInterval(() => {
      fetchList(1, 50, true)
    }, 10000)
    return () => clearInterval(timer)
  }, [hasProcessing, fetchList])

  const isDesktop = !!(window as any).electronAPI

  const [stationBusy, setStationBusy] = useState('')
  // 网优助手分块上传进度（按数据集类型记录 0-100），上传完成进入后台解析后清空
  const [stationProgress, setStationProgress] = useState<Record<string, number>>({})

  // 网优助手基站参数/指标/告警导入（独立端点，后台解析后刷新列表）
  const handleStationUpload = async (e: React.ChangeEvent<HTMLInputElement>, dataType: StationDatasetType) => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    if (!files.length) return
    const label = t(STATION_DATASET_LABEL_KEY[dataType])
    const fileNames = files.map(f => f.name).join(', ')
    const batchKey = `upload:${dataType}:${fileNames}`
    addLog('upload', t('data.stationUploadStart', { label, name: fileNames }),
      'running', undefined, batchKey)
    setStationBusy(dataType)
    setUploadStatus(prev => ({ ...prev, [dataType]: 'idle' }))
    setStationProgress(prev => ({ ...prev, [dataType]: 0 }))
    let allSuccess = true
    const failures: string[] = []

    // 阶段一：先把所有文件传输完成（后端 complete 即启动后台解析）。
    // 不能边传边等解析——一份 7 天指标解析要数分钟，会阻塞后续文件传输。
    const uploaded: { file: File; pollKey: string; opKey: string }[] = []
    for (const [index, file] of files.entries()) {
      const opKey = `upload:${dataType}:${index}:${file.name}`
      try {
        const res: any = await assistantApi.uploadDataset(file, dataType, (percent) => {
          // 多文件时按已完成份数折算整体上传进度
          const overall = Math.round(((index + percent / 100) / files.length) * 100)
          setStationProgress(prev => ({ ...prev, [dataType]: Math.min(overall, 100) }))
        })
        uploaded.push({ file, pollKey: res.pollKey || file.name, opKey })
      } catch (err: any) {
        allSuccess = false
        const detail = err?.response?.data?.detail || err.message
        const failure = t('data.stationUploadFailed', { label, error: `${file.name}: ${detail}` })
        failures.push(failure)
        addLog('upload', failure, 'error', undefined, opKey)
      }
    }

    // 阶段二：全部传输完成后逐个等待解析（后端串行锁保证不并发写库）
    setStationProgress(prev => ({ ...prev, [dataType]: -1 }))
    for (const { file, pollKey, opKey } of uploaded) {
      const st = await waitStationUpload(pollKey)
      if (st.status === 'ready' && !st.result?.noData) {
        addLog('upload', t('data.stationImported', { label, name: file.name }), 'success', undefined, opKey)
      } else {
        allSuccess = false
        const rawError = st.result?.noData
          ? `${t('data.stationNoData')}${st.result.skippedFiles?.length
              ? `：${st.result.skippedFiles[0].reason}` : ''}`
          : (st.error || st.status)
        const error = rawError === STATION_POLL_FAILED ? t(rawError) : rawError
        const failure = t('data.stationParseFailed', { label, error: `${file.name}: ${error}` })
        failures.push(failure)
        addLog('upload', failure, 'error', undefined, opKey)
      }
    }
    setStationBusy('')
    setStationProgress(prev => ({ ...prev, [dataType]: -1 }))
    setUploadStatus(prev => ({ ...prev, [dataType]: allSuccess ? 'success' : 'error' }))
    addLog('upload', t('data.stationUploadStart', { label, name: fileNames }),
      allSuccess ? 'success' : 'error', undefined, batchKey)
    if (allSuccess) {
      setTimeout(() => setUploadStatus(prev => ({ ...prev, [dataType]: 'idle' })), 3000)
    } else {
      alert(failures.join('\n'))
    }
    await indexedDBService.delete('data_list_cache')
    fetchList(1, 50, true)
    triggerDataRefresh()
  }

  const handleDownloadTemplate = async (templateType: 'full_params' | 'target_cells' | 'geo_data') => {
    try {
      // 确定下载文件名
      let filename: string
      if (templateType === 'full_params') {
        filename = 'ProjectParameter.xlsx'
      } else if (templateType === 'target_cells') {
        filename = 'cell-tree-export.xlsx'
      } else if (templateType === 'geo_data') {
        filename = 'GeoDataTemplate.zip'
      } else {
        filename = 'template.xlsx'
      }
      const url = `/api/v1/data/template/${templateType}`

      console.log('[Template Download] Requesting:', templateType, 'as', filename)

      // 强制使用 Fetch + Blob 模式
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`)

      const blob = await response.blob()
      if (blob.size === 0) throw new Error(t('data.emptyFile') || '文件内容为空')

      console.log('[Template Download] Blob size:', blob.size)

      // 优先使用 File System Access API 弹出保存对话框
      if ('showSaveFilePicker' in window) {
        try {
          const ext = filename.endsWith('.zip') ? '.zip' : '.xlsx';
          const opts: any = {
            suggestedName: filename,
            types: ext === '.zip'
              ? [{ description: 'ZIP Archive', accept: { 'application/zip': ['.zip'] } }]
              : [{ description: 'Excel File', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] } }]
          };
          const handle = await (window as any).showSaveFilePicker(opts);
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          console.log('[Template Download] Saved via File Picker:', filename);
          return;
        } catch (pickerErr: any) {
          if (pickerErr.name === 'AbortError') {
            console.log('[Template Download] User cancelled');
            return;
          }
          console.warn('[Template Download] showSaveFilePicker failed, falling back:', pickerErr);
        }
      }

      const blobUrl = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = blobUrl
      link.setAttribute('download', filename)
      document.body.appendChild(link)
      link.click()

      setTimeout(() => {
        document.body.removeChild(link)
        window.URL.revokeObjectURL(blobUrl)
      }, 100)

      console.log('[Template Download] Success:', filename)
    } catch (err: any) {
      console.error('[Template Download] Failed:', err)
      alert(`${t('data.downloadTemplateFailed') || '下载模板失败'}: ${err.message || (t('data.unknownError') || '未知错误')}`)
    }
  }

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>, type: 'excel' | 'map', context: string) => {
    const files = Array.from(event.target.files || [])
    if (files.length === 0) return

    // 全量工参文件名契约：必须以 ProjectParameter 开头（后端同样强校验）
    if (context === 'full_params') {
      const invalid = files.find(f => !f.name.toLowerCase().startsWith('projectparameter'))
      if (invalid) {
        event.target.value = ''
        alert(`${t('data.invalidFullParamsName') || '文件名不符合规范：全量工参文件名必须以 "ProjectParameter" 开头，请下载最新模板并保持模板文件名前缀不变。'}\n\n${invalid.name}`)
        return
      }
    }

    // 详尽日志
    console.log('[Upload] Starting upload process')
    console.log('[Upload] Mode:', isDesktop ? 'Desktop' : 'Web Browser')
    console.log('[Upload] Files:', files.map(f => f.name).join(', '))
    console.log('[Upload] Type:', type, 'Context:', context)

    const fileNames = files.map(f => f.name).join(', ')
    addLog('upload', `开始${context === 'geo_data' ? '地理化' : context === 'full_params' ? '全量工参' : context === 'current_params' ? '现网工参' : context === 'map_layer' ? '图层' : ''}上传: ${fileNames}`, 'running', undefined, `upload:${fileNames}`)

    // 按类型选择上传函数：
    // - 地理化数据 → uploadGeoData(file, filePath)
    // - Excel 类（全量工参）→ uploadExcel(file, context)
    // - 地图类（图层文件 / 现网工参，均为 ZIP 等）→ uploadMap(file, filePath, extraFiles, context)
    //   地图类必须带上「用户导入路径」：后端据此把条目标记为 map_layer / current_params，
    //   「已导入数据」列表才能按导入路径渲染对应类型图标
    const uploadOne = async (file: File, filePath?: string, extraFiles?: File[]) => {
      if (context === 'geo_data') return uploadGeoData(file, filePath)
      if (type === 'excel') return uploadExcel(file, context)
      return uploadMap(file, filePath, extraFiles, context)
    }

    // 设置上传状态为进行中
    setUploadStatus(prev => ({ ...prev, [context]: 'idle' }))

    // 多选文件上传逻辑
    if (files.length > 1) {
      console.log('[Upload] Multiple files detected')

      // 辅助：获取文件的本地真实路径（Electron），后端据此在源文件夹查找关联文件
      const resolvePath = async (f: File): Promise<string | undefined> => {
        let p = (f as any).path
        if (!p && (window as any).electronAPI?.getFilePath) {
          try {
            p = await (window as any).electronAPI.getFilePath(f)
          } catch (e) {
            console.error('[Upload] Error getting path:', e)
          }
        }
        return p || undefined
      }

      // 图层文件（map_layer）：按 stem 分组，主文件 + 配套文件一次上传
      // （浏览器模式无真实路径时，配套的 .dat/.mid/.map/.id、.shx/.dbf/.prj/.qml
      //   需与主文件一起选中上传）
      const MAP_MAIN_RANK = ['.shp', '.tab', '.kml', '.geojson', '.json', '.mif', '.dat', '.zip']
      let allSuccess = true

      if (context === 'map_layer') {
        const groups = new Map<string, { main?: File; companions: File[] }>()
        for (const f of files) {
          const ext = ('.' + (f.name.split('.').pop() || '').toLowerCase())
          const stem = f.name.replace(/\.\w+$/, '').toLowerCase()
          if (!groups.has(stem)) groups.set(stem, { companions: [] })
          const g = groups.get(stem)!
          const rank = MAP_MAIN_RANK.indexOf(ext)
          const curRank = g.main ? MAP_MAIN_RANK.indexOf('.' + (g.main.name.split('.').pop() || '').toLowerCase()) : -1
          if (!g.main || (rank !== -1 && (curRank === -1 || rank < curRank))) {
            if (g.main) g.companions.push(g.main)
            g.main = f
          } else {
            g.companions.push(f)
          }
        }
        for (const [, g] of groups) {
          const main = g.main || g.companions[0]
          if (!main) continue
          const comps = g.companions.filter(c => c !== main)
          const filePath = await resolvePath(main)
          console.log('[Upload] Path Captured:', filePath || 'NULL (Browser Restriction)')
          try {
            const ok = await uploadOne(main, filePath, comps.length > 0 ? comps : undefined)
            allSuccess = allSuccess && ok
          } catch (err: any) {
            allSuccess = false
            const errMsg = err?.message || '上传失败'
            console.error('[Upload] 上传异常:', err)
            setUploadError(errMsg)
            setTimeout(() => setUploadError(null), 8000)
          }
        }
      } else {
        // 其他上下文：逐个上传（传真实路径，后端用于查找关联文件）
        for (const file of files) {
          const filePath = await resolvePath(file)
          console.log('[Upload] Path Captured:', filePath || 'NULL (Browser Restriction)')
          let success: boolean
          try {
            success = await uploadOne(file, filePath || undefined)
          } catch (err: any) {
            success = false
            const errMsg = err?.message || '上传失败'
            console.error('[Upload] 上传异常:', err)
            setUploadError(errMsg)
            setTimeout(() => setUploadError(null), 8000)
          }
          if (!success) {
            allSuccess = false
          }
        }
      }

      if (allSuccess) {
        event.target.value = ''
        setUploadStatus(prev => ({ ...prev, [context]: 'success' }))
        setTimeout(() => setUploadStatus(prev => ({ ...prev, [context]: 'idle' })), 3000)

        // 清除地图数据缓存，确保 pciDataSyncService 能获取到最新数据
        await mapDataService.clearCache()

        // 触发数据刷新事件，通知其他页面（PCI、邻区、TAC）重新加载数据
        triggerDataRefresh()
        console.log('[DataPage] 已触发数据刷新事件')
        addLog('upload', `上传成功: ${fileNames}`, 'success', undefined, `upload:${fileNames}`)
      } else {
        setUploadStatus(prev => ({ ...prev, [context]: 'error' }))
        addLog('upload', `上传失败: ${fileNames}`, 'error', undefined, `upload:${fileNames}`)
        setTimeout(() => setUploadStatus(prev => ({ ...prev, [context]: 'idle' })), 3000)
      }
    } else {
      // 单文件上传
      const file = files[0]

      let filePath = (file as any).path

      if (!filePath && (window as any).electronAPI?.getFilePath) {
        try {
          filePath = await (window as any).electronAPI.getFilePath(file)
        } catch (e) {
          console.error('[Upload] Error getting path:', e)
        }
      }

      console.log('[Upload] Path Captured:', filePath || 'NULL (Browser Restriction)')

      // 传真实文件路径给后端（Electron 桌面模式可据此在源文件夹查找 tab/mif 的关联文件）；
      // 浏览器模式 filePath 为 undefined，后端回退到仅上传的文件
      // 捕获 chunkedUpload 抛出的具体错误（如"坐标验证失败"），透传到前端
      let success: boolean
      try {
        success = await uploadOne(file, filePath || undefined)
      } catch (err: any) {
        success = false
        const errMsg = err?.message || '上传失败'
        console.error('[Upload] 上传异常:', err)
        setUploadError(errMsg)
        setTimeout(() => setUploadError(null), 8000)
      }
      if (success) {
        event.target.value = ''
        setUploadStatus(prev => ({ ...prev, [context]: 'success' }))
        setTimeout(() => setUploadStatus(prev => ({ ...prev, [context]: 'idle' })), 3000)

        // 清除地图数据缓存，确保 pciDataSyncService 能获取到最新数据
        await mapDataService.clearCache()

        // 上传成功提示横幅（紫色）
        let successMessage = ''
        switch (context) {
          case 'geo_data':
            successMessage = `${t('data.geoDataSuccess') || '地理化数据上传成功'}！${t('data.geoDataImported', { name: file.name, count: items.filter(i => i.fileType === 'geo_data').length + 1 }) || `「${file.name}」已导入 ${items.filter(i => i.fileType === 'geo_data').length + 1} 个数据文件`}`
            break
          case 'full_params':
            successMessage = `${t('data.fullParamsSuccess') || '全量工参上传成功'}！${t('data.fullParamsImported', { name: file.name }) || `「${file.name}」已导入`}`
            break
          case 'current_params':
            successMessage = `${t('data.currentParamsSuccess') || '现网工参上传成功'}！${t('data.currentParamsImported', { name: file.name }) || `「${file.name}」已导入`}`
            break
          case 'map_layer':
            successMessage = `${t('data.mapLayerSuccess') || '图层文件上传成功'}！${t('data.mapLayerImported', { name: file.name }) || `「${file.name}」已导入`}`
            break
        }
        if (successMessage) {
          setUploadSuccess(successMessage)
          setTimeout(() => setUploadSuccess(null), 3000)
        }

        // 触发数据刷新事件，通知其他页面（PCI、邻区、TAC）重新加载数据
        triggerDataRefresh()
        console.log('[DataPage] 已触发数据刷新事件')
        addLog('upload', `上传成功: ${file.name}`, 'success', undefined, `upload:${file.name}`)
      } else {
        setUploadStatus(prev => ({ ...prev, [context]: 'error' }))
        addLog('upload', `上传失败: ${file.name}`, 'error', undefined, `upload:${file.name}`)
        setTimeout(() => setUploadStatus(prev => ({ ...prev, [context]: 'idle' })), 3000)
      }
    }
  }

  const handleDownload = async (item: DataItem) => {
    const store = useDownloadStore.getState()
    if (store.isDownloading(item.id)) return
    store.startDownload(item.id, item.name || item.id)

    try {
        console.log('[Download] Requesting:', item.id)
        const url = `/api/v1/data/${item.id}/download`
        const filename = item.name || 'download'

        // 使用 fetch + stream reader 追踪下载进度（组门禁端点必须携带登录 token）
        const downloadHeaders: Record<string, string> = {}
        const downloadToken = getStoredAuthToken()
        if (downloadToken) downloadHeaders.Authorization = `Bearer ${downloadToken}`
        const response = await fetch(url, { headers: downloadHeaders })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)

        const contentLength = response.headers.get('content-length')
        const total = contentLength ? parseInt(contentLength, 10) : 0
        let loaded = 0

        const reader = response.body!.getReader()
        const chunks: Uint8Array[] = []

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(value)
          loaded += value.length
          if (total > 0) {
            const pct = Math.round((loaded / total) * 100)
            store.updateProgress(item.id, pct,
              `下载中 ${pct}% (${(loaded/1024/1024).toFixed(1)}MB / ${(total/1024/1024).toFixed(1)}MB)`)
          } else {
            store.updateProgress(item.id, -1, `下载中 ${(loaded/1024/1024).toFixed(1)}MB...`)
          }
        }

        const blob = new Blob(chunks)
        if (blob.size === 0) throw new Error(t('data.emptyFile') || '文件内容为空')

        store.updateProgress(item.id, 100, '正在保存...')

        // 弹出保存对话框 (File System Access API, Electron/Chromium 支持)
        if ('showSaveFilePicker' in window) {
          try {
            const opts: any = {
              suggestedName: filename,
              types: filename.endsWith('.zip')
                ? [{ description: 'ZIP Archive', accept: { 'application/zip': ['.zip'] } }]
                : [{ description: 'Excel File', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] } }],
            }
            const handle = await (window as any).showSaveFilePicker(opts)
            // 用户确认保存对话框后才记录日志（取消不记录）
            addLog('download', `开始下载: ${item.name}`, 'running', undefined, `download:${item.id}`)
            const writable = await handle.createWritable()
            await writable.write(blob)
            await writable.close()
            console.log('[Download] Saved via File Picker:', filename)
            addLog('download', `下载成功: ${item.name}`, 'success', undefined, `download:${item.id}`)
            store.finishDownload(item.id)
            return
          } catch (pickerErr: any) {
            if (pickerErr.name === 'AbortError') {
              console.log('[Download] User cancelled save dialog')
              store.finishDownload(item.id)
              return
            }
            console.warn('[Download] showSaveFilePicker failed, falling back:', pickerErr)
          }
        }

        // 后备：a.click() 触发浏览器下载（无取消对话框，直接记录）
        addLog('download', `开始下载: ${item.name}`, 'running', undefined, `download:${item.id}`)
        const blobUrl = window.URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = blobUrl
        link.setAttribute('download', filename)
        document.body.appendChild(link)
        link.click()
        setTimeout(() => {
          document.body.removeChild(link)
          window.URL.revokeObjectURL(blobUrl)
        }, 100)
        console.log('[Download] Success (fallback)')
        addLog('download', `下载成功: ${item.name}`, 'success', undefined, `download:${item.id}`)
        store.finishDownload(item.id)
    } catch (err: any) {
        console.error('[Download] Failed:', err)
        addLog('download', `下载失败: ${item.name}`, 'error', err.message, `download:${item.id}`)
        store.failDownload(item.id, err.message)
        alert(`${t('data.downloadFailed') || '下载失败'}: ${err.message || (t('data.unknownError') || '未知错误')}`)
    }
  }

  const handleDelete = async (item: DataItem) => {
    const itemName = item.name || (t('data.unknownFile') || '未知文件')

    // 确认删除
    const confirmed = confirm(`${t('data.deleteConfirm', { name: itemName }) || `确定要删除 "${itemName}" 吗？`}\n\n${t('data.deleteWarning') || '删除后将无法恢复，且会影响使用该数据的规划结果。'}`)
    if (!confirmed) return

    try {
      // 先尝试普通删除
      let result = await deleteItem(item.id)

      // 如果删除失败，询问是否强制删除
      if (!result) {
        const forceDelete = confirm(
          `${t('data.forceDeleteTip') || '删除失败：文件可能正在被其他程序使用。'}\n\n` +
          `${t('data.forceDeleteConfirm') || '是否要强制删除？'}\n` +
          `• ${t('data.forceDeleteRemoveIndex') || '强制删除会从索引中移除该数据'}\n` +
          `• ${t('data.forceDeleteManualCleanup') || '部分文件可能需要手动清理'}\n` +
          `• ${t('data.forceDeleteClosePrograms') || '建议先关闭相关程序后再试'}`
        )

        if (forceDelete) {
          // 使用 dataApi 的强制删除
          result = await dataApi.delete(item.id, true)
          if (result?.success) {
            alert(t('data.indexRemoved') || '已从索引中移除。如果后续遇到问题，请刷新页面或重新导入数据。')
            addLog('delete', `强制删除成功: ${itemName}`, 'success', undefined, `delete:${item.id}`)
            await fetchList(1, 50, true)
            await mapDataService.clearCache()
            triggerDataRefresh()
          } else {
            addLog('delete', `强制删除失败: ${itemName}`, 'error', undefined, `delete:${item.id}`)
            alert(`${t('data.forceDeleteFailed') || '强制删除失败。请尝试：'}\n1. ${t('data.forceDeleteCloseExcel') || '关闭所有 Excel 文件'}\n2. ${t('data.forceDeleteRestartApp') || '重启应用后再试'}\n3. ${t('data.forceDeleteManually') || '手动删除 data 目录下的对应文件夹'}`)
          }
        } else {
          alert(t('data.deleteCancelled') || '删除已取消。')
        }
      } else {
        addLog('delete', `删除成功: ${itemName}`, 'success', undefined, `delete:${item.id}`)
        await fetchList(1, 50, true)
        await mapDataService.clearCache()
        triggerDataRefresh()
      }
    } catch (err: any) {
      addLog('delete', `删除失败: ${itemName}`, 'error', err.message, `delete:${item.id}`)
      console.error('[Delete] Failed:', err)
      alert(`${t('data.deleteFailed') || '删除失败'}: ${err.message || (t('data.unknownError') || '未知错误')}\n\n${t('data.deleteFailedReason') || '可能原因：'}\n• ${t('data.deleteFailedInUse') || '文件正在被其他程序使用'}\n• ${t('data.deleteFailedPermission') || '磁盘权限不足'}\n• ${t('data.deleteFailedIndex') || '索引文件损坏'}`)
    }
  }

  const handleBatchDelete = async () => {
    if (selectedIds.size === 0) return

    const confirmed = confirm(
      `${t('data.batchDeleteConfirm', { count: selectedIds.size }) || `确定要删除选中的 ${selectedIds.size} 个文件吗？`}\n\n${t('data.deleteWarning') || '删除后将无法恢复，且会影响使用该数据的规划结果。'}`
    )
    if (!confirmed) return

    setBatchDeleting(true)
    let successCount = 0
    let failCount = 0

    for (const id of selectedIds) {
      try {
        const result = await deleteItem(id)
        if (result) {
          successCount++
        } else {
          failCount++
        }
      } catch {
        failCount++
      }
    }

    setBatchDeleting(false)
    setSelectedIds(new Set())
    addLog('delete', `批量删除完成: 成功 ${successCount} 个, 失败 ${failCount} 个`, failCount > 0 ? 'error' : 'success')
    // 批量删除完成后统一刷新一次（deleteItem 已不内部刷新，避免 IndexedDB 缓存竞争）
    await indexedDBService.delete('data_list_cache')
    await fetchList(1, 50, true)
    await mapDataService.clearCache()
    triggerDataRefresh()

    if (failCount > 0) {
      alert(`${t('data.batchDeleteResult', { success: successCount, fail: failCount }) || `删除完成：成功 ${successCount} 个，失败 ${failCount} 个`}`)
    }
  }

  // 文件名模糊搜索（大小写不敏感）；无关键字时返回全部
  const [fileSearch, setFileSearch] = useState('')
  const filteredItems = useMemo(() => {
    const kw = fileSearch.trim().toLowerCase()
    if (!kw) return items
    return items.filter(item => item.name?.toLowerCase().includes(kw))
  }, [items, fileSearch])

  // 六大类分组：默认全部展开；搜索时自动展开有匹配文件的类，避免结果被折叠藏起来
  const [collapsedGroups, setCollapsedGroups] = useState<Set<DataGroupKey>>(new Set())
  const groupedItems = useMemo(() => groupDataItems(filteredItems), [filteredItems])
  const isGroupCollapsed = useCallback((key: DataGroupKey) => {
    if (fileSearch.trim()) return false
    return collapsedGroups.has(key)
  }, [collapsedGroups, fileSearch])
  const toggleGroup = useCallback((key: DataGroupKey) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  // 全选作用于当前过滤结果（搜索后批量操作不会误删看不到的文件）
  const toggleSelectAll = useCallback(() => {
    const allFilteredSelected =
      filteredItems.length > 0 && filteredItems.every(item => selectedIds.has(item.id))
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (allFilteredSelected) {
        filteredItems.forEach(item => next.delete(item.id))
      } else {
        filteredItems.forEach(item => next.add(item.id))
      }
      return next
    })
  }, [filteredItems, selectedIds])

  const toggleSelectItem = useCallback((id: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }, [])

  const allSelected = filteredItems.length > 0 && filteredItems.every(item => selectedIds.has(item.id))
  const hasSyncingItems = items.some(item => item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined))

  const handleUpdateParameters = async () => {
     if (!selectedFullParamId || !selectedCurrentParamId) return

     setUpdateSuccess(null)
     addLog('update', '开始工参更新...', 'running', undefined, 'update:params')

     // 记录上一次接收到的日志行数，避免重复
     let lastLogCount = 0
     // 后端已明确判定任务失败（如更新后的合规性检查未通过）：必须把报错原样给用户
     let taskFailed = false

     try {
         const result = await updateParameters(selectedFullParamId, selectedCurrentParamId, outputAllColumns, selectedSceneLayerId)
         console.log('Update parameters result:', result);

        taskFailed = Boolean(result?.taskFailed)
        if (taskFailed) {
            // 没有新文件可等：不再轮询列表（白等约 7.5 秒），直接进入失败分支
            throw new Error(result?.message || t('data.updateFailed') || '工参更新失败')
        }

         // 获取 taskId 用于轮询后端终端日志
         const taskId = result?.data?.taskId;
         if (taskId) {
             const pollInterval = setInterval(async () => {
                 try {
                     const resp = await fetch(`/api/v1/data/update-parameters/progress/${taskId}`)
                     const json = await resp.json()
                     if (json?.success && json?.data?.logMessages) {
                         const msgs = json.data.logMessages as string[]
                         // 只添加新增的行
                         for (let i = lastLogCount; i < msgs.length; i++) {
                             addLog('terminal', msgs[i], undefined, undefined, `terminal:update:${i}`)
                         }
                         lastLogCount = msgs.length
                     }
                     // 任务完成或失败时停止轮询
                     if (json?.data?.status === 'completed' || json?.data?.status === 'failed') {
                         clearInterval(pollInterval)
                     }
                 } catch { /* 轮询失败不阻塞主流程 */ }
             }, 1000)
             // 30 秒后自动停止轮询，防止泄漏
             setTimeout(() => clearInterval(pollInterval), 30000)
         }

         // 根据后端返回的 newFileId 检查新文件是否出现在列表中
         const newFileId = result?.data?.newFileId;
         const newFileName = result?.data?.newFileName;
         const savedToOriginal = result?.data?.savedToOriginal;
         // 合并统计（LTE/NR 匹配与新增行数）：让用户直观看到"确实更新进去了多少"
         const stats = result?.data?.stats as Record<string, { matched?: number; appended?: number }> | null;
         const statsLine = stats
             ? Object.entries(stats)
                 .map(([net, s]) => t('data.updateStatsNet', {
                     net,
                     matched: s?.matched ?? 0,
                     appended: s?.appended ?? 0,
                     defaultValue: `${net} 匹配 {{matched}} 行/新增 {{appended}} 行`,
                 }))
                 .join('，')
             : '';

         // 轮询刷新列表，最多重试 5 次，确保新文件出现
         let newFileFound = false;
         for (let i = 0; i < 5; i++) {
             await fetchList(1, 50, true);
             const updatedItems = useDataStore.getState().items;
             if (newFileId && updatedItems.some(item => item.id === newFileId)) {
                 newFileFound = true;
                 break;
             }
             // 每次等待时间递增
             await new Promise(r => setTimeout(r, 500 * (i + 1)));
         }

         if (result?.success || newFileFound) {
             const statsSuffix = statsLine ? `\n${t('data.updateStatsSummary', { stats: statsLine, defaultValue: `更新统计：{{stats}}` })}` : ''
             const dataset = result?.data?.dataset as { name: string; sheets: Array<{ name: string; rows: number; matched: number }> } | null | undefined
             const mergeSummary = dataset
                 ? dataset.sheets.map(s => `${s.name}（${s.rows} 行，匹配 ${s.matched} 行）`).join('；')
                 : ''
             const datasetSuffix = dataset
                 ? `\n${t('data.zteMergeSuccess') || '现网工参合并完成'}：${dataset.name}${mergeSummary ? `（${mergeSummary}）` : ''}`
                 : ''
             const sceneWarning = result?.data?.sceneLayerWarning as string | undefined
             const sceneWarningSuffix = sceneWarning
                 ? `\n${t('data.sceneLayerWarningPrefix') || '注意：'}${sceneWarning}`
                 : ''
             if (sceneWarning) {
                 addLog('update', sceneWarning, undefined, undefined, 'update:scene-layer')
             }
             if (savedToOriginal && newFileName) {
                 // 从列表中查找具有 originalPath 的文件以构造完整路径
                 const items = useDataStore.getState().items;
                 const matchedFile = newFileId ? items.find(i => i.id === newFileId) : null;
                 if (matchedFile?.originalPath) {
                     const originalDir = matchedFile.originalPath.substring(0, matchedFile.originalPath.lastIndexOf('\\') + 1);
                     const fullPath = `${originalDir}${newFileName}`;
                     setUpdateSuccess(`${t('data.updateSuccess') || '更新成功'}！${t('data.savedTo') || '已保存至：'}\n${fullPath}${statsSuffix}${datasetSuffix}${sceneWarningSuffix}`)
                     } else {
                     setUpdateSuccess(`${t('data.updateSuccess') || '更新成功'}！${t('data.savedToSystem') || '文件已保存在系统内，请手动下载。'}${statsSuffix}${datasetSuffix}${sceneWarningSuffix}`)
                     }
                     } else {
                     setUpdateSuccess(`${t('data.updateSuccess') || '更新成功'}！${t('data.savedToSystem') || '文件已保存在系统内，请手动下载。'}${statsSuffix}${datasetSuffix}${sceneWarningSuffix}`)
                     }

             // 同一后端任务内已完成的 4G/5G 现网工参合并结果
             await fetchList(1, 50, true)
             setSelectedFullParamId('')
             setSelectedCurrentParamId('')
             addLog('update', '工参更新完成', 'success', newFileName || '', 'update:params')
             } else {
             // 更新失败（后端返回错误状态且列表中也未找到新文件）
             throw new Error(result?.message || t('data.updateFailed') || '工参更新失败')
         }
     } catch (err: any) {
         addLog('update', '工参更新失败', 'error', err.message, 'update:params')
         console.error('Update failed:', err);
         // 从多种可能的错误结构中提取消息
         const errorMsg = err?.message || err?.data?.message || (typeof err === 'object' ? JSON.stringify(err) : String(err));
         console.error(`[工参更新] 错误详情: ${errorMsg}`, {
           fullParamId: selectedFullParamId,
           currentParamId: selectedCurrentParamId,
           error: err
         });

        // 只有网关/网络瞬时错误才可能"后端其实已成功"，才靠刷新列表兜底；
        // 后端已明确失败时同组若有别的全量工参，会被误判成成功而吞掉报错
        if (!taskFailed) {
            try {
                console.log('[工参更新] 尝试刷新列表检查实际状态...')
                await fetchList(1, 50, true)
                const newItems = useDataStore.getState().items
                const hasNewFullParam = newItems.some(i => i.fileType === 'full_params' && i.id !== selectedFullParamId)
                if (hasNewFullParam) {
                    setUpdateSuccess(`${t('data.updateSuccess') || '更新成功'}！${t('data.savedToSystem') || '文件已保存在系统内。'}`)
                    setSelectedFullParamId('')
                    setSelectedCurrentParamId('')
                    return
                }
            } catch {
                // 刷新失败不影响错误提示
            }
        }

        setUpdateSuccess(null);
        // 后端已明确失败时报错自带处理指引；"服务重启/缓存过期"的排查提示会把用户引去重启而不是改数据
        const hint = taskFailed ? '' : `\n\n${t('data.updateFailedHint') || '提示：'} ${t('data.tryRefreshHint') || '请尝试刷新数据列表后重试。如果问题持续，请重启后端服务。'}`;
        alert(`${t('data.updateFailed') || '工参更新失败'}: ${errorMsg}${hint}`);
    }
  }

  // 筛选文件列表
  const fullParamFiles = items.filter(i => i.fileType === 'full_params')
  const currentParamFiles = items.filter(i => i.type === 'map')
  // 场景匹配依赖「场景图层.zip」；未导入时仅提示，不阻断工参更新
  const sceneLayerReady = sceneLayerFiles.length > 0

  return (
    <div className="p-8">
      <div className="flex justify-between items-center mb-2">
        <h1 className="text-base font-bold flex items-center gap-2">
          <Database size={20} className="text-primary" />
          {t('data.title')}
        </h1>
      </div>

      {/* 错误提示：完整展示后端返回的具体原因，便于用户修改源文件后重新导入 */}
      {error && (
        <div className="mb-6 p-4 bg-red-500/10 border border-red-500/20 rounded-lg flex items-start gap-3 text-red-400">
          <AlertCircle size={20} className="shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0 space-y-1">
            <div className="text-sm font-medium">{t('data.uploadFailed') || '上传失败'}</div>
            <div className="text-xs font-mono whitespace-pre-wrap break-words">{error}</div>
            <div className="text-xs text-red-400/80">
              {t('data.importFailedHint') || '若为文件内容问题，请按上述原因修改源文件后重新导入'}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={() => fetchList(1, 50, true)} className="text-sm underline">{t('data.retry') || '重试'}</button>
            <button
              onClick={() => useDataStore.setState({ error: null })}
              className="p-1 rounded-full hover:bg-red-500/20 transition-colors"
              aria-label={t('data.close') || '关闭'}
            >
              ✕
            </button>
          </div>
        </div>
      )}
      
      {/* 成功提示 */}
      {updateSuccess && (
        <div className="mb-6 p-4 bg-green-500/10 border border-green-500/20 rounded-lg flex items-center gap-3 text-green-400 whitespace-pre-wrap">
          <CheckCircle2 size={20} className="shrink-0" />
          <span className="flex-grow">{updateSuccess}</span>
          <button
            onClick={() => setUpdateSuccess(null)}
            className="text-green-400 hover:text-green-300 transition-colors duration-200 p-1 hover:bg-green-500/20 rounded-full"
            aria-label={t('data.close') || '关闭'}
          >
            ✕
          </button>
        </div>
      )}

      {/* 上传成功提示 */}
      {uploadSuccess && (
        <div className="mb-6 p-4 bg-primary/10 border border-primary/20 rounded-lg flex items-center gap-3 text-primary">
          <CheckCircle2 size={20} className="shrink-0" />
          <span className="flex-grow">{uploadSuccess}</span>
          <button
            onClick={() => setUploadSuccess(null)}
            className="text-primary hover:text-primary/80 transition-colors duration-200 p-1 hover:bg-primary/20 rounded-full"
            aria-label={t('data.close') || '关闭'}
          >
            ✕
          </button>
        </div>
      )}

      {/* 上传失败详细错误提示（透传后端真实原因） */}
      {uploadError && (
        <div className="mb-6 p-4 bg-red-500/10 border border-red-500/20 rounded-lg flex items-center gap-3 text-red-400">
          <AlertCircle size={20} className="shrink-0" />
          <span className="flex-grow whitespace-pre-wrap">{uploadError}</span>
          <button
            onClick={() => setUploadError(null)}
            className="text-red-400 hover:text-red-300 transition-colors duration-200 p-1 hover:bg-red-500/20 rounded-full"
            aria-label={t('data.close') || '关闭'}
          >
            ✕
          </button>
        </div>
      )}

      {/* 左列两张卡片决定行高；右列卡片贴满同一行高，文件列表拉伸填满卡片剩余空间 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-2 items-stretch">
        <div className="flex flex-col gap-2 min-w-0">
            {/* 文件上传 */}
            <div className="bg-card p-3 rounded-lg border border-border">
            <h2 data-guide="data-import-to-map" className="text-base font-semibold mb-2">{t('data.importData') || '导入数据'}</h2>
            {!permImport && (
              <p className="text-xs text-muted-foreground mb-2 bg-muted/40 px-2 py-1 rounded">
                {t('data.noPermission', '无权限，请联系管理员')}
              </p>
            )}

             <div className={`space-y-2 ${permImport ? '' : 'opacity-50 pointer-events-none'}`}>
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.fullParams') || '全量工参'}
                            accept=".xlsx,.xls"
                            onUpload={(e) => handleFileUpload(e, 'excel', 'full_params')}
                            loading={loading && uploadingType === 'full_params'}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.full_params} size={20} />}
                            inline={true}
                            status={uploadStatus.full_params}
                        />
                    </div>
                    <div className="w-24">
                        <button
                            onClick={() => handleDownloadTemplate('full_params')}
                            className="w-full px-2 py-1.5 rounded text-xs text-primary hover:bg-primary/10 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1"
                            title={t('data.downloadTemplate') || '下载全量工参模板'}
                        >
                            <FileDown size={12} />
                            <span>{t('data.downloadTemplate') || '下载模板'}</span>
                        </button>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.currentParams') || '现网工参'}
                            accept=".zip"
                            onUpload={(e) => handleFileUpload(e, 'map', 'current_params')}
                            loading={loading && uploadingType === 'current_params'}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.current_params} size={20} />}
                            inline={true}
                            description={t('data.currentParamsDesc') || '中兴网管300脚本导出数据'}
                            status={uploadStatus.current_params}
                        />
                    </div>
                    <div className="w-24">
                        {/* 现网工参不需要模板下载 */}
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.mapLayer') || '图层文件'}
                            accept=".zip,.tab,.mif,.kml,.shp,.shx,.dbf,.prj,.cpg,.qml,.geojson,.json"
                            onUpload={(e) => handleFileUpload(e, 'map', 'map_layer')}
                            loading={loading && uploadingType === 'map_layer'}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.map_layer} size={20} />}
                            multiple={true}
                            inline={true}
                            status={uploadStatus.map_layer}
                            hint={t('data.mapLayerHint') || '点击上传支持 TAB/MIF/KML/SHP/GeoJSON'}
                        />
                    </div>
                    <div className="w-24">
                        {/* 图层文件不需要模板下载 */}
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.geoData') || '地理化数据'}
                            accept=".xlsx,.xls,.csv,.txt"
                            onUpload={(e) => handleFileUpload(e, 'excel', 'geo_data')}
                            loading={loading && uploadingType === 'geo_data'}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.geo_data} size={20} />}
                            description={t('data.geoDataDesc') || '自动识别点状/扇区'}
                            inline={true}
                            status={uploadStatus.geo_data}
                            multiple={true}
                        />
                    </div>
                    <div className="w-24">
                        <button
                            onClick={() => handleDownloadTemplate('geo_data')}
                            className="w-full px-2 py-1.5 rounded text-xs text-primary hover:bg-primary/10 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1"
                            title={t('data.downloadTemplate') || '下载模板'}
                        >
                            <FileDown size={12} />
                            <span>{t('data.downloadTemplate') || '下载模板'}</span>
                        </button>
                    </div>
                </div>
            </div>

            {/* 网优助手数据集（基站参数/指标/告警）：独立于数据导入权限，由网优助手功能权限控制 */}
            {!permAssistant && (
              <p className="text-xs text-muted-foreground mt-2 bg-muted/40 px-2 py-1 rounded">
                {t('data.noPermission', '无权限，请联系管理员')}
              </p>
            )}
            <div className={`space-y-2 mt-2 ${permAssistant ? '' : 'opacity-50 pointer-events-none'}`}>
                {/* 网优助手：基站参数（无线参数） */}
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.stationParams') || '基站参数（网优助手）'}
                            accept=".zip,.xlsx,.xls,.xlsm,.csv,.txt"
                            onUpload={(e) => handleStationUpload(e, 'station_params')}
                            loading={stationBusy === 'station_params'}
                            multiple={true}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.station_params} size={20} />}
                            description={t('data.stationParamsDesc') || '网管小区无线参数，zip 可含多份，供网优助手对话查询'}
                            inline={true}
                            status={uploadStatus.station_params}
                            progress={(stationProgress.station_params ?? -1) >= 0 ? stationProgress.station_params : null}
                        />
                    </div>
                    <div className="w-24" />
                </div>
                {/* 网优助手：邻区关系（源→目标邻区对）；外部核查入口已迁入参数核查-邻区核查 */}
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.stationNeighbors') || '邻区关系（网优助手）'}
                            accept=".zip,.xlsx,.xls,.xlsm,.csv,.txt"
                            onUpload={(e) => handleStationUpload(e, 'station_neighbors')}
                            loading={stationBusy === 'station_neighbors'}
                            multiple={true}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.station_neighbors} size={20} />}
                            description={t('data.stationNeighborsDesc') || '源→目标邻区对，zip 可含多份，按组隔离'}
                            inline={true}
                            status={uploadStatus.station_neighbors}
                            progress={(stationProgress.station_neighbors ?? -1) >= 0 ? stationProgress.station_neighbors : null}
                        />
                    </div>
                    <div className="w-24" />
                </div>
                {/* 网优助手：基站指标 */}
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.stationMetrics') || '基站指标（网优助手）'}
                            accept=".xlsx,.xls,.csv,.txt"
                            onUpload={(e) => handleStationUpload(e, 'station_metrics')}
                            loading={stationBusy === 'station_metrics'}
                            multiple={true}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.station_metrics} size={20} />}
                            description={t('data.stationMetricsDesc') || '中兴指标(月/天/小时/忙时)，含小区名与时间列'}
                            inline={true}
                            status={uploadStatus.station_metrics}
                            progress={(stationProgress.station_metrics ?? -1) >= 0 ? stationProgress.station_metrics : null}
                        />
                    </div>
                    <div className="w-24" />
                </div>
                {/* 网优助手：历史告警（中兴网管 fm-history 导出，zip 内单个 xlsx） */}
                <div className="flex items-center gap-2">
                    <div className="flex-1">
                        <UploadArea
                            title={t('data.stationAlarms') || '历史告警'}
                            accept=".zip,.xlsx,.xls,.csv,.txt"
                            onUpload={(e) => handleStationUpload(e, 'station_alarms')}
                            loading={stationBusy === 'station_alarms'}
                            multiple={true}
                            icon={<DataIcon kind={UPLOAD_ICON_KIND.station_alarms} size={20} />}
                            description={t('data.stationAlarmsDesc') || '中兴 fm-history 历史告警导出；zip 或 xlsx，按组隔离'}
                            inline={true}
                            status={uploadStatus.station_alarms}
                            progress={(stationProgress.station_alarms ?? -1) >= 0 ? stationProgress.station_alarms : null}
                        />
                    </div>
                    <div className="w-24" />
                </div>
            </div>
            </div>

            {/* 导入提醒（工参/地理化数据：重复列名、坐标缺失/为 0 等，数据已导入，仅提示修正源文件） */}
            {(() => {
              const warnedFiles = items
                .map(item => ({ item, warnings: (item.metadata?.importWarnings || []) as ImportWarning[] }))
                .filter(({ warnings }) => warnings.length > 0)
              if (warnedFiles.length === 0) return null
              return (
                <div className="px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded-lg text-xs text-warning-foreground">
                  {warnedFiles.map(({ item, warnings }, fileIndex) => (
                    <div key={item.id} className={fileIndex > 0 ? 'mt-2' : ''}>
                      <div className="flex items-center gap-2 font-medium">
                        <AlertCircle size={14} className="shrink-0" />
                        <span>{formatImportWarningTitle(item.fileType, item.name, t)}</span>
                      </div>
                      <div className="mt-1 ml-6 space-y-0.5">
                        {warnings.map((w, i) => {
                          if (w.code !== 'id_range' || !w.samples?.length) {
                            return <div key={i}>{formatImportWarning(w, t)}</div>
                          }
                          const samples = w.samples
                          const previewCount = 8
                          const key = `${item.id}:${i}`
                          const expanded = expandedIdWarnings.has(key)
                          const shown = expanded ? samples : samples.slice(0, previewCount)
                          return (
                            <div key={i}>
                              <span>{formatImportWarning({ code: 'id_range', count: w.count ?? samples.length }, t)}</span>
                              {'，'}
                              {shown.map((sample, si) => (
                                <span key={si}>{si > 0 ? '，' : ''}{formatIdRangeSample(sample, t)}</span>
                              ))}
                              {samples.length > previewCount && (
                                <button
                                  type="button"
                                  className="ml-2 underline text-primary hover:opacity-80"
                                  onClick={() => setExpandedIdWarnings(prev => {
                                    const next = new Set(prev)
                                    if (next.has(key)) next.delete(key)
                                    else next.add(key)
                                    return next
                                  })}
                                >
                                  {expanded
                                    ? (t('data.importWarnIdRangeLess') || '收起')
                                    : (t('data.importWarnIdRangeMore', { count: samples.length - previewCount }) || `展开其余 ${samples.length - previewCount} 条`)}
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  <div className="mt-1 ml-6">{t('data.importWarnHint') || '请核对源文件，如有问题修改后重新导入即可（现有数据可正常使用）'}</div>
                </div>
              )
            })()}

            {/* 全量工参导入重复行提示（LTE=基站_小区、NR=MCC_MNC_基站_小区 唯一键检测） */}
            {(() => {
              const dupNets = fullParamFiles
                .map(f => f.metadata?.duplicateReport)
                .filter(Boolean)
                .flatMap(r => Object.entries(r as Record<string, any>))
                .filter(([, v]: [string, any]) => (v?.groups ?? 0) > 0) as Array<[string, { groups: number; extra: number; samples: Array<{ cellName: string; siteId: string; cellId: string; mcc?: string; mnc?: string }> }]>
              if (dupNets.length === 0) return null
              const samples = dupNets
                .flatMap(([net, v]) => (v.samples || []).map(s => ({ net, ...s })))
                .slice(0, 8)
              return (
                <div className="px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded-lg text-xs text-warning-foreground">
                  <div className="flex items-center gap-2 font-medium">
                    <AlertCircle size={14} className="shrink-0" />
                    <span>{t('data.dupReportTitle') || '全量工参检测到重复小区行'}</span>
                  </div>
                  <div className="mt-1 ml-6 space-y-0.5">
                    {dupNets.map(([net, v]) => (
                      <div key={net}>
                        [{net}] {t('data.dupReportNet', { groups: v.groups, extra: v.extra }) || `${v.groups} 组重复（多 ${v.extra} 行）`}
                      </div>
                    ))}
                    {samples.length > 0 && (
                      <div className="text-muted-foreground">
                        {samples.map((s, i) => (
                          <span key={i} className="inline-block mr-3">
                            {s.cellName || '-'}（{s.net}{s.mcc ? ` ${s.mcc}-${s.mnc}` : ''} {s.siteId}_{s.cellId}）
                          </span>
                        ))}
                      </div>
                    )}
                    <div>{t('data.dupReportHint') || '已按最后一条自动去重，请修改源文件后重新导入'}</div>
                  </div>
                </div>
              )
            })()}

            {/* 数据工具统一卡片：新站录入 | 查询/修改 | 工参更新（共享缩放，放大态可切换页签） */}
            <CellToolsCard
              fullParamFiles={fullParamFiles}
              currentParamFiles={currentParamFiles}
              addLog={addLog}
              permCellEntry={permCellEntry}
              permCellQueryUpdate={permCellQueryUpdate}
              permUpdate={permUpdate}
              selectedFullParamId={selectedFullParamId}
              setSelectedFullParamId={setSelectedFullParamId}
              selectedCurrentParamId={selectedCurrentParamId}
              setSelectedCurrentParamId={setSelectedCurrentParamId}
              isUpdating={isUpdating}
              onUpdateParameters={handleUpdateParameters}
              outputAllColumns={outputAllColumns}
              setOutputAllColumns={setOutputAllColumns}
              sceneLayerReady={sceneLayerReady}
              sceneLayerFiles={sceneLayerFiles}
              selectedSceneLayerId={selectedSceneLayerId}
              setSelectedSceneLayerId={setSelectedSceneLayerId}
              setSceneLayerTouched={setSceneLayerTouched}
            />
        </div>

        {/* 数据列表：宽屏下卡片绝对定位贴满左列撑起的行高，自身内容不再撑高行 */}
        <div className="relative min-w-0">
          <div className="bg-card p-3 rounded-lg border border-border flex flex-col overflow-hidden lg:absolute lg:inset-0">
          <div className="flex items-center justify-between mb-2 shrink-0">
            <h2 className="text-base font-semibold">{t('data.importedData') || '已导入数据'}</h2>
            <div className="flex items-center gap-2">
              {items.length > 0 && (
                <>
                  {/* 文件名模糊搜索 */}
                  <div className="relative">
                    <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                    <input
                      type="text"
                      value={fileSearch}
                      onChange={(e) => setFileSearch(e.target.value)}
                      placeholder={t('data.searchFiles') || '搜索文件'}
                      className="w-40 pl-7 pr-2 py-1 text-xs border border-border rounded bg-background text-foreground
                                 focus:outline-none focus:ring-1 focus:ring-primary"
                    />
                  </div>
                  <button
                    onClick={toggleSelectAll}
                    className={`text-xs px-2.5 py-1 rounded border transition-colors ${
                      allSelected
                        ? 'bg-primary text-primary-foreground border-primary'
                        : 'bg-background border-border hover:bg-muted'
                    }`}
                  >
                    {allSelected ? (t('data.deselectAll') || '取消全选') : (t('data.selectAll') || '全选')}
                  </button>
                  <button
                    onClick={() => { if (!permDelete) return; handleBatchDelete() }}
                    disabled={!permDelete || selectedIds.size === 0 || batchDeleting || hasSyncingItems}
                    className="text-xs px-2.5 py-1 rounded border bg-background border-border text-red-500 hover:bg-red-500/15 hover:border-red-500/20 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-background disabled:hover:border-border transition-colors flex items-center gap-1"
                    title={!permDelete ? (t('data.noPermission', '无权限，请联系管理员')) : (hasSyncingItems ? (t('data.syncingDisabled') || '同步中不可操作') : '')}
                  >
                    {batchDeleting ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <Trash2 size={12} />
                    )}
                    {t('data.batchDelete') || '删除'}
                    {selectedIds.size > 0 && ` (${selectedIds.size})`}
                  </button>
                </>
              )}
              <button
                onClick={() => { fetchList(1, 50, true); setSelectedIds(new Set()) }}
                disabled={loading}
                className="text-sm text-primary hover:underline disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
              >
                {loading && <Loader2 size={12} className="animate-spin" />}
                {loading ? (t('data.refreshing') || '刷新中...') : (t('data.refresh') || '刷新')}
              </button>
            </div>
          </div>

          {/* 全量工参同步中提醒横幅 */}
          {hasSyncingItems && (
            <div className="mb-2 px-4 py-2.5 bg-amber-500/10 border border-amber-500/20 rounded-lg flex items-center gap-2.5 shrink-0">
              <Loader2 size={16} className="animate-spin text-amber-500" />
              <span className="text-sm text-amber-400 font-medium">
                {t('data.excelSyncing') || 'Excel同步中...'}
              </span>
              <span className="text-xs text-amber-500 ml-auto">
                {t('data.syncingWait') || '后台正在写入数据，操作暂时锁定'}
              </span>
            </div>
          )}

          {items.length === 0 ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground lg:py-0 lg:flex-1 lg:min-h-0">
              {t('data.noData') || '暂无数据，请先导入'}
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground lg:py-0 lg:flex-1 lg:min-h-0">
              {t('data.noMatchingFiles') || '没有匹配的文件'}
            </div>
          ) : (
            <div className="overflow-y-auto space-y-2 max-h-[600px] lg:max-h-none lg:flex-1 lg:min-h-0">
              {DATA_GROUPS.map((group) => {
                const groupItems = groupedItems.get(group.key) || []
                const collapsed = isGroupCollapsed(group.key)
                // 搜索时隐藏没有匹配文件的分类，避免一堆空标题
                if (fileSearch.trim() && groupItems.length === 0) return null
                return (
                  <div key={group.key}>
                    {/* 分类标题：图标与「导入数据」框内该入口一致，点击收起/展开该类文件 */}
                    <button
                      type="button"
                      onClick={() => toggleGroup(group.key)}
                      aria-expanded={!collapsed}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md border border-border bg-muted/50 hover:bg-muted transition-colors text-left"
                    >
                      <span className="flex-shrink-0 p-1 rounded-md bg-primary/15">
                        <DataIcon kind={group.icon} />
                      </span>
                      <span className="text-sm font-medium truncate">{t(group.labelKey) || group.label}</span>
                      <span className="text-[10px] text-muted-foreground ml-1 flex-shrink-0">({groupItems.length})</span>
                      <span className="ml-auto flex-shrink-0 text-muted-foreground">
                        {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                      </span>
                    </button>
                    {/* 左侧缩进 + 竖线构成层级：分类标题在上，所属文件在其下缩进一级 */}
                    {!collapsed && groupItems.length > 0 && (
                      <div className="mt-2 ml-3 pl-3 border-l-2 border-border/70 space-y-2">
                        {groupItems.map((item) => (
                          <div
                            key={item.id}
                            className={`flex items-center justify-between p-3 rounded-lg border cursor-pointer transition-colors ${
                              selectedIds.has(item.id)
                                ? 'bg-primary/5 border-primary/30 ring-1 ring-primary/20'
                                : selectedId === item.id
                                ? 'bg-primary/10 border-primary'
                                : 'bg-muted border-border hover:bg-muted/80'
                            }`}
                            onClick={() => setSelectedId(item.id)}
                          >
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="truncate font-medium" title={item.name}>{item.name}</span>
                                {/* 索引自愈恢复的历史数据：原分组信息已丢失，暂按管理员组归属，提示核对 */}
                                {(item.metadata?.recovered || (item as any).recovered) && (
                                  <span
                                    className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-amber-500/15 text-amber-600 whitespace-nowrap"
                                    title={t('data.recoveredHint', '索引修复时从磁盘找回的历史数据，原分组已丢失，请核对后保留或删除')}
                                  >
                                    {t('data.recovered', '历史数据')}
                                  </span>
                                )}
                                {/* 处理失败状态（类型标签已移到分类标题，此处仅保留错误提示） */}
                                {item.status === 'error' && (
                                  <span className="text-[10px] px-2 py-0.5 rounded-full font-medium inline-flex items-center gap-0.5 bg-red-500/15 text-red-500">
                                    <AlertCircle size={10} />
                                    {(t('data.failed') || '处理失败')}
                                    {item.errorMessage ? (
                                      <span
                                        className="max-w-[180px] truncate cursor-pointer underline decoration-dotted"
                                        title={item.errorMessage}
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          alert(`${item.name}\n\n${item.errorMessage}\n\n${t('data.importFailedHint') || '若为文件内容问题，请按上述原因修改源文件后重新导入'}`)
                                        }}
                                      >: {item.errorMessage}</span>
                                    ) : null}
                                  </span>
                                )}
                                {/* 后台解析中：离开页面再回来也能看到进度反馈（解析在后端线程运行，不随页面切换中断） */}
                                {item.status === 'processing' && (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 flex items-center gap-1 whitespace-nowrap">
                                    <Loader2 size={10} className="animate-spin" />
                                    {t('data.parsing') || '解析中'}
                                  </span>
                                )}
                                {/* 路径记录状态 */}
                                {item.originalPath && item.status !== 'processing' && (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/15 text-green-400 flex items-center gap-0.5">
                                    <CheckCircle2 size={10} />
                                    {t('data.recorded') || '已记录'}
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-muted-foreground mt-1.5 flex items-center gap-3">
                                <span>
                                  {item.status === 'processing' ? (
                                    t('data.parsingHint') || '后台解析中，完成后自动刷新'
                                  ) : item.fileType === 'geo_data' ? (
                                    <>
                                      {item.geometryType === 'sector'
                                        ? `${item.metadata?.pointCount || 0} ${t('data.sectors') || '个扇区'}`
                                        : `${item.metadata?.pointCount || 0} ${t('data.points') || '个点'}`}
                                    </>
                                  ) : item.type === 'excel' ? (
                                      item.metadata?.LTESiteCount || item.metadata?.NRSiteCount
                                          ? [
                                              item.metadata?.LTESiteCount ? `LTE ${item.metadata.LTESiteCount}站/${item.metadata.LTESectorCount}小区` : null,
                                              item.metadata?.NRSiteCount ? `NR ${item.metadata.NRSiteCount}站/${item.metadata.NRSectorCount}小区` : null
                                            ].filter(Boolean).join(' · ')
                                          : (item.fileType === 'full_params'
                                              ? (t('data.fullParamsData') || '全量工参数据')
                                              : (item.fileType === 'target_cells'
                                                  ? (t('data.targetCellsData') || '待规划小区数据')
                                                  : (item.fileType === 'default' && item.metadata?.siteCount
                                                      ? `${item.metadata.siteCount} ${t('data.baseStations') || '个基站'}`
                                                      : (t('data.excelData') || 'Excel 数据'))))
                                  ) : (
                                      item.type === 'map'
                                          ? (item.subType === 'mapinfo'
                                              ? `${item.metadata?.layerCount || 0} ${t('data.layers') || '个图层'}`
                                              : (t('data.zipFile') || '压缩文件'))
                                          : (t('data.unknownType') || '未知类型')
                                  )}
                                </span>
                                <span className="text-[10px] opacity-60">
                                  {/* 时间格式: YYYY/M/D HH:mm username；解析中条目时间可能缺失，不显示 NaN */}
                                  {(() => {
                                    const d = new Date(item.uploadDate)
                                    if (isNaN(d.getTime())) return ''
                                    const pad = (n: number) => String(n).padStart(2, '0')
                                    const timeStr = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
                                    const userName = (item as any).userName || (item as any).user_name || ''
                                    return `${timeStr}${userName ? ' ' + userName : ''}`
                                  })()}
                                </span>
                                {(item as any).remark && (
                                  <span className="text-[10px] text-amber-600 bg-amber-500/10 px-1.5 py-0.5 rounded">
                                    {(item as any).remark}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex gap-1 items-center">
                              <button
                                onClick={(e) => {
                                  if (loading || item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined)) return
                                  toggleSelectItem(item.id, e)
                                }}
                                className={`p-1.5 rounded transition-colors ${loading || item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined) ? 'text-muted-foreground/30 cursor-not-allowed' : 'hover:bg-background text-muted-foreground hover:text-primary'}`}
                                disabled={loading || item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined)}
                                title={loading ? (t('data.loading') || '加载中...') : (item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined) ? (t('data.syncingDisabled') || '同步中不可操作') : (selectedIds.has(item.id) ? (t('data.deselectItem') || '取消选择') : (t('data.selectItem') || '选择')))}
                              >
                                {selectedIds.has(item.id) ? (
                                  <CheckSquare size={16} className="text-primary" />
                                ) : (
                                  <Square size={16} />
                                )}
                              </button>
                              {loading ? (
                                <div className="p-2 text-muted-foreground/50" title={t('data.loading') || '加载中...'}>
                                  <Loader2 size={14} className="animate-spin text-muted-foreground" />
                                </div>
                              ) : item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined) ? (
                                <div className="p-2 text-muted-foreground flex items-center gap-1.5" title={t('data.excelSyncing') || 'Excel同步中...'}>
                                  <Loader2 size={14} className="animate-spin text-amber-500" />
                                  <span className="text-[10px] text-amber-600">{t('data.syncing') || '同步中'}</span>
                                </div>
                              ) : item.status === 'processing' ? (
                                <div className="p-2 text-muted-foreground flex items-center gap-1.5" title={t('data.parsingHint') || '后台解析中，完成后自动刷新'}>
                                  <Loader2 size={14} className="animate-spin text-amber-500" />
                                </div>
                              ) : (
                              <button
                                data-guide="imported-download"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleDownload(item)
                                }}
                                disabled={downloadStore.downloadingIds.has(item.id)}
                                className="p-2 hover:bg-background rounded text-primary disabled:opacity-50 disabled:cursor-wait relative group"
                                title={downloadStore.downloadingIds.has(item.id)
                                  ? (downloadStore.statusText[item.id] || (t('data.downloading') || '下载中...'))
                                  : (t('data.download') || '下载')}
                              >
                                {downloadStore.downloadingIds.has(item.id) ? (
                                  <div className="flex flex-col items-center gap-0.5">
                                    <Loader2 size={16} className="animate-spin text-primary" />
                                    {downloadStore.progress[item.id] > 0 && (
                                      <span className="text-[9px] font-mono text-primary leading-none">
                                        {downloadStore.progress[item.id]}%
                                      </span>
                                    )}
                                  </div>
                                ) : <Download size={16} />}
                              </button>
                              )}
                              <button
                                onClick={(e) => {
                                  if (!permDelete || loading || item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined)) return
                                  e.stopPropagation()
                                  handleDelete(item)
                                }}
                                className={`p-2 rounded ${!permDelete || loading || item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined) ? 'text-red-500/30 cursor-not-allowed' : 'hover:bg-background text-red-500'}`}
                                disabled={!permDelete || loading || item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined)}
                                title={!permDelete ? (t('data.noPermission', '无权限，请联系管理员')) : (loading ? (t('data.loading') || '加载中...') : (item.excelSynced === false || (item.inplaceUpdated && item.excelSynced === undefined) ? (t('data.syncingDisabled') || '同步中不可删除') : (t('data.delete') || '删除')))}
                              >
                                <Trash2 size={16} />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          </div>
        </div>
      </div>

      {/* 运行结果 */}
      <div className="mt-2 bg-card rounded-lg border border-border overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-muted/30">
          <div className="flex items-center gap-2">
            <ScrollText size={16} className="text-muted-foreground" />
            <h2 className="text-sm font-semibold">{t('data.operationLog') || '运行结果'}</h2>
            {logs.length > 0 && (
              <span className="text-[10px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded-full">
                {logs.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {logs.length > 0 && (
              <button
                onClick={() => {
              bucketRef.current.entries = []
              setLogs([])
            }}
                className="text-[11px] px-2 py-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              >
                {t('data.clearLog') || '清除'}
              </button>
            )}
          </div>
        </div>
        <div className="max-h-[280px] overflow-y-auto p-0">
          {logs.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
              <ScrollText size={28} className="opacity-30 mb-3" />
              <p className="text-xs">{t('data.noLogs') || '暂无运行记录'}</p>
            </div>
          ) : (
            <div className="divide-y divide-border/40">
              {logs.map((entry) => (
                <div
                  key={entry.id}
                  className="px-5 py-2.5 hover:bg-muted/20 transition-colors animate-in fade-in slide-in-from-bottom-1 duration-200"
                >
                  <div className="flex items-start gap-3">
                    <span className="text-[10px] font-mono text-muted-foreground/60 mt-0.5 shrink-0 w-14 text-right">
                      {entry.time}
                    </span>
                    <span className={`shrink-0 mt-0.5 ${
                      entry.type === 'upload' ? 'text-primary' :
                      entry.type === 'download' ? 'text-green-500' :
                      entry.type === 'delete' ? 'text-red-500' :
                      entry.type === 'update' ? 'text-amber-500' :
                      entry.type === 'terminal' ? 'text-zinc-400' :
                      entry.type === 'error' ? 'text-red-500' :
                      'text-muted-foreground'
                    }`}>
                      {entry.type === 'terminal' ? (
                        <span className="text-[9px] font-mono font-bold opacity-70">&gt;</span>
                      ) : entry.status === 'running' ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : entry.status === 'success' ? (
                        <CheckCircle2 size={12} />
                      ) : entry.status === 'error' ? (
                        <AlertCircle size={12} />
                      ) : (
                        <div className="w-3 h-3 rounded-full bg-current opacity-40" />
                      )}
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`text-xs font-medium font-mono ${
                          entry.type === 'terminal' ? 'text-emerald-600' :
                          entry.status === 'running' ? 'text-foreground' :
                          entry.status === 'success' ? 'text-green-400' :
                          entry.status === 'error' ? 'text-red-600' :
                          'text-foreground'
                        }`}>
                          {entry.message}
                        </span>
                        <span className={`text-[9px] px-1.5 py-0.5 rounded-full font-medium ${
                          entry.type === 'upload' ? 'bg-primary/15 text-primary' :
                          entry.type === 'download' ? 'bg-primary/15 text-green-500' :
                          entry.type === 'delete' ? 'bg-red-500/15 text-red-500' :
                          entry.type === 'update' ? 'bg-amber-500/15 text-amber-500' :
                          entry.type === 'terminal' ? 'bg-zinc-500/15 text-zinc-500' :
                          entry.type === 'error' ? 'bg-red-500/15 text-red-500' :
                          'bg-muted text-muted-foreground'
                        }`}>
                          {entry.type === 'upload' ? '上传' :
                           entry.type === 'download' ? '下载' :
                           entry.type === 'delete' ? '删除' :
                           entry.type === 'update' ? '更新' :
                           entry.type === 'terminal' ? '终端' :
                           entry.type === 'error' ? '错误' : '信息'}
                        </span>
                      </div>
                      {entry.detail && (
                        <p className="text-[10px] text-muted-foreground/70 mt-0.5 truncate">
                          {entry.detail}
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              ))}
              <div ref={logEndRef} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function UploadArea({
  title,
  accept,
  onUpload,
  icon,
  loading = false,
  multiple = false,
  description,
  inline = false,
  status = 'idle',
  hint,
  progress = null
}: {
  title: string
  accept: string
  onUpload: (e: React.ChangeEvent<HTMLInputElement>) => void
  icon: React.ReactNode
  loading?: boolean
  multiple?: boolean
  description?: string
  inline?: boolean
  status?: 'idle' | 'success' | 'error'
  /** 自定义提示文案；不传时显示「点击上传 + accept 扩展名列表」（扩展名过多时用） */
  hint?: string
  /** 分块上传进度（0-100）；非 null 时 loading 文案附带百分比 */
  progress?: number | null
}) {
  const { t } = useTranslation()
  const hintText = hint || `${t('data.clickToUpload') || '点击上传'} ${accept}`
  const loadingText = progress != null
    ? `${t('data.uploading') || '上传中'} ${progress}%`
    : (t('data.parsing') || '解析中...')
  // 根据状态获取边框颜色
  const getBorderClass = () => {
    if (loading) return 'border-muted bg-muted/50 cursor-not-allowed'
    if (status === 'success') return 'border-green-500 bg-green-500/10 hover:bg-green-500/20'
    if (status === 'error') return 'border-red-500 bg-red-500/10 hover:bg-red-500/20'
    return 'border-border hover:border-primary hover:bg-primary/5'
  }

  if (inline) {
    // 行内布局：标签和上传框在同一行
    return (
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium whitespace-nowrap w-20 text-right">{title}：</span>
        <label className={`flex-1 flex items-center justify-center h-8 border-2 border-dashed rounded cursor-pointer transition-all duration-200 ${getBorderClass()}`}>
          <div className="flex items-center gap-2 px-3 text-muted-foreground">
            {loading ? (
              <>
                <Loader2 className="animate-spin text-primary" size={14} />
                <p className="text-xs text-primary font-medium whitespace-nowrap">{loadingText}</p>
              </>
            ) : status === 'success' ? (
              <>
                <CheckCircle2 className="text-green-500" size={14} />
                <p className="text-xs text-green-600 font-medium whitespace-nowrap">{t('data.uploadSuccess') || '上传成功'}</p>
              </>
            ) : status === 'error' ? (
              <>
                <AlertCircle className="text-red-500" size={14} />
                <p className="text-xs text-red-600 font-medium whitespace-nowrap">{t('data.uploadFailed') || '上传失败'}</p>
              </>
            ) : (
              <>
                <span className="flex-shrink-0">{icon}</span>
                <p className="text-xs whitespace-nowrap">{hintText}</p>
                {description && (
                  <span className="text-[10px] text-muted-foreground ml-1 whitespace-nowrap hidden sm:inline">· {description}</span>
                )}
              </>
            )}
          </div>
          <input
            type="file"
            className="hidden"
            accept={accept}
            onChange={onUpload}
            disabled={loading}
            multiple={multiple}
          />
        </label>
      </div>
    )
  }

  // 默认布局（垂直布局）
  return (
    <div>
      <label className="block text-xs font-medium mb-0.5">{title}</label>
      <label className={`flex flex-col items-start justify-center w-full h-10 border-2 border-dashed rounded cursor-pointer transition-all duration-200 ${getBorderClass()}`}>
        <div className="flex flex-row items-center gap-3 w-full px-3 text-muted-foreground">
          {loading ? (
            <>
              <Loader2 className="animate-spin text-primary" size={16} />
              <p className="text-xs text-primary font-medium">{loadingText}</p>
            </>
          ) : status === 'success' ? (
            <>
              <CheckCircle2 className="text-green-500" size={16} />
              <p className="text-xs text-green-600 font-medium">{t('data.uploadSuccess') || '上传成功'}</p>
            </>
          ) : status === 'error' ? (
            <>
              <AlertCircle className="text-red-500" size={16} />
              <p className="text-xs text-red-600 font-medium">{t('data.uploadFailed') || '上传失败'}</p>
            </>
          ) : (
            <>
              <span className="flex-shrink-0 transition-transform duration-200 group-hover:scale-110">{icon}</span>
              <p className="text-xs flex-1 text-center">{hintText}</p>
            </>
          )}
        </div>
        {description && !loading && status === 'idle' && (
          <p className="text-[10px] text-muted-foreground mt-1 px-2">{description}</p>
        )}
        <input
          type="file"
          className="hidden"
          accept={accept}
          onChange={onUpload}
          disabled={loading}
          multiple={multiple}
        />
      </label>
    </div>
  )
}

function NewCellEntryContent({
  fullParamFiles,
  addLog,
  disabled,
  expanded,
}: {
  fullParamFiles: DataItem[]
  addLog: (type: any, message: string, status?: any, detail?: string, opKey?: string) => void
  disabled?: boolean
  expanded?: boolean
}) {
  const { t } = useTranslation()
  const { batchAddCells, isAddingCell } = useDataStore()

  const [activeTab, setActiveTab] = useState<'LTE' | 'NR'>('LTE')
  const [rows, setRows] = useState<{ LTE: CellRow[]; NR: CellRow[] }>({
    LTE: Array.from({ length: 3 }, () => createEmptyRow()),
    NR: Array.from({ length: 3 }, () => createEmptyRow()),
  })
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set())
  const [batchResults, setBatchResults] = useState<Array<{ index: number; networkType: string; cellName: string; siteId: string; cellId: string; success: boolean; message: string }> | null>(null)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false) // 一键导入进行中（覆盖预查重阶段，保证即时反馈）
  const [duplicateMap, setDuplicateMap] = useState<Record<string, 'same' | 'cross'>>({})
  // 列宽：默认宽度表（基准 70px）+ localStorage 持久化
  const DEFAULT_COL_WIDTHS: Record<string, number> = {
    managedElementId: 52, siteId: 52, cellId: 52, cellName: 175,
    mcc: 52, mnc: 52, longitude: 70, latitude: 70, height: 52,
    azimuth: 52, frequency: 52, ssbFrequency: 52, cellCoverType: 70,
  }
  const COL_WIDTHS_KEY = 'npt_cell_entry_col_widths'
  const [colWidths, setColWidths] = useState<Record<string, number>>(() => {
    try {
      const saved = localStorage.getItem(COL_WIDTHS_KEY)
      return saved ? { ...DEFAULT_COL_WIDTHS, ...JSON.parse(saved) } : DEFAULT_COL_WIDTHS
    } catch { return DEFAULT_COL_WIDTHS }
  })

  const hasFullParams = fullParamFiles.length > 0

  function createEmptyRow(): CellRow {
    return {
      id: `row_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      managedElementId: '',
      siteId: '',
      cellId: '',
      cellName: '',
      mcc: '460',
      mnc: '11',
      longitude: '',
      latitude: '',
      height: '',
      azimuth: '',
      frequency: '',
      ssbFrequency: '',
      cellCoverType: 1,
    }
  }

  /** 创建 n 行空行（默认 3 行） */
  function createEmptyRows(n = 3): CellRow[] {
    return Array.from({ length: n }, () => createEmptyRow())
  }

  // ---- Validation helpers ----
  const isNumeric = (v: string) => /^-?\d+(\.\d+)?$/.test(v.trim())
  const isInteger = (v: string) => /^-?\d+$/.test(v.trim())
  /** Check if string is a float or integer (positive) */
  const isFloat = (v: string) => /^-?\d+(\.\d+)?$/.test(v.trim())

  /** Filter: keep only digits for integer fields */
  const filterDigits = (v: string) => v.replace(/\D/g, '')

  const isRowComplete = (row: CellRow, nt: 'LTE' | 'NR') => {
    const freqOk = nt === 'LTE' ? isFloat(row.frequency) : isFloat(row.ssbFrequency)
    const azi = parseInt(row.azimuth)
    const aziValid = isInteger(row.azimuth) && !isNaN(azi) && azi >= 0 && azi <= 360
    return isInteger(row.managedElementId)
      && isInteger(row.siteId)
      && isInteger(row.cellId)
      && row.cellName.trim() !== ''
      && isNumeric(row.longitude)
      && isNumeric(row.latitude)
      && aziValid
      && freqOk
      && (!row.mcc.trim() || isInteger(row.mcc))
      && row.mnc.trim().length === 2 && isInteger(row.mnc)
  }

  // Copy rows from selected checkboxes
  const copyRows = () => {
    const selected = rows[activeTab].filter(r => selectedRowIds.has(r.id))
    if (selected.length === 0) return
    const copies = selected.map(r => ({
      ...createEmptyRow(),
      managedElementId: r.managedElementId,
      siteId: r.siteId,
      cellId: r.cellId,
      cellName: r.cellName,
      mcc: r.mcc,
      mnc: r.mnc,
      longitude: r.longitude,
      latitude: r.latitude,
      height: r.height,
      azimuth: r.azimuth,
      frequency: r.frequency,
      ssbFrequency: r.ssbFrequency,
      cellCoverType: r.cellCoverType,
    }))
    setRows(prev => ({
      ...prev,
      [activeTab]: [...prev[activeTab], ...copies],
    }))
    setSelectedRowIds(new Set())
  }

  const copyButtonEnabled = selectedRowIds.size > 0
    && rows[activeTab].filter(r => selectedRowIds.has(r.id)).every(r => isRowComplete(r, activeTab))

  const deleteRow = (rowId: string) => {
    setRows(prev => {
      const tabRows = prev[activeTab]
      if (tabRows.length <= 1) return prev
      return {
        ...prev,
        [activeTab]: tabRows.filter(r => r.id !== rowId),
      }
    })
    setSelectedRowIds(prev => { const next = new Set(prev); next.delete(rowId); return next })
  }

  const updateRow = (rowId: string, field: string, value: string | number) => {
    setRows(prev => ({
      ...prev,
      [activeTab]: prev[activeTab].map(r =>
        r.id === rowId ? { ...r, [field]: value } : r
      ),
    }))
  }

  // 方向角输入：过滤数字后若超范围(>360)则提示并拒绝写入,否则正常更新
  const handleAzimuthChange = (rowId: string, value: string) => {
    const cleaned = filterDigits(value)
    if (cleaned === '') { updateRow(rowId, 'azimuth', ''); return } // 允许清空
    const num = parseInt(cleaned, 10)
    if (!isNaN(num) && num > 360) {
      setBatchError(t('newCellEntry.azimuthRangeError') || '方向角必须在 0-360 之间')
      setTimeout(() => setBatchError(null), 3000)
      return // 拒绝输入，保留原值
    }
    updateRow(rowId, 'azimuth', cleaned)
  }

  // 列字段顺序表（与表头一致），标注每列粘贴过滤类型
  const FIELD_ORDER: Array<{ key: keyof CellRow; kind: 'digits' | 'numeric' | 'text' | 'cover' }> = [
    { key: 'managedElementId', kind: 'digits' },
    { key: 'siteId', kind: 'digits' },
    { key: 'cellId', kind: 'digits' },
    { key: 'cellName', kind: 'text' },
    { key: 'mcc', kind: 'digits' },
    { key: 'mnc', kind: 'digits' },
    { key: 'longitude', kind: 'numeric' },
    { key: 'latitude', kind: 'numeric' },
    { key: 'height', kind: 'numeric' },
    { key: 'azimuth', kind: 'digits' },
    { key: 'frequency', kind: 'numeric' },   // LTE 面板
    { key: 'ssbFrequency', kind: 'numeric' }, // NR 面板
    { key: 'cellCoverType', kind: 'cover' },
  ]

  // 多行多列粘贴：从光标所在字段列开始，按剪贴板内容顺序逐列填充（逐列校验过滤，不符保留原值）
  const handlePaste = (e: React.ClipboardEvent) => {
    if (!hasFullParams || isAddingCell || importing) return
    const text = e.clipboardData.getData('text/plain')
    if (!text.includes('\t') && !text.includes('\n')) return // 单格粘贴交给浏览器默认
    e.preventDefault()

    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter(l => l.trim() !== '')
    if (lines.length === 0) return

    // 行锚点：只接管聚焦在表格行内的粘贴
    const activeTr = (document.activeElement as HTMLElement | null)?.closest?.('tr') as HTMLTableRowElement | null
    const anchorId = activeTr?.dataset?.rowId
    if (!anchorId) return // 聚焦不在表格行内,不接管粘贴
    const idx = rows[activeTab].findIndex(r => r.id === anchorId)
    const anchor = idx >= 0 ? idx : 0

    // 列锚点：光标所在输入框/下拉框的字段列 → 剪贴板第 1 列
    const activeInput = (document.activeElement as HTMLElement | null)?.closest?.('input, select') as HTMLInputElement | HTMLSelectElement | null
    const focusField = activeInput?.dataset?.field as keyof CellRow | undefined
    if (!focusField) return // 聚焦不在输入框内
    const startCol = FIELD_ORDER.findIndex(f => f.key === focusField)
    if (startCol < 0) return

    const isLteTab = activeTab === 'LTE'
    const nextRows = rows[activeTab].map(r => ({ ...r }))
    let rowIdx = anchor
    for (const line of lines) {
      const cols = line.split('\t')
      const base = nextRows[rowIdx] ?? createEmptyRow()
      const next: CellRow = { ...base }
      // 动态键赋值：keyof CellRow 联合键直接赋值会退化为 never，需经 Record 视图写入
      const target = next as unknown as Record<string, string | number>
      // 从 startCol 开始映射：剪贴板第 j 列 → 表列 startCol+j
      for (let j = 0; startCol + j < FIELD_ORDER.length; j++) {
        const field = FIELD_ORDER[startCol + j]
        if (field.key === 'frequency' && !isLteTab) continue
        if (field.key === 'ssbFrequency' && isLteTab) continue
        const raw = (cols[j] ?? '').trim()
        if (raw === '') continue // 空单元格不填充
        // 按 kind 校验过滤：不符则跳过该列（保留 base 原值）
        if (field.kind === 'digits' && /^\d+$/.test(raw)) {
          target[field.key] = field.key === 'mnc' ? raw.slice(0, 2) : raw
        } else if (field.kind === 'numeric' && /^-?\d+(\.\d+)?$/.test(raw)) {
          target[field.key] = raw
        } else if (field.kind === 'text') {
          target[field.key] = raw
        } else if (field.kind === 'cover' && (raw === '1' || raw === '4')) {
          target[field.key] = parseInt(raw, 10)
        }
      }
      if (rowIdx < nextRows.length) nextRows[rowIdx] = next
      else nextRows.push(next)
      rowIdx++
    }
    setRows(prev => ({ ...prev, [activeTab]: nextRows }))
  }

  // 列宽拖拽：记录起始位置与目标列，window 级 mousemove/mouseup 调整
  const startColResize = (e: React.MouseEvent, colKey: string) => {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startWidth = colWidths[colKey] ?? DEFAULT_COL_WIDTHS[colKey] ?? 70
    let lastWidth = startWidth
    const onMove = (ev: MouseEvent) => {
      if (ev.buttons === 0) { onUp(); return } // 丢失 mouseup 时兜底
      const delta = ev.clientX - startX
      const next = Math.max(40, startWidth + delta)
      lastWidth = next
      setColWidths(prev => ({ ...prev, [colKey]: next }))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      try {
        const merged = { ...DEFAULT_COL_WIDTHS, ...colWidths, [colKey]: lastWidth }
        localStorage.setItem(COL_WIDTHS_KEY, JSON.stringify(merged))
      } catch { /* ignore */ }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const toggleRowSelection = (rowId: string) => {
    setSelectedRowIds(prev => {
      const next = new Set(prev)
      if (next.has(rowId)) next.delete(rowId)
      else next.add(rowId)
      return next
    })
  }

  const toggleSelectAll = () => {
    const tabRows = rows[activeTab]
    const completeRows = tabRows.filter(r => isRowComplete(r, activeTab))
    const allCompleteSelected = completeRows.every(r => selectedRowIds.has(r.id))
    if (allCompleteSelected) {
      setSelectedRowIds(new Set())
    } else {
      setSelectedRowIds(new Set(completeRows.map(r => r.id)))
    }
  }

  // 清空：仅重置当前 LTE/NR 页签；切换页签时另一页签已录入数据保留
  const resetAll = () => {
    setRows(prev => ({ ...prev, [activeTab]: createEmptyRows() }))
    setSelectedRowIds(new Set())
    setDuplicateMap({})
  }

  // Collect all non-empty rows from both tabs
  const collectValidRows = () => {
    const all: Array<{
      networkType: 'LTE' | 'NR'
      managedElementId: string
      siteId: string
      cellId: string
      cellName: string
      mcc?: string
      mnc?: string
      longitude: number
      latitude: number
      height?: number
      azimuth: number
      frequency?: string
      ssbFrequency?: string
      cellCoverType: number
    }> = []

    for (const nt of ['LTE', 'NR'] as const) {
      for (const r of rows[nt]) {
        const hasData = r.managedElementId.trim() || r.siteId.trim() || r.cellId.trim() || r.cellName.trim()
        if (!hasData) continue

        // Validate all fields
        const ntValid = isRowComplete(r, nt)
        if (!ntValid) continue

        all.push({
          networkType: nt,
          managedElementId: r.managedElementId.trim(),
          siteId: r.siteId.trim(),
          cellId: r.cellId.trim(),
          cellName: r.cellName.trim(),
          mcc: r.mcc.trim() || undefined,
          mnc: r.mnc.trim() || undefined,
          longitude: parseFloat(r.longitude),
          latitude: parseFloat(r.latitude),
          height: r.height.trim() ? parseFloat(r.height) : undefined,
          azimuth: parseFloat(r.azimuth),
          frequency: nt === 'LTE' ? r.frequency.trim() : undefined,
          ssbFrequency: nt === 'NR' ? r.ssbFrequency.trim() : undefined,
          cellCoverType: r.cellCoverType,
        })
      }
    }
    return all
  }

  const handleBatchImport = async () => {
    if (!hasFullParams || importing) return

    setImporting(true)
    try {
      setBatchResults(null)
    setBatchError(null)
    setDuplicateMap({})

    // 本次批量录入全程复用的日志 opKey，确保 "running" 条目被完成/失败条目覆盖
    const batchOpKey = `batchCellEntry:${Date.now()}`

    const validRows = collectValidRows()

    if (validRows.length === 0) {
      setBatchError(t('newCellEntry.noDataToImport') || '没有待导入的数据，请至少填写一行的必填字段')
      setTimeout(() => setBatchError(null), 5000)
      return
    }

    // 查重：LTE 按 基站_小区、NR 按 MCC_MNC_基站_小区 检查是否已存在于数据库
    // （NR 共享小区同基站/同小区、不同 MNC 是两条记录，互不视为重复）
    try {
      const dupCheck = await dataApi.checkCellDuplicates(
        validRows.map(r => ({ siteId: r.siteId, cellId: r.cellId, networkType: r.networkType, mcc: r.mcc, mnc: r.mnc }))
      )
      const exists = dupCheck?.data?.exists
      if (exists && Object.keys(exists).length > 0) {
        // 分类：same=同制式重复(红)，cross=跨制式重复(橙)
        const dupMap: Record<string, 'same' | 'cross'> = {}
        for (const r of validRows) {
          const key = cellDedupKey(r.networkType, r)
          const hit = exists[key]
          if (!hit) continue
          const panel = r.networkType === 'LTE' ? 'lte' : 'nr'
          const other = r.networkType === 'LTE' ? 'nr' : 'lte'
          if (hit[panel]) dupMap[key] = 'same'
          else if (hit[other]) dupMap[key] = 'cross'
        }
        setDuplicateMap(dupMap)
        const dupKeys = Object.keys(dupMap)

        if (dupKeys.length > 0) {
          const crossNames = validRows
            .filter(r => dupMap[cellDedupKey(r.networkType, r)] === 'cross')
            .map(r => r.cellName)
            .join('、')
          const sameNames = validRows
            .filter(r => dupMap[cellDedupKey(r.networkType, r)] === 'same')
            .map(r => r.cellName)
            .join('、')
          const dupMsgs = [
            crossNames ? t('newCellEntry.crossTypeDuplicate', { names: crossNames }) : '',
            sameNames ? t('newCellEntry.sameTypeDuplicate', { names: sameNames }) : '',
          ].filter(Boolean).join('；')
          if (dupMsgs) {
            setBatchError(dupMsgs)
            setTimeout(() => setBatchError(null), 8000)
          }
          // 过滤掉重复行（同制式 + 跨制式），只导入不重复的
          const uniqueRows = validRows.filter(r => !dupMap[cellDedupKey(r.networkType, r)])
          if (uniqueRows.length === 0) {
            return // 全部重复
          }
          addLog('upload', `批量新站录入: ${uniqueRows.length} 条（跳过 ${validRows.length - uniqueRows.length} 条重复）`, 'running', undefined, batchOpKey)
          const result = await batchAddCells(uniqueRows)
          if (result?.success && result?.data?.results) {
            const results = result.data.results as Array<{ index: number; networkType: string; cellName: string; siteId: string; cellId: string; success: boolean; message: string }>
            setBatchResults(results)
            const successCount = results.filter(r => r.success).length
            addLog('upload', `批量新站录入完成: 成功 ${successCount}/${results.length}`, successCount === results.length ? 'success' : 'warning', undefined, batchOpKey)
            setRows({ LTE: createEmptyRows(), NR: createEmptyRows() })
            setSelectedRowIds(new Set())
            setDuplicateMap({})
          }
          return
        }
      }
    } catch (_) {
      // 查重失败不影响导入
    }

    addLog('upload', `批量新站录入: ${validRows.length} 条`, 'running', undefined, batchOpKey)

    try {
      const result = await batchAddCells(validRows)
      if (result?.success && result?.data?.results) {
        const results = result.data.results as Array<{ index: number; networkType: string; cellName: string; siteId: string; cellId: string; success: boolean; message: string }>
        setBatchResults(results)
        const successCount = results.filter(r => r.success).length
        addLog('upload', `批量新站录入完成: 成功 ${successCount}/${results.length}`, successCount === results.length ? 'success' : 'warning', undefined, batchOpKey)
        setRows({ LTE: createEmptyRows(), NR: createEmptyRows() })
        setSelectedRowIds(new Set())
      } else {
        const errMsg = result?.message || (t('newCellEntry.cellEntryFailed') || '批量录入失败')
        setBatchError(errMsg)
        addLog('upload', `批量新站录入失败: ${errMsg}`, 'error', undefined, batchOpKey)
        setTimeout(() => setBatchError(null), 5000)
      }
    } catch (err: any) {
      const errMsg = err.message || (t('newCellEntry.cellEntryFailed') || '批量录入失败')
      setBatchError(errMsg)
      addLog('upload', `批量新站录入失败: ${errMsg}`, 'error', undefined, batchOpKey)
      setTimeout(() => setBatchError(null), 5000)
    }
    } finally {
      setImporting(false)
    }
  }

  // Count total valid rows across both tabs
  const totalRows = rows.LTE.filter(r => r.managedElementId.trim() || r.siteId.trim() || r.cellId.trim() || r.cellName.trim()).length
    + rows.NR.filter(r => r.managedElementId.trim() || r.siteId.trim() || r.cellId.trim() || r.cellName.trim()).length

  // Check if all complete rows in active tab are selected
  const completeInTab = rows[activeTab].filter(r => isRowComplete(r, activeTab))
  const allSelected = completeInTab.length > 0 && completeInTab.every(r => selectedRowIds.has(r.id))

  // ---- Render the main content (title/缩放按钮由父级 CellToolsCard 统一提供) ----
  const renderCardContent = () => (
    <>
      {disabled && (
        <div className="px-3 py-2 bg-muted/40 border border-border rounded-lg text-xs text-muted-foreground mb-3">
          {t('data.noPermission', '无权限，请联系管理员')}
        </div>
      )}

      {!hasFullParams && (
        <div className={`px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded-lg ${expanded ? 'text-sm mb-4' : 'text-xs mb-3'} text-amber-400`}>
          {t('newCellEntry.noFullParams') || '请先上传全量工参文件'}
        </div>
      )}

      {batchError && (
        <div className={`px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-lg flex items-center gap-2 ${expanded ? 'text-sm mb-4' : 'text-xs mb-3'} text-red-400`}>
          <AlertCircle size={14} />
          <span>{batchError}</span>
          <button onClick={() => setBatchError(null)} className="ml-auto text-red-500 hover:text-red-400">✕</button>
        </div>
      )}

      <div className="flex items-center gap-3 mb-3">
        <div className="flex gap-2">
          {(['LTE', 'NR'] as const).map(nt => (
            <button
              key={nt}
              onClick={() => { setActiveTab(nt); setBatchResults(null); setBatchError(null); setSelectedRowIds(new Set()); setDuplicateMap({}) }}
              className={`px-3 py-1 rounded-md text-xs border transition-colors ${
                activeTab === nt
                  ? 'bg-primary/10 border-primary text-primary font-medium'
                  : 'bg-background border-border text-muted-foreground hover:bg-muted'
              }`}
            >
              {nt}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted-foreground ml-auto">
          LTE: {rows.LTE.filter(r => r.managedElementId.trim() || r.siteId.trim() || r.cellId.trim() || r.cellName.trim()).length}
          &nbsp; NR: {rows.NR.filter(r => r.managedElementId.trim() || r.siteId.trim() || r.cellId.trim() || r.cellName.trim()).length}
        </span>
      </div>

      {/* Multi-row table */}
      <div className="text-[10px] text-muted-foreground/70 mb-1">
        {t('newCellEntry.pasteHint')}
      </div>
      <div className="overflow-x-auto" onPaste={handlePaste}>
        <CellParamsTable
          rows={rows[activeTab]}
          activeTab={activeTab}
          colWidths={colWidths}
          onColResize={startColResize}
          onFieldChange={updateRow}
          onAzimuthChange={handleAzimuthChange}
          disabled={!hasFullParams || isAddingCell}
          selectedRowIds={selectedRowIds}
          onToggleSelect={toggleRowSelection}
          allSelected={allSelected}
          onToggleSelectAll={toggleSelectAll}
          onDeleteRow={deleteRow}
          deleteDisabled={rows[activeTab].length <= 1}
          isRowComplete={isRowComplete}
          duplicateMap={duplicateMap}
          expanded={expanded}
          t={t}
        />
      </div>

      {/* Copy Row button */}
      <div className="mt-2">
        <button
          onClick={copyRows}
          disabled={!copyButtonEnabled || isAddingCell || !hasFullParams}
          className={`px-3 py-1 text-xs rounded-md border border-dashed border-border bg-muted/20 ${copyButtonEnabled ? 'text-primary hover:bg-primary/100/15 hover:border-primary' : 'text-muted-foreground'} disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1`}
        >
          + {t('newCellEntry.addRow') || '复制行'}
          {selectedRowIds.size > 0 && <span className="text-xs">({selectedRowIds.size})</span>}
        </button>
      </div>

      {/* Action buttons */}
      <div className="flex items-center justify-between mt-3">
        <span className="text-xs text-muted-foreground leading-relaxed max-w-[50%]">
          {t('newCellEntry.cellCoverTypeDesc') || '涉及大量数据录入建议在"已导入数据"下载工参文件录入后导入'}
        </span>
        <div className="flex items-center gap-2">
          <button
            onClick={resetAll}
            disabled={isAddingCell}
            className="px-3 py-1.5 text-xs rounded-md border border-border bg-background text-muted-foreground hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {t('newCellEntry.clear') || '清空'}
          </button>
          <button
            onClick={handleBatchImport}
            disabled={totalRows === 0 || importing || !hasFullParams}
            className="px-4 py-1.5 text-xs font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 transition-colors"
          >
            {importing ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            {importing ? (t('data.saving') || '录入中...') : (t('newCellEntry.batchImport') || '一键导入')}
            {totalRows > 0 && !importing && <span className="text-primary-foreground">({totalRows})</span>}
          </button>
        </div>
      </div>

      {/* Import results — at bottom of card */}
      {batchResults && batchResults.length > 0 && (
        <div className="mt-3 px-3 py-2 bg-muted/50 border border-border rounded-lg text-xs">
          <div className="flex items-center gap-2 mb-1.5 font-medium text-foreground">
            <CheckCircle2 size={14} />
            <span>{t('newCellEntry.importResults') || '导入结果'}</span>
            <button onClick={() => setBatchResults(null)} className="ml-auto text-muted-foreground hover:text-foreground">✕</button>
          </div>
          {batchResults.map((r, i) => (
            <div key={i} className={`flex items-center gap-1.5 py-0.5 ${r.success ? 'text-green-600' : 'text-red-600'}`}>
              <span className="font-medium">#{r.index + 1}</span>
              <span>[{r.networkType}]</span>
              <span>{r.cellName}({r.siteId}_{r.cellId})</span>
              <span className="ml-auto">{r.success ? '✓' : '✗'} {r.message}</span>
            </div>
          ))}
          <div className="mt-1.5 pt-1.5 border-t border-border text-muted-foreground">
            {t('newCellEntry.importSummary', {
              total: batchResults.length,
              success: batchResults.filter(r => r.success).length,
              fail: batchResults.filter(r => !r.success).length,
            }) || `共 ${batchResults.length} 条，成功 ${batchResults.filter(r => r.success).length} 条，失败 ${batchResults.filter(r => !r.success).length} 条`}
          </div>
        </div>
      )}
    </>
  )

  return renderCardContent()
}

// ---- 数据工具统一卡片：新站录入 | 查询/修改 | 工参更新 ----
// 三个页签从左到右排列、共用缩放按钮；放大态下页签仍可切换；
// 三个模块保持挂载（hidden 切换），页签切换不丢失各自状态
function CellToolsCard({
  fullParamFiles,
  currentParamFiles,
  addLog,
  permCellEntry,
  permCellQueryUpdate,
  permUpdate,
  selectedFullParamId,
  setSelectedFullParamId,
  selectedCurrentParamId,
  setSelectedCurrentParamId,
  isUpdating,
  onUpdateParameters,
  outputAllColumns,
  setOutputAllColumns,
  sceneLayerReady,
  sceneLayerFiles,
  selectedSceneLayerId,
  setSelectedSceneLayerId,
  setSceneLayerTouched,
}: {
  fullParamFiles: DataItem[]
  currentParamFiles: DataItem[]
  addLog: (type: any, message: string, status?: any, detail?: string, opKey?: string) => void
  permCellEntry: boolean
  permCellQueryUpdate: boolean
  permUpdate: boolean
  selectedFullParamId: string
  setSelectedFullParamId: (v: string) => void
  selectedCurrentParamId: string
  setSelectedCurrentParamId: (v: string) => void
  isUpdating: boolean
  onUpdateParameters: () => void
  outputAllColumns: boolean
  setOutputAllColumns: (v: boolean) => void
  sceneLayerReady: boolean
  sceneLayerFiles: DataItem[]
  selectedSceneLayerId: string
  setSelectedSceneLayerId: (v: string) => void
  setSceneLayerTouched: (v: boolean) => void
}) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<'entry' | 'query' | 'update'>('entry')
  const [expanded, setExpanded] = useState(false)
  // 放大态只铺到应用内容区（<main>）矩形，不覆盖侧栏/顶栏。
  // 侧栏宽度可折叠（180px ↔ 42px），因此不写死数值，直接量 main 的矩形。
  const [contentBox, setContentBox] = useState<DOMRect | null>(null)
  useLayoutEffect(() => {
    if (!expanded) {
      setContentBox(null)
      return
    }
    const measure = () => {
      const main = document.querySelector('main')
      setContentBox(main ? main.getBoundingClientRect() : null)
    }
    measure()
    window.addEventListener('resize', measure)
    const observer = new ResizeObserver(measure)
    const main = document.querySelector('main')
    if (main) observer.observe(main)
    return () => {
      window.removeEventListener('resize', measure)
      observer.disconnect()
    }
  }, [expanded])

  // 页签顺序（从左到右）：新站录入 | 查询/修改 | 工参更新(中兴)
  const TABS: Array<{ key: 'entry' | 'query' | 'update'; label: string }> = [
    { key: 'entry', label: t('newCellEntry.title') || '新站录入' },
    { key: 'query', label: t('queryUpdate.title') || '查询/修改' },
    { key: 'update', label: t('data.zteUpdateTitle') || '工参更新(中兴)' },
  ]

  // 页签 + 缩放按钮头部（普通态与放大态共用，页签字号/字重与"导入数据""已导入数据"标题一致）
  const renderHeader = () => (
    <div className="flex items-center border-b border-border mb-3 shrink-0">
      <div className="flex items-center gap-5 -mb-px">
        {TABS.map(tab => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={`text-base font-semibold pb-2 border-b-2 transition-colors ${
              activeTab === tab.key
                ? 'text-primary border-primary'
                : 'text-muted-foreground border-transparent hover:text-foreground'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <button
        data-guide="cell-tools-expand"
        onClick={() => setExpanded(!expanded)}
        className="ml-auto text-muted-foreground hover:text-foreground transition-colors p-1 rounded hover:bg-muted"
        title={expanded ? (t('newCellEntry.collapse') || '缩回') : (t('newCellEntry.expand') || '展开')}
      >
        {expanded ? <Minimize2 size={16} /> : <Maximize2 size={14} />}
      </button>
    </div>
  )

  const renderContent = () => (
    <>
      <div className={activeTab === 'entry' ? '' : 'hidden'}>
        <NewCellEntryContent
          fullParamFiles={fullParamFiles}
          addLog={addLog}
          disabled={!permCellEntry}
          expanded={expanded}
        />
      </div>
      <div className={activeTab === 'query' ? '' : 'hidden'}>
        <CellQueryUpdateContent
          fullParamFiles={fullParamFiles}
          addLog={addLog}
          disabled={!permCellQueryUpdate}
          expanded={expanded}
        />
      </div>
      <div className={activeTab === 'update' ? '' : 'hidden'}>
        <ParamUpdatePanel
          fullParamFiles={fullParamFiles}
          currentParamFiles={currentParamFiles}
          selectedFullParamId={selectedFullParamId}
          setSelectedFullParamId={setSelectedFullParamId}
          selectedCurrentParamId={selectedCurrentParamId}
          setSelectedCurrentParamId={setSelectedCurrentParamId}
          isUpdating={isUpdating}
          onUpdateParameters={onUpdateParameters}
          outputAllColumns={outputAllColumns}
          setOutputAllColumns={setOutputAllColumns}
          permUpdate={permUpdate}
          sceneLayerReady={sceneLayerReady}
          sceneLayerFiles={sceneLayerFiles}
          selectedSceneLayerId={selectedSceneLayerId}
          setSelectedSceneLayerId={setSelectedSceneLayerId}
          setSceneLayerTouched={setSceneLayerTouched}
        />
      </div>
    </>
  )

  // 普通态/放大态共用同一 React 树形状（仅切换 className），
  // 保证三个内容组件在缩放切换时不卸载、表单/搜索/操作结果等状态持久化
  return (
    // 放大态定位容器贴合 <main> 内容区（普通态为无样式普通块，保持卡片在文档流中）
    <div
      style={expanded && contentBox
        ? {
            position: 'fixed', top: contentBox.top, left: contentBox.left,
            width: contentBox.width, height: contentBox.height, zIndex: 9999,
            // 放大态 fixed 定位时清掉父容器可能施加的 margin，避免顶端出现空隙
            marginTop: 0,
          }
        : undefined}
    >
      <div
        className={expanded
          ? 'bg-card h-full flex flex-col p-5 overflow-hidden'
          : 'bg-card p-3 rounded-lg border border-border'}
      >
        {renderHeader()}
        {/* 放大态高度固定，内容超出时在此滚动（结构与普通态一致，切换不卸载子组件） */}
        <div className={expanded ? 'flex-1 min-h-0 overflow-y-auto' : ''}>
          {renderContent()}
        </div>
      </div>
    </div>
  )
}

// ---- 工参更新面板（原"工参更新"独立卡片内容，迁入统一卡片第三个页签） ----
function ParamUpdatePanel({
  fullParamFiles,
  currentParamFiles,
  selectedFullParamId,
  setSelectedFullParamId,
  selectedCurrentParamId,
  setSelectedCurrentParamId,
  isUpdating,
  onUpdateParameters,
  outputAllColumns,
  setOutputAllColumns,
  permUpdate,
  sceneLayerReady,
  sceneLayerFiles,
  selectedSceneLayerId,
  setSelectedSceneLayerId,
  setSceneLayerTouched,
}: {
  fullParamFiles: DataItem[]
  currentParamFiles: DataItem[]
  selectedFullParamId: string
  setSelectedFullParamId: (v: string) => void
  selectedCurrentParamId: string
  setSelectedCurrentParamId: (v: string) => void
  isUpdating: boolean
  onUpdateParameters: () => void
  outputAllColumns: boolean
  setOutputAllColumns: (v: boolean) => void
  permUpdate: boolean
  sceneLayerReady: boolean
  sceneLayerFiles: DataItem[]
  selectedSceneLayerId: string
  setSelectedSceneLayerId: (v: string) => void
  setSceneLayerTouched: (v: boolean) => void
}) {
  const { t } = useTranslation()
  const updateProgress = useDataStore(s => s.updateProgress)
  return (
    <div className={permUpdate ? '' : 'opacity-50 pointer-events-none'}>
      {!permUpdate && (
        <p className="text-xs text-muted-foreground mb-2 bg-muted/40 px-2 py-1 rounded">
          {t('data.noPermission', '无权限，请联系管理员')}
        </p>
      )}
      {!sceneLayerReady && (
        <p className="text-xs text-amber-600 mb-2 bg-amber-50 dark:bg-amber-950/30 px-2 py-1 rounded">
          {t('data.sceneLayerMissingHint') || '未检测到已导入的「场景图层.zip」：仍可更新工参，场景名称将统一填写「农村」。'}
        </p>
      )}
      <div className="flex items-end gap-2">
        <div className="flex-1 min-w-0">
          <select
            className={`w-full p-2 border rounded-md bg-background text-sm mb-2 ${selectedFullParamId ? '' : 'text-muted-foreground'}`}
            value={selectedFullParamId}
            onChange={(e) => setSelectedFullParamId(e.target.value)}
            title={t('data.selectFullParams') || '选择全量工参'}
          >
            <option value="" disabled>{t('data.selectFullParams') || '选择全量工参'}</option>
            {fullParamFiles.map(f => (
              <option key={f.id} value={f.id}>
                {f.name}{f.originalPath ? ' ✓' : ''}
              </option>
            ))}
          </select>
          <select
            className={`w-full p-2 border rounded-md bg-background text-sm mb-2 ${selectedCurrentParamId ? '' : 'text-muted-foreground'}`}
            value={selectedCurrentParamId}
            onChange={(e) => setSelectedCurrentParamId(e.target.value)}
            title={t('data.selectCurrentParams') || '选择现网工参 (ZIP)'}
          >
            <option value="" disabled>{t('data.selectCurrentParams') || '选择现网工参 (ZIP)'}</option>
            {currentParamFiles.map(f => (
              <option key={f.id} value={f.id}>{f.name}</option>
            ))}
          </select>
          <select
            className={`w-full p-2 border rounded-md bg-background text-sm ${selectedSceneLayerId ? '' : 'text-muted-foreground'}`}
            value={selectedSceneLayerId}
            onChange={(e) => {
              setSelectedSceneLayerId(e.target.value)
              setSceneLayerTouched(true)
            }}
            title={t('data.selectSceneLayer') || '选择场景图层（ZIP）'}
          >
            <option value="">{t('data.selectSceneLayer') || '选择场景图层（ZIP）'}</option>
            {sceneLayerFiles.map(f => (
              <option key={f.id} value={f.id}>{f.name}</option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 mt-2 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-primary"
              checked={outputAllColumns}
              onChange={(e) => setOutputAllColumns(e.target.checked)}
              disabled={isUpdating}
            />
            {t('data.outputAllColumns') || '输出现网300工参全部列（默认仅常用列），全量工参无影响'}
          </label>
        </div>
        <button
          onClick={onUpdateParameters}
          disabled={isUpdating || !selectedFullParamId || !selectedCurrentParamId}
          className="shrink-0 self-center h-10 px-4 bg-primary text-white rounded-md hover:bg-primary/100 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1.5 text-xs font-medium transition-colors whitespace-nowrap"
        >
          {isUpdating ? (
            <>
              <Loader2 className="animate-spin" size={14} />
              <span>{`${t('data.updating') || '执行中'}${updateProgress == null ? '' : ` ${updateProgress}%`}`}</span>
            </>
          ) : (
            <>
              <RefreshCw size={14} />
              <span>{t('data.startUpdate') || '执行'}</span>
            </>
          )}
        </button>
      </div>
    </div>
  )
}
