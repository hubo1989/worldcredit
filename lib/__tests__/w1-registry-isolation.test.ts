// lib/__tests__/w1-registry-isolation.test.ts — T1-6: Full RPC_REGISTRY traversal & W1 multi-account isolation suite.
//
// Verifies:
// 1. 100% of RPC_REGISTRY entries are explicitly categorized and guarded (zero unguarded endpoints).
// 2. Unified W1 isolation for BOTH `member` and `admin` roles (no admin bypass on user data).
// 3. Implicit `auth_user_id` email binding is completely removed; explicit `holder_shares` (`read` vs `write`) works.
// 4. Owner self-service: `banks.createPrivateBank`, `holders.updateHolder`, `holders.deleteHolder`, `holders.mergeHolders`,
//    `cards.deleteCard` (both merged multi-card anchor shift and last-card account+bills cleanup), `bills.deleteBill` (with R2),
//    `attachments.deleteRecordAttachment` (DB-authoritative anti-IDOR).
// 5. `/api/sync/pull` & `/api/sync/push` W1 isolation, private bank display_name projection, `sync_epoch` / `reset_required`,
//    and offline/online mutation boundary.

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { RPC_REGISTRY } from '../api/registry'
import { dispatchRpc } from '../api/rpc-dispatch'
import { setDb, setWorkerEnv } from '../db/client'
import { createSessionValue, type SessionUser } from '../session'
import { POST as syncPullHandler } from '../../app/api/sync/pull/route'
import { POST as syncPushHandler } from '../../app/api/sync/push/route'
import { createOpportunityDb, type SqliteD1 } from './helpers/sqlite-d1'
import { ensureW1W2Schema } from './helpers/w1-w2-migrations'

const NOW = '2026-11-29T10:00:00Z'

const USER_A: SessionUser = {
  id: 'u-w1-a',
  email: 'alice@example.test',
  name: 'Alice',
  role: 'member',
  created_at: NOW,
}

const USER_B: SessionUser = {
  id: 'u-w1-b',
  email: 'bob@example.test',
  name: 'Bob',
  role: 'member',
  created_at: NOW,
}

const ADMIN_C: SessionUser = {
  id: 'u-w1-admin',
  email: 'admin@example.test',
  name: 'Admin C',
  role: 'admin',
  created_at: NOW,
}

function makeMockR2() {
  const objects = new Map<string, Uint8Array>()
  const deletedKeys: string[] = []
  const bucket = {
    async put(key: string, value: ArrayBuffer | Uint8Array | string) {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value)
      objects.set(key, bytes)
    },
    async get(key: string) {
      const bytes = objects.get(key)
      if (!bytes) return null
      return {
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      }
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) {
        deletedKeys.push(k)
        objects.delete(k)
      }
    },
    async list(opts?: { prefix?: string }) {
      const prefix = opts?.prefix ?? ''
      const matched = Array.from(objects.keys())
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key }))
      return { objects: matched, truncated: false }
    },
  }
  return { bucket: bucket as unknown as R2Bucket, objects, deletedKeys }
}

