// lib/api/holders.ts
import { query, queryOne, execute, uuid, now, batch } from '../db'
import { getWorkerEnv } from '../db/client'
import { hasTable } from '../db/schema-capabilities'
import type { CardHolder, CreditCard, Bill, CardProduct } from '../types'
import { normalizeAliases } from '../utils'
import { isValidUuid } from '../validation-patterns'
import { buildHolderScopeSql, MemberScopeError } from './member-scope'
import { RpcDomainError } from './errors'

export interface HolderStats {
  cardCount: number
  bankCount: number
  pendingAmount: number
  pendingCardCount: number
}

export interface HolderWithStats extends CardHolder {
  stats: HolderStats
}

export type CreditCardWithProduct = CreditCard & {
  card_product?: CardProduct
}

async function getCardsGroupedByHolder(holderIds: string[]): Promise<Record<string, CreditCardWithProduct[]>> {
  if (holderIds.length === 0) return {}
  const placeholders = holderIds.map(() => '?').join(',')
  const { data: cards, error } = await query<CreditCard & { card_product_id: string }>(
    `SELECT * FROM credit_cards WHERE holder_id IN (${placeholders})`,
    holderIds
  )
  if (error) throw new Error(error.message)
  if (!cards || cards.length === 0) return {}

  const productIds = Array.from(new Set(cards.map(c => c.card_product_id).filter(Boolean)))
  let productMap: Record<string, CardProduct> = {}

  if (productIds.length > 0) {
    const pPlaceholders = productIds.map(() => '?').join(',')
    const { data: products } = await query<CardProduct>(
      `SELECT * FROM card_products WHERE id IN (${pPlaceholders})`,
      productIds
    )
    if (products) {
      productMap = products.reduce((acc, p) => {
        acc[p.id] = p
        return acc
      }, {} as Record<string, CardProduct>)
    }
  }

  const grouped: Record<string, CreditCardWithProduct[]> = {}
  for (const card of cards) {
    const hid = card.holder_id as string
    if (!grouped[hid]) grouped[hid] = []
    grouped[hid].push({
      ...card,
      card_product: productMap[card.card_product_id]
    })
  }
  return grouped
}

async function getUnpaidBillsByCards(cardIds: string[]): Promise<Record<string, Bill[]>> {
  if (cardIds.length === 0) return {}
  const placeholders = cardIds.map(() => '?').join(',')
  const { data, error } = await query<Bill>(
    // 手填金额优先：SQL 层归一化，避免「账单页显示 800、持卡人页显示 1200」
    `SELECT id, card_id, bill_month, statement_start, statement_end, statement_date,
            COALESCE(bill_amount_override, bill_amount) AS bill_amount,
            bill_amount_override, min_payment, due_date, status, created_at
     FROM bills WHERE card_id IN (${placeholders}) AND status IN ('unpaid', 'partial', 'overdue')`,
    cardIds
  )
  if (error) throw new Error(error.message)
  const grouped: Record<string, Bill[]> = {}
  for (const bill of (data || [])) {
    const cid = bill.card_id as string
    if (!grouped[cid]) grouped[cid] = []
    grouped[cid].push(bill)
  }
  return grouped
}

function computeStats(cards: CreditCardWithProduct[], billsByCard: Record<string, Bill[]>): HolderStats {
  const bankNames = new Set(cards.map(c => c.card_product?.bank_name).filter(Boolean))
  let pendingAmount = 0
  const pendingCardIds = new Set<string>()
  for (const card of cards) {
    const bills = billsByCard[card.id] || []
    for (const bill of bills) {
      pendingAmount += Number(bill.bill_amount) || 0
      pendingCardIds.add(card.id)
    }
  }
  return {
    cardCount: cards.length,
    bankCount: bankNames.size,
    pendingAmount,
    pendingCardCount: pendingCardIds.size,
  }
}

/**
 * D1 把 card_holders.aliases 声明为 TEXT，读回来是 JSON 字符串而不是数组。
 * 组件里有 `aliases.join(...)` / `aliases.length` 这类数组用法，直接吃字符串
 * 会抛 `c.aliases.join is not a function` 并让整页白屏。这里在读取边界统一归一化，
 * 数组与 JSON 字符串两种历史形态都能安全通过。
 */
function normalizeHolderAliases<T extends { aliases?: unknown }>(row: T): T {
  if (!row) return row
  if (row.aliases === undefined) return row
  return { ...row, aliases: normalizeAliases(row.aliases) }
}

