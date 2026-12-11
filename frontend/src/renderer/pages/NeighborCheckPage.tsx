import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Loader2, Network } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { neighborCheckApi } from '../services/api'
import { useNeighborCheckStore } from '../store/neighborCheckStore'
import { useTaskStore, type Task } from '../store/taskStore'
import { useAuthStore } from '../store/authStore'
import { btn } from '../utils/buttonStyles'
import { HistoryTable } from '../components/HistoryTable'
import { HistoryTabActions } from '../components/HistoryTabActions'
import { SkippedCellsNotice } from '../components/SkippedCellsNotice'
import { NeighborCheckWizard } from '../components/NeighborCheck/NeighborCheckWizard'
import { NeighborCheckResultPanel, totalRowCount, type NeighborCheckResultData } from '../components/NeighborCheck/NeighborCheckResultPanel'
import { CHECK_TYPES, type CheckTypeKey } from '../components/NeighborCheck/NeighborCheckResultTable'
import { generateFullTaskName } from '../utils/taskNameUtils'
import { useNeighborCheckCells } from '../hooks/useNeighborCheckCells'

/** 本地时间戳 yyyyMMddHHmmss（导出文件名用） */
const localTimestamp = (): string => {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

export function NeighborCheckPage() {
  const { t } = useTranslation()
  const user = useAuthStore((s) => s.user)
  const {
    wizardStep, setWizardStep, config, setConfig,
    activeLeftTab, setActiveLeftTab,
    taskName, setTaskName, resetConfig: storeResetConfig
  } = useNeighborCheckStore()

  const {
    activeTaskIds, setActiveTaskId, getLatestNeighborCheckTask, startTask,
    syncHistoryFromBackend, startGlobalPolling, isGlobalPollingActive
  } = useTaskStore()
  const neighborCheckHistoryCount = useTaskStore(s => s.historyCounts.neighbor_check)
  const activeStoreTask = useTaskStore((s: any) => (s.activeTaskIds.neighbor_check ? s.tasks[s.activeTaskIds.neighbor_check] : null))

  const [taskNameError, setTaskNameError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [resultLoading, setResultLoading] = useState(false)
  const [localTaskResult, setLocalTaskResult] = useState<NeighborCheckResultData | null>(null)
  const [selectedCount, setSelectedCount] = useState(0)
  const [activeCategory, setActiveCategory] = useState<CheckTypeKey>(CHECK_TYPES[0].key)
  const [exportState, setExportState] = useState<'idle' | 'exporting' | 'success'>('idle')
  const viewedTaskIdRef = useRef<string | null>(null)
  const isLoadingResultRef = useRef(false)
  const exportTimerRef = useRef<ReturnType<typeof setTimeout>>()

  // 小区列表加载、勾选与待核查文件导入
  const cells = useNeighborCheckCells(setError)

  const latestTask = getLatestNeighborCheckTask()
  const taskId = activeTaskIds.neighbor_check
  const taskResult = localTaskResult || (latestTask?.result as NeighborCheckResultData | null)

  useEffect(() => { syncHistoryFromBackend('neighbor_check').catch(() => {}) }, [syncHistoryFromBackend])

  // 挂载时恢复最近一次核查结果（与 PCI核查一致）
  useEffect(() => {
    if (viewedTaskIdRef.current && latestTask && viewedTaskIdRef.current !== latestTask.id) return
    if (latestTask?.result?.results) setLocalTaskResult(latestTask.result as NeighborCheckResultData)
  }, [latestTask])

  useEffect(() => () => { if (exportTimerRef.current) clearTimeout(exportTimerRef.current) }, [])

  // 结果页自动加载最新任务（历史列表只有摘要时按需取完整结果）
  useEffect(() => {
    if (activeLeftTab !== 'planning-result') {
      viewedTaskIdRef.current = null
      return
    }
    if (viewedTaskIdRef.current) return
    isLoadingResultRef.current = true
    if (!taskResult) setResultLoading(true)

    const loadLatest = async () => {
      await syncHistoryFromBackend('neighbor_check')
      if (!isLoadingResultRef.current) return
      const latest = getLatestNeighborCheckTask()
      if (!latest?.result) return
      setActiveTaskId('neighbor_check', latest.id)
      if (!latest.result.results) {
        try {
          const response = await neighborCheckApi.getResult(latest.id)
          if (isLoadingResultRef.current && response?.success && response?.data?.results) {
            setLocalTaskResult(response.data as NeighborCheckResultData)
            setWizardStep('completed')
            return
          }
        } catch (err: any) {
          console.warn('[NeighborCheckPage] 获取完整核查结果失败，使用缓存摘要:', err?.message)
        }
      }
      if (!isLoadingResultRef.current) return
      setLocalTaskResult(latest.result as NeighborCheckResultData)
      setWizardStep('completed')
    }
    loadLatest().finally(() => {
      if (isLoadingResultRef.current) setResultLoading(false)
    })
    return () => { isLoadingResultRef.current = false; setResultLoading(false) }
  }, [activeLeftTab])

  // 轮询/跨页面切回时同步任务状态
  useEffect(() => {
    if (!taskId || !activeStoreTask || viewedTaskIdRef.current === taskId) return
    const status = activeStoreTask.status
    const progress = activeStoreTask.progress ?? 0

    if (status === 'completed' && activeStoreTask.result) {
      setLocalTaskResult(activeStoreTask.result as NeighborCheckResultData)
    } else if (status === 'failed') {
      setLocalTaskResult(prev => (
        prev?.taskId === taskId && (prev.status === 'failed' || prev.status === 'completed')
          ? prev
          : {
            taskId, status: 'failed', progress, startTime: new Date(activeStoreTask.startTime || Date.now()).toISOString(),
            results: {}, summary: {}
          }
      ))
    } else if (status === 'running' || status === 'processing' || status === 'pending') {
      setWizardStep('executing')
      setLocalTaskResult(prev => (
        prev?.taskId === taskId && prev.status === 'processing' && prev.progress === progress
          ? prev
          : prev?.taskId === taskId && prev.status === 'completed'
            ? prev
            : {
              taskId, status: 'processing', progress, startTime: new Date(activeStoreTask.startTime || Date.now()).toISOString(),
              results: {}, summary: {}
            }
      ))
      if (!isGlobalPollingActive('neighbor_check')) startGlobalPolling('neighbor_check')
    }
  }, [taskId, activeStoreTask, setWizardStep, isGlobalPollingActive, startGlobalPolling])

  // 执行完成后自动进入结果页
  useEffect(() => {
    if (wizardStep !== 'executing') return
    if (localTaskResult?.status === 'completed') { setWizardStep('completed'); setError(null) }
    else if (localTaskResult?.status === 'failed') setWizardStep('cells_selected')
  }, [localTaskResult?.status, wizardStep])

  const resetConfig = useCallback(() => {
    storeResetConfig()
    cells.clearSelections()
    setTaskNameError(null)
    setActiveTaskId('neighbor_check', null)
    setLocalTaskResult(null)
    setError(null)
  }, [storeResetConfig, setActiveTaskId])

  // 「新建任务」页签只在用户主动切入时重置向导：挂载时首次触发不清状态，
  // 否则从别的页面切回来会清掉活跃任务 ID，执行进度画面就丢了
  const previousTabRef = useRef<typeof activeLeftTab | null>(null)
  useEffect(() => {
    const previousTab = previousTabRef.current
    previousTabRef.current = activeLeftTab
    if (previousTab === null || previousTab === activeLeftTab) return
    if (activeLeftTab !== 'task-config') return
    if (taskResult?.status === 'processing') return
    resetConfig()
  }, [activeLeftTab, taskResult?.status, resetConfig])

  const getCellCount = useCallback((task: Task): number | string => {
    if (task.result?.cellCount != null) return task.result.cellCount
    const total = totalRowCount(task.result as NeighborCheckResultData)
    if (total) return total
    return task.result?.totalCells ?? '-'
  }, [])

  // === 向导 ===
  const validateTaskName = (name: string): string | null => {
    if (!name.trim()) return t('neighborCheck.taskNameRequired') || '请输入任务名称'
    if (name.length > 25) return t('neighborCheck.taskNameTooLong') || '任务名称不能超过25个字符'
    return null
  }

  const validateParams = (): string | null => {
    if (!(config.maxNeighborDistanceM >= 100) || config.maxNeighborDistanceM > 50000) {
      return t('neighborCheck.invalidMaxDistance') || '过远邻区距离门限需在100~50000米之间'
    }
    if (!(config.minNeighborCount >= 1) || config.minNeighborCount > 64) {
      return t('neighborCheck.invalidMinCount') || '邻区过少门限需在1~64个之间'
    }
    if (!(config.maxNeighborCount >= 1) || config.maxNeighborCount > 256) {
      return t('neighborCheck.invalidMaxCount') || '邻区过多门限需在1~256个之间'
    }
    if (config.minNeighborCount > config.maxNeighborCount) {
      return t('neighborCheck.invalidCountOrder') || '邻区过少门限不能大于过多门限'
    }
    return null
  }

  const handleCancel = () => {
    setWizardStep('idle'); setTaskName(''); setTaskNameError(null); setError(null)
    cells.clearSelections()
    storeResetConfig()
  }

  const handleBack = useCallback(() => {
    if (wizardStep === 'task_created' || wizardStep === 'params_set') {
      setWizardStep('task_created'); setTaskNameError(null); setError(null)
    } else if (wizardStep === 'cells_selected') {
      setWizardStep('params_set'); setError(null)
    }
  }, [wizardStep])

  const handleNext = useCallback(() => {
    if (wizardStep === 'idle' || wizardStep === 'task_created') {
      const nameError = validateTaskName(taskName)
      if (nameError) { setTaskNameError(nameError); return }
      setTaskNameError(null); setWizardStep('params_set'); setError(null)
    } else if (wizardStep === 'params_set') {
      const paramError = validateParams()
      if (paramError) { setError(paramError); return }
      setWizardStep('cells_selected'); cells.clearSelections(); setError(null)
    } else if (wizardStep === 'cells_selected') {
      if (cells.selectedCellIds.size === 0) {
        setError(t('neighborCheck.noCellsSelected') || '请在小区选择列表中至少选择一个小区后再执行邻区核查')
        return
      }
      handleExecute()
    } else if (wizardStep === 'completed') {
      setActiveLeftTab('planning-result')
    }
  }, [wizardStep, taskName, config, cells.selectedCellIds, t])

  const handleExecute = async () => {
    const paramError = validateParams()
    if (paramError) { setError(paramError); return }
    if (cells.selectedCellIds.size === 0) {
      setError(t('neighborCheck.noCellsSelected') || '请在小区选择列表中至少选择一个小区后再执行邻区核查')
      return
    }
    setLoading(true); setError(null); setLocalTaskResult(null)
    setActiveTaskId('neighbor_check', null); setWizardStep('executing')
    try {
      const fullTaskName = generateFullTaskName(taskName)
      const response = await neighborCheckApi.plan({
        taskName: fullTaskName,
        networkType: config.networkType,
        maxNeighborDistanceM: config.maxNeighborDistanceM,
        minNeighborCount: config.minNeighborCount,
        maxNeighborCount: config.maxNeighborCount,
        tooFarCheck: config.tooFarCheck,
        missingCheck: config.missingCheck,
        noneCheck: config.noneCheck,
        tooFewCheck: config.tooFewCheck,
        oneWayCheck: config.oneWayCheck,
        tooManyCheck: config.tooManyCheck,
        externalCheck: config.externalCheck,
        selectedCellIds: Array.from(cells.selectedCellIds),
      })
      if (response.success && response.data) {
        const newTaskId = response.data.taskId
        viewedTaskIdRef.current = null
        setActiveTaskId('neighbor_check', newTaskId)
        startTask(newTaskId, 'neighbor_check', '邻区核查开始', fullTaskName, user?.username)
        const progressResponse = await neighborCheckApi.getProgress(newTaskId)
        if (progressResponse.success && progressResponse.data) {
          setLocalTaskResult(progressResponse.data as NeighborCheckResultData)
        }
      } else {
        setError(response.message || (t('neighborCheck.startFailed') || '启动邻区核查任务失败'))
        setWizardStep('cells_selected')
      }
    } catch (err: any) {
      console.error('启动邻区核查失败:', err)
      setError(err.message || (t('neighborCheck.startFailed') || '启动邻区核查任务失败'))
      setWizardStep('cells_selected')
    } finally {
      setLoading(false)
    }
  }

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = window.URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    setTimeout(() => {
      document.body.removeChild(link)
      window.URL.revokeObjectURL(url)
    }, 100)
  }

  const runExport = async (format: 'xlsx' | 'csv', checkType?: string) => {
    const exportTaskId = taskId || viewedTaskIdRef.current || latestTask?.id
    if (!exportTaskId || exportState !== 'idle') return
    setExportState('exporting')
    try {
      const blob = await neighborCheckApi.export(exportTaskId, format, checkType)
      const networkType = taskResult?.networkType || config.networkType
      const category = CHECK_TYPES.find(item => item.key === checkType)
      const categoryLabel = category ? (t(`neighborCheck.types.${category.key}`) || category.label) : ''
      const filename = format === 'csv'
        ? `邻区核查_${categoryLabel}_${networkType}_${localTimestamp()}.csv`
        : `邻区核查结果_${networkType}_${localTimestamp()}.xlsx`
      downloadBlob(blob, filename)
      setExportState('success')
      if (exportTimerRef.current) clearTimeout(exportTimerRef.current)
      exportTimerRef.current = setTimeout(() => setExportState('idle'), 2000)
    } catch (err: any) {
      console.error('导出邻区核查结果失败:', err)
      setExportState('idle')
      setError((t('neighborCheck.exportFailed') || '导出失败: ') + (err.message || t('neighborCheck.unknownError') || '未知错误'))
    }
  }

  const handleViewTask = async (task: any) => {
    viewedTaskIdRef.current = task.id
    setActiveTaskId('neighbor_check', task.id)
    setActiveLeftTab('planning-result')
    setResultLoading(true)
    try {
      const response = await neighborCheckApi.getResult(task.id)
      if (response?.success && response?.data) {
        setLocalTaskResult(response.data as NeighborCheckResultData)
      }
    } catch (err: any) {
      console.error('加载邻区核查结果失败:', err)
      setError((t('neighborCheck.loadResultFailed') || '加载核查结果失败: ') + (err.message || ''))
    } finally {
      setResultLoading(false)
    }
  }

  const isRunning = loading || taskResult?.status === 'processing'
  const stepIndex =
    wizardStep === 'idle' || wizardStep === 'task_created' ? 0
      : wizardStep === 'params_set' ? 1
        : wizardStep === 'cells_selected' ? 2
          : wizardStep === 'executing' ? 3
            : 4
  const canProceed =
    wizardStep === 'idle' || wizardStep === 'task_created' ? taskName.trim().length > 0
      : wizardStep === 'params_set' ? true
        : wizardStep === 'cells_selected' ? cells.selectedCellIds.size > 0
          : wizardStep === 'completed' ? true
            : false

  return (
    <div className="h-full flex flex-col p-4 min-h-0">
      <h1 className="text-base font-bold mb-6 shrink-0 flex items-center gap-2">
        <Network size={20} className="text-primary" />
        {t('neighborCheck.title') || '邻区核查'}
      </h1>

      {error && (
        <div className="mb-6 p-3 bg-red-500/10 border border-red-500/20 rounded-lg flex items-start gap-2 shrink-0">
          <AlertCircle size={16} className="text-red-500 flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <p className="text-red-500 text-sm font-medium">{t('neighborCheck.failed') || '核查失败'}</p>
            <p className="text-red-600 text-xs">{error}</p>
          </div>
        </div>
      )}

      {taskResult?.skippedCells && taskResult.skippedCells.length > 0 && (
        <SkippedCellsNotice
          group="neighborCheck"
          skipped={taskResult.skippedCells}
          skippedCount={taskResult.skippedCount}
          checkedCount={taskResult.totalCells || 0}
        />
      )}

      <div className="bg-card p-4 rounded-lg border border-border flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex items-center gap-1 mb-3 border-b border-border shrink-0">
          <button
            onClick={() => !isRunning && setActiveLeftTab('history')}
            className={activeLeftTab === 'history' ? btn.activeTab : btn.ghost}
            disabled={isRunning}
          >
            {t('common.historyTask') || '历史任务'}
            <span className={btn.badgeCount}>{neighborCheckHistoryCount}</span>
          </button>
          <button
            onClick={() => !isRunning && setActiveLeftTab('task-config')}
            className={activeLeftTab === 'task-config' ? btn.activeTab : btn.ghost}
            disabled={isRunning}
          >
            {t('common.newTask') || '新建任务'}
          </button>
          <button
            onClick={() => setActiveLeftTab('planning-result')}
            className={activeLeftTab === 'planning-result' ? btn.activeTab : btn.ghost}
          >
            {t('neighborCheck.checkResult') || '核查结果'}
            {taskResult?.status === 'completed' && <span className={btn.badgeSuccess}>✓</span>}
            {taskResult?.status === 'failed' && <span className={btn.badgeError}>!</span>}
            {taskResult?.status === 'processing' && (
              <span className="ml-2 inline-flex items-center">
                <Loader2 size={12} className="animate-spin text-primary" />
              </span>
            )}
          </button>
          {activeLeftTab === 'history' && <HistoryTabActions selectedCount={selectedCount} />}
        </div>

        <div className="flex-1 min-h-0 overflow-hidden">
          {activeLeftTab === 'task-config' && (
            <NeighborCheckWizard
              wizardStep={wizardStep}
              stepIndex={stepIndex}
              progress={taskResult?.progress ?? 0}
              isRunning={loading || isRunning}
              taskName={taskName}
              taskNameError={taskNameError}
              onTaskNameChange={(value) => { setTaskName(value); setTaskNameError(null) }}
              config={config}
              onConfigChange={setConfig}
              sectors={config.networkType === 'LTE' ? cells.cellListData.lte : cells.cellListData.nr}
              selectedCellIds={cells.selectedCellIds}
              cellListLoading={cells.cellListLoading}
              cellFileUploading={cells.cellFileUploading}
              cellFileInputRef={cells.cellFileInputRef}
              onToggleCell={cells.toggleCell}
              onSelectAll={cells.selectAll}
              onClearSelections={() => cells.clearSelections()}
              onCellFileChange={cells.handleCellFileChange}
              canProceed={canProceed}
              onNext={handleNext}
              onBack={handleBack}
              onCancel={handleCancel}
            />
          )}

          {activeLeftTab === 'history' && (
            <div className="flex flex-col h-full overflow-hidden">
              <HistoryTable
                taskType="neighbor_check"
                typeLabel="邻区核查"
                onSelectTask={(task) => {
                  if (!task.result) return
                  setLocalTaskResult(task.result as NeighborCheckResultData)
                  setActiveTaskId('neighbor_check', task.id)
                  setActiveLeftTab('planning-result')
                }}
                onViewTask={handleViewTask}
                getCellCount={getCellCount}
                onSelectedChange={(counts) => setSelectedCount(counts.total)}
              />
            </div>
          )}

          {activeLeftTab === 'planning-result' && (
            <NeighborCheckResultPanel
              result={taskResult}
              config={config}
              loading={resultLoading}
              emptyHint={wizardStep === 'idle'
                ? (t('common.configureFirst') || '请先点击"新建"按钮创建任务')
                : (t('neighborCheck.startHint') || '选择小区后点击「开始核查」查看结果')}
              activeCategory={activeCategory}
              onCategoryChange={setActiveCategory}
              exportState={exportState}
              onExportAll={() => runExport('xlsx')}
              onExportCsv={(category) => runExport('csv', category)}
            />
          )}
        </div>
      </div>
    </div>
  )
}
