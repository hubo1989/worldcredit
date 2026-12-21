// 截图账单导入的公共规则（客户端与服务端共用，零外部依赖）。
//
// 截图导入只需具备「账单金额 + 账单日 + 卡号 + 银行 + 持卡人」等基础要素即可入账：
// - 允许缺少还款截止日（due_date），确认入账时按卡片还款日规则自动推算；
// - 仅有账单日（statement_date 或 statement_day）时自动补齐 bill_month 与 statement_date。

const EXACT_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const BILL_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/

export function isExactCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const m = EXACT_DATE_RE.exec(value.trim())
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const utc = new Date(Date.UTC(year, month - 1, day))
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  )
}

export function isValidBillMonthString(value: unknown): value is string {
  return typeof value === 'string' && BILL_MONTH_RE.test(value.trim())
}

/**
 * 判断草稿是否来自截图导入（Web/iOS 截图上传，或 iOS Share Extension 非 PDF 图片分享）。
 */
export function isScreenshotDraftSource(
  sourceType?: string | null,
  sourceLabel?: string | null,
): boolean {
  if (sourceType === 'image') return true
  if (sourceType === 'share_ios') {
    const label = (sourceLabel ?? '').trim().toLowerCase()
    return !label.endsWith('.pdf')
  }
  return false
}

function lastDayOfMonthUtc(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate()
}

function formatYyyyMm(year: number, month1To12: number): string {
  return `${String(year).padStart(4, '0')}-${String(month1To12).padStart(2, '0')}`
}

function formatYyyyMmDd(year: number, month1To12: number, day: number): string {
  return `${formatYyyyMm(year, month1To12)}-${String(day).padStart(2, '0')}`
}

function clampDayInMonth(billMonth: string, day: number): string {
  const m = BILL_MONTH_RE.exec(billMonth.trim())
  if (!m) return billMonth
  const year = Number(m[1])
  const month = Number(m[2])
  const clamped = Math.min(Math.max(1, Math.trunc(day)), lastDayOfMonthUtc(year, month))
  return formatYyyyMmDd(year, month, clamped)
}

function addCalendarDaysUtc(dateStr: string, days: number): string {
  const m = EXACT_DATE_RE.exec(dateStr.trim())
  if (!m) return dateStr
  const utc = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Math.trunc(days)))
  return formatYyyyMmDd(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate())
}

function shiftMonth(year: number, month1To12: number, deltaMonths: number): { year: number; month: number } {
  const zeroBased = year * 12 + (month1To12 - 1) + deltaMonths
  const nextYear = Math.floor(zeroBased / 12)
  const nextMonth = ((zeroBased % 12) + 12) % 12 + 1
  return { year: nextYear, month: nextMonth }
}

export interface ResolvedStatementPeriod {
  billMonth?: string
  statementDate?: string
  statementDay?: number | null
}

/**
 * 在已有 statement_date / statement_day / bill_month 之间互相补全：
 * 1) 有确切 statement_date → 自动补 bill_month 与 statement_day；
 * 2) 有 bill_month + statement_day → 自动补 statement_date；
 * 3) 仅有 statement_day（如截图只写「账单日：每月15日」）→ 结合 referenceDate 推算最近一期已出账单的 bill_month 与 statement_date。
 */
export function resolveStatementPeriodFromBillingDay(params: {
  billMonth?: string | null
  statementDate?: string | null
  statementDay?: number | null
  referenceDate?: string | null
}): ResolvedStatementPeriod {
  const rawMonth = typeof params.billMonth === 'string' ? params.billMonth.trim() : ''
  const validMonth = isValidBillMonthString(rawMonth) ? rawMonth : undefined

  const rawStmtDate = typeof params.statementDate === 'string' ? params.statementDate.trim() : ''
  const validStmtDate = isExactCalendarDate(rawStmtDate) ? rawStmtDate : undefined

  const validDay =
    typeof params.statementDay === 'number' &&
    Number.isInteger(params.statementDay) &&
    params.statementDay >= 1 &&
    params.statementDay <= 31
      ? params.statementDay
      : null

  if (validStmtDate) {
    const dayFromDate = Number(validStmtDate.slice(8, 10))
    return {
      billMonth: validMonth ?? validStmtDate.slice(0, 7),
      statementDate: validStmtDate,
      statementDay: validDay ?? dayFromDate,
    }
  }

  if (validMonth) {
    return {
      billMonth: validMonth,
      statementDate: validDay ? clampDayInMonth(validMonth, validDay) : undefined,
      statementDay: validDay,
    }
  }

  if (validDay && params.referenceDate && isExactCalendarDate(params.referenceDate)) {
    const refY = Number(params.referenceDate.slice(0, 4))
    const refM = Number(params.referenceDate.slice(5, 7))
    const refD = Number(params.referenceDate.slice(8, 10))
    const target = validDay <= refD ? { year: refY, month: refM } : shiftMonth(refY, refM, -1)
    const derivedMonth = formatYyyyMm(target.year, target.month)
    return {
      billMonth: derivedMonth,
      statementDate: clampDayInMonth(derivedMonth, validDay),
      statementDay: validDay,
    }
  }

  return {
    billMonth: validMonth,
    statementDate: validStmtDate,
    statementDay: validDay,
  }
}

export type CardDueType = 'fixed' | 'after_billing' | 'fixed_before_billing'

/**
 * 截图导入缺还款日时，按卡片的还款日规则推算 YYYY-MM-DD（纯 UTC 日历日，零时区漂移）。
 *
 * - `fixed`：账单月次月固定日；
 * - `fixed_before_billing`：账单月当月固定日；
 * - `after_billing`（默认，宽限天数默认 20 天）：优先以截图中明确的 `statementDate` 加 N 天，
 *   否则以 `billMonth` 对应的 `billingDay` 加 N 天。
 */
export function deriveDueDateForScreenshot(params: {
  billMonth: string
  statementDate?: string | null
  billingDay?: number | null
  dueType?: CardDueType | string | null
  dueValue?: number | null
}): string {
  const m = BILL_MONTH_RE.exec(params.billMonth.trim())
  if (!m) {
    return isExactCalendarDate(params.statementDate) ? params.statementDate : `${params.billMonth}-28`
  }
  const year = Number(m[1])
  const month = Number(m[2])
  const dueType: CardDueType =
    params.dueType === 'fixed' || params.dueType === 'fixed_before_billing'
      ? params.dueType
      : 'after_billing'
  const rawValue = typeof params.dueValue === 'number' && Number.isFinite(params.dueValue) && params.dueValue > 0
    ? Math.trunc(params.dueValue)
    : 20

  if (dueType === 'fixed') {
    const next = shiftMonth(year, month, 1)
    const day = Math.min(rawValue, lastDayOfMonthUtc(next.year, next.month))
    return formatYyyyMmDd(next.year, next.month, day)
  }

  if (dueType === 'fixed_before_billing') {
    const day = Math.min(rawValue, lastDayOfMonthUtc(year, month))
    return formatYyyyMmDd(year, month, day)
  }

  const baseDate = isExactCalendarDate(params.statementDate)
    ? params.statementDate
    : clampDayInMonth(
        params.billMonth,
        typeof params.billingDay === 'number' && params.billingDay >= 1 && params.billingDay <= 31
          ? params.billingDay
          : 1,
      )
  return addCalendarDaysUtc(baseDate, rawValue)
}
