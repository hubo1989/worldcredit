import { loadAiConfig } from './ai'
import { hasUserAiConsentStrict } from '../ai-consent.server'
import {
  extractNestedBillMessages, loadHolderScope, resolveBillAttribution, syncBillingDayFromBill,
  syncCreditLimitFromBill, upsertBillForCard, type BillAttributionInput, type HolderScope,
} from './bills'
import { isExactDueDate } from './due-date'
import { extractNameFromBody, isEmlAttachment } from './holders'
import { MISSING_TAIL_MERGE_WARNING } from './long-screenshot'
import { decodeMimeHeaderValue, extractHeaderDisplayName, MAX_ATTACHMENT_BYTES } from './mime'
import { loadUserBankNames, normalizeStatementEnvelope, parseMultimodalStatement, sniffStatementImage, type StatementParseOutcome } from './multimodal'
import { detectPreLlmNoise } from './noise-filter'
import { hasPdfHeader } from './pdf'
import { loadCardBaseline, validateParsedStatement } from './post-validation'
import { loadUserEmailRules, matchIgnoreRule, recordRuleHit, type UserEmailRuleRow } from './rules'
import type { AttributionResolution, BillParseResult, NestedBillMessage, ParsedRawMessage, ParsedStatementItem, RawAttachment } from './types'

export interface EmailIngestOptions {
  db: D1Database
  userId: string
  top: ParsedRawMessage
  bucket?: R2Bucket | null
  imagesBinding?: Pick<ImagesBinding, 'input'>
  secret?: string
  /** Stable for retries of one delivery. Scope is further constrained by userId. */
  deliveryId: string
  connection?: {
    id: string
    email: string
    label: string | null
    defaultHolderId: string | null
    attributionMode: BillAttributionInput['attributionMode']
  }
  /** 预加载的用户持卡银行名列表（批量同步多封邮件时由上层一次性传入，避免 N+1 查询）。 */
  bankNames?: string[]
  parseText?: (text: string) => Promise<BillParseResult>
}

export interface EmailIngestResult {
  billIds: string[]
  draftIds: string[]
  nestedCount: number
  billingDayChanged: boolean
  confidence: number | null
  reason: string | null
  infraFailure?: {
    message: string
    code: string
    statusCode?: number
    retryable: boolean
  } | null
}

const MIN_INLINE_IMAGE_BYTES = 15 * 1024
const MAX_INLINE_IMAGES = 3

function bodyHasStatementNumbers(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return /(?:应还|还款|最低|本期|余额|total|balance|amount|due)[^\d\n]{0,12}\d/i.test(trimmed) ||
    /(?:\b(?:USD|CNY|RMB|HKD|EUR|GBP|JPY|AUD|SGD|CAD|TWD)\b|[¥￥$€£])\s*\d/i.test(trimmed) ||
    /\d{1,3}(?:,\d{3})*(?:\.\d{2})/.test(trimmed)
}

