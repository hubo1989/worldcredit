import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DETERMINISTIC_BANK_PARSERS,
  runDeterministicParsers,
} from '../email-core/deterministic-parsers'
import { parseMultimodalStatement } from '../email-core/multimodal'
import { parseRawMessage } from '../email-core/mime'
import { GOLDEN_EVAL_DATASET } from '../../evals/email-bills/golden-dataset'

const aiConfig = {
  baseURL: 'https://api.example.test/v1',
  apiKey: 'sk-test-1234',
  model: 'gpt-4o',
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DeterministicBankParser registry (11 banks)', () => {
  it('registers all 11 baseline banks (CMB + 6 CN + 4 HK/US)', () => {
    const ids = DETERMINISTIC_BANK_PARSERS.map(p => p.id)
    expect(ids).toEqual([
      'cmb',
      'icbc',
      'abc',
      'boc',
      'ccb',
      'bocom',
      'psbc',
      'chase',
      'amex',
      'hsbc',
      'citi',
    ])
  })

  it('parses all golden formal/zero/dual-currency statement samples deterministically', () => {
    const samples = GOLDEN_EVAL_DATASET.filter(
      s => s.category === 'formal_statement' || s.category === 'zero_bill' || s.category === 'dual_currency',
    )
    expect(samples.length).toBeGreaterThanOrEqual(11)

    for (const sample of samples) {
      const text = sample.rawMime ? parseRawMessage(new TextEncoder().encode(sample.rawMime)).text : (sample.text ?? '')
      const outcome = runDeterministicParsers({
        fromEmail: sample.from,
        subject: sample.subject,
        date: sample.date,
        text,
      })

      expect(outcome.matched, `${sample.id} should match`).toBe(true)
      expect(outcome.envelope, `${sample.id} fallback: ${outcome.fallbackReason}`).toBeDefined()
      const statements = outcome.envelope?.statements ?? []
      expect(statements).toHaveLength(sample.expectedBills.length)

      sample.expectedBills.forEach((exp, idx) => {
        const got = statements[idx]
        expect(got.bank_name).toBe(exp.bankName)
        expect(got.currency).toBe(exp.currency)
        expect(got.bill_amount).toBe(exp.billAmount)
        expect(got.bill_month, `${sample.id} bill_month`).toBe(exp.billMonth)
        expect(got.due_date).toBe(exp.dueDate)
        expect(got.card_last4).toBe(exp.cardLast4)
      })
    }
  })

  it('isolates mainland BOC from BOCHK so BOCHK does not hit mainland BOC parser', () => {
    const outcome = runDeterministicParsers({
      fromEmail: 'estatement@bochk.com',
      subject: '中银香港信用卡电子月结单',
      text: '中银香港 BOCHK 信用卡电子月结单 2026年08月 本期应还款额 HK$ 2,000.00 到期还款日 2026-09-15',
    })
    expect(outcome.matched).toBe(false)
  })

  it('excludes autopay_scheduled, payment_reminder, and promo emails from formal statement parsers', () => {
    const nonBills = GOLDEN_EVAL_DATASET.filter(
      s => s.category === 'autopay_scheduled' || s.category === 'payment_reminder' || s.category === 'noise',
    )
    for (const sample of nonBills) {
      const outcome = runDeterministicParsers({
        fromEmail: sample.from,
        subject: sample.subject,
        date: sample.date,
        text: sample.text ?? '',
      })
      expect(outcome.matched, `${sample.id} should not match formal parser`).toBe(false)
    }
  })
})

describe('Template drift & validation automatic fallback to LLM', () => {
  it('falls back to LLM seamlessly when due_date is missing on non-zero statement', async () => {
    const driftSample = GOLDEN_EVAL_DATASET.find(s => s.id === 'cmb-template-drift-fallback-12')!
    const detOutcome = runDeterministicParsers({
      fromEmail: driftSample.from,
      subject: driftSample.subject,
      date: driftSample.date,
      text: driftSample.text ?? '',
    })
    expect(detOutcome.matched).toBe(true)
    expect(detOutcome.envelope).toBeUndefined()
    expect(detOutcome.fallbackReason).toContain('缺少')

    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [{ message: { content: JSON.stringify(driftSample.offlineLlmResponse) } }],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await parseMultimodalStatement({
      config: aiConfig,
      userId: 'user-1',
      fromEmail: driftSample.from,
      subject: driftSample.subject,
      date: driftSample.date,
      text: driftSample.text,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('ready')
    if (result.status === 'ready') {
      expect(result.envelope.statements[0]).toMatchObject({
        bank_name: '招商银行',
        bill_amount: 5200,
        due_date: '2026-09-15',
        card_last4: '6688',
      })
    }
  })

  it('skips LLM call completely when deterministic parser succeeds', async () => {
    const chaseSample = GOLDEN_EVAL_DATASET.find(s => s.id === 'chase-us-08')!
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await parseMultimodalStatement({
      config: aiConfig,
      userId: 'user-1',
      fromEmail: chaseSample.from,
      subject: chaseSample.subject,
      date: chaseSample.date,
      text: chaseSample.text,
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.status).toBe('ready')
    if (result.status === 'ready') {
      expect(result.envelope.statements[0]).toMatchObject({
        bank_name: 'Chase',
        bill_amount: 1245.5,
        currency: 'USD',
        due_date: '2026-09-16',
        card_last4: '7007',
      })
    }
  })

  it('falls back to LLM when min_payment exceeds bill_amount (suspected column misalignment)', async () => {
    const malformedText = `中国农业银行金穗信用卡2026年08月电子对账单
卡号尾号：2002
到期还款日：2026-09-16
本期应还款额：RMB 100.00
最低还款额：RMB 999.00`

    const detOutcome = runDeterministicParsers({
      fromEmail: 'e-statement@abchina.com',
      subject: '中国农业银行电子账单',
      text: malformedText,
    })
    expect(detOutcome.matched).toBe(true)
    expect(detOutcome.envelope).toBeUndefined()
    expect(detOutcome.fallbackReason).toContain('最低还款额大于本期应还金额')
  })

  it('falls back to LLM when statement_date and due_date gap violates post-validation', async () => {
    const invalidGapText = `Your Sapphire Preferred statement is ready.
Account ending in: 7007
Statement date: 08/19/2026
Payment due date: 08/19/2026
New balance: $500.00`

    const detOutcome = runDeterministicParsers({
      fromEmail: 'alerts@chase.com',
      subject: 'Your Chase credit card statement is ready',
      text: invalidGapText,
    })
    expect(detOutcome.matched).toBe(true)
    expect(detOutcome.envelope).toBeUndefined()
    expect(detOutcome.fallbackReason).toContain('早于或等于账单日')
  })
})
