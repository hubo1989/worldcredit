/**
 * 转发账单包的落库逻辑：在「某个持卡人」范围内找卡、必要时建卡，然后写账单。
 *
 * 与旧的直发路径（index.ts 里的 findCardId）关键区别：
 *   - 旧路径在「该用户所有持卡人的全部卡」里按尾号匹配，多持卡人时会把不同人的
 *     同尾号卡串在一起；
 *   - 这里先定持卡人，再只在 holder_id = ? 范围内匹配。
 * 直发路径本轮不动，附件路径单独走这里。
 */

import type { AttributionResolution, AttributionSource, BillParseResult, NestedBillMessage, ParsedStatementItem, RawAttachment } from './types'
import { matchesBankNames, resolveEffectiveBankNames } from './bank-aliases'
import { loadUserEmailRules, matchMappingRule, recordRuleHit, type UserEmailRuleRow } from './rules'
import { evaluateParsedBillDueDate, extractValidCreditLimit, isExactDueDate } from './due-date'
import {
  extractNameFromBody,
  isEmlAttachment,
  matchHolderNames,
  type HolderRecord,
} from './holders'
import { decodeMimeHeaderValue, extractHeaderDisplayName, parseRawMessage } from './mime'
import { effectiveBillAmount, hasManualBillAmount } from '../utils'
import { buildHolderScopeSql } from '../api/member-scope'

interface HolderRow {
  id: string
  name: string
  aliases: unknown
  email: string | null
}

/**
 * D1 把 card_holders.aliases 声明成 TEXT，读回来是 JSON 字符串而不是数组。
 * 这里在读取边界归一化，避免下游按数组使用时崩掉（与 lib/api/holders.server.ts 同口径）。
 */
function normalizeAliases(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string')
    } catch {
      return []
    }
  }
  return []
}

export interface HolderScope {
  holders: HolderRecord[]
  /** 该用户的兜底持卡人：最早创建的那个，识别不出具体人时用它。 */
  defaultHolderId: string | null
  /** 邮件归属的用户：待确认草稿的 created_by。 */
  userId?: string
}

/**
 * 邮件账单归属的持卡人范围（W1 统一口径）：
 * managed_by = userId ∪ active holder_shares（grantee_user_id = userId）。
 * 不再认 auth_user_id（createHolder 已不再写该列），也不再给 admin 保留 created_by 跨用户可见。
 */
export async function loadHolderScope(db: D1Database, userId: string): Promise<HolderScope> {
  const scope = await buildHolderScopeSql('card_holders', userId, db)
  const rows = await db.prepare(
     `SELECT id, name, aliases, email FROM card_holders
      WHERE ${scope.sql}
      ORDER BY created_at ASC, id ASC`
  ).bind(...scope.params).all<HolderRow>()

  const holders: HolderRecord[] = (rows.results || []).map(row => ({
    id: row.id,
    name: row.name ?? '',
    aliases: normalizeAliases(row.aliases),
    email: row.email,
  }))

  return { holders, defaultHolderId: holders[0]?.id ?? null, userId }
}

/** 卡片尾号统一成纯数字；保留前导零（Amex 有 0 开头的账户）。 */
function normalizeCardTail(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '')
}

/** 50 天启发式的基准：账单日到还款日的最长间隔（最长免息期）。 */
export const BILLING_DAY_REFERENCE_GAP = 50
/** 50 天启发式的容差：偏差在这个范围内才用收件日期当账单日。 */
export const BILLING_DAY_GAP_TOLERANCE = 15

/**
 * 从一封账单邮件推卡账单日（1-31），推不出返回 null。
 *
 * 证据强度从高到低：
 *   1. 正文明确写出的「账单日 X」——只认白纸黑字，不从账期/还款日推算
 *      （邮储 3293 曾把周期首日 22 当账单日，就是推算的锅）；
 *   2. 本期出账日（Statement Date）的「日」——出账日就是账单日本身；
 *   3. 50 天启发式（仅当 1、2 都缺）：还款日 − 50 天 ≈ 最早可能出账日，
 *      收件日期与它偏差 ≤15 天说明收件日确实落在出账窗口，用收件日的「日」
 *      当账单日；偏差 >15 天说明假设不成立，宁可返回 null 让用户手填——
 *      默认值污染（邮储 0726/2891 被填成默认 10）就是这么来的。
 */
export function deriveBillingDayFromEmail(params: {
  statementDay?: number | null
  statementDate?: string | null
  dueDate?: string | null
  receivedDate?: string | null
}): number | null {
  const { statementDay, statementDate, dueDate, receivedDate } = params
  if (typeof statementDay === 'number' && statementDay >= 1 && statementDay <= 31) {
    return Math.trunc(statementDay)
  }
  if (statementDate) {
    const match = /^\d{4}-\d{2}-(\d{2})$/.exec(statementDate.trim())
    const day = match ? Number(match[1]) : new Date(statementDate).getDate()
    if (day >= 1 && day <= 31) return day
  }
  if (!dueDate || !receivedDate) return null
  const due = new Date(dueDate)
  const received = new Date(receivedDate)
  if (Number.isNaN(due.getTime()) || Number.isNaN(received.getTime())) return null
  const gapDays = Math.round((due.getTime() - received.getTime()) / 86_400_000)
  if (Math.abs(gapDays - BILLING_DAY_REFERENCE_GAP) > BILLING_DAY_GAP_TOLERANCE) return null
  const day = received.getDate()
  return day >= 1 && day <= 31 ? day : null
}

/**
 * 在指定持卡人范围内按尾号找卡，找不到且尾号明确时建卡。
 * 尾号为空时不建卡，否则每一封无尾号账单都会造出一张新卡。
 *
 * 建卡必须挂到真实卡产品上（card_product_id NOT NULL + 外键 RESTRICT），而卡产品
 * 同时决定了这张卡的币种。所以这里只在按银行名匹配到产品时才建卡：宁可跳过、
 * 让用户在界面手动补，也不能随便挑一个产品把美国卡标成 CNY。
 */
export interface CardProductCandidate {
  id: string
  bank_id?: string | null
  bank_name: string
  currency: string
}

/** 银行名归一化：去空白 + 小写，让 'Chase' / 'chase bank' 这类写法可比。 */
function normalizeBankName(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/[\s\u3000]+/g, '')
}

