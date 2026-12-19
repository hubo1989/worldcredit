import {
  AiServiceError,
  buildMultimodalSystemPrompt,
  MULTIMODAL_STATEMENT_SCHEMA,
  requestBillJson,
  type BillAiContent,
} from './ai'
import { runDeterministicParsers } from './deterministic-parsers'
import { isExactDueDate } from './due-date'
import {
  computeLongScreenshotSlices,
  deduplicateStatements,
  MAX_SLICES_PER_VLM_CALL,
  normalizeBankKey,
  readImageDimensions,
  type ImageDimensions,
} from './long-screenshot'
import { MAX_ATTACHMENT_BYTES, MAX_BODY_CHARS, MAX_TOTAL_ATTACHMENT_BYTES, windowBodyText } from './mime'
import { hasPdfHeader, prepareStatementPdf } from './pdf'
import type { AiConfig, MultimodalParseEnvelope, ParsedStatementItem } from './types'
import { buildHolderScopeSql } from '../api/member-scope'

export interface StatementFile {
  bytes: Uint8Array
  contentType: string
  filename?: string
}

export interface StatementParseOptions {
  config: AiConfig
  userId: string
  db?: D1Database
  secret?: string
  adhocPassword?: string | null
  holderId?: string | null
  bankId?: string | null
  context?: string
  fromEmail?: string | null
  subject?: string | null
  date?: string | null
  attachmentNames?: string[]
  bankNames?: string[]
  text?: string | null
  pdf?: StatementFile
  images?: StatementFile[]
  imagesBinding?: Pick<ImagesBinding, 'input'> & Partial<Pick<ImagesBinding, 'info'>>
}

export type ParseFailureKind = 'infra' | 'content'

export interface ParseErrorDetail {
  kind: ParseFailureKind
  code: string
  statusCode?: number
  retryable: boolean
  message: string
}

export type StatementParseOutcome =
  | { status: 'ready'; envelope: MultimodalParseEnvelope; preparedPdf?: Uint8Array }
  | { status: 'needs_password'; suggestedHint: string | null }
  | { status: 'parse_failed'; error: string; errorDetail?: ParseErrorDetail; preparedPdf?: Uint8Array }

const SANITIZED_NUMBER_WARNING = '部分金额字段由字符串清洗转换，请核对'
const DUPLICATE_CURRENCY_WARNING = '同币种金额存在多条候选，请核对'
const CLEAN_NUMBER_PATTERN = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/

export function parseCleanNumber(value: unknown): { value: number | undefined; sanitized: boolean } {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { value, sanitized: false } : { value: undefined, sanitized: false }
  }
  if (typeof value !== 'string') return { value: undefined, sanitized: false }
  const trimmed = value.trim()
  if (!trimmed || !CLEAN_NUMBER_PATTERN.test(trimmed)) return { value: undefined, sanitized: false }
  const parsed = Number(trimmed.replace(/,/g, ''))
  return Number.isFinite(parsed) ? { value: parsed, sanitized: true } : { value: undefined, sanitized: false }
}

const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
const asString = (value: unknown): string | undefined => typeof value === 'string' ? value.trim() || undefined : undefined
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/

