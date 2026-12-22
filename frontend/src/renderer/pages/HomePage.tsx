import {
  Activity,
  Database,
  Settings,
  Network,
  GitCompare,
  MapPin,
  Map,
  Shield,
  ClipboardCheck,
  Wrench,
  Ruler,
  MoveHorizontal,
  RadioTower,
  Waves,
  Bot,
  Combine,
  LucideIcon
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

interface FeatureDef {
  title: string
  description: string
  icon: LucideIcon
  link: string
}

interface FeatureSection {
  title: string
  cards: FeatureDef[]
}

export function HomePage() {
  const { t } = useTranslation()

  // 分组与顺序对齐侧边栏一级菜单；首页不放首页入口，也不放用户/版本/桌面授权
  const sections: FeatureSection[] = [
    {
      title: t('nav.data'),
      cards: [
        { title: t('nav.data'), description: t('home.dataDesc') || '导入和管理工参数据', icon: Database, link: '/data' },
      ],
    },
    {
      title: t('nav.paramPlanning'),
      cards: [
        { title: t('nav.pci'), description: t('home.pciDesc') || 'LTE和NR的PCI自动规划', icon: Settings, link: '/pci' },
        { title: t('nav.neighbor'), description: t('home.neighborDesc') || '自动生成邻区关系', icon: Network, link: '/neighbor' },
        { title: t('nav.tacPlanning'), description: t('home.tacPlanningDesc') || '数据驱动的新站小区TAC分配', icon: MapPin, link: '/tac-planning' },
      ],
    },
    {
      title: t('nav.paramCheck'),
      cards: [
        { title: t('nav.tac'), description: t('home.tacDesc') || '对比图层TAC与现网TAC，统计一致性', icon: GitCompare, link: '/tac' },
        { title: t('nav.pciCheck'), description: t('home.pciCheckDesc') || '核查PCI复用距离、冲突混淆与模3/模30冲突', icon: ClipboardCheck, link: '/pci-check' },
        { title: t('nav.neighborCheck'), description: t('home.neighborCheckDesc') || '核查邻区过远、漏配、单向、计数异常与外部数据不一致', icon: ClipboardCheck, link: '/neighbor-check' },
      ],
    },
    {
      title: t('nav.assistant', '智能问答'),
      cards: [
        { title: t('nav.diagnosis', '小区诊断'), description: t('home.diagnosisDesc', '按小区生成诊断报告，查看历史报告与根因评估'), icon: Activity, link: '/assistant/diagnosis' },
        { title: t('nav.assistant', '智能问答'), description: t('home.assistantDesc', '对话查询基站参数与小区指标，自动生成趋势图/柱状图/周边站点'), icon: Bot, link: '/assistant' },
      ],
    },
    {
      title: t('nav.map'),
      cards: [
        { title: t('nav.map'), description: t('home.mapDesc') || '查看基站分布和覆盖', icon: Map, link: '/map' },
      ],
    },
    {
      title: t('nav.tools'),
      cards: [
        { title: t('nav.layerTools'), description: t('home.layerToolsDesc') || '根据工参文件制作扇区/点图层 (tab/mif/kml)', icon: Wrench, link: '/layer' },
        { title: t('nav.distanceMatch'), description: t('home.distanceMatchDesc'), icon: Ruler, link: '/distance-match' },
        { title: t('nav.siteSpacing'), description: t('home.siteSpacingDesc'), icon: MoveHorizontal, link: '/site-spacing' },
        { title: t('nav.freqConversion'), description: t('home.freqConversionDesc'), icon: RadioTower, link: '/frequency-conversion' },
        { title: t('nav.im3Evaluation'), description: t('home.im3EvaluationDesc'), icon: Waves, link: '/intermodulation' },
        { title: t('nav.tableMerge'), description: t('home.tableMergeDesc'), icon: Combine, link: '/table-merge' },
      ],
    },
    {
      title: t('nav.config'),
      cards: [
        { title: t('nav.config'), description: t('home.configDesc') || '管理系统配置', icon: Shield, link: '/license' },
      ],
    },
  ]

  return (
    <div className="p-8">
      <h1 className="text-base font-bold mb-8">{t('home.overviewTitle', '功能概览')}</h1>

      <div className="space-y-8">
        {sections.map(section => (
          <section key={section.title}>
            <h2 className="text-sm font-semibold text-muted-foreground mb-3">{section.title}</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {section.cards.map(card => (
                <FeatureCard key={card.link} {...card} iconColor="text-primary" />
              ))}
            </div>
          </section>
        ))}
      </div>

      {/* 系统状态 */}
      <div className="mt-8 p-6 bg-card rounded-lg border border-border">
        <h2 className="text-base font-semibold mb-4">{t('home.systemStatus')}</h2>
        <div className="space-y-2">
          <StatusItem label={t('home.backendService') || '后端服务'} status="online" />
          <StatusItem label={t('home.database') || '数据库'} status="online" />
          <StatusItem label={t('home.license') || '许可证'} status="valid" />
        </div>
      </div>
    </div>
  )
}

function FeatureCard({
  title,
  description,
  icon: Icon,
  link,
  iconColor
}: FeatureDef & { iconColor?: string }) {
  return (
    <a
      href={link}
      className="block p-6 bg-card rounded-lg border border-border hover:border-primary transition-all duration-300 hover:shadow-md group"
    >
      <div className={`mb-4 p-3 rounded-lg bg-muted w-fit group-hover:scale-110 transition-transform ${iconColor}`}>
        <Icon size={32} />
      </div>
      <h3 className="text-base font-semibold mb-2 group-hover:text-primary transition-colors">{title}</h3>
      <p className="text-muted-foreground text-sm">{description}</p>
    </a>
  )
}

function StatusItem({
  label,
  status
}: {
  label: string
  status: 'online' | 'offline' | 'valid' | 'invalid'
}) {
  const { t } = useTranslation()

  const statusConfig = {
    online: { color: 'text-green-500', text: t('home.online') || '运行中' },
    offline: { color: 'text-red-500', text: t('home.offline') || '离线' },
    valid: { color: 'text-green-500', text: t('home.valid') || '已激活' },
    invalid: { color: 'text-red-500', text: t('home.invalid') || '未激活' }
  }

  const config = statusConfig[status]

  return (
    <div className="flex items-center justify-between">
      <span>{label}</span>
      <span className={config.color}>{config.text}</span>
    </div>
  )
}