/**
 * 按账单里的银行名挑一个卡产品作为新卡的载体。
 * 先按银行名匹配（精确名优先于互相包含，因为「Citibank」与「Citibank HK」是两家），
 * 再优先选币种一致的那个——同一家银行可能有本币和外币两种产品
 * （如汇丰中国 CNY / 汇丰香港 HKD），选错会把币种记错。
 * 匹配不到返回 null，调用方据此跳过而不是硬造卡。
 */
export function pickCardProductForBank(
  products: CardProductCandidate[],
  bankName: string | null,
  currency: string | null
): CardProductCandidate | null {
  const wanted = normalizeBankName(bankName)
  if (!wanted) return null

  const exact = products.filter(product => normalizeBankName(product.bank_name) === wanted)
  const partial = products.filter(product => {
    const have = normalizeBankName(product.bank_name)
    if (!have) return false
    return have.includes(wanted) || wanted.includes(have)
  })
  const matches = exact.length ? exact : partial
  if (!matches.length) return null

  const wantedCurrency = (currency ?? '').trim().toUpperCase()
  if (wantedCurrency) {
    const sameCurrency = matches.find(p => (p.currency ?? '').trim().toUpperCase() === wantedCurrency)
    if (sameCurrency) return sameCurrency
  }
  return matches[0]
}

export interface FindOrCreateCardParams {
  holderId: string
  cardTail: string | null
  statementDate: string | null
  /** 正文明确写出的「账单日」数值（1-31），最强证据。 */
  statementDay?: number | null
  /** 本期还款日 + 邮件收件日期，合成 50 天启发式的输入。 */
  dueDate?: string | null
  receivedDate?: string | null
  /** AI 解出的银行名，用于匹配卡产品；缺失则不建卡。 */
  bankName: string | null
  /** AI 解出的币种，用于在同银行多产品里排除币种不符的候选。 */
  currency: string | null
  /** 邮件明确写出的信用额度（正数）；缺失或 <= 0 时按未获取存兼容值 0。 */
  creditLimit?: number | null
  /**
   * false 时只查找不创建：归属不可信（回落默认持卡人）绝不能凭猜测
   * 给某个人名下新建卡——2026-10-16 民生 0872 就这样被挂错了人。
   * 此时返回 needsDraft=true，由调用方落待确认草稿。
   */
  allowCreate?: boolean
}

export type FindOrCreateCardOutcome =
  | { ok: true; cardId: string; created: boolean }
  | { ok: false; reason: string; needsDraft?: boolean }