export function binaries(attachments: RawAttachment[], bodyText = ''): RawAttachment[] {
  const pdfs = attachments.filter(file => hasPdfHeader(file.bytes) ||
    (file.contentType === 'application/pdf' && !isEmlAttachment(file)))
  const explicitImages = attachments.filter(file => sniffStatementImage(file.bytes) &&
    (file.disposition === 'attachment' || (file.disposition !== 'inline' && !file.contentId)))
  if (pdfs.length || explicitImages.length || bodyHasStatementNumbers(bodyText)) {
    return [...pdfs, ...explicitImages]
  }
  const inlineImages = attachments.filter(file =>
    Boolean(sniffStatementImage(file.bytes)) &&
    (file.disposition === 'inline' || Boolean(file.contentId)) &&
    file.bytes.length >= MIN_INLINE_IMAGE_BYTES &&
    file.bytes.length <= MAX_ATTACHMENT_BYTES,
  )
  if (inlineImages.length <= MAX_INLINE_IMAGES) return inlineImages
  // Keep the 3 largest inline images in their original order so decorative banners don't overflow Vision limits.
  const topThree = new Set(
    [...inlineImages]
      .sort((a, b) => b.bytes.length - a.bytes.length)
      .slice(0, MAX_INLINE_IMAGES),
  )
  return inlineImages.filter(file => topThree.has(file))
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

async function identity(...values: Array<string | number>): Promise<string> {
  return sha256(new TextEncoder().encode(JSON.stringify(values)))
}

function safeName(filename: string): string {
  return filename.replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(-120) || 'statement'
}

interface StorageContext {
  base: EmailIngestOptions
  groupKey: string
  recordId: string
  recordType: 'draft' | 'bill'
  files: RawAttachment[]
  preparedPdf?: Uint8Array
}

async function prepareAttachments(context: StorageContext): Promise<{
  ids: string[]; originalHash: string | null; inserts: D1PreparedStatement[]
}> {
  const { base, groupKey, recordId, recordType, files, preparedPdf } = context
  const ids: string[] = []
  const inserts: D1PreparedStatement[] = []
  let originalHash: string | null = null
  for (const [index, file] of files.entries()) {
    const hash = await sha256(file.bytes)
    originalHash ??= hash
    if (!base.bucket) continue
    const id = 'mail_file_' + await identity(groupKey, recordType, recordId, index, hash)
    const bytes = preparedPdf && hasPdfHeader(file.bytes) ? preparedPdf : file.bytes
    const finalHash = bytes === file.bytes ? hash : await sha256(bytes)
    const alreadyStored = await base.db
      .prepare(
        'SELECT id FROM record_attachments WHERE id = ? OR (record_type = ? AND record_id = ? AND sha256 = ?) LIMIT 1',
      )
      .bind(id, recordType, recordId, finalHash)
      .first<{ id: string }>()
    if (alreadyStored) {
      ids.push(alreadyStored.id)
      continue
    }
    ids.push(id)
    const mime = hasPdfHeader(file.bytes) ? 'application/pdf' : sniffStatementImage(file.bytes) ?? 'application/octet-stream'
    const prefix = recordType === 'draft' ? `draft-files/${base.userId}/${recordId}` : `bill/${recordId}`
    const key = `${prefix}/${id}-${safeName(file.filename)}`
    await base.bucket.put(key, bytes as Uint8Array<ArrayBuffer>, { httpMetadata: { contentType: mime } })
    inserts.push(base.db.prepare(
      `INSERT INTO record_attachments (id, record_type, record_id, bucket, storage_path, file_name, file_type,
        file_size, uploaded_by, sha256) VALUES (?, ?, ?, 'record-attachments', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(id, recordType, recordId, key, file.filename || 'statement', mime, bytes.length, base.userId,
      finalHash))
  }
  return { ids, originalHash, inserts }
}

interface DraftInput {
  base: EmailIngestOptions
  groupKey: string
  text: string
  fromEmail?: string | null
  emailSubject?: string | null
  files: RawAttachment[]
  entries: Array<{ statement?: ParsedStatementItem; attribution?: AttributionResolution; reason: string }>
  outcome: StatementParseOutcome
}

async function parkEmailDrafts(input: DraftInput): Promise<string[]> {
  const { base, groupKey, text, fromEmail, emailSubject, files, entries, outcome } = input
  const ids = entries.map((_, index) => `draft_mail_${groupKey}_${index}`)
  const first = await base.db.prepare('SELECT id FROM bill_import_drafts WHERE id = ?').bind(ids[0]).first()
  if (first) return ids
  const filesToStore = await prepareAttachments({
    base, groupKey, recordId: ids[0], recordType: 'draft', files,
    preparedPdf: outcome.status === 'needs_password' ? undefined : outcome.preparedPdf,
  })
  const statements = entries.map(({ statement, attribution, reason }, index) => {
    const payload = {
      ...statement,
      ...(fromEmail ? { from_email: fromEmail } : {}),
      ...(emailSubject ? { email_subject: emailSubject } : {}),
      warnings: [...new Set([...(statement?.warnings ?? []), reason])],
      candidate_card_ids: attribution?.candidateCardIds ?? [],
      attachment_ids: filesToStore.ids,
    }
    return base.db.prepare(
      `INSERT INTO bill_import_drafts (
         id, created_by, card_id, matched_account_id, source_type, raw_text, file_ref, parsed_payload, confidence,
         parse_status, holder_id, attribution_source, attribution_trusted, source_connection_id, source_label,
         batch_id, file_sha256, password_hint, error_message, updated_at
       ) VALUES (?, ?, ?, ?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ids[index], base.userId, attribution?.cardId ?? null, attribution?.accountId ?? null,
      text.slice(0, 2000) || null, filesToStore.ids[0] ?? null, JSON.stringify(payload), statement?.confidence ?? null,
      outcome.status, attribution?.holderId ?? null, attribution?.source ?? 'unknown', attribution?.trusted ? 1 : 0,
      base.connection?.id ?? null, base.connection?.label ?? base.connection?.email ?? '邮件转发',
      entries.length > 1 ? groupKey : null, filesToStore.originalHash,
      outcome.status === 'needs_password' ? outcome.suggestedHint : null,
      outcome.status === 'parse_failed' ? outcome.error : null)
  })
  if (outcome.status === 'needs_password') {
    statements.push(base.db.prepare(
      `INSERT INTO notification_history (id, user_id, notification_key, category, title, body, target_url, status)
       VALUES (?, ?, ?, 'system', '账单附件需要密码', '请在草稿箱解锁银行月结单。', ?, 'sent')
       ON CONFLICT(user_id, notification_key) DO NOTHING`,
    ).bind(crypto.randomUUID(), base.userId, `statement_password:${ids[0]}`, `/bills?draftId=${ids[0]}`))
  }
  await base.db.batch([...filesToStore.inserts, ...statements])
  return ids
}

function mayAutoCommit(statement: ParsedStatementItem, attribution: AttributionResolution): string | null {
  if (!statement.is_bill || statement.email_kind !== 'statement') return '未识别为正式月结单'
  if ((statement.confidence ?? 0) < 0.85) return '识别置信度不足，请核对'
  const hasValidAmount = typeof statement.bill_amount === 'number' && Number.isFinite(statement.bill_amount)
  const hasValidMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(statement.bill_month ?? '')
  const missingRequiredDueDate =
    hasValidAmount &&
    (statement.bill_amount as number) > 0 &&
    (statement.due_date_status !== 'exact' || !isExactDueDate(statement.due_date))
  if (!hasValidAmount || !hasValidMonth || missingRequiredDueDate) {
    return '缺少应还金额、账期或确切还款日，请补全'
  }
  if (!statement.currency) return '缺少账单币种，请核对'
  // 缺卡尾号的重叠切片合并属于「证据不足的同卡推断」，合并后候选数减少会绕过
  // 「一封邮件含多份账单」的拦截，因此必须人工核对，绝不自动入账。
  if ((statement.warnings ?? []).includes(MISSING_TAIL_MERGE_WARNING)) {
    return '长截图缺卡尾号合并，需人工核对'
  }
  if (!attribution.trusted || !attribution.cardId) {
    return attribution.source === 'conflict' ? '持卡人或卡片归属冲突，请选择正确的卡片' : '未匹配到已存在的卡片，请确认'
  }
  return null
}

async function importPreference(db: D1Database, userId: string): Promise<boolean> {
  const row = await db.prepare('SELECT import_config FROM user_preferences WHERE user_id = ?')
    .bind(userId).first<{ import_config: string }>()
  try {
    return !row || JSON.parse(row.import_config)?.auto_commit_trusted_email !== false
  } catch {
    return false
  }
}

interface AttachmentGroup {
  message: NestedBillMessage
  files: RawAttachment[]
  position: string
  multipleDocuments: boolean
}

function messageGroups(top: ParsedRawMessage): { groups: AttachmentGroup[]; nestedCount: number } {
  const nested = extractNestedBillMessages(top.attachments)
  const topFiles = binaries(top.attachments, top.text)
  const root: NestedBillMessage = {
    label: '', subject: decodeMimeHeaderValue(top.headers.subject), from: top.headers.from,
    to: top.headers.to, date: top.headers.date, text: top.text, attachments: top.attachments,
    headerName: extractHeaderDisplayName(top.headers.to), bodyName: extractNameFromBody(top.text),
  }
  const messages = nested.length && !topFiles.length ? nested : [root, ...nested]
  const groups = messages.flatMap((message, index): AttachmentGroup[] => {
    const files = binaries(message.attachments, message.text)
    const pdfs = files.filter(file => hasPdfHeader(file.bytes) || file.contentType === 'application/pdf')
    const images = files.filter(file => !pdfs.includes(file))
    const units = [...pdfs.map(pdf => [pdf]), ...(images.length ? [images] : [])]
    if (!units.length) units.push([])
    return units.map((files, fileIndex) => ({
      message, files, position: `${index}:${fileIndex}`, multipleDocuments: units.length > 1,
    }))
  })
  return { groups, nestedCount: nested.length }
}

async function guessedBankId(db: D1Database, context: string): Promise<string | null> {
  const bank = await db.prepare(
    `SELECT id FROM banks WHERE instr(?, lower(name)) > 0
       OR (trim(COALESCE(short_name, '')) <> '' AND instr(?, lower(short_name)) > 0)
     ORDER BY length(name) DESC, id LIMIT 1`,
  ).bind(context.toLowerCase(), context.toLowerCase()).first<{ id: string }>()
  return bank?.id ?? null
}

interface ParseGroupArgs {
  base: EmailIngestOptions
  group: AttachmentGroup
  scope: HolderScope
  config: Awaited<ReturnType<typeof loadAiConfig>>
  rules: UserEmailRuleRow[]
  /** 预加载的持卡银行名（由 ingestStatementEmail 统一查询一次，避免逐组 N+1）。 */
  bankNames: string[]
}

async function parseGroup({ base, group, scope, config, rules, bankNames }: ParseGroupArgs): Promise<StatementParseOutcome> {
  const { message, files } = group
  if (!files.length && base.parseText) {
    return { status: 'ready', envelope: normalizeStatementEnvelope(await base.parseText(message.text)) }
  }
  const pdf = files.find(file => hasPdfHeader(file.bytes) || file.contentType === 'application/pdf')
  const context = [message.from, message.subject, ...files.map(file => file.filename), message.text].filter(Boolean).join('\n')
  const holder = pdf && base.secret ? await resolveBillAttribution(base.db, {
    userId: base.userId, statement: { is_bill: true }, headerName: message.headerName,
    bodyName: message.bodyName, recipient: message.to ?? base.connection?.email,
    fromEmail: message.from,
    defaultHolderId: base.connection?.defaultHolderId, attributionMode: base.connection?.attributionMode,
  }, scope, rules) : null
  return parseMultimodalStatement({
    config, userId: base.userId, db: base.db, secret: base.secret, holderId: holder?.holderId,
    bankId: pdf && base.secret ? await guessedBankId(base.db, context) : undefined, context,
    text: message.text, fromEmail: message.from, subject: message.subject, date: message.date,
    attachmentNames: files.map(file => file.filename).filter(Boolean),
    bankNames,
    pdf, images: pdf ? undefined : files, imagesBinding: base.imagesBinding,
  })
}

/** Shared Email Routing and Gmail ingestion. Only verified existing card/account targets can be auto-posted. */
export async function ingestStatementEmail(base: EmailIngestOptions): Promise<EmailIngestResult> {
  const { groups, nestedCount } = messageGroups(base.top)
  const result: EmailIngestResult = { billIds: [], draftIds: [], nestedCount, billingDayChanged: false, confidence: null, reason: null }
  const aiConsentGranted = await hasUserAiConsentStrict(base.db, base.userId)
  if (!aiConsentGranted) {
    // T2-13: 未同意或已撤回 AI 解析授权时，绝不向第三方 AI 发送任何文本/附件，
    // 仅保存原始邮件与附件为待手动填写草稿。
    const consentReason = '未开启 AI 智能解析授权，请手动核对填写'
    for (const group of groups) {
      const { message, files } = group
      if (!files.length && !message.text.trim()) continue
      const groupKey = await identity(base.userId, base.deliveryId, group.position)
      result.reason ??= consentReason
      result.draftIds.push(
        ...await parkEmailDrafts({
          base,
          groupKey,
          text: message.text,
          files,
          entries: [{ reason: consentReason }],
          outcome: { status: 'parse_failed', error: consentReason },
        }),
      )
    }
    return result
  }
  const [scope, autoCommit, config, rules, bankNames] = await Promise.all([
    loadHolderScope(base.db, base.userId),
    importPreference(base.db, base.userId),
    loadAiConfig(base.db),
    loadUserEmailRules(base.db, base.userId),
    base.bankNames !== undefined ? Promise.resolve(base.bankNames) : loadUserBankNames(base.db, base.userId),
  ])
  for (const group of groups) {
    const { message, files } = group
    if (!files.length && !message.text.trim()) continue
    const ignoreRule = matchIgnoreRule(rules, message.from, message.subject)
    if (ignoreRule) {
      await recordRuleHit(base.db, base.userId, ignoreRule.id)
      result.reason ??= '命中用户忽略发件人规则'
      continue
    }
    const noise = detectPreLlmNoise({
      from: message.from,
      subject: message.subject,
      text: message.text,
      attachmentNames: files.map(file => file.filename).filter(Boolean),
    })
    if (noise.isNoise) {
      result.reason ??= noise.reason
      continue
    }
    const groupKey = await identity(base.userId, base.deliveryId, group.position)
    const outcome = await parseGroup({ base, group, scope, config, rules, bankNames })
    let entries: DraftInput['entries']
    if (outcome.status === 'ready') {
      if (!outcome.envelope.is_bill) {
        result.reason ??= '非账单邮件'
        continue
      }
      entries = []
      for (const statement of outcome.envelope.statements) {
        const attribution = await resolveBillAttribution(base.db, {
          userId: base.userId, statement, headerName: message.headerName, bodyName: message.bodyName,
          recipient: [message.to, base.connection?.email].filter(Boolean).join(', '),
          fromEmail: message.from,
          defaultHolderId: base.connection?.defaultHolderId, attributionMode: base.connection?.attributionMode,
        }, scope, rules)
        result.confidence ??= statement.confidence ?? null
        const baseline = attribution.cardId ? await loadCardBaseline(base.db, attribution.cardId) : null
        const postValidation = validateParsedStatement(statement, baseline)
        const statementWithWarnings = postValidation.warnings.length
          ? { ...statement, warnings: [...new Set([...(statement.warnings ?? []), ...postValidation.warnings])] }
          : statement
        let reason = !autoCommit ? '已关闭可信邮件自动入账'
          : group.multipleDocuments || outcome.envelope.statements.length > 1 ? '一封邮件含多份账单或多个币种，请分别核对'
          : mayAutoCommit(statement, attribution) ?? (postValidation.valid ? null : postValidation.warnings[0])
        if (!reason && attribution.cardId) {
          const posted = await upsertBillForCard(base.db, attribution.cardId, statement, {
            trusted: true,
            protectExisting: true,
            autoMatchedWithoutLast4: attribution.matchedWithoutLast4 === true,
            newStatementItems: statement.items?.length ? { billId: `mail_bill_${groupKey}`, items: statement.items } : undefined,
          })
          if (posted.action === 'preserved') {
            reason = posted.reason ?? '已有账单存在冲突，请确认'
          } else {
            try {
              const stored = await prepareAttachments({
                base, files, groupKey, recordId: posted.billId, recordType: 'bill', preparedPdf: outcome.preparedPdf,
              })
              if (stored.inserts.length) await base.db.batch(stored.inserts)
            } catch {
              result.reason ??= '账单已入账，附件未保存'
              console.warn('[statement-email] Failed to store an automatically posted bill attachment')
            }
            const changed = await syncBillingDayFromBill(base.db, attribution.cardId, statement)
            result.billingDayChanged ||= changed
            await syncCreditLimitFromBill(base.db, attribution.cardId, statement)
            result.billIds.push(posted.billId)
            continue
          }
        }
        entries.push({ statement: statementWithWarnings, attribution, reason: reason ?? '请确认账单字段' })
      }
    } else if (outcome.status === 'parse_failed' && outcome.errorDetail?.kind === 'infra') {
      // 上游 AI 基础设施异常（429/5xx/超时/网络/鉴权）：不建草稿，交给上层标记 failed 并退避重试。
      result.infraFailure ??= {
        message: outcome.errorDetail.message,
        code: outcome.errorDetail.code,
        statusCode: outcome.errorDetail.statusCode,
        retryable: outcome.errorDetail.retryable,
      }
      result.reason ??= outcome.error
      continue
    } else {
      entries = [{ reason: outcome.status === 'needs_password' ? 'PDF 需要密码' : outcome.error }]
    }
    if (entries.length) {
      result.reason ??= entries[0].reason
      result.draftIds.push(...await parkEmailDrafts({
        base, groupKey, text: message.text, fromEmail: message.from ?? null, emailSubject: message.subject ?? null, files, entries, outcome,
      }))
    }
  }
  return result
}
