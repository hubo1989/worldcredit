'use client'

// 月度账单趋势折线图。单独成文件，供分析页按需懒加载：recharts 只在打开分析页时下载。
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, Legend, ResponsiveContainer,
} from 'recharts'
import type { MonthlyDebtPoint } from '@/lib/api/analytics'
import {
  CHART_AXIS_TICK, CHART_GRID_STROKE, CHART_LEGEND_STYLE, CHART_SERIES,
  CHART_TOOLTIP_ITEM_STYLE, CHART_TOOLTIP_LABEL_STYLE, CHART_TOOLTIP_STYLE,
} from '@/components/obsidian/chart-theme'

export function MonthlyTrendChart({
  trend,
  formatValue,
}: {
  trend: MonthlyDebtPoint[]
  formatValue: (value: unknown) => string
}) {
  return (
    <ResponsiveContainer width='100%' height={250}>
      <LineChart data={trend}>
        <CartesianGrid strokeDasharray='3 3' stroke={CHART_GRID_STROKE} />
        <XAxis dataKey='month' tick={CHART_AXIS_TICK} stroke={CHART_GRID_STROKE} />
        <YAxis tick={CHART_AXIS_TICK} stroke={CHART_GRID_STROKE} />
        <Tooltip
          formatter={formatValue}
          contentStyle={CHART_TOOLTIP_STYLE}
          labelStyle={CHART_TOOLTIP_LABEL_STYLE}
          itemStyle={CHART_TOOLTIP_ITEM_STYLE}
        />
        <Legend wrapperStyle={CHART_LEGEND_STYLE} />
        <Line
          type='monotone'
          dataKey='bill_amount'
          stroke={CHART_SERIES.primary}
          name='账单金额'
          strokeWidth={2}
        />
        <Line
          type='monotone'
          dataKey='paid_amount'
          stroke={CHART_SERIES.positive}
          name='已还金额'
          strokeWidth={2}
        />
      </LineChart>
    </ResponsiveContainer>
  )
}
