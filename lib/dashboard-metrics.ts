import type { BillDashboardItem } from './api/bills.server'
import type { PayableWithStatus } from './api/payables.server'
import { currencySymbol, sumByCurrency } from './fx'
import type { FxRates } from './fx'
import {
  remainingInstallmentPrincipal,
  round2,
  type InstallmentPlanLike,
} from './api/direction3.shared'

/** Dashboard 页面的纯指标计算与格式化逻辑（从页面抽出，便于 characterization 测试）。 */

// ---- 类型与常量 ----

/** 持卡人分段值：'all' 或持卡人 id */
export type HolderFilter = 'all' | string

/** 未来 N 天待还切换项 */
export type FutureRange = 7 | 14 | 30

export const FUTURE_RANGES: FutureRange[] = [7, 14, 30]

/**
 * 金额转展示字符串（币种符号 + 千分位）。隐私模式下由调用方决定是否脱敏。
 *
 * 币种必须由调用方传入：这个应用同时有 CNY / USD / HKD 的卡，写死 ¥ 会把外币
 * 账单显示成人民币。
 */
export function formatMoney(n: number, currency: string): string {
  const val = n || 0
  const rounded = Math.round(val * 100) / 100
  const sign = rounded < 0 ? '-' : ''
  return `${sign}${currencySymbol(currency)}${Math.abs(rounded).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`
}

/** 账单所在币种：卡产品的币种就是账单币种。 */
export function billCurrency(bill: BillDashboardItem, fallback: string): string {
  return bill.card?.card_product?.currency || fallback
}

/**
 * 计算一组账单的指标。
 *
 * 所有金额都先按币种分组、再折算到目标币种，绝不跨币种直接相加。返回的四个数字
 * 都是「折算后的真数」，同时附带 fx 元数据：汇率不可用时跨币种部分被排除在数字
 * 之外（而不是按 1:1 混进去），UI 通过 fx 标记向用户说明。
 */
export type DashboardMetrics = ReturnType<typeof computeMetrics>

