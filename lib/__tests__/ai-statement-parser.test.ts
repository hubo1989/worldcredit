import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AiServiceError,
  BILL_PARSE_RESULT_SCHEMA,
  BILL_SYSTEM_PROMPT,
  buildBillSystemPrompt,
  buildMultimodalSystemPrompt,
  MULTIMODAL_STATEMENT_SCHEMA,
  parseBillWithAI,
  requestBillJson,
} from '../email-core/ai'
import {
  loadUserBankNames,
  normalizeStatementEnvelope,
  parseCleanNumber,
  parseMultimodalStatement,
} from '../email-core/multimodal'
import { createOpportunityDb } from './helpers/sqlite-d1'

const config = {
  baseURL: 'https://api.example.test/v1',
  apiKey: 'sk-test-1234',
  model: 'gpt-4o',
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AI statement prompt unification', () => {
  it('separates flat single-bill prompt from multimodal envelope prompt without structural conflict', () => {
    const multimodal = buildMultimodalSystemPrompt()
    expect(BILL_SYSTEM_PROMPT).toContain('"bill_amount":0')
    expect(BILL_SYSTEM_PROMPT).not.toContain('"statements":[')

    expect(multimodal).toContain('"statements":[')
    expect(multimodal).not.toContain(BILL_SYSTEM_PROMPT)
    expect(multimodal).toContain('本期应还总额')
    expect(multimodal).toContain('零账单与负账单规则')
    expect(multimodal).toContain('跨年账期与收件日期规则')
  })

  it('injects deduplicated bank names into system prompt when provided', () => {
    const prompt = buildMultimodalSystemPrompt({
      bankNames: [' 招商银行 ', 'Chase', '招商银行', '', 'Amex'],
    })
    expect(prompt).toContain('已知该用户已有银行标准名参考')
    expect(prompt).toContain('- 招商银行')
    expect(prompt).toContain('- Chase')
    expect(prompt).toContain('- Amex')
    expect(prompt.match(/- 招商银行/g)?.length).toBe(1)

    const singlePrompt = buildBillSystemPrompt({ bankNames: ['Citi'] })
    expect(singlePrompt).toContain('- Citi')
  })
})

describe('Structured Outputs (json_schema) & fallback', () => {
  it('sends json_schema response_format and returns parsed JSON when supported', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body.response_format).toEqual({
        type: 'json_schema',
        json_schema: {
          name: MULTIMODAL_STATEMENT_SCHEMA.name,
          strict: true,
          schema: MULTIMODAL_STATEMENT_SCHEMA.schema,
        },
      })
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ is_bill: false, email_kind: 'other', non_bill_reason: 'promo', statements: [] }) } }],
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await requestBillJson(config, buildMultimodalSystemPrompt(), 'Promo email', {
      jsonSchema: MULTIMODAL_STATEMENT_SCHEMA,
    })
    expect(res).toMatchObject({ is_bill: false, email_kind: 'other' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to json_object when upstream returns HTTP 400/422 for unsupported json_schema', async () => {
    const formats: unknown[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      formats.push(body.response_format)
      if (formats.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'response_format type json_schema is not supported by this model' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ is_bill: true, email_kind: 'statement', bank_name: 'Chase', bill_amount: 120.5 }) } }],
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const parsed = await parseBillWithAI(config, 'Chase statement balance $120.50')
    expect(parsed).toMatchObject({ is_bill: true, bank_name: 'Chase', bill_amount: 120.5 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(formats[0]).toMatchObject({ type: 'json_schema', json_schema: { name: BILL_PARSE_RESULT_SCHEMA.name } })
    expect(formats[1]).toEqual({ type: 'json_object' })
  })

  it('does not fall back on 401 auth errors or context_length_exceeded 400 errors', async () => {
    const authFetch = vi.fn(async () => new Response('unauthorized', { status: 401 }))
    vi.stubGlobal('fetch', authFetch)
    await expect(
      requestBillJson(config, 'prompt', 'body', { jsonSchema: MULTIMODAL_STATEMENT_SCHEMA }),
    ).rejects.toMatchObject({ kind: 'auth', statusCode: 401 })
    expect(authFetch).toHaveBeenCalledTimes(1)

    const ctxFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'context_length_exceeded' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', ctxFetch)
    await expect(
      requestBillJson(config, 'prompt', 'body', { jsonSchema: MULTIMODAL_STATEMENT_SCHEMA }),
    ).rejects.toBeInstanceOf(AiServiceError)
    expect(ctxFetch).toHaveBeenCalledTimes(1)
  })
})

