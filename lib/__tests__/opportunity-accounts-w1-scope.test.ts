// lib/__tests__/opportunity-accounts-w1-scope.test.ts — W1 作用域回归：
// accounts.server.ts 里 5 个命令的「批内授权断言」必须与读路径使用同一套
// holder 作用域（managed_by ∪ active holder_shares），不能退回 role/auth_user_id 旧口径。
//
// 旧实现下：
//   - admin 的断言是 (created_by = ? OR managed_by = ?)，
//   - member 的断言是 auth_user_id = ?，
// 而 createHolder 已不再写 auth_user_id、显式共享走 holder_shares，
// 于是「共享持卡人」与「managed_by 但非 created_by」都会在批内断言里误判成冲突。
//
// 每个命令覆盖四种场景：属主 / 无共享的其他成员 / 另一个 admin / 只读共享被授权人。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createOpportunityDb, type SqliteD1 } from './helpers/sqlite-d1'
import { seedOpportunityFixtures, FIXTURE_IDS } from './helpers/opportunity-fixtures'
import { setDb } from '../db/client'
import {
  createOpportunityAccount,
  confirmOpportunityEligibility,
  confirmOpeningBalance,
  assignLegacyUsage,
  updateOpportunityCycleWorkflow,
} from '../opportunities/accounts.server'
import { OpportunityError } from '../opportunities/errors'
import type { OpportunityActor, RuleSnapshotV1 } from '../opportunities/types'

let db: SqliteD1
const f = FIXTURE_IDS

const owner: OpportunityActor = { user_id: f.users.adminA, role: 'admin' }
const memberNoShare: OpportunityActor = { user_id: f.users.memberA, role: 'member' }
const otherAdmin: OpportunityActor = { user_id: f.users.adminB, role: 'admin' }
/** memberA 拿到 h-self 的只读共享后的 actor */
const shareGrantee: OpportunityActor = { user_id: f.users.memberA, role: 'member' }

let defSeq = 0

function makeRules(overrides: Partial<RuleSnapshotV1> = {}): RuleSnapshotV1 {
  return {
    schema_version: 1,
    title: '经典白金 贵宾厅',
    description: null,
    category: 'travel',
    time_zone: 'Asia/Shanghai',
    bank_id: f.banks.cmb,
    card_product_ids: [f.products.cmbClassic],
    valid_from: null,
    valid_until_before: null,
    open_ended: true,
    weekdays: null,
    cycle: { kind: 'monthly', anchor_month: null, anchor_day: 1, anchor_source: null },
    allocation: 'recurring',
    count_limit: 6,
    amount_limit_minor: null,
    currency: null,
    unit_label: '次',
    eligibility_text: null,
    requires_personal_confirmation: false,
    claim_window: null,
    booking_window: null,
    workflow_time_basis: 'fixed',
    booking_consumes: 'reserve_then_use',
    cancellation_rule: 'confirm_with_issuer',
    entry: { website_url: null, app_name: null, app_path: null },
    ...overrides,
  } as RuleSnapshotV1
}

async function seedDefinition(rules: RuleSnapshotV1, effectiveFrom = '2026-01-01') {
  const n = ++defSeq
  const defId = `odef-w1-${n}`
  const versionId = `orv-w1-${n}`
  await db.batch([
    db
      .prepare(
        `INSERT INTO opportunity_definitions (id, kind, visibility, private_holder_id, created_by, created_at)
         VALUES (?, 'benefit', 'shared', NULL, ?, '2026-01-01T00:00:00Z')`,
      )
      .bind(defId, f.users.adminA),
    db
      .prepare(
        `INSERT INTO opportunity_rule_versions (id, definition_id, version, effective_from, rules_json, verification, published_at)
         VALUES (?, ?, 1, ?, ?, 'user_confirmed', '2026-01-01T00:00:00Z')`,
      )
      .bind(versionId, defId, effectiveFrom, JSON.stringify(rules)),
  ])
  return { defId, versionId }
}

/** 给 memberA 一条 h-self 的显式只读共享。 */
function grantReadShare(): void {
  db.exec(`
    INSERT INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)
    VALUES ('sh-w1-read', '${f.holders.self}', '${f.users.memberA}', '${f.users.adminA}', 'read', 'active');
  `)
}

function expectForbidden(promise: Promise<unknown>) {
  return expect(promise).rejects.toMatchObject({ code: 'FORBIDDEN_OR_NOT_FOUND' })
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-15T08:00:00Z'))
  db = createOpportunityDb()
  await seedOpportunityFixtures(db)
  setDb(db as unknown as D1Database)
})

afterEach(() => {
  vi.useRealTimers()
  setDb(null)
  db.close()
})