export function computeMetrics(
  bills: BillDashboardItem[],
  futureDays: FutureRange,
  targetCurrency: string,
  rates: FxRates | null,
  payables: PayableWithStatus[] = [],
  extra: {
    installments?: InstallmentPlanLike[]
    loanBills?: BillDashboardItem[]
  } = {},
) {
  // 只统计未还清的账单（§3.4）
  const unpaid = bills.filter(b => b.computed_status !== 'paid')
  const pickAmount = (b: BillDashboardItem) => ({
    amount: b.remaining_amount || 0,
    currency: billCurrency(b, targetCurrency),
  })

  const pendingSum = sumByCurrency(unpaid, pickAmount, targetCurrency, rates)

  // 已逾期：已过还款日且未还清（days_until_due < 0）
  const overdueBills = unpaid.filter(b => b.days_until_due < 0)
  const overdueSum = sumByCurrency(overdueBills, pickAmount, targetCurrency, rates)

  // 未来 N 天待还：还款日在 [0, N] 区间内
  const futureBills = unpaid.filter(b => b.days_until_due >= 0 && b.days_until_due <= futureDays)
  const futureSum = sumByCurrency(futureBills, pickAmount, targetCurrency, rates)

  // 当日待还：当天到期且尚未结清的信用卡账单 + 固定支出
  const dueTodayBills = getDueTodayBills(bills)
  const dueTodayPayables = getDueTodayPayables(payables)
  const dueTodayEntries = [
    ...dueTodayBills.map(pickAmount),
    ...dueTodayPayables.map(p => ({
      amount: payableRemaining(p),
      currency: p.currency || targetCurrency,
    })),
  ]
  const dueTodaySum = sumByCurrency(dueTodayEntries, entry => entry, targetCurrency, rates)

  // 总欠款：当前数据模型仅"普通未还"，分期/贷款暂未接入（§3.2）
  const plainOwedSum = pendingSum

  // 分期未出账剩余本金（按摊销表精确求和，绝不用本金 × 剩余期数比例）
  const installmentOwedSum = sumByCurrency(
    (extra.installments ?? []).filter(plan => plan.status === 'active' || plan.status == null),
    plan => ({
      amount: round2(remainingInstallmentPrincipal(plan)),
      currency: plan.currency || targetCurrency,
    }),
    targetCurrency,
    rates,
  )

  // 贷款口径：loan 卡的未结清账单 + category === 'loan' 的固定支出当期未付余额
  const loanBillItems = (extra.loanBills ?? []).filter(
    bill => bill.computed_status !== 'paid' && (bill.remaining_amount || 0) > 0,
  )
  const loanPayables = payables.filter(
    payable => payable.category === 'loan' && payableRemaining(payable) > 0,
  )
  const loanOwedSum = sumByCurrency(
    [
      ...loanBillItems.map(bill => ({
        amount: bill.remaining_amount || 0,
        currency: billCurrency(bill, targetCurrency),
      })),
      ...loanPayables.map(payable => ({
        amount: payableRemaining(payable),
        currency: payable.currency || targetCurrency,
      })),
    ],
    entry => entry,
    targetCurrency,
    rates,
  )

  // 三项原币合并后统一折算，避免「先折算再相加」在缺汇率时静默丢失口径
  const totalDebtSum = sumByCurrency(
    [
      ...Object.entries(plainOwedSum.by_currency).map(([currency, amount]) => ({ amount, currency })),
      ...Object.entries(installmentOwedSum.by_currency).map(([currency, amount]) => ({ amount, currency })),
      ...Object.entries(loanOwedSum.by_currency).map(([currency, amount]) => ({ amount, currency })),
    ],
    entry => entry,
    targetCurrency,
    rates,
  )

  return {
    totalPending: pendingSum.total,
    overdueAmount: overdueSum.total,
    overdueBills,
    futureAmount: futureSum.total,
    dueTodayAmount: dueTodaySum.total,
    dueTodayBills,
    dueTodayPayables,
    dueTodayCount: dueTodayBills.length + dueTodayPayables.length,
    plainOwed: plainOwedSum.total,
    installmentOwed: round2(installmentOwedSum.total),
    loanOwed: round2(loanOwedSum.total),
    totalDebt: round2(totalDebtSum.total),
    unpaidCount: unpaid.length,
    /** 汇率拿到没有：为 false 时下面的合计是不完整的，必须显式标注。 */
    ratesAvailable: rates !== null,
    /** 缺汇率因而未计入合计的币种（含未折算金额，供 UI 展示明细）。 */
    unconvertedCurrencies: Array.from(new Set([
      ...pendingSum.unconverted_currencies,
      ...overdueSum.unconverted_currencies,
      ...futureSum.unconverted_currencies,
      ...dueTodaySum.unconverted_currencies,
      ...installmentOwedSum.unconverted_currencies,
      ...loanOwedSum.unconverted_currencies,
      ...totalDebtSum.unconverted_currencies,
    ])).sort(),
    fx: {
      pending: pendingSum,
      overdue: overdueSum,
      future: futureSum,
      dueToday: dueTodaySum,
      plainOwed: plainOwedSum,
      installmentOwed: installmentOwedSum,
      loanOwed: loanOwedSum,
      totalDebt: totalDebtSum,
    },
    /** 当前口径下是否出现多币种，用于决定要不要展示币种构成。 */
    mixed: pendingSum.mixed,
  }
}

/**
 * 「今天需还款」列表：当天到期、尚未结清、且还有剩余待还的账单。
 *
 * computeMetrics 的 futureAmount 只统计未还清账单，但原始 bills 里仍可能混入
 * 已结清（computed_status === 'paid'）或剩余为 0 的记录；它们出现在当天列表里
 * 会引导用户点一个必然被 markBillAsPaid 拒绝的「立即还款」，所以这里显式过滤。
 */
export function getDueTodayBills(bills: BillDashboardItem[]): BillDashboardItem[] {
  return bills.filter(
    b => b.days_until_due === 0 && b.computed_status !== 'paid' && b.remaining_amount > 0
  )
}

/** 浮点结算精度容差（与服务端 remaining > 0.01 保持一致，排除已结清记录）。 */
const SETTLED_AMOUNT_EPSILON = 0.01

/** 统一计算固定支出剩余待付金额；缺失或非数值字段按约定静默兜底为 0。 */
export function payableRemaining(p: { amount: unknown; paid_amount?: unknown }): number {
  const amount = Number(p.amount)
  const paid = Number(p.paid_amount ?? 0)
  return Math.max(0, (Number.isFinite(amount) ? amount : 0) - (Number.isFinite(paid) ? paid : 0))
}

/** 当天到期、未结清且有剩余待付金额的固定支出列表。 */
export function getDueTodayPayables(payables: PayableWithStatus[]): PayableWithStatus[] {
  return payables.filter(
    p => p.days_until_due === 0 && p.status !== 'paid' && payableRemaining(p) > SETTLED_AMOUNT_EPSILON
  )
}

/** 卡数统计：{ holderId: count } */
export function countCardsByHolder(cards: Array<{ holder_id: string }>): Record<string, number> {
  const map: Record<string, number> = {}
  for (const c of cards) {
    const hid = c.holder_id
    if (!hid) continue
    map[hid] = (map[hid] || 0) + 1
  }
  return map
}
