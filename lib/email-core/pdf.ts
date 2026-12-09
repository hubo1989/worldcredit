import { decryptPDF as unlockSupportedPdf, isEncrypted } from '@pdfsmaller/pdf-decrypt'
import { PDFDocument } from 'pdf-lib'
import { getDocumentProxy } from './unpdf-runtime.mjs'
import { MAX_ATTACHMENT_BYTES } from './mime'
import { decryptVaultPassword } from './vault-crypto'
import { decryptLegacyPdf } from './pdf-legacy'

const MAX_TEXT = 16_000
const VISION_THRESHOLD = 4 * 1024 * 1024
const MAX_VAULT_RULES = 8

interface PdfOptions {
  db?: D1Database
  userId: string
  secret?: string
  adhocPassword?: string | null
  holderId?: string | null
  bankId?: string | null
  context?: string
}

interface VaultRule {
  id: string
  password_ciphertext: string
  hint: string | null
}

export type PdfDecryptResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: 'wrong_password' | 'unsupported' }

export type PreparedStatementPdf =
  | { status: 'ready'; bytes: Uint8Array; text: string | null; visionBytes: Uint8Array | null }
  | { status: 'needs_password'; suggestedHint: string | null }
  | { status: 'parse_failed'; error: string }

export function hasPdfHeader(bytes: Uint8Array): boolean {
  return bytes[0] === 37 && bytes[1] === 80 && bytes[2] === 68 && bytes[3] === 70 && bytes[4] === 45
}

async function readEncryption(bytes: Uint8Array): Promise<boolean> {
  try {
    return (await isEncrypted(bytes)).encrypted
  } catch {
    // The dependency's probe also validates the encryption revision.
    return (await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })).isEncrypted
  }
}

/** Public adapter for the API unlock action. Library errors are never returned to callers. */
export async function decryptPDF(bytes: Uint8Array, password: string): Promise<PdfDecryptResult> {
  if (!hasPdfHeader(bytes) || bytes.length > MAX_ATTACHMENT_BYTES) return { ok: false, reason: 'unsupported' }
  try {
    if (!(await readEncryption(bytes))) return { ok: true, bytes }
    return await unlockEncryptedPdf(bytes, password)
  } catch {
    return { ok: false, reason: 'unsupported' }
  }
}

async function unlockEncryptedPdf(bytes: Uint8Array, password: string): Promise<PdfDecryptResult> {
  try {
    return { ok: true, bytes: await unlockSupportedPdf(bytes, password) }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Incorrect password')) {
      return { ok: false, reason: 'wrong_password' }
    }
    return decryptLegacyPdf(bytes, password)
  }
}

function loadVaultRules(db: D1Database, options: PdfOptions): Promise<D1Result<VaultRule>> {
  return db.prepare(
    `WITH owned_rules AS (
       SELECT id, password_ciphertext, hint, holder_id, bank_id, bank_keyword, last_used_at, use_count, created_at
       FROM statement_password_vault
       WHERE user_id = ? AND (holder_id = ? OR holder_id IS NULL)
     ), ranked AS (
       SELECT *, CASE
         WHEN (bank_id = ? OR (trim(COALESCE(bank_keyword, '')) <> ''
           AND instr(?, lower(trim(bank_keyword))) > 0)) THEN CASE WHEN holder_id IS NULL THEN 3 ELSE 1 END
         WHEN bank_id IS NULL AND trim(COALESCE(bank_keyword, '')) = '' THEN CASE WHEN holder_id IS NULL THEN 4 ELSE 2 END
         ELSE 5 END AS priority
       FROM owned_rules
     )
     SELECT id, password_ciphertext, hint FROM ranked WHERE priority < 5
     ORDER BY priority, last_used_at DESC, use_count DESC, created_at ASC, id ASC LIMIT ?`,
  ).bind(options.userId, options.holderId ?? null, options.bankId ?? null,
    (options.context ?? '').toLowerCase(), MAX_VAULT_RULES).all<VaultRule>()
}

const PASSWORD_RULE_MENTION_RE = /(?:密码|password|passcode|pin|解锁|开启|打开)/i
const PASSWORD_RULE_DETAIL_RE = /(?:身份证|证件|出生|生日|年月|手机|卡号|尾号|后\s*[0-9一二三四五六七八九十两]+\s*位|\b\d+\s*digits?\b|\blast\s+\d+\b|\bbirth|\bdob\b|\bid\s*(?:number|card)\b|yyyymmdd|yymmdd|ddmmyy|ddmmyyyy|mmddyy|格式|规则|组成)/i

