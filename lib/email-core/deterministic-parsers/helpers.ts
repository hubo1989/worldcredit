import { isExactDueDate } from '../due-date'
import { extractSenderDomain } from '../bank-aliases'

const MONTHS_EN: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
}

export function formatIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  return isExactDueDate(iso) ? iso : null
}

export function formatYearMonth(year: number, month: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || year < 2000 || year > 2100 || month < 1 || month > 12) {
    return null
  }
  return `${year}-${String(month).padStart(2, '0')}`
}

/** 解析 YYYY-MM-DD / YYYY/MM/DD / YYYY年M月D日 */
export function parseYmdDate(raw: string | null | undefined): string | null {
  if (!raw) return null
  const m = raw.match(/(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})\s*日?/)
  if (!m) return null
  return formatIsoDate(Number(m[1]), Number(m[2]), Number(m[3]))
}

/** 解析月日（M月D日）并结合账单月推导跨年年份 */
export function parseMonthDayWithBillMonth(raw: string | null | undefined, billMonth: string | null | undefined): string | null {
  if (!raw || !billMonth || !/^\d{4}-(0[1-9]|1[0-2])$/.test(billMonth)) return null
  const full = parseYmdDate(raw)
  if (full) return full
  const m = raw.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/)
  if (!m) return null
  const billYear = Number(billMonth.slice(0, 4))
  const billMon = Number(billMonth.slice(5, 7))
  const dueMon = Number(m[1])
  const dueDay = Number(m[2])
  const dueYear = dueMon < billMon ? billYear + 1 : billYear
  return formatIsoDate(dueYear, dueMon, dueDay)
}

/** 解析英文日期：Sep 15, 2026 / September 15, 2026 / 15 Sep 2026 / MM/DD/YYYY (when allowUsSlash) */
export function parseEnglishDate(
  raw: string | null | undefined,
  options?: { allowUsSlash?: boolean; allowDmySlash?: boolean },
): string | null {
  if (!raw) return null
  const ymd = parseYmdDate(raw)
  if (ymd) return ymd

  // Month DD, YYYY (e.g. Sep 15, 2026 or September 15 2026)
  const mdyText = raw.match(/\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/)
  if (mdyText) {
    const mon = MONTHS_EN[mdyText[1].toLowerCase()]
    if (mon) return formatIsoDate(Number(mdyText[3]), mon, Number(mdyText[2]))
  }

  // DD Month YYYY (e.g. 15 Sep 2026 or 15 September 2026)
  const dmyText = raw.match(/\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\b/)
  if (dmyText) {
    const mon = MONTHS_EN[dmyText[2].toLowerCase()]
    if (mon) return formatIsoDate(Number(dmyText[3]), mon, Number(dmyText[1]))
  }

  // Numeric slash MM/DD/YYYY or DD/MM/YYYY
  const slash = raw.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/)
  if (slash) {
    const a = Number(slash[1])
    const b = Number(slash[2])
    const year = Number(slash[3])
    if (options?.allowUsSlash && !options?.allowDmySlash) {
      return formatIsoDate(year, a, b)
    }
    if (options?.allowDmySlash && !options?.allowUsSlash) {
      return formatIsoDate(year, b, a)
    }
    if (a > 12 && b <= 12) return formatIsoDate(year, b, a)
    if (b > 12 && a <= 12) return formatIsoDate(year, a, b)
  }

  return null
}

/** 提取数字金额（支持 ¥ / ￥ / $ / HK$ / US$ / RMB / CNY / USD / HKD / 千分位逗号 / 负号 / 括号负数 / CR 贷方余额） */
export function parseAmountValue(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined
  let working = raw.trim()
  let isCredit = false

  if (/\(CR\)|(?<=[\d\s])(?:CR|CREDIT)\b/i.test(working)) {
    isCredit = true
    working = working.replace(/\(CR\)|(?<=[\d\s])(?:CR|CREDIT)\b/gi, ' ')
  }
  const parenMatch = working.trim().match(/^\(([^()]+)\)$/)
  if (parenMatch) {
    isCredit = true
    working = parenMatch[1]
  }

  const cleaned = working
    .replace(/(?:RMB|CNY|USD|HKD|HK\$|US\$|[¥￥$€£])/gi, ' ')
    .replace(/\s+/g, '')
    .replace(/,/g, '')
  const m = cleaned.match(/^([+-]?\d+(?:\.\d{1,2})?)$/)
  if (!m) return undefined
  let num = Number(m[1])
  if (!Number.isFinite(num)) return undefined
  if (isCredit && num > 0) num = -num
  return num === 0 ? 0 : num
}

/** 从标签后提取金额（支持中间有冒号、空格、竖线、换行、货币符） */
export function extractLabeledAmount(text: string, labelPattern: RegExp): number | undefined {
  const m = text.match(labelPattern)
  if (!m || m[1] === undefined) return undefined
  return parseAmountValue(m[1])
}

/** 从标签后提取卡尾号（4-6 位数字） */
export function extractCardLast4(text: string, patterns: RegExp[]): string | null {
  for (const re of patterns) {
    const m = text.match(re)
    if (m && m[1] && /^\d{4,6}$/.test(m[1])) {
      return m[1]
    }
  }
  return null
}

/** 从标签或文本提取账单月 YYYY-MM */
export function extractBillMonth(text: string, fallbackDates?: Array<string | null | undefined>): string | undefined {
  // 2026年08月 / 2026年8月 / 2026/08 / 2026-08 (near 账单/Statement)
  const zhMatch = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月(?:信用卡|个人消费卡|电子)?(?:对)?账单/)
  if (zhMatch) {
    const ym = formatYearMonth(Number(zhMatch[1]), Number(zhMatch[2]))
    if (ym) return ym
  }
  const periodLabel = text.match(/(?:账单月份?|账期|Statement\s*(?:Period|Month))[\s:|：]*(\d{4})[年/-](\d{1,2})/i)
  if (periodLabel) {
    const ym = formatYearMonth(Number(periodLabel[1]), Number(periodLabel[2]))
    if (ym) return ym
  }
  const enMonth = text.match(/\b([A-Za-z]{3,9})[ \t]+(\d{4})[ \t]+(?:Monthly[ \t]+)?Statement\b/i)
  if (enMonth) {
    const mon = MONTHS_EN[enMonth[1].toLowerCase()]
    if (mon) {
      const ym = formatYearMonth(Number(enMonth[2]), mon)
      if (ym) return ym
    }
  }
  for (const d of fallbackDates ?? []) {
    if (d && /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(d)) {
      return d.slice(0, 7)
    }
  }
  return undefined
}

/** 检查发件人域名是否匹配目标根域 */
export function senderDomainMatches(fromEmail: string | null | undefined, domains: string[]): boolean {
  const domain = extractSenderDomain(fromEmail)
  if (!domain) return false
  return domains.some(d => domain === d || domain.endsWith(`.${d}`))
}

/** 高确定性非月结单通知（自动扣款计划/还款提醒/验证码/营销），命中时不走正式月结单确定性解析器 */
export const NON_STATEMENT_EXCLUSION_RE =
  /(?:\bautopay\s+(?:is\s+)?scheduled\b|\bautomatic\s+payment\s+scheduled\b|\bpayment\s+reminder\b|\bpayment\s+received\b|\bverification\s+code\b|\bone-time\s+password\b|自动还款(?:计划|通知|提醒)|自动扣款(?:计划|通知|提醒)|还款提醒|最后还款日提醒|已收到您的还款|验证码|动态码|天天抽奖|优惠券)/i