function statement(value: unknown, envelopeKind: unknown): ParsedStatementItem | null {
  const row = asObject(value)
  if (!row || row.is_bill === false || (row.email_kind && row.email_kind !== 'statement')) return null
  let hasSanitizedNumber = false
  const readNumber = (raw: unknown): number | undefined => {
    const res = parseCleanNumber(raw)
    if (res.sanitized) hasSanitizedNumber = true
    return res.value
  }
  const currency = asString(row.currency)?.toUpperCase()
  const amount = readNumber(row.bill_amount)
  const confidence = readNumber(row.confidence)
  const month = asString(row.bill_month)
  const date = isExactDueDate(row.statement_date) ? row.statement_date.trim() : null
  const due = row.due_date_status === 'exact' && isExactDueDate(row.due_date) ? row.due_date.trim() : null
  const tail = asString(row.card_last4)
  const accountTail = asString(row.account_tail)
  const day = readNumber(row.statement_day)
  const currencyField = (value: unknown) => {
    const code = asString(value)?.toUpperCase()
    return code && /^[A-Z]{3}$/.test(code) ? code : undefined
  }
  const items: ParsedStatementItem['items'] = Array.isArray(row.items) ? row.items.slice(0, 500).flatMap(value => {
    const item = asObject(value)
    const description = asString(item?.description)
    const amount = readNumber(item?.amount)
    if (!description || amount === undefined) return []
    const kind = item?.item_type
    const item_type = kind === 'purchase' || kind === 'refund' || kind === 'fee' || kind === 'interest' ? kind : undefined
    return [{
      description, amount, item_type, currency: currencyField(item?.currency),
      transaction_date: isExactDueDate(item?.transaction_date) ? item.transaction_date.trim() : undefined,
    }]
  }) : undefined
  const subtotals = Array.isArray(row.card_subtotals) ? row.card_subtotals.slice(0, 100).flatMap(value => {
    const subtotal = asObject(value)
    const tail = asString(subtotal?.card_last4)
    const amount = readNumber(subtotal?.amount)
    return tail && /^\d{4,6}$/.test(tail) && amount !== undefined
      ? [{ card_last4: tail, amount, card_name: asString(subtotal?.card_name), currency: currencyField(subtotal?.currency) }]
      : []
  }) : undefined
  const formula = asObject(row.formula_breakdown)
  const formulaBreakdown = formula ? {
    previous_balance: readNumber(formula.previous_balance),
    previous_payment: readNumber(formula.previous_payment),
    new_charges: readNumber(formula.new_charges),
    adjustment: readNumber(formula.adjustment),
    interest: readNumber(formula.interest),
  } : undefined
  const baseWarnings = Array.isArray(row.warnings)
    ? row.warnings.filter((v): v is string => typeof v === 'string').slice(0, 20)
    : []
  const warnings = hasSanitizedNumber && !baseWarnings.includes(SANITIZED_NUMBER_WARNING)
    ? [...baseWarnings, SANITIZED_NUMBER_WARNING]
    : baseWarnings
  return {
    is_bill: true,
    email_kind: row.email_kind === 'statement' || envelopeKind === 'statement' ? 'statement' : undefined,
    bank_name: asString(row.bank_name),
    currency: currencyField(currency),
    card_last4: tail && /^\d{4,6}$/.test(tail) ? tail : null,
    account_tail: accountTail && /^\d{4,6}$/.test(accountTail) ? accountTail : null,
    bill_amount: amount,
    min_payment: readNumber(row.min_payment) ?? null,
    credit_limit: readNumber(row.credit_limit) ?? null,
    bill_month: month && monthPattern.test(month) ? month : date?.slice(0, 7),
    statement_date: date,
    due_date: due,
    due_date_status: due ? 'exact' : row.due_date_status === 'ambiguous_or_grace_only' ? row.due_date_status : 'missing',
    statement_day: day !== undefined && Number.isInteger(day) && day >= 1 && day <= 31 ? day : null,
    statement_scope: row.statement_scope === 'account_merged' || row.statement_scope === 'single_card'
      ? row.statement_scope : 'unknown',
    confidence: confidence !== undefined && confidence >= 0 && confidence <= 1 ? confidence : undefined,
    holder_hint: asString(row.holder_hint),
    warnings,
    items,
    card_subtotals: subtotals,
    formula_breakdown: formulaBreakdown,
  }
}

function applyDuplicateCurrencyWarnings(statements: ParsedStatementItem[]): ParsedStatementItem[] {
  // A duplicated output currency on the SAME card (and same billing month, if present) is ambiguous.
  // Never sum or auto-commit those amounts. Distinct cards (e.g. multi-card repayment list screenshots
  // in CNY) or distinct billing months are NOT duplicate-currency candidates.
  //
  // 另需注意：VLM 经常漏 bill_month。若同卡同币种的两条候选中只有一方缺月份，
  // 带月份的键会把它们拆成两组从而逃过告警——而这正是「同卡同币种多条不同金额」要拦截的歧义。
  // 因此同时维护一份不含月份的宽松键：仅当该组内确实有成员缺月份时才用宽松键告警，
  // 避免重新引入「同卡不同月份」的误报。
  const counts = new Map<string, number>()
  const looseCounts = new Map<string, number>()
  const looseMissingMonth = new Map<string, boolean>()
  const cardCurrencyKey = (item: ParsedStatementItem): string | null => {
    if (!item.currency) return null
    const bank = normalizeBankKey(item.bank_name)
    const tail = (item.card_last4 ?? '').trim()
    const month = (item.bill_month ?? '').trim()
    return `${bank}|${tail}|${item.currency}|${month}`
  }
  const looseKey = (item: ParsedStatementItem): string | null => {
    if (!item.currency) return null
    const bank = normalizeBankKey(item.bank_name)
    const tail = (item.card_last4 ?? '').trim()
    return `${bank}|${tail}|${item.currency}`
  }
  for (const item of statements) {
    const key = cardCurrencyKey(item)
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
    const loose = looseKey(item)
    if (loose) {
      looseCounts.set(loose, (looseCounts.get(loose) ?? 0) + 1)
      if (!(item.bill_month ?? '').trim()) looseMissingMonth.set(loose, true)
    }
  }
  return statements.map(item => {
    const key = cardCurrencyKey(item)
    const loose = looseKey(item)
    const ambiguous =
      (key !== null && (counts.get(key) ?? 0) > 1) ||
      (loose !== null && (looseCounts.get(loose) ?? 0) > 1 && looseMissingMonth.get(loose) === true)
    if (!ambiguous) return item
    const existing = item.warnings ?? []
    return existing.includes(DUPLICATE_CURRENCY_WARNING)
      ? item
      : { ...item, warnings: [...existing, DUPLICATE_CURRENCY_WARNING] }
  })
}