describe('W1 作用域：opportunity accounts 5 个命令的批内授权断言', () => {
  it('createOpportunityAccount：属主可建，无共享成员 / 其他 admin 被拒，只读共享可建', async () => {
    const { defId } = await seedDefinition(makeRules())
    const input = (key: string) => ({
      definition_id: defId,
      holder_id: f.holders.self,
      card_ids: [f.cards.selfMain],
      scope_kind: 'card' as const,
      request_key: key,
    })

    await expectForbidden(createOpportunityAccount(memberNoShare, input('key-w1-member-0001')))
    await expectForbidden(createOpportunityAccount(otherAdmin, input('key-w1-adminb-0001')))

    // 旧实现下：批内断言走 auth_user_id（成员）或 created_by（admin），
    // 显式共享的持卡人会在这里被误判成 CONFLICT「该账户已存在」
    grantReadShare()
    const shared = await createOpportunityAccount(shareGrantee, input('key-w1-share-000001'))
    expect(shared.already_exists).toBe(false)
    expect(shared.account.holder_id).toBe(f.holders.self)

    const owned = await createOpportunityAccount(owner, input('key-w1-owner-000001'))
    expect(owned.already_exists).toBe(true)
  })

  it('confirmOpportunityEligibility / confirmOpeningBalance / updateOpportunityCycleWorkflow / assignLegacyUsage：作用域一致', async () => {
    // per_cycle：updateOpportunityCycleWorkflow 只接受按批次录入窗口的规则
    const { defId } = await seedDefinition(makeRules({ workflow_time_basis: 'per_cycle' }))
    const created = await createOpportunityAccount(owner, {
      definition_id: defId,
      holder_id: f.holders.self,
      card_ids: [f.cards.selfMain],
      scope_kind: 'card',
      request_key: 'key-w1-base-0000001',
    })
    const accountId = created.account.id
    const cycleId = created.cycle!.id
    const accountRevision = created.account.revision
    /** 每个命令都会推进 revision，断言前实时读取，避免自造的 REVISION_CONFLICT */
    const cycleRev = () =>
      (db.raw.prepare('SELECT revision FROM opportunity_cycles WHERE id = ?').get(cycleId) as {
        revision: number
      }).revision
    const accountRev = () =>
      (db.raw.prepare('SELECT revision FROM opportunity_accounts WHERE id = ?').get(accountId) as {
        revision: number
      }).revision

    const eligibility = (key: string) => ({
      account_id: accountId,
      eligibility: 'confirmed' as const,
      eligible_from_on: '2026-10-01',
      note: null,
      expected_revision: accountRevision,
      request_key: key,
    })
    const opening = (key: string) => ({
      cycle_id: cycleId,
      opening_used_count: 1,
      opening_used_minor: 0,
      as_of_on: '2026-10-10',
      reason: null,
      expected_revision: cycleRev(),
      request_key: key,
    })
    const workflow = (key: string) => ({
      cycle_id: cycleId,
      claim_window: null,
      booking_window: null,
      reason: 'w1',
      expected_revision: cycleRev(),
      request_key: key,
    })
    const legacy = (key: string) => ({
      source_table: 'benefit_usages' as const,
      source_id: `bu-w1-${key}`,
      account_id: accountId,
      cycle_id: cycleId,
      card_id: f.cards.selfMain,
      used_on: '2026-10-10',
      quantity: 1,
      amount_minor: 0,
      included_in_opening: false,
      reason: 'w1',
      request_key: key,
    })

    // 无共享成员 / 另一个 admin：读路径守卫直接拒绝
    await expectForbidden(confirmOpportunityEligibility(memberNoShare, eligibility('key-w1-m-elig-0001')))
    await expectForbidden(confirmOpeningBalance(memberNoShare, opening('key-w1-m-open-0001')))
    await expectForbidden(updateOpportunityCycleWorkflow(memberNoShare, workflow('key-w1-m-flow-0001')))
    await expectForbidden(assignLegacyUsage(memberNoShare, legacy('key-w1-m-legacy-001')))
    await expectForbidden(confirmOpportunityEligibility(otherAdmin, eligibility('key-w1-b-elig-0001')))
    await expectForbidden(confirmOpeningBalance(otherAdmin, opening('key-w1-b-open-0001')))
    await expectForbidden(updateOpportunityCycleWorkflow(otherAdmin, workflow('key-w1-b-flow-0001')))
    await expectForbidden(assignLegacyUsage(otherAdmin, legacy('key-w1-b-legacy-001')))

    // 只读共享被授权人：批内断言与读路径同口径，不得再被误判成冲突
    grantReadShare()
    await expect(confirmOpportunityEligibility(shareGrantee, eligibility('key-w1-s-elig-0001'))).resolves.toMatchObject({
      account_id: accountId,
    })
    await expect(confirmOpeningBalance(shareGrantee, opening('key-w1-s-open-0001'))).resolves.toMatchObject({
      cycle_id: cycleId,
    })
    await expect(updateOpportunityCycleWorkflow(shareGrantee, workflow('key-w1-s-flow-0001'))).resolves.toMatchObject({
      cycle_id: cycleId,
    })
    await expect(assignLegacyUsage(shareGrantee, legacy('key-w1-s-legacy-001'))).resolves.toBeDefined()

    // 属主同样可用
    await expect(
      confirmOpportunityEligibility(owner, {
        ...eligibility('key-w1-o-elig-0001'),
        expected_revision: accountRev(),
      }),
    ).resolves.toMatchObject({ account_id: accountId })
  })

  it('批内断言不再依赖 auth_user_id：holder 无该列值时属主仍可写入', async () => {
    // h-self 的 auth_user_id 为 NULL（createHolder 现行行为），旧 member 断言必然失败
    const holder = db.raw
      .prepare('SELECT auth_user_id, managed_by FROM card_holders WHERE id = ?')
      .get(f.holders.self) as { auth_user_id: string | null; managed_by: string | null }
    expect(holder.auth_user_id).toBeNull()
    expect(holder.managed_by).toBe(f.users.adminA)

    const { defId } = await seedDefinition(makeRules())
    const created = await createOpportunityAccount(owner, {
      definition_id: defId,
      holder_id: f.holders.self,
      card_ids: [f.cards.selfMain],
      scope_kind: 'card',
      request_key: 'key-w1-noauth-00001',
    })
    expect(created.already_exists).toBe(false)

    // member 自己名下的 holder（auth_user_id 有值）也仍然只能看自己的
    const memberScopeAccount = createOpportunityAccount(memberNoShare, {
      definition_id: defId,
      holder_id: f.holders.memberSelf,
      card_ids: [],
      scope_kind: 'holder',
      request_key: 'key-w1-memberself-01',
    })
    await expect(memberScopeAccount).rejects.toBeInstanceOf(OpportunityError)
  })
})
