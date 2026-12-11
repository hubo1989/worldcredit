import { isCmbStatement, parseCmbStatement } from '../cmb'
import type { BillParseResult } from '../types'
import {
  NON_STATEMENT_EXCLUSION_RE,
  extractBillMonth,
  extractCardLast4,
  extractLabeledAmount,
  parseAmountValue,
  parseMonthDayWithBillMonth,
  parseYmdDate,
  senderDomainMatches,
} from './helpers'
import type { DeterministicBankParser, DeterministicParserContext } from './types'

const FOREIGN_CURRENCY_HINT_RE =
  /\b(?:USD|HKD|EUR|JPY|GBP|AUD|SGD|CAD|CHF|NZD|KRW|TWD|MYR|THB)\b|美元|美金|港币|港元|外币|双币|欧元|日元|[$€£]/i

export const cmbDeterministicParser: DeterministicBankParser = {
  id: 'cmb',
  bankName: '招商银行',
  match(ctx) {
    // 现有 CMB 解析器仅支持单币种人民币；双币种或非正式月结单通知直接回退 LLM
    if (FOREIGN_CURRENCY_HINT_RE.test(ctx.text)) return false
    if (NON_STATEMENT_EXCLUSION_RE.test(`${ctx.subject ?? ''}\n${ctx.text}`)) return false
    return isCmbStatement({ fromEmail: ctx.fromEmail, subject: ctx.subject, text: ctx.text })
  },
  parse(ctx) {
    return parseCmbStatement(ctx.text)
  },
}

interface ChineseBankSpec {
  id: string
  bankName: string
  domains: string[]
  brandRe: RegExp
  keywordRe: RegExp
  excludeRe?: RegExp
  defaultScope?: 'single_card' | 'account_merged'
}

const CN_BANK_SPECS: ChineseBankSpec[] = [
  {
    id: 'icbc',
    bankName: '工商银行',
    domains: ['icbc.com.cn'],
    brandRe: /中国工商银行|工商银行|\bICBC\b|牡丹(?:信用卡|卡)/i,
    keywordRe: /电子对账单|信用卡对账单|本期应还款额|到期还款日|最后还款日/,
  },
  {
    id: 'abc',
    bankName: '农业银行',
    domains: ['abchina.com'],
    brandRe: /中国农业银行|农业银行|\bABC\b|金穗(?:信用卡|贷记卡)/i,
    keywordRe: /电子对账单|电子账单|信用卡账单|本期应还款额|到期还款日|最后还款日/,
  },
  {
    id: 'boc',
    bankName: '中国银行',
    domains: ['boc.cn', 'bankofchina.com'],
    excludeRe: /中银香港|\bBOCHK\b|Bank of China\s*\(Hong Kong\)/i,
    brandRe: /中国银行|\bBOC\b|长城(?:信用卡|卡)/i,
    keywordRe: /信用卡电子账单|电子对账单|信用卡对账单|本期应还款额|到期还款日|最后还款日/,
  },
  {
    id: 'ccb',
    bankName: '建设银行',
    domains: ['ccb.com'],
    brandRe: /中国建设银行|建设银行|\bCCB\b|龙卡(?:信用卡|贷记卡)/i,
    keywordRe: /电子账单|电子对账单|信用卡账单|本期应还款额|到期还款日|最后还款日/,
  },
  {
    id: 'bocom',
    bankName: '交通银行',
    domains: ['bankcomm.com', '95559.com.cn'],
    brandRe: /交通银行|\bBOCOM\b|\bBankComm\b|太平洋信用卡/i,
    keywordRe: /电子账单|电子对账单|信用卡账单|本期应还款额|到期还款日|最后还款日/,
  },
  {
    id: 'psbc',
    bankName: '邮储银行',
    domains: ['psbc.com'],
    brandRe: /中国邮政储蓄银行|邮政储蓄银行|邮储银行|\bPSBC\b/i,
    keywordRe: /电子账单|电子对账单|信用卡账单|本期应还款额|到期还款日|最后还款日/,
  },
]