export function normalizeStatementEnvelope(
  value: unknown,
  options?: { skipDuplicateCurrencyCheck?: boolean },
): MultimodalParseEnvelope {
  const row = asObject(value)
  if (!row || typeof row.is_bill !== 'boolean') throw new Error('AI 账单响应格式无效')
  const kind = row.email_kind
  if (!row.is_bill || (kind !== undefined && kind !== null && kind !== 'statement')) {
    return {
      is_bill: false,
      email_kind: kind === 'autopay_scheduled' || kind === 'payment_reminder' ? kind : 'other',
      non_bill_reason: asString(row.non_bill_reason),
      statements: [],
    }
  }
  const entries = Array.isArray(row.statements) ? row.statements : [row]
  const statements = entries.map(entry => statement(entry, kind)).filter((value): value is ParsedStatementItem => value !== null)
  return {
    is_bill: true,
    email_kind: 'statement',
    statements: options?.skipDuplicateCurrencyCheck
      ? statements
      : applyDuplicateCurrencyWarnings(statements),
  }
}

function dataUrl(bytes: Uint8Array, mime: string): string {
  // Use a multiple of three so independently encoded chunks concatenate without padding.
  const parts: string[] = []
  for (let start = 0; start < bytes.length; start += 24_576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(start, start + 24_576))))
  }
  return `data:${mime};base64,${parts.join('')}`
}

export function sniffStatementImage(bytes: Uint8Array): string | null {
  const format = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x89 && format(1, 8) === 'PNG\r\n\x1a\n') return 'image/png'
  if (format(0, 4) === 'RIFF' && format(8, 12) === 'WEBP') return 'image/webp'
  if (format(0, 6) === 'GIF87a' || format(0, 6) === 'GIF89a') return 'image/gif'
  if (format(4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(format(8, 12))) return 'image/heic'
  return null
}

const PDF_BODY_SUMMARY_CHARS = 2_000

function buildEmailMetadataHeader(options: StatementParseOptions): string {
  const attachmentNames = (
    options.attachmentNames ??
    [options.pdf?.filename, ...(options.images ?? []).map(file => file.filename)]
  ).filter((name): name is string => Boolean(name && name.trim()))

  const lines: string[] = []
  if (options.fromEmail?.trim()) lines.push(`From: ${options.fromEmail.trim()}`)
  if (options.subject?.trim()) lines.push(`Subject: ${options.subject.trim()}`)
  if (options.date?.trim()) lines.push(`Date: ${options.date.trim()}`)
  if (attachmentNames.length) lines.push(`Attachments: ${attachmentNames.join(', ')}`)
  return lines.length ? `[Email Metadata]\n${lines.join('\n')}` : ''
}

function buildBodySummary(text?: string | null): string {
  const trimmed = text?.trim()
  if (!trimmed) return ''
  return windowBodyText(trimmed, PDF_BODY_SUMMARY_CHARS)
}

function buildPromptIntro(instruction: string, metadata: string, bodySummary: string): string {
  return [instruction, metadata, bodySummary ? `[Email Body Summary]\n${bodySummary}` : '']
    .filter(Boolean)
    .join('\n\n')
}

/**
 * 读取用户持卡银行名（用于给 VLM 的提示词）。
 *
 * 默认吞掉查询异常返回空数组（提示词层面缺失不致命）；
 * 需要区分「用户确实没有持卡银行」与「查询瞬时失败」的调用方（如 Gmail 批量同步的惰性缓存）
 * 传入 `{ throwOnError: true }`，自行决定重试或降级。
 */
