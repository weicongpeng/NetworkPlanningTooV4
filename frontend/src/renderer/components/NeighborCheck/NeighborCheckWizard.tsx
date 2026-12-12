import { useTranslation } from 'react-i18next'
import { CellSelectionTable } from '../CellSelectionTable'
import { StepIndicator } from '../StepIndicator'
import { WizardFooter } from '../WizardFooter'
import { downloadCellTreeTemplate } from '../../utils/cellFileHelper'
import type { RefObject } from 'react'
import type { CellListItem } from '../../services/mapDataService'
import type { NeighborCheckConfig } from '../../store/neighborCheckStore'

type WizardStep = 'idle' | 'task_created' | 'params_set' | 'cells_selected' | 'executing' | 'completed'

/** 邻区核查专用的步骤标签：第二步叫“算法参数”，与规划类任务的“规划参数”区分 */
const NEIGHBOR_CHECK_STEPS = [
  { key: 'new_task', labelKey: 'common.newTask', fallback: '新建' },
  { key: 'params', labelKey: 'neighborCheck.algorithmParams', fallback: '算法参数' },
  { key: 'cells', labelKey: 'pci.cellSelection', fallback: '选择小区' },
  { key: 'execute', labelKey: 'common.execute', fallback: '执行' },
  { key: 'done', labelKey: 'common.completed', fallback: '完成' },
]

export interface NeighborCheckWizardProps {
  wizardStep: WizardStep
  /** 0-4，与 StepIndicator/WizardFooter 对齐 */
  stepIndex: number
  /** 执行中进度（0-100） */
  progress: number
  isRunning: boolean
  taskName: string
  taskNameError: string | null
  onTaskNameChange: (value: string) => void
  config: NeighborCheckConfig
  onConfigChange: (partial: Partial<NeighborCheckConfig>) => void
  sectors: CellListItem[]
  selectedCellIds: Set<string>
  cellListLoading: boolean
  cellFileUploading: boolean
  cellFileInputRef: RefObject<HTMLInputElement>
  onToggleCell: (cellId: string) => void
  onSelectAll: (filteredIds: string[]) => void
  onClearSelections: () => void
  onCellFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void
  canProceed: boolean
  onNext: () => void
  onBack: () => void
  onCancel: () => void
}

