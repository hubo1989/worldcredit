import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildMultimodalSystemPrompt } from '../email-core/ai'
import {
  computeLongScreenshotSlices,
  deduplicateStatements,
  isLongScreenshot,
  isMultiCardStatementBatch,
  LONG_SCREENSHOT_MAX_SLICES,
  MISSING_TAIL_MERGE_WARNING,
  readImageDimensions,
} from '../email-core/long-screenshot'
import { loadUserBankNames, normalizeStatementEnvelope, parseMultimodalStatement } from '../email-core/multimodal'
import {
  __setBillImportCoreParserForTests,
  type BillImportCoreParser,
} from '../api/bill-import-core.server'
import { runBillImportCore } from '../api/bill-import-core.server'
import { getLocalTodayString } from '../utils'
import { importAndParseBill } from '../api/billDrafts.server'
import { setDb, setWorkerEnv } from '../db/client'
import { autoVerifyTestUsers, createOpportunityDb, type SqliteD1 } from './helpers/sqlite-d1'
import { ensureHub156Schema } from './helpers/hub156-schema'

/** 构造最小合法 PNG 头字节（含 IHDR 宽高）。 */
function makePngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(32)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  // chunk length = 13
  bytes[11] = 13
  // IHDR
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return bytes
}

/** 构造最小合法 JPEG 头字节（含 SOF0 宽高）。 */
function makeJpegBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(20)
  // SOI
  bytes[0] = 0xff
  bytes[1] = 0xd8
  // SOF0 marker
  bytes[2] = 0xff
  bytes[3] = 0xc0
  // length = 11
  bytes[4] = 0x00
  bytes[5] = 0x0b
  // precision
  bytes[6] = 8
  const view = new DataView(bytes.buffer)
  view.setUint16(7, height, false)
  view.setUint16(9, width, false)
  return bytes
}

/** 构造最小合法 WebP VP8X 头字节。 */
function makeWebpVp8xBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12) // VP8X
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  bytes[24] = wMinus1 & 0xff
  bytes[25] = (wMinus1 >> 8) & 0xff
  bytes[26] = (wMinus1 >> 16) & 0xff
  bytes[27] = hMinus1 & 0xff
  bytes[28] = (hMinus1 >> 8) & 0xff
  bytes[29] = (hMinus1 >> 16) & 0xff
  return bytes
}

const aiConfig = {
  baseURL: 'https://api.example.test/v1',
  apiKey: 'sk-test-longshot',
  model: 'gpt-4o',
}

afterEach(() => {
  vi.unstubAllGlobals()
  __setBillImportCoreParserForTests(null)
})

describe('long-screenshot dimension parsing & slicing', () => {
  it('reads PNG, JPEG, and WebP dimensions from raw bytes', () => {
    expect(readImageDimensions(makePngBytes(1170, 6400))).toEqual({ width: 1170, height: 6400 })
    expect(readImageDimensions(makeJpegBytes(1080, 9200))).toEqual({ width: 1080, height: 9200 })
    expect(readImageDimensions(makeWebpVp8xBytes(1284, 7500))).toEqual({ width: 1284, height: 7500 })
    expect(readImageDimensions(new Uint8Array([1, 2, 3, 4]))).toBeNull()
  })

  it('does not slice normal single-screen screenshots and slices tall screenshots with overlap', () => {
    // 普通全面屏截图（1179x2556，高宽比 2.17）不切片
    expect(isLongScreenshot(1179, 2556)).toBe(false)
    expect(computeLongScreenshotSlices(1179, 2556)).toEqual([])

    // 云闪付/支付宝长截图（1170x6400，高宽比 5.47）
    expect(isLongScreenshot(1170, 6400)).toBe(true)
    const slices = computeLongScreenshotSlices(1170, 6400)
    expect(slices.length).toBeGreaterThanOrEqual(3)
    expect(slices.length).toBeLessThanOrEqual(LONG_SCREENSHOT_MAX_SLICES)
    expect(slices[0].top).toBe(0)
    expect(slices[slices.length - 1].bottom).toBe(0)
    for (const s of slices) {
      expect(s.top).toBeGreaterThanOrEqual(0)
      expect(s.bottom).toBeGreaterThanOrEqual(0)
      expect(s.top + s.height + s.bottom).toBe(6400)
    }
    // 验证相邻切片存在重叠区
    for (let i = 1; i < slices.length; i++) {
      const prevEnd = slices[i - 1].top + slices[i - 1].height
      expect(slices[i].top).toBeLessThan(prevEnd)
    }
  })

  it('caps extreme tall screenshots to LONG_SCREENSHOT_MAX_SLICES while still reaching bottom', () => {
    const slices = computeLongScreenshotSlices(1170, 28000)
    expect(slices.length).toBeLessThanOrEqual(LONG_SCREENSHOT_MAX_SLICES)
    expect(slices[0].top).toBe(0)
    expect(slices[slices.length - 1].bottom).toBe(0)
    expect(slices[slices.length - 1].top + slices[slices.length - 1].height).toBe(28000)
  })
})