export async function loadUserBankNames(
  db: D1Database,
  userId: string,
  options?: { throwOnError?: boolean },
): Promise<string[]> {
  if (!userId) return []
  try {
    // W1 统一口径：managed_by ∪ active holder_shares，不再认 auth_user_id / admin created_by
    const scope = await buildHolderScopeSql('h', userId, db)
    const rows = await db.prepare(
      `SELECT DISTINCT COALESCE(NULLIF(trim(b.name), ''), trim(p.bank_name)) AS bank_name
       FROM credit_cards c
       JOIN card_products p ON p.id = c.card_product_id
       JOIN card_holders h ON h.id = c.holder_id
       LEFT JOIN banks b ON b.id = p.bank_id
       WHERE ${scope.sql}
         AND c.status != 'cancelled'
         AND c.card_type = 'credit'
         AND trim(COALESCE(b.name, p.bank_name, '')) <> ''
       ORDER BY bank_name ASC
       LIMIT 50`,
    ).bind(...scope.params).all<{ bank_name: string }>()
    return [...new Set((rows.results || []).map(row => row.bank_name.trim()).filter(Boolean))]
  } catch (error) {
    if (options?.throwOnError) throw error
    return []
  }
}

function parseStatementText(
  options: StatementParseOptions,
  text: string,
  systemPrompt: string,
  extra?: { bodySummary?: string; isPdfText?: boolean },
): Promise<unknown> | unknown {
  const deterministic = runDeterministicParsers({
    fromEmail: options.fromEmail,
    subject: options.subject,
    date: options.date,
    text,
  })
  if (deterministic.matched && deterministic.envelope) {
    return deterministic.envelope
  }
  const metadata = buildEmailMetadataHeader(options)
  const parts: string[] = []
  if (metadata) parts.push(metadata)
  if (extra?.bodySummary) parts.push(`[Email Body Summary]\n${extra.bodySummary}`)
  if (extra?.isPdfText) {
    parts.push(`[PDF Content]\n${text}`)
  } else if (metadata || extra?.bodySummary) {
    parts.push(`[Email Body]\n${text}`)
  } else {
    parts.push(text)
  }
  return requestBillJson(options.config, systemPrompt, parts.join('\n\n'), {
    jsonSchema: MULTIMODAL_STATEMENT_SCHEMA,
  })
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

async function resizeStatementImage(file: StatementFile, binding: Pick<ImagesBinding, 'input'>): Promise<StatementFile> {
  const output = await binding.input(bytesToStream(file.bytes)).transform({ width: 2048, fit: 'scale-down' })
    .output({ format: 'image/jpeg', quality: 85 })
  return { ...file, bytes: new Uint8Array(await output.response().arrayBuffer()), contentType: 'image/jpeg' }
}

async function probeImageDimensions(
  file: StatementFile,
  binding?: Pick<ImagesBinding, 'input'> & Partial<Pick<ImagesBinding, 'info'>>,
): Promise<ImageDimensions | null> {
  const parsed = readImageDimensions(file.bytes)
  if (parsed) return parsed
  if (!binding?.info) return null
  try {
    const info = await binding.info(bytesToStream(file.bytes))
    if ('width' in info && 'height' in info && typeof info.width === 'number' && typeof info.height === 'number') {
      return { width: info.width, height: info.height }
    }
  } catch {
    // 忽略探测异常，回退普通单图解析
  }
  return null
}

async function prepareStatementImageTiles(
  file: StatementFile,
  binding?: Pick<ImagesBinding, 'input'> & Partial<Pick<ImagesBinding, 'info'>>,
): Promise<{ tiles: StatementFile[]; sliced: boolean }> {
  const mime = sniffStatementImage(file.bytes)
  if (!mime) return { tiles: [file], sliced: false }

  const dims = await probeImageDimensions(file, binding)
  const slices = dims ? computeLongScreenshotSlices(dims.width, dims.height) : []

  if (slices.length > 1 && binding) {
    try {
      const tiles: StatementFile[] = []
      for (const slice of slices) {
        const output = await binding
          .input(bytesToStream(file.bytes))
          .transform({
            trim: { top: slice.top, bottom: slice.bottom, left: 0, right: 0 },
            width: 1536,
            fit: 'scale-down',
          })
          .output({ format: 'image/jpeg', quality: 85 })
        const bytes = new Uint8Array(await output.response().arrayBuffer())
        tiles.push({
          bytes,
          contentType: 'image/jpeg',
          filename: file.filename
            ? `${file.filename}#slice-${slice.index + 1}-of-${slices.length}`
            : `slice-${slice.index + 1}-of-${slices.length}.jpg`,
        })
      }
      if (tiles.length > 0) {
        return { tiles, sliced: true }
      }
    } catch {
      // 切片失败时退回普通单图路径，不阻断导入
    }
  }

  const single = binding && (mime === 'image/heic' || file.bytes.length > 4 * 1024 * 1024)
    ? await resizeStatementImage(file, binding).catch(() => file)
    : file
  return { tiles: [single], sliced: false }
}

export async function parseMultimodalStatement(options: StatementParseOptions): Promise<StatementParseOutcome> {
  let preparedPdf: Uint8Array | undefined
  try {
    const bankNames = options.bankNames !== undefined
      ? [...new Set(options.bankNames.map(name => name.trim()).filter(Boolean))]
      : options.db
        ? await loadUserBankNames(options.db, options.userId)
        : []
    const systemPrompt = buildMultimodalSystemPrompt({ bankNames })
    let parsed: unknown
    if (options.pdf) {
      if (options.images?.length || !hasPdfHeader(options.pdf.bytes)) {
        return { status: 'parse_failed', error: 'PDF 附件格式无效' }
      }
      const pdf = await prepareStatementPdf(options.pdf.bytes, options)
      if (pdf.status !== 'ready') return pdf
      preparedPdf = pdf.bytes
      const metadata = buildEmailMetadataHeader(options)
      const bodySummary = buildBodySummary(options.text)
      if (pdf.text) {
        parsed = await parseStatementText(options, pdf.text, systemPrompt, { bodySummary, isPdfText: true })
      } else if (pdf.visionBytes) {
        const promptText = buildPromptIntro('解析这份信用卡月结单。', metadata, bodySummary)
        parsed = await requestBillJson(options.config, systemPrompt, [
          { type: 'text', text: promptText },
          {
            type: 'file',
            file: {
              filename: options.pdf.filename?.trim() || 'statement.pdf',
              file_data: dataUrl(pdf.visionBytes, 'application/pdf'),
            },
          },
        ], { jsonSchema: MULTIMODAL_STATEMENT_SCHEMA })
      }
    } else if (options.images?.length) {
      if (options.images.length > 3 || options.images.some(file => file.bytes.length > MAX_ATTACHMENT_BYTES) ||
          options.images.reduce((size, file) => size + file.bytes.length, 0) > MAX_TOTAL_ATTACHMENT_BYTES) {
        return { status: 'parse_failed', error: '图片数量或大小超出上限' }
      }
      const metadata = buildEmailMetadataHeader(options)
      const bodySummary = buildBodySummary(options.text)
      const referenceDateBlock = options.date?.trim()
        ? `[Reference Date]\n${options.date.trim().slice(0, 10)}`
        : ''

      const preparedTiles: Array<{ url: string }> = []
      let hasLongScreenshot = false
      for (const input of options.images) {
        const prepared = await prepareStatementImageTiles(input, options.imagesBinding)
        if (prepared.sliced) hasLongScreenshot = true
        for (const tile of prepared.tiles) {
          const mime = sniffStatementImage(tile.bytes)
          if (!mime || mime === 'image/heic' || tile.bytes.length > MAX_ATTACHMENT_BYTES) {
            return { status: 'parse_failed', error: '图片格式无效或暂不支持' }
          }
          preparedTiles.push({ url: dataUrl(tile.bytes, mime) })
        }
      }

      const baseInstruction = hasLongScreenshot
        ? `解析这张长截图的重叠纵向分片（共 ${preparedTiles.length} 片，按从上到下顺序排列）。若为云闪付/支付宝/微信信用卡还款账单列表页，请提取每张已出账单卡片并去除分片交界处的重复卡片。`
        : '解析这些账单截图。若为云闪付/支付宝/微信信用卡还款账单列表页，请提取每张已出账单卡片。'

      if (preparedTiles.length <= MAX_SLICES_PER_VLM_CALL) {
        const promptText = [
          buildPromptIntro(baseInstruction, metadata, bodySummary),
          referenceDateBlock,
        ].filter(Boolean).join('\n\n')
        const content: Exclude<BillAiContent, string> = [
          { type: 'text', text: promptText },
          ...preparedTiles.map(tile => ({
            type: 'image_url' as const,
            image_url: { url: tile.url, detail: 'high' as const },
          })),
        ]
        parsed = await requestBillJson(options.config, systemPrompt, content, {
          jsonSchema: MULTIMODAL_STATEMENT_SCHEMA,
        })
      } else {
        // 超长截图（>4 片）分批送入 VLM，避免单次输出过长被截断或超时，最后合并去重。
        const batchEnvelopes: MultimodalParseEnvelope[] = []
        const totalBatches = Math.ceil(preparedTiles.length / MAX_SLICES_PER_VLM_CALL)
        for (let b = 0; b < totalBatches; b++) {
          const start = b * MAX_SLICES_PER_VLM_CALL
          const batchTiles = preparedTiles.slice(start, start + MAX_SLICES_PER_VLM_CALL)
          const batchInstruction =
            `解析这张长截图的第 ${start + 1}–${start + batchTiles.length} 片（共 ${preparedTiles.length} 片，按从上到下顺序排列，相邻分片含重叠区）。` +
            '请提取本批次分片中清晰可见的每张已出账单信用卡，并去除本批次重叠处的重复项。'
          const promptText = [
            buildPromptIntro(batchInstruction, metadata, bodySummary),
            referenceDateBlock,
          ].filter(Boolean).join('\n\n')
          const content: Exclude<BillAiContent, string> = [
            { type: 'text', text: promptText },
            ...batchTiles.map(tile => ({
              type: 'image_url' as const,
              image_url: { url: tile.url, detail: 'high' as const },
            })),
          ]
          const rawBatch = await requestBillJson(options.config, systemPrompt, content, {
            jsonSchema: MULTIMODAL_STATEMENT_SCHEMA,
          })
          batchEnvelopes.push(normalizeStatementEnvelope(rawBatch, { skipDuplicateCurrencyCheck: true }))
        }
        const mergedStatements = applyDuplicateCurrencyWarnings(
          deduplicateStatements(
            batchEnvelopes.flatMap(env => (env.is_bill ? env.statements : [])),
          ),
        )
        if (mergedStatements.length === 0) {
          const firstNonBill = batchEnvelopes.find(env => !env.is_bill)
          return {
            status: 'ready',
            envelope: {
              is_bill: false,
              email_kind: firstNonBill?.email_kind ?? 'other',
              non_bill_reason: firstNonBill?.non_bill_reason ?? '未识别到可入账的账单要素',
              statements: [],
            },
            preparedPdf,
          }
        }
        return {
          status: 'ready',
          envelope: {
            is_bill: true,
            email_kind: 'statement',
            statements: mergedStatements,
          },
          preparedPdf,
        }
      }
      const needsDedup = hasLongScreenshot || preparedTiles.length > 1
      const normalized = normalizeStatementEnvelope(parsed, { skipDuplicateCurrencyCheck: needsDedup })
      const finalEnvelope: MultimodalParseEnvelope =
        normalized.is_bill && needsDedup
          ? {
              ...normalized,
              statements: applyDuplicateCurrencyWarnings(deduplicateStatements(normalized.statements)),
            }
          : normalized
      if (finalEnvelope.is_bill && !finalEnvelope.statements.length) {
        return { status: 'parse_failed', error: '解析未返回账单字段', preparedPdf }
      }
      return { status: 'ready', envelope: finalEnvelope, preparedPdf }
    } else if (options.text?.trim()) {
      parsed = await parseStatementText(options, windowBodyText(options.text, MAX_BODY_CHARS), systemPrompt)
    } else {
      return { status: 'parse_failed', error: '未找到可解析的账单内容' }
    }
    const envelope = normalizeStatementEnvelope(parsed)
    if (envelope.is_bill && !envelope.statements.length) {
      return { status: 'parse_failed', error: '解析未返回账单字段', preparedPdf }
    }
    return { status: 'ready', envelope, preparedPdf }
  } catch (err) {
    if (err instanceof AiServiceError) {
      return {
        status: 'parse_failed',
        error: err.message,
        errorDetail: {
          kind: err.isInfra ? 'infra' : 'content',
          code: err.kind,
          statusCode: err.statusCode,
          retryable: err.retryable,
          message: err.message,
        },
        preparedPdf,
      }
    }
    const message = err instanceof Error && err.message ? err.message.slice(0, 240) : '账单内容无法解析'
    return {
      status: 'parse_failed',
      error: message,
      errorDetail: {
        kind: 'content',
        code: 'invalid_response',
        retryable: false,
        message,
      },
      preparedPdf,
    }
  }
}
