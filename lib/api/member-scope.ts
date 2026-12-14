// lib/api/member-scope.ts — unified user data isolation (W1, server only).
//
// Accessible holders for EVERY role (admin & member) =
//   { h.id | h.managed_by = userId } ∪ { s.holder_id | s.grantee_user_id = userId AND s.status = 'active' }
// Every non-admin RPC goes through guards here before the server function runs;
// guards fail closed with MemberScopeError (mapped to HTTP 403).

import { query, queryOne } from '../db'
import { hasColumns, hasTable } from '../db/schema-capabilities'

export class MemberScopeError extends Error {}

export interface MemberContext {
  userId: string
  role: 'admin' | 'member'
  /** managed_by = userId ∪ active holder_shares(grantee_user_id = userId) */
  holderIds: string[]
  /** 仅 managed_by = userId，供 deleteHolder / mergeHolders 属主专享校验 */
  ownedHolderIds?: string[]
  /** write 权限持卡人集合：managed_by = userId ∪ active write shares */
  writableHolderIds?: string[]
}

/** 统一持卡人归属 SQL 谓词（需已应用 0048 holder_shares 迁移）。 */
export function holderScopeSql(
  alias = 'ch',
  userId: string,
): { sql: string; params: [string, string] } {
  return {
    sql: `(${alias}.managed_by = ? OR EXISTS (SELECT 1 FROM holder_shares hs WHERE hs.holder_id = ${alias}.id AND hs.grantee_user_id = ? AND hs.status = 'active'))`,
    params: [userId, userId],
  }
}

/**
 * 兼容迁移前后的持卡人归属 SQL 谓词：
 * - 存在 holder_shares 表（0048+）：managed_by = ? OR EXISTS (active holder_shares)
 * - 尚未合入 0048 的旧测试库：仅 managed_by = ?
 */
export async function buildHolderScopeSql(
  alias = 'ch',
  userId: string,
  dbOverride?: D1Database,
): Promise<{ sql: string; params: string[] }> {
  if (await hasTable('holder_shares', dbOverride)) {
    return holderScopeSql(alias, userId)
  }
  return { sql: `${alias}.managed_by = ?`, params: [userId] }
}

export async function buildMemberContext(user: {
  id: string
  role: 'admin' | 'member'
}): Promise<MemberContext> {
  const sharesReady = await hasTable('holder_shares')
  const { data } = sharesReady
    ? await query<{ id: string; is_owner: number; permission: string }>(
        `SELECT id, 1 AS is_owner, 'write' AS permission
         FROM card_holders WHERE managed_by = ?
         UNION ALL
         SELECT hs.holder_id AS id, 0 AS is_owner, hs.permission
         FROM holder_shares hs
         JOIN card_holders ch ON ch.id = hs.holder_id
         WHERE hs.grantee_user_id = ? AND hs.status = 'active' AND ch.managed_by != ?`,
        [user.id, user.id, user.id],
      )
    : await query<{ id: string; is_owner: number; permission: string }>(
        `SELECT id, 1 AS is_owner, 'write' AS permission
         FROM card_holders WHERE managed_by = ?`,
        [user.id],
      )

  const holderSet = new Set<string>()
  const ownedSet = new Set<string>()
  const writableSet = new Set<string>()
  for (const row of data || []) {
    if (!row?.id) continue
    holderSet.add(row.id)
    if (row.is_owner === 1) {
      ownedSet.add(row.id)
      writableSet.add(row.id)
    } else if (row.permission === 'write') {
      writableSet.add(row.id)
    }
  }
  return {
    userId: user.id,
    role: user.role,
    holderIds: Array.from(holderSet),
    ownedHolderIds: Array.from(ownedSet),
    writableHolderIds: Array.from(writableSet),
  }
}

export function memberAssert(condition: boolean, message: string): void {
  if (!condition) throw new MemberScopeError(message)
}

export function assertHolderAccess(holderId: unknown, ctx: MemberContext): void {
  memberAssert(typeof holderId === 'string' && ctx.holderIds.includes(holderId), '无权访问其他成员的数据')
}

export function assertOwnedHolderAccess(holderId: unknown, ctx: MemberContext): void {
  const owned = ctx.ownedHolderIds ?? ctx.holderIds
  memberAssert(typeof holderId === 'string' && owned.includes(holderId), '仅持卡人创建者本人可执行该操作')
}

