import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { Download, Loader2, AlertCircle, CheckCircle2, Search, GripVertical, Check, List, Save, MapPin } from 'lucide-react'
import { tacPlanningApi, dataApi } from '../services/api'
import { useTACPlanningStore } from '../store/tacPlanningStore'
import { useTaskStore, type Task } from '../store/taskStore'
import { useAuthStore } from '../store/authStore'
import { btn } from '../utils/buttonStyles'
import type { RenderSectorData, CellListItem } from '../services/mapDataService'
import { mapDataService, getCellList, clearCellListCache, bumpDataVersion } from '../services/mapDataService'
import { useTranslation } from 'react-i18next'
import { CellSelectionTable } from '../components/CellSelectionTable'
import { HistoryTable } from '../components/HistoryTable'
import { HistoryTabActions } from '../components/HistoryTabActions'
import { StepIndicator } from '../components/StepIndicator'
import { WizardFooter } from '../components/WizardFooter'
import { extractCellIdsFromFile, matchCellIds, downloadCellTreeTemplate } from '../utils/cellFileHelper'
import { triggerDataRefresh, DATA_REFRESH_EVENT } from '../store/dataStore'
import { generateFullTaskName } from '../utils/taskNameUtils'
import { LoadingSpinner } from '../components/LoadingSpinner'
import { SkippedCellsNotice } from '../components/SkippedCellsNotice'
import type { ApiResponse, SkippedCellInfo } from '@shared/types'

// 虚拟滚动配置
const ITEM_HEIGHT = 48 // 每行高度
const VISIBLE_COUNT = 20 // 可见行数
const BUFFER_COUNT = 5 // 缓冲行数

// 列配置
const COLUMNS = [
  { key: 'siteId', label: '基站ID', defaultWidth: 100 },
  { key: 'siteName', label: '基站名称', defaultWidth: 150 },
  { key: 'sectorId', label: '小区ID', defaultWidth: 80 },
  { key: 'sectorName', label: '小区名称', defaultWidth: 200 },
  { key: 'longitude', label: '经度', defaultWidth: 90 },
  { key: 'latitude', label: '纬度', defaultWidth: 90 },
  { key: 'tac', label: '被分配TAC', defaultWidth: 80 },
  { key: 'status', label: '规划状态', defaultWidth: 80 }
] as const

interface TACResultData {
    taskId: string
    status: 'pending' | 'processing' | 'completed' | 'failed'
    progress: number
    networkType?: 'LTE' | 'NR'
    totalCells: number
    matchedCells: number
    unmatchedCells: number
    mismatchedCells: number
    mismatchedRate: number
    skippedCells?: SkippedCellInfo[]  // 因工参数据不全被跳过的小区
    skippedCount?: number
    results: any[]
    startTime: string
    endTime?: string
    error?: string
    exportPath?: string
}

const MAX_ERRORS = 5

type WizardStep = 'idle' | 'task_created' | 'params_set' | 'cells_selected' | 'executing' | 'completed'

