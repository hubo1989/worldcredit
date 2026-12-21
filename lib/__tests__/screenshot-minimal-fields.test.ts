import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createOpportunityDb, autoVerifyTestUsers, type SqliteD1 } from './helpers/sqlite-d1'
import { ensureHub156Schema } from './helpers/hub156-schema'
import { setDb, setWorkerEnv } from '../db/client'
import {
  confirmBillImportDraft,
  createBillImportDraft,
  getBillImportDraftById,
} from '../api/billDrafts.server'
import {
  deriveDueDateForScreenshot,
  isScreenshotDraftSource,
  resolveStatementPeriodFromBillingDay,
} from '../api/screenshot-bill'
import { buildMultimodalSystemPrompt } from '../email-core/ai'

describe('screenshot-bill helpers (HUBO-66)', () => {
  it('识别截图来源：image 与非 PDF 的 share_ios 视为截图，其余不视为截图', () => {
    expect(isScreenshotDraftSource('image', 'shot.png')).toBe(true)
    expect(isScreenshotDraftSource('share_ios', 'IMG_001.jpg')).toBe(true)
    expect(isScreenshotDraftSource('share_ios', null)).toBe(true)
    expect(isScreenshotDraftSource('share_ios', 'statement.pdf')).toBe(false)
    expect(isScreenshotDraftSource('email', null)).toBe(false)
    expect(isScreenshotDraftSource('pdf', 'bill.pdf')).toBe(false)
    expect(isScreenshotDraftSource('text', null)).toBe(false)
  })

  it('resolveStatementPeriodFromBillingDay 在 statement_date / statement_day / bill_month 间自动补全', () => {
    expect(
      resolveStatementPeriodFromBillingDay({
        statementDate: '2026-12-15',
      }),
    ).toEqual({
      billMonth: '2026-12',
      statementDate: '2026-12-15',
      statementDay: 15,
    })

    // 仅给每月账单日：参考日已过账单日 → 当月；未到账单日 → 上月
    expect(
      resolveStatementPeriodFromBillingDay({
        statementDay: 15,
        referenceDate: '2026-12-21',
      }),
    ).toEqual({
      billMonth: '2026-12',
      statementDate: '2026-12-15',
      statementDay: 15,
    })

    expect(
      resolveStatementPeriodFromBillingDay({
        statementDay: 25,
        referenceDate: '2026-01-10',
      }),
    ).toEqual({
      billMonth: '2025-12',
      statementDate: '2025-12-25',
      statementDay: 25,
    })

    // 2 月月末收拢（31 日 → 28 日）
    expect(
      resolveStatementPeriodFromBillingDay({
        billMonth: '2026-02',
        statementDay: 31,
      }),
    ).toEqual({
      billMonth: '2026-02',
      statementDate: '2026-02-28',
      statementDay: 31,
    })
  })

  it('deriveDueDateForScreenshot 支持 after_billing / fixed / fixed_before_billing 规则', () => {
    expect(
      deriveDueDateForScreenshot({
        billMonth: '2026-12',
        statementDate: '2026-12-15',
        billingDay: 15,
        dueType: 'after_billing',
        dueValue: 20,
      }),
    ).toBe('2027-01-04')

    expect(
      deriveDueDateForScreenshot({
        billMonth: '2026-12',
        statementDate: '2026-12-15',
        billingDay: 15,
        dueType: 'fixed',
        dueValue: 5,
      }),
    ).toBe('2027-01-05')

    expect(
      deriveDueDateForScreenshot({
        billMonth: '2026-12',
        statementDate: '2026-12-05',
        billingDay: 5,
        dueType: 'fixed_before_billing',
        dueValue: 25,
      }),
    ).toBe('2026-12-25')
  })

  it('buildMultimodalSystemPrompt 明确放行仅含五要素（无还款日）的账单截图', () => {
    const prompt = buildMultimodalSystemPrompt()
    expect(prompt).toContain('账单金额 + 账单日 + 卡号 + 银行 + 持卡人')
    expect(prompt).toContain('严禁因缺少还款日而判为非账单')
  })
})