export function assertWritableHolderAccess(holderId: unknown, ctx: MemberContext): void {
  const writable = ctx.writableHolderIds ?? ctx.holderIds
  memberAssert(typeof holderId === 'string' && writable.includes(holderId), '无权修改该持卡人的数据')
}

export function assertHolderIdsAccess(holderIds: unknown, ctx: MemberContext): void {
  memberAssert(Array.isArray(holderIds), '参数必须是持卡人 ID 数组')
  const ids = holderIds as unknown[]
  memberAssert(ids.every(id => typeof id === 'string' && ctx.holderIds.includes(id)), '无权访问其他成员的数据')
}

export async function assertAccountAccess(accountId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof accountId === 'string', '参数必须是信用账户 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    'SELECT holder_id FROM credit_accounts WHERE id = ?',
    [accountId]
  )
  memberAssert(!!data && ctx.holderIds.includes(data.holder_id), '无权访问其他成员的信用账户')
}

export async function assertCardAccess(cardId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof cardId === 'string', '参数必须是卡片 ID')
  const { data } = await queryOne<{ holder_id: string }>('SELECT holder_id FROM credit_cards WHERE id = ?', [cardId])
  memberAssert(!!data && ctx.holderIds.includes(data.holder_id), '无权访问其他成员的卡片')
}

export async function assertWritableCardAccess(cardId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof cardId === 'string', '参数必须是卡片 ID')
  const { data } = await queryOne<{ holder_id: string }>('SELECT holder_id FROM credit_cards WHERE id = ?', [cardId])
  const writable = ctx.writableHolderIds ?? ctx.holderIds
  memberAssert(!!data && writable.includes(data.holder_id), '无权修改或删除其他成员的卡片')
}

export async function assertBillAccess(billId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof billId === 'string', '参数必须是账单 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    'SELECT cc.holder_id FROM bills b JOIN credit_cards cc ON b.card_id = cc.id WHERE b.id = ?',
    [billId]
  )
  memberAssert(!!data && ctx.holderIds.includes(data.holder_id), '无权访问其他成员的账单')
}

export async function assertWritableBillAccess(billId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof billId === 'string', '参数必须是账单 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    'SELECT cc.holder_id FROM bills b JOIN credit_cards cc ON b.card_id = cc.id WHERE b.id = ?',
    [billId]
  )
  const writable = ctx.writableHolderIds ?? ctx.holderIds
  memberAssert(!!data && writable.includes(data.holder_id), '无权修改或删除其他成员的账单')
}

/** 校验所引用的银行或卡产品属于公共目录或当前用户私有目录（隔离他人私有银行/卡产品）。 */
export async function assertCatalogAccess(
  opts: { bankId?: unknown; cardProductId?: unknown },
  userId: string,
): Promise<void> {
  if (typeof opts.bankId === 'string' && opts.bankId.trim()) {
    if (await hasColumns('banks', ['owner_user_id'])) {
      const { data } = await queryOne<{ owner_user_id: string | null }>(
        'SELECT owner_user_id FROM banks WHERE id = ?',
        [opts.bankId],
      )
      memberAssert(
        !!data && (data.owner_user_id === null || data.owner_user_id === userId),
        '无权引用其他用户的私有银行',
      )
    }
  }
  if (typeof opts.cardProductId === 'string' && opts.cardProductId.trim()) {
    if (await hasColumns('card_products', ['owner_user_id'])) {
      const { data } = await queryOne<{ owner_user_id: string | null }>(
        'SELECT owner_user_id FROM card_products WHERE id = ?',
        [opts.cardProductId],
      )
      memberAssert(
        !!data && (data.owner_user_id === null || data.owner_user_id === userId),
        '无权引用其他用户的私有卡产品',
      )
    }
  }
}

/** 周期应付（房租/贷款）归属：按 created_by 判定，用户只能碰自己创建的记录。 */
export async function assertPayableAccess(payableId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof payableId === 'string', '参数必须是应付事项 ID')
  const { data } = await queryOne<{ created_by: string }>(
    'SELECT created_by FROM recurring_payables WHERE id = ?',
    [payableId]
  )
  memberAssert(!!data && data.created_by === ctx.userId, '无权访问其他成员的应付事项')
}