describe('multi-card deduplication & envelope normalization', () => {
  it('merges overlapping duplicate cards from adjacent slices and keeps richer fields', () => {
    const deduped = deduplicateStatements([
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '1234',
        currency: 'CNY',
        bill_amount: 2345.67,
        due_date: null,
        due_date_status: 'missing',
        warnings: ['切片1提示'],
      },
      {
        is_bill: true,
        bank_name: '招商银行信用卡',
        card_last4: '1234',
        currency: 'CNY',
        bill_amount: 2345.67,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        bill_month: '2026-12',
        warnings: ['切片2提示'],
      },
      {
        is_bill: true,
        bank_name: '建设银行',
        card_last4: '5678',
        currency: 'CNY',
        bill_amount: 888.0,
        due_date: '2026-12-28',
        due_date_status: 'exact',
        bill_month: '2026-12',
        warnings: [],
      },
    ])

    expect(deduped).toHaveLength(2)
    expect(deduped[0]).toMatchObject({
      card_last4: '1234',
      bill_amount: 2345.67,
      due_date: '2026-12-25',
      due_date_status: 'exact',
      bill_month: '2026-12',
    })
    expect(deduped[0].warnings).toEqual(expect.arrayContaining(['切片1提示', '切片2提示']))
    expect(deduped[1]).toMatchObject({ bank_name: '建设银行', card_last4: '5678', bill_amount: 888 })
  })

  it('does not attach false duplicate-currency warnings to distinct CNY cards in a list screenshot', () => {
    const envelope = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'statement',
      statements: [
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 1200, due_date_status: 'missing' },
        { bank_name: '建设银行', card_last4: '5678', currency: 'CNY', bill_amount: 800, due_date_status: 'missing' },
        { bank_name: '广发银行', card_last4: '9012', currency: 'CNY', bill_amount: 450.5, due_date_status: 'missing' },
      ],
    })
    expect(envelope.is_bill).toBe(true)
    expect(envelope.statements).toHaveLength(3)
    for (const stmt of envelope.statements) {
      expect(stmt.warnings?.some(w => w.includes('同币种金额存在多条候选'))).toBe(false)
    }
    expect(isMultiCardStatementBatch(envelope.statements)).toBe(true)
  })

  it('includes UnionPay/Alipay/WeChat repayment list rules in multimodal system prompt', () => {
    const prompt = buildMultimodalSystemPrompt({ bankNames: ['招商银行', '建设银行'] })
    expect(prompt).toContain('云闪付')
    expect(prompt).toContain('支付宝')
    expect(prompt).toContain('微信')
    expect(prompt).toContain('Reference Date')
    expect(prompt).toContain('重叠分片去重')
  })
})