describe('Safe numeric cleaning & normalizeStatementEnvelope', () => {
  it('accepts clean numbers and thousands-separated / whitespace-padded numeric strings', () => {
    expect(parseCleanNumber(1234.56)).toEqual({ value: 1234.56, sanitized: false })
    expect(parseCleanNumber(0)).toEqual({ value: 0, sanitized: false })
    expect(parseCleanNumber(-88.5)).toEqual({ value: -88.5, sanitized: false })

    expect(parseCleanNumber('1,234.56')).toEqual({ value: 1234.56, sanitized: true })
    expect(parseCleanNumber('  -88.50  ')).toEqual({ value: -88.5, sanitized: true })
    expect(parseCleanNumber('1,234,567')).toEqual({ value: 1234567, sanitized: true })
    expect(parseCleanNumber(' 0 ')).toEqual({ value: 0, sanitized: true })
  })

  it('rejects ambiguous, malformed, or unit-bearing strings', () => {
    for (const bad of [
      '$1,234.56',
      '1,234.56元',
      '100 USD',
      '1.2万',
      '12,34',
      '1,23.45',
      '1,234.56 CR',
      'N/A',
      '',
      '   ',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
    ]) {
      expect(parseCleanNumber(bad)).toEqual({ value: undefined, sanitized: false })
    }
  })

  it('attaches warning when string numbers are sanitized and preserves zero/negative bills', () => {
    const envelope = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'statement',
      statements: [
        {
          bank_name: '招商银行',
          currency: 'cny',
          card_last4: '1234',
          bill_amount: '1,234.56',
          min_payment: ' 123.45 ',
          credit_limit: '50,000',
          bill_month: '2026-12',
          due_date: '2026-12-25',
          due_date_status: 'exact',
          confidence: '0.95',
          items: [
            { description: 'Coffee', amount: '35.00', item_type: 'purchase' },
            { description: 'Bad', amount: '35元', item_type: 'purchase' },
          ],
          card_subtotals: [{ card_last4: '1234', amount: '1,234.56' }],
          formula_breakdown: { previous_balance: '100.00', new_charges: 1134.56 },
        },
        {
          bank_name: 'Chase',
          currency: 'USD',
          card_last4: '7491',
          bill_amount: '-88.50',
          due_date_status: 'missing',
        },
        {
          bank_name: 'HSBC',
          currency: 'HKD',
          card_last4: '5678',
          bill_amount: 0,
          due_date_status: 'missing',
        },
      ],
    })

    expect(envelope.is_bill).toBe(true)
    expect(envelope.statements).toHaveLength(3)
    expect(envelope.statements[0]).toMatchObject({
      currency: 'CNY',
      bill_amount: 1234.56,
      min_payment: 123.45,
      credit_limit: 50000,
      confidence: 0.95,
      items: [{ description: 'Coffee', amount: 35, item_type: 'purchase' }],
      card_subtotals: [{ card_last4: '1234', amount: 1234.56 }],
      formula_breakdown: { previous_balance: 100, new_charges: 1134.56 },
    })
    expect(envelope.statements[0].warnings).toContain('部分金额字段由字符串清洗转换，请核对')
    expect(envelope.statements[0].warnings?.filter((w) => w.includes('字符串清洗')).length).toBe(1)

    expect(envelope.statements[1]).toMatchObject({
      currency: 'USD',
      bill_amount: -88.5,
    })
    expect(envelope.statements[1].warnings).toContain('部分金额字段由字符串清洗转换，请核对')

    expect(envelope.statements[2]).toMatchObject({
      currency: 'HKD',
      bill_amount: 0,
    })
    expect(envelope.statements[2].warnings).toEqual([])
  })

  it('handles non-bill emails and duplicate-currency warnings in normalizeStatementEnvelope', () => {
    const nonBill = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'autopay_scheduled',
      non_bill_reason: 'Autopay notice',
      statements: [{ currency: 'USD', bill_amount: 500 }],
    })
    expect(nonBill).toEqual({
      is_bill: false,
      email_kind: 'autopay_scheduled',
      non_bill_reason: 'Autopay notice',
      statements: [],
    })

    const dup = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'statement',
      statements: [
        { currency: 'CNY', bill_amount: 100 },
        { currency: 'CNY', bill_amount: 200 },
      ],
    })
    expect(dup.statements[0].warnings).toContain('同币种金额存在多条候选，请核对')
    expect(dup.statements[1].warnings).toContain('同币种金额存在多条候选，请核对')
  })
})