export async function getHolders(userId?: string): Promise<CardHolder[]> {
  if (!userId) return []
  const scope = await buildHolderScopeSql('ch', userId)
  const { data, error } = await query<CardHolder>(
    `SELECT ch.* FROM card_holders ch WHERE ${scope.sql} ORDER BY ch.created_at DESC`,
    scope.params
  )
  if (error) throw new Error(error.message)
  return (data || []).map(normalizeHolderAliases)
}

/** Card count per holder id, used by the holders management page. */
export async function getHolderCardCounts(
  holderIds: string[]
): Promise<Record<string, number>> {
  if (!holderIds || holderIds.length === 0) return {}
  const placeholders = holderIds.map(() => '?').join(',')
  const { data, error } = await query<{ holder_id: string; count: number }>(
    `SELECT holder_id, COUNT(*) AS count FROM credit_cards
     WHERE holder_id IN (${placeholders}) GROUP BY holder_id`,
    holderIds
  )
  if (error) throw new Error(error.message)
  const counts: Record<string, number> = {}
  for (const row of data || []) counts[row.holder_id] = row.count
  return counts
}

export async function getHoldersWithStats(userId?: string): Promise<HolderWithStats[]> {
  const holders = await getHolders(userId)
  if (holders.length === 0) return []

  const holderIds = holders.map(h => h.id)
  const cardsByHolder = await getCardsGroupedByHolder(holderIds)
  const allCardIds = Object.values(cardsByHolder).flat().map(c => c.id)
  const billsByCard = await getUnpaidBillsByCards(allCardIds)

  return holders.map(holder => {
    const cards = cardsByHolder[holder.id] || []
    const stats = computeStats(cards, billsByCard)
    return { ...holder, stats }
  })
}

export async function getHolder(id: string): Promise<CardHolder> {
  const { data, error } = await queryOne<CardHolder>(
    'SELECT * FROM card_holders WHERE id = ?', [id]
  )
  if (error) throw new Error(error.message)
  if (!data) throw new Error('持卡人不存在')
  return normalizeHolderAliases(data)
}

export async function getHolderDetailStats(holderId: string): Promise<{ cards: CreditCardWithProduct[]; stats: HolderStats }> {
  const cardsByHolder = await getCardsGroupedByHolder([holderId])
  const cards = cardsByHolder[holderId] || []
  const cardIds = cards.map(c => c.id)
  const billsByCard = await getUnpaidBillsByCards(cardIds)
  const stats = computeStats(cards, billsByCard)
  return { cards, stats }
}

export type CreateHolderInput = Omit<CardHolder, 'id' | 'created_at' | 'created_by'> & {
  id?: string
  created_by?: string
}

export async function createHolder(holder: CreateHolderInput): Promise<CardHolder> {
  const trimmedName = holder.name ? holder.name.trim() : ''
  if (!trimmedName || trimmedName.length > 20) {
    throw new RpcDomainError('VALIDATION_FAILED', '持卡人姓名不能为空且不超过 20 个字符')
  }
  const createdBy = holder.created_by || ''
  if (!createdBy) {
    throw new MemberScopeError('未登录，无法创建持卡人')
  }
  const clientId = typeof holder.id === 'string' && isValidUuid(holder.id) ? holder.id : null
  if (clientId) {
    const existing = await queryOne<CardHolder>('SELECT * FROM card_holders WHERE id = ?', [clientId])
    if (existing.data) {
      if (existing.data.managed_by === createdBy) {
        return normalizeHolderAliases(existing.data)
      }
      throw new MemberScopeError('持卡人 ID 冲突')
    }
  }
  const id = clientId ?? uuid()
  const ts = now()
  const aliasesJson = JSON.stringify(normalizeAliases(holder.aliases))
  // W1: 彻底废除邮箱隐式绑定（syncHolderAuthUser），仅写入 managed_by = created_by
  const { error } = await execute(
    'INSERT INTO card_holders (id, created_by, managed_by, name, phone, email, avatar_color, aliases, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, createdBy, createdBy, trimmedName, holder.phone || null, holder.email || null, holder.avatar_color || '#7aadff', aliasesJson, ts]
  )
  if (error) throw new Error(error.message)
  return getHolder(id)
}