export function TACPlanningPage() {
    const { t } = useTranslation()
    const user = useAuthStore((s) => s.user)
    const [taskName, setTaskName] = useState('')
    const [taskNameError, setTaskNameError] = useState<string | null>(null)
    const [nextTaskError, setNextTaskError] = useState<string | null>(null)
    const [wizardStep, setWizardStep] = useState<WizardStep>('idle')
    const { taskId, config, result, setTaskId, setConfig, setResult, clearTAC, activeLeftTab, setActiveLeftTab } = useTACPlanningStore()
    const { startTask, updateTaskProgress, completeTask, failTask, syncHistoryFromBackend, setActiveTaskId,
      startGlobalPolling, isGlobalPollingActive } = useTaskStore()
    // 🔥 页面挂载时同步一次历史计数（badge 显示后端真实任务总数）
    useEffect(() => {
      syncHistoryFromBackend('tac_planning').catch(() => {})
    }, [syncHistoryFromBackend])
    const [loading, setLoading] = useState(false)
    const storeTask = useTaskStore(s => taskId ? s.tasks[taskId] : undefined)
    const [error, setError] = useState<string | null>(null)
    const taskResult = result as TACResultData | null
    // 🔥 修复：改用后端返回的真实任务总数（historyCounts），避免本地 store 缓存截断导致计数不准
    const tacPlanningHistoryCount = useTaskStore(s => s.historyCounts.tac_planning)

    // 选中的小区ID集合（格式：sector.id，如 siteId_sectorId）
    const [selectedCellIds, setSelectedCellIds] = useState<Set<string>>(new Set())
    // 小区列表数据（从轻量API获取）
    const [cellListData, setCellListData] = useState<{ lte: CellListItem[]; nr: CellListItem[] }>({ lte: [], nr: [] })
    const [cellListLoading, setCellListLoading] = useState(false)
    // 🔥 页面加载动画
    const [pageLoading, setPageLoading] = useState(true)
    const pageLoadingRef = useRef(true)
    const [cellFileUploading, setCellFileUploading] = useState(false)
    const cellFileInputRef = useRef<HTMLInputElement>(null)
    const viewedTaskIdRef = useRef<string | null>(null)
    const [resultLoading, setResultLoading] = useState(false) // 结果页加载动画
    const [exportState, setExportState] = useState<'idle' | 'exporting' | 'success'>('idle')
    const errorCountRef = useRef(0)
    const [selectedCount, setSelectedCount] = useState(0)
    const [unappliedCount, setUnappliedCount] = useState(0)
    const [batchApplying, setBatchApplying] = useState(false)
    const [batchDeleting, setBatchDeleting] = useState(false)

    // ===== 状态重置 =====
    const resetConfig = useCallback(() => {
      setTaskName('')
      setTaskNameError(null)
      setWizardStep('idle')
      setSelectedCellIds(new Set())
      setActiveTaskId('tac_planning', null)
      setResult(null)
      setError(null)
      clearTAC()
    }, [setActiveTaskId, clearTAC])

    useEffect(() => {
      if (activeLeftTab === 'task-config') { resetConfig() }
    }, [activeLeftTab, resetConfig])

    // ===== 结果自动加载：与「历史任务 → 查看」保持同一条取数路径 =====
    // 旧逻辑串行 await 一次 history 同步、再按摘要判断要不要取完整结果，且拿到完整结果后
    // 会被下方响应式 effect 用 store 里的轻量摘要覆盖，导致直接点「结果」长时间转圈或空白。
    useEffect(() => {
      if (activeLeftTab !== 'planning-result') {
        // 离开结果页时清除 viewedTaskIdRef
        viewedTaskIdRef.current = null
        return
      }
      // 已由「查看」按钮加载指定任务（或本页自动加载完成）：跳过整条加载链
      if (viewedTaskIdRef.current) return

      const planningState = useTACPlanningStore.getState()
      const current = planningState.result as TACResultData | null
      // 已有完整结果：直接展示，不发请求
      if (current?.results) {
        viewedTaskIdRef.current = current.taskId || planningState.taskId || null
        return
      }

      // 挂载时的 history 同步通常已把列表写进 store，直接复用，避免串行等待
      const pickLatestTask = () => Object.values(useTaskStore.getState().tasks)
        .filter(t => t.type === 'tac_planning')
        .sort((a, b) => (b.endTime || b.startTime || 0) - (a.endTime || a.startTime || 0))[0]

      let cancelled = false
      const loadLatest = async () => {
        setResultLoading(true)
        try {
          let latest = pickLatestTask()
          if (!latest) {
            // 仅 store 为空（冷启动）时才同步一次历史
            await syncHistoryFromBackend('tac_planning')
            if (cancelled) return
            latest = pickLatestTask()
          }
          const targetId = latest?.id || planningState.taskId
          if (!targetId) return // 没有历史任务：保持空状态

          const taskState = useTaskStore.getState().tasks[targetId]
          setApplySuccess(!!taskState?.isApplied)
          // 未完成任务交给全局轮询/响应式 effect 推进进度，不请求完整结果、也不锁定 viewedTaskIdRef
          if (taskState && taskState.status !== 'completed') {
            if (taskState.result) {
              setResult(taskState.result as TACResultData)
              setTaskId(targetId)
            }
            return
          }
          const response = await tacPlanningApi.getResult(targetId)
          if (cancelled) return
          if (response?.success && response?.data) {
            // 必须在 setTaskId 之前：阻止响应式 effect 用轻量摘要覆盖完整结果
            viewedTaskIdRef.current = targetId
            setResult(response.data as TACResultData)
            setTaskId(targetId)
            setWizardStep('completed')
          } else {
            setError('加载规划结果失败')
          }
        } catch (err: any) {
          if (!cancelled) setError('加载规划结果失败: ' + (err?.message || '未知错误'))
        } finally {
          if (!cancelled) setResultLoading(false)
        }
      }
      void loadLatest()
      return () => {
        cancelled = true
        setResultLoading(false)
      }
    }, [activeLeftTab])

    // ===== getCellCount =====
    const getCellCount = useCallback((task: Task): number | string => {
      // 归一化字段优先（同组镜像任务同步来的摘要只有它）
      if (task.result?.cellCount != null) return task.result.cellCount
      if (task.result?.totalCells !== undefined) return task.result.totalCells
      if (task.result?.results && Array.isArray(task.result.results)) {
        return task.result.results.length
      }
      return '-'
    }, [])

    // ===== 应用 TAC 结果到全量工参 =====
    const [applyingToParams, setApplyingToParams] = useState(false)
    const [applySuccess, setApplySuccess] = useState(false)

    const pollApplyTACResult = useCallback(async (applyTaskId: string, timeout = 30000): Promise<any> => {
      const startTime = Date.now()
      while (Date.now() - startTime < timeout) {
        await new Promise(r => setTimeout(r, 1000))
        try {
          const progress = await tacPlanningApi.getApplyProgress(applyTaskId)
          if (progress?.data?.status === 'completed') {
            return await tacPlanningApi.getApplyResult(applyTaskId)
          }
          if (progress?.data?.status === 'failed') {
            throw new Error(progress?.data?.error || '应用失败')
          }
        } catch (pollErr: any) {
          if (pollErr?.code === 404) continue
          throw pollErr
        }
      }
      throw new Error('应用超时')
    }, [])

    const handleApplyTask = useCallback(async (task: Task, skipConfirm?: boolean): Promise<boolean> => {
      if (!skipConfirm && !window.confirm(t('tacPlanning.applyConfirm') || '规划结果将应用到工参')) return false
      setApplyingToParams(true)
      setApplySuccess(false)
      try {
        const response: ApiResponse<any> = await tacPlanningApi.applyToParams(task.id)
        const data = response?.data

        // Phase 1 可能已内联返回结果
        let updatedCount: number | undefined = data?.result?.updatedCount
        if (updatedCount === undefined && data?.taskId) {
          const resultData = await pollApplyTACResult(data.taskId)
          updatedCount = resultData?.data?.updatedCount
        }

        if (updatedCount !== undefined) {
          // 标记任务为已应用（等待完成后 HistoryTable 才会 syncHistoryFromBackend）
          try {
            await tacPlanningApi.markApplied(task.id)
          } catch (e: any) {
            console.warn('[TACPlanningPage] 标记已应用失败:', e?.message)
          }
          useTaskStore.getState().markTaskApplied(task.id)
          await mapDataService.clearCache()
          bumpDataVersion()
          // 刷新地图扇区数据
          setApplySuccess(true)
          triggerDataRefresh()
          return true
        }
        throw new Error('应用失败：未获取到更新结果')
      } catch (err: any) {
        console.error('应用TAC结果失败:', err)
        alert(err.message || '应用失败')
        return false
      } finally {
        setApplyingToParams(false)
      }
    }, [pollApplyTACResult])

    // ===== 批量应用回调 =====
    const handleBatchApplyTasks = useCallback(async (tasks: Task[]): Promise<{ success: boolean; updatedCount?: number }> => {
      setApplyingToParams(true)
      setApplySuccess(false)
      try {
        const taskIds = tasks.map(t => t.id)
        const response: ApiResponse<any> = await tacPlanningApi.applyBatch(taskIds)
        const data = response?.data

        let resultData = data?.result
        if (!resultData && data?.taskId) {
          const startTime = Date.now()
          while (Date.now() - startTime < 15000) {
            await new Promise(r => setTimeout(r, 1000))
            try {
              const progress = await tacPlanningApi.getApplyProgress(data.taskId)
              if (progress?.data?.status === 'completed') {
                const res = await tacPlanningApi.getApplyResult(data.taskId)
                resultData = res?.data
                break
              }
              if (progress?.data?.status === 'failed') {
                throw new Error(progress?.data?.error || '批量应用失败')
              }
            } catch (pollErr: any) {
              if (pollErr?.code === 404) continue
              throw pollErr
            }
          }
        }

        if (!resultData) {
          throw new Error('批量应用超时，请稍后刷新查看结果')
        }

        const updatedCount = resultData?.updatedCount ?? 0

        for (const task of tasks) {
          try {
            await tacPlanningApi.markApplied(task.id)
            useTaskStore.getState().markTaskApplied(task.id)
          } catch (e: any) {
            console.warn('[TACPlanningPage] 批量标记已应用失败:', task.id, e?.message)
          }
        }

        await mapDataService.clearCache()
        bumpDataVersion()
        setApplySuccess(true)
        triggerDataRefresh()

        console.log(`[TACPlanningPage] 批量应用完成: 更新了 ${updatedCount} 个小区, ${tasks.length} 个任务`)
        return { success: true, updatedCount }
      } catch (err: any) {
        console.error('批量应用TAC结果失败:', err)
        throw err
      } finally {
        setApplyingToParams(false)
      }
    }, [])

    // 页面加载时检查任务是否仍然存在
    useEffect(() => {
        const checkTaskExists = async () => {
            if (taskId && result?.status === 'processing') {
                try {
                    await tacPlanningApi.getProgress(taskId)
                } catch (err: any) {
                    console.log('任务已不存在，清除TAC状态')
                    clearTAC()
                    setError(null)
                }
            }
        }
        checkTaskExists()
    }, [])

    // 响应式同步活跃任务 → 结果状态（修复：切换到其他页面再切回时进度停滞/不显示完成）。
    // 全局轮询跨页面持续写 taskStore（storeTask 为响应式订阅），本 effect 在
    // progress/status 变化时回填结果、确保轮询运行、向导停在执行页。
    useEffect(() => {
      if (!taskId || !storeTask) return
      if (viewedTaskIdRef.current === taskId) return
      const st = storeTask.status
      const progress = storeTask.progress ?? 0

      const cur = result as TACResultData | null
      if (st === 'completed' && storeTask.result) {
        setResult(storeTask.result as TACResultData)
      } else if (st === 'failed') {
        if (!(cur?.taskId === taskId && (cur.status === 'failed' || cur.status === 'completed'))) {
          setResult({
            taskId, status: 'failed' as const, progress,
            totalCells: 0, matchedCells: 0, unmatchedCells: 0,
            mismatchedCells: 0, mismatchedRate: 0, results: [],
            startTime: new Date(storeTask.startTime || Date.now()).toISOString(),
          })
        }
      } else if (st === 'running') {
        setWizardStep('executing')
        if (cur?.taskId === taskId && (cur.status === 'processing' || cur.status === 'pending')) {
          if (cur.progress !== progress) {
            setResult({ ...cur, status: 'processing' as const, progress })
          }
        } else if (!(cur?.taskId === taskId && cur.status === 'completed')) {
          // remount 后本地无处理中状态：从 store 水合（不覆盖已完成结果）
          setResult({
            taskId, status: 'processing' as const, progress,
            totalCells: 0, matchedCells: 0, unmatchedCells: 0,
            mismatchedCells: 0, mismatchedRate: 0, results: [],
            startTime: new Date(storeTask.startTime || Date.now()).toISOString(),
          })
        }
        if (!isGlobalPollingActive('tac_planning')) startGlobalPolling('tac_planning')
      }
      // 全局轮询在任务完成/失败时由 store 自行停止，页面不停止它
    }, [taskId, storeTask, result, setResult, setWizardStep, isGlobalPollingActive, startGlobalPolling])

    // 监听任务完成/失败，自动推进向导步骤
    useEffect(() => {
        if (wizardStep === 'executing') {
            if (taskResult?.status === 'completed') { setWizardStep('completed'); setError(null) }
            else if (taskResult?.status === 'failed') { setWizardStep('cells_selected') }
        }
    }, [taskResult?.status, wizardStep])

    // === 向导步骤处理函数 ===
    const validateTaskName = (name: string): string | null => {
        if (!name.trim()) return '请输入任务名称'
        if (name.length > 25) return '任务名称不能超过25个字符'
        return null
    }

    const handleTaskNameChange = (value: string) => {
        if (value.length > 25) return
        setTaskName(value)
        setTaskNameError(null)
    }

    const handleCancel = () => {
        setWizardStep('idle'); setTaskName(''); setTaskNameError(null); setNextTaskError(null)
        setSelectedCellIds(new Set()); setError(null)
        setConfig({ ...config, networkType: 'LTE' }); clearTAC()
    }

    // ===== 上一步逻辑 =====
    const handleBack = useCallback(() => {
      if (wizardStep === 'task_created') {
        setWizardStep('idle'); setTaskName(''); setTaskNameError(null); setError(null)
      } else if (wizardStep === 'params_set') {
        setWizardStep('task_created'); setNextTaskError(null); setError(null)
      } else if (wizardStep === 'cells_selected') {
        setWizardStep('params_set'); setSelectedCellIds(new Set()); setError(null)
      }
    }, [wizardStep])

    // ===== 统一的"下一步"逻辑 =====
    const handleNext = useCallback(() => {
      if (wizardStep === 'idle') {
        const nameError = validateTaskName(taskName)
        if (nameError) { setTaskNameError(nameError); return }
        setTaskNameError(null); setWizardStep('params_set'); setError(null)
      } else if (wizardStep === 'task_created') {
        if (!config?.networkType) { setNextTaskError(t('tacPlanning.selectNetworkType') || '请选择网络类型'); return }
        const nameError = validateTaskName(taskName)
        if (nameError) { setTaskNameError(nameError); return }
        setNextTaskError(null); setTaskNameError(null); setWizardStep('params_set'); setError(null)
      } else if (wizardStep === 'params_set') {
        setNextTaskError(null); setWizardStep('cells_selected'); setSelectedCellIds(new Set()); setError(null)
      } else if (wizardStep === 'cells_selected') {
        if (selectedCellIds.size === 0) {
          setError(t('tacPlanning.noCellsSelected') || '请在小区选择列表中至少选择一个小区后再执行TAC规划')
          return
        }
        handleExecute()
      } else if (wizardStep === 'completed') {
        setActiveLeftTab('planning-result')
      }
    }, [wizardStep, taskName, config, selectedCellIds, t])

    const handleNewTask = () => { setWizardStep('task_created'); setTaskNameError(null); setError(null) }

    const handleParamsSetup = () => {
        if (!config?.networkType) { setNextTaskError(t('tacPlanning.selectNetworkType') || '请选择网络类型'); return }
        const nameError = validateTaskName(taskName)
        if (nameError) { setTaskNameError(nameError); return }
        setNextTaskError(null); setTaskNameError(null); setWizardStep('params_set'); setError(null)
    }

    const handleSelectCells = () => {
        setNextTaskError(null); setWizardStep('cells_selected'); setSelectedCellIds(new Set()); setError(null)
    }

    const handleExecute = async () => {
        if (!config?.networkType) {
            setError(t('tacPlanning.selectNetworkType') || '请选择网络类型')
            return
        }

        if (selectedCellIds.size === 0) {
            setError(t('tacPlanning.noCellsSelected') || '请在小区选择列表中至少选择一个小区后再执行TAC规划')
            return
        }

        // 工参数据不全（缺经纬度/缺基站ID/小区ID）的小区不阻断执行，由后端跳过并在结果中回传提示
        setLoading(true)
        setError(null)
        setResult(null)
        clearTAC()
        setWizardStep('executing')
        errorCountRef.current = 0

        try {
            // 检查全量工参文件是否存在
            try {
                const listResponse = await dataApi.list(1, 100, true)
                if (listResponse.success && listResponse.data) {
                    const dataItems = listResponse.data

                    // 检查全量工参文件（按后端 fileType 标识，不按文件名前缀）
                    const fullParamsFile = dataItems.find(item =>
                        item.type === 'excel' &&
                        item.status === 'ready' &&
                        item.fileType === 'full_params'
                    )
                    if (!fullParamsFile) {
                        setError(
                            (t('tacPlanning.missingDataFiles') || '请先导入以下数据文件：') +
                            '\n' + (t('tacPlanning.fullParamsFile') || '全量工参(ProjectParameter)')
                        )
                        setLoading(false)
                        setWizardStep('cells_selected')
                        return
                    }

                    // 检查TAC图层文件
                    const tacFileName = config.networkType === 'LTE' ? '4G_TAC.TAB' : '5G_TAC.TAB'
                    const tacLayerFile = dataItems.find(item =>
                        item.type === 'map' && (
                            item.name.toLowerCase().includes('4g_tac') ||
                            item.name.toLowerCase().includes('5g_tac') ||
                            item.name.toLowerCase().includes('tac')
                        )
                    )
                    if (!tacLayerFile) {
                        setError(
                            (t('tacPlanning.missingDataFiles') || '请先导入以下数据文件：') +
                            '\n' + (t('tacPlanning.tacLayerFile') || `TAC图层(${tacFileName})`)
                        )
                        setLoading(false)
                        setWizardStep('cells_selected')
                        return
                    }
                }
            } catch (listErr) {
                console.warn('检查数据文件列表失败，将继续尝试规划:', listErr)
            }

            const fullTaskName = generateFullTaskName(taskName)
            const planConfig = {
                taskName: fullTaskName,
                ...config!,
                selectedCellIds: Array.from(selectedCellIds)
            }
            const response = await tacPlanningApi.plan(planConfig)
            if (response.success && response.data) {
                const newTaskId = response.data.taskId
                setTaskId(newTaskId)
                setActiveTaskId('tac_planning', newTaskId)
                startTask(newTaskId, 'tac_planning', 'TAC规划开始', fullTaskName, user?.username)

                const progressResponse = await tacPlanningApi.getProgress(newTaskId)
                if (progressResponse.success && progressResponse.data) {
                    setResult(progressResponse.data)
                }
            } else {
                setError(response.message || (t('tacPlanning.startFailed') || '启动TAC规划任务失败'))
                setWizardStep('cells_selected')
            }
        } catch (err: any) {
            setError(err.message || (t('tacPlanning.startFailed') || '启动TAC规划任务失败'))
            setWizardStep('cells_selected')
        } finally {
            setLoading(false)
        }
    }

    const handleExport = async (format: 'xlsx' | 'csv' = 'xlsx') => {
        if (!taskId || exportState !== 'idle') return
        setError(null)
        setExportState('exporting')
        try {
            const blob = await tacPlanningApi.export(taskId, format)
            const url = window.URL.createObjectURL(blob)
            const link = document.createElement('a')
            link.href = url

            const networkType = taskResult?.networkType || config?.networkType || 'LTE'
            const currentTime = new Date()
            const year = currentTime.getFullYear()
            const month = String(currentTime.getMonth() + 1).padStart(2, '0')
            const day = String(currentTime.getDate()).padStart(2, '0')
            const hours = String(currentTime.getHours()).padStart(2, '0')
            const minutes = String(currentTime.getMinutes()).padStart(2, '0')
            const seconds = String(currentTime.getSeconds()).padStart(2, '0')
            const timestamp = `${year}${month}${day}${hours}${minutes}${seconds}`

            const filename = `TAC规划结果_${networkType}_${timestamp}.${format}`
            link.download = filename
            document.body.appendChild(link)
            link.click()

            setTimeout(() => {
                document.body.removeChild(link)
                window.URL.revokeObjectURL(url)
            }, 100)

            setResult((prev: TACResultData | null) => prev ? { ...prev, exportPath: filename } : null)
            setExportState('success')
            setTimeout(() => setExportState('idle'), 2000)
        } catch (err: any) {
            setExportState('idle')
            setError((t('tacPlanning.exportFailed') || '导出失败:') + (err.message || (t('tacPlanning.unknownError') || '未知错误')))
        }
    }

    // 从历史任务查看 - 跳转到结果页
    const handleViewTask = async (task: any) => {
        try {
            // 从 taskStore 或后端恢复应用状态（跨页面同步）
            const storeTask = useTaskStore.getState().tasks[task.id]
            const isApplied = storeTask?.isApplied || task?.isApplied || false
            if (isApplied) {
                setApplySuccess(true)
            } else {
                setApplySuccess(false)
            }

            const response = await tacPlanningApi.getResult(task.id)
            if (response?.success && response?.data) {
                const resultData = response.data as TACResultData
                viewedTaskIdRef.current = task.id // 必须在 setTaskId 之前设置！
                setResult(resultData)
                setTaskId(task.id)
                setActiveLeftTab('planning-result')
            }
        } catch (err: any) {
            console.error('加载TAC规划结果失败:', err)
            setError('加载规划结果失败: ' + (err.message || '未知错误'))
        }
    }

    // 搜索功能状态
    const [searchEnabled, setSearchEnabled] = useState(false)
    const [searchFilters, setSearchFilters] = useState({
        siteId: '',
        siteName: '',
        sectorId: '',
        sectorName: '',
        longitude: '',
        latitude: '',
        tac: '',
        status: ''
    })
    const [filteredResults, setFilteredResults] = useState<any[]>([])

    // 列宽状态
    const [columnWidths, setColumnWidths] = useState<Record<string, number>>(
        Object.fromEntries(COLUMNS.map(col => [col.key, col.defaultWidth]))
    )

    // 列宽拖拽状态
    const [resizingColumn, setResizingColumn] = useState<string | null>(null)
    const resizingStartX = useRef<number>(0)
    const resizingStartWidth = useRef<number>(0)

    // 处理列宽拖拽开始
    const handleResizeStart = useCallback((columnKey: string, startX: number) => {
        setResizingColumn(columnKey)
        resizingStartX.current = startX
        resizingStartWidth.current = columnWidths[columnKey]
        document.body.classList.add('resizing-column')
    }, [columnWidths])

    // 处理列宽拖拽中
    const handleResizeMove = useCallback((clientX: number) => {
        if (resizingColumn) {
            const deltaX = clientX - resizingStartX.current
            const newWidth = Math.max(50, resizingStartWidth.current + deltaX) // 最小宽度50px
            setColumnWidths(prev => ({
                ...prev,
                [resizingColumn]: newWidth
            }))
        }
    }, [resizingColumn])

    // 处理列宽拖拽结束
    const handleResizeEnd = useCallback(() => {
        setResizingColumn(null)
        document.body.classList.remove('resizing-column')
    }, [])

    // 全局鼠标事件监听
    useEffect(() => {
        if (resizingColumn) {
            const handleMouseMove = (e: MouseEvent) => {
                handleResizeMove(e.clientX)
            }
            const handleMouseUp = () => {
                handleResizeEnd()
            }
            document.addEventListener('mousemove', handleMouseMove)
            document.addEventListener('mouseup', handleMouseUp)
            return () => {
                document.removeEventListener('mousemove', handleMouseMove)
                document.removeEventListener('mouseup', handleMouseUp)
            }
        }
    }, [resizingColumn, handleResizeMove, handleResizeEnd])

    // 处理搜索过滤
    useEffect(() => {
        if (taskResult?.status === 'completed' && taskResult.results) {
            if (searchEnabled) {
                const filtered = taskResult.results.filter(cell => {
                    return (
                        String(cell.siteId || '').toLowerCase().includes(searchFilters.siteId.toLowerCase()) &&
                        String(cell.siteName || '').toLowerCase().includes(searchFilters.siteName.toLowerCase()) &&
                        String(cell.sectorId || '').toLowerCase().includes(searchFilters.sectorId.toLowerCase()) &&
                        String(cell.sectorName || '').toLowerCase().includes(searchFilters.sectorName.toLowerCase()) &&
                        String(cell.longitude?.toString() || '').includes(searchFilters.longitude) &&
                        String(cell.latitude?.toString() || '').includes(searchFilters.latitude) &&
                        String(cell.tac || '').toLowerCase().includes(searchFilters.tac.toLowerCase()) &&
                        (searchFilters.status === '' || String(cell.matched) === searchFilters.status)
                    )
                })
                setFilteredResults(filtered)
            } else {
                setFilteredResults(taskResult.results)
            }
        }
    }, [taskResult, searchEnabled, searchFilters])

    // 处理搜索输入变化
    const handleSearchChange = (field: string, value: string) => {
        setSearchFilters(prev => ({
            ...prev,
            [field]: value
        }))
    }

    // 虚拟滚动状态
    const [scrollTop, setScrollTop] = useState(0)
    const tableContainerRef = useRef<HTMLDivElement>(null)

    // 计算虚拟滚动的可见数据
    const virtualData = useMemo(() => {
        const startIndex = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - BUFFER_COUNT)
        const endIndex = Math.min(
            filteredResults.length,
            Math.ceil((scrollTop + VISIBLE_COUNT * ITEM_HEIGHT) / ITEM_HEIGHT) + BUFFER_COUNT
        )
        return {
            startIndex,
            endIndex,
            visibleData: filteredResults.slice(startIndex, endIndex),
            totalHeight: filteredResults.length * ITEM_HEIGHT,
            offsetY: startIndex * ITEM_HEIGHT
        }
    }, [scrollTop, filteredResults])

    // 处理滚动事件
    const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
        setScrollTop(e.currentTarget.scrollTop)
    }, [])

    // 重置滚动位置当过滤结果变化时
    useEffect(() => {
        setScrollTop(0)
        if (tableContainerRef.current) {
            tableContainerRef.current.scrollTop = 0
        }
    }, [filteredResults])

    // 加载小区列表数据（根据当前的网络类型）
    const loadCellList = useCallback(async () => {
        setCellListLoading(true)
        try {
            const data = await getCellList()
            setCellListData({
                lte: data.lte || [],
                nr: data.nr || []
            })
        } catch (err) {
            console.error('[TACPlanningPage] 加载小区列表失败:', err)
        } finally {
            setCellListLoading(false)
            // 🔥 首次加载完成，关闭页面加载动画
            if (pageLoadingRef.current) {
                pageLoadingRef.current = false
                setPageLoading(false)
            }
        }
    }, [])

    // 初始加载小区列表
    useEffect(() => {
        loadCellList()
    }, [loadCellList])

    // 监听数据刷新事件（当在其他页面上传新工参时）
    useEffect(() => {
        const handleDataRefresh = () => {
            console.log('[TACPlanningPage] 收到数据刷新事件，正在清除缓存并重载小区列表...')
            clearCellListCache()
            loadCellList()
        }
        window.addEventListener(DATA_REFRESH_EVENT, handleDataRefresh)
        return () => window.removeEventListener(DATA_REFRESH_EVENT, handleDataRefresh)
    }, [loadCellList])

    // 切换单个小区选中状态
    const toggleCellSelection = (cellId: string) => {
        setSelectedCellIds(prev => {
            const next = new Set(prev)
            if (next.has(cellId)) {
                next.delete(cellId)
            } else {
                next.add(cellId)
            }
            return next
        })
    }

    // 全选/取消全选当前搜索过滤后的小区
    const toggleSelectAll = (filteredIds: string[]) => {
        const allIds = filteredIds
        const allSelected = allIds.length > 0 && allIds.every(id => selectedCellIds.has(id))
        if (allSelected) {
            setSelectedCellIds(prev => {
                const next = new Set(prev)
                allIds.forEach(id => next.delete(id))
                return next
            })
        } else {
            setSelectedCellIds(prev => {
                const next = new Set(prev)
                allIds.forEach(id => next.add(id))
                return next
            })
        }
    }

    // 清空所有选中
    const clearSelections = () => {
        setSelectedCellIds(new Set())
    }

    // 上传待规划小区文件
    const handleUploadCellFile = () => {
        cellFileInputRef.current?.click()
    }

    const handleCellFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0]
        if (!file) return

        if (!file.name.toLowerCase().startsWith('cell-tree')) {
            setError(t('tacPlanning.cellFilePrefixError') || '文件名必须以"cell-tree"开头')
            e.target.value = ''
            return
        }

        setCellFileUploading(true)
        setError(null)
        try {
            // 1. 本地解析文件，提取小区ID
            const extractedIds = await extractCellIdsFromFile(file)
            if (extractedIds.length === 0) {
                setError(t('tacPlanning.noCellIdsExtracted') || '未能从文件中提取到小区ID，请检查文件格式')
                return
            }

            // 2. 获取并刷新小区选择列表（匹配优先于上传）
            clearCellListCache()
            setCellListLoading(true)
            const data = await getCellList()
            setCellListData({ lte: data.lte || [], nr: data.nr || [] })
            setCellListLoading(false)

            // 3. 匹配小区ID并自动勾选
            const allAvailableIds = [...data.lte, ...data.nr].map(item => item.id)
            const matchedIds = matchCellIds(extractedIds, allAvailableIds)

            if (matchedIds.length > 0) {
                setSelectedCellIds(new Set(matchedIds))
            } else {
                setError(t('tacPlanning.noMatchingCells') || '未匹配到任何小区，请检查文件内容与当前工参数据是否一致')
            }
        } catch (err: any) {
            console.error('[TACPlanningPage] 处理待规划小区文件失败:', err)
            setError(err.message || (t('tacPlanning.cellFileUploadFailed') || '待规划小区文件处理失败'))
        } finally {
            setCellFileUploading(false)
            e.target.value = ''
        }
    }

    // 下载待规划小区模板（根据当前网络类型动态生成）
    const handleDownloadCellTemplate = () => {
        try {
            const networkType = (config?.networkType || 'LTE') as 'LTE' | 'NR'
            downloadCellTreeTemplate(networkType)
        } catch (err: any) {
            console.error('[TACPlanningPage] 下载模板失败:', err)
            alert(`${t('data.downloadTemplateFailed') || '下载模板失败'}: ${err.message || ''}`)
        }
    }

    const isRunning = loading || taskResult?.status === 'processing'

    return (
        <div className="h-full flex flex-col p-4 min-h-0 relative">
            {/* 🔥 页面加载动画 */}
            {pageLoading && (
                <div className="absolute inset-0 flex items-center justify-center bg-background/60 z-50 rounded-xl">
                    <div className="flex flex-col items-center gap-3">
                        <Loader2 size={36} className="animate-spin text-primary" />
                        <span className="text-sm text-muted-foreground">{t('common.loading') || '加载中...'}</span>
                    </div>
                </div>
            )}

            <h1 className="text-base font-bold mb-4 shrink-0 flex items-center gap-2">
              <MapPin size={20} className="text-primary" />
              {t('tacPlanning.title') || 'TAC规划'}
            </h1>

            {error && (
                <div className="mb-3 p-2.5 bg-red-500/10 border border-red-500/20 rounded-lg flex items-start gap-2 shrink-0">
                    <AlertCircle size={16} className="text-red-500 flex-shrink-0 mt-0.5" />
                    <div className="flex-1">
                        <p className="text-red-500 font-medium text-xs mb-0.5">{t('tacPlanning.failed') || '规划失败'}</p>
                        <p className="text-red-600 text-xs">{error}</p>
                    </div>
                </div>
            )}

            {/* 工参数据不全被跳过的小区提示（非阻断） */}
            {taskResult?.skippedCells && taskResult.skippedCells.length > 0 && (
                <SkippedCellsNotice
                    group="tacPlanning"
                    skipped={taskResult.skippedCells}
                    skippedCount={taskResult.skippedCount}
                    checkedCount={taskResult.totalCells || 0}
                />
            )}

            {/* 小区选择与结果面板（页签切换） */}
            <div className="bg-card p-4 rounded-lg border border-border flex-1 min-h-0 flex flex-col overflow-hidden">
                {/* 页签切换栏 */}
                <div className="flex items-center gap-1 mb-3 border-b border-border shrink-0">
                    {/* 历史任务 tab */}
                    <button
                        onClick={() => !isRunning && setActiveLeftTab('history')}
                        className={activeLeftTab === 'history' ? btn.activeTab : btn.ghost}
                        disabled={isRunning}
                    >
                        {t('common.historyTask') || '历史任务'}
                        <span className={btn.badgeCount}>{tacPlanningHistoryCount}</span>
                    </button>

                    {/* 新建任务 tab */}
                    <button
                        onClick={() => !isRunning && setActiveLeftTab('task-config')}
                        className={activeLeftTab === 'task-config' ? btn.activeTab : btn.ghost}
                        disabled={isRunning}
                    >
                        {t('common.newTask') || '新建任务'}
                    </button>

                    {/* 规划结果 tab */}
                    <button
                        onClick={() => setActiveLeftTab('planning-result')}
                        className={activeLeftTab === 'planning-result' ? btn.activeTab : btn.ghost}
                    >
                        {t('tacPlanning.result') || '结果'}
                        {taskResult?.status === 'completed' && (
                            <span className={btn.badgeSuccess}>✓</span>
                        )}
                        {taskResult?.status === 'failed' && (
                            <span className={btn.badgeError}>!</span>
                        )}
                        {taskResult?.status === 'processing' && (
                            <span className="ml-2 inline-flex items-center">
                                <Loader2 size={12} className="animate-spin text-primary" />
                            </span>
                        )}
                    </button>
                    {/* 历史任务操作：仅「历史任务」页签显示（刷新 / 全选 / 应用 / 删除） */}
                    {activeLeftTab === 'history' && (
                        <HistoryTabActions
                            selectedCount={selectedCount}
                            unappliedCount={unappliedCount}
                            applying={batchApplying}
                            deleting={batchDeleting}
                        />
                    )}
                </div>

                {/* 页签内容 */}
                <div className="flex-1 min-h-0 overflow-hidden">
                    {activeLeftTab === 'task-config' && (
                        <div className="flex flex-col h-full overflow-hidden">
                        {/* 步骤指示器（执行步骤显示进度百分比） */}
                        <StepIndicator
                            currentStep={
                                wizardStep === 'idle' || wizardStep === 'task_created' ? 0
                                : wizardStep === 'params_set' ? 1
                                : wizardStep === 'cells_selected' ? 2
                                : wizardStep === 'executing' ? 3
                                : 4
                            }
                            executingProgress={wizardStep === 'executing' ? (taskResult?.progress ?? 0) : undefined}
                        />
                        {/* 每步仅渲染当前操作卡片，居中显示 */}
                        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center pt-6">
                            <div className="w-full flex flex-col min-h-0">
                                {/* 步骤1：任务名称卡片 */}
                                {(wizardStep === 'idle' || wizardStep === 'task_created') && (
                                <div className="bg-card border border-border rounded-xl p-6 w-full">
                                    {nextTaskError && (
                                        <div className="mb-4 p-3 bg-red-500/10 border border-red-500/20 rounded-lg flex items-center gap-3 text-red-400">
                                            <AlertCircle size={18} />
                                            <span className="text-sm">{nextTaskError}</span>
                                            <button onClick={() => setNextTaskError(null)} className="ml-auto text-sm underline">{t('tacPlanning.close') || '关闭'}</button>
                                        </div>
                                    )}
                                    {/* 任务名称 */}
                                    <div>
                                        <label className="block text-sm font-semibold mb-2">{t('common.taskName') || '任务名称'}</label>
                                        <input
                                            type="text" value={taskName}
                                            onChange={(e) => handleTaskNameChange(e.target.value)}
                                            disabled={wizardStep !== 'idle' && wizardStep !== 'task_created'}
                                            placeholder={t('common.taskNamePlaceholder') || '请输入任务名称'}
                                            maxLength={25}
                                            className={`w-full px-3 py-2 text-sm bg-background border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60 disabled:cursor-not-allowed ${taskNameError ? 'border-red-400 focus:ring-red-400' : wizardStep === 'task_created' && !taskName.trim() ? 'input-pulse' : 'border-border'}`}
                                        />
                                        {taskNameError && <p className="mt-1 text-xs text-red-500">{taskNameError}</p>}
                                        <p className="mt-1 text-xs text-muted-foreground">{taskName.length}/25</p>
                                    </div>
                                </div>
                                )}

                                {/* 步骤2：规划参数卡片 */}
                                {wizardStep === 'params_set' && (
                                <div className="bg-card border border-border rounded-xl p-6 w-full">
                                    <h3 className="text-sm font-semibold mb-4">{t('tacPlanning.planningParams') || '规划参数'}</h3>
                                    {/* TAC规划参数 */}
                                    <div className="space-y-4">
                                        <div>
                                            <label className="block text-xs font-medium mb-1">{t('tacPlanning.networkType') || '网络类型'}</label>
                                            <div className="flex gap-4">
                                                <label className="flex items-center gap-2 text-sm cursor-pointer">
                                                    <input type="radio" name="tacPlanNetworkType" value="LTE" checked={config?.networkType === 'LTE'} onChange={() => setConfig({ ...config, networkType: 'LTE' })} disabled={wizardStep !== 'params_set'} className="w-4 h-4 disabled:opacity-60" />LTE
                                                </label>
                                                <label className="flex items-center gap-2 text-sm cursor-pointer">
                                                    <input type="radio" name="tacPlanNetworkType" value="NR" checked={config?.networkType === 'NR'} onChange={() => setConfig({ ...config, networkType: 'NR' })} disabled={wizardStep !== 'params_set'} className="w-4 h-4 disabled:opacity-60" />NR
                                                </label>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                                )}

                                {/* 步骤3：小区选择卡片（含执行中/完成前展示） */}
                                {(wizardStep === 'cells_selected' || wizardStep === 'executing' || wizardStep === 'completed') && (
                                <div className="bg-card border border-border rounded-xl p-6 w-full h-[70vh] min-h-[420px] flex flex-col">
                                    <h3 className="text-sm font-semibold mb-4 shrink-0">{t('pci.cellSelection') || '小区选择'}</h3>
                                    <input type="file" ref={cellFileInputRef} onChange={handleCellFileChange} accept=".xlsx,.xls" className="hidden" />
                                    <div className="flex-1 min-h-0 flex flex-col">
                                    <CellSelectionTable
                                        sectors={(() => { const networkType = (config?.networkType || 'LTE') as 'LTE' | 'NR'; return networkType === 'LTE' ? cellListData.lte : cellListData.nr })()}
                                        selectedCellIds={selectedCellIds}
                                        onToggleCell={wizardStep === 'cells_selected' && !isRunning ? toggleCellSelection : () => {}}
                                        onSelectAll={wizardStep === 'cells_selected' && !isRunning ? toggleSelectAll : () => {}}
                                        onClearSelections={wizardStep === 'cells_selected' && !isRunning ? clearSelections : () => {}}
                                        selectedCountText={(t('tacPlanning.selectedCount') || '已选中 {{count}} 个小区').replace('{{count}}', String(selectedCellIds.size))}
                                        loading={cellListLoading}
                                        onUploadCellFile={wizardStep === 'cells_selected' ? handleUploadCellFile : undefined}
                                        onDownloadCellTemplate={wizardStep === 'cells_selected' ? handleDownloadCellTemplate : undefined}
                                        uploading={cellFileUploading}
                                        disabled={wizardStep !== 'cells_selected' || isRunning}
                                        showFullParamColumns
                                        enableColumnSearch
                                        columnLabels={{ search: t('common.search') || '搜索', siteId: t('tacPlanning.siteId') || '基站ID', cellId: t('tacPlanning.cellId') || '小区ID', cellName: t('tacPlanning.cellName') || '小区名称', cellFreq: t('tacPlanning.cellFreq') || '频点', cellPci: t('tacPlanning.cellPci') || 'PCI', operator: t('common.operator') || '运营商', district: t('common.district') || '区县', vendor: t('common.vendor') || '厂家', cellLng: t('tacPlanning.cellLng') || '经度', cellLat: t('tacPlanning.cellLat') || '纬度', selectAll: t('tacPlanning.selectAll') || '全选', clearSelections: t('tacPlanning.clearSelections') || '清空选择', uploadCellFile: t('tacPlanning.uploadCellFile') || '上传待规划小区文件', downloadCellTemplate: t('tacPlanning.downloadCellTemplate') || '下载待规划小区模板' }}
                                    />
                                    </div>
                                </div>
                                )}
                            </div>
                        </div>

                        {/* === 向导流程底部导航 === */}
                        <WizardFooter
                            currentStep={
                                wizardStep === 'idle' || wizardStep === 'task_created' ? 0
                                : wizardStep === 'params_set' ? 1
                                : wizardStep === 'cells_selected' ? 2
                                : wizardStep === 'executing' ? 3
                                : 4
                            }
                            isExecuting={loading || isRunning}
                            canProceed={
                                wizardStep === 'idle' ? taskName.trim().length > 0
                                : wizardStep === 'task_created' ? taskName.trim().length > 0
                                : wizardStep === 'params_set' ? true
                                : wizardStep === 'cells_selected' ? selectedCellIds.size > 0
                                : wizardStep === 'completed' ? true
                                : false
                            }
                            onNext={handleNext}
                            onCancel={handleCancel}
                            onBack={handleBack}
                            isTaskNameStep={wizardStep === 'task_created'}
                        />
                      </div>
                    )}

                    {activeLeftTab === 'history' && (
                        /* 历史任务面板 */
                        <div className="flex flex-col h-full overflow-hidden">
                            <HistoryTable
                                taskType="tac_planning"
                                typeLabel="TAC规划"
                                onSelectTask={(task) => {
                                    if (task.result) {
                                        const resultData = task.result as TACResultData
                                        setResult(resultData)
                                        setTaskId(task.id)
                                        setActiveLeftTab('planning-result')
                                    }
                                }}
                                onViewTask={handleViewTask}
                                getCellCount={getCellCount}
                                onApplyTask={handleApplyTask}
                                onBatchApplyTasks={handleBatchApplyTasks}
                                onSelectedChange={(counts) => {
                                    setSelectedCount(counts.total)
                                    setUnappliedCount(counts.unappliable)
                                }}
                                onBatchStatusChange={(applying, deleting) => {
                                    setBatchApplying(applying)
                                    setBatchDeleting(deleting)
                                }}
                            />
                        </div>
                    )}

                    {activeLeftTab === 'planning-result' && (
                        <>
                        {resultLoading ? (
                            <LoadingSpinner variant="spinner" text={t('common.loadingResult') || '正在加载规划结果...'} />
                        ) : (

                        /* 规划结果面板 */
                        <div className="flex flex-col h-full min-h-0 overflow-hidden">
                            {taskResult ? (
                                <>
                                    {/* 标题行 + 统计卡片 + 进度条 */}
                                    <div className="mb-3 shrink-0">
                                        <div className="flex items-center justify-between gap-4 mb-3 flex-wrap">
                                            <div className="flex items-center gap-2">
                                                {taskResult.status === 'completed' ? (
                                                    <CheckCircle2 size={18} className="text-primary" />
                                                ) : taskResult.status === 'failed' ? (
                                                    <AlertCircle size={18} className="text-destructive" />
                                                ) : (
                                                    <Loader2 size={18} className="animate-spin text-primary" />
                                                )}
                                                <div className="flex items-center gap-1 px-2 py-1.5 bg-muted/50 rounded-lg">
                                                    <span className="text-xs text-muted-foreground">{t('tacPlanning.total') || '总'}</span>
                                                    <span className="text-xs font-bold">{taskResult.totalCells || 0}</span>
                                                </div>
                                                <div className="flex items-center gap-1 px-2 py-1.5 bg-primary/10 border border-primary/20 rounded-lg">
                                                    <span className="text-xs text-primary">{t('tacPlanning.success') || '成功'}</span>
                                                    <span className="text-xs font-bold text-primary">{taskResult.matchedCells || 0}</span>
                                                </div>
                                                <div className="flex items-center gap-1 px-2 py-1.5 bg-primary/10 border border-primary/20 rounded-lg">
                                                    <span className="text-xs text-primary">{t('tacPlanning.matchRate') || '匹配率'}</span>
                                                    <span className="text-xs font-bold text-primary">
                                                        {taskResult.totalCells > 0 ? ((taskResult.matchedCells / taskResult.totalCells) * 100).toFixed(1) : 0}%
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2">
                                            {taskResult.status === 'completed' && taskResult.results && (
                                                <button
                                                    onClick={() => {
                                                        if (searchEnabled) {
                                                            setSearchFilters({
                                                                siteId: '', siteName: '', sectorId: '', sectorName: '',
                                                                longitude: '', latitude: '', tac: '', status: ''
                                                            })
                                                            setFilteredResults([])
                                                        }
                                                        setSearchEnabled(!searchEnabled)
                                                    }}
                                                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-colors text-xs ${
                                                        searchEnabled
                                                            ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                                                            : 'bg-card border border-border hover:bg-muted/80'
                                                    }`}
                                                >
                                                    <Search size={12} />
                                                    {t('tacPlanning.search') || '搜索'}
                                                </button>
                                            )}
                                            {taskResult.status === 'completed' && (
                                                <button
                                                    onClick={async () => {
                                                        if (!window.confirm(t('tacPlanning.applyConfirm') || '规划结果将应用到工参')) return
                                                        const applyTaskId = taskId
                                                        if (!applyTaskId) return
                                                        setApplyingToParams(true)
                                                        setApplySuccess(false)
                                                        try {
                                                            const response = await tacPlanningApi.applyToParams(applyTaskId)
                                                            const atId = response?.data?.taskId
                                                            if (!atId) throw new Error('应用失败')
                                                            // Phase 1 可能已内联返回
                                                            if (response?.data?.result?.updatedCount !== undefined) {
                                                                await mapDataService.clearCache()
                                                                bumpDataVersion()
                                                                try {
                                                                    await tacPlanningApi.markApplied(applyTaskId)
                                                                } catch (e: any) {
                                                                    console.warn('[TACPlanningPage] 标记已应用失败:', e?.message)
                                                                }
                                                                useTaskStore.getState().markTaskApplied(applyTaskId)
                                                                // 刷新历史列表以同步所有页面的应用状态
                                                                syncHistoryFromBackend('tac_planning').catch(e =>
                                                                    console.warn('[TACPlanningPage] 同步历史失败:', e?.message)
                                                                )
                                                                setApplySuccess(true)
                                                                triggerDataRefresh()
                                                            } else {
                                                                // 短轮询进度
                                                                const startTime = Date.now()
                                                                const timeout = 60000
                                                                while (Date.now() - startTime < timeout) {
                                                                    await new Promise(r => setTimeout(r, 1000))
                                                                    try {
                                                                        const progress = await tacPlanningApi.getApplyProgress(atId)
                                                                        if (progress?.data?.status === 'completed') {
                                                                            await mapDataService.clearCache()
                                                                            bumpDataVersion()
                                                                            tacPlanningApi.markApplied(applyTaskId).catch(e =>
                                                                                console.warn('[TACPlanningPage] 标记已应用失败:', e?.message)
                                                                            )
                                                                            useTaskStore.getState().markTaskApplied(applyTaskId)
                                                                            // 刷新历史列表以同步所有页面的应用状态
                                                                            syncHistoryFromBackend('tac_planning').catch(e =>
                                                                                console.warn('[TACPlanningPage] 同步历史失败:', e?.message)
                                                                            )
                                                                            setApplySuccess(true)
                                                                            triggerDataRefresh()
                                                                            break
                                                                        }
                                                                        if (progress?.data?.status === 'failed') {
                                                                            throw new Error(progress?.data?.error || '应用失败')
                                                                        }
                                                                    } catch (pollErr: any) {
                                                                        if (pollErr?.code === 404) continue
                                                                        throw pollErr
                                                                    }
                                                                }
                                                            }
                                                        } catch (err: any) {
                                                            setError('应用到工参失败: ' + (err.message || '未知错误'))
                                                        } finally {
                                                            setApplyingToParams(false)
                                                        }
                                                    }}
                                                    disabled={applyingToParams || applySuccess}
                                                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all text-xs ${applySuccess ? 'bg-green-500/20 border border-green-500/50 text-green-600 cursor-default' : applyingToParams ? 'bg-primary/20 border border-primary/50 text-primary' : 'bg-card border border-border hover:bg-muted/80'} disabled:opacity-60`}
                                                >
                                                    {applyingToParams ? (
                                                        <><Loader2 size={16} className="animate-spin" /><span>{t('common.applying') || '应用中...'}</span></>
                                                    ) : applySuccess ? (
                                                        <><Check size={16} /><span>{t('common.applied') || '已应用'}</span></>
                                                    ) : (
                                                        <><Save size={16} /><span>{t('common.applyToParams') || '应用到工参'}</span></>
                                                    )}
                                                </button>
                                            )}
                                            {taskResult.status === 'completed' && (
                                                <button
                                                    onClick={() => handleExport('xlsx')}
                                                    disabled={exportState !== 'idle'}
                                                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-colors text-xs disabled:cursor-not-allowed ${
                                                        exportState === 'exporting'
                                                            ? 'bg-primary/10 text-primary border border-primary/30'
                                                            : exportState === 'success'
                                                                ? 'bg-green-500/10 text-green-600 border border-green-500/30'
                                                                : 'bg-card border border-border hover:bg-muted/80'
                                                    }`}
                                                >
                                                    {exportState === 'exporting'
                                                        ? <Loader2 size={12} className="animate-spin" />
                                                        : exportState === 'success'
                                                            ? <Check size={12} />
                                                            : <Download size={12} />}
                                                    <span>
                                                        {exportState === 'exporting'
                                                            ? (t('tacPlanning.exporting') || '导出中...')
                                                            : exportState === 'success'
                                                                ? (t('tacPlanning.exportSuccess') || '已导出')
                                                                : (t('tacPlanning.export') || '导出')}
                                                    </span>
                                                </button>
                                            )}
                                        </div>
                                        </div>

                                        {/* 进度条 */}
                                        {taskResult.status !== 'completed' && taskResult.status !== 'failed' && (
                                            <div className="mb-3">
                                                <div className="flex items-center justify-end mb-1.5 text-xs">
                                                    <span>{taskResult.progress}%</span>
                                                </div>
                                                <div className="w-full bg-muted rounded-full h-1.5">
                                                    <div
                                                        className="bg-primary h-1.5 rounded-full transition-all duration-300"
                                                        style={{ width: `${taskResult.progress}%` }}
                                                    />
                                                </div>
                                            </div>
                                        )}
                                    </div>

                                    {/* 任务错误信息 */}
                                    {taskResult.status === 'failed' && taskResult.error && (
                                        <div className="mb-3 p-3 bg-red-500/10 border border-red-500/20 rounded-lg flex items-start gap-2 shrink-0">
                                            <AlertCircle size={16} className="text-red-500 flex-shrink-0 mt-0.5" />
                                            <div className="flex-1">
                                                <p className="text-red-500 font-medium text-xs mb-0.5">{t('tacPlanning.failed') || '规划失败'}</p>
                                                <p className="text-red-600 text-xs">{taskResult.error}</p>
                                            </div>
                                        </div>
                                    )}

                                    {taskResult.status === 'completed' && taskResult.results ? (
                                        <div className="flex flex-col flex-1 min-h-0">
                                            <div
                                                ref={tableContainerRef}
                                                onScroll={handleScroll}
                                                className="overflow-x-auto overflow-y-auto bg-card border border-border rounded-lg flex-1 min-h-0"
                                            >
                                                <table className="w-full text-xs border-collapse table-fixed">
                                                    <thead className="sticky top-0 z-20 bg-background border-b border-border shadow-sm">
                                                        <tr>
                                                            {COLUMNS.map((column) => (
                                                                <th
                                                                    key={column.key}
                                                                    className="text-left p-2 font-medium bg-background z-20 relative group border-r border-border"
                                                                    style={{ width: `${columnWidths[column.key]}px`, minWidth: `${columnWidths[column.key]}px` }}
                                                                >
                                                                    <span className="block pr-3">{t(`tacPlanning.column.${column.key}`) || column.label}</span>
                                                                    {searchEnabled && column.key !== 'status' && (
                                                                        <input
                                                                            type="text"
                                                                            value={searchFilters[column.key as keyof typeof searchFilters]}
                                                                            onChange={(e) => handleSearchChange(column.key, e.target.value)}
                                                                            placeholder={t('tacPlanning.search') || '搜索'}
                                                                            className="mt-1 w-full p-1 border border-border rounded text-[10px] text-foreground bg-input placeholder:text-muted-foreground"
                                                                        />
                                                                    )}
                                                                    <div
                                                                        className={`table-resize-handle ${resizingColumn === column.key ? 'resizing' : ''}`}
                                                                        onMouseDown={(e) => {
                                                                            e.preventDefault()
                                                                            e.stopPropagation()
                                                                            handleResizeStart(column.key, e.clientX)
                                                                        }}
                                                                    >
                                                                        <GripVertical size={12} className="opacity-0 group-hover:opacity-40 text-muted-foreground absolute right-0.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                                                                    </div>
                                                                </th>
                                                            ))}
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        {filteredResults.length === 0 ? (
                                                            <tr>
                                                                <td colSpan={COLUMNS.length} className="px-3 py-8 text-center text-muted-foreground">
                                                                    {t('common.noMatchResult') || '暂无匹配结果'}
                                                                </td>
                                                            </tr>
                                                        ) : (
                                                            <tr style={{ height: `${virtualData.offsetY}px` }}>
                                                                <td colSpan={COLUMNS.length}></td>
                                                            </tr>
                                                        )}
                                                        {virtualData.visibleData.map((cell, index) => {
                                                            const actualIndex = virtualData.startIndex + index
                                                            return (
                                                                <tr
                                                                    key={`${cell.sectorId}-${actualIndex}`}
                                                                    className="border-b border-border hover:bg-muted/50"
                                                                    style={{ height: `${ITEM_HEIGHT}px` }}
                                                                >
                                                                    {COLUMNS.map((column) => {
                                                                        const width = columnWidths[column.key]
                                                                        const cellClassName = column.key === 'siteId' || column.key === 'sectorId' || column.key === 'longitude' || column.key === 'latitude' || column.key === 'tac'
                                                                            ? 'p-2 font-mono truncate border-r border-border'
                                                                            : column.key === 'status'
                                                                            ? 'p-2 border-r border-border'
                                                                            : 'p-2 truncate border-r border-border'

                                                                        const getCellContent = () => {
                                                                            switch (column.key) {
                                                                                case 'siteId':
                                                                                    return cell.siteId
                                                                                case 'siteName':
                                                                                    return cell.siteName
                                                                                case 'sectorId':
                                                                                    return cell.sectorId
                                                                                case 'sectorName':
                                                                                    return cell.sectorName
                                                                                case 'longitude':
                                                                                    return cell.longitude?.toFixed(6)
                                                                                case 'latitude':
                                                                                    return cell.latitude?.toFixed(6)
                                                                                case 'tac':
                                                                                    return cell.tac || '-'
                                                                                case 'status':
                                                                                    return cell.matched ? (
                                                                                        <span className="px-1.5 py-0.5 bg-green-500/10 text-green-600 rounded text-[10px]">{t('tacPlanning.completed') || '完成'}</span>
                                                                                    ) : (
                                                                                        <span className="px-1.5 py-0.5 bg-orange-500/10 text-orange-600 rounded text-[10px]">{t('tacPlanning.unmatched') || '未匹配'}</span>
                                                                                    )
                                                                                default:
                                                                                    return null
                                                                            }
                                                                        }

                                                                        return (
                                                                            <td
                                                                                key={column.key}
                                                                                className={cellClassName + (column.key === 'tac' ? ' text-primary font-bold' : '')}
                                                                                style={{ width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px` }}
                                                                            >
                                                                                {getCellContent()}
                                                                            </td>
                                                                        )
                                                                    })}
                                                                </tr>
                                                            )
                                                        })}
                                                        {filteredResults.length > 0 && (
                                                            <tr style={{ height: `${virtualData.totalHeight - virtualData.offsetY - virtualData.visibleData.length * ITEM_HEIGHT}px` }}>
                                                                <td colSpan={8}></td>
                                                            </tr>
                                                        )}
                                                    </tbody>
                                                </table>
                                            </div>
                                        </div>
                                    ) : taskResult.status === 'processing' || taskResult.status === 'pending' ? (
                                        <div className="flex-1 flex items-center justify-center text-muted-foreground flex-col">
                                            <Loader2 className="animate-spin mb-2" size={32} />
                                            <p className="text-xs">规划进行中，请稍候...</p>
                                        </div>
                                    ) : null}
                                </>
                            ) : (
                                <div className="flex-1 flex items-center justify-center text-muted-foreground flex-col">
                                    <List size={48} className="mb-4 opacity-30" />
                                    {wizardStep === 'idle' ? (
                                        <p>{t('common.configureFirst') || '请先点击"新建"按钮创建任务'}</p>
                                    ) : (
                                        <>
                                            <p>配置参数后点击「开始TAC规划」查看结果</p>
                                            <p className="text-xs mt-2">需要先导入「全量工参」、「待规划小区」和「TAC图层」文件</p>
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                        )}
                        </>
                    )}
                </div>
            </div>

    </div>
    )
}
