import { createOpportunityDb } from '../../lib/__tests__/helpers/sqlite-d1'
import { runDeterministicParsers } from '../../lib/email-core/deterministic-parsers'
import { ingestStatementEmail } from '../../lib/email-core/ingest'
import { parseRawMessage } from '../../lib/email-core/mime'
import { detectPreLlmNoise } from '../../lib/email-core/noise-filter'
import type { ParsedRawMessage } from '../../lib/email-core/types'
import { GOLDEN_EVAL_DATASET, type EvalSample } from './golden-dataset'

const USER_ID = 'eval-user-0001'
const HOLDER_CN_ID = 'holder-cn-0001'
const HOLDER_INTL_ID = 'holder-intl-0002'

interface SeedCardSpec {
  cardId: string
  holderId: string
  bankId: string
  bankName: string
  shortName: string
  productId: string
  productName: string
  currency: string
  last4: string
  creditLimit: number
}

const SEED_CARDS: SeedCardSpec[] = [
  { cardId: 'card_cmb_6688', holderId: HOLDER_CN_ID, bankId: 'bank_cmb', bankName: '招商银行', shortName: '招行', productId: 'prod_cmb', productName: '招行经典白', currency: 'CNY', last4: '6688', creditLimit: 80000 },
  { cardId: 'card_icbc_cny_1001', holderId: HOLDER_CN_ID, bankId: 'bank_icbc', bankName: '中国工商银行', shortName: '工商银行', productId: 'prod_icbc_cny', productName: '工行牡丹白金(CNY)', currency: 'CNY', last4: '1001', creditLimit: 50000 },
  { cardId: 'card_icbc_usd_1001', holderId: HOLDER_CN_ID, bankId: 'bank_icbc', bankName: '中国工商银行', shortName: '工商银行', productId: 'prod_icbc_usd', productName: '工行牡丹白金(USD)', currency: 'USD', last4: '1001', creditLimit: 7000 },
  { cardId: 'card_abc_2002', holderId: HOLDER_CN_ID, bankId: 'bank_abc', bankName: '中国农业银行', shortName: '农业银行', productId: 'prod_abc', productName: '农行金穗卡', currency: 'CNY', last4: '2002', creditLimit: 60000 },
  { cardId: 'card_boc_3003', holderId: HOLDER_CN_ID, bankId: 'bank_boc', bankName: '中国银行', shortName: '中国银行', productId: 'prod_boc', productName: '中行长城卡', currency: 'CNY', last4: '3003', creditLimit: 40000 },
  { cardId: 'card_ccb_4004', holderId: HOLDER_CN_ID, bankId: 'bank_ccb', bankName: '中国建设银行', shortName: '建设银行', productId: 'prod_ccb', productName: '建行龙卡', currency: 'CNY', last4: '4004', creditLimit: 50000 },
  { cardId: 'card_bocom_5005', holderId: HOLDER_CN_ID, bankId: 'bank_bocom', bankName: '交通银行', shortName: '交通银行', productId: 'prod_bocom', productName: '交行太平洋卡', currency: 'CNY', last4: '5005', creditLimit: 35000 },
  { cardId: 'card_psbc_6006', holderId: HOLDER_CN_ID, bankId: 'bank_psbc', bankName: '中国邮政储蓄银行', shortName: '邮储银行', productId: 'prod_psbc', productName: '邮储鼎致卡', currency: 'CNY', last4: '6006', creditLimit: 30000 },
  { cardId: 'card_chase_7007', holderId: HOLDER_INTL_ID, bankId: 'bank_chase', bankName: 'Chase', shortName: 'Chase', productId: 'prod_chase', productName: 'Sapphire Preferred', currency: 'USD', last4: '7007', creditLimit: 15000 },
  { cardId: 'card_amex_81005', holderId: HOLDER_INTL_ID, bankId: 'bank_amex', bankName: 'American Express', shortName: 'Amex', productId: 'prod_amex', productName: 'Amex Gold', currency: 'USD', last4: '81005', creditLimit: 20000 },
  { cardId: 'card_hsbchk_8008', holderId: HOLDER_INTL_ID, bankId: 'bank_hsbc_hk', bankName: '汇丰香港', shortName: 'HSBC HK', productId: 'prod_hsbc_hk', productName: 'HSBC Red', currency: 'HKD', last4: '8008', creditLimit: 100000 },
  { cardId: 'card_citihk_9009', holderId: HOLDER_INTL_ID, bankId: 'bank_citi_hk', bankName: 'Citibank HK', shortName: 'Citi HK', productId: 'prod_citi_hk', productName: 'Citi Cash Back', currency: 'HKD', last4: '9009', creditLimit: 80000 },
]