export async function updateHolder(id: string, updates: Partial<CardHolder>): Promise<CardHolder> {
  const fields: string[] = []
  const params: unknown[] = []
  if (updates.name !== undefined) {
    const trimmed = typeof updates.name === 'string' ? updates.name.trim() : ''
    if (!trimmed || trimmed.length > 20) {
      throw new RpcDomainError('VALIDATION_FAILED', '持卡人姓名不能为空且不超过 20 个字符')
    }
    fields.push('name = ?')
    params.push(trimmed)
  }
  const fieldMap: Record<string, unknown> = {
    phone: updates.phone,
    email: updates.email,
    avatar_color: updates.avatar_color,
  }
  for (const [key, value] of Object.entries(fieldMap)) {
    if (value !== undefined) {
      fields.push(`${key} = ?`)
      params.push(value)
    }
  }
  if (updates.aliases !== undefined) {
    fields.push('aliases = ?')
    params.push(JSON.stringify(normalizeAliases(updates.aliases)))
  }
  if (fields.length === 0) {
    throw new RpcDomainError('VALIDATION_FAILED', '没有需要更新的字段')
  }
  params.push(id)
  // 白名单字段更新：严禁改写 created_by / managed_by / auth_user_id，也不再调用 syncHolderAuthUser
  const { error } = await execute(
    `UPDATE card_holders SET ${fields.join(', ')} WHERE id = ?`,
    params,
  )
  if (error) throw new Error(error.message)
  return getHolder(id)
}

/**
 * 用户维护本人可访问持卡人档案的匹配别名。
 */
export async function updateMyHolderAliases(
  holderId: string,
  aliases: unknown,
  userId?: string,
): Promise<CardHolder> {
  if (!userId) throw new MemberScopeError('未登录，无法修改持卡人别名')
  if (typeof holderId !== 'string' || !holderId) {
    throw new RpcDomainError('VALIDATION_FAILED', '缺少持卡人 ID')
  }
  if (!Array.isArray(aliases)) {
    throw new RpcDomainError('VALIDATION_FAILED', '别名必须是字符串数组')
  }
  const scope = await buildHolderScopeSql('ch', userId)
  const { data } = await queryOne<{ id: string }>(
    `SELECT ch.id FROM card_holders ch WHERE ch.id = ? AND ${scope.sql}`,
    [holderId, ...scope.params],
  )
  if (!data) {
    const { data: exists } = await queryOne<{ id: string }>('SELECT id FROM card_holders WHERE id = ?', [holderId])
    if (!exists) throw new RpcDomainError('NOT_FOUND', '持卡人不存在')
    throw new MemberScopeError('无权修改其他成员的持卡人别名')
  }

  const normalized = normalizeAliases(aliases)
  if (normalized.length > 20) {
    throw new RpcDomainError('VALIDATION_FAILED', '别名最多 20 个')
  }
  await execute('UPDATE card_holders SET aliases = ? WHERE id = ?', [
    JSON.stringify(normalized),
    holderId,
  ])
  return getHolder(holderId)
}

