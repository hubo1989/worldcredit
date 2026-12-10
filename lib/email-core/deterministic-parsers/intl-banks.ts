import type { BillParseResult } from '../types'
import {
  NON_STATEMENT_EXCLUSION_RE,
  extractBillMonth,
  extractCardLast4,
  extractLabeledAmount,
  parseEnglishDate,
  senderDomainMatches,
} from './helpers'
import type { DeterministicBankParser, DeterministicParserContext } from './types'

function resolveHsbcIdentity(ctx: DeterministicParserContext): { bankName: string; defaultCurrency: string; isHk: boolean } {
  const combined = `${ctx.subject ?? ''}\n${ctx.text}`
  if (
    senderDomainMatches(ctx.fromEmail, ['hsbc.com.hk']) ||
    /汇丰香港|匯豐香港|HSBC\s*HK|Hong\s*Kong|\bHKD\b|HK\$/i.test(combined)
  ) {
    return { bankName: '汇丰香港', defaultCurrency: 'HKD', isHk: true }
  }
  if (
    senderDomainMatches(ctx.fromEmail, ['hsbc.com.cn']) ||
    /汇丰中国|匯豐中國|HSBC\s*China/i.test(combined)
  ) {
    return { bankName: '汇丰中国', defaultCurrency: 'CNY', isHk: false }
  }
  return { bankName: 'HSBC', defaultCurrency: 'USD', isHk: false }
}

function resolveCitiIdentity(ctx: DeterministicParserContext): { bankName: string; defaultCurrency: string; isHk: boolean } {
  const combined = `${ctx.subject ?? ''}\n${ctx.text}`
  if (
    senderDomainMatches(ctx.fromEmail, ['citibank.com.hk']) ||
    /花旗香港|Citibank\s*HK|Citi\s*HK|\bHKD\b|HK\$/i.test(combined)
  ) {
    return { bankName: 'Citibank HK', defaultCurrency: 'HKD', isHk: true }
  }
  if (
    senderDomainMatches(ctx.fromEmail, ['citibank.com.cn']) ||
    /花旗中国|Citibank\s*China/i.test(combined)
  ) {
    return { bankName: '花旗中国', defaultCurrency: 'CNY', isHk: false }
  }
  return { bankName: 'Citibank', defaultCurrency: 'USD', isHk: false }
}

