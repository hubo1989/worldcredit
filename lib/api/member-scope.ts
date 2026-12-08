// lib/api/member-scope.ts — family-member data isolation (server only).
//
// Members are bound to card_holders rows via card_holders.auth_user_id.
// Every member RPC goes through a guard here before the server function
// runs; guards fail closed with MemberScopeError (mapped to HTTP 403).
// Admins skip all guards: the route only calls memberGuard when
// session.role === 'member', so nothing here is expected to be role-aware.

import { query, queryOne } from '../db'

export class MemberScopeError extends Error {}

export interface MemberContext {
  userId: string
  role: 'admin' | 'member'
  holderIds: string[]
}

export async function buildMemberContext(user: {
  id: string
  role: 'admin' | 'member'
}): Promise<MemberContext> {
  if (user.role === 'admin') {
    return { userId: user.id, role: 'admin', holderIds: [] }
  }
  const { data } = await query<{ id: string }>('SELECT id FROM card_holders WHERE auth_user_id = ?', [
    user.id,
  ])
  return { userId: user.id, role: 'member', holderIds: (data || []).map(h => h.id) }
}

function memberAssert(condition: boolean, message: string): void {
  if (!condition) throw new MemberScopeError(message)
}

export function assertHolderAccess(holderId: unknown, ctx: MemberContext): void {
  memberAssert(typeof holderId === 'string' && ctx.holderIds.includes(holderId), '无权访问其他成员的数据')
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

export async function assertBillAccess(billId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof billId === 'string', '参数必须是账单 ID')
  const { data } = await queryOne<{ holder_id: string }>(
    'SELECT cc.holder_id FROM bills b JOIN credit_cards cc ON b.card_id = cc.id WHERE b.id = ?',
    [billId]
  )
  memberAssert(!!data && ctx.holderIds.includes(data.holder_id), '无权访问其他成员的账单')
}

/** 周期应付（房租/贷款）归属：按 created_by 判定，成员只能碰自己创建的记录。 */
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
  // Scope the join to the member's own holders before taking any row: an
  // unqualified LIMIT 1 could pick another holder's card and wrongly deny a
  // member who genuinely holds the same product (P0, WC-BEN-12 spec).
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

/**
 * 全家庭报表导出的成员隔离（AC-5.2）：
 * - `scope === 'family'` 一律 403（成员没有「全家庭」视野）；
 * - 传了非本人 `holder_id` 一律 403；
 * - 未传 holder_id 时仅当成员只绑定一个持卡人档案才自动补全，否则要求显式选择。
 * 就地改写入参对象，导出服务后续只认 `holder_id`。
 */
export function guardFamilyExport(request: unknown, ctx: MemberContext): void {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new MemberScopeError('参数必须是导出请求对象')
  }
  const req = request as { scope?: unknown; holder_id?: unknown }
  if (req.scope === 'family') {
    throw new MemberScopeError('无权导出全家庭对账单')
  }
  if (ctx.holderIds.length === 0) {
    throw new MemberScopeError('当前账号未绑定持卡人档案')
  }
  if (typeof req.holder_id === 'string' && req.holder_id) {
    assertHolderAccess(req.holder_id, ctx)
    return
  }
  if (ctx.holderIds.length !== 1) {
    throw new MemberScopeError('请选择你自己的持卡人档案后重试')
  }
  req.holder_id = ctx.holderIds[0]
}

/**
 * Ledger rows are account-scoped: gmail_ledger_entries.created_by stores the
 * user id that ingested the statement mail. A member may only touch their own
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
  // record_type = 'draft' 时 record_id 是草稿 ID：只认本人创建的草稿。
  draft: async (id, ctx) => {
    memberAssert(typeof id === 'string', '参数必须是草稿 ID')
    const { data } = await queryOne<{ id: string }>(
      'SELECT id FROM bill_import_drafts WHERE id = ? AND created_by = ? LIMIT 1',
      [id, ctx.userId],
    )
    memberAssert(!!data, '无权访问其他用户的草稿附件')
  },
}

export async function assertRecordAccess(recordType: unknown, recordId: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(typeof recordType === 'string', '参数缺少记录类型')
  const guard = RECORD_TYPE_GUARDS[recordType as string]
  memberAssert(!!guard, '无权访问该类型记录的附件')
  await guard(recordId, ctx)
}

export async function assertBillListAccess(targetBills: unknown, ctx: MemberContext): Promise<void> {
  // Fail closed. Returning early on a non-array would let a member through with
  // a payload we never validated; that contradicts the module contract above.
  memberAssert(Array.isArray(targetBills), '参数必须是账单 ID 数组')
  for (const bill of targetBills as unknown[]) {
    const id = bill && typeof bill === 'object' ? (bill as { id?: unknown }).id : bill
    await assertBillAccess(id, ctx)
  }
}

/** Rewrite analytics filters so a member can only ever aggregate their own holder. */
export async function applyAnalyticsScope(filters: unknown, ctx: MemberContext): Promise<void> {
  memberAssert(!!filters && typeof filters === 'object' && !Array.isArray(filters), '参数必须是筛选对象')
  const f = filters as { holder_id?: unknown; card_id?: unknown }
  if (typeof f.card_id === 'string' && f.card_id) {
    await assertCardAccess(f.card_id, ctx)
    return
  }
  memberAssert(ctx.holderIds.length > 0, '当前账号未绑定持卡人档案')
  if (typeof f.holder_id === 'string' && f.holder_id) {
    assertHolderAccess(f.holder_id, ctx)
  } else {
    memberAssert(ctx.holderIds.length === 1, '请选择你自己的持卡人档案后重试')
    f.holder_id = ctx.holderIds[0]
  }
}

/**
 * 推荐/ROI 作用域守卫（HUB-175 §5、AC-4.1）。
 *
 * 成员只能看自己名下的持卡人：
 * - 未绑定任何持卡人档案的成员直接拒绝；
 * - 显式传 'all' 或非本人 holder_id 立即 403（MemberScopeError）；
 * - 未传 holder_id 时自动锁定到本人的持卡人范围（服务端 SQL 仍会二次过滤）。
 *
 * 注意 memberGuard 在 prependActor 之前运行，因此客户端第 1 个入参恒为 args[0]。
 */
export async function guardRecommendationScope(args: unknown[], ctx: MemberContext): Promise<void> {
  const input = args[0]
  // 无入参（例如 getFamilyAnnualFeeRoi() 不带 filters）：交给服务端按本人范围收敛
  if (input === undefined || input === null) return
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new MemberScopeError('参数缺少推荐输入对象')
  }
  const payload = input as Record<string, unknown>
  if (ctx.holderIds.length === 0) {
    throw new MemberScopeError('当前账号未绑定持卡人档案')
  }
  const holderId = payload.holder_id
  if (holderId === undefined || holderId === null || holderId === '') {
    // 未显式指定：交给服务端 SQL 的 holderScopePredicate 收敛到本人范围
    return
  }
  if (holderId === 'all' || typeof holderId !== 'string') {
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
