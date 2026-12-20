/** 根因评估分区：标签、建议块（会签/参数/反向监控）与数据缺口的渲染；旧报告无该槽位时给占位。 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

import { AssessmentSection } from '../AssessmentSection'
import type { AssistantAssessment } from '../../../services/api'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const assessment: AssistantAssessment = {
  found: true,
  confidence: 'medium',
  confidence_label: '中',
  sharing: { mode: 'shared_carrier', mode_label: '共享载波', plmns: ['460-01', '460-11'] },
  scene: { cover_type_label: '宏站', spacing_band_label: '城区站间距', avg_site_spacing_m: 538 },
  power: { unit: 'dBm', headroom: 2.8, headroom_available: true, max_tx_power: 46, actual_tx_power: 43.2 },
  workparam_checks: [{ id: 'W1', level: 'warn', check: 'TAC 缺失', message: '工参TAC缺失' }],
  evidence: [
    { id: 'W1', category: 'check', label: 'TAC 缺失' },
    { id: 'G1', kind: 'alarm', category: 'power', label: '电源类告警', count: 2, detail: '输入电源断' },
  ],
  hypotheses: [{
    id: 'H1', scene: 'overlap_handover', label: '重叠覆盖/切换', direction: '切换参数配置不当',
    confidence: 'medium', evidence: ['F1', 'K1', 'R1'], pending_verification: false,
    actions: [{
      type: 'mobility', text: '小步长调整切换参数', priority: 1, requires_joint_review: true,
      param: { name: '向增大方向调整', current: 'A3 事件偏移=3dB', direction: '增大', max_step: '不超过 1dB' },
      monitoring: ['乒乓切换', '掉线率'], verification_window: '观察 3 个忙时', rollback: '恶化即回退',
    }],
  }],
  data_gaps: [{ code: 'kpi_by_plmn', message: '缺分 PLMN 的 KPI' }],
}

describe('AssessmentSection 根因评估', () => {
  it('渲染可信度、共享属性、场景、功率余量、工参检查与数据缺口', () => {
    render(<AssessmentSection assessment={assessment} />)
    expect(screen.getByText(/共享载波（460-01、460-11）/)).toBeTruthy()
    expect(screen.getByText(/城区站间距（≈538m）/)).toBeTruthy()
    expect(screen.getByText(/2.8 dBm（46 − 43.2）/)).toBeTruthy()
    expect(screen.getByText(/W1 TAC 缺失：工参TAC缺失/)).toBeTruthy()
    expect(screen.getByText('缺分 PLMN 的 KPI')).toBeTruthy()
    expect(screen.getByText(/assistant.assessmentConfidence/)).toBeTruthy()
  })

  it('建议块展示会签标识、参数当前值与反向监控', () => {
    render(<AssessmentSection assessment={assessment} />)
    expect(screen.getByText('assistant.assessmentJointReview')).toBeTruthy()
    expect(screen.getByText(/A3 事件偏移=3dB/)).toBeTruthy()
    expect(screen.getByText(/乒乓切换、掉线率/)).toBeTruthy()
    expect(screen.getByText(/观察 3 个忙时/)).toBeTruthy()
  })

  it('证据默认折叠，工参检查项不重复列入证据', () => {
    const { container } = render(<AssessmentSection assessment={assessment} />)
    const details = container.querySelector('details')
    expect(details).toBeTruthy()
    expect(details?.textContent).toContain('G1 电源类告警 ×2')
    expect(details?.textContent).not.toContain('G1 电源类告警 ×2（输入电源断）W1')
  })

  it('没有根因评估槽位的旧报告给出占位', () => {
    render(<AssessmentSection assessment={undefined} />)
    expect(screen.getByText('assistant.noData')).toBeTruthy()
  })

  it('功率字段未入库时提示无法评估', () => {
    render(<AssessmentSection assessment={{
      ...assessment, power: { headroom_available: false },
    }} />)
    expect(screen.getByText('assistant.assessmentPowerMissing')).toBeTruthy()
  })
})