export async function assertBenefitAccess(benefitId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof benefitId === 'string', '参数必须是权益 ID')
  if (ctx.holderIds.length === 0) throw new MemberScopeError('无权使用其他成员卡片的权益')
  const placeholders = ctx.holderIds.map(() => '?').join(',')
  const { data } = await queryOne<{ holder_id: string }>(
    `SELECT cc.holder_id FROM benefits bn
     JOIN credit_cards cc ON bn.card_product_id = cc.card_product_id
     WHERE bn.id = ? AND cc.holder_id IN (${placeholders})
     LIMIT 1`,
    [benefitId, ...ctx.holderIds]
  )
  memberAssert(!!data, '无权使用其他成员卡片的权益')
}

export async function assertDraftAccess(draftId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof draftId === 'string', '参数必须是草稿 ID')
  const { data } = await queryOne<{ created_by: string }>('SELECT created_by FROM bill_import_drafts WHERE id = ?', [draftId])
  memberAssert(!!data && data.created_by === ctx.userId, '无权操作其他用户的导入草稿')
}

export async function assertDraftsAccess(draftIds: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(Array.isArray(draftIds), '参数必须是草稿 ID 数组')
  const uniqueIds = Array.from(new Set(draftIds as unknown[]))
  for (const id of uniqueIds) {
    memberAssert(typeof id === 'string' && id.length > 0, '参数必须是草稿 ID')
  }
  if (uniqueIds.length === 0) return
  for (let i = 0; i < uniqueIds.length; i += 50) {
    const chunk = uniqueIds.slice(i, i + 50) as string[]
    const placeholders = chunk.map(() => '?').join(',')
    const { data } = await query<{ id: string; created_by: string }>(
      `SELECT id, created_by FROM bill_import_drafts WHERE id IN (${placeholders})`,
      chunk,
    )
    const rows = data ?? []
    memberAssert(
      rows.length === chunk.length && rows.every(row => row.created_by === ctx.userId),
      '无权操作其他用户的导入草稿',
    )
  }
}