export async function deleteHolder(
  id: string,
  opts?: { cascade?: boolean },
): Promise<{ deleted: true; card_count: number; bill_count: number }> {
  if (typeof id !== 'string' || !id.trim()) {
    throw new RpcDomainError('VALIDATION_FAILED', '缺少合法的持卡人 ID')
  }
  const { data: existing } = await queryOne<{ id: string }>(
    'SELECT id FROM card_holders WHERE id = ?',
    [id],
  )
  if (!existing) throw new RpcDomainError('NOT_FOUND', '持卡人不存在')

  const [cardCountRes, billCountRes, payableCountRes] = await Promise.all([
    queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM credit_cards WHERE holder_id = ?', [id]),
    queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM bills b
       JOIN credit_cards cc ON cc.id = b.card_id
       WHERE cc.holder_id = ?`,
      [id],
    ),
    queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM recurring_payables WHERE holder_id = ?', [id]),
  ])
  const cardCount = Number(cardCountRes.data?.n ?? 0)
  const billCount = Number(billCountRes.data?.n ?? 0)
  const payableCount = Number(payableCountRes.data?.n ?? 0)

  if ((cardCount > 0 || payableCount > 0) && opts?.cascade !== true) {
    throw new RpcDomainError(
      'CONFLICT',
      '该持卡人名下仍有卡片与账单，确认后将一并删除',
      { card_count: cardCount, bill_count: billCount, payable_count: payableCount },
    )
  }

  // 1. 清理持卡人、名下卡片、名下账单的 R2 附件
  const { data: attRows } = await query<{ storage_path: string }>(
    `SELECT storage_path FROM record_attachments
     WHERE (record_type = 'holder' AND record_id = ?)
        OR (record_type = 'card' AND record_id IN (SELECT id FROM credit_cards WHERE holder_id = ?))
        OR (record_type = 'bill' AND record_id IN (
          SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ?
        ))`,
    [id, id, id],
  )
  const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined
  if (bucket && attRows && attRows.length > 0) {
    const keys = Array.from(new Set(attRows.map((r) => r.storage_path).filter(Boolean)))
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500)
      try {
        await bucket.delete(chunk)
      } catch {
        for (const k of chunk) await bucket.delete(k).catch(() => undefined)
      }
    }
  }

  // 2. 在单事务中按叶 -> 根拓扑顺序清理全部外键依赖
  const hasPurgeLocks = await hasTable('_cascade_purge_locks')
  const stmts: Array<{ sql: string; params?: unknown[] }> = []

  if (hasPurgeLocks) {
    stmts.push({
      sql: "INSERT OR REPLACE INTO _cascade_purge_locks (scope_type, scope_id) VALUES ('holder', ?)",
      params: [id],
    })
  }

  stmts.push(
    {
      sql: `DELETE FROM opportunity_notification_deliveries
            WHERE job_id IN (SELECT id FROM opportunity_notification_jobs WHERE holder_id = ?)`,
      params: [id],
    },
    { sql: 'DELETE FROM opportunity_notification_jobs WHERE holder_id = ?', params: [id] },
    {
      sql: `DELETE FROM opportunity_user_states
            WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = ?)`,
      params: [id],
    },
    { sql: 'DELETE FROM opportunity_fulfillments WHERE holder_id = ?', params: [id] },
    {
      sql: `DELETE FROM opportunity_legacy_links
            WHERE target_usage_id IN (
              SELECT id FROM opportunity_usages
              WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = ?)
            )`,
      params: [id],
    },
    {
      sql: `DELETE FROM opportunity_events
            WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = ?)`,
      params: [id],
    },
    {
      sql: `DELETE FROM opportunity_usages
            WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = ?)`,
      params: [id],
    },
    {
      sql: `DELETE FROM opportunity_task_cycles
            WHERE task_id IN (SELECT id FROM opportunity_tasks WHERE holder_id = ?)`,
      params: [id],
    },
    { sql: 'DELETE FROM opportunity_tasks WHERE holder_id = ?', params: [id] },
    {
      sql: `DELETE FROM opportunity_cycles
            WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = ?)`,
      params: [id],
    },
    { sql: 'DELETE FROM opportunity_account_cards WHERE holder_id = ?', params: [id] },
    { sql: 'DELETE FROM opportunity_accounts WHERE holder_id = ?', params: [id] },
    {
      sql: `DELETE FROM opportunity_rule_versions
            WHERE definition_id IN (
              SELECT id FROM opportunity_definitions WHERE visibility = 'private' AND private_holder_id = ?
            )`,
      params: [id],
    },
    {
      sql: "DELETE FROM opportunity_definitions WHERE visibility = 'private' AND private_holder_id = ?",
      params: [id],
    },
    {
      sql: 'DELETE FROM promo_usages WHERE card_id IN (SELECT id FROM credit_cards WHERE holder_id = ?)',
      params: [id],
    },
    {
      sql: `DELETE FROM record_attachments
            WHERE (record_type = 'holder' AND record_id = ?)
               OR (record_type = 'card' AND record_id IN (SELECT id FROM credit_cards WHERE holder_id = ?))
               OR (record_type = 'bill' AND record_id IN (
                 SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ?
               ))`,
      params: [id, id, id],
    },
    {
      sql: `DELETE FROM payments WHERE bill_id IN (
              SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ?
            )`,
      params: [id],
    },
    {
      sql: `DELETE FROM bill_items WHERE bill_id IN (
              SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ?
            )`,
      params: [id],
    },
    {
      sql: `DELETE FROM bill_card_subtotals WHERE bill_id IN (
              SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ?
            )`,
      params: [id],
    },
    {
      sql: `DELETE FROM reminder_logs
            WHERE card_id IN (SELECT id FROM credit_cards WHERE holder_id = ?)
               OR bill_id IN (SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ?)`,
      params: [id, id],
    },
    {
      sql: 'DELETE FROM installment_plans WHERE card_id IN (SELECT id FROM credit_cards WHERE holder_id = ?)',
      params: [id],
    },
    {
      sql: `DELETE FROM bills
            WHERE card_id IN (SELECT id FROM credit_cards WHERE holder_id = ?)
               OR account_id IN (SELECT id FROM credit_accounts WHERE holder_id = ?)`,
      params: [id, id],
    },
    { sql: 'DELETE FROM credit_cards WHERE holder_id = ?', params: [id] },
    { sql: 'DELETE FROM credit_accounts WHERE holder_id = ?', params: [id] },
    { sql: 'UPDATE recurring_payables SET holder_id = NULL WHERE holder_id = ?', params: [id] },
    { sql: 'DELETE FROM card_holders WHERE id = ?', params: [id] },
  )

  if (hasPurgeLocks) {
    stmts.push({
      sql: "DELETE FROM _cascade_purge_locks WHERE scope_type = 'holder' AND scope_id = ?",
      params: [id],
    })
  }

  const { error } = await batch(stmts)
  if (error) throw new Error(error.message)

  return { deleted: true, card_count: cardCount, bill_count: billCount }
}

/**
 * 将多个次要持卡人归拢合并到一个主持卡人下。
 * D1 batch is used for the transaction (all statements succeed or all fail).
 */
export async function mergeHolders(
  primaryHolderId: string,
  sourceHolderIds: string[]
): Promise<{ mergedCardsCount: number; updatedAliases: string[] }> {
  const uniqueSourceIds = Array.from(new Set(sourceHolderIds)).filter(id => id && id !== primaryHolderId)
  if (!primaryHolderId || uniqueSourceIds.length === 0) {
    return { mergedCardsCount: 0, updatedAliases: [] }
  }

  // Task 10 保护：权益账户/使用/任务按 holder 关联，合并会改写归属并触发
  // 数据库 RESTRICT/触发器。先给出可读的业务冲突，而不是中途失败。
  const sourcePh = uniqueSourceIds.map(() => '?').join(',')
  const { data: opportunityDeps } = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM opportunity_accounts WHERE holder_id IN (${sourcePh})`,
    uniqueSourceIds
  )
  if ((opportunityDeps?.[0]?.n ?? 0) > 0) {
    throw new Error('该持卡人名下存在权益台账账户，合并前需先按发布手册迁移权益数据')
  }

  // 1. Move all cards from source holders to primary holder
  const sourcePlaceholders = uniqueSourceIds.map(() => '?').join(',')
  const { data: cards } = await query<{ id: string }>(
    `SELECT id FROM credit_cards WHERE holder_id IN (${sourcePlaceholders})`,
    uniqueSourceIds
  )
  const cardIds = (cards || []).map(c => c.id)

  if (cardIds.length === 0) {
    // No cards to merge — just delete the source holders
    const deletePlaceholders = uniqueSourceIds.map(() => '?').join(',')
    await execute(`DELETE FROM card_holders WHERE id IN (${deletePlaceholders})`, uniqueSourceIds)
    return { mergedCardsCount: 0, updatedAliases: [] }
  }

  // 2. Batch: move cards + delete source holders
  const cardPlaceholders = cardIds.map(() => '?').join(',')
  const deletePlaceholders = uniqueSourceIds.map(() => '?').join(',')
  const { error } = await batch([
    { sql: `UPDATE credit_cards SET holder_id = ? WHERE id IN (${cardPlaceholders})`, params: [primaryHolderId, ...cardIds] },
    { sql: `DELETE FROM card_holders WHERE id IN (${deletePlaceholders})`, params: uniqueSourceIds },
  ])
  if (error) throw new Error(error.message)

  return { mergedCardsCount: cardIds.length, updatedAliases: [] }
}