describe('T1-6 · RPC_REGISTRY 100% 自动遍历权限审计', () => {
  it('every single RPC entry in RPC_REGISTRY declares explicit authorization posture (zero unguarded)', () => {
    let totalEntries = 0
    const unguarded: string[] = []
    const adminEntries: string[] = []
    const userScopedEntries: string[] = []

    for (const [moduleName, mod] of Object.entries(RPC_REGISTRY)) {
      for (const [fn, entry] of Object.entries(mod)) {
        totalEntries++
        const key = `${moduleName}.${fn}`
        if (entry.admin) {
          adminEntries.push(key)
          continue
        }
        const hasGuard =
          entry.memberGuard !== undefined ||
          entry.memberFilter !== undefined ||
          entry.bindUser !== undefined ||
          entry.bindField !== undefined ||
          entry.prependActor !== undefined
        if (!hasGuard) {
          unguarded.push(key)
        } else {
          userScopedEntries.push(key)
        }
      }
    }

    expect(totalEntries).toBeGreaterThanOrEqual(210)
    expect(unguarded).toEqual([])
    expect(adminEntries.length).toBeGreaterThan(0)
    expect(userScopedEntries.length).toBeGreaterThan(150)

    // Key W1 owner-opened operations must NOT be admin-only
    for (const key of [
      'banks.createPrivateBank',
      'bills.deleteBill',
      'cards.deleteCard',
      'holders.updateHolder',
      'holders.deleteHolder',
      'holders.mergeHolders',
    ]) {
      const [mod, fn] = key.split('.')
      const entry = RPC_REGISTRY[mod]?.[fn]
      expect(entry, `${key} missing`).toBeDefined()
      expect(entry.admin, `${key} must be available to regular owners`).not.toBe(true)
    }

    // Legacy opportunity endpoints must NOT prependActor and MUST guard holder
    expect(RPC_REGISTRY.opportunities.getLegacyBenefitUsages.prependActor).toBeUndefined()
    expect(RPC_REGISTRY.opportunities.getLegacyBenefitUsages.memberGuard).toBeDefined()
    expect(RPC_REGISTRY.opportunities.getLegacyPromoUsages.prependActor).toBeUndefined()
    expect(RPC_REGISTRY.opportunities.getLegacyPromoUsages.memberGuard).toBeDefined()
  })
})

