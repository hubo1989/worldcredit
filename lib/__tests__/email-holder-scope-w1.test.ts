// lib/__tests__/email-holder-scope-w1.test.ts — W1 回归：邮件链路的持卡人范围。
//
// 旧实现按 auth_user_id（成员）/ created_by + role=admin（管理员）取范围，
// 而 createHolder 现行行为不再写 auth_user_id、跨用户可见性改由显式 holder_shares 承担，
// 于是「新建的持卡人（managed_by = 本人、auth_user_id 为空）收不到自己的账单邮件」。
// 本文件锁住新的统一口径：managed_by ∪ active holder_shares。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createOpportunityDb, type SqliteD1 } from './helpers/sqlite-d1'
import { loadHolderScope, resolveBillAttribution } from '../email-core/bills'
import { loadUserBankNames } from '../email-core/multimodal'
import type { BillParseResult } from '../email-core/types'

const MEMBER_ID = 'm-1111111-1111-1111-1111-111111111111'
const OTHER_ID = 'o-2222222-2222-2222-2222-222222222222'

const bill = (overrides: Partial<BillParseResult> = {}): BillParseResult => ({
  is_bill: true,
  email_kind: 'statement',
  confidence: 0.96,
  bill_month: '2026-11',
  bill_amount: 3200,
  min_payment: 320,
  due_date: '2026-12-05',
  due_date_status: 'exact',
  statement_date: '2026-11-15',
  currency: 'CNY',
  ...overrides,
})

let sqlite: SqliteD1
let db: D1Database

beforeEach(() => {
  sqlite = createOpportunityDb()
  db = sqlite as unknown as D1Database
  sqlite.exec(`
    INSERT INTO users (id, email, name, role, password_hash) VALUES
      ('${MEMBER_ID}', 'member@example.com', '成员', 'member', 'hash'),
      ('${OTHER_ID}', 'other@example.com', '他人', 'member', 'hash');
    INSERT INTO banks (id, name, short_name) VALUES ('bank-cmb', '招商银行', '招行');
    INSERT INTO card_products (id, country, bank_id, bank_name, card_name, currency) VALUES
      ('p-cmb', 'CN', 'bank-cmb', '招商银行', '招行经典白', 'CNY');
    INSERT INTO card_holders (id, name, created_by, managed_by, auth_user_id) VALUES
      -- 新建持卡人：managed_by = 本人，auth_user_id 为空（createHolder 现行行为）
      ('h-mine', '张三', '${MEMBER_ID}', '${MEMBER_ID}', NULL),
      -- 别人的持卡人：仅靠历史 auth_user_id 隐式绑定，W1 下不应再可见
      ('h-legacy', '李四', '${OTHER_ID}', '${OTHER_ID}', '${MEMBER_ID}'),
      -- 别人的持卡人 + 显式共享
      ('h-shared', '王五', '${OTHER_ID}', '${OTHER_ID}', NULL);
    INSERT INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)
      VALUES ('sh-1', 'h-shared', '${MEMBER_ID}', '${OTHER_ID}', 'read', 'active');
    INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, billing_day, status, card_type) VALUES
      ('c-mine', 'h-mine', 'p-cmb', '1111', 5, 'active', 'credit'),
      ('c-legacy', 'h-legacy', 'p-cmb', '2222', 5, 'active', 'credit'),
      ('c-shared', 'h-shared', 'p-cmb', '3333', 5, 'active', 'credit');
  `)
})

afterEach(() => {
  sqlite.close()
})

describe('邮件链路持卡人范围（W1）', () => {
  it('loadHolderScope：managed_by ∪ active holder_shares，不再认 auth_user_id', async () => {
    const scope = await loadHolderScope(db, MEMBER_ID)
    const ids = scope.holders.map((h) => h.id).sort()
    expect(ids).toEqual(['h-mine', 'h-shared'])
    // 兜底持卡人取最早创建的那个，且必须是本人可见范围内的
    expect(scope.defaultHolderId).toBe('h-mine')
  })

  it('无 auth_user_id 的新持卡人：邮件仍能归属到本人并落账单卡', async () => {
    const res = await resolveBillAttribution(db, {
      userId: MEMBER_ID,
      statement: bill({ bank_name: '招商银行', card_last4: '1111', currency: 'CNY' }),
      headerName: '张三',
    })
    expect(res).toMatchObject({ holderId: 'h-mine', cardId: 'c-mine', trusted: true })
  })

  it('仅靠 auth_user_id 隐式绑定的历史持卡人：W1 下不再可见', async () => {
    const res = await resolveBillAttribution(db, {
      userId: MEMBER_ID,
      statement: bill({ bank_name: '招商银行', card_last4: '2222', currency: 'CNY' }),
      headerName: '李四',
    })
    expect(res.holderId).toBeNull()
    expect(res.cardId).toBeNull()
  })

  it('显式共享的持卡人：邮件可归属', async () => {
    const res = await resolveBillAttribution(db, {
      userId: MEMBER_ID,
      statement: bill({ bank_name: '招商银行', card_last4: '3333', currency: 'CNY' }),
      headerName: '王五',
    })
    expect(res).toMatchObject({ holderId: 'h-shared', cardId: 'c-shared' })
  })

  it('loadUserBankNames：银行名候选同样按 W1 范围收敛', async () => {
    const names = await loadUserBankNames(db, MEMBER_ID)
    expect(names).toContain('招商银行')
    // 范围外用户的私有银行不参与候选（此处三个持卡人同银行，只验证不报错且非空）
    expect(names.length).toBeGreaterThan(0)
  })
})
