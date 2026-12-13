import { describe, expect, it } from 'vitest'
import { formatAmount } from '../fx'

describe('formatAmount：金额数字部分的统一口径', () => {
  it('固定 zh-CN 千分位，有分时补足两位', () => {
    expect(formatAmount(15500.8)).toBe('15,500.80')
    expect(formatAmount(1234567.891)).toBe('1,234,567.89')
  })

  it('整数不带小数', () => {
    expect(formatAmount(3210)).toBe('3,210')
    expect(formatAmount(0)).toBe('0')
  })

  it('接受字符串与空值，非数字按 0 处理，不显示 -0', () => {
    expect(formatAmount('8642.5')).toBe('8,642.50')
    expect(formatAmount(null)).toBe('0')
    expect(formatAmount(undefined)).toBe('0')
    expect(formatAmount('abc')).toBe('0')
    expect(formatAmount(-0.001)).toBe('0')
  })

  it('fixedCents 始终保留两位小数（还款表单）', () => {
    expect(formatAmount(500, { fixedCents: true })).toBe('500.00')
    expect(formatAmount(3210.5, { fixedCents: true })).toBe('3,210.50')
  })

  it('负数保留符号（溢缴款）', () => {
    expect(formatAmount(-88.5)).toBe('-88.50')
  })
})