async function seedEvalDatabase() {
  const db = createOpportunityDb()
  await db.prepare(
    `INSERT INTO users (id, email, name, role, password_hash)
     VALUES (?, 'eval@example.test', 'Eval User', 'admin', 'hash')`,
  ).bind(USER_ID).run()

  await db.prepare(
    `INSERT INTO system_settings (key, value) VALUES
       ('ai_api_key', '"sk-eval-offline"'),
       ('ai_base_url', '"https://api.example.test/v1"'),
       ('ai_model', '"gpt-4o"')`,
  ).run()

  await db.prepare(
    `INSERT INTO card_holders (id, name, email, auth_user_id, created_by, managed_by) VALUES (?, '王小明', 'wangxiaoming@example.test', ?, ?, ?)`,
  ).bind(HOLDER_CN_ID, USER_ID, USER_ID, USER_ID).run()

  await db.prepare(
    `INSERT INTO card_holders (id, name, email, auth_user_id, created_by, managed_by) VALUES (?, 'Alex Chen', 'alex.chen@example.test', ?, ?, ?)`,
  ).bind(HOLDER_INTL_ID, USER_ID, USER_ID, USER_ID).run()

  const insertedBanks = new Set<string>()
  for (const spec of SEED_CARDS) {
    if (!insertedBanks.has(spec.bankId)) {
      insertedBanks.add(spec.bankId)
      await db.prepare(
        `INSERT INTO banks (id, name, short_name) VALUES (?, ?, ?)`,
      ).bind(spec.bankId, spec.bankName, spec.shortName).run()
    }
    const country = spec.currency === 'CNY' ? 'CN' : spec.currency === 'HKD' ? 'HK' : 'US'
    await db.prepare(
      `INSERT INTO card_products (id, country, bank_id, bank_name, card_name, currency)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(spec.productId, country, spec.bankId, spec.bankName, spec.productName, spec.currency).run()

    await db.prepare(
      `INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, credit_limit, billing_day, status, card_type)
       VALUES (?, ?, ?, ?, ?, 20, 'active', 'credit')`,
    ).bind(spec.cardId, spec.holderId, spec.productId, spec.last4, spec.creditLimit).run()
  }

  return db
}

function buildParsedMessage(sample: EvalSample): ParsedRawMessage {
  if (sample.rawMime) {
    return parseRawMessage(new TextEncoder().encode(sample.rawMime))
  }
  return {
    headers: {
      from: sample.from,
      to: sample.to,
      subject: sample.subject,
      date: sample.date,
      charset: 'utf-8',
      contentType: 'text/plain',
      encoding: '8bit',
    },
    text: sample.text ?? '',
    attachments: [],
  }
}

export interface EvalMetricsReport {
  totalSamples: number
  billClassification: {
    tp: number
    fp: number
    fn: number
    tn: number
    precision: number
    recall: number
    f1: number
  }
  keyFieldsAccuracy: {
    totalBills: number
    amountExact: number
    currencyExact: number
    dueDateExact: number
    billMonthExact: number
    cardLast4Exact: number
    allFiveExact: number
    overallRate: number
  }
  cardAttribution: {
    totalExpected: number
    matched: number
    accuracy: number
  }
  autoCommit: {
    eligibleSingleStatements: number
    autoCommitted: number
    autoCommitRate: number
    unexpectedAutoCommits: number
  }
  tracks: {
    deterministicHits: number
    llmFallbacks: number
    preLlmNoiseBlocked: number
  }
  failures: string[]
}

export async function runGoldenEval(): Promise<EvalMetricsReport> {
  const db = await seedEvalDatabase()
  const originalFetch = globalThis.fetch

  let tp = 0
  let fp = 0
  let fn = 0
  let tn = 0

  let totalBills = 0
  let amountExact = 0
  let currencyExact = 0
  let dueDateExact = 0
  let billMonthExact = 0
  let cardLast4Exact = 0
  let allFiveExact = 0

  let totalExpectedCards = 0
  let matchedCards = 0

  let eligibleSingleStatements = 0
  let autoCommitted = 0
  let unexpectedAutoCommits = 0

  let deterministicHits = 0
  let llmFallbacks = 0
  let preLlmNoiseBlocked = 0

  const failures: string[] = []

  try {
    for (const sample of GOLDEN_EVAL_DATASET) {
      const top = buildParsedMessage(sample)
      const noise = detectPreLlmNoise({ from: sample.from, subject: sample.subject, text: top.text })
      if (noise.isNoise) preLlmNoiseBlocked++

      const det = runDeterministicParsers({
        fromEmail: sample.from,
        subject: sample.subject,
        date: sample.date,
        text: top.text,
      })
      if (det.matched && det.envelope) deterministicHits++

      let sampleCalledLlm = false
      globalThis.fetch = (async () => {
        sampleCalledLlm = true
        llmFallbacks++
        if (!sample.offlineLlmResponse) {
          throw new Error(`Sample ${sample.id} unexpectedly called LLM without offlineLlmResponse`)
        }
        return Response.json({
          choices: [{ message: { content: JSON.stringify(sample.offlineLlmResponse) } }],
        })
      }) as typeof fetch

      const ingestRes = await ingestStatementEmail({
        db: db as unknown as D1Database,
        userId: USER_ID,
        deliveryId: `eval_${sample.id}`,
        top,
        connection: {
          id: null,
          email: sample.to,
          label: 'Eval Connection',
        } as unknown as undefined,
      })

      if (sample.expectFallbackToLlm !== sampleCalledLlm) {
        failures.push(`${sample.id}: expected LLM fallback=${sample.expectFallbackToLlm}, got ${sampleCalledLlm}`)
      }

      const isPositiveExpected = sample.expectedBills.length > 0
      const producedRecords = ingestRes.billIds.length + ingestRes.draftIds.length
      const isPositivePredicted = producedRecords > 0

      if (isPositiveExpected && isPositivePredicted) tp++
      else if (!isPositiveExpected && isPositivePredicted) {
        fp++
        failures.push(`${sample.id}: false positive bill/draft created`)
      } else if (isPositiveExpected && !isPositivePredicted) {
        fn++
        failures.push(`${sample.id}: false negative (reason: ${ingestRes.reason})`)
      } else {
        tn++
      }

      if (!isPositiveExpected && ingestRes.billIds.length > 0) {
        unexpectedAutoCommits++
      }

      if (!isPositiveExpected) continue

      // 读取实际落库的 bills 与 drafts 进行逐字段比对
      const actualBills: Array<{
        card_id: string | null
        bill_amount: number | undefined
        currency: string | undefined
        due_date: string | null
        bill_month: string | undefined
        card_last4: string | null
        isAutoCommitted: boolean
      }> = []

      for (const billId of ingestRes.billIds) {
        const row = await db.prepare(
          `SELECT b.card_id, b.bill_amount, b.due_date, b.bill_month, p.currency, c.card_number_last4 AS card_last4
           FROM bills b
           JOIN credit_cards c ON c.id = b.card_id
           JOIN card_products p ON p.id = c.card_product_id
           WHERE b.id = ?`,
        ).bind(billId).first<{
          card_id: string
          bill_amount: number
          due_date: string
          bill_month: string
          currency: string
          card_last4: string
        }>()
        if (row) {
          actualBills.push({ ...row, isAutoCommitted: true })
        }
      }

      for (const draftId of ingestRes.draftIds) {
        const row = await db.prepare(
          `SELECT card_id, parsed_payload FROM bill_import_drafts WHERE id = ?`,
        ).bind(draftId).first<{ card_id: string | null; parsed_payload: string }>()
        if (row) {
          const payload = JSON.parse(row.parsed_payload) as Record<string, unknown>
          actualBills.push({
            card_id: row.card_id,
            bill_amount: typeof payload.bill_amount === 'number' ? payload.bill_amount : undefined,
            currency: typeof payload.currency === 'string' ? payload.currency : undefined,
            due_date: typeof payload.due_date === 'string' ? payload.due_date : null,
            bill_month: typeof payload.bill_month === 'string' ? payload.bill_month : undefined,
            card_last4: typeof payload.card_last4 === 'string' ? payload.card_last4 : null,
            isAutoCommitted: false,
          })
        }
      }

      for (const exp of sample.expectedBills) {
        totalBills++
        totalExpectedCards++
        if (exp.expectAutoCommit) eligibleSingleStatements++

        const matched =
          actualBills.find(b => b.currency === exp.currency && b.card_id === exp.expectedCardId) ??
          actualBills.find(b => b.currency === exp.currency) ??
          actualBills[0]

        if (!matched) {
          failures.push(`${sample.id} (${exp.currency}): missing output record`)
          continue
        }

        const okAmount = matched.bill_amount === exp.billAmount
        const okCurr = matched.currency === exp.currency
        const okDue = matched.due_date === exp.dueDate
        const okMonth = matched.bill_month === exp.billMonth
        const okLast4 = matched.card_last4 === exp.cardLast4

        if (okAmount) amountExact++
        if (okCurr) currencyExact++
        if (okDue) dueDateExact++
        if (okMonth) billMonthExact++
        if (okLast4) cardLast4Exact++
        if (okAmount && okCurr && okDue && okMonth && okLast4) allFiveExact++
        else failures.push(`${sample.id} (${exp.currency}): field mismatch ${JSON.stringify(matched)}`)

        if (matched.card_id === exp.expectedCardId) matchedCards++
        else failures.push(`${sample.id} (${exp.currency}): expected card ${exp.expectedCardId}, got ${matched.card_id}`)

        if (exp.expectAutoCommit && matched.isAutoCommitted) autoCommitted++
        if (!exp.expectAutoCommit && matched.isAutoCommitted) unexpectedAutoCommits++
      }
    }
  } finally {
    globalThis.fetch = originalFetch
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0

  return {
    totalSamples: GOLDEN_EVAL_DATASET.length,
    billClassification: { tp, fp, fn, tn, precision, recall, f1 },
    keyFieldsAccuracy: {
      totalBills,
      amountExact,
      currencyExact,
      dueDateExact,
      billMonthExact,
      cardLast4Exact,
      allFiveExact,
      overallRate: totalBills > 0 ? allFiveExact / totalBills : 0,
    },
    cardAttribution: {
      totalExpected: totalExpectedCards,
      matched: matchedCards,
      accuracy: totalExpectedCards > 0 ? matchedCards / totalExpectedCards : 0,
    },
    autoCommit: {
      eligibleSingleStatements,
      autoCommitted,
      autoCommitRate: eligibleSingleStatements > 0 ? autoCommitted / eligibleSingleStatements : 0,
      unexpectedAutoCommits,
    },
    tracks: {
      deterministicHits,
      llmFallbacks,
      preLlmNoiseBlocked,
    },
    failures,
  }
}

export function formatEvalReport(report: EvalMetricsReport): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`
  const lines = [
    '============================================================',
    '  WorldCredit 邮件账单离线黄金评测报告 (Golden Eval Report)',
    '============================================================',
    `样本总数: ${report.totalSamples}`,
    `  - 确定性解析器直接命中: ${report.tracks.deterministicHits}`,
    `  - 回退 LLM 模拟处理:    ${report.tracks.llmFallbacks}`,
    `  - 前置噪声过滤拦截:     ${report.tracks.preLlmNoiseBlocked}`,
    '',
    '1. 账单判别 F1 (Bill Classification)',
    `   TP=${report.billClassification.tp}, FP=${report.billClassification.fp}, FN=${report.billClassification.fn}, TN=${report.billClassification.tn}`,
    `   Precision=${pct(report.billClassification.precision)} | Recall=${pct(report.billClassification.recall)} | F1=${pct(report.billClassification.f1)}`,
    '',
    '2. 关键字段准确率 (Key Field Accuracy)',
    `   总账单条目: ${report.keyFieldsAccuracy.totalBills}`,
    `   - 金额 (bill_amount): ${report.keyFieldsAccuracy.amountExact}/${report.keyFieldsAccuracy.totalBills} (${pct(report.keyFieldsAccuracy.amountExact / report.keyFieldsAccuracy.totalBills)})`,
    `   - 币种 (currency):    ${report.keyFieldsAccuracy.currencyExact}/${report.keyFieldsAccuracy.totalBills} (${pct(report.keyFieldsAccuracy.currencyExact / report.keyFieldsAccuracy.totalBills)})`,
    `   - 还款日 (due_date):  ${report.keyFieldsAccuracy.dueDateExact}/${report.keyFieldsAccuracy.totalBills} (${pct(report.keyFieldsAccuracy.dueDateExact / report.keyFieldsAccuracy.totalBills)})`,
    `   - 账单月 (bill_month):${report.keyFieldsAccuracy.billMonthExact}/${report.keyFieldsAccuracy.totalBills} (${pct(report.keyFieldsAccuracy.billMonthExact / report.keyFieldsAccuracy.totalBills)})`,
    `   - 卡尾号 (card_last4):${report.keyFieldsAccuracy.cardLast4Exact}/${report.keyFieldsAccuracy.totalBills} (${pct(report.keyFieldsAccuracy.cardLast4Exact / report.keyFieldsAccuracy.totalBills)})`,
    `   - 五字段全对率:       ${report.keyFieldsAccuracy.allFiveExact}/${report.keyFieldsAccuracy.totalBills} (${pct(report.keyFieldsAccuracy.overallRate)})`,
    '',
    '3. 卡片匹配准确率 (Card Attribution Accuracy)',
    `   ${report.cardAttribution.matched}/${report.cardAttribution.totalExpected} (${pct(report.cardAttribution.accuracy)})`,
    '',
    '4. 自动入账率 (Auto-Commit Rate)',
    `   单卡合资格自动入账: ${report.autoCommit.autoCommitted}/${report.autoCommit.eligibleSingleStatements} (${pct(report.autoCommit.autoCommitRate)})`,
    `   非预期自动入账:     ${report.autoCommit.unexpectedAutoCommits}`,
    '============================================================',
  ]
  if (report.failures.length) {
    lines.push('异常明细:')
    for (const f of report.failures) lines.push(`  - ${f}`)
  }
  return lines.join('\n')
}