/** 交易明细归属：bill_items → bills → credit_cards.holder_id（fail closed）。 */
export async function assertBillItemAccess(itemId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof itemId === 'string', '参数必须是账单明细 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    `SELECT cc.holder_id FROM bill_items bi
     JOIN bills b ON b.id = bi.bill_id
     JOIN credit_cards cc ON cc.id = b.card_id
     WHERE bi.id = ?`,
    [itemId],
  )
  memberAssert(!!data && ctx.holderIds.includes(data.holder_id), '无权访问其他成员的账单明细')
}

export async function assertWritableBillItemAccess(itemId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof itemId === 'string', '参数必须是账单明细 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    `SELECT cc.holder_id FROM bill_items bi
     JOIN bills b ON b.id = bi.bill_id
     JOIN credit_cards cc ON cc.id = b.card_id
     WHERE bi.id = ?`,
    [itemId],
  )
  const writable = ctx.writableHolderIds ?? ctx.holderIds
  memberAssert(!!data && writable.includes(data.holder_id), '无权修改其他成员的账单明细')
}

/** 分期计划归属：installment_plans → credit_cards.holder_id（fail closed）。 */
export async function assertInstallmentAccess(planId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof planId === 'string', '参数必须是分期计划 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    `SELECT cc.holder_id FROM installment_plans ip
     JOIN credit_cards cc ON cc.id = ip.card_id
     WHERE ip.id = ?`,
    [planId],
  )
  memberAssert(!!data && ctx.holderIds.includes(data.holder_id), '无权访问其他成员的分期计划')
}

export async function assertWritableInstallmentAccess(planId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof planId === 'string', '参数必须是分期计划 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    `SELECT cc.holder_id FROM installment_plans ip
     JOIN credit_cards cc ON cc.id = ip.card_id
     WHERE ip.id = ?`,
    [planId],
  )
  const writable = ctx.writableHolderIds ?? ctx.holderIds
  memberAssert(!!data && writable.includes(data.holder_id), '无权修改其他成员的分期计划')
}

export async function assertWritableAccountAccess(accountId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof accountId === 'string', '参数必须是信用账户 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    'SELECT holder_id FROM credit_accounts WHERE id = ?',
    [accountId]
  )
  const writable = ctx.writableHolderIds ?? ctx.holderIds
  memberAssert(!!data && writable.includes(data.holder_id), '无权修改其他成员的信用账户')
}

/**
 * 报表导出作用域守卫（W1）：
 * - 显式传了 holder_id（且不为 'all'）→ 校验 assertHolderAccess 并写入 holder_ids = [holder_id]；
 * - scope === 'family' 或未传 holder_id → 锁定为当前用户全部可访问持卡人 holder_ids = [...ctx.holderIds]
 *   （允许个人账号汇总本人名下多个持卡人，严禁退化为全库 null）。
 */
export function guardFamilyExport(request: unknown, ctx: MemberContext): void {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new MemberScopeError('参数必须是导出请求对象')
  }
  const req = request as { scope?: unknown; holder_id?: unknown; holder_ids?: unknown }
  if (typeof req.holder_id === 'string' && req.holder_id && req.holder_id !== 'all') {
    assertHolderAccess(req.holder_id, ctx)
    req.holder_ids = [req.holder_id]
    return
  }
  if (req.holder_id === 'all') {
    delete req.holder_id
  }
  req.holder_ids = [...ctx.holderIds]
}

/**
 * Ledger rows are account-scoped: gmail_ledger_entries.created_by stores the
 * user id that ingested the statement mail. Every role may only touch their own
 * rows; rows with no owner fail closed.
 */
export async function assertLedgerAccess(ledgerId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof ledgerId === 'string', '参数必须是账本记录 ID')
  const { data } = await queryOne<{ created_by: string | null }>(
    'SELECT created_by FROM gmail_ledger_entries WHERE ledger_id = ?',
    [ledgerId]
  )
  memberAssert(!!data && data.created_by === ctx.userId, '无权操作其他用户的邮件账本')
}

/**
 * 草稿附件归属（HUB-154 §3.2 / AC-12）：
 *   允许 = record.uploaded_by === 当前用户
 *        或 存在 created_by === 当前用户 且 (id = record_id OR file_ref = record.id) 的草稿
 * 其余一律 fail-closed。与角色无关——admin 也不能读别人的草稿原件。
 */
export async function assertDraftAttachmentAccess(
  attachmentId: unknown,
  userId: unknown,
): Promise<void> {
  memberAssert(typeof attachmentId === 'string', '参数必须是附件 ID')
  memberAssert(typeof userId === 'string' && !!userId, '未登录')
  const { data } = await queryOne<{ id: string; uploaded_by: string | null; record_id: string }>(
    'SELECT id, uploaded_by, record_id FROM record_attachments WHERE id = ?',
    [attachmentId],
  )
  memberAssert(!!data, '附件不存在')
  if (data!.uploaded_by === userId) return
  const { data: owned } = await queryOne<{ id: string }>(
    'SELECT id FROM bill_import_drafts WHERE (id = ? OR file_ref = ?) AND created_by = ? LIMIT 1',
    [data!.record_id, data!.id, userId],
  )
  memberAssert(!!owned, '无权访问其他用户的草稿附件')
}

const RECORD_TYPE_GUARDS: Record<string, (id: unknown, ctx: MemberContext) => Promise<void>> = {
  bill: assertBillAccess,
  card: assertCardAccess,
  holder: async (id, ctx) => assertHolderAccess(id, ctx),
  draft: async (id, ctx) => {
    memberAssert(typeof id === 'string', '参数必须是草稿 ID')
    const { data } = await queryOne<{ id: string }>(
      'SELECT id FROM bill_import_drafts WHERE id = ? AND created_by = ? LIMIT 1',
      [id, ctx.userId],
    )
    memberAssert(!!data, '无权访问其他用户的草稿附件')
  },
}

/** 写操作版本的记录归属守卫（删除附件等变更动作必须要求 write 权限）。 */
const WRITABLE_RECORD_TYPE_GUARDS: Record<string, (id: unknown, ctx: MemberContext) => Promise<void>> = {
  bill: assertWritableBillAccess,
  card: assertWritableCardAccess,
  holder: async (id, ctx) => assertWritableHolderAccess(id, ctx),
  draft: RECORD_TYPE_GUARDS.draft,
}

export async function assertWritableRecordAccess(
  recordType: unknown,
  recordId: unknown,
  ctx: MemberContext,
): Promise<void> {
  memberAssert(typeof recordType === 'string', '参数缺少记录类型')
  const guard = WRITABLE_RECORD_TYPE_GUARDS[recordType as string]
  memberAssert(!!guard, '无权修改该类型记录的附件')
  await guard(recordId, ctx)
}

export async function assertWritableAttachmentAccessById(
  attachmentId: unknown,
  ctx: MemberContext,
): Promise<void> {
  memberAssert(typeof attachmentId === 'string' && attachmentId.trim().length > 0, '参数缺少附件 ID')
  const { data } = await queryOne<{
    id: string
    record_type: string
    record_id: string
  }>('SELECT id, record_type, record_id FROM record_attachments WHERE id = ?', [attachmentId])
  memberAssert(!!data, '无权访问或删除该附件')
  if (data!.record_type === 'draft') {
    await assertDraftAttachmentAccess(data!.id, ctx.userId)
    return
  }
  await assertWritableRecordAccess(data!.record_type, data!.record_id, ctx)
}

export async function assertRecordAccess(recordType: unknown, recordId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof recordType === 'string', '参数缺少记录类型')
  const guard = RECORD_TYPE_GUARDS[recordType as string]
  memberAssert(!!guard, '无权访问该类型记录的附件')
  await guard(recordId, ctx)
}

/**
 * 权威附件删除校验（修复 IDOR）：
 * 绝不信任客户端传入的 record_type / record_id / storage_path，
 * 先按 id 从数据库读取真实附件行，再按其真实归属校验权限。
 */
export async function assertAttachmentAccessById(
  attachmentId: unknown,
  ctx: MemberContext,
): Promise<void> {
  memberAssert(typeof attachmentId === 'string' && attachmentId.trim().length > 0, '参数缺少附件 ID')
  const { data } = await queryOne<{
    id: string
    record_type: string
    record_id: string
    uploaded_by: string | null
  }>(
    'SELECT id, record_type, record_id, uploaded_by FROM record_attachments WHERE id = ?',
    [attachmentId],
  )
  memberAssert(!!data, '无权访问或删除该附件')
  if (data!.record_type === 'draft') {
    await assertDraftAttachmentAccess(data!.id, ctx.userId)
    return
  }
  await assertRecordAccess(data!.record_type, data!.record_id, ctx)
}

export async function assertBillListAccess(targetBills: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(Array.isArray(targetBills), '参数必须是账单 ID 数组')
  for (const bill of targetBills as unknown[]) {
    const id = bill && typeof bill === 'object' ? (bill as { id?: unknown }).id : bill
    await assertBillAccess(id, ctx)
  }
}

/** Rewrite analytics filters so every role only ever aggregates their accessible holders. */
export async function applyAnalyticsScope(filters: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(!!filters && typeof filters === 'object' && !Array.isArray(filters), '参数必须是筛选对象')
  const f = filters as { holder_id?: unknown; holder_ids?: unknown; card_id?: unknown }
  if (typeof f.card_id === 'string' && f.card_id) {
    await assertCardAccess(f.card_id, ctx)
    return
  }
  if (typeof f.holder_id === 'string' && f.holder_id && f.holder_id !== 'all') {
    assertHolderAccess(f.holder_id, ctx)
    f.holder_ids = [f.holder_id]
    return
  }
  if (f.holder_id === 'all') {
    delete f.holder_id
  }
  f.holder_ids = [...ctx.holderIds]
}

/**
 * 推荐/ROI 作用域守卫（W1 统一全角色口径）：
 * - 未传 holder_id 或传 'all' → 清除 'all'，由服务端 SQL 按当前用户全部可访问持卡人收敛；
 * - 显式传非本人 holder_id → 403 MemberScopeError。
 */
export async function guardRecommendationScope(args: unknown[], ctx: MemberContext): Promise<void> {
  const input = args[0]
  if (input === undefined || input === null) return
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new MemberScopeError('参数缺少推荐输入对象')
  }
  const payload = input as Record<string, unknown>
  const holderId = payload.holder_id
  if (holderId === undefined || holderId === null || holderId === '' || holderId === 'all') {
    if (holderId === 'all') {
      delete payload.holder_id
    }
    return
  }
  if (typeof holderId !== 'string') {
    throw new MemberScopeError('无权查看其他成员的卡片推荐')
  }
  assertHolderAccess(holderId, ctx)
}

/** Response filter for card rows keyed by holder_id. */
export function filterCardsByHolder<T extends { holder_id?: string }>(rows: T[], ctx: MemberContext): T[] {
  return rows.filter(row => (row.holder_id ? ctx.holderIds.includes(row.holder_id) : false))
}

/** Response filter for holder rows. */
export function filterHolders<T extends { id: string }>(rows: T[], ctx: MemberContext): T[] {
  return rows.filter(row => ctx.holderIds.includes(row.id))
}

/** 批量账单写操作守卫（逐条要求 write 权限）。 */
export async function assertWritableBillListAccess(targetBills: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(Array.isArray(targetBills), '参数必须是账单 ID 数组')
  for (const bill of targetBills as unknown[]) {
    await assertWritableBillAccess(bill, ctx)
  }
}