export function extractPasswordHint(context: string): string | null {
  if (!context) return null
  const segments = context.split(/[\r\n。；;!?！？]+/)
  for (const raw of segments) {
    const line = raw.replace(/\s+/g, ' ').trim()
    if (!line || line.length > 160) continue
    if (PASSWORD_RULE_MENTION_RE.test(line) && PASSWORD_RULE_DETAIL_RE.test(line)) {
      return line.length > 120 ? `${line.slice(0, 117)}...` : line
    }
  }
  return null
}

function defaultPasswordHint(context: string): string | null {
  const extracted = extractPasswordHint(context)
  if (extracted) return extracted
  return /建设银行|\bccb\b|汇丰|\bhsbc\b|中银|中国银行|\bboc\b/i.test(context)
    ? '请查看银行邮件中的月结单密码说明'
    : null
}

async function unlockWithVault(bytes: Uint8Array, options: PdfOptions): Promise<
  { status: 'unlocked'; bytes: Uint8Array } | Exclude<PreparedStatementPdf, { status: 'ready' }>
> {
  const { db, secret } = options
  const attempted = new Set<string>()
  if (options.adhocPassword) {
    attempted.add(options.adhocPassword)
    const result = await unlockEncryptedPdf(bytes, options.adhocPassword)
    if (result.ok) return { status: 'unlocked', bytes: result.bytes }
    if (result.reason === 'unsupported') return { status: 'parse_failed', error: '暂不支持此 PDF 的加密方式' }
  }
  if (!db || !secret) return { status: 'needs_password', suggestedHint: defaultPasswordHint(options.context ?? '') }
  const { results: rules } = await loadVaultRules(db, options)
  for (const rule of rules) {
    let password: string
    try {
      password = await decryptVaultPassword(rule.password_ciphertext, secret, options.userId)
    } catch {
      continue
    }
    if (attempted.has(password)) continue
    attempted.add(password)
    const result = await unlockEncryptedPdf(bytes, password)
    if (!result.ok) {
      if (result.reason === 'unsupported') return { status: 'parse_failed', error: '暂不支持此 PDF 的加密方式' }
      continue
    }
    try {
      await db.prepare(
        `UPDATE statement_password_vault SET use_count = use_count + 1,
         last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ? AND user_id = ?`,
      ).bind(rule.id, options.userId).run()
    } catch {
      console.warn('[statement-pdf] Failed to update password rule usage')
    }
    return { status: 'unlocked', bytes: result.bytes }
  }
  return {
    status: 'needs_password',
    suggestedHint: rules.find(rule => rule.hint)?.hint ?? defaultPasswordHint(options.context ?? ''),
  }
}

const PDF_STATEMENT_KEYWORD_RE = /(?:应还|还款|账单|月结单|结单|额度|最低|本期|上期|交易|消费|卡号|尾号|statement|balance|payment|due|minimum|credit\s*limit|amount\s*due|total\s*due|account\s*(?:ending|number|summary)|card\s*(?:ending|number))/i
const PDF_AMOUNT_OR_CURRENCY_RE = /(?:\b(?:USD|CNY|RMB|HKD|EUR|GBP|JPY|AUD|SGD|CAD|TWD)\b|[¥￥$€£]|(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})/i
const PDF_DATE_RE = /(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,?\s*\d{4})?)/i

export function isExtractedPdfTextUsable(text: string): boolean {
  // PDF text can mix ordinary whitespace, control characters and unmapped glyphs.
  const compact = text.replace(/\s/g, '')
  const bad = [...compact].filter(char => {
    const code = char.charCodeAt(0)
    return code === 0xfffd || code < 32 || (code >= 127 && code < 160) || (code >= 0xe000 && code <= 0xf8ff)
  }).length
  if (compact.length < 80 || bad / compact.length >= 0.1 || !/\d/.test(compact)) return false
  // Scanned PDFs with only headers/footers/hotlines must fall back to Vision.
  return PDF_STATEMENT_KEYWORD_RE.test(text) && (PDF_AMOUNT_OR_CURRENCY_RE.test(text) || PDF_DATE_RE.test(text))
}

interface PositionedPdfItem {
  str: string
  x: number
  y: number
  width: number
  height: number
}