const CARD_LAST4_PATTERNS: RegExp[] = [
  /(?:卡号末?四位|卡号尾号|信用卡尾号|尾号|Card\s*(?:No\.?|Number)?\s*(?:ending\s*in)?)[：:\s|*(?:]*(?:\*{2,}|x{2,}|•{2,})?(\d{4})\b/i,
  /\b\d{4}\*{4,8}(\d{4})\b/,
  /\*{4,}(\d{4})\b/,
]

interface CurrencyLineMatch {
  currency: string
  billAmount: number
  minPayment: number | null
}

/** 提取多币种汇总行（如 "人民币 | 12,345.67 | 1,234.57" 或 "美元(USD) 本期应还 $320.00 最低还款 $32.00"） */
function extractDualCurrencyRows(text: string): CurrencyLineMatch[] {
  const results: CurrencyLineMatch[] = []
  const seen = new Set<string>()

  // 1. 表格行形态：币种标签 | 本期应还 | 最低还款
  const rowPatterns: Array<{ currency: string; re: RegExp }> = [
    {
      currency: 'CNY',
      re: /(?:人民币(?:\s*\(?RMB\)?)?|\bCNY\b|\bRMB\b)\s*[|｜:\s]+(\(?\s*[+-]?\s*(?:RMB|CNY|[¥￥])?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)\s*[|｜\s]+(?:RMB|CNY|[¥￥])?\s*([0-9,]+(?:\.[0-9]{1,2})?)/gi,
    },
    {
      currency: 'USD',
      re: /(?:美元(?:\s*\(?USD\)?)?|\bUSD\b)\s*[|｜:\s]+(\(?\s*[+-]?\s*(?:USD|US\$|\$)?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)\s*[|｜\s]+(?:USD|US\$|\$)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/gi,
    },
    {
      currency: 'HKD',
      re: /(?:港币|港元|\bHKD\b)\s*[|｜:\s]+(\(?\s*[+-]?\s*(?:HKD|HK\$|\$)?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)\s*[|｜\s]+(?:HKD|HK\$|\$)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/gi,
    },
  ]

  for (const { currency, re } of rowPatterns) {
    const m = re.exec(text)
    if (!m) continue
    const billAmount = parseAmountValue(m[1])
    const minPayment = parseAmountValue(m[2]) ?? null
    if (billAmount !== undefined && !seen.has(currency)) {
      seen.add(currency)
      results.push({ currency, billAmount, minPayment })
    }
  }

  return results
}

function parseChineseBankStatement(spec: ChineseBankSpec, ctx: DeterministicParserContext): BillParseResult | BillParseResult[] | null {
  const combined = `${ctx.subject ?? ''}\n${ctx.text}`

  // 1. 账单日（白纸黑字）
  const stmtDateMatch = combined.match(/(?:账单日|账单生成日|Statement\s*Date)[：:\s|]*([^\n|]{6,20})/i)
  const statementDate = stmtDateMatch ? parseYmdDate(stmtDateMatch[1]) : null
  const stmtDayMatch = combined.match(/(?:账单日|每月账单日)[：:\s|]*(?:每月)?(\d{1,2})\s*日/)
  const statementDay = stmtDayMatch
    ? (() => {
        const d = Number(stmtDayMatch[1])
        return Number.isInteger(d) && d >= 1 && d <= 31 ? d : null
      })()
    : statementDate
      ? Number(statementDate.slice(8, 10))
      : null

  // 2. 账单月
  const billMonth = extractBillMonth(combined, [statementDate])
  if (!billMonth) return null

  // 3. 到期还款日
  const dueRawMatch = combined.match(/(?:到期还款日|最后还款日|还款截止日|Payment\s*Due\s*Date)[：:\s|]*([^\n|]{4,25})/i)
  const dueDate = dueRawMatch
    ? parseYmdDate(dueRawMatch[1]) ?? parseMonthDayWithBillMonth(dueRawMatch[1], billMonth)
    : null
  const dueDateStatus: 'exact' | 'missing' = dueDate ? 'exact' : 'missing'

  // 4. 卡尾号 & 信用额度
  const cardLast4 = extractCardLast4(combined, CARD_LAST4_PATTERNS)
  const creditLimit =
    extractLabeledAmount(
      combined,
      /(?:信用额度|固定额度|可用信用额度|Credit\s*Limit)[：:\s|]*(?:RMB|CNY|USD|[¥￥$])?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
    ) ?? null

  // 5. 优先检查双币种汇总表格行
  const dualRows = extractDualCurrencyRows(ctx.text)
  if (dualRows.length >= 2) {
    return dualRows.map(row => ({
      is_bill: true,
      email_kind: 'statement',
      bank_name: spec.bankName,
      statement_scope: spec.defaultScope ?? 'account_merged',
      card_last4: cardLast4,
      bill_month: billMonth,
      statement_date: statementDate,
      statement_day: statementDay,
      due_date: dueDate,
      due_date_status: dueDateStatus,
      credit_limit: row.currency === 'CNY' ? creditLimit : null,
      bill_amount: row.billAmount,
      min_payment: row.minPayment,
      currency: row.currency,
      confidence: 0.96,
    }))
  }

  // 6. 单币种：若正文中出现多币种线索（美元/USD/港币/HKD）但未成功结构化拆分，回退 LLM 防止漏币种
  if (/\b(?:USD|HKD|EUR|JPY)\b|美元|美金|港币|港元/i.test(ctx.text)) {
    return null
  }

  const billAmount = extractLabeledAmount(
    ctx.text,
    /(?:本期应还款总额|本期应还款额|本期应还金额|本期应还|应还款总额|应还款额|New\s*Balance)[：:\s|]*(\(?\s*[+-]?\s*(?:RMB|CNY|[¥￥])?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)/i,
  )
  if (billAmount === undefined) return null

  const minPayment =
    extractLabeledAmount(
      ctx.text,
      /(?:本期最低还款额|最低还款额|Min\.?\s*Payment)[：:\s|]*(?:RMB|CNY|[¥￥])?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
    ) ?? null

  return {
    is_bill: true,
    email_kind: 'statement',
    bank_name: spec.bankName,
    statement_scope: spec.defaultScope ?? 'account_merged',
    card_last4: cardLast4,
    bill_month: billMonth,
    statement_date: statementDate,
    statement_day: statementDay,
    due_date: dueDate,
    due_date_status: dueDateStatus,
    credit_limit: creditLimit,
    bill_amount: billAmount,
    min_payment: minPayment,
    currency: 'CNY',
    confidence: 0.96,
  }
}

export const cnBankParsers: DeterministicBankParser[] = [
  cmbDeterministicParser,
  ...CN_BANK_SPECS.map<DeterministicBankParser>(spec => ({
    id: spec.id,
    bankName: spec.bankName,
    match(ctx) {
      const combined = `${ctx.subject ?? ''}\n${ctx.text}`
      if (NON_STATEMENT_EXCLUSION_RE.test(combined)) return false
      if (spec.excludeRe && spec.excludeRe.test(combined)) return false
      const hasBrand = senderDomainMatches(ctx.fromEmail, spec.domains) || spec.brandRe.test(combined)
      if (!hasBrand) return false
      return spec.keywordRe.test(combined)
    },
    parse(ctx) {
      return parseChineseBankStatement(spec, ctx)
    },
  })),
]
