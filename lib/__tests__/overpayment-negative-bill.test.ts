import { describe, it, expect, beforeEach } from 'vitest'
import { createOpportunityDb } from './helpers/sqlite-d1'
import { setDb } from '@/lib/db/client'
import { parseAmountValue } from '@/lib/email-core/deterministic-parsers/helpers'
import { runDeterministicParsers } from '@/lib/email-core/deterministic-parsers/registry'
import { parseCmbStatement } from '@/lib/email-core/cmb'
import { evaluateParsedBillDueDate } from '@/lib/email-core/due-date'
import { upsertBillForCard } from '@/lib/email-core/bills'
import { confirmBillImportDraft, createBillImportDraft } from '@/lib/api/billDrafts.server'
import {
  supplementMissingBill,
  updateBillFields,
  setCardManualBillAmount,
  setBillAmountOverride,
  getBillById,
} from '@/lib/api/bills.server'
import { computePaymentDrivenStatus, deriveInitialBillStatus } from '@/lib/utils'
import { formatMoney } from '@/lib/dashboard-metrics'
import { formatDraftAmount } from '@/components/mobile/omnibusApi'
import { formatSignedAmount } from '@/components/mobile/bill-editing-shared'
import { validateBillDraft } from '@/lib/billRecognizer'

describe('溢缴款兼容：负金额账单端到端处理', () => {
  describe('金额解析与确定性银行解析器', () => {
    it('parseAmountValue 支持前/后置负号、括号负数、CR 贷方余额与 -0 归零', () => {
      expect(parseAmountValue('-¥88.50')).toBe(-88.5)
      expect(parseAmountValue('¥-88.50')).toBe(-88.5)
      expect(parseAmountValue('-$120.00')).toBe(-120)
      expect(parseAmountValue('$-120.00')).toBe(-120)
      expect(parseAmountValue('HK$350.25 CR')).toBe(-350.25)
      expect(parseAmountValue('$45.00CR')).toBe(-45)
      expect(parseAmountValue('($66.80)')).toBe(-66.8)
      expect(parseAmountValue('(66.80)')).toBe(-66.8)
      expect(parseAmountValue('-0.00')).toBe(0)
    })

    it('招商银行与国际银行确定性解析器可识别负金额/CR/括号贷方余额', () => {
      const cmb = parseCmbStatement(
        '招商银行信用卡2026年08月电子账单 账单日 2026/08/10 本期应还金额 -¥88.50 尾号1234',
      )
      expect(cmb?.bill_amount).toBe(-88.5)

      const cmbTablePos = parseCmbStatement(
        '招商银行信用卡2026年08月电子账单 账单日 2026/08/10 本期应还金额 New Balance | ¥ | 18,888.88 尾号1234',
      )
      expect(cmbTablePos?.bill_amount).toBe(18888.88)

      const cmbTableNeg = parseCmbStatement(
        '招商银行信用卡2026年08月电子账单 账单日 2026/08/10 本期应还金额 New Balance | ¥ | -88.50 尾号1234',
      )
      expect(cmbTableNeg?.bill_amount).toBe(-88.5)

      const chase = runDeterministicParsers({
        fromEmail: 'no-reply@chase.com',
        subject: 'Your Chase credit card statement is ready',
        text: 'Chase Credit Card Statement\nAccount ending in 4321\nClosing date: Aug 15, 2026\nNew balance: -$125.40\nMinimum payment due: $0.00',
      })
      expect(chase.envelope?.statements[0]?.bill_amount).toBe(-125.4)

      const hsbc = runDeterministicParsers({
        fromEmail: 'estatement@hsbc.com.hk',
        subject: 'HSBC HK eStatement',
        text: 'HSBC Hong Kong Monthly Statement\nCard ending in 8899\nStatement Date: 15 Aug 2026\nStatement Balance: HK$210.50 CR\nMinimum Payment: HK$0.00',
      })
      expect(hsbc.envelope?.statements[0]?.bill_amount).toBe(-210.5)

      const citi = runDeterministicParsers({
        fromEmail: 'alerts@citibank.com',
        subject: 'Your Citi Monthly Statement',
        text: 'Citibank Credit Card Statement\nCard ending in 7766\nStatement Date: Aug 18, 2026\nNew Balance: ($45.00)\nMinimum Payment: $0.00',
      })
      expect(citi.envelope?.statements[0]?.bill_amount).toBe(-45)
    })
  })

  describe('到期日校验、状态重算与展示格式', () => {
    it('evaluateParsedBillDueDate 放行缺少还款日的负金额溢缴款账单', () => {
      const res = evaluateParsedBillDueDate({
        is_bill: true,
        bill_month: '2026-08',
        bill_amount: -88.5,
        due_date: null,
        due_date_status: 'missing',
      })
      expect(res).toEqual({ ok: true, dueDate: null, zeroBill: true })
    })

    it('computePaymentDrivenStatus 对负金额账单恒判 paid', () => {
      expect(
        computePaymentDrivenStatus({ bill_amount: -88.5, due_date: '2026-01-01' }, 0),
      ).toBe('paid')
    })

    it('formatMoney、formatDraftAmount 与 formatSignedAmount 将负号放在币种符号前', () => {
      expect(formatMoney(-88.5, 'CNY')).toBe('-¥88.50')
      expect(formatMoney(-120.25, 'USD')).toBe('-US$120.25')
      expect(formatDraftAmount(-88.5, 'CNY')).toBe('-¥88.50')
      expect(formatDraftAmount(-210.5, 'HKD')).toBe('-HK$210.50')
      expect(formatSignedAmount(null, '¥')).toBe('—')
      expect(formatSignedAmount(-88.5, '¥')).toBe('-¥88.50')
      expect(formatSignedAmount(1234.5, '¥')).toBe('¥1,234.50')
      expect(deriveInitialBillStatus(0)).toBe('paid')
      expect(deriveInitialBillStatus(-10)).toBe('paid')
      expect(deriveInitialBillStatus(100)).toBe('unpaid')
    })

    it('validateBillDraft 接受负金额且不因无还款日报错', () => {
      const res = validateBillDraft({
        bill_amount: -50,
        bill_month: '2026-08',
      })
      expect(res.valid).toBe(true)
      expect(res.errors).toEqual([])
    })
  })

  describe('D1 落库路径：邮件入账 / 草稿确认 / 补录 / 编辑', () => {
    let db: ReturnType<typeof createOpportunityDb>

    beforeEach(async () => {
      db = createOpportunityDb()
      setDb(db as unknown as D1Database)
      await db.exec(`
        INSERT INTO users (id, email, password_hash) VALUES ('u1', 'u1@example.com', 'hash');
        INSERT INTO banks (id, name) VALUES ('b1', '招商银行');
        INSERT INTO card_products (id, bank_id, bank_name, card_name, currency, payment_due_type, payment_due_value)
        VALUES ('p1', 'b1', '招商银行', '经典白', 'CNY', 'after_billing', 20);
        INSERT INTO card_holders (id, name, created_by, managed_by) VALUES ('h1', 'Alice', 'u1', 'u1');
        INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, billing_day)
        VALUES ('c1', 'h1', 'p1', '1234', 5);
      `)
    })

    it('upsertBillForCard 允许无还款日的负金额账单直接以 paid 入库', async () => {
      const outcome = await upsertBillForCard(
        db as unknown as D1Database,
        'c1',
        {
          is_bill: true,
          bill_month: '2026-08',
          bill_amount: -88.5,
          statement_date: '2026-08-10',
          due_date: null,
          due_date_status: 'missing',
        },
        { trusted: true },
      )
      expect(outcome.action).toBe('inserted')
      const row = db.raw
        .prepare('SELECT bill_amount, due_date, status FROM bills WHERE card_id = ? AND bill_month = ?')
        .get('c1', '2026-08') as { bill_amount: number; due_date: string; status: string }
      expect(row).toEqual({ bill_amount: -88.5, due_date: '2026-08-10', status: 'paid' })
    })

    it('confirmBillImportDraft 支持无还款日的负金额溢缴款草稿确认入账', async () => {
      const draft = await createBillImportDraft({
        created_by: 'u1',
        card_id: 'c1',
        source_type: 'email',
        parsed_payload: {
          bill_month: '2026-09',
          bill_amount: -120.5,
          statement_date: '2026-09-05',
          currency: 'CNY',
        },
      })
      const confirmed = await confirmBillImportDraft(draft.id)
      const bill = await getBillById(confirmed.id)
      expect(bill?.bill_amount).toBe(-120.5)
      expect(bill?.status).toBe('paid')
    })

    it('supplementMissingBill 支持补录负金额溢缴款账单且不生成还款记录', async () => {
      const result = await supplementMissingBill({
        card_id: 'c1',
        bill_month: '2026-10',
        bill_amount: -66.6,
        due_date: '2026-10-25',
        mark_as_paid: true,
        user_id: 'u1',
      })
      expect(result.action).toBe('created')
      expect(result.payment_created).toBe(false)
      expect(result.bill.bill_amount).toBe(-66.6)
      expect(result.bill.status).toBe('paid')
      const payCount = db.raw.prepare('SELECT COUNT(*) AS n FROM payments').get() as { n: number }
      expect(payCount.n).toBe(0)
    })

    it('updateBillFields 支持将已有账单金额调整为负数并自动结清', async () => {
      db.exec(`
        INSERT INTO bills (id, card_id, bill_month, bill_amount, due_date, status)
        VALUES ('b_pos', 'c1', '2026-11', 500, '2026-11-25', 'unpaid')
      `)
      const updated = await updateBillFields('b_pos', { amount: -32.1 })
      expect(updated.bill_amount).toBe(-32.1)
      expect(updated.bill_amount_override).toBe(-32.1)
      expect(updated.status).toBe('paid')
    })

    it('setCardManualBillAmount 与 setBillAmountOverride 在 0 → 500 → -80 变更时原子重算状态', async () => {
      const createdZero = await setCardManualBillAmount('c1', 0)
      expect(createdZero.bill_amount).toBe(0)
      expect(createdZero.bill_amount_override).toBe(0)
      expect(createdZero.status).toBe('paid')

      const raised = await setCardManualBillAmount('c1', 500)
      expect(raised.id).toBe(createdZero.id)
      expect(raised.bill_amount).toBe(500)
      expect(raised.bill_amount_override).toBe(500)
      expect(raised.status).not.toBe('paid')

      const overpaid = await setBillAmountOverride(createdZero.id, -80)
      expect(overpaid.bill_amount).toBe(-80)
      expect(overpaid.status).toBe('paid')
    })

    it('confirmBillImportDraft 拒绝空字符串金额与非法账期，且负金额草稿将最低还款额归零', async () => {
      const emptyAmtDraft = await createBillImportDraft({
        created_by: 'u1',
        card_id: 'c1',
        source_type: 'email',
        parsed_payload: {
          bill_month: '2026-12',
          bill_amount: '' as unknown as number,
          currency: 'CNY',
        },
      })
      await expect(confirmBillImportDraft(emptyAmtDraft.id)).rejects.toThrow('账单金额缺失')

      const badMonthDraft = await createBillImportDraft({
        created_by: 'u1',
        card_id: 'c1',
        source_type: 'email',
        parsed_payload: {
          bill_month: '2026/12',
          bill_amount: -10,
          currency: 'CNY',
        },
      })
      await expect(confirmBillImportDraft(badMonthDraft.id)).rejects.toThrow('账单月份')

      const creditDraft = await createBillImportDraft({
        created_by: 'u1',
        card_id: 'c1',
        source_type: 'email',
        parsed_payload: {
          bill_month: '2026-12',
          bill_amount: -55,
          min_payment: 20,
          currency: 'CNY',
        },
      })
      const confirmed = await confirmBillImportDraft(creditDraft.id)
      const bill = await getBillById(confirmed.id)
      expect(bill?.min_payment).toBe(0)
      expect(bill?.status).toBe('paid')
      expect(formatMoney(-0.001, 'CNY')).toBe('¥0')
      expect(formatSignedAmount(-0.001, '¥')).toBe('¥0')
    })
  })
})