describe('parseMultimodalStatement long-screenshot slicing & chunked VLM calls', () => {
  it('slices an ultra-long screenshot via ImagesBinding, chunks VLM calls, and deduplicates overlap', async () => {
    const transforms: unknown[] = []
    const tileJpeg = makeJpegBytes(1170, 2048)
    const fakeBinding = {
      input: vi.fn(() => ({
        transform: vi.fn((t: unknown) => {
          transforms.push(t)
          return {
            output: vi.fn(async () => ({
              response: () => new Response(new Uint8Array(tileJpeg), { headers: { 'Content-Type': 'image/jpeg' } }),
            })),
          }
        }),
      })),
    } as unknown as Pick<ImagesBinding, 'input'>

    const calls: Array<{ imageCount: number; promptText: string }> = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      const userContent = body.messages[1].content as Array<{ type: string; text?: string }>
      const promptText = userContent.find(c => c.type === 'text')?.text ?? ''
      const imageCount = userContent.filter(c => c.type === 'image_url').length
      calls.push({ imageCount, promptText })

      if (calls.length === 1) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_bill: true,
                  email_kind: 'statement',
                  non_bill_reason: null,
                  statements: [
                    { bank_name: '招商银行', card_last4: '8888', currency: 'CNY', bill_amount: 3200.5, bill_month: '2026-12', due_date: '2026-12-25', due_date_status: 'exact' },
                    { bank_name: '建设银行', card_last4: '4321', currency: 'CNY', bill_amount: 1500, bill_month: '2026-12', due_date: '2026-12-28', due_date_status: 'exact' },
                  ],
                }),
              },
            },
          ],
        })
      }

      // 第二批包含交界处重复的建设银行 4321 + 新卡片广发银行 9999
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                is_bill: true,
                email_kind: 'statement',
                non_bill_reason: null,
                statements: [
                  { bank_name: '建设银行', card_last4: '4321', currency: 'CNY', bill_amount: 1500, bill_month: '2026-12', due_date: '2026-12-28', due_date_status: 'exact' },
                  { bank_name: '广发银行', card_last4: '9999', currency: 'CNY', bill_amount: 680.25, bill_month: '2026-12', due_date: '2027-01-05', due_date_status: 'exact' },
                ],
              }),
            },
          },
        ],
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    // 1170 x 11000 长截图：会切成 >4 片，触发分批调用
    const longPng = makePngBytes(1170, 11000)
    const outcome = await parseMultimodalStatement({
      config: aiConfig,
      userId: 'u1',
      date: '2026-12-17',
      images: [{ bytes: longPng, contentType: 'image/png', filename: 'unionpay-long.png' }],
      imagesBinding: fakeBinding,
    })

    expect(outcome.status).toBe('ready')
    if (outcome.status !== 'ready') return
    expect(transforms.length).toBeGreaterThan(4)
    expect(calls.length).toBe(2)
    expect(calls[0].imageCount).toBe(4)
    expect(calls[0].promptText).toContain('[Reference Date]\n2026-12-17')
    expect(outcome.envelope.is_bill).toBe(true)
    expect(outcome.envelope.statements).toHaveLength(3)
    expect(outcome.envelope.statements.map(s => `${s.bank_name}:${s.card_last4}`)).toEqual([
      '招商银行:8888',
      '建设银行:4321',
      '广发银行:9999',
    ])
  })
})