export async function findOrCreateCardForHolder(
  db: D1Database,
  params: FindOrCreateCardParams
): Promise<FindOrCreateCardOutcome> {
  const tail = normalizeCardTail(params.cardTail)
  if (!tail) return { ok: false, reason: '账单未给出尾号，跳过（避免误挂到其他卡）' }

  const bankNameStr = (params.bankName ?? '').trim()
  const isMergedCandidate = /招商|招行|民生|上海银行|北京银行/.test(bankNameStr)

  // 1. 若发卡行为合并出账模式（如招行），检查持卡人名下是否已有活跃合并账户
  let existingMergedAccount: { id: string; primary_card_id: string | null } | null = null
  if (isMergedCandidate) {
    try {
      existingMergedAccount = await db
        .prepare(
          `SELECT id, primary_card_id FROM credit_accounts
           WHERE holder_id = ?
             AND (bank_name LIKE '%招商%' OR bank_name LIKE '%招行%' OR bank_name LIKE ? OR bank_id IN (SELECT id FROM banks WHERE name LIKE ?))
             AND statement_mode = 'merged'
             AND status = 'active'
           ORDER BY created_at ASC LIMIT 1`
        )
        .bind(params.holderId, `%${bankNameStr}%`, `%${bankNameStr}%`)
        .first<{ id: string; primary_card_id: string | null }>()
    } catch {
      existingMergedAccount = null
    }
  }

  // 2. 检查卡片是否已存在
  let existingCard: { id: string; account_id?: string | null } | null = null
  try {
    existingCard = await db.prepare(
      'SELECT id, account_id FROM credit_cards WHERE holder_id = ? AND card_number_last4 = ? LIMIT 1'
    ).bind(params.holderId, tail).first<{ id: string; account_id?: string | null }>()
  } catch {
    const fallback = await db.prepare(
      'SELECT id FROM credit_cards WHERE holder_id = ? AND card_number_last4 = ? LIMIT 1'
    ).bind(params.holderId, tail).first<{ id: string }>()
    if (fallback) existingCard = { id: fallback.id }
  }

  if (existingCard) {
    if (existingMergedAccount && !existingCard.account_id) {
      try {
        await db.prepare('UPDATE credit_cards SET account_id = ? WHERE id = ?')
          .bind(existingMergedAccount.id, existingCard.id).run()
      } catch {
        // ignore
      }
    }
    return { ok: true, cardId: existingMergedAccount?.primary_card_id || existingCard.id, created: false }
  }

  // 3. 卡片不存在，但已存在合并账户：
  // PRD 与业务原则明确要求：「未知尾号只展示、不自动建卡（按需补建入口）」
  // 此时对齐到账户的锚点卡 primary_card_id，不伪造创建新卡片
  if (existingMergedAccount && existingMergedAccount.primary_card_id) {
    return { ok: true, cardId: existingMergedAccount.primary_card_id, created: false }
  }

  if (params.allowCreate === false) {
    return {
      ok: false,
      reason: '归属未确认且该持卡人名下无此卡，已存入待确认草稿（请在界面选卡确认）',
      needsDraft: true,
    }
  }

  // credit_cards.card_product_id 是 NOT NULL 且外键 RESTRICT，必须挂在真实卡产品上。
  // 这里刻意不新建卡产品：缺少银行/卡种上下文时硬造会污染产品目录。
  const products = await db.prepare(
    'SELECT id, bank_id, bank_name, currency FROM card_products WHERE is_active = 1 ORDER BY created_at ASC, id ASC'
  ).all<CardProductCandidate>()
  const product = pickCardProductForBank(products.results ?? [], params.bankName, params.currency)
  if (!product) {
    const bank = (params.bankName ?? '').trim()
    return {
      ok: false,
      reason: bank
        ? `未匹配到银行「${bank}」，请在界面手动添加该卡`
        : '账单未给出银行名，无法自动建卡',
    }
  }

  // 账单日必须有依据才建卡：正文明示的账单日 > 本期出账日 > 50 天启发式。
  // 三者都缺时宁可落待确认草稿让用户手填，也不写默认值——邮储 0726/2891 的
  // 卡档账单日 10 就是旧逻辑「无依据默认 10」的污染。
  const billingDay = deriveBillingDayFromEmail({
    statementDay: params.statementDay ?? null,
    statementDate: params.statementDate,
    dueDate: params.dueDate ?? null,
    receivedDate: params.receivedDate ?? null,
  })
  if (!billingDay) {
    return {
      ok: false,
      reason: '邮件未给出账单日，也无法按「还款日−50 天±15 天」用收件日期推定，已存入待确认草稿（请在界面确认时填写账单日）',
      needsDraft: true,
    }
  }

  const cardId = crypto.randomUUID()
  // 额度：邮件明确给出正数额度则写入，否则记兼容值 0（credit_limit_override=NULL，界面识别为「未获取」）。
  // 币种不落库在这里——它由 card_product 决定，所以上面必须挑对产品。
  const initialLimit = extractValidCreditLimit(params.creditLimit)

  let accountId: string | null = null
  if (isMergedCandidate) {
    accountId = crypto.randomUUID()
    try {
      await db.prepare(
        `INSERT INTO credit_accounts (id, holder_id, bank_id, bank_name, currency, statement_mode, quota_mode, shared_credit_limit, billing_day, due_type, due_value, primary_card_id, status)
         VALUES (?, ?, ?, ?, ?, 'merged', 'shared', ?, ?, 'after_billing', 20, NULL, 'active')`
      ).bind(
        accountId,
        params.holderId,
        product.bank_id || null,
        product.bank_name || bankNameStr,
        product.currency || 'CNY',
        initialLimit,
        billingDay
      ).run()
    } catch {
      accountId = null
    }
  }

  if (initialLimit !== null) {
    if (accountId) {
      try {
        await db.prepare(
          'INSERT INTO credit_cards (id, holder_id, account_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(cardId, params.holderId, accountId, product.id, tail, initialLimit, billingDay, 'active', 'credit').run()
      } catch {
        await db.prepare(
          'INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(cardId, params.holderId, product.id, tail, initialLimit, billingDay, 'active', 'credit').run()
      }
    } else {
      await db.prepare(
        'INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(cardId, params.holderId, product.id, tail, initialLimit, billingDay, 'active', 'credit').run()
    }
  } else {
    if (accountId) {
      try {
        await db.prepare(
          'INSERT INTO credit_cards (id, holder_id, account_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(cardId, params.holderId, accountId, product.id, tail, 0, billingDay, 'active', 'credit').run()
      } catch {
        await db.prepare(
          'INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type) VALUES (?, ?, ?, ?, 0, ?, ?, ?)'
        ).bind(cardId, params.holderId, product.id, tail, billingDay, 'active', 'credit').run()
      }
    } else {
      await db.prepare(
        'INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type) VALUES (?, ?, ?, ?, 0, ?, ?, ?)'
      ).bind(cardId, params.holderId, product.id, tail, billingDay, 'active', 'credit').run()
    }
  }

  // 确保账户挂载 primary_card_id 锚点卡
  if (accountId) {
    try {
      await db.prepare('UPDATE credit_accounts SET primary_card_id = ? WHERE id = ? AND primary_card_id IS NULL')
        .bind(cardId, accountId).run()
    } catch {
      // ignore
    }
  }

  return { ok: true, cardId, created: true }
}

/**
 * 归属无法确认时的安全出口：把 AI 解析结果原样存成待确认草稿
 * （bill_import_drafts，status=draft，card_id=NULL），
 * 用户在界面选择正确持卡人的卡片并确认后才真正入库。
 */
export async function parkBillAsDraft(
  db: D1Database,
  userId: string,
  parsed: Record<string, unknown>
): Promise<string> {
  const id = crypto.randomUUID()
  const confidence =
    typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : null
  await db
    .prepare(
      `INSERT INTO bill_import_drafts (id, created_by, card_id, source_type, parsed_payload, confidence)
       VALUES (?, ?, NULL, 'email', ?, ?)`
    )
    .bind(id, userId, JSON.stringify(parsed), confidence)
    .run()
  return id
}

export interface UpsertBillOptions {
  /**
   * 归属是否可信（To 头显示名或正文称呼真的命中了某个持卡人）。
   * false 表示这人只是被回落成了默认持卡人，不能凭此覆盖他那个月的既有账单。
   */
  trusted: boolean
  protectExisting?: boolean
  /** 是否在无卡尾号时通过「银行 + 持卡人 + 币种」唯一匹配自动入账 */
  autoMatchedWithoutLast4?: boolean
  newStatementItems?: {
    billId: string
    items: NonNullable<ParsedStatementItem['items']>
  }
}

export interface UpsertBillOutcome {
  billId: string
  action: 'inserted' | 'updated' | 'preserved'
  /** 仅 action='preserved' 时给出，写进 skipped 让日志说清为什么没写。 */
  reason: string | null
}

/**
 * 重发/补发邮件不能把已经还清或部分还款的账单打回未还款。
 * 只有原本就是 unpaid（或没有状态）时才保持 unpaid，其余状态一律原样保留。
 *
 * 直发路径（index.ts）与附件路径共用这条规则：同一家银行重发邮件不该让已还清
 * 的账单重新出现在待还列表里，两条路径的行为必须一致。
 */
export function keepPaidStatus(existing: string | null | undefined): string {
  const current = (existing ?? '').trim()
  return current && current !== 'unpaid' ? current : 'unpaid'
}

/**
 * 幂等写账单：唯一键是 (card_id, bill_month)。
 *
 * 归属不可信（trusted=false）且该月账单已存在时**不覆盖**，返回 preserved 让上层
 * 记进 skipped：名册外的人（新卡、亲戚、银行拼写差异）寄来的同尾号账单，不能
 * 顶着默认持卡人的身份把他那个月的账单改写掉。归属不可信但库里还没有这条账单时
 * 仍然插入——此时不存在"覆盖别人"的风险，记下来总比丢掉好。
 */
export async function upsertBillForCard(
  db: D1Database,
  cardId: string,
  parsed: BillParseResult,
  options: UpsertBillOptions
): Promise<UpsertBillOutcome> {
  const billMonth = parsed.bill_month as string
  const amount = Number(parsed.bill_amount)
  const minPayment = parsed.min_payment != null ? Number(parsed.min_payment) : null
  const statementDate = parsed.statement_date ?? null
  // 正数应还账单必须具备确切 YYYY-MM-DD 还款日，禁止 fallback 到 statementDate 或月末 -28 编造日期；
  // 0 元或负金额（溢缴款）账单无需还款（status=paid），在邮件未给还款日时满足 bills.due_date NOT NULL 存储约束。
  const noPaymentNeeded = amount <= 0
  const exactDue = isExactDueDate(parsed.due_date) && parsed.due_date_status !== 'ambiguous_or_grace_only'
    ? parsed.due_date.trim()
    : null
  if (!noPaymentNeeded && !exactDue) {
    const evalDue = evaluateParsedBillDueDate(parsed)
    throw new Error(!evalDue.ok ? evalDue.reason : '缺少确切还款日（YYYY-MM-DD），禁止编造还款日')
  }
  const dueDate = exactDue ?? statementDate ?? (billMonth + '-28')
  const initialStatus = noPaymentNeeded ? 'paid' : 'unpaid'

  // 解析归属账户与锚点卡
  let accountId: string | null = null
  let anchorCardId = cardId
  let holderId: string | null = null

  try {
    const cardInfo = await db.prepare(
      'SELECT id, holder_id, account_id FROM credit_cards WHERE id = ?'
    ).bind(cardId).first<{ id: string; holder_id: string; account_id: string | null }>()
    if (cardInfo) {
      holderId = cardInfo.holder_id
      if (cardInfo.account_id) {
        accountId = cardInfo.account_id
        const accInfo = await db.prepare(
          `SELECT a.id, a.statement_mode,
             CASE WHEN c.holder_id = a.holder_id AND c.account_id = a.id THEN c.id END AS primary_card_id
           FROM credit_accounts a LEFT JOIN credit_cards c ON c.id = a.primary_card_id WHERE a.id = ?`
        ).bind(accountId).first<{ id: string; statement_mode: string; primary_card_id: string | null }>()
        if (accInfo?.statement_mode === 'merged' && accInfo.primary_card_id) {
          anchorCardId = accInfo.primary_card_id
        }
      }
    }
  } catch {
    if (options.protectExisting) throw new Error('无法核验账单账户')
  }

  // 唯一性判定：若有 accountId 则优先查 (account_id, bill_month)，否则查 (card_id, bill_month)
  type ExistingBillRow = {
    id: string
    status: string | null
    bill_amount: number
    bill_amount_override: number | null
  }
  async function findExisting() {
    if (accountId) {
      try {
        const match = await db.prepare(
          'SELECT id, status, bill_amount, bill_amount_override FROM bills WHERE account_id = ? AND bill_month = ?'
        ).bind(accountId, billMonth).first<ExistingBillRow>()
        if (match) return match
      } catch (error) {
        if (options.protectExisting) throw error
      }
    }
    return db.prepare(
      'SELECT id, status, bill_amount, bill_amount_override FROM bills WHERE card_id = ? AND bill_month = ?'
    ).bind(anchorCardId, billMonth).first<ExistingBillRow>()
  }

  let existing = await findExisting()
  let insertedId: string | null = null
  const autoNoLast4Val = options.autoMatchedWithoutLast4 ? 1 : 0
  if (!existing && options.protectExisting) {
    const id = options.newStatementItems?.billId ?? crypto.randomUUID()
    const buildInsert = (withAutoFlag: boolean) => withAutoFlag
      ? db.prepare(
        `INSERT INTO bills (id, account_id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status, auto_matched_without_last4)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
      ).bind(id, accountId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus, autoNoLast4Val)
      : db.prepare(
        `INSERT INTO bills (id, account_id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
      ).bind(id, accountId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus)

    const runInsert = async (withAutoFlag: boolean) => {
      const insert = buildInsert(withAutoFlag)
      return options.newStatementItems
        ? (await db.batch([insert, db.prepare(
          `INSERT INTO bill_items (id, bill_id, transaction_date, description, amount, currency, item_type, source)
           SELECT 'mail_item_' || ?1 || '_' || j.key, ?1, json_extract(j.value, '$.transaction_date'),
                  json_extract(j.value, '$.description'), abs(json_extract(j.value, '$.amount')),
                  COALESCE(json_extract(j.value, '$.currency'), ?2),
                  COALESCE(json_extract(j.value, '$.item_type'),
                    CASE WHEN json_extract(j.value, '$.amount') < 0 THEN 'refund' ELSE 'purchase' END), 'email'
           FROM json_each(?3) AS j
           WHERE EXISTS (SELECT 1 FROM bills WHERE id = ?1)
           ON CONFLICT(id) DO NOTHING`,
        ).bind(id, parsed.currency ?? 'CNY', JSON.stringify(options.newStatementItems.items))]))[0]
        : await insert.run()
    }

    let result
    if (options.autoMatchedWithoutLast4) {
      try {
        result = await runInsert(true)
      } catch {
        result = await runInsert(false)
      }
    } else {
      result = await runInsert(false)
    }
    if (result.meta.changes) {
      insertedId = id
    } else {
      // A separate delivery can post the same account/month after the first read.
      existing = await findExisting()
      if (!existing) throw new Error('账单写入冲突，请重试')
    }
  }

  let billId: string
  let action: 'inserted' | 'updated' | 'preserved'

  if (insertedId) {
    billId = insertedId
    action = 'inserted'
  } else if (existing) {
    if (options.protectExisting) {
      // 分支 A：同次投递幂等重试
      if (options.newStatementItems && existing.id === options.newStatementItems.billId) {
        return { billId: existing.id, action: 'updated', reason: null }
      }
      const effectiveExisting = effectiveBillAmount(existing)
      const amountDiff = Math.abs(effectiveExisting - amount)
      const isManual = hasManualBillAmount(existing)

      // 分支 B：金额一致（<= 0.01，含手填 0 元遇到官方 0 元账单），静默更新基础列并补入明细
      if (amountDiff <= 0.01000001) {
        const updateStmt = db.prepare(
          `UPDATE bills
           SET bill_amount = ?, min_payment = ?, due_date = ?, statement_date = ?,
               account_id = COALESCE(account_id, ?)
           WHERE id = ?
             AND (account_id IS NULL OR account_id = ?)
             AND abs(COALESCE(bill_amount_override, bill_amount) - ?) <= 0.01000001`
        ).bind(amount, minPayment, dueDate, statementDate, accountId, existing.id, accountId, amount)

        let updatedChanges: number
        if (options.newStatementItems && options.newStatementItems.items.length > 0) {
          const itemInsertStmt = db.prepare(
            `INSERT INTO bill_items (id, bill_id, transaction_date, description, amount, currency, item_type, source)
             SELECT 'mail_item_' || ?4 || '_' || j.key, ?1, json_extract(j.value, '$.transaction_date'),
                    json_extract(j.value, '$.description'), abs(json_extract(j.value, '$.amount')),
                    COALESCE(json_extract(j.value, '$.currency'), ?2),
                    COALESCE(json_extract(j.value, '$.item_type'),
                      CASE WHEN json_extract(j.value, '$.amount') < 0 THEN 'refund' ELSE 'purchase' END), 'email'
             FROM json_each(?3) AS j
             WHERE EXISTS (
               SELECT 1 FROM bills
               WHERE id = ?1
                 AND (account_id IS NULL OR account_id = ?6)
                 AND abs(COALESCE(bill_amount_override, bill_amount) - ?5) <= 0.01000001
             )
               AND NOT EXISTS (
                 SELECT 1 FROM bill_items
                 WHERE bill_id = ?1 AND id NOT LIKE ('mail_item_' || ?4 || '_%')
               )
             ON CONFLICT(id) DO NOTHING`
          ).bind(
            existing.id,
            parsed.currency ?? 'CNY',
            JSON.stringify(options.newStatementItems.items),
            options.newStatementItems.billId,
            amount,
            accountId
          )
          const batchResults = await db.batch([updateStmt, itemInsertStmt])
          updatedChanges = Number(batchResults[0]?.meta?.changes ?? 0)
        } else {
          const res = await updateStmt.run()
          updatedChanges = Number(res.meta?.changes ?? 0)
        }

        if (!updatedChanges) {
          return {
            billId: existing.id,
            action: 'preserved',
            reason: isManual
              ? `检测到已有手动补录账单（当前生效 ${effectiveExisting.toFixed(2)}，邮件解析 ${amount.toFixed(2)}），已保留手填值，请核对`
              : '金额与已还清账单或人工调整金额冲突，请核对',
          }
        }
        billId = existing.id
        action = 'updated'
      } else if (isManual || existing.status === 'paid') {
        // 分支 C：金额不一致且有手填值或已还清，保护现有账单不覆写，停入草稿箱
        return {
          billId: existing.id,
          action: 'preserved',
          reason: isManual
            ? `检测到已有手动补录账单（当前生效 ${effectiveExisting.toFixed(2)}，邮件解析 ${amount.toFixed(2)}），已保留手填值，请核对`
            : '金额与已还清账单冲突，请核对',
        }
      } else if (options.newStatementItems) {
        return { billId: existing.id, action: 'preserved', reason: '已有账单，请核对邮件明细后再导入' }
      } else {
        const guarded = await db.prepare(
          `UPDATE bills SET bill_amount = ?, min_payment = ?, due_date = ?, statement_date = ?,
             account_id = COALESCE(account_id, ?)
           WHERE id = ? AND (account_id IS NULL OR account_id = ?)
             AND bill_amount_override IS NULL
             AND status != 'paid'`
        ).bind(amount, minPayment, dueDate, statementDate, accountId, existing.id, accountId).run()
        if (!guarded.meta.changes) {
          return { billId: existing.id, action: 'preserved', reason: '金额与已还清账单或人工调整金额冲突，请核对' }
        }
        billId = existing.id
        action = 'updated'
      }
    } else {
      if (!options.trusted) {
        return {
          billId: existing.id,
          action: 'preserved',
          reason: `该卡 ${billMonth} 账单已存在，但收件人无法确认归属（已回落默认持卡人），保留原值`,
        }
      }
      billId = existing.id
      action = 'updated'
      try {
        await db.prepare(
          'UPDATE bills SET bill_amount = ?, min_payment = ?, due_date = ?, statement_date = ?, status = ?, account_id = COALESCE(account_id, ?) WHERE id = ?'
        ).bind(amount, minPayment, dueDate, statementDate, keepPaidStatus(existing.status), accountId, existing.id).run()
      } catch {
        await db.prepare(
          'UPDATE bills SET bill_amount = ?, min_payment = ?, due_date = ?, statement_date = ?, status = ? WHERE id = ?'
        ).bind(amount, minPayment, dueDate, statementDate, keepPaidStatus(existing.status), existing.id).run()
      }
    }
  } else {
    billId = crypto.randomUUID()
    action = 'inserted'
    if (accountId) {
      try {
        if (options.autoMatchedWithoutLast4) {
          await db.prepare(
            'INSERT INTO bills (id, account_id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status, auto_matched_without_last4) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(billId, accountId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus, autoNoLast4Val).run()
        } else {
          await db.prepare(
            'INSERT INTO bills (id, account_id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(billId, accountId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus).run()
        }
      } catch {
        await db.prepare(
          'INSERT INTO bills (id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(billId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus).run()
      }
    } else if (options.autoMatchedWithoutLast4) {
      try {
        await db.prepare(
          'INSERT INTO bills (id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status, auto_matched_without_last4) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(billId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus, autoNoLast4Val).run()
      } catch {
        await db.prepare(
          'INSERT INTO bills (id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(billId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus).run()
      }
    } else {
      await db.prepare(
        'INSERT INTO bills (id, card_id, bill_month, bill_amount, min_payment, due_date, statement_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(billId, anchorCardId, billMonth, amount, minPayment, dueDate, statementDate, initialStatus).run()
    }
  }

  // 写入/更新分卡小计（bill_card_subtotals）
  if (parsed.card_subtotals && parsed.card_subtotals.length > 0) {
    for (const sub of parsed.card_subtotals) {
      const subTail = normalizeCardTail(sub.card_last4)
      if (!subTail) continue

      let subCardId: string | null = null
      if (holderId) {
        try {
          const matchedCard = await db.prepare(
            'SELECT id FROM credit_cards WHERE holder_id = ? AND card_number_last4 = ? LIMIT 1'
          ).bind(holderId, subTail).first<{ id: string }>()
          if (matchedCard) subCardId = matchedCard.id
        } catch {
          // ignore
        }
      }

      const subId = crypto.randomUUID()
      try {
        await db.prepare(
          `INSERT INTO bill_card_subtotals (id, bill_id, card_id, card_tail, subtotal_amount, currency, source)
           VALUES (?, ?, ?, ?, ?, ?, 'email')
           ON CONFLICT(bill_id, card_tail) DO UPDATE SET
             card_id = excluded.card_id,
             subtotal_amount = excluded.subtotal_amount,
             currency = excluded.currency`
        ).bind(subId, billId, subCardId, subTail, sub.amount, sub.currency || 'CNY').run()
      } catch {
        // ignore
      }
    }
  }

  return { billId, action, reason: null }
}

/**
 * 邮件明确写出正数信用额度时，仅在卡片当前为「未获取」（credit_limit <= 0 且无人工覆盖）时回填。
 * 绝不触碰 credit_limit_override，也不覆盖用户已设置的额度。
 */
export async function syncCreditLimitFromBill(
  db: D1Database,
  cardId: string,
  parsed: BillParseResult
): Promise<boolean> {
  const candidate = extractValidCreditLimit(parsed.credit_limit)
  if (candidate === null) return false

  let card: { credit_limit: number | null; credit_limit_override?: number | null; account_id?: string | null } | null
  try {
    card = await db
      .prepare('SELECT credit_limit, credit_limit_override, account_id FROM credit_cards WHERE id = ?')
      .bind(cardId)
      .first<{ credit_limit: number | null; credit_limit_override?: number | null; account_id?: string | null }>()
  } catch {
    card = await db
      .prepare('SELECT credit_limit, credit_limit_override FROM credit_cards WHERE id = ?')
      .bind(cardId)
      .first<{ credit_limit: number | null; credit_limit_override?: number | null }>()
  }
  if (!card) return false

  // 同步账户级共享额度（若卡片属于共享额度账户且账户尚未设置共享额度）
  if (card.account_id) {
    try {
      const acc = await db
        .prepare('SELECT id, shared_credit_limit, quota_mode FROM credit_accounts WHERE id = ?')
        .bind(card.account_id)
        .first<{ id: string; shared_credit_limit: number | null; quota_mode: string }>()
      if (acc && acc.quota_mode === 'shared' && (acc.shared_credit_limit == null || acc.shared_credit_limit <= 0)) {
        await db.prepare('UPDATE credit_accounts SET shared_credit_limit = ? WHERE id = ?')
          .bind(candidate, acc.id).run()
      }
    } catch {
      // ignore
    }
  }

  if (card.credit_limit_override != null) return false
  if ((Number(card.credit_limit) || 0) > 0) return false

  await db
    .prepare('UPDATE credit_cards SET credit_limit = ? WHERE id = ?')
    .bind(candidate, cardId)
    .run()
  return true
}

/**
 * 用本期账单证据同步卡档账单日（直发与附件路径共用）。
 *
 * 卡档账单日残留旧值（民生 9765 的 4 月旧账期值、邮储的默认 10）的根因之一
 * 是账单日只在「建卡」时写一次，之后每期账单再准也不回写。这里在每期账单
 * 落库后回写，但要求至少一个客观日期证据与候选值互相印证：
 *   - 本期出账日（statement_date）的「日」== 候选值；或
 *   - 历史账单里有一期出账日的「日」== 候选值（连续 2 期相同）。
 * 只有正文明示的「账单日 X」而没有出账日佐证时不更新——AI 幻觉单证据不配
 * 改卡档（Chase 通知邮件的 "as of Oct 16" 就是这类污染源）。
 *
 * @returns 是否更新了卡档（供日志记录）。
 */
export async function syncBillingDayFromBill(
  db: D1Database,
  cardId: string,
  parsed: BillParseResult
): Promise<boolean> {
  const statementDateDay = parsed.statement_date
    ? new Date(parsed.statement_date).getDate()
    : null
  const explicit = parsed.statement_day
  const candidate =
    typeof explicit === 'number' && explicit >= 1 && explicit <= 31
      ? Math.trunc(explicit)
      : statementDateDay
  if (!candidate || candidate < 1 || candidate > 31) return false

  const card = await db
    .prepare('SELECT billing_day FROM credit_cards WHERE id = ?')
    .bind(cardId)
    .first<{ billing_day: number }>()
  if (!card || card.billing_day === candidate) return false

  const currentConfirms = statementDateDay === candidate
  let previousConfirms = false
  if (parsed.bill_month) {
    const prev = await db
      .prepare(
        `SELECT statement_date FROM bills
         WHERE card_id = ? AND bill_month < ? AND statement_date IS NOT NULL
         ORDER BY bill_month DESC LIMIT 6`
      )
      .bind(cardId, parsed.bill_month)
      .all<{ statement_date: string }>()
    previousConfirms = (prev.results || []).some(
      row => new Date(row.statement_date).getDate() === candidate
    )
  }
  if (!currentConfirms && !previousConfirms) return false

  await db
    .prepare('UPDATE credit_cards SET billing_day = ? WHERE id = ? AND billing_day != ?')
    .bind(candidate, cardId, candidate)
    .run()
  return true
}

/**
 * 把顶层转发包里的 .eml 附件逐个拆成独立的嵌套账单邮件。
 *
 * 每个嵌套 .eml 都当成一封完整邮件重新走 parseRawMessage：它自己可能还是 multipart，
 * 正文可能是 base64 + gbk，直接当字符串处理会乱码。保留嵌套附件以供共享解析器处理。
 */
export function extractNestedBillMessages(attachments: RawAttachment[]): NestedBillMessage[] {
  const messages: NestedBillMessage[] = []
  let index = 0

  for (const attachment of attachments) {
    if (!isEmlAttachment(attachment)) continue
    index++
    const label = attachment.filename?.trim() || 'attachment-' + index

    try {
      const parsed = parseRawMessage(attachment.bytes)
      messages.push({
        label,
        subject: decodeMimeHeaderValue(parsed.headers.subject) || null,
        from: decodeMimeHeaderValue(parsed.headers.from) || null,
        to: parsed.headers.to,
        date: parsed.headers.date ?? null,
        text: parsed.text,
        attachments: parsed.attachments,
        headerName: extractHeaderDisplayName(parsed.headers.to),
        // 部分银行（如农行）只在正文写「尊敬的X先生/女士」，To 头里没有姓名
        bodyName: extractNameFromBody(parsed.text),
      })
    } catch {
      // 单封坏件不该拖垮整个包，记一条空结果由上层按「无正文」跳过
      messages.push({
        label, subject: null, from: null, to: null, date: null, text: '', headerName: null, bodyName: null, attachments: [],
      })
    }
  }

  return messages
}

export interface BillAttributionInput {
  userId: string
  statement: ParsedStatementItem
  headerName?: string | null
  bodyName?: string | null
  recipient?: string | null
  fromEmail?: string | null
  defaultHolderId?: string | null
  attributionMode?: 'auto_then_default' | 'force_default_unless_conflict'
}

interface AttributionTarget {
  card_id: string
  holder_id: string
  account_id: string | null
  bank_name: string
  bank_official_name?: string | null
  bank_short_name?: string | null
  currency: string
}

async function queryAttributionCards(
  db: D1Database,
  holderId: string,
  tail: string | null,
): Promise<AttributionTarget[]> {
  const tailClause = tail ? 'AND c.card_number_last4 = ?' : "AND c.status = 'active'"
  const binds = tail ? [holderId, tail] : [holderId]
  try {
    const res = await db.prepare(
      `SELECT c.id AS card_id, c.holder_id, c.account_id, p.bank_name,
              b.name AS bank_official_name, b.short_name AS bank_short_name, p.currency
       FROM credit_cards c
       JOIN card_products p ON p.id = c.card_product_id
       LEFT JOIN banks b ON b.id = p.bank_id
       LEFT JOIN credit_accounts a ON a.id = c.account_id
       WHERE c.holder_id = ? ${tailClause} AND c.status != 'cancelled'
         AND c.card_type = 'credit' AND (a.id IS NULL OR (a.status = 'active' AND a.holder_id = c.holder_id))`,
    ).bind(...binds).all<AttributionTarget>()
    return res.results
  } catch {
    const res = await db.prepare(
      `SELECT c.id AS card_id, c.holder_id, c.account_id, p.bank_name, p.currency
       FROM credit_cards c
       JOIN card_products p ON p.id = c.card_product_id
       LEFT JOIN credit_accounts a ON a.id = c.account_id
       WHERE c.holder_id = ? ${tailClause} AND c.status != 'cancelled'
         AND c.card_type = 'credit' AND (a.id IS NULL OR (a.status = 'active' AND a.holder_id = c.holder_id))`,
    ).bind(...binds).all<AttributionTarget>()
    return res.results
  }
}

async function queryAttributionMergedAccounts(
  db: D1Database,
  holderId: string,
  accountTail: string | null,
  statementScope: string | null,
  includeAllActive: boolean,
): Promise<AttributionTarget[]> {
  const scopeClause = includeAllActive
    ? ''
    : "AND (a.account_tail = ? OR (? IS NULL AND ? = 'account_merged'))"
  const binds = includeAllActive
    ? [holderId]
    : [holderId, accountTail, accountTail, statementScope]
  try {
    const res = await db.prepare(
      `SELECT c.id AS card_id, a.holder_id, a.id AS account_id, a.bank_name,
              b.name AS bank_official_name, b.short_name AS bank_short_name, a.currency
       FROM credit_accounts a
       JOIN credit_cards c
         ON c.id = a.primary_card_id AND c.holder_id = a.holder_id AND c.account_id = a.id
       LEFT JOIN banks b ON b.id = a.bank_id
       WHERE a.holder_id = ? AND a.statement_mode = 'merged' AND a.status = 'active'
         AND c.status != 'cancelled' AND c.card_type = 'credit'
         ${scopeClause}`,
    ).bind(...binds).all<AttributionTarget>()
    return res.results
  } catch {
    const res = await db.prepare(
      `SELECT c.id AS card_id, a.holder_id, a.id AS account_id, a.bank_name, a.currency
       FROM credit_accounts a
       JOIN credit_cards c
         ON c.id = a.primary_card_id AND c.holder_id = a.holder_id AND c.account_id = a.id
       WHERE a.holder_id = ? AND a.statement_mode = 'merged' AND a.status = 'active'
         AND c.status != 'cancelled' AND c.card_type = 'credit'
         ${scopeClause}`,
    ).bind(...binds).all<AttributionTarget>()
    return res.results
  }
}

async function queryAttributionCardById(
  db: D1Database,
  cardId: string,
  holderIds: string[],
): Promise<AttributionTarget | null> {
  if (!holderIds.length) return null
  const placeholders = holderIds.map(() => '?').join(', ')
  try {
    return await db.prepare(
      `SELECT c.id AS card_id, c.holder_id, c.account_id, p.bank_name,
              b.name AS bank_official_name, b.short_name AS bank_short_name, p.currency
       FROM credit_cards c
       JOIN card_products p ON p.id = c.card_product_id
       LEFT JOIN banks b ON b.id = p.bank_id
       LEFT JOIN credit_accounts a ON a.id = c.account_id
       WHERE c.id = ? AND c.holder_id IN (${placeholders}) AND c.status != 'cancelled'
         AND c.card_type = 'credit' AND (a.id IS NULL OR (a.status = 'active' AND a.holder_id = c.holder_id))
       LIMIT 1`,
    ).bind(cardId, ...holderIds).first<AttributionTarget>()
  } catch {
    return await db.prepare(
      `SELECT c.id AS card_id, c.holder_id, c.account_id, p.bank_name, p.currency
       FROM credit_cards c
       JOIN card_products p ON p.id = c.card_product_id
       LEFT JOIN credit_accounts a ON a.id = c.account_id
       WHERE c.id = ? AND c.holder_id IN (${placeholders}) AND c.status != 'cancelled'
         AND c.card_type = 'credit' AND (a.id IS NULL OR (a.status = 'active' AND a.holder_id = c.holder_id))
       LIMIT 1`,
    ).bind(cardId, ...holderIds).first<AttributionTarget>()
  }
}

export async function resolveBillAttribution(
  db: D1Database, input: BillAttributionInput, scope?: HolderScope, preloadedRules?: UserEmailRuleRow[],
): Promise<AttributionResolution> {
  const { statement: parsed } = input
  const { holders } = scope ?? await loadHolderScope(db, input.userId)
  const rules = preloadedRules ?? await loadUserEmailRules(db, input.userId)
  const mappedRule = matchMappingRule(rules, { fromEmail: input.fromEmail, bankName: parsed.bank_name })
  const tail = normalizeCardTail(parsed.card_last4)
  const accountTail = normalizeCardTail(parsed.account_tail) || tail || null
  const wantedBankNames = [...resolveEffectiveBankNames(parsed.bank_name, input.fromEmail)]
  const currency = parsed.currency?.trim().toUpperCase() || null
  const isNoLast4Lookup = !tail && !accountTail && parsed.statement_scope !== 'account_merged'
  const defaultHolderId = holders.find(holder => holder.id === input.defaultHolderId)?.id

  if (mappedRule?.target_card_id) {
    const mappedCard = await queryAttributionCardById(
      db,
      mappedRule.target_card_id,
      holders.map(h => h.id),
    )
    if (mappedCard) {
      if (defaultHolderId && input.attributionMode === 'force_default_unless_conflict' && mappedCard.holder_id !== defaultHolderId) {
        return {
          source: 'conflict',
          holderId: null,
          cardId: null,
          accountId: null,
          trusted: false,
          candidateCardIds: [mappedCard.card_id],
        }
      }
      await recordRuleHit(db, input.userId, mappedRule.id)
      return {
        source: 'unique_card',
        holderId: mappedCard.holder_id,
        cardId: mappedCard.card_id,
        accountId: mappedCard.account_id,
        trusted: true,
        candidateCardIds: [mappedCard.card_id],
        ...(isNoLast4Lookup ? { matchedWithoutLast4: true } : {}),
      }
    }
  }

  if (mappedRule?.target_bank_id) {
    const bankRow = await db
      .prepare('SELECT name, short_name FROM banks WHERE id = ? LIMIT 1')
      .bind(mappedRule.target_bank_id)
      .first<{ name: string | null; short_name: string | null }>()
      .catch(() => null)
    for (const candidateName of [bankRow?.name, bankRow?.short_name]) {
      const normalized = candidateName?.trim()
      if (normalized && !wantedBankNames.includes(normalized)) {
        wantedBankNames.push(normalized)
      }
    }
  }

  const matchesBank = (target: AttributionTarget) =>
    matchesBankNames(
      [target.bank_name, target.bank_official_name, target.bank_short_name],
      wantedBankNames,
    )

  const targets: AttributionTarget[] = []
  if (wantedBankNames.length > 0) {
    for (const holder of holders) {
      if (tail) {
        targets.push(...await queryAttributionCards(db, holder.id, tail))
      }
      if (accountTail || parsed.statement_scope === 'account_merged') {
        targets.push(...await queryAttributionMergedAccounts(
          db, holder.id, accountTail, parsed.statement_scope ?? null, false,
        ))
      }
      if (isNoLast4Lookup && currency) {
        // 无尾号时：仅当持卡人 + 银行 + 币种下存在唯一活跃卡/合并账户时才允许高置信度自动匹配
        targets.push(...await queryAttributionCards(db, holder.id, null))
        targets.push(...await queryAttributionMergedAccounts(
          db, holder.id, null, null, true,
        ))
      }
    }
  }
  const matches = targets.filter(t => matchesBank(t) && (!currency || t.currency?.toUpperCase() === currency))
  const candidates = [...new Set(matches.map(target => target.card_id))].sort()
  const distinctTargets = [...new Map(matches.map(target => [target.account_id ?? target.card_id, target])).values()]
  const result = (source: AttributionSource, holderId: string | null, target?: AttributionTarget): AttributionResolution => ({
    source, holderId, cardId: target?.card_id ?? null, accountId: target?.account_id ?? null,
    trusted: holderId !== null && source !== 'conflict', candidateCardIds: candidates,
    ...(isNoLast4Lookup && target ? { matchedWithoutLast4: true } : {}),
  })
  const conflict = () => result('conflict', null)
  const hints: Array<[AttributionSource, string | null | undefined]> = [
    ['header_name', input.headerName], ['body_honorific', input.bodyName], ['pdf_holder_hint', parsed.holder_hint],
  ]
  const people = hints.flatMap(([source, name]) => matchHolderNames(name, holders).map(holderId => ({ source, holderId })))
  const named = people[0]
  if (named && people.some(person => person.holderId !== named.holderId)) return conflict()
  const recipientAddresses = new Set(input.recipient?.toLowerCase().match(/[\w.!#$%&'*+/=?^\x60{|}~-]+@[\w.-]+\.[a-z0-9-]+/g) ?? [])
  const emailMatches = holders.filter(holder => holder.email && recipientAddresses.has(holder.email.trim().toLowerCase()))
  const emailPerson = emailMatches.length === 1 ? { source: 'holder_email' as const, holderId: emailMatches[0].id } : undefined
  const evidence = named ?? emailPerson
  if (defaultHolderId && input.attributionMode === 'force_default_unless_conflict' &&
      ((evidence && evidence.holderId !== defaultHolderId) ||
       (distinctTargets.length === 1 && distinctTargets[0].holder_id !== defaultHolderId))) return conflict()
  if (distinctTargets.length === 1) {
    const target = distinctTargets[0]
    if (evidence && target.holder_id !== evidence.holderId) return conflict()
    if (mappedRule) await recordRuleHit(db, input.userId, mappedRule.id)
    return result('unique_card', target.holder_id, target)
  }
  if (isNoLast4Lookup && !evidence && distinctTargets.length > 1) {
    return conflict()
  }
  const person = evidence ??
    (defaultHolderId && emailMatches.length === 0
      ? { source: 'connection_default' as const, holderId: defaultHolderId } : undefined)
  if (person) {
    const owned = distinctTargets.filter(target => target.holder_id === person.holderId)
    if (owned.length === 1) return result(person.source, person.holderId, owned[0])
    if (distinctTargets.length) return conflict()
    return result(person.source, person.holderId)
  }
  return distinctTargets.length > 1 || emailMatches.length > 1 ? conflict() : result('unknown', null)
}