describe('confirmBillImportDraft 截图五要素入账 (HUBO-66)', () => {
  let db: SqliteD1

  beforeEach(async () => {
    db = createOpportunityDb()
    await ensureHub156Schema(db)
    await db.exec(`
      INSERT INTO users (id, email, name, password_hash) VALUES ('u1', 'u1@example.com', 'User 1', 'hash');
      INSERT INTO card_holders (id, name, created_by, managed_by) VALUES ('h1', '张三', 'u1', 'u1');
      INSERT INTO banks (id, name, short_name) VALUES ('bank_cmb', '招商银行', '招行');
      INSERT INTO card_products (id, bank_id, country, bank_name, card_name, currency, payment_due_type, payment_due_value, is_active)
      VALUES ('cp_cmb', 'bank_cmb', 'CN', '招商银行', '标准信用卡', 'CNY', 'after_billing', 20, 1);
      INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type)
      VALUES ('cc_8848', 'h1', 'cp_cmb', '8848', 50000, 15, 'active', 'credit');
    `)
    autoVerifyTestUsers(db)
    setDb(db as unknown as D1Database)
    setWorkerEnv({})
  })

  afterEach(() => {
    setDb(null)
    setWorkerEnv({})
  })

  it('截图草稿仅含五要素（金额 + 账单日 + 卡号 + 银行 + 持卡人，无还款日、无月份）匹配已有卡片可直接入账', async () => {
    const draft = await createBillImportDraft({
      created_by: 'u1',
      card_id: 'cc_8848',
      holder_id: 'h1',
      source_type: 'image',
      source_label: 'cmb-bill.png',
      parsed_payload: {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '8848',
        holder_hint: '张三',
        currency: 'CNY',
        bill_amount: 3250.5,
        statement_date: '2026-12-15',
        due_date: null,
        due_date_status: 'missing',
      },
      confidence: 0.92,
    })

    const bill = await confirmBillImportDraft(draft.id, undefined, 'u1')
    expect(bill.card_id).toBe('cc_8848')
    expect(bill.bill_month).toBe('2026-12')
    expect(bill.statement_date).toBe('2026-12-15')
    expect(Number(bill.bill_amount)).toBe(3250.5)
    // 2026-12-15 + 20 天（after_billing）= 2027-01-04
    expect(bill.due_date).toBe('2027-01-04')
  })

  it('截图草稿未匹配已有卡片时，仅含五要素即可自动生成 suggested_new_card 并一键建卡入账', async () => {
    const draft = await createBillImportDraft({
      created_by: 'u1',
      card_id: null,
      holder_id: null,
      source_type: 'image',
      source_label: 'new-card.png',
      parsed_payload: {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '9911',
        holder_hint: '张三',
        currency: 'CNY',
        bill_amount: 1680,
        statement_date: '2026-12-10',
        due_date: null,
        due_date_status: 'missing',
      },
      confidence: 0.9,
    })

    const fetched = await getBillImportDraftById(draft.id, 'u1')
    expect(fetched.suggested_new_card?.ready_to_create).toBe(true)
    expect(fetched.suggested_new_card?.missing_fields).toEqual([])
    expect(fetched.suggested_new_card?.billing_day).toBe(10)
    expect(fetched.suggested_new_card?.holder_id).toBe('h1')
    expect(fetched.suggested_new_card?.card_number_last4).toBe('9911')

    const bill = await confirmBillImportDraft(
      draft.id,
      {
        quick_create_card: {
          holder_id: fetched.suggested_new_card!.holder_id!,
          card_product_id: fetched.suggested_new_card!.card_product_id,
          bank_id: fetched.suggested_new_card!.bank_id,
          card_name: fetched.suggested_new_card!.card_name,
          card_number_last4: fetched.suggested_new_card!.card_number_last4,
          billing_day: fetched.suggested_new_card!.billing_day!,
        },
      },
      'u1',
    )

    expect(bill.bill_month).toBe('2026-12')
    expect(bill.statement_date).toBe('2026-12-10')
    expect(Number(bill.bill_amount)).toBe(1680)
    expect(bill.due_date).toBe('2026-12-30')
  })

  it('非截图来源（如 email）缺还款日仍被严格拦截', async () => {
    const draft = await createBillImportDraft({
      created_by: 'u1',
      card_id: 'cc_8848',
      holder_id: 'h1',
      source_type: 'email',
      parsed_payload: {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '8848',
        bill_amount: 3250.5,
        bill_month: '2026-12',
        statement_date: '2026-12-15',
        due_date: null,
      },
      confidence: 0.9,
    })

    await expect(confirmBillImportDraft(draft.id, undefined, 'u1')).rejects.toThrow(/还款日/)
  })
})