describe('importAndParseBill multi-card auto-attribution', () => {
  let db: SqliteD1

  beforeEach(async () => {
    db = createOpportunityDb()
    autoVerifyTestUsers(db)
    ensureHub156Schema(db)
    setDb(db as unknown as D1Database)
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_api_key', '"test-key"')`)
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_base_url', '"https://api.example.test/v1"')`)
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_model', '"gpt-4o"')`)
    setWorkerEnv({ SESSION_SECRET: 'test-secret' })
    await db.exec(`
      INSERT INTO users (id, email, password_hash) VALUES ('u1', 'u1@example.com', 'hash');
      INSERT INTO banks (id, name, short_name) VALUES
        ('b_cmb', '招商银行', '招行'),
        ('b_ccb', '中国建设银行', '建行'),
        ('b_cgb', '广发银行', '广发');
      INSERT INTO card_products (id, bank_id, bank_name, card_name, currency, payment_due_type, payment_due_value) VALUES
        ('cp_cmb', 'b_cmb', '招商银行', '招行经典白', 'CNY', 'after_billing', 20),
        ('cp_ccb', 'b_ccb', '中国建设银行', '建行大山白', 'CNY', 'after_billing', 20),
        ('cp_cgb', 'b_cgb', '广发银行', '广发鼎极卡', 'CNY', 'after_billing', 20);
      INSERT INTO card_holders (id, created_by, managed_by, name, auth_user_id) VALUES
        ('h1', 'u1', 'u1', '本人', 'u1');
      INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, billing_day) VALUES
        ('cc_cmb_8888', 'h1', 'cp_cmb', '8888', 15),
        ('cc_ccb_4321', 'h1', 'cp_ccb', '4321', 10);
    `)
  })

  afterEach(() => {
    __setBillImportCoreParserForTests(null)
    setDb(null)
    setWorkerEnv({})
    db.close()
  })

  it('auto-matches each card in a multi-card repayment list and does not mis-assign preselected card_id', async () => {
    const parser: BillImportCoreParser = async () => ({
      isBill: true,
      nonBillReason: null,
      needsPassword: false,
      passwordHint: null,
      error: null,
      parser: 'core',
      statements: [
        {
          is_bill: true,
          bank_name: '招商银行',
          card_last4: '8888',
          currency: 'CNY',
          bill_amount: 3200.5,
          bill_month: '2026-12',
          due_date: '2026-12-25',
          due_date_status: 'exact',
          confidence: 0.94,
        },
        {
          is_bill: true,
          bank_name: '建设银行',
          card_last4: '4321',
          currency: 'CNY',
          bill_amount: 1500,
          bill_month: '2026-12',
          due_date: '2026-12-28',
          due_date_status: 'exact',
          confidence: 0.92,
        },
        {
          is_bill: true,
          bank_name: '广发银行',
          card_last4: '9999',
          currency: 'CNY',
          bill_amount: 680.25,
          bill_month: '2026-12',
          due_date: '2027-01-05',
          due_date_status: 'exact',
          confidence: 0.9,
        },
      ],
    })
    __setBillImportCoreParserForTests(parser)

    const result = await importAndParseBill({
      user_id: 'u1',
      source_type: 'text',
      raw_text: '模拟多卡长截图解析结果',
      // 即便用户误预选了一张卡，多卡批次也不应把建行/广发错挂到招行卡上
      card_id: 'cc_cmb_8888',
    })

    expect(result.outcome).toBe('drafts_created')
    expect(result.drafts).toHaveLength(3)

    expect(result.drafts[0].card_id).toBe('cc_cmb_8888')
    expect(result.drafts[0].attribution_source).toBe('unique_card')

    expect(result.drafts[1].card_id).toBe('cc_ccb_4321')
    expect(result.drafts[1].attribution_source).toBe('unique_card')

    expect(result.drafts[2].card_id).toBeNull()
    expect(result.drafts[2].suggested_new_card?.bank_name).toBe('广发银行')
    expect(result.drafts[2].suggested_new_card?.card_number_last4).toBe('9999')
  })
})

