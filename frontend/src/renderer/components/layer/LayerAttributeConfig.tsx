import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { autoMatchFields, LAYER_FIELD_MATCHES, LayerFieldMatch } from '../../config/layer-config'

interface Props {
  columns: string[]
  includeAzimuth: boolean
  includeCoverage?: boolean                   // 扇区图：可选映射覆盖类型（室内画圆/室外画扇区）
  includePolygon?: boolean                    // 面状图：只映射名称 + 多边形坐标串
  selectedFields: Record<string, string>      // 已选属性列名 → 列名
  onSelectedFieldsChange: (f: Record<string, string>) => void
  fieldMappings: Record<string, string>       // type → 列名
  onFieldMappingsChange: (m: Record<string, string>) => void
}

/**
 * 图层属性配置：列勾选 + 关键字匹配下拉
 * 勾选的列进入图层属性；name/lon/lat/azimuth/polygon 关键字必选映射，coverage 可选。
 */
export function LayerAttributeConfig({
  columns, includeAzimuth, includeCoverage = false, includePolygon = false,
  selectedFields, onSelectedFieldsChange, fieldMappings, onFieldMappingsChange,
}: Props) {
  const { t } = useTranslation()
  const fieldTypes: LayerFieldMatch[] = useMemo(
    () => LAYER_FIELD_MATCHES.filter(m => {
      if (m.type === 'azimuth') return includeAzimuth
      if (m.type === 'coverage') return includeCoverage
      if (m.type === 'polygon') return includePolygon
      // 面状图不需要单独的经度/纬度列
      if (m.type === 'longitude' || m.type === 'latitude') return !includePolygon
      return true
    }),
    [includeAzimuth, includeCoverage, includePolygon],
  )

  // 列变化时自动匹配关键字，并默认全选所有列作为属性
  // （面状图排除多边形坐标串列本身：它是几何，不作为属性字段写入图层）
  useEffect(() => {
    if (!columns.length) return
    const matched = autoMatchFields(columns, includeAzimuth, includePolygon, includeCoverage)
    onFieldMappingsChange({ ...matched })
    const all: Record<string, string> = {}
    columns.forEach(c => { if (c !== matched.polygon) all[c] = c })
    onSelectedFieldsChange(all)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns.join('|'), includeAzimuth, includeCoverage, includePolygon])

  const toggleAttribute = (col: string, checked: boolean) => {
    const next = { ...selectedFields }
    if (checked) next[col] = col
    else delete next[col]
    onSelectedFieldsChange(next)
  }

  const allSelected = columns.length > 0 && columns.every(c => !!selectedFields[c])
  const toggleSelectAll = (checked: boolean) => {
    const next: Record<string, string> = {}
    if (checked) columns.forEach(c => { next[c] = c })
    onSelectedFieldsChange(next)
  }

  return (
    <div className="space-y-4">
      {/* 列勾选 */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <p className="text-xs font-medium">{t('layer.selectAttributes')}</p>
          <label className="flex items-center gap-1.5 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="layer-standard-checkbox"
              checked={allSelected}
              onChange={e => toggleSelectAll(e.target.checked)}
              disabled={columns.length === 0}
            />
            <span>{t('common.selectAll')}</span>
          </label>
        </div>
        <div className="grid grid-cols-2 gap-2 max-h-96 overflow-y-auto border border-border rounded-lg p-3">
          {columns.length > 0 ? columns.map(col => (
            <label key={col} className="flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                className="layer-standard-checkbox"
                checked={!!selectedFields[col]}
                onChange={e => toggleAttribute(col, e.target.checked)}
              />
              <span className="truncate">{col}</span>
            </label>
          )) : (
            <p className="text-xs text-muted-foreground col-span-2 py-4 text-center">{t('layer.importHint')}</p>
          )}
        </div>
      </div>

      {/* 关键字匹配（标签常驻，值空时禁用） */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t('layer.keywordMatch')}</p>
        {fieldTypes.map(f => (
          <div key={f.type} className="flex items-center gap-2">
            <label htmlFor={`layer-field-${f.type}`} className="text-xs text-muted-foreground w-20">{t(f.labelKey)}</label>
            <select
              id={`layer-field-${f.type}`}
              value={fieldMappings[f.type] || ''}
              onChange={e => onFieldMappingsChange({ ...fieldMappings, [f.type]: e.target.value })}
              disabled={columns.length === 0}
              className="flex-1 h-8 px-2 text-xs border border-border rounded bg-card disabled:opacity-50"
            >
              <option value="">{t('layer.selectColumn')}</option>
              {columns.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        ))}
      </div>
    </div>
  )
}