const INTL_CARD_LAST4_PATTERNS: RegExp[] = [
  /(?:Account\s*(?:Number\s*)?ending\s*(?:in)?|Card\s*(?:Number\s*)?ending\s*(?:in)?|Ending\s*in|卡號尾數|卡号尾号|尾号)[：:\s|*(?:]*(?:\*{2,}|x{2,}|•{2,}|-)?(\d{4,6})\b/i,
  /\(\s*(?:x{2,}|\*{2,})?(\d{4,6})\s*\)/i,
]

export const chaseDeterministicParser: DeterministicBankParser = {
  id: 'chase',
  bankName: 'Chase',
  match(ctx) {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    if (NON_STATEMENT_EXCLUSION_RE.test(combined)) return false
    const hasBrand = senderDomainMatches(ctx.fromEmail, ['chase.com', 'jpmorgan.com']) || /\bChase\b|JPMorgan\s*Chase/i.test(combined)
    if (!hasBrand) return false
    return /(?:statement\s+is\s+ready|credit\s+card\s+statement|New\s+balance|Statement\s+balance|Payment\s+due\s+date)/i.test(combined)
  },
  parse(ctx): BillParseResult | null {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    const dueMatch = combined.match(/Payment\s+due\s+date[：:\s|]*([^\n|]{5,30})/i)
    const dueDate = dueMatch ? parseEnglishDate(dueMatch[1], { allowUsSlash: true }) : null

    const stmtDateMatch = combined.match(/(?:Statement\s+date|Closing\s+date)[：:\s|]*([^\n|]{5,30})/i)
    const statementDate = stmtDateMatch ? parseEnglishDate(stmtDateMatch[1], { allowUsSlash: true }) : null

    const billMonth = extractBillMonth(combined, [statementDate, dueDate])
    if (!billMonth) return null

    const billAmount = extractLabeledAmount(
      ctx.text,
      /(?:New\s+balance|Statement\s+balance|Total\s+balance)[：:\s|]*(\(?\s*[+-]?\s*(?:US\$|\$|USD)?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)/i,
    )
    if (billAmount === undefined) return null

    const minPayment =
      extractLabeledAmount(
        ctx.text,
        /(?:Minimum\s+payment\s+due|Minimum\s+payment)[：:\s|]*(?:US\$|\$|USD)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    const creditLimit =
      extractLabeledAmount(
        ctx.text,
        /(?:Credit\s+limit|Credit\s+access\s+line|Total\s+credit\s+line)[：:\s|]*(?:US\$|\$|USD)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    return {
      is_bill: true,
      email_kind: 'statement',
      bank_name: 'Chase',
      statement_scope: 'single_card',
      card_last4: extractCardLast4(combined, INTL_CARD_LAST4_PATTERNS),
      bill_month: billMonth,
      statement_date: statementDate,
      due_date: dueDate,
      due_date_status: dueDate ? 'exact' : 'missing',
      credit_limit: creditLimit,
      bill_amount: billAmount,
      min_payment: minPayment,
      currency: 'USD',
      confidence: 0.96,
    }
  },
}

export const amexDeterministicParser: DeterministicBankParser = {
  id: 'amex',
  bankName: 'American Express',
  match(ctx) {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    if (NON_STATEMENT_EXCLUSION_RE.test(combined)) return false
    const hasBrand =
      senderDomainMatches(ctx.fromEmail, ['aexp.com', 'americanexpress.com']) ||
      /\bAmerican\s+Express\b|\bAmex\b/i.test(combined)
    if (!hasBrand) return false
    return /(?:statement\s+is\s+ready|monthly\s+statement|New\s+Balance|Total\s+Balance|Closing\s+Date|Payment\s+Due\s+Date|Please\s+Pay\s+By)/i.test(combined)
  },
  parse(ctx): BillParseResult | null {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    const isHk = /\bHKD\b|HK\$/i.test(combined)
    const dateOpts = isHk ? { allowDmySlash: true } : { allowUsSlash: true }

    const dueMatch = combined.match(/(?:Payment\s+Due\s+Date|Please\s+Pay\s+By|Due\s+Date)[：:\s|]*([^\n|]{5,30})/i)
    const dueDate = dueMatch ? parseEnglishDate(dueMatch[1], dateOpts) : null

    const stmtDateMatch = combined.match(/(?:Closing\s+Date|Statement\s+Date)[：:\s|]*([^\n|]{5,30})/i)
    const statementDate = stmtDateMatch ? parseEnglishDate(stmtDateMatch[1], dateOpts) : null

    const billMonth = extractBillMonth(combined, [statementDate, dueDate])
    if (!billMonth) return null

    const billAmount = extractLabeledAmount(
      ctx.text,
      /(?:New\s+Balance|Total\s+Balance|Statement\s+Balance)[：:\s|]*(\(?\s*[+-]?\s*(?:HK\$|US\$|HKD|USD|\$)?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)/i,
    )
    if (billAmount === undefined) return null

    const minPayment =
      extractLabeledAmount(
        ctx.text,
        /(?:Minimum\s+Payment\s+Due|Minimum\s+Payment)[：:\s|]*(?:HK\$|US\$|HKD|USD|\$)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    const creditLimit =
      extractLabeledAmount(
        ctx.text,
        /(?:Credit\s+Limit)[：:\s|]*(?:HK\$|US\$|HKD|USD|\$)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    return {
      is_bill: true,
      email_kind: 'statement',
      bank_name: 'American Express',
      statement_scope: 'single_card',
      card_last4: extractCardLast4(combined, INTL_CARD_LAST4_PATTERNS),
      bill_month: billMonth,
      statement_date: statementDate,
      due_date: dueDate,
      due_date_status: dueDate ? 'exact' : 'missing',
      credit_limit: creditLimit,
      bill_amount: billAmount,
      min_payment: minPayment,
      currency: isHk ? 'HKD' : 'USD',
      confidence: 0.96,
    }
  },
}

export const hsbcDeterministicParser: DeterministicBankParser = {
  id: 'hsbc',
  bankName: 'HSBC',
  match(ctx) {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    if (NON_STATEMENT_EXCLUSION_RE.test(combined)) return false
    const hasBrand =
      senderDomainMatches(ctx.fromEmail, ['hsbc.com.hk', 'hsbc.com.cn', 'hsbc.com', 'hsbc.co.uk']) ||
      /\bHSBC\b|汇丰|匯豐/i.test(combined)
    if (!hasBrand) return false
    return /(?:eStatement|Monthly\s+Statement|Credit\s+Card\s+Statement|電子月結單|电子月结单|Statement\s+Balance|結欠總額|本期应还)/i.test(combined)
  },
  parse(ctx): BillParseResult | null {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    const { bankName, defaultCurrency, isHk } = resolveHsbcIdentity(ctx)
    const dateOpts = isHk ? { allowDmySlash: true } : { allowUsSlash: true }

    const dueMatch = combined.match(/(?:Payment\s+Due\s+Date|繳款到期日|到期還款日|最后还款日|到期还款日)[：:\s|]*([^\n|]{5,30})/i)
    const dueDate = dueMatch ? parseEnglishDate(dueMatch[1], dateOpts) : null

    const stmtDateMatch = combined.match(/(?:Statement\s+Date|結單日期|账单日)[：:\s|]*([^\n|]{5,30})/i)
    const statementDate = stmtDateMatch ? parseEnglishDate(stmtDateMatch[1], dateOpts) : null

    const billMonth = extractBillMonth(combined, [statementDate, dueDate])
    if (!billMonth) return null

    const billAmount = extractLabeledAmount(
      ctx.text,
      /(?:Statement\s+Balance|New\s+Balance|Current\s+Balance|結欠總額|本期結欠|本期应还款额|本期应还金额)[：:\s|]*(\(?\s*[+-]?\s*(?:HK\$|US\$|HKD|USD|RMB|CNY|[¥￥$])?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)/i,
    )
    if (billAmount === undefined) return null

    const minPayment =
      extractLabeledAmount(
        ctx.text,
        /(?:Minimum\s+Payment(?:\s+Due)?|最低還款額|最低还款额)[：:\s|]*(?:HK\$|US\$|HKD|USD|RMB|CNY|[¥￥$])?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    const creditLimit =
      extractLabeledAmount(
        ctx.text,
        /(?:Credit\s+Limit|信用額度|信用额度)[：:\s|]*(?:HK\$|US\$|HKD|USD|RMB|CNY|[¥￥$])?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    return {
      is_bill: true,
      email_kind: 'statement',
      bank_name: bankName,
      statement_scope: 'single_card',
      card_last4: extractCardLast4(combined, INTL_CARD_LAST4_PATTERNS),
      bill_month: billMonth,
      statement_date: statementDate,
      due_date: dueDate,
      due_date_status: dueDate ? 'exact' : 'missing',
      credit_limit: creditLimit,
      bill_amount: billAmount,
      min_payment: minPayment,
      currency: defaultCurrency,
      confidence: 0.95,
    }
  },
}

export const citiDeterministicParser: DeterministicBankParser = {
  id: 'citi',
  bankName: 'Citibank',
  match(ctx) {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    if (NON_STATEMENT_EXCLUSION_RE.test(combined)) return false
    const hasBrand =
      senderDomainMatches(ctx.fromEmail, ['citibank.com.hk', 'citibank.com.cn', 'citi.com', 'citibank.com', 'citicards.com']) ||
      /\bCitibank\b|\bCiti\b|花旗/i.test(combined)
    if (!hasBrand) return false
    return /(?:Monthly\s+Statement|Credit\s+Card\s+Statement|e-Statement|電子月結單|电子月结单|New\s+Balance|Statement\s+Balance|Payment\s+Due\s+Date|到期還款日)/i.test(combined)
  },
  parse(ctx): BillParseResult | null {
    const combined = `${ctx.subject ?? ''}\n${ctx.text}`
    const { bankName, defaultCurrency, isHk } = resolveCitiIdentity(ctx)
    const dateOpts = isHk ? { allowDmySlash: true } : { allowUsSlash: true }

    const dueMatch = combined.match(/(?:Payment\s+Due\s+Date|到期還款日|最后还款日|到期还款日)[：:\s|]*([^\n|]{5,30})/i)
    const dueDate = dueMatch ? parseEnglishDate(dueMatch[1], dateOpts) : null

    const stmtDateMatch = combined.match(/(?:Statement\s+Date|Closing\s+Date|結單日期|账单日)[：:\s|]*([^\n|]{5,30})/i)
    const statementDate = stmtDateMatch ? parseEnglishDate(stmtDateMatch[1], dateOpts) : null

    const billMonth = extractBillMonth(combined, [statementDate, dueDate])
    if (!billMonth) return null

    const billAmount = extractLabeledAmount(
      ctx.text,
      /(?:New\s+Balance|Statement\s+Balance|Total\s+Balance|結欠總額|本期應還|本期应还款额)[：:\s|]*(\(?\s*[+-]?\s*(?:HK\$|US\$|HKD|USD|RMB|CNY|[¥￥$])?\s*[+-]?[0-9,]+(?:\.[0-9]{1,2})?\s*\)?(?:\s*(?:\(CR\)|CR\b))?)/i,
    )
    if (billAmount === undefined) return null

    const minPayment =
      extractLabeledAmount(
        ctx.text,
        /(?:Minimum\s+Payment(?:\s+Due)?|最低還款額|最低还款额)[：:\s|]*(?:HK\$|US\$|HKD|USD|RMB|CNY|[¥￥$])?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    const creditLimit =
      extractLabeledAmount(
        ctx.text,
        /(?:Credit\s+Limit|信用額度|信用额度)[：:\s|]*(?:HK\$|US\$|HKD|USD|RMB|CNY|[¥￥$])?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i,
      ) ?? null

    return {
      is_bill: true,
      email_kind: 'statement',
      bank_name: bankName,
      statement_scope: 'single_card',
      card_last4: extractCardLast4(combined, INTL_CARD_LAST4_PATTERNS),
      bill_month: billMonth,
      statement_date: statementDate,
      due_date: dueDate,
      due_date_status: dueDate ? 'exact' : 'missing',
      credit_limit: creditLimit,
      bill_amount: billAmount,
      min_payment: minPayment,
      currency: defaultCurrency,
      confidence: 0.95,
    }
  },
}

export const intlBankParsers: DeterministicBankParser[] = [
  chaseDeterministicParser,
  amexDeterministicParser,
  hsbcDeterministicParser,
  citiDeterministicParser,
]