describe('runBillImportCore screenshot reference date (PR #101 review)', () => {
  // 回归：截图导入的 [Reference Date] 必须用业务时区（Asia/Shanghai）日历日，
  // 否则中国时间 00:00–08:00 之间的导入会拿到「昨天」，把「今日到期/N天后到期」算早一天。
  function stubVisionFetch(captured: { promptText?: string }) {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      const userContent = body.messages[1].content as Array<{ type: string; text?: string }>
      captured.promptText = userContent.find(c => c.type === 'text')?.text ?? ''
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              is_bill: true,
              email_kind: 'statement',
              non_bill_reason: null,
              statements: [
                { bank_name: '招商银行', card_last4: '8888', currency: 'CNY', bill_amount: 3200.5, bill_month: '2026-12', due_date: '2026-12-25', due_date_status: 'exact' },
              ],
            }),
          },
        }],
      })
    })
    vi.stubGlobal('fetch', fetchMock)
  }

  it('uses the Asia/Shanghai calendar day as the default reference date for image imports', async () => {
    const db = createOpportunityDb()
    autoVerifyTestUsers(db)
    ensureHub156Schema(db)
    setDb(db as unknown as D1Database)
    setWorkerEnv({})
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_api_key', '"test-key"')`)
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_base_url', '"https://api.example.test/v1"')`)
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_model', '"gpt-4o"')`)

    const captured: { promptText?: string } = {}
    stubVisionFetch(captured)
    // 中国时间 2026-12-18 00:30（UTC 2026-12-17 16:30）
    const now = new Date('2026-12-17T16:30:00Z')
    vi.useFakeTimers()
    vi.setSystemTime(now)
    try {
      const result = await runBillImportCore({
        userId: 'u1',
        sourceType: 'image',
        rawText: null,
        attachments: [{
          attachmentId: 'att1',
          fileName: 'unionpay.png',
          contentType: 'image/png',
          bytes: makePngBytes(1179, 2556),
          sha256: 'sha-att1',
        }],
        pdfPassword: null,
      })
      expect(result.error).toBeNull()
      expect(result.isBill).toBe(true)
      expect(getLocalTodayString('Asia/Shanghai', now)).toBe('2026-12-18')
      expect(captured.promptText).toContain('[Reference Date]\n2026-12-18')
      expect(captured.promptText).not.toContain('2026-12-17')
    } finally {
      vi.useRealTimers()
      setDb(null)
      setWorkerEnv({})
      db.close()
    }
  })

  it('keeps an explicit referenceDate override ahead of the default', async () => {
    const db = createOpportunityDb()
    autoVerifyTestUsers(db)
    ensureHub156Schema(db)
    setDb(db as unknown as D1Database)
    setWorkerEnv({})
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_api_key', '"test-key"')`)
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_base_url', '"https://api.example.test/v1"')`)
    db.exec(`INSERT INTO system_settings (key, value) VALUES ('ai_model', '"gpt-4o"')`)

    const captured: { promptText?: string } = {}
    stubVisionFetch(captured)
    try {
      await runBillImportCore({
        userId: 'u1',
        sourceType: 'image',
        rawText: null,
        attachments: [{
          attachmentId: 'att1',
          fileName: 'unionpay.png',
          contentType: 'image/png',
          bytes: makePngBytes(1179, 2556),
          sha256: 'sha-att1',
        }],
        pdfPassword: null,
        referenceDate: '2026-06-01',
      })
      expect(captured.promptText).toContain('[Reference Date]\n2026-06-01')
    } finally {
      setDb(null)
      setWorkerEnv({})
      db.close()
    }
  })
})