describe('User bank standard name Grounding', () => {
  it('loads deduplicated user bank names from D1 and injects them into parseMultimodalStatement system prompt', async () => {
    const db = createOpportunityDb()
    try {
      db.exec(`
        INSERT INTO users (id, email, password_hash, role) VALUES ('u-1', 'u1@example.test', 'x', 'member');
        INSERT INTO card_holders (id, auth_user_id, created_by, managed_by, name) VALUES ('h-1', 'u-1', 'u-1', 'u-1', 'Hubo');
        INSERT INTO banks (id, name, short_name) VALUES ('b-cmb', '招商银行', '招行'), ('b-chase', 'Chase', 'Chase');
        INSERT INTO card_products (id, bank_id, bank_name, card_name, currency)
          VALUES ('p-1', 'b-cmb', '招商银行', '经典白', 'CNY'),
                 ('p-2', 'b-cmb', '招商银行', '全币种', 'USD'),
                 ('p-3', 'b-chase', 'Chase', 'Sapphire', 'USD'),
                 ('p-4', NULL, 'American Express', 'Platinum', 'USD');
        INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type)
          VALUES ('c-1', 'h-1', 'p-1', '1111', 50000, 10, 'active', 'credit'),
                 ('c-2', 'h-1', 'p-2', '2222', 50000, 10, 'active', 'credit'),
                 ('c-3', 'h-1', 'p-3', '3333', 10000, 15, 'active', 'credit'),
                 ('c-4', 'h-1', 'p-4', '93001', 10000, 15, 'cancelled', 'credit');
      `)

      const loaded = await loadUserBankNames(db as unknown as D1Database, 'u-1')
      expect(loaded).toEqual(['Chase', '招商银行'])

      let capturedSystemPrompt = ''
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        capturedSystemPrompt = body.messages[0].content
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_bill: true,
                  email_kind: 'statement',
                  non_bill_reason: null,
                  statements: [{ bank_name: '招商银行', currency: 'CNY', bill_amount: '1,000.00' }],
                }),
              },
            },
          ],
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      const outcome = await parseMultimodalStatement({
        config,
        userId: 'u-1',
        db: db as unknown as D1Database,
        text: '招商银行信用卡账单 本期应还 1,000.00 元',
      })

      expect(outcome.status).toBe('ready')
      if (outcome.status !== 'ready') throw new Error('Expected ready')
      expect(outcome.envelope.statements[0].bill_amount).toBe(1000)
      expect(outcome.envelope.statements[0].warnings).toContain('部分金额字段由字符串清洗转换，请核对')
      expect(capturedSystemPrompt).toContain('- Chase')
      expect(capturedSystemPrompt).toContain('- 招商银行')
      expect(capturedSystemPrompt).not.toContain('- American Express\n')
    } finally {
      db.close()
    }
  })
})
