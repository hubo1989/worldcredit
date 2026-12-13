'use client'

import NumberFlow from '@number-flow/react'
import { normalizeCurrencyOrDefault } from '@/lib/fx'

/**
 * 会「滚动」的金额：筛选持卡人、切换天数时数字原地翻动到新值，让人看清是哪个数变了。
 * 口径与 formatMoney 一致（zh-CN 千分位，有分补足两位、整数不带小数）；
 * 首次挂载不播动画，系统开启「减弱动态效果」时直接跳变（NumberFlow 默认尊重该偏好）。
 */
export function MoneyFlow({ value, currency, className }: { value: number; currency: string; className?: string }) {
  const code = normalizeCurrencyOrDefault(currency, 'CNY')
  const rounded = Math.round((Number(value) || 0) * 100) / 100
  return (
    <NumberFlow
      value={rounded === 0 ? 0 : rounded}
      locales='zh-CN'
      format={{
        style: 'currency',
        currency: code,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
        trailingZeroDisplay: 'stripIfInteger',
      }}
      className={className}
    />
  )
}