describe('HUBO-62: dedup rules, duplicate-currency warnings & loadUserBankNames N+1', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('merges overlapping slices across bank aliases and missing card_last4 while protecting 0-amount cards', () => {
    const deduped = deduplicateStatements([
      {
        is_bill: true,
        bank_name: '招行',
        card_last4: null,
        currency: 'CNY',
        bill_amount: 1234.56,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: ['边缘切片'],
      },
      {
        is_bill: true,
        bank_name: '招商银行信用卡',
        card_last4: '8888',
        currency: 'CNY',
        bill_amount: 1234.56,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        bill_month: '2026-12',
        warnings: [],
      },
      // 两张无尾号的 0 元卡不应被误合并
      {
        is_bill: true,
        bank_name: '工商银行',
        card_last4: null,
        currency: 'CNY',
        bill_amount: 0,
        due_date_status: 'missing',
        warnings: [],
      },
      {
        is_bill: true,
        bank_name: '中国工商银行',
        card_last4: null,
        currency: 'CNY',
        bill_amount: 0,
        due_date_status: 'missing',
        warnings: [],
      },
    ])

    expect(deduped).toHaveLength(3)
    expect(deduped[0]).toMatchObject({
      card_last4: '8888',
      bill_amount: 1234.56,
      bill_month: '2026-12',
    })
    expect(deduped[0].warnings).toContain('边缘切片')
  })

  it('normalizes bank aliases and distinguishes bill_month in duplicate-currency warning check', () => {
    // 同卡同币种不同银行别名 + 不同金额 -> 应告警且不重复追加
    const aliasConflict = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'statement',
      statements: [
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 1000, bill_month: '2026-12' },
        { bank_name: '招行', card_last4: '1234', currency: 'CNY', bill_amount: 2000, bill_month: '2026-12' },
      ],
    })
    expect(aliasConflict.statements[0].warnings).toEqual(['同币种金额存在多条候选，请核对'])
    expect(aliasConflict.statements[1].warnings).toEqual(['同币种金额存在多条候选，请核对'])

    // 同卡同币种不同账单月 -> 不应误报同币种重复候选
    const diffMonths = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'statement',
      statements: [
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 1000, bill_month: '2026-11' },
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 2000, bill_month: '2026-12' },
      ],
    })
    expect(diffMonths.statements[0].warnings).toEqual([])
    expect(diffMonths.statements[1].warnings).toEqual([])
  })

  it('does not attach false duplicate-currency warning when single-batch long screenshot overlap deduplicates to one card', async () => {
    const tileJpeg = makeJpegBytes(1170, 2048)
    const fakeBinding = {
      input: vi.fn(() => ({
        transform: vi.fn(() => ({
          output: vi.fn(async () => ({
            response: () => new Response(new Uint8Array(tileJpeg), { headers: { 'Content-Type': 'image/jpeg' } }),
          })),
        })),
      })),
    } as unknown as Pick<ImagesBinding, 'input'>

    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                is_bill: true,
                email_kind: 'statement',
                non_bill_reason: null,
                statements: [
                  { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 2345.67, bill_month: '2026-12', due_date: '2026-12-25', due_date_status: 'exact' },
                  { bank_name: '招行', card_last4: '1234', currency: 'CNY', bill_amount: 2345.67, bill_month: '2026-12', due_date: '2026-12-25', due_date_status: 'exact' },
                ],
              }),
            },
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await parseMultimodalStatement({
      config: aiConfig,
      userId: 'u1',
      bankNames: [],
      date: '2026-12-18',
      images: [{ bytes: makePngBytes(1170, 4800), contentType: 'image/png', filename: 'list.png' }],
      imagesBinding: fakeBinding,
    })

    expect(outcome.status).toBe('ready')
    if (outcome.status !== 'ready') throw new Error('Expected ready')
    expect(outcome.envelope.statements).toHaveLength(1)
    expect(outcome.envelope.statements[0].warnings ?? []).not.toContain('同币种金额存在多条候选，请核对')
  })

  it('flags cross-batch duplicate-currency conflicts after chunked long-screenshot deduplication', async () => {
    const tileJpeg = makeJpegBytes(1170, 2048)
    const fakeBinding = {
      input: vi.fn(() => ({
        transform: vi.fn(() => ({
          output: vi.fn(async () => ({
            response: () => new Response(new Uint8Array(tileJpeg), { headers: { 'Content-Type': 'image/jpeg' } }),
          })),
        })),
      })),
    } as unknown as Pick<ImagesBinding, 'input'>

    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                is_bill: true,
                email_kind: 'statement',
                non_bill_reason: null,
                statements: [
                  callCount === 1
                    ? { bank_name: '招商银行', card_last4: '8888', currency: 'CNY', bill_amount: 1000, bill_month: '2026-12', due_date: '2026-12-25', due_date_status: 'exact' }
                    : { bank_name: '招行', card_last4: '8888', currency: 'CNY', bill_amount: 1800, bill_month: '2026-12', due_date: '2026-12-25', due_date_status: 'exact' },
                ],
              }),
            },
          },
        ],
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await parseMultimodalStatement({
      config: aiConfig,
      userId: 'u1',
      bankNames: [],
      date: '2026-12-18',
      images: [{ bytes: makePngBytes(1170, 9600), contentType: 'image/png', filename: 'ultra-long.png' }],
      imagesBinding: fakeBinding,
    })

    expect(outcome.status).toBe('ready')
    if (outcome.status !== 'ready') throw new Error('Expected ready')
    expect(outcome.envelope.statements).toHaveLength(2)
    expect(outcome.envelope.statements[0].warnings).toContain('同币种金额存在多条候选，请核对')
    expect(outcome.envelope.statements[1].warnings).toContain('同币种金额存在多条候选，请核对')
  })

  it('skips loadUserBankNames D1 query when caller explicitly supplies preloaded bankNames (including empty array)', async () => {
    const prepareSpy = vi.fn()
    const fakeDb = { prepare: prepareSpy } as unknown as D1Database
    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                is_bill: true,
                email_kind: 'statement',
                non_bill_reason: null,
                statements: [{ bank_name: '招商银行', currency: 'CNY', bill_amount: 500 }],
              }),
            },
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await parseMultimodalStatement({
      config: aiConfig,
      userId: 'u1',
      db: fakeDb,
      bankNames: [],
      text: '招商银行信用卡账单 应还 500.00 元',
    })

    expect(outcome.status).toBe('ready')
    expect(prepareSpy).not.toHaveBeenCalled()
  })
})

