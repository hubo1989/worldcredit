import { isExactDueDate } from '../due-date'
import { validateParsedStatement } from '../post-validation'
import type { BillParseResult, MultimodalParseEnvelope, ParsedStatementItem } from '../types'
import { cnBankParsers } from './cn-banks'
import { intlBankParsers } from './intl-banks'
import type { DeterministicBankParser, DeterministicParseOutcome, DeterministicParserContext } from './types'

export const DETERMINISTIC_BANK_PARSERS: DeterministicBankParser[] = [
  ...cnBankParsers,
  ...intlBankParsers,
]

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const CURRENCY_RE = /^[A-Z]{3}$/

function toParsedStatementItem(raw: BillParseResult): ParsedStatementItem {
  return {
    ...raw,
    is_bill: true,
    email_kind: 'statement',
    currency: raw.currency?.trim().toUpperCase(),
    due_date: raw.due_date_status === 'exact' && isExactDueDate(raw.due_date) ? raw.due_date.trim() : null,
    due_date_status:
      raw.due_date_status === 'exact' && isExactDueDate(raw.due_date)
        ? 'exact'
        : raw.due_date_status === 'ambiguous_or_grace_only'
          ? 'ambiguous_or_grace_only'
          : 'missing',
    warnings: [],
  }
}

function validateDeterministicItem(item: ParsedStatementItem): string | null {
  if (!item.bank_name?.trim()) return '缺少银行名称'
  if (!item.bill_month || !MONTH_RE.test(item.bill_month)) return '缺少或无效的账单月'
  if (typeof item.bill_amount !== 'number' || !Number.isFinite(item.bill_amount)) return '缺少或无效的应还金额'
  if (!item.currency || !CURRENCY_RE.test(item.currency)) return '缺少或无效的币种'

  if (item.bill_amount > 0 && (item.due_date_status !== 'exact' || !isExactDueDate(item.due_date))) {
    return '正数应还账单缺少确切还款日'
  }
  if (
    item.min_payment != null &&
    Number.isFinite(item.min_payment) &&
    item.bill_amount > 0 &&
    item.min_payment > item.bill_amount
  ) {
    return '最低还款额大于本期应还金额，疑似列错位'
  }
  if (item.credit_limit != null && (!Number.isFinite(item.credit_limit) || item.credit_limit <= 0)) {
    return '信用额度数值异常'
  }

  const post = validateParsedStatement(item)
  if (!post.valid) {
    return post.warnings[0] ?? '后置确定性校验未通过'
  }
  return null
}

/**
 * 在注册表中按顺序匹配并执行确定性银行解析器。
 * 仅当所有核心字段完整且通过后置确定性校验时返回 envelope；
 * 否则返回 envelope=undefined 与 fallbackReason，由上层无缝回退到 LLM。
 */
export function runDeterministicParsers(
  ctx: DeterministicParserContext,
  parsers: DeterministicBankParser[] = DETERMINISTIC_BANK_PARSERS,
): DeterministicParseOutcome {
  for (const parser of parsers) {
    let matched: boolean
    try {
      matched = parser.match(ctx)
    } catch {
      matched = false
    }
    if (!matched) continue

    let rawResult: BillParseResult | BillParseResult[] | null
    try {
      rawResult = parser.parse(ctx)
    } catch (err) {
      return {
        matched: true,
        parserId: parser.id,
        fallbackReason: err instanceof Error ? err.message : '确定性解析器执行异常',
      }
    }

    const list = Array.isArray(rawResult) ? rawResult : rawResult ? [rawResult] : []
    if (!list.length) {
      return {
        matched: true,
        parserId: parser.id,
        fallbackReason: '确定性解析器未提取到完整账单结构，回退 LLM',
      }
    }

    const items = list.map(toParsedStatementItem)
    for (const item of items) {
      const error = validateDeterministicItem(item)
      if (error) {
        return {
          matched: true,
          parserId: parser.id,
          fallbackReason: `确定性解析校验未通过 (${error})，回退 LLM`,
        }
      }
    }

    const envelope: MultimodalParseEnvelope = {
      is_bill: true,
      email_kind: 'statement',
      statements: items,
    }
    return {
      matched: true,
      parserId: parser.id,
      envelope,
    }
  }

  return { matched: false }
}