/** 邻区核查向导面板：任务名 → 核查参数 → 小区选择 → 执行 → 完成 */
export function NeighborCheckWizard(props: NeighborCheckWizardProps) {
  const { t } = useTranslation()
  const {
    wizardStep, stepIndex, progress, isRunning, taskName, taskNameError,
    onTaskNameChange, config, onConfigChange, sectors, selectedCellIds,
    cellListLoading, cellFileUploading, cellFileInputRef,
    onToggleCell, onSelectAll, onClearSelections, onCellFileChange,
    canProceed, onNext, onBack, onCancel
  } = props

  const editable = wizardStep === 'cells_selected' && !isRunning

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <StepIndicator currentStep={stepIndex} steps={NEIGHBOR_CHECK_STEPS} executingProgress={progress} />

      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center pt-6">
        {(wizardStep === 'idle' || wizardStep === 'task_created') && (
          <div className="bg-card border border-border rounded-xl p-6 w-full">
            <h3 className="text-sm font-semibold mb-4">{t('neighborCheck.taskName') || '任务名称'}</h3>
            <input
              type="text"
              value={taskName}
              onChange={(e) => onTaskNameChange(e.target.value.slice(0, 25))}
              placeholder={t('common.taskNamePlaceholder') || '请输入任务名称'}
              maxLength={25}
              className={`w-full px-3 py-2 text-sm bg-background border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary ${taskNameError ? 'border-red-400 focus:ring-red-400' : 'border-border'}`}
            />
            {taskNameError && <p className="mt-1 text-xs text-red-500">{taskNameError}</p>}
            <p className="mt-1 text-xs text-muted-foreground">{taskName.length}/25</p>
          </div>
        )}

        {wizardStep === 'params_set' && (
          <div className="bg-card border border-border rounded-xl p-6 w-full">
            <h3 className="text-sm font-semibold mb-4">{t('neighborCheck.checkParams') || '算法参数'}</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-medium mb-1">{t('neighborCheck.networkType') || '网络类型'}</label>
                <div className="flex gap-4">
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="radio" name="neighborCheckNetworkType" value="LTE" checked={config.networkType === 'LTE'} onChange={() => onConfigChange({ networkType: 'LTE' })} className="w-4 h-4" />
                    LTE
                  </label>
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="radio" name="neighborCheckNetworkType" value="NR" checked={config.networkType === 'NR'} onChange={() => onConfigChange({ networkType: 'NR' })} className="w-4 h-4" />
                    NR
                  </label>
                </div>
              </div>

              <div>
                <p className="text-xs font-semibold mb-2">{t('neighborCheck.checkItems') || '核查项目'}</p>
                <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
                  <CheckRow
                    label={t('neighborCheck.tooFarCheck') || '过远邻区'}
                    checked={config.tooFarCheck}
                    onChange={(value) => onConfigChange({ tooFarCheck: value })}
                  />
                  <CheckRow
                    label={t('neighborCheck.missingCheck') || '邻区漏配'}
                    hint={t('neighborCheck.missingHint') || '应配参考集复用邻区规划算法（覆盖圆/站间距/朝向）'}
                    checked={config.missingCheck}
                    onChange={(value) => onConfigChange({ missingCheck: value })}
                  />
                  <CheckRow
                    label={t('neighborCheck.noneCheck') || '无邻区'}
                    checked={config.noneCheck}
                    onChange={(value) => onConfigChange({ noneCheck: value })}
                  />
                  <CheckRow
                    label={t('neighborCheck.tooFewCheck') || '邻区过少'}
                    checked={config.tooFewCheck}
                    onChange={(value) => onConfigChange({ tooFewCheck: value })}
                  />
                  <CheckRow
                    label={t('neighborCheck.oneWayCheck') || '单向邻区'}
                    checked={config.oneWayCheck}
                    onChange={(value) => onConfigChange({ oneWayCheck: value })}
                  />
                  <CheckRow
                    label={t('neighborCheck.tooManyCheck') || '邻区过多'}
                    checked={config.tooManyCheck}
                    onChange={(value) => onConfigChange({ tooManyCheck: value })}
                  />
                  <CheckRow
                    label={t('neighborCheck.externalCheck') || '外部数据不一致'}
                    hint={t('neighborCheck.externalHint') || '外部数据频点/TAC/PCI/带宽/PLMN 与工参比对，范围限勾选小区'}
                    checked={config.externalCheck}
                    onChange={(value) => onConfigChange({ externalCheck: value })}
                  />
                </div>
              </div>

              <div>
                <p className="text-xs font-semibold mb-2">{t('neighborCheck.thresholdParams') || '门限参数'}</p>
                <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                  <NumberField
                    label={t('neighborCheck.maxNeighborDistanceM') || '过远邻区距离门限(米)'}
                    hint={t('neighborCheck.maxNeighborDistanceHint') || '已配邻区距离超过该值判过远（默认3000米）'}
                    value={config.maxNeighborDistanceM}
                    step={100}
                    onChange={(value) => onConfigChange({ maxNeighborDistanceM: value })}
                  />
                  <NumberField
                    label={t('neighborCheck.minNeighborCount') || '邻区过少门限(个)'}
                    hint={t('neighborCheck.minNeighborCountHint') || '源邻区数小于该值(且>0)判过少（默认3个）'}
                    value={config.minNeighborCount}
                    step={1}
                    onChange={(value) => onConfigChange({ minNeighborCount: value })}
                  />
                  <NumberField
                    label={t('neighborCheck.maxNeighborCount') || '邻区过多门限(个)'}
                    hint={t('neighborCheck.maxNeighborCountHint') || '源邻区数大于该值判过多（默认64个）'}
                    value={config.maxNeighborCount}
                    step={1}
                    onChange={(value) => onConfigChange({ maxNeighborCount: value })}
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {(wizardStep === 'cells_selected' || wizardStep === 'executing' || wizardStep === 'completed') && (
          <div className="bg-card border border-border rounded-xl p-6 w-full h-[70vh] min-h-[420px] flex flex-col">
            <h3 className="text-sm font-semibold mb-4 shrink-0">{t('pci.cellSelection') || '小区选择'}</h3>
            <input type="file" ref={cellFileInputRef} onChange={onCellFileChange} accept=".xlsx,.xls" className="hidden" />
            <div className="flex-1 min-h-0 flex flex-col">
              <CellSelectionTable
                sectors={sectors}
                selectedCellIds={selectedCellIds}
                onToggleCell={editable ? onToggleCell : () => {}}
                onSelectAll={editable ? onSelectAll : () => {}}
                onClearSelections={editable ? onClearSelections : () => {}}
                selectedCountText={(t('neighborCheck.selectedCount') || '已选中 {{count}} 个小区').replace('{{count}}', String(selectedCellIds.size))}
                loading={cellListLoading}
                onUploadCellFile={wizardStep === 'cells_selected' ? () => cellFileInputRef.current?.click() : undefined}
                onDownloadCellTemplate={wizardStep === 'cells_selected' ? () => downloadCellTreeTemplate(config.networkType) : undefined}
                uploading={cellFileUploading}
                disabled={wizardStep !== 'cells_selected' || isRunning}
                enableColumnSearch
                showFullParamColumns
                columnLabels={{
                  search: t('neighborCheck.search') || '搜索',
                  siteId: t('neighborCheck.siteId') || '基站ID',
                  cellId: t('neighborCheck.cellId') || '小区ID',
                  cellName: t('neighborCheck.cellName') || '小区名称',
                  cellFreq: t('neighborCheck.cellFreq') || '频点',
                  cellPci: t('neighborCheck.cellPci') || 'PCI',
                  operator: t('common.operator') || '运营商',
                  district: t('common.district') || '区县',
                  vendor: t('common.vendor') || '厂家',
                  cellLng: t('neighborCheck.cellLng') || '经度',
                  cellLat: t('neighborCheck.cellLat') || '纬度',
                  selectAll: t('neighborCheck.selectAll') || '全选',
                  clearSelections: t('neighborCheck.clearSelections') || '清空选择',
                  uploadCellFile: t('neighborCheck.uploadCellFile') || '上传待核查小区文件',
                  downloadCellTemplate: t('neighborCheck.downloadCellTemplate') || '下载小区模板'
                }}
              />
            </div>
          </div>
        )}
      </div>

      <WizardFooter
        currentStep={stepIndex}
        isExecuting={isRunning}
        canProceed={canProceed}
        onNext={onNext}
        onCancel={onCancel}
        onBack={onBack}
        isTaskNameStep={wizardStep === 'task_created'}
      />
    </div>
  )
}

/** 核查参数勾选行 */
function CheckRow({ label, hint, checked, onChange }: {
  label: string
  hint?: string
  checked: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <div>
      <label className="flex items-center gap-2 text-sm cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="w-4 h-4 rounded border-border"
        />
        {label}
      </label>
      {hint && <p className="mt-0.5 ml-6 text-[10px] text-muted-foreground">{hint}</p>}
    </div>
  )
}

/** 门限数值输入行 */
function NumberField({ label, hint, value, step, onChange }: {
  label: string
  hint: string
  value: number
  step: number
  onChange: (value: number) => void
}) {
  return (
    <div>
      <label className="block text-xs font-medium mb-0.5">{label}</label>
      <input
        type="number"
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value) || 0)}
        step={step}
        className="w-full px-2 py-1.5 text-sm bg-background border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary"
      />
      <p className="mt-1 text-[10px] text-muted-foreground">{hint}</p>
    </div>
  )
}