describe('PR #102 review: missing-tail dedup safety, warning fallback & bank-name failure retry', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('never merges missing-tail candidates with conflicting or asymmetric account_tail', () => {
    const deduped = deduplicateStatements([
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: null,
        account_tail: '1111',
        currency: 'CNY',
        bill_amount: 1000,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: [],
      },
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: null,
        account_tail: '2222',
        currency: 'CNY',
        bill_amount: 1000,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: [],
      },
      // 只有一方带账号尾号：证据不一致，同样不合并
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: null,
        account_tail: null,
        currency: 'CNY',
        bill_amount: 1000,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: [],
      },
    ])

    expect(deduped).toHaveLength(3)
  })

  it('keeps missing-tail candidates separate without corroborating dates and marks merged ones for manual review', () => {
    // 无日期佐证：保持两条独立候选，强制人工核对
    const unproven = deduplicateStatements([
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: null,
        currency: 'CNY',
        bill_amount: 1000,
        due_date_status: 'missing',
        warnings: [],
      },
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '8888',
        currency: 'CNY',
        bill_amount: 1000,
        due_date_status: 'missing',
        warnings: [],
      },
    ])
    expect(unproven).toHaveLength(2)

    // 有明确一致的还款日佐证：允许合并，但必须留下人工核对标记
    const proven = deduplicateStatements([
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: null,
        currency: 'CNY',
        bill_amount: 1000,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: [],
      },
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '8888',
        currency: 'CNY',
        bill_amount: 1000,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: [],
      },
    ])
    expect(proven).toHaveLength(1)
    expect(proven[0].card_last4).toBe('8888')
    expect(proven[0].warnings).toContain(MISSING_TAIL_MERGE_WARNING)

    // 双方都有尾号时属于确定性同卡合并，不应附加人工核对标记
    const exact = deduplicateStatements([
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '8888',
        currency: 'CNY',
        bill_amount: 1000,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: [],
      },
      {
        is_bill: true,
        bank_name: '招商银行',
        card_last4: '8888',
        currency: 'CNY',
        bill_amount: 1000,
        due_date: '2026-12-25',
        due_date_status: 'exact',
        warnings: [],
      },
    ])
    expect(exact).toHaveLength(1)
    expect(exact[0].warnings ?? []).not.toContain(MISSING_TAIL_MERGE_WARNING)
  })

  it('keeps duplicate-currency warning when one candidate lacks bill_month', () => {
    const envelope = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'statement',
      statements: [
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 1000, bill_month: '2026-12' },
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 2000 },
      ],
    })
    expect(envelope.statements[0].warnings).toEqual(['同币种金额存在多条候选，请核对'])
    expect(envelope.statements[1].warnings).toEqual(['同币种金额存在多条候选，请核对'])
  })

  it('does not warn when every candidate of the same card has a distinct bill_month', () => {
    const envelope = normalizeStatementEnvelope({
      is_bill: true,
      email_kind: 'statement',
      statements: [
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 1000, bill_month: '2026-11' },
        { bank_name: '招商银行', card_last4: '1234', currency: 'CNY', bill_amount: 2000, bill_month: '2026-12' },
      ],
    })
    expect(envelope.statements[0].warnings).toEqual([])
    expect(envelope.statements[1].warnings).toEqual([])
  })

  it('loadUserBankNames surfaces query failures only when throwOnError is requested', async () => {
    const failingDb = {
      prepare: vi.fn(() => {
        throw new Error('D1 transient failure')
      }),
    } as unknown as D1Database

    await expect(loadUserBankNames(failingDb, 'u1')).resolves.toEqual([])
    await expect(loadUserBankNames(failingDb, 'u1', { throwOnError: true })).rejects.toThrow('D1 transient failure')
  })
})
