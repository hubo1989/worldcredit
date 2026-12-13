// recharts 的默认黑字/灰线在暗底不可读，且写死色值不会跟随亮色主题。
// 这里统一走 d-* 令牌（CSS 变量；SVG 呈现属性与内联样式都能解析 var()）。

export const CHART_GRID_STROKE = 'var(--color-d-border)'

export const CHART_AXIS_TICK = { fontSize: 12, fill: 'var(--color-d-muted)' }

export const CHART_TOOLTIP_STYLE = {
  backgroundColor: 'var(--color-d-surface)',
  border: '1px solid var(--color-d-border)',
  borderRadius: 12,
  color: 'var(--color-d-text)',
  boxShadow: '0 10px 28px rgba(0, 0, 0, 0.22)',
}

export const CHART_TOOLTIP_LABEL_STYLE = { color: 'var(--color-d-muted)' }

export const CHART_TOOLTIP_ITEM_STYLE = { color: 'var(--color-d-text)' }

export const CHART_LEGEND_STYLE = { color: 'var(--color-d-muted)' }

/** 语义系列色：与界面里同语义的文字色一致（待还=强调蓝、已还=成功绿、固定支出=警示橙）。 */
export const CHART_SERIES = {
  primary: 'var(--color-d-accent-light)',
  positive: 'var(--color-d-success-ink)',
  warning: 'var(--color-d-warn-ink)',
  danger: 'var(--color-d-danger-ink)',
}