export function reconstructPdfPageText(items: ReadonlyArray<unknown>): string {
  const positioned: PositionedPdfItem[] = []
  let hasTransform = false
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || !('str' in raw)) continue
    const item = raw as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown }
    if (typeof item.str !== 'string') continue
    const tr = item.transform
    if (Array.isArray(tr) && tr.length >= 6 && Number.isFinite(tr[4]) && Number.isFinite(tr[5])) {
      hasTransform = true
      const trimmed = item.str.trim()
      if (!trimmed) continue
      const width = typeof item.width === 'number' && Number.isFinite(item.width) && item.width >= 0 ? item.width : 0
      const rawHeight = typeof item.height === 'number' && Number.isFinite(item.height) && item.height > 0
        ? item.height
        : Math.abs(Number(tr[3]) || Number(tr[0]) || 10)
      positioned.push({ str: trimmed, x: tr[4], y: tr[5], width, height: rawHeight })
    }
  }
  if (!hasTransform) {
    return items.map(item => {
      if (!item || typeof item !== 'object' || !('str' in item)) return ''
      const row = item as { str: string; hasEOL?: boolean }
      return row.str + (row.hasEOL ? '\n' : ' ')
    }).join('').trim()
  }
  if (!positioned.length) return ''

  positioned.sort((a, b) => (b.y - a.y) || (a.x - b.x))
  const lines: Array<{ anchorY: number; height: number; items: PositionedPdfItem[] }> = []
  for (const item of positioned) {
    const last = lines[lines.length - 1]
    const yTol = last ? Math.max(2, Math.min(last.height * 0.45, 5)) : 0
    if (last && Math.abs(item.y - last.anchorY) <= yTol) {
      last.items.push(item)
    } else {
      lines.push({ anchorY: item.y, height: item.height, items: [item] })
    }
  }

  return lines.map(line => {
    line.items.sort((a, b) => a.x - b.x)
    let out = line.items[0].str
    for (let i = 1; i < line.items.length; i++) {
      const prev = line.items[i - 1]
      const curr = line.items[i]
      const fontSize = Math.max(6, Math.min(prev.height || curr.height || 10, 36))
      const prevWidth = prev.width > 0 ? prev.width : prev.str.length * fontSize * 0.5
      const gap = curr.x - (prev.x + prevWidth)
      const colThreshold = Math.max(10, fontSize * 1.4)
      const spaceThreshold = fontSize * 0.15
      if (gap >= colThreshold) {
        out += ` | ${curr.str}`
      } else if (gap > spaceThreshold) {
        out += ` ${curr.str}`
      } else {
        out += curr.str
      }
    }
    return out
  }).join('\n').trim()
}

async function extractPdfPages(bytes: Uint8Array): Promise<{ text: string; pageCount: number }> {
  // PDF.js can transfer ownership of its input buffer.
  const doc = await getDocumentProxy(bytes.slice(), { useSystemFonts: false, disableFontFace: true })
  try {
    const chunks: string[] = []
    const firstPages = Array.from({ length: Math.min(doc.numPages, 6) }, (_, index) => index + 1)
    if (doc.numPages > 6) firstPages.push(doc.numPages)
    const firstPageBudget = doc.numPages > 6 ? Math.floor(MAX_TEXT * 0.8) : MAX_TEXT
    let length = 0
    for (const number of firstPages) {
      const budget = number > 6 ? MAX_TEXT - length : firstPageBudget - length
      if (budget <= 1) continue
      const page = await doc.getPage(number)
      try {
        const content = await page.getTextContent()
        const text = reconstructPdfPageText(content.items).slice(0, budget - 1)
        chunks.push(text)
        length += text.length + 1
      } finally {
        page.cleanup()
      }
    }
    return { text: chunks.join('\n'), pageCount: doc.numPages }
  } finally {
    await doc.loadingTask.destroy()
  }
}

async function visionPdf(bytes: Uint8Array, pageCount?: number): Promise<Uint8Array> {
  if (bytes.length <= VISION_THRESHOLD || (pageCount !== undefined && pageCount <= 5)) return bytes
  const source = await PDFDocument.load(bytes, { updateMetadata: false })
  if (source.getPageCount() <= 5) return bytes
  const target = await PDFDocument.create()
  const pages = await target.copyPages(source, [0, 1, 2, 3, source.getPageCount() - 1])
  for (const page of pages) target.addPage(page)
  return target.save()
}

export async function prepareStatementPdf(input: Uint8Array, options: PdfOptions): Promise<PreparedStatementPdf> {
  if (!hasPdfHeader(input) || input.length > MAX_ATTACHMENT_BYTES) {
    return { status: 'parse_failed', error: 'PDF 格式无效或超过大小上限' }
  }
  try {
    let bytes = input
    if (await readEncryption(input)) {
      const result = await unlockWithVault(input, options)
      if (result.status !== 'unlocked') return result
      bytes = result.bytes
    }
    const extracted = await extractPdfPages(bytes).catch(() => null)
    if (extracted && isExtractedPdfTextUsable(extracted.text)) {
      return { status: 'ready', bytes, text: extracted.text, visionBytes: null }
    }
    return { status: 'ready', bytes, text: null, visionBytes: await visionPdf(bytes, extracted?.pageCount) }
  } catch {
    return { status: 'parse_failed', error: '无法读取 PDF 账单' }
  }
}
