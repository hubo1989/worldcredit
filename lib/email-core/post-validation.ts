import type { ParsedStatementItem } from './types'

export const FORMULA_ROUNDING_TOLERANCE = 0.1
export const MIN_STATEMENT_DUE_GAP_DAYS = 5
export const MAX_STATEMENT_DUE_GAP_DAYS = 65
export const CREDIT_LIMIT_ANOMALY_MULTIPLIER = 5

export interface CardBaseline {
  currency: string | null
  creditLimit: number | null
}

export interface PostValidationResult {
  valid: boolean
  warnings: string[]
}

function parseIsoDateUtcMs(value: string | null | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((value ?? '').trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const ms = Date.UTC(year, month - 1, day)
  const d = new Date(ms)
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null
  }
  return ms
}

/**
 * 解析后确定性校验器：
 * 1. 若存在完整的 formula_breakdown，校验上期应还 - 上期还款 + 本期新增 + 调整 + 利息 与 bill_amount 是否自洽；
 * 2. 若同时存在 statement_date 与 due_date，校验还款日必须晚于账单日且间隔在 5–65 天内；
 * 3. 若命中目标卡片历史基线，校验币种一致且本期应还不超过已知有效额度的 5 倍。
 */
export function validateParsedStatement(
  statement: ParsedStatementItem,
  baseline?: CardBaseline | null,
): PostValidationResult {
  const warnings: string[] = []

  const fb = statement.formula_breakdown
  if (
    fb &&
    typeof fb.previous_balance === 'number' && Number.isFinite(fb.previous_balance) &&
    typeof fb.previous_payment === 'number' && Number.isFinite(fb.previous_payment) &&
    typeof fb.new_charges === 'number' && Number.isFinite(fb.new_charges) &&
    typeof fb.adjustment === 'number' && Number.isFinite(fb.adjustment) &&
    typeof fb.interest === 'number' && Number.isFinite(fb.interest) &&
    typeof statement.bill_amount === 'number' && Number.isFinite(statement.bill_amount)
  ) {
    const expected =
      fb.previous_balance -
      fb.previous_payment +
      fb.new_charges +
      fb.adjustment +
      fb.interest
    const diff = Math.abs(expected - statement.bill_amount)
    if (diff > FORMULA_ROUNDING_TOLERANCE) {
      warnings.push(
        `账单公式自洽校验异常：计算应还 ${expected.toFixed(2)} 与解析应还 ${statement.bill_amount.toFixed(2)} 偏差 ${diff.toFixed(2)}，请核对`,
      )
    }
  }

  const stmtMs = parseIsoDateUtcMs(statement.statement_date)
  const dueMs = parseIsoDateUtcMs(statement.due_date)
  if (stmtMs !== null && dueMs !== null) {
    const diffDays = Math.round((dueMs - stmtMs) / 86_400_000)
    if (diffDays <= 0) {
      warnings.push(
        `还款日 (${statement.due_date}) 早于或等于账单日 (${statement.statement_date})，请核对`,
      )
    } else if (diffDays < MIN_STATEMENT_DUE_GAP_DAYS || diffDays > MAX_STATEMENT_DUE_GAP_DAYS) {
      warnings.push(
        `还款日 (${statement.due_date}) 与账单日 (${statement.statement_date}) 间隔 ${diffDays} 天，超出常规窗口 (${MIN_STATEMENT_DUE_GAP_DAYS}–${MAX_STATEMENT_DUE_GAP_DAYS} 天)，请核对`,
      )
    }
  }

  if (baseline) {
    const stmtCurr = statement.currency?.trim().toUpperCase() || null
    const cardCurr = baseline.currency?.trim().toUpperCase() || null
    if (stmtCurr && cardCurr && stmtCurr !== cardCurr) {
      warnings.push(`账单币种 (${stmtCurr}) 与目标卡片币种 (${cardCurr}) 不符，请核对`)
    }

    if (
      baseline.creditLimit != null &&
      Number.isFinite(baseline.creditLimit) &&
      baseline.creditLimit > 0 &&
      typeof statement.bill_amount === 'number' &&
      Number.isFinite(statement.bill_amount) &&
      statement.bill_amount > baseline.creditLimit * CREDIT_LIMIT_ANOMALY_MULTIPLIER
    ) {
      warnings.push(
        `本期应还 (${statement.bill_amount}) 超过卡片已知额度 (${baseline.creditLimit}) 的 ${CREDIT_LIMIT_ANOMALY_MULTIPLIER} 倍，请核对`,
      )
    }
  }

  return {
    valid: warnings.length === 0,
    warnings,
  }
}

export async function loadCardBaseline(db: D1Database, cardId: string): Promise<CardBaseline | null> {
  try {
    const row = await db
      .prepare(
        `SELECT c.credit_limit, c.credit_limit_override, p.currency AS product_currency,
                a.currency AS account_currency, a.shared_credit_limit, a.quota_mode
         FROM credit_cards c
         JOIN card_products p ON p.id = c.card_product_id
         LEFT JOIN credit_accounts a ON a.id = c.account_id
         WHERE c.id = ?`,
      )
      .bind(cardId)
      .first<{
        credit_limit: number | null
        credit_limit_override?: number | null
        product_currency: string | null
        account_currency?: string | null
        shared_credit_limit?: number | null
        quota_mode?: string | null
      }>()
    if (!row) return null
    const currency = row.account_currency || row.product_currency || null
    const creditLimit =
      row.quota_mode === 'shared' && (row.shared_credit_limit ?? 0) > 0
        ? Number(row.shared_credit_limit)
        : row.credit_limit_override != null && row.credit_limit_override > 0
          ? Number(row.credit_limit_override)
          : (row.credit_limit ?? 0) > 0
            ? Number(row.credit_limit)
            : null
    return { currency, creditLimit }
  } catch {
    const row = await db
      .prepare(
        `SELECT c.credit_limit, p.currency AS product_currency
         FROM credit_cards c
         JOIN card_products p ON p.id = c.card_product_id
         WHERE c.id = ?`,
      )
      .bind(cardId)
      .first<{ credit_limit: number | null; product_currency: string | null }>()
    if (!row) return null
    return {
      currency: row.product_currency || null,
      creditLimit: (row.credit_limit ?? 0) > 0 ? Number(row.credit_limit) : null,
    }
  }
}