// --- Stats page data ---

export interface StatsPageSummary {
  totalLimit: number
  totalUsed: number
  availableLimit: number
  utilizationRate: number
}

export interface StatsPageQuickStats {
  cardCount: number
  monthlyBills: number
  pendingPayment: number
  overdueCount: number
}

export interface StatsPageTrend {
  month: string
  totalAmount: number
}

export interface StatsPageData {
  summary: StatsPageSummary
  quickStats: StatsPageQuickStats
  monthlyTrend: StatsPageTrend[]
}

export async function getHolderStatsPageData(holderId: string): Promise<StatsPageData> {
  const now = new Date()
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  // Fetch cards
  const { data: cards, error: cardError } = await query<
    CreditCard & {
      bank_id?: string | null
      bank_name?: string | null
      currency?: string | null
      account_quota_mode?: string | null
      shared_credit_limit?: number | null
      bank_quota_mode?: string | null
    }
  >(
    `SELECT cc.*, cp.bank_id, cp.bank_name, cp.currency,
            ca.quota_mode AS account_quota_mode, ca.shared_credit_limit,
            b.quota_mode AS bank_quota_mode
     FROM credit_cards cc
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     LEFT JOIN banks b ON cp.bank_id = b.id
     LEFT JOIN credit_accounts ca ON cc.account_id = ca.id
     WHERE cc.holder_id = ?`,
    [holderId]
  )
  if (cardError) throw new Error(cardError.message)
  const allCards = cards || []
  const activeCards = allCards.filter(c => c.status === 'active')
  const cardIds = allCards.map(c => c.id)

  // Fetch bills
  let allBills: Bill[] = []
  if (cardIds.length > 0) {
    const placeholders = cardIds.map(() => '?').join(',')
    const { data: bills, error: billError } = await query<Bill>(
      // 手填金额优先：统计口径必须与账单页一致
      `SELECT id, card_id, bill_month, statement_start, statement_end, statement_date,
              COALESCE(bill_amount_override, bill_amount) AS bill_amount,
              bill_amount_override, min_payment, due_date, status, created_at
       FROM bills WHERE card_id IN (${placeholders})`, cardIds
    )
    if (billError) throw new Error(billError.message)
    allBills = (bills || []) as Bill[]
  }

  // Summary: 两级去重聚合总授信额度（共享额度池同银行每池仅计 1 次，不重复叠加）
  const sharedPools: Record<string, { sharedLimit?: number; maxLimit: number }> = {}
  let independentLimit = 0
  for (const c of activeCards) {
    const limit = Number(c.credit_limit) || 0
    const isShared =
      c.account_quota_mode === 'shared' ||
      (!c.account_quota_mode && c.bank_quota_mode === 'shared')

    if (!isShared) {
      if (limit > 0) independentLimit += limit
    } else {
      const bankKey = c.bank_id || c.bank_name || 'unknown'
      const poolKey = `${bankKey}_${c.currency || 'CNY'}`
      if (!sharedPools[poolKey]) {
        sharedPools[poolKey] = {
          sharedLimit:
            c.shared_credit_limit != null ? Number(c.shared_credit_limit) : undefined,
          maxLimit: limit,
        }
      } else {
        if (c.shared_credit_limit != null) {
          sharedPools[poolKey].sharedLimit = Math.max(
            sharedPools[poolKey].sharedLimit ?? 0,
            Number(c.shared_credit_limit)
          )
        }
        sharedPools[poolKey].maxLimit = Math.max(sharedPools[poolKey].maxLimit, limit)
      }
    }
  }

  let totalLimit = independentLimit
  for (const pool of Object.values(sharedPools)) {
    const poolAmount = pool.sharedLimit ?? pool.maxLimit
    if (poolAmount > 0) totalLimit += poolAmount
  }
  const unpaidStatuses: Bill['status'][] = ['unpaid', 'partial', 'overdue']
  const unpaidBills = allBills.filter(b => unpaidStatuses.includes(b.status))
  const totalUsed = unpaidBills.reduce((s, b) => s + (Number(b.bill_amount) || 0), 0)
  const availableLimit = Math.max(0, totalLimit - totalUsed)
  const utilizationRate = totalLimit > 0 ? Math.min(Math.round((totalUsed / totalLimit) * 100), 100) : 0

  // Quick stats
  const monthlyBills = allBills
    .filter(b => b.bill_month === currentMonth)
    .reduce((s, b) => s + (Number(b.bill_amount) || 0), 0)
  const pendingPayment = unpaidBills
    .filter(b => b.status !== 'overdue')
    .reduce((s, b) => s + (Number(b.bill_amount) || 0), 0)
  const overdueCount = allBills.filter(
    b => b.status === 'overdue' && new Date(b.due_date) < now
  ).length

  // 6-month trend
  const monthlyTrend: StatsPageTrend[] = []
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    const totalAmount = allBills
      .filter(b => b.bill_month === month)
      .reduce((s, b) => s + (Number(b.bill_amount) || 0), 0)
    monthlyTrend.push({ month, totalAmount })
  }

  return {
    summary: { totalLimit, totalUsed, availableLimit, utilizationRate },
    quickStats: { cardCount: activeCards.length, monthlyBills, pendingPayment, overdueCount },
    monthlyTrend,
  }
}