describe('T1-6 · W1 全角色双账号隔离、显式共享与自主管理', () => {
  let db: SqliteD1
  let r2: ReturnType<typeof makeMockR2>
  let tokenA: string
  let tokenAdminC: string

  beforeAll(async () => {
    setWorkerEnv({ SESSION_SECRET: 'w1-isolation-test-secret-at-least-32-chars' })
    tokenA = await createSessionValue(USER_A)
    tokenAdminC = await createSessionValue(ADMIN_C)
  })

  beforeEach(async () => {
    db = createOpportunityDb()
    ensureW1W2Schema(db)
    r2 = makeMockR2()
    setDb(db as unknown as D1Database)
    setWorkerEnv({
      SESSION_SECRET: 'w1-isolation-test-secret-at-least-32-chars',
      ATTACHMENTS: r2.bucket,
    })

    // Seed 3 accounts: Alice (owner), Bob (other member), Admin C (platform admin with own separate data)
    db.exec(`
      INSERT INTO users (id, email, password_hash, name, role, email_verified_at, session_epoch, sync_epoch) VALUES
        ('${USER_A.id}', '${USER_A.email}', 'hash', 'Alice', 'member', '${NOW}', 1, 1),
        ('${USER_B.id}', '${USER_B.email}', 'hash', 'Bob', 'member', '${NOW}', 1, 1),
        ('${ADMIN_C.id}', '${ADMIN_C.email}', 'hash', 'Admin C', 'admin', '${NOW}', 1, 1);

      INSERT INTO banks (id, name, short_name, quota_mode, statement_mode, is_active, owner_user_id, display_name) VALUES
        ('bank-pub', '招商银行', '招行', 'shared', 'merged', 1, NULL, NULL),
        ('bank-priv-a', 'priv_u-w1-a_1', '自建行', 'independent', 'independent', 1, '${USER_A.id}', 'Alice 私人银行');

      INSERT INTO card_products (id, bank_id, bank_name, card_name, currency, payment_due_type, payment_due_value, is_active, owner_user_id) VALUES
        ('prod-pub', 'bank-pub', '招商银行', '经典白', 'CNY', 'after_billing', 20, 1, NULL),
        ('prod-priv-a', 'bank-priv-a', 'Alice 私人银行', '标准信用卡', 'CNY', 'after_billing', 20, 1, '${USER_A.id}');

      -- Note: h-a deliberately has email = bob@example.test AND auth_user_id = u-w1-b to verify legacy implicit binding is DEAD
      INSERT INTO card_holders (id, created_by, managed_by, name, email, auth_user_id) VALUES
        ('h-a', '${USER_A.id}', '${USER_A.id}', 'Alice 主持卡人', '${USER_B.email}', '${USER_B.id}'),
        ('h-a2', '${USER_A.id}', '${USER_A.id}', 'Alice 副持卡人', NULL, NULL),
        ('h-b', '${USER_B.id}', '${USER_B.id}', 'Bob 持卡人', NULL, NULL),
        ('h-admin', '${ADMIN_C.id}', '${ADMIN_C.id}', 'Admin 自己的持卡人', NULL, NULL);

      INSERT INTO credit_accounts (id, holder_id, bank_id, bank_name, currency, statement_mode, quota_mode, billing_day, due_type, due_value, primary_card_id, status) VALUES
        ('acc-a-merged', 'h-a', 'bank-pub', '招商银行', 'CNY', 'merged', 'shared', 5, 'after_billing', 20, NULL, 'active'),
        ('acc-a-single', 'h-a', 'bank-priv-a', 'Alice 私人银行', 'CNY', 'independent', 'independent', 10, 'after_billing', 20, NULL, 'active'),
        ('acc-b', 'h-b', 'bank-pub', '招商银行', 'CNY', 'independent', 'independent', 10, 'after_billing', 20, NULL, 'active');

      INSERT INTO credit_cards (id, holder_id, account_id, card_product_id, card_number_last4, billing_day, status, card_type, created_at) VALUES
        ('c-a1', 'h-a', 'acc-a-merged', 'prod-pub', '1111', 5, 'active', 'credit', '2025-01-01T00:00:00Z'),
        ('c-a2', 'h-a', 'acc-a-merged', 'prod-pub', '2222', 5, 'active', 'credit', '2025-01-02T00:00:00Z'),
        ('c-a3', 'h-a', 'acc-a-single', 'prod-priv-a', '3333', 10, 'active', 'credit', '2025-01-03T00:00:00Z'),
        ('c-b1', 'h-b', 'acc-b', 'prod-pub', '9999', 10, 'active', 'credit', '2025-01-01T00:00:00Z');

      UPDATE credit_accounts SET primary_card_id = 'c-a1' WHERE id = 'acc-a-merged';
      UPDATE credit_accounts SET primary_card_id = 'c-a3' WHERE id = 'acc-a-single';
      UPDATE credit_accounts SET primary_card_id = 'c-b1' WHERE id = 'acc-b';

      INSERT INTO bills (id, card_id, account_id, bill_month, bill_amount, due_date, status) VALUES
        ('b-a1', 'c-a1', 'acc-a-merged', '2026-11', 1200, '2026-11-25', 'unpaid'),
        ('b-a3', 'c-a3', 'acc-a-single', '2026-11', 500, '2026-11-28', 'unpaid'),
        ('b-b1', 'c-b1', 'acc-b', '2026-11', 300, '2026-11-28', 'unpaid');

      INSERT INTO payments (id, bill_id, amount, paid_at, idempotency_key) VALUES
        ('pay-a1', 'b-a1', 200, '2026-11-15', 'idem-a1');

      INSERT INTO bill_items (id, bill_id, description, amount, currency, category, item_type, source) VALUES
        ('bi-a1', 'b-a1', 'Alice Coffee', 50, 'CNY', 'dining', 'purchase', 'manual');

      INSERT INTO recurring_payables (id, created_by, name, category, amount, currency, due_day, holder_id, is_active) VALUES
        ('rp-a1', '${USER_A.id}', 'Alice Rent', 'rent', 5000, 'CNY', 1, 'h-a', 1);

      INSERT INTO record_attachments (id, record_type, record_id, file_name, file_type, file_size, storage_path, uploaded_by) VALUES
        ('att-a-bill', 'bill', 'b-a1', 'statement.pdf', 'application/pdf', 100, 'bill/b-a1/statement.pdf', '${USER_A.id}'),
        ('att-b-bill', 'bill', 'b-b1', 'bob.pdf', 'application/pdf', 100, 'bill/b-b1/bob.pdf', '${USER_B.id}');

      INSERT INTO bill_import_drafts (id, created_by, holder_id, card_id, source_type, parse_status, status, parsed_payload) VALUES
        ('draft-a1', '${USER_A.id}', 'h-a', 'c-a1', 'manual', 'ready', 'draft', '{}');

      INSERT INTO statement_password_vault (id, user_id, holder_id, label, bank_keyword, password_ciphertext) VALUES
        ('pw-a1', '${USER_A.id}', 'h-a', 'PDF密码', '招商银行', 'enc:v1:abc');

      INSERT INTO gmail_connections (id, user_id, google_sub, email, refresh_token_enc, scopes, status) VALUES
        ('gm-a1', '${USER_A.id}', 'sub-alice', 'alice@gmail.com', 'enc:v1:token', 'gmail.readonly', 'active');

      INSERT INTO notification_history (id, user_id, notification_key, title, body, category, status) VALUES
        ('ntf-a1', '${USER_A.id}', 'k-a1', 'Alice 提醒', '内容', 'bill_due', 'sent');

      INSERT INTO promos (id, bank_name, title) VALUES ('promo-pub', '招商银行', '公共返现');
      INSERT INTO promo_usages (id, promo_id, card_id, used_at, cashback_amount, cashback_currency) VALUES
        ('pu-a3', 'promo-pub', 'c-a3', '2026-11-10', 20, 'CNY');
    `)

    await r2.bucket.put('bill/b-a1/statement.pdf', 'alice-pdf')
    await r2.bucket.put('bill/b-b1/bob.pdf', 'bob-pdf')
  })

  afterEach(() => {
    setDb(null)
    db.close()
  })

  it('blocks BOTH Account B and Admin C from reading or mutating Account A data (even with legacy auth_user_id set)', async () => {
    for (const intruder of [USER_B, ADMIN_C]) {
      const label = intruder.id

      // Holders list must NOT include h-a
      const holdersRes = await dispatchRpc('holders', 'getHolders', [], intruder)
      expect(holdersRes.ok, label).toBe(true)
      const holderIds = (holdersRes.data as Array<{ id: string }>).map((h) => h.id)
      expect(holderIds, `${label} must not see h-a`).not.toContain('h-a')

      // Direct holder/card/bill/account/payment/item/draft/payable reads & writes -> 403
      for (const [mod, fn, args] of [
        ['holders', 'getHolder', ['h-a']],
        ['holders', 'updateHolder', ['h-a', { name: 'Hacked' }]],
        ['holders', 'deleteHolder', ['h-a', { cascade: true }]],
        ['holders', 'mergeHolders', ['h-a', 'h-a2']],
        ['cards', 'getCardsByHolder', ['h-a']],
        ['cards', 'getCardDetail', ['c-a1']],
        ['cards', 'updateCard', ['c-a1', { status: 'frozen' }]],
        ['cards', 'deleteCard', ['c-a1']],
        ['accounts', 'getCreditAccountDetail', ['acc-a-merged']],
        ['accounts', 'updateCreditAccount', ['acc-a-merged', { billing_day: 9 }]],
        ['bills', 'getBillDetail', ['b-a1']],
        ['bills', 'getBillsByHolder', ['h-a']],
        ['bills', 'deleteBill', ['b-a1']],
        ['bills', 'recordPayment', [{ bill_id: 'b-a1', amount: 10, idempotency_key: 'k' }]],
        ['billItems', 'getBillItems', ['b-a1']],
        ['billItems', 'deleteBillItem', ['bi-a1']],
        ['payments', 'deletePayment', ['pay-a1']],
        ['payables', 'updateRecurringPayable', ['rp-a1', { amount: 1 }]],
        ['billDrafts', 'updateBillImportDraft', ['draft-a1', { bill_amount: 1 }]],
        ['billDrafts', 'discardBillImportDraft', ['draft-a1']],
        ['attachments', 'getAttachments', ['bill', 'b-a1']],
        ['exports', 'exportFamilyCsvRows', [{ scope: 'holder', holder_id: 'h-a', mode: 'monthly', period: '2026-11', table: 'bills' }]],
      ] as const) {
        const res = await dispatchRpc(mod, fn, [...args], intruder)
        expect(res.status, `${label} -> ${mod}.${fn}`).toBe(403)
      }

      // IDOR check on attachments.deleteRecordAttachment: intruder passes Alice's id with Bob's record_id/storage_path!
      const idorRes = await dispatchRpc(
        'attachments',
        'deleteRecordAttachment',
        [{ id: 'att-a-bill', record_type: 'bill', record_id: 'b-b1', storage_path: 'bill/b-b1/bob.pdf' }],
        intruder,
      )
      expect(idorRes.status, `${label} attachment IDOR`).toBe(403)
      expect(r2.objects.has('bill/b-a1/statement.pdf')).toBe(true)

      // Private bank & card product invisible to intruder
      const banksRes = await dispatchRpc('banks', 'getBanks', [], intruder)
      expect(banksRes.ok).toBe(true)
      expect((banksRes.data as Array<{ id: string }>).map((b) => b.id)).not.toContain('bank-priv-a')

      const prodsRes = await dispatchRpc('cards', 'getCardProducts', [], intruder)
      expect(prodsRes.ok).toBe(true)
      expect((prodsRes.data as Array<{ id: string }>).map((p) => p.id)).not.toContain('prod-priv-a')

      // List RPCs scoped strictly to intruder
      const cardsRes = await dispatchRpc('cards', 'getAllCardsWithProduct', [], intruder)
      expect((cardsRes.data as Array<{ id: string }>).map((c) => c.id)).not.toContain('c-a1')

      const dashRes = await dispatchRpc('bills', 'getBillDashboardItems', [undefined], intruder)
      expect((dashRes.data as Array<{ id: string }>).map((b) => b.id)).not.toContain('b-a1')

      const pwRes = await dispatchRpc('passwordVault', 'listPasswordRules', [], intruder)
      expect((pwRes.data as Array<{ id: string }>).map((p) => p.id)).not.toContain('pw-a1')

      const gmRes = await dispatchRpc('gmail', 'getGmailConnections', [], intruder)
      expect((gmRes.data as Array<{ id: string }>).map((g) => g.id)).not.toContain('gm-a1')
    }

    // Platform admin CAN still access admin catalog, and admin catalog MUST exclude Alice's private bank/product
    const adminBanks = await dispatchRpc('admin', 'getAdminBanks', [], ADMIN_C)
    expect(adminBanks.ok).toBe(true)
    expect((adminBanks.data as Array<{ id: string }>).map((b) => b.id)).toEqual(['bank-pub'])

    const adminProds = await dispatchRpc('admin', 'getAdminCardProducts', [], ADMIN_C)
    expect(adminProds.ok).toBe(true)
    const adminProdIds = (adminProds.data as Array<{ id: string }>).map((p) => p.id)
    expect(adminProdIds).toContain('prod-pub')
    expect(adminProdIds).not.toContain('prod-priv-a')

    // Member CANNOT call admin.* endpoints
    const memberAdminRes = await dispatchRpc('admin', 'getAdminBanks', [], USER_A)
    expect(memberAdminRes.status).toBe(403)
  })

  it('enforces explicit holder_shares (read vs write) and keeps deleteHolder / mergeHolders owner-only', async () => {
    // 1. Grant Bob read-only share on h-a
    db.exec(`
      INSERT INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)
      VALUES ('sh-read', 'h-a', '${USER_B.id}', '${USER_A.id}', 'read', 'active');
    `)

    expect((await dispatchRpc('cards', 'getCardsByHolder', ['h-a'], USER_B)).status).toBe(200)
    expect((await dispatchRpc('bills', 'getBillDetail', ['b-a1'], USER_B)).status).toBe(200)
    // Read grantee CANNOT write or delete
    expect((await dispatchRpc('holders', 'updateHolder', ['h-a', { name: 'Bob Edit' }], USER_B)).status).toBe(403)
    expect((await dispatchRpc('cards', 'updateCard', ['c-a1', { status: 'frozen' }], USER_B)).status).toBe(403)
    expect((await dispatchRpc('bills', 'deleteBill', ['b-a1'], USER_B)).status).toBe(403)
    expect((await dispatchRpc('cards', 'deleteCard', ['c-a1'], USER_B)).status).toBe(403)
    expect((await dispatchRpc('holders', 'deleteHolder', ['h-a', { cascade: true }], USER_B)).status).toBe(403)
    // 只读共享同样不能经「新建 / 变更」类 RPC 改写他人数据（写操作一律要求 write 权限）
    expect((await dispatchRpc('bills', 'updateBillStatus', ['b-a1', 'paid'], USER_B)).status).toBe(403)
    expect((await dispatchRpc('bills', 'updateBillFields', ['b-a1', { bill_amount: 1 }], USER_B)).status).toBe(403)
    expect((await dispatchRpc('bills', 'createPayment', [{ bill_id: 'b-a1', amount: 1, paid_at: '2026-11-29' }], USER_B)).status).toBe(403)
    expect((await dispatchRpc('billItems', 'createBillItem', [{ bill_id: 'b-a1', description: 'x', amount: 1 }], USER_B)).status).toBe(403)
    expect((await dispatchRpc('bills', 'setCardManualBillAmount', ['c-a1', 100], USER_B)).status).toBe(403)

    // 2. Upgrade Bob's share to 'write'
    db.exec(`UPDATE holder_shares SET permission = 'write' WHERE id = 'sh-read'`)
    expect((await dispatchRpc('holders', 'updateHolder', ['h-a', { name: 'Bob Write OK' }], USER_B)).status).toBe(200)
    expect((await dispatchRpc('cards', 'updateCard', ['c-a1', { status: 'frozen' }], USER_B)).status).toBe(200)
    // Still CANNOT deleteHolder or mergeHolders (owner-only!)
    expect((await dispatchRpc('holders', 'deleteHolder', ['h-a', { cascade: true }], USER_B)).status).toBe(403)
    expect((await dispatchRpc('holders', 'mergeHolders', ['h-a', 'h-b'], USER_B)).status).toBe(403)
  })

  it('supports owner self-service: private bank, createHolder (no email binding), deleteBill (with R2), deleteCard (merged + last-card FK order), deleteHolder (409 -> cascade)', async () => {
    // 1. banks.createPrivateBank: public conflict -> 409; new -> created; duplicate -> reused
    const conflict = await dispatchRpc('banks', 'createPrivateBank', [{ name: '招商银行' }], USER_A)
    expect(conflict.status).toBe(409)
    expect(conflict.code).toBe('CONFLICT')

    const created = await dispatchRpc(
      'banks',
      'createPrivateBank',
      [{ name: '本地小银行', short_name: '本地行', currency: 'CNY' }],
      USER_A,
    )
    expect(created.status).toBe(200)
    const createdData = created.data as { bank: { id: string; name: string }; default_product: { id: string }; reused: boolean }
    expect(createdData.bank.name).toBe('本地小银行')
    expect(createdData.reused).toBe(false)

    const reused = await dispatchRpc('banks', 'createPrivateBank', [{ name: '本地小银行' }], USER_A)
    expect(reused.status).toBe(200)
    expect((reused.data as { bank: { id: string }; reused: boolean }).reused).toBe(true)
    expect((reused.data as { bank: { id: string } }).bank.id).toBe(createdData.bank.id)

    // 2. holders.createHolder with Bob's email does NOT bind auth_user_id
    const clientHolderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const newHolder = await dispatchRpc(
      'holders',
      'createHolder',
      [{ id: clientHolderId, name: '新持卡人', email: USER_B.email }],
      USER_A,
    )
    expect(newHolder.status).toBe(200)
    const rawNewHolder = db.raw.prepare('SELECT id, managed_by, auth_user_id FROM card_holders WHERE id = ?').get(clientHolderId)
    expect(rawNewHolder).toEqual({ id: clientHolderId, managed_by: USER_A.id, auth_user_id: null })
    // Idempotent replay with same UUID
    const replayedHolder = await dispatchRpc(
      'holders',
      'createHolder',
      [{ id: clientHolderId, name: '新持卡人' }],
      USER_A,
    )
    expect(replayedHolder.status).toBe(200)

    // 3. bills.deleteBill cleans R2 + record_attachments + bill
    const delBill = await dispatchRpc('bills', 'deleteBill', ['b-a1'], USER_A)
    expect(delBill.status).toBe(200)
    expect(db.raw.prepare("SELECT id FROM bills WHERE id = 'b-a1'").get()).toBeUndefined()
    expect(db.raw.prepare("SELECT id FROM record_attachments WHERE id = 'att-a-bill'").get()).toBeUndefined()
    expect(r2.deletedKeys).toContain('bill/b-a1/statement.pdf')

    // 4. cards.deleteCard on multi-card merged account shifts primary_card_id to c-a2
    const delPrimary = await dispatchRpc('cards', 'deleteCard', ['c-a1'], USER_A)
    expect(delPrimary.status).toBe(200)
    expect(db.raw.prepare("SELECT primary_card_id FROM credit_accounts WHERE id = 'acc-a-merged'").get()).toEqual({
      primary_card_id: 'c-a2',
    })

    // 5. cards.deleteCard on last card in account (with bill + promo_usage) cleans bills BEFORE credit_accounts (no 0032 FK error)
    const delSingle = await dispatchRpc('cards', 'deleteCard', ['c-a3'], USER_A)
    expect(delSingle.status).toBe(200)
    expect(db.raw.prepare("SELECT id FROM credit_cards WHERE id = 'c-a3'").get()).toBeUndefined()
    expect(db.raw.prepare("SELECT id FROM credit_accounts WHERE id = 'acc-a-single'").get()).toBeUndefined()
    expect(db.raw.prepare("SELECT id FROM bills WHERE id = 'b-a3'").get()).toBeUndefined()
    expect(db.raw.prepare("SELECT id FROM promo_usages WHERE id = 'pu-a3'").get()).toBeUndefined()
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM _cascade_purge_locks').get()).toEqual({ n: 0 })

    // 6. holders.deleteHolder returns 409 CONFLICT with counts unless cascade: true
    const delHolderConflict = await dispatchRpc('holders', 'deleteHolder', ['h-a'], USER_A)
    expect(delHolderConflict.status).toBe(409)
    expect(delHolderConflict.code).toBe('CONFLICT')
    expect(delHolderConflict.details).toMatchObject({ card_count: 1 })

    const delHolderCascade = await dispatchRpc('holders', 'deleteHolder', ['h-a', { cascade: true }], USER_A)
    expect(delHolderCascade.status).toBe(200)
    expect(db.raw.prepare("SELECT id FROM card_holders WHERE id = 'h-a'").get()).toBeUndefined()
    expect(db.raw.prepare("SELECT id FROM credit_cards WHERE id = 'c-a2'").get()).toBeUndefined()
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM _cascade_purge_locks').get()).toEqual({ n: 0 })
  })

  it('enforces W1 isolation, private bank display_name projection, sync_epoch/reset_required, and offline mutation boundary on /api/sync/*', async () => {
    // Bump Alice's sync_epoch to 3 and record a change for her private bank
    db.exec(`
      UPDATE users SET sync_epoch = 3 WHERE id = '${USER_A.id}';
      INSERT INTO sync_changes (tbl, row_id, op, owner_id) VALUES
        ('banks', 'bank-priv-a', 'upsert', '${USER_A.id}'),
        ('credit_cards', 'c-a1', 'upsert', '${USER_A.id}');
    `)

    // Alice pulls with stale client_sync_epoch = 1 -> reset_required: true, sync_epoch: 3, private bank name = display_name
    const pullARes = await syncPullHandler(
      new Request('https://app.all-bill.com/api/sync/pull', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ cursor: 0, client_sync_epoch: 1 }),
      }),
    )
    expect(pullARes.status).toBe(200)
    const pullA = (await pullARes.json()) as {
      cursor: number
      sync_epoch: number
      reset_required: boolean
      changes: Array<{ tbl: string; row_id: string; op: string; row?: Record<string, unknown> }>
    }
    expect(pullA.sync_epoch).toBe(3)
    expect(pullA.reset_required).toBe(true)
    expect(pullA.cursor).toBeGreaterThanOrEqual(0)
    const privBankChange = pullA.changes.find((c) => c.tbl === 'banks' && c.row_id === 'bank-priv-a')
    expect(privBankChange?.op).toBe('upsert')
    expect(privBankChange?.row?.name).toBe('Alice 私人银行')

    // Admin C pulls -> MUST NOT see Alice's private bank or Alice's card
    const pullAdminRes = await syncPullHandler(
      new Request('https://app.all-bill.com/api/sync/pull', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenAdminC}` },
        body: JSON.stringify({ cursor: 0, client_sync_epoch: 1 }),
      }),
    )
    expect(pullAdminRes.status).toBe(200)
    const pullAdmin = (await pullAdminRes.json()) as {
      sync_epoch: number
      reset_required: boolean
      changes: Array<{ tbl: string; row_id: string; op: string }>
    }
    expect(pullAdmin.reset_required).toBe(false)
    expect(pullAdmin.changes.some((c) => c.row_id === 'bank-priv-a' && c.op === 'upsert')).toBe(false)
    expect(pullAdmin.changes.some((c) => c.row_id === 'c-a1' && c.op === 'upsert')).toBe(false)

    // /api/sync/push allows offline holders.createHolder (with UUID) & holders.updateHolder,
    // and rejects online-only cards.deleteCard / holders.deleteHolder / bills.deleteBill
    const newId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const pushRes = await syncPushHandler(
      new Request('https://app.all-bill.com/api/sync/push', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          client_id: 'ios-w1-test',
          mutations: [
            { id: 'm-create-h', name: 'holders.createHolder', args: [{ id: newId, name: '离线持卡人' }] },
            { id: 'm-update-h', name: 'holders.updateHolder', args: [newId, { name: '离线更新名' }] },
            { id: 'm-del-card', name: 'cards.deleteCard', args: ['c-a1'] },
            { id: 'm-del-holder', name: 'holders.deleteHolder', args: ['h-a', { cascade: true }] },
            { id: 'm-del-bill', name: 'bills.deleteBill', args: ['b-a1'] },
          ],
        }),
      }),
    )
    expect(pushRes.status).toBe(200)
    const pushBody = (await pushRes.json()) as {
      results: Array<{ id: string; ok: boolean; permanent?: boolean }>
    }
    const byId = Object.fromEntries(pushBody.results.map((r) => [r.id, r]))
    expect(byId['m-create-h'].ok).toBe(true)
    expect(byId['m-update-h'].ok).toBe(true)
    expect(db.raw.prepare('SELECT name FROM card_holders WHERE id = ?').get(newId)).toEqual({ name: '离线更新名' })
    expect(byId['m-del-card']).toMatchObject({ ok: false, permanent: true })
    expect(byId['m-del-holder']).toMatchObject({ ok: false, permanent: true })
    expect(byId['m-del-bill']).toMatchObject({ ok: false, permanent: true })
  })
})
