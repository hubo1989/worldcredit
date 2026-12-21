// lib/api/billDrafts.server.ts — 统一账单导入草稿箱（server only）。
//
// 方向1（HUB-152 / HUB-154 §3.3）的单轨收口核心：所有非结构化账单来源
// （文本 / 截图 / PDF / 邮件 / iOS Share / 历史邮箱账本）一律先停泊
// `bill_import_drafts`，只有 `confirmBillImportDraft` 能把它变成 `bills` 行。
//
// 两条硬约束贯穿全文：
//   1) 草稿归属一律按 created_by 判定，越权抛 MemberScopeError（HTTP 403）；
//   2) 确认入账时同卡同月已存在账单 → 409 CONFLICT + reason=DUPLICATE_BILL，
//      绝不静默覆盖，也绝不写 bill_amount_override（spec 13 的钉住列）。

import { query, queryOne, execute, batch, uuid, now } from '../db'
import { getDb, getWorkerEnv } from '../db/client'
import type { Bill } from '../types'
import { createBill } from './bills.server'
import type { BillItemInput } from './bills.server'
import { createCard } from './cards.server'
import { prepareBillItemInserts } from './billItems.server'
import { MemberScopeError, buildHolderScopeSql } from './member-scope'
import { assertUserAiConsent } from '../ai-consent.server'
import { RpcDomainError } from './errors'
import { extractValidCreditLimit, isExactDueDate } from '../email-core/due-date'
import { matchesBankNames, resolveEffectiveBankNames } from '../email-core/bank-aliases'
import {
  deriveBillingDayFromEmail,
  loadHolderScope,
  resolveBillAttribution,
} from '../email-core/bills'
import { matchHolderNames, type HolderRecord } from '../email-core/holders'
import { isMultiCardStatementBatch } from '../email-core/long-screenshot'
import type { ParsedStatementItem } from '../email-core/types'
import {
  deriveDueDateForScreenshot,
  isScreenshotDraftSource,
  resolveStatementPeriodFromBillingDay,
} from './screenshot-bill'
import { billStatusRecalcStatement, effectiveBillAmount } from '../utils'
import {
  runBillImportCore,
  runPdfDecrypt,
  type BillImportCoreAttachment,
} from './bill-import-core.server'
import { createPasswordRule } from './passwordVault.server'
import { createEmailRecognitionRule } from './emailRules.server'
import { extractSenderEmail, loadUserEmailRules } from '../email-core/rules'
import {
  tableColumns,
  hasColumn,
  pickExistingColumns,
  filterUpdatePairs,
} from './schema-columns.server'

export type DraftParseStatus = 'parsing' | 'needs_password' | 'parse_failed' | 'ready'

export type DraftSourceType =
  | 'text'
  | 'image'
  | 'pdf'
  | 'email'
  | 'sms'
  | 'share_ios'
  | 'legacy_ledger'

export type AttributionSource =
  | 'unique_card'
  | 'header_name'
  | 'body_honorific'
  | 'pdf_holder_hint'
  | 'connection_default'
  | 'holder_email'
  | 'conflict'
  | 'unknown'
  | 'manual'

export interface BillDraftItem {
  transaction_date?: string
  description: string
  amount: number
  category?: string
  currency?: string
  item_type: 'purchase' | 'refund' | 'fee' | 'interest'
  confidence?: number
  raw_text?: string
}

export interface BillDraftPayload {
  is_bill?: boolean
  email_kind?: 'statement' | 'autopay_scheduled' | 'payment_reminder' | 'other' | null
  bank_name?: string | null
  card_last4?: string | null
  card_id?: string
  holder_hint?: string | null
  /** 原币种代码（CNY / USD / HKD …），UI 按此渲染符号，严禁硬编码 ¥。 */
  currency?: string
  bill_month?: string
  statement_start?: string
  statement_end?: string
  statement_date?: string
  statement_day?: number | null
  bill_amount?: number | null
  min_payment?: number | null
  credit_limit?: number | null
  due_date?: string | null
  due_date_status?: 'exact' | 'ambiguous_or_grace_only' | 'missing' | null
  warnings?: string[]
  candidate_card_ids?: string[]
  card_subtotals?: Array<{
    card_last4: string
    card_name?: string | null
    amount: number
    currency?: string | null
  }>
  items?: BillDraftItem[]
  legacy_ledger?: {
    entry_id: string
    ledger_id: string
    paid_amount: number
    payment_status: string
    payment_date?: string | null
    payment_note?: string | null
  }
  confidence?: number
  raw_text?: string
  /** 关联的全部附件 ID（多图时主图在 file_ref，全量在这里）。 */
  attachment_ids?: string[]
  /** 邮件来源发件人地址与主题（HUBO-39：用于草稿箱一键沉淀忽略/映射规则）。 */
  from_email?: string | null
  email_subject?: string | null
}

export interface DuplicateBillPreview {
  bill_id: string
  bill_month: string
  bill_amount: number
  paid_amount: number
  status: string
  has_override: boolean
}

export interface SuggestedNewCard {
  bank_id: string | null
  bank_name: string | null
  card_product_id: string | null
  card_name: string | null
  currency: string
  holder_id: string | null
  holder_name: string | null
  card_number_last4: string | null
  billing_day: number | null
  credit_limit: number | null
  /** 是否已具备一键确认建卡并入账所需的全部核心字段（银行/卡产品 + 持卡人 + 账单日） */
  ready_to_create: boolean
  /** 缺失项列表，便于 UI 提示用户补全 */
  missing_fields: Array<'bank' | 'holder' | 'billing_day'>
}

export interface BillImportDraft {
  id: string
  created_by: string
  card_id: string | null
  /** 0035 新增列；为兼容旧 DTO 形状（HUB-157 的组件 mock）保持可选。 */
  holder_id?: string | null
  matched_account_id?: string | null
  source_type: DraftSourceType
  source_connection_id?: string | null
  source_label?: string | null
  raw_text: string | null
  file_ref: string | null
  parsed_payload: BillDraftPayload
  status: 'draft' | 'confirmed' | 'discarded'
  /** 0035 新增列；缺省视为 ready，兼容迁移前的历史草稿行与旧 DTO mock。 */
  parse_status?: DraftParseStatus
  attribution_source?: AttributionSource | null
  /** 0035 新增列；缺省视为 false（未受信归属 100% 停泊草稿箱）。 */
  attribution_trusted?: boolean
  batch_id?: string | null
  password_hint?: string | null
  error_message?: string | null
  confidence: number | null
  duplicate_bill_preview?: DuplicateBillPreview | null
  /** 无匹配已有卡片时的自动建卡建议（需经用户确认后才会真正创建卡片）。 */
  suggested_new_card?: SuggestedNewCard | null
  created_at: string
  confirmed_at: string | null
  confirmed_bill_id?: string | null
  updated_at?: string | null
}

export interface ImportAndParseBillInput {
  user_id?: string
  source_type: 'text' | 'image' | 'pdf' | 'share_ios'
  raw_text?: string
  attachment_ids?: string[]
  card_id?: string | null
  holder_id?: string | null
  pdf_password?: string
  save_password_to_vault?: boolean
  password_label?: string
  password_hint?: string
  force_save_non_bill?: boolean
  client_request_id?: string
}

export interface ImportAndParseBillResult {
  outcome: 'drafts_created' | 'needs_password' | 'parse_failed' | 'non_bill_warning' | 'duplicate_file'
  drafts: BillImportDraft[]
  message?: string
  deduplicated?: boolean
}

export interface UnlockDraftInput {
  password: string
  save_to_vault?: boolean
  vault_label?: string
  vault_holder_id?: string | null
  vault_bank_id?: string | null
  vault_bank_keyword?: string | null
  vault_hint?: string | null
}

export interface ConfirmDraftOptions {
  conflict_resolution?: 'abort' | 'merge_update'
  patch?: UpdateDraftInput
  remember_sender_mapping?: boolean
  remember_bank_alias?: boolean
  quick_create_card?: {
    holder_id: string
    card_product_id?: string | null
    bank_id?: string | null
    card_name?: string | null
    card_number_last4?: string | null
    billing_day: number
    credit_limit?: number | null
  }
}

export interface DiscardDraftOptions {
  ignore_sender?: boolean
  subject_keyword?: string | null
}

export interface UpdateDraftInput {
  card_id?: string | null
  holder_id?: string | null
  parsed_payload?: Partial<BillDraftPayload>
  confidence?: number
}

/** 单个文本草稿的字符上限；超过说明调用方该走附件通道。 */
export const MAX_RAW_TEXT_CHARS = 20_000
/** 单次导入允许的附件数（图片最多 3 张，PDF 1 份）。 */
export const MAX_IMPORT_ATTACHMENTS = 3
/** 与 /api/attachments/upload 的 draft 硬上限保持一致。 */
export const MAX_DRAFT_ATTACHMENT_BYTES = 10 * 1024 * 1024

const DRAFT_SOURCE_TYPES: DraftSourceType[] = [
  'text',
  'image',
  'pdf',
  'email',
  'sms',
  'share_ios',
  'legacy_ledger',
]

interface DraftRow {
  id: string
  created_by: string
  card_id: string | null
  holder_id?: string | null
  matched_account_id?: string | null
  source_type: string
  source_connection_id?: string | null
  source_label?: string | null
  raw_text: string | null
  file_ref: string | null
  parsed_payload: string
  status: string
  parse_status?: string | null
  attribution_source?: string | null
  attribution_trusted?: number | boolean | null
  batch_id?: string | null
  password_hint?: string | null
  error_message?: string | null
  confidence: number | null
  created_at: string
  confirmed_at: string | null
  confirmed_bill_id?: string | null
  updated_at?: string | null
}

// ─── 行 → DTO ────────────────────────────────────────────────

function parsePayload(raw: string | null | undefined): BillDraftPayload {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as BillDraftPayload
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function rowToDraft(row: DraftRow): BillImportDraft {
  const trustedRaw = row.attribution_trusted
  return {
    id: row.id,
    created_by: row.created_by,
    card_id: row.card_id ?? null,
    holder_id: row.holder_id ?? null,
    matched_account_id: row.matched_account_id ?? null,
    source_type: (DRAFT_SOURCE_TYPES.includes(row.source_type as DraftSourceType)
      ? row.source_type
      : 'text') as DraftSourceType,
    source_connection_id: row.source_connection_id ?? null,
    source_label: row.source_label ?? null,
    raw_text: row.raw_text ?? null,
    file_ref: row.file_ref ?? null,
    parsed_payload: parsePayload(row.parsed_payload),
    status: row.status as BillImportDraft['status'],
    parse_status: ((row.parse_status as DraftParseStatus | null) ?? 'ready') as DraftParseStatus,
    attribution_source: (row.attribution_source as AttributionSource | null) ?? null,
    attribution_trusted: trustedRaw === 1 || trustedRaw === true,
    batch_id: row.batch_id ?? null,
    password_hint: row.password_hint ?? null,
    error_message: row.error_message ?? null,
    confidence: row.confidence ?? null,
    created_at: row.created_at,
    confirmed_at: row.confirmed_at ?? null,
    confirmed_bill_id: row.confirmed_bill_id ?? null,
    updated_at: row.updated_at ?? null,
  }
}

async function resolveMergedAccountId(cardId: string): Promise<string | null> {
  const { data } = await queryOne<{
    account_id: string | null
    statement_mode: string | null
  }>(
    `SELECT cc.account_id, ca.statement_mode
     FROM credit_cards cc
     LEFT JOIN credit_accounts ca ON cc.account_id = ca.id
     WHERE cc.id = ?`,
    [cardId],
  )
  return data?.statement_mode === 'merged' && data.account_id ? data.account_id : null
}

/** 同卡或同合并账户同月已有账单时的对比预览：让 UI 弹「合并更新 / 放弃」而不是静默覆盖。 */
export async function buildDuplicateBillPreview(
  cardId: string | null,
  billMonth: string | null | undefined,
): Promise<DuplicateBillPreview | null> {
  if (!cardId || !billMonth) return null
  const mergedAccountId = await resolveMergedAccountId(cardId)
  const { data } = mergedAccountId
    ? await queryOne<{
        id: string
        bill_month: string
        bill_amount: number
        bill_amount_override: number | null
        status: string
      }>(
        `SELECT id, bill_month, bill_amount, bill_amount_override, status
         FROM bills
         WHERE bill_month = ? AND (card_id = ? OR account_id = ?)
         LIMIT 1`,
        [billMonth, cardId, mergedAccountId],
      )
    : await queryOne<{
        id: string
        bill_month: string
        bill_amount: number
        bill_amount_override: number | null
        status: string
      }>(
        `SELECT id, bill_month, bill_amount, bill_amount_override, status
         FROM bills WHERE card_id = ? AND bill_month = ? LIMIT 1`,
        [cardId, billMonth],
      )
  if (!data) return null
  const { data: paid } = await queryOne<{ paid: number }>(
    'SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE bill_id = ?',
    [data.id],
  )
  return {
    bill_id: data.id,
    bill_month: data.bill_month,
    bill_amount: effectiveBillAmount({
      bill_amount: data.bill_amount,
      bill_amount_override: data.bill_amount_override,
    }),
    paid_amount: Number(paid?.paid ?? 0),
    status: data.status,
    has_override: data.bill_amount_override != null,
  }
}

interface SuggestionBankRow {
  id: string
  name: string
  short_name?: string | null
}

interface SuggestionProductRow {
  id: string
  bank_id: string | null
  bank_name: string
  card_name: string
  currency: string
}

interface SuggestionCatalog {
  banks: SuggestionBankRow[]
  products: SuggestionProductRow[]
  holders: HolderRecord[]
}

function parseAliasesJson(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string')
    } catch {
      return []
    }
  }
  return []
}

async function loadSuggestionCatalog(userId: string): Promise<SuggestionCatalog> {
  const [banksRes, productsRes, holdersRes] = await Promise.all([
    query<SuggestionBankRow>('SELECT id, name, short_name FROM banks ORDER BY name ASC'),
    query<SuggestionProductRow>(
      'SELECT id, bank_id, bank_name, card_name, currency FROM card_products WHERE is_active = 1 ORDER BY created_at ASC, id ASC',
    ),
    (async () => {
      // W1 统一口径：managed_by ∪ active holder_shares（不再认 auth_user_id / admin created_by）
      const scope = await buildHolderScopeSql('card_holders', userId)
      return query<{ id: string; name: string; aliases: unknown; email: string | null }>(
        `SELECT id, name, aliases, email FROM card_holders
         WHERE ${scope.sql}
         ORDER BY created_at ASC, id ASC`,
        scope.params,
      )
    })(),
  ])

  let holdersRaw = holdersRes.data ?? []
  if (holdersRes.error) {
    const fallback = await query<{ id: string; name: string; aliases?: unknown; email?: string | null }>(
      'SELECT id, name FROM card_holders ORDER BY created_at ASC, id ASC',
    )
    holdersRaw = (fallback.data ?? []).map(h => ({
      id: h.id,
      name: h.name,
      aliases: h.aliases ?? null,
      email: h.email ?? null,
    }))
  }

  return {
    banks: banksRes.error ? [] : (banksRes.data ?? []),
    products: productsRes.error ? [] : (productsRes.data ?? []),
    holders: holdersRaw.map(h => ({
      id: h.id,
      name: h.name ?? '',
      aliases: parseAliasesJson(h.aliases),
      email: h.email ?? null,
    })),
  }
}

function normalizeSuggestedLast4(value: string | null | undefined): string | null {
  const digits = (value ?? '').replace(/\D/g, '')
  if (!digits) return null
  return digits.length > 4 ? digits.slice(-4) : digits
}

function buildSuggestedNewCard(
  draft: BillImportDraft,
  catalog: SuggestionCatalog,
): SuggestedNewCard | null {
  if (draft.status !== 'draft') return null
  if ((draft.parse_status ?? 'ready') !== 'ready') return null
  if (draft.card_id) return null
  const payload = draft.parsed_payload
  if (!payload || payload.is_bill === false) return null

  const wantedBankNames = resolveEffectiveBankNames(payload.bank_name, payload.from_email)
  const wantedCurrency = (payload.currency ?? '').trim().toUpperCase() || null

  const matchedBank = wantedBankNames.length > 0
    ? catalog.banks.find(b => matchesBankNames([b.name, b.short_name], wantedBankNames)) ?? null
    : null

  const productMatches = wantedBankNames.length > 0
    ? catalog.products.filter(p =>
        (matchedBank && p.bank_id === matchedBank.id) ||
        matchesBankNames([p.bank_name], wantedBankNames),
      )
    : []
  const matchedProduct =
    (wantedCurrency
      ? productMatches.find(p => (p.currency ?? '').trim().toUpperCase() === wantedCurrency)
      : undefined) ??
    productMatches[0] ??
    null

  const resolvedBankId = matchedBank?.id ?? matchedProduct?.bank_id ?? null
  const resolvedBankName =
    matchedBank?.name ??
    matchedProduct?.bank_name ??
    wantedBankNames[0] ??
    (payload.bank_name?.trim() || null)
  const resolvedCurrency =
    wantedCurrency ||
    (matchedProduct?.currency?.trim().toUpperCase() || 'CNY')
  const resolvedCardName =
    matchedProduct?.card_name ??
    (resolvedBankName ? '标准信用卡' : null)

  let matchedHolder: HolderRecord | null = null
  if (draft.holder_id) {
    matchedHolder = catalog.holders.find(h => h.id === draft.holder_id) ?? null
  }
  if (!matchedHolder && payload.holder_hint) {
    const matchedIds = matchHolderNames(payload.holder_hint, catalog.holders)
    if (matchedIds.length === 1) {
      matchedHolder = catalog.holders.find(h => h.id === matchedIds[0]) ?? null
    }
  }
  if (!matchedHolder && catalog.holders.length === 1) {
    matchedHolder = catalog.holders[0]
  }

  const last4 = normalizeSuggestedLast4(payload.card_last4)
  const billingDay = deriveBillingDayFromEmail({
    statementDay: payload.statement_day ?? null,
    statementDate: payload.statement_date ?? null,
    dueDate: payload.due_date ?? null,
    receivedDate: draft.created_at,
  })
  const creditLimit = extractValidCreditLimit(payload.credit_limit)

  const missing_fields: Array<'bank' | 'holder' | 'billing_day'> = []
  if (!resolvedBankId && !matchedProduct?.id) missing_fields.push('bank')
  if (!matchedHolder?.id) missing_fields.push('holder')
  if (!billingDay) missing_fields.push('billing_day')

  return {
    bank_id: resolvedBankId,
    bank_name: resolvedBankName,
    card_product_id: matchedProduct?.id ?? null,
    card_name: resolvedCardName,
    currency: resolvedCurrency,
    holder_id: matchedHolder?.id ?? null,
    holder_name: matchedHolder?.name ?? null,
    card_number_last4: last4,
    billing_day: billingDay,
    credit_limit: creditLimit,
    ready_to_create: missing_fields.length === 0,
    missing_fields,
  }
}

async function attachPreview(
  draft: BillImportDraft,
  catalog?: SuggestionCatalog,
): Promise<BillImportDraft> {
  const payload = draft.parsed_payload
  const needsSuggestion =
    draft.status === 'draft' &&
    (draft.parse_status ?? 'ready') === 'ready' &&
    !draft.card_id &&
    payload?.is_bill !== false

  const [duplicatePreview, resolvedCatalog] = await Promise.all([
    buildDuplicateBillPreview(draft.card_id, payload?.bill_month),
    needsSuggestion ? (catalog ?? loadSuggestionCatalog(draft.created_by)) : Promise.resolve(undefined),
  ])

  return {
    ...draft,
    duplicate_bill_preview: duplicatePreview,
    suggested_new_card: resolvedCatalog ? buildSuggestedNewCard(draft, resolvedCatalog) : null,
  }
}

// ─── 读取 ────────────────────────────────────────────────────

export async function getBillImportDraft(id: string): Promise<BillImportDraft> {
  const { data, error } = await queryOne<DraftRow>(
    'SELECT * FROM bill_import_drafts WHERE id = ?',
    [id],
  )
  if (error) throw new Error(error.message)
  if (!data) throw new RpcDomainError('NOT_FOUND', '草稿不存在')
  return attachPreview(rowToDraft(data))
}

/**
 * 按 ID 读取并校验归属。registry 用 `bindUser: 1` 把会话 user id 注入第 2 个参数，
 * 因此客户端只传 draftId，服务端仍能做 fail-closed 归属判定。
 */
export async function getBillImportDraftById(
  draftId: string,
  userId?: string,
): Promise<BillImportDraft> {
  if (typeof draftId !== 'string' || !draftId) {
    throw new RpcDomainError('VALIDATION_FAILED', '缺少草稿 ID')
  }
  const draft = await getBillImportDraft(draftId)
  if (userId && draft.created_by !== userId) {
    throw new MemberScopeError('无权访问其他用户的导入草稿')
  }
  return draft
}

export async function getBillImportDrafts(userId?: string): Promise<BillImportDraft[]> {
  if (!userId) return []
  const { data, error } = await query<DraftRow>(
    "SELECT * FROM bill_import_drafts WHERE created_by = ? AND status = 'draft' ORDER BY created_at DESC",
    [userId],
  )
  if (error) throw new Error(error.message)
  const drafts = (data || []).map(rowToDraft)
  const hasUnmatched = drafts.some(
    d => !d.card_id && (d.parse_status ?? 'ready') === 'ready' && d.parsed_payload?.is_bill !== false,
  )
  const catalog = hasUnmatched ? await loadSuggestionCatalog(userId) : undefined
  return Promise.all(drafts.map(d => attachPreview(d, catalog)))
}

// ─── 附件取件 ────────────────────────────────────────────────

interface LoadedAttachment {
  record: {
    id: string
    record_type: string
    record_id: string
    storage_path: string
    file_name: string
    file_type?: string | null
    file_size?: number | null
    uploaded_by?: string | null
    sha256?: string | null
  }
  bytes: Uint8Array
  sha256: string
}

function r2Bucket(): R2Bucket {
  const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined
  if (!bucket) throw new Error('R2 binding "ATTACHMENTS" not found')
  return bucket
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer)
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
}

function sniffAttachmentType(
  contentType: string | null | undefined,
  bytes: Uint8Array,
): 'pdf' | 'image' | 'unknown' {
  if (contentType && contentType === 'application/pdf') return 'pdf'
  if (contentType && contentType.startsWith('image/')) return 'image'
  if (bytes.length >= 5) {
    const head = String.fromCharCode(...bytes.slice(0, 5))
    if (head === '%PDF-') return 'pdf'
  }
  if (bytes.length >= 4) {
    const b0 = bytes[0]
    const b1 = bytes[1]
    const b2 = bytes[2]
    const b3 = bytes[3]
    if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return 'image' // PNG
    if (b0 === 0xff && b1 === 0xd8) return 'image' // JPEG
    if (b2 === 0x66 && b3 === 0x74 && b1 === 0x79 && b0 === 0x52) return 'image' // WebP RIFT
  }
  return 'unknown'
}

/**
 * 取附件并做三重校验：归属（uploaded_by / 草稿归属）、大小、类型。
 * 越权一律 MemberScopeError → 403（AC-12）。
 */
async function loadAttachments(
  attachmentIds: string[],
  userId: string,
  expected: 'pdf' | 'image' | 'either',
): Promise<LoadedAttachment[]> {
  if (attachmentIds.length === 0) return []
  if (attachmentIds.length > MAX_IMPORT_ATTACHMENTS) {
    throw new RpcDomainError(
      'VALIDATION_FAILED',
      `单次最多导入 ${MAX_IMPORT_ATTACHMENTS} 个附件`,
    )
  }
  const bucket = r2Bucket()
  const out: LoadedAttachment[] = []

  for (const attachmentId of attachmentIds) {
    const { data, error } = await queryOne<LoadedAttachment['record']>(
      'SELECT * FROM record_attachments WHERE id = ?',
      [attachmentId],
    )
    if (error) throw new Error(error.message)
    if (!data) throw new RpcDomainError('NOT_FOUND', '附件不存在')
    if (data.record_type !== 'draft') {
      throw new MemberScopeError('只能引用草稿类型的附件')
    }
    // 草稿附件的归属：上传者本人，或该附件挂在本人草稿上（file_ref / record_id）。
    if (data.uploaded_by !== userId) {
      const { data: owned } = await queryOne<{ id: string }>(
        'SELECT id FROM bill_import_drafts WHERE (id = ? OR file_ref = ?) AND created_by = ? LIMIT 1',
        [data.record_id, data.id, userId],
      )
      if (!owned) throw new MemberScopeError('无权使用其他用户的草稿附件')
    }
    if ((data.file_size ?? 0) > MAX_DRAFT_ATTACHMENT_BYTES) {
      throw new RpcDomainError('VALIDATION_FAILED', '单个账单文件不能超过 10MB')
    }

    const obj = await bucket.get(data.storage_path)
    if (!obj) throw new RpcDomainError('NOT_FOUND', '附件文件缺失')
    const bytes = new Uint8Array(await obj.arrayBuffer())
    if (bytes.byteLength > MAX_DRAFT_ATTACHMENT_BYTES) {
      throw new RpcDomainError('VALIDATION_FAILED', '单个账单文件不能超过 10MB')
    }
    const sniffed = sniffAttachmentType(data.file_type, bytes)
    if (sniffed === 'unknown' || (expected !== 'either' && sniffed !== expected)) {
      throw new RpcDomainError(
        'VALIDATION_FAILED',
        expected === 'pdf' ? '附件不是合法 PDF' : '附件不是支持的图片格式',
      )
    }
    out.push({
      record: data,
      bytes,
      sha256: data.sha256 || (await sha256Hex(bytes)),
    })
  }
  const pdfCount = out.filter(item => sniffAttachmentType(item.record.file_type, item.bytes) === 'pdf').length
  if (pdfCount && out.length !== 1) {
    throw new RpcDomainError('VALIDATION_FAILED', '每次仅能导入一份 PDF')
  }
  return out
}

// ─── 导入 + 解析 ─────────────────────────────────────────────

function normalizeCurrency(payload: BillDraftPayload, defaultCurrency?: string): BillDraftPayload {
  const currency = (payload.currency || defaultCurrency)?.toUpperCase()
  return { ...payload, currency }
}

async function selectedCardCurrency(cardId: string | null | undefined): Promise<string | undefined> {
  if (!cardId) return
  const { data, error } = await queryOne<{ currency: string | null }>(
    `SELECT COALESCE(ca.currency, cp.currency) AS currency FROM credit_cards cc
     LEFT JOIN card_products cp ON cp.id = cc.card_product_id
     LEFT JOIN credit_accounts ca ON ca.id = cc.account_id WHERE cc.id = ?`,
    [cardId],
  )
  if (error) throw new Error(error.message)
  return data?.currency?.toUpperCase()
}

function draftInsert(row: Record<string, unknown>, columns: Awaited<ReturnType<typeof tableColumns>>) {
  const pairs = pickExistingColumns(row, columns)
  const placeholders = pairs.map(() => '?').join(', ')
  return {
    sql: `INSERT INTO bill_import_drafts (${pairs.map(pair => pair.key).join(', ')})`,
    placeholders,
    params: pairs.map(pair => pair.value),
  }
}

interface CreateDraftInput {
  /** 允许调用方指定确定性 ID（历史账本迁入用 draft_leg_<entryId> 做幂等键）。 */
  id?: string
  created_by: string
  card_id?: string | null
  holder_id?: string | null
  source_type: DraftSourceType
  raw_text?: string | null
  file_ref?: string | null
  parsed_payload: BillDraftPayload
  confidence?: number | null
  parse_status?: DraftParseStatus
  attribution_source?: AttributionSource | null
  attribution_trusted?: boolean
  batch_id?: string | null
  password_hint?: string | null
  error_message?: string | null
  source_label?: string | null
  source_connection_id?: string | null
  file_sha256?: string | null
  client_request_id?: string | null
}

function draftRow(input: CreateDraftInput) {
  if (!input.created_by) throw new MemberScopeError('未登录，无法创建草稿')
  const ts = now()
  return {
    id: input.id || uuid(),
    created_by: input.created_by,
    card_id: input.card_id ?? null,
    holder_id: input.holder_id ?? null,
    source_type: input.source_type,
    source_label: input.source_label ?? null,
    source_connection_id: input.source_connection_id ?? null,
    raw_text: input.raw_text ?? null,
    file_ref: input.file_ref ?? null,
    parsed_payload: JSON.stringify(input.parsed_payload ?? {}),
    status: 'draft',
    parse_status: input.parse_status ?? 'ready',
    attribution_source: input.attribution_source ?? null,
    attribution_trusted: input.attribution_trusted ?? false,
    batch_id: input.batch_id ?? null,
    password_hint: input.password_hint ?? null,
    error_message: input.error_message ?? null,
    confidence: input.confidence ?? null,
    file_sha256: input.file_sha256 ?? null,
    client_request_id: input.client_request_id ?? null,
    created_at: ts,
    updated_at: ts,
  }
}

async function createDrafts(inputs: CreateDraftInput[]): Promise<BillImportDraft[]> {
  const columns = await tableColumns('bill_import_drafts')
  const rows = inputs.map(draftRow)
  const { error } = await batch(rows.map(row => {
    const insert = draftInsert(row, columns)
    return { sql: `${insert.sql} VALUES (${insert.placeholders})`, params: insert.params }
  }))
  if (error) throw new Error(error.message)
  return Promise.all(rows.map(row => getBillImportDraft(row.id)))
}

export async function createBillImportDraft(input: CreateDraftInput): Promise<BillImportDraft> {
  const [draft] = await createDrafts([input])
  return draft
}

async function draftsInBatch(draft: BillImportDraft): Promise<BillImportDraft[]> {
  if (!draft.batch_id) return [draft]
  const { data, error } = await query<DraftRow>(
    'SELECT * FROM bill_import_drafts WHERE batch_id = ? AND created_by = ? AND id <> ? ORDER BY created_at, id',
    [draft.batch_id, draft.created_by, draft.id],
  )
  if (error) throw new Error(error.message)
  const siblings = await Promise.all((data ?? []).map(row => attachPreview(rowToDraft(row))))
  return [draft, ...siblings]
}

function extractHolderHint(rawText: string | null): string | null {
  if (!rawText) return null
  const dear = rawText.match(/Dear\s+([A-Za-z][A-Za-z\s.'-]{1,30}),/i)
  if (dear) return dear[1].trim()
  const honorific = rawText.match(/(?:尊敬的|亲爱的)\s*([^\s，,。]{1,12}?)\s*(?:先生|女士|小姐|同学)/)
  if (honorific) return honorific[1].trim()
  return null
}

export async function importAndParseBill(
  input: ImportAndParseBillInput,
): Promise<ImportAndParseBillResult> {
  if (!input || typeof input !== 'object') {
    throw new RpcDomainError('VALIDATION_FAILED', '缺少导入参数')
  }
  const userId = input.user_id
  if (!userId) throw new MemberScopeError('未登录，无法导入账单')
  const sourceType = input.source_type
  if (!['text', 'image', 'pdf', 'share_ios'].includes(sourceType)) {
    throw new RpcDomainError('VALIDATION_FAILED', '不支持的导入来源类型')
  }

  const rawText = input.raw_text ?? null
  if (rawText && rawText.length > MAX_RAW_TEXT_CHARS) {
    throw new RpcDomainError(
      'VALIDATION_FAILED',
      `文本内容不能超过 ${MAX_RAW_TEXT_CHARS} 个字符，请改用附件上传`,
    )
  }
  const attachmentIds = Array.isArray(input.attachment_ids)
    ? Array.from(new Set(input.attachment_ids.filter((id): id is string => typeof id === 'string' && !!id)))
    : []
  if (!rawText?.trim() && attachmentIds.length === 0) {
    throw new RpcDomainError('VALIDATION_FAILED', '请提供账单文本或附件')
  }

  // 幂等：同一 client_request_id 重放直接返回原草稿（iOS Share Extension 网络重试）。
  const clientRequestId =
    typeof input.client_request_id === 'string' && input.client_request_id.trim()
      ? input.client_request_id.trim().slice(0, 128)
      : null
  const columns = await tableColumns('bill_import_drafts')
  async function findReplay(): Promise<ImportAndParseBillResult | undefined> {
    if (!clientRequestId || !columns.has('client_request_id')) return
    const { data, error } = await queryOne<DraftRow>(
      'SELECT * FROM bill_import_drafts WHERE created_by = ? AND client_request_id = ?',
      [userId, clientRequestId],
    )
    if (error) throw new Error(error.message)
    if (data) return {
      outcome: 'duplicate_file',
      drafts: await draftsInBatch(await attachPreview(rowToDraft(data))),
      deduplicated: true,
      message: '该请求已导入过，已返回原草稿',
    }
  }
  const replay = await findReplay()
  if (replay) return replay

  // T2-13: 未开启 AI 智能解析单独同意时，禁止向外部 LLM 发送账单文本或附件
  await assertUserAiConsent(userId)

  const expectsBinary = sourceType === 'pdf' || sourceType === 'image' || sourceType === 'share_ios'
  const attachments = expectsBinary
    ? await loadAttachments(attachmentIds, userId, sourceType === 'share_ios' ? 'either' : sourceType)
    : []

  // 同文件去重：同用户已有同 sha256 的未处理草稿时不再重复解析（AC-08）。
  if (attachments.length > 0) {
    if (hasColumn(columns, 'file_sha256')) {
      const { data } = await queryOne<DraftRow>(
        "SELECT * FROM bill_import_drafts WHERE created_by = ? AND file_sha256 = ? AND status = 'draft' LIMIT 1",
        [userId, attachments[0].sha256],
      )
      if (data) {
        return {
          outcome: 'duplicate_file',
          drafts: await draftsInBatch(await attachPreview(rowToDraft(data))),
          deduplicated: true,
          message: '该文件已导入过，已返回原草稿',
        }
      }
    }
  }

  const core = await runBillImportCore({
    userId,
    sourceType,
    rawText,
    attachments: attachments.map(
      (item): BillImportCoreAttachment => ({
        attachmentId: item.record.id,
        fileName: item.record.file_name,
        contentType: item.record.file_type || 'application/octet-stream',
        bytes: item.bytes,
        sha256: item.sha256,
      }),
    ),
    pdfPassword: input.pdf_password ?? null,
    holderId: input.holder_id,
    cardId: input.card_id,
  })

  const batchId = uuid()
  const basePayload: BillDraftPayload = {
    card_id: input.card_id ?? undefined,
    holder_hint: input.holder_id ? null : extractHolderHint(rawText),
    raw_text: rawText ?? undefined,
  }

  const needsPassword = core.needsPassword
  if (needsPassword) {
    const draft = await createBillImportDraft({
      created_by: userId,
      card_id: input.card_id ?? null,
      holder_id: input.holder_id ?? null,
      source_type: sourceType,
      raw_text: rawText ?? null,
      file_ref: attachments[0]?.record.id ?? null,
      parsed_payload: {
        ...basePayload,
        is_bill: true,
        warnings: ['该 PDF 已加密，请提供密码后继续解析'],
        attachment_ids: attachments.map(item => item.record.id),
      } as BillDraftPayload,
      confidence: null,
      parse_status: 'needs_password',
      attribution_source: input.holder_id ? 'manual' : 'unknown',
      attribution_trusted: !!input.holder_id,
      batch_id: batchId,
      password_hint: core.passwordHint ?? input.password_hint ?? null,
      source_label: attachments[0]?.record.file_name ?? '文本导入',
      file_sha256: attachments[0]?.sha256 ?? null,
      client_request_id: clientRequestId,
    })
    return { outcome: 'needs_password', drafts: [draft], message: '该 PDF 已加密，需要密码' }
  }

  if (core.error && core.statements.length === 0) {
    const draft = await createBillImportDraft({
      created_by: userId,
      card_id: input.card_id ?? null,
      holder_id: input.holder_id ?? null,
      source_type: sourceType,
      raw_text: rawText ?? null,
      file_ref: attachments[0]?.record.id ?? null,
      parsed_payload: {
        ...basePayload,
        is_bill: true,
        attachment_ids: attachments.map(item => item.record.id),
      } as BillDraftPayload,
      confidence: 0,
      parse_status: 'parse_failed',
      attribution_source: input.holder_id ? 'manual' : 'unknown',
      attribution_trusted: !!input.holder_id,
      batch_id: batchId,
      error_message: core.error,
      source_label: attachments[0]?.record.file_name ?? '文本导入',
      file_sha256: attachments[0]?.sha256 ?? null,
      client_request_id: clientRequestId,
    })
    return {
      outcome: 'parse_failed',
      drafts: [draft],
      message: core.error,
    }
  }

  if (!core.isBill && core.statements.length === 0) {
    if (!input.force_save_non_bill) {
      return {
        outcome: 'non_bill_warning',
        drafts: [],
        message: core.nonBillReason ?? '未识别到可入账的账单要素',
      }
    }
    const draft = await createBillImportDraft({
      created_by: userId,
      card_id: input.card_id ?? null,
      holder_id: input.holder_id ?? null,
      source_type: sourceType,
      raw_text: rawText ?? null,
      file_ref: attachments[0]?.record.id ?? null,
      parsed_payload: {
        ...basePayload,
        is_bill: false,
        warnings: [core.nonBillReason ?? '未识别到可入账的账单要素'],
      } as BillDraftPayload,
      confidence: 0,
      parse_status: 'ready',
      attribution_source: input.holder_id ? 'manual' : 'unknown',
      attribution_trusted: !!input.holder_id,
      batch_id: batchId,
      source_label: attachments[0]?.record.file_name ?? '文本导入',
      file_sha256: attachments[0]?.sha256 ?? null,
      client_request_id: clientRequestId,
    })
    return { outcome: 'non_bill_warning', drafts: [draft], message: core.nonBillReason ?? undefined }
  }

  const statements = core.statements.length > 0 ? core.statements : [basePayload]
  const multiCardBatch = isMultiCardStatementBatch(statements)
  const cardCurrency =
    statements.length > 1 && !multiCardBatch ? await selectedCardCurrency(input.card_id) : undefined

  // 自动匹配信用卡：对未指定卡片（或多卡长截图批次）的每条账单调用共享归属解析器。
  const needsAutoAttribution = statements.some(
    s => !s.card_id && Boolean(s.bank_name?.trim()) && (multiCardBatch || !input.card_id),
  )
  let holderScope: Awaited<ReturnType<typeof loadHolderScope>> | undefined
  let userRules: Awaited<ReturnType<typeof loadUserEmailRules>> | undefined
  if (needsAutoAttribution) {
    try {
      const db = getDb()
      ;[holderScope, userRules] = await Promise.all([
        loadHolderScope(db, userId),
        loadUserEmailRules(db, userId),
      ])
    } catch {
      holderScope = undefined
      userRules = undefined
    }
  }

  const draftInputs: CreateDraftInput[] = []
  for (let index = 0; index < statements.length; index++) {
    const statement = statements[index]
    const normalizedStmt = normalizeCurrency(
      {
        ...basePayload,
        ...statement,
        attachment_ids: attachments.map(item => item.record.id),
      },
      core.parser === 'core' ? undefined : 'CNY',
    )

    let cardId: string | null =
      statement.card_id ??
      (!multiCardBatch &&
      (statements.length === 1 || (cardCurrency && normalizedStmt.currency === cardCurrency))
        ? (input.card_id ?? null)
        : null)
    let holderId: string | null = input.holder_id ?? null
    let attributionSource: AttributionSource = input.holder_id ? 'manual' : 'unknown'
    let attributionTrusted = !!input.holder_id
    let candidateCardIds = normalizedStmt.candidate_card_ids

    if (!cardId && holderScope && normalizedStmt.bank_name?.trim()) {
      try {
        const attribution = await resolveBillAttribution(
          getDb(),
          {
            userId,
            statement: {
              ...normalizedStmt,
              is_bill: true,
              bank_name: normalizedStmt.bank_name ?? undefined,
              bill_amount: normalizedStmt.bill_amount ?? undefined,
            } as ParsedStatementItem,
            defaultHolderId: input.holder_id ?? undefined,
          },
          holderScope,
          userRules,
        )
        if (attribution.cardId) {
          cardId = attribution.cardId
          holderId = attribution.holderId ?? holderId
          attributionSource = attribution.source
          attributionTrusted = attribution.trusted
        } else if (attribution.holderId && !holderId) {
          holderId = attribution.holderId
          attributionSource = attribution.source
          attributionTrusted = attribution.trusted
        }
        if (attribution.candidateCardIds.length > 0) {
          candidateCardIds = attribution.candidateCardIds
        }
      } catch {
        // 自动归属失败不阻断草稿创建，保留手工选卡能力
      }
    }

    draftInputs.push({
      created_by: userId,
      card_id: cardId,
      holder_id: holderId,
      source_type: sourceType,
      raw_text: rawText,
      file_ref: attachments[0]?.record.id ?? null,
      parsed_payload: {
        ...normalizedStmt,
        card_id: cardId ?? undefined,
        ...(candidateCardIds?.length ? { candidate_card_ids: candidateCardIds } : {}),
      },
      confidence: statement.confidence ?? null,
      parse_status: 'ready',
      attribution_source: attributionSource,
      attribution_trusted: attributionTrusted,
      batch_id: batchId,
      source_label: attachments[0]?.record.file_name ?? '文本导入',
      file_sha256: attachments[0]?.sha256 ?? null,
      // The unique request key identifies the whole batch through its first row.
      client_request_id: index === 0 ? clientRequestId : null,
    })
  }

  let drafts: BillImportDraft[]
  try {
    drafts = await createDrafts(draftInputs)
  } catch (error) {
    const concurrentReplay = await findReplay()
    if (concurrentReplay) return concurrentReplay
    throw error
  }

  // 原位解锁后立即写密码本（HUB-154 §3.2 unlock 契约的导入侧等价路径）。
  if (input.save_password_to_vault && input.pdf_password) {
    await createPasswordRule({
      user_id: userId,
      label: input.password_label?.trim() || '导入时保存的月结单密码',
      password: input.pdf_password,
      holder_id: input.holder_id ?? null,
      hint: input.password_hint ?? null,
    })
  }

  return { outcome: 'drafts_created', drafts }
}

// ─── 更新 / 丢弃 ─────────────────────────────────────────────

export async function updateBillImportDraft(
  draftId: string,
  updates: UpdateDraftInput,
  userId?: string,
): Promise<BillImportDraft> {
  const draft = await getBillImportDraftById(draftId, userId)
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new RpcDomainError('VALIDATION_FAILED', '缺少草稿更新参数')
  }
  const pairs: Array<{ column: string; value: unknown }> = []

  if (updates.card_id !== undefined) {
    if (updates.card_id) {
      const { data } = await queryOne<{ id: string }>(
        'SELECT id FROM credit_cards WHERE id = ?',
        [updates.card_id],
      )
      if (!data) throw new RpcDomainError('VALIDATION_FAILED', '所选信用卡不存在')
    }
    pairs.push({ column: 'card_id', value: updates.card_id })
  }
  if (updates.holder_id !== undefined) {
    pairs.push({ column: 'holder_id', value: updates.holder_id })
    if (updates.holder_id) {
      pairs.push({ column: 'attribution_source', value: 'manual' })
      pairs.push({ column: 'attribution_trusted', value: true })
    }
  }
  if (updates.parsed_payload !== undefined) {
    const merged: BillDraftPayload = { ...draft.parsed_payload, ...updates.parsed_payload }
    pairs.push({ column: 'parsed_payload', value: JSON.stringify(merged) })
    // 人工改过字段即视为可入账，清掉历史解析错误。
    pairs.push({ column: 'error_message', value: null })
  }
  if (updates.confidence !== undefined) {
    pairs.push({ column: 'confidence', value: updates.confidence })
  }
  pairs.push({ column: 'updated_at', value: now() })

  const filtered = await filterUpdatePairs('bill_import_drafts', pairs)
  if (!filtered) {
    throw new RpcDomainError('VALIDATION_FAILED', '没有需要更新的字段')
  }
  const { error } = await execute(
    `UPDATE bill_import_drafts SET ${filtered.sets.join(', ')} WHERE id = ?`,
    [...filtered.params, draftId],
  )
  if (error) throw new Error(error.message)
  return getBillImportDraft(draftId)
}

async function maybeCleanupAttachment(fileRef: string | null): Promise<void> {
  if (!fileRef) return
  // 仅当没有其它草稿共享同一原件时才删 R2 对象与附件行。
  const { data: others } = await query<{ id: string }>(
    "SELECT id FROM bill_import_drafts WHERE file_ref = ? AND status != 'discarded' LIMIT 1",
    [fileRef],
  )
  if (others && others.length > 0) return
  const { data: record } = await queryOne<{
    id: string
    storage_path: string
  }>('SELECT id, storage_path FROM record_attachments WHERE id = ?', [fileRef])
  if (!record) return
  try {
    const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined
    if (bucket) await bucket.delete(record.storage_path)
  } catch {
    // R2 删除失败不阻断业务：孤儿文件由 cron 清理。
  }
  await execute('DELETE FROM record_attachments WHERE id = ?', [record.id])
}

async function resolveDraftEmailMetadata(
  draft: BillImportDraft,
  userId?: string,
): Promise<{ fromEmail: string | null; subject: string | null }> {
  const payloadFrom = draft.parsed_payload?.from_email ?? null
  const payloadSubject = draft.parsed_payload?.email_subject ?? null
  if (payloadFrom) {
    return { fromEmail: payloadFrom, subject: payloadSubject }
  }
  const ownerId = userId ?? draft.created_by
  if (!ownerId) return { fromEmail: null, subject: payloadSubject }
  try {
    const { data } = await queryOne<{ from_email: string | null; subject: string | null }>(
      `SELECT from_email, subject FROM gmail_sync_messages
       WHERE draft_id = ? AND user_id = ?
       LIMIT 1`,
      [draft.id, ownerId],
    )
    return {
      fromEmail: data?.from_email ?? null,
      subject: payloadSubject ?? data?.subject ?? null,
    }
  } catch {
    return { fromEmail: null, subject: payloadSubject }
  }
}

export async function discardBillImportDraft(
  draftId: string,
  opts?: DiscardDraftOptions | string,
  userId?: string,
): Promise<void> {
  // 兼容旧调用方（例如直调 discardBillImportDraft(draftId, userId)）与 RPC bindUser: 2 传参。
  const normalizedOpts = typeof opts === 'string' ? undefined : opts
  const effectiveUserId = typeof opts === 'string' ? opts : userId
  const draft = await getBillImportDraftById(draftId, effectiveUserId)
  if (draft.status !== 'draft') {
    throw new RpcDomainError('CONFLICT', '只能丢弃草稿状态的账单')
  }
  const filtered = await filterUpdatePairs('bill_import_drafts', [
    { column: 'status', value: 'discarded' },
    { column: 'updated_at', value: now() },
  ])
  if (!filtered) throw new Error('草稿表缺少可写列')
  const { error } = await execute(
    `UPDATE bill_import_drafts SET ${filtered.sets.join(', ')} WHERE id = ?`,
    [...filtered.params, draftId],
  )
  if (error) throw new Error(error.message)
  await maybeCleanupAttachment(draft.file_ref)

  if (normalizedOpts?.ignore_sender) {
    const ownerId = effectiveUserId ?? draft.created_by
    const { fromEmail } = await resolveDraftEmailMetadata(draft, ownerId)
    const sender = extractSenderEmail(fromEmail)
    if (sender) {
      await createEmailRecognitionRule(
        {
          rule_type: 'ignore_sender',
          sender_email: sender,
          subject_keyword: normalizedOpts.subject_keyword ?? null,
          source_draft_id: draft.id,
        },
        ownerId,
      )
    }
  }
}

const BATCH_SQL_CHUNK_SIZE = 50

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

async function cleanupUnreferencedAttachments(fileRefs: string[]): Promise<void> {
  if (fileRefs.length === 0) return
  try {
    const stillUsed = new Set<string>()
    for (const chunk of chunkArray(fileRefs, BATCH_SQL_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      const { data } = await query<{ file_ref: string }>(
        `SELECT DISTINCT file_ref FROM bill_import_drafts WHERE file_ref IN (${placeholders}) AND status != 'discarded'`,
        chunk,
      )
      for (const row of data ?? []) {
        if (row.file_ref) stillUsed.add(row.file_ref)
      }
    }
    const orphanRefs = fileRefs.filter(ref => !stillUsed.has(ref))
    if (orphanRefs.length === 0) return

    const records: Array<{ id: string; storage_path: string }> = []
    for (const chunk of chunkArray(orphanRefs, BATCH_SQL_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      const { data } = await query<{ id: string; storage_path: string }>(
        `SELECT id, storage_path FROM record_attachments WHERE id IN (${placeholders})`,
        chunk,
      )
      if (data) records.push(...data)
    }
    if (records.length === 0) return

    const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined
    if (bucket) {
      await Promise.allSettled(records.map(record => bucket.delete(record.storage_path)))
    }
    for (const chunk of chunkArray(records.map(r => r.id), BATCH_SQL_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      await execute(`DELETE FROM record_attachments WHERE id IN (${placeholders})`, chunk)
    }
  } catch {
    // 附件清理失败不阻断批量丢弃主流程：孤儿文件由 cron 兜底清理。
  }
}

export async function batchDiscardBillDrafts(
  draftIds: string[],
  userId?: string,
): Promise<{ discarded_count: number; skipped_count: number }> {
  if (!Array.isArray(draftIds)) {
    throw new RpcDomainError('VALIDATION_FAILED', '参数必须是草稿 ID 数组')
  }
  const uniqueIds = Array.from(new Set(draftIds))
  if (uniqueIds.length > 200) {
    throw new RpcDomainError('VALIDATION_FAILED', '单次最多丢弃 200 条草稿')
  }
  for (const draftId of uniqueIds) {
    if (typeof draftId !== 'string' || !draftId) {
      throw new RpcDomainError('VALIDATION_FAILED', '草稿 ID 必须是非空字符串')
    }
  }
  if (uniqueIds.length === 0) {
    return { discarded_count: 0, skipped_count: 0 }
  }

  const rows: Array<{ id: string; created_by: string; status: string; file_ref: string | null }> = []
  for (const chunk of chunkArray(uniqueIds, BATCH_SQL_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(',')
    const { data, error } = await query<{
      id: string
      created_by: string
      status: string
      file_ref: string | null
    }>(
      `SELECT id, created_by, status, file_ref FROM bill_import_drafts WHERE id IN (${placeholders})`,
      chunk,
    )
    if (error) throw new Error(error.message)
    if (data) rows.push(...data)
  }

  if (rows.length !== uniqueIds.length) {
    if (userId) throw new MemberScopeError('无权操作其他用户的导入草稿')
    throw new RpcDomainError('NOT_FOUND', '草稿不存在')
  }
  if (userId && rows.some(row => row.created_by !== userId)) {
    throw new MemberScopeError('无权操作其他用户的导入草稿')
  }

  const conflicting = rows.find(row => row.status !== 'draft' && row.status !== 'discarded')
  if (conflicting) {
    throw new RpcDomainError('CONFLICT', '只能丢弃草稿状态的账单')
  }

  const toDiscard = rows.filter(row => row.status === 'draft')
  const skippedCount = rows.length - toDiscard.length

  if (toDiscard.length > 0) {
    const columns = await tableColumns('bill_import_drafts')
    const hasUpdatedAt = columns.has('updated_at')
    const timestamp = now()
    for (const chunk of chunkArray(toDiscard.map(row => row.id), BATCH_SQL_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      const sql = hasUpdatedAt
        ? `UPDATE bill_import_drafts SET status = 'discarded', updated_at = ? WHERE id IN (${placeholders}) AND status = 'draft'`
        : `UPDATE bill_import_drafts SET status = 'discarded' WHERE id IN (${placeholders}) AND status = 'draft'`
      const params = hasUpdatedAt ? [timestamp, ...chunk] : chunk
      const { error } = await execute(sql, params)
      if (error) throw new Error(error.message)
    }

    const fileRefs = Array.from(
      new Set(toDiscard.map(row => row.file_ref).filter((ref): ref is string => Boolean(ref))),
    )
    await cleanupUnreferencedAttachments(fileRefs)
  }

  return { discarded_count: toDiscard.length, skipped_count: skippedCount }
}

export type ForceClearDraftsScope =
  | 'all'
  | 'parse_failed'
  | 'needs_password'
  | 'ready'
  | 'legacy_ledger'

export interface ForceClearDraftsInput {
  scope?: ForceClearDraftsScope
  parse_statuses?: DraftParseStatus[]
  source_types?: DraftSourceType[]
}

export interface ForceClearDraftsResult {
  cleared_count: number
  remaining_draft_count: number
}

const FORCE_CLEAR_SCOPES: readonly ForceClearDraftsScope[] = [
  'all',
  'parse_failed',
  'needs_password',
  'ready',
  'legacy_ledger',
]

const VALID_PARSE_STATUSES: readonly DraftParseStatus[] = [
  'ready',
  'needs_password',
  'parse_failed',
]

export async function forceClearBillDrafts(
  input: ForceClearDraftsInput = {},
  userId?: string,
): Promise<ForceClearDraftsResult> {
  if (!userId || typeof userId !== 'string') {
    throw new MemberScopeError('无权操作其他用户的导入草稿')
  }
  if (input !== null && input !== undefined && (typeof input !== 'object' || Array.isArray(input))) {
    throw new RpcDomainError('VALIDATION_FAILED', '参数必须是对象')
  }

  const scope: ForceClearDraftsScope = input?.scope ?? 'all'
  if (!FORCE_CLEAR_SCOPES.includes(scope)) {
    throw new RpcDomainError('VALIDATION_FAILED', '无效的强制清除范围')
  }

  const parseStatuses = input?.parse_statuses
  if (parseStatuses !== undefined) {
    if (!Array.isArray(parseStatuses) || parseStatuses.some(st => !VALID_PARSE_STATUSES.includes(st))) {
      throw new RpcDomainError('VALIDATION_FAILED', '无效的解析状态筛选条件')
    }
  }

  const sourceTypes = input?.source_types
  if (sourceTypes !== undefined) {
    if (!Array.isArray(sourceTypes) || sourceTypes.some(st => !DRAFT_SOURCE_TYPES.includes(st))) {
      throw new RpcDomainError('VALIDATION_FAILED', '无效的来源类型筛选条件')
    }
  }

  const columns = await tableColumns('bill_import_drafts')
  const hasParseStatus = columns.has('parse_status')
  const hasUpdatedAt = columns.has('updated_at')

  const conditions: string[] = ['created_by = ?', "status = 'draft'"]
  const params: unknown[] = [userId]

  if (scope === 'parse_failed' || scope === 'needs_password') {
    if (hasParseStatus) {
      conditions.push("COALESCE(parse_status, 'ready') = ?")
      params.push(scope)
    } else {
      conditions.push('1 = 0')
    }
  } else if (scope === 'ready') {
    if (hasParseStatus) {
      conditions.push("COALESCE(parse_status, 'ready') = 'ready'")
    }
  } else if (scope === 'legacy_ledger') {
    conditions.push("source_type = 'legacy_ledger'")
  }

  if (parseStatuses !== undefined) {
    if (parseStatuses.length === 0) {
      conditions.push('1 = 0')
    } else if (hasParseStatus) {
      const placeholders = parseStatuses.map(() => '?').join(',')
      conditions.push(`COALESCE(parse_status, 'ready') IN (${placeholders})`)
      params.push(...parseStatuses)
    } else if (!parseStatuses.includes('ready')) {
      conditions.push('1 = 0')
    }
  }

  if (sourceTypes !== undefined) {
    if (sourceTypes.length === 0) {
      conditions.push('1 = 0')
    } else {
      const placeholders = sourceTypes.map(() => '?').join(',')
      conditions.push(`source_type IN (${placeholders})`)
      params.push(...sourceTypes)
    }
  }

  const whereSql = conditions.join(' AND ')
  const { data: targetRows, error: selectErr } = await query<{ id: string; file_ref: string | null }>(
    `SELECT id, file_ref FROM bill_import_drafts WHERE ${whereSql}`,
    params,
  )
  if (selectErr) throw new Error(selectErr.message)

  const rowsToClear = targetRows ?? []
  if (rowsToClear.length > 0) {
    const timestamp = now()
    for (const chunk of chunkArray(rowsToClear.map(r => r.id), BATCH_SQL_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      const sql = hasUpdatedAt
        ? `UPDATE bill_import_drafts SET status = 'discarded', updated_at = ? WHERE id IN (${placeholders}) AND created_by = ? AND status = 'draft'`
        : `UPDATE bill_import_drafts SET status = 'discarded' WHERE id IN (${placeholders}) AND created_by = ? AND status = 'draft'`
      const updateParams = hasUpdatedAt ? [timestamp, ...chunk, userId] : [...chunk, userId]
      const { error: updateErr } = await execute(sql, updateParams)
      if (updateErr) throw new Error(updateErr.message)
    }

    const fileRefs = Array.from(
      new Set(rowsToClear.map(row => row.file_ref).filter((ref): ref is string => Boolean(ref))),
    )
    await cleanupUnreferencedAttachments(fileRefs)
  }

  const { data: remainingRow, error: countErr } = await queryOne<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM bill_import_drafts WHERE created_by = ? AND status = 'draft'",
    [userId],
  )
  if (countErr) throw new Error(countErr.message)
  return {
    cleared_count: rowsToClear.length,
    remaining_draft_count: Number(remainingRow?.cnt ?? 0),
  }
}

export async function batchRetryParseDrafts(
  draftIds: string[],
  userId?: string,
): Promise<{ succeeded_ids: string[]; failed: Array<{ id: string; error: string }> }> {
  if (!Array.isArray(draftIds)) {
    throw new RpcDomainError('VALIDATION_FAILED', '参数必须是草稿 ID 数组')
  }
  const uniqueIds = Array.from(new Set(draftIds))
  if (uniqueIds.length > 20) {
    throw new RpcDomainError('VALIDATION_FAILED', '单次最多批量重试 20 条草稿')
  }
  for (const draftId of uniqueIds) {
    if (typeof draftId !== 'string' || !draftId) {
      throw new RpcDomainError('VALIDATION_FAILED', '草稿 ID 必须是非空字符串')
    }
  }
  const succeeded_ids: string[] = []
  const failed: Array<{ id: string; error: string }> = []
  for (const draftId of uniqueIds) {
    try {
      const updated = await retryParseDraft(draftId, undefined, userId)
      if (updated.parse_status === 'parse_failed') {
        failed.push({ id: draftId, error: updated.error_message || '解析失败' })
      } else {
        succeeded_ids.push(draftId)
      }
    } catch (err) {
      if (err instanceof MemberScopeError) throw err
      failed.push({ id: draftId, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { succeeded_ids, failed }
}

// ─── 重试 / 解锁 ─────────────────────────────────────────────

export async function retryParseDraft(
  draftId: string,
  opts?: { manual_mode?: boolean; pdf_password?: string },
  userId?: string,
): Promise<BillImportDraft> {
  const draft = await getBillImportDraftById(draftId, userId)
  if (draft.status !== 'draft') {
    throw new RpcDomainError('CONFLICT', '只能重试草稿状态的账单')
  }

  if (opts?.manual_mode) {
    return updateBillImportDraft(draftId, { parsed_payload: { is_bill: true } }, userId)
  }

  await assertUserAiConsent(userId ?? draft.created_by)

  const attachmentIds = draft.parsed_payload.attachment_ids?.length
    ? draft.parsed_payload.attachment_ids
    : draft.file_ref ? [draft.file_ref] : []
  const expected = draft.source_type === 'pdf' || draft.source_type === 'image' ? draft.source_type : 'either'
  const attachments = await loadAttachments(attachmentIds, draft.created_by, expected)

  const core = await runBillImportCore({
    userId: draft.created_by,
    sourceType: expected !== 'either' ? expected : attachments.length ? 'share_ios' : 'text',
    rawText: draft.raw_text,
    attachments: attachments.map(
      (item): BillImportCoreAttachment => ({
        attachmentId: item.record.id,
        fileName: item.record.file_name,
        contentType: item.record.file_type || 'application/octet-stream',
        bytes: item.bytes,
        sha256: item.sha256,
      }),
    ),
    pdfPassword: opts?.pdf_password ?? null,
    holderId: draft.holder_id,
    cardId: draft.card_id,
    previousError: draft.error_message ?? null,
  })

  const pairs: Array<{ column: string; value: unknown }> = []
  const columns = await tableColumns('bill_import_drafts')
  const existingCurrency = draft.parsed_payload.currency
  const isPendingDocument = attachments.length > 0 && draft.parse_status !== 'ready' &&
    columns.has('batch_id') && !existingCurrency
  const splitting = isPendingDocument && core.statements.length > 1
  const cardCurrency = splitting ? await selectedCardCurrency(draft.card_id) : undefined
  const statement = existingCurrency && core.statements.length > 1
    ? core.statements.find(item => item.currency === existingCurrency)
    : core.statements.find(item => cardCurrency && item.currency === cardCurrency) ?? core.statements[0]
  const parseError = core.error || (!statement && core.isBill ? '解析未找到该草稿的币种，请手动核对' : null)
  const timestamp = now()
  const batchId = draft.batch_id ?? uuid()
  const siblings = splitting ? core.statements.filter(item => item !== statement) : []
  const clearCard = splitting && !!draft.card_id && (!cardCurrency || cardCurrency !== statement?.currency)
  const statementPayload = (item: BillDraftPayload) => normalizeCurrency({
    ...draft.parsed_payload,
    ...item,
    attachment_ids: attachments.map(file => file.record.id),
  }, core.parser === 'core' ? undefined : 'CNY')

  if (core.needsPassword) {
    pairs.push({ column: 'parse_status', value: 'needs_password' })
    if (core.passwordHint) pairs.push({ column: 'password_hint', value: core.passwordHint })
    pairs.push({ column: 'error_message', value: null })
  } else if (parseError && !statement) {
    pairs.push({ column: 'parse_status', value: 'parse_failed' })
    pairs.push({ column: 'error_message', value: parseError })
  } else {
    const payload = statement
      ? statementPayload(clearCard ? { ...statement, card_id: undefined } : statement)
      : {
        ...draft.parsed_payload,
        is_bill: false,
        warnings: [core.nonBillReason ?? '未识别到可入账的账单要素'],
      }
    if (clearCard) pairs.push({ column: 'card_id', value: null })
    pairs.push({ column: 'parsed_payload', value: JSON.stringify(payload) })
    pairs.push({ column: 'confidence', value: statement?.confidence ?? null })
    pairs.push({ column: 'parse_status', value: 'ready' })
    pairs.push({ column: 'password_hint', value: null })
    pairs.push({ column: 'error_message', value: null })
    if (siblings.length) pairs.push({ column: 'batch_id', value: batchId })
  }
  pairs.push({ column: 'updated_at', value: timestamp })

  const filtered = await filterUpdatePairs('bill_import_drafts', pairs)
  if (!filtered) throw new Error('草稿表缺少可写列')
  const state = columns.has('parse_status') ? ' AND parse_status = ?' : ''
  const stateParams = columns.has('parse_status') ? [draft.parse_status] : []
  const where = `id = ? AND created_by = ? AND status = 'draft'${state}`
  const whereParams = [draftId, draft.created_by, ...stateParams]
  const { error } = await batch([
    ...siblings.map(item => {
      const insert = draftInsert(draftRow({
        created_by: draft.created_by,
        card_id: item.card_id ?? null,
        holder_id: draft.holder_id,
        source_type: draft.source_type,
        raw_text: draft.raw_text,
        file_ref: draft.file_ref,
        parsed_payload: statementPayload({ ...item, card_id: item.card_id }),
        confidence: item.confidence,
        attribution_source: draft.attribution_source,
        attribution_trusted: draft.attribution_trusted,
        source_label: draft.source_label,
        source_connection_id: draft.source_connection_id,
        batch_id: batchId,
        file_sha256: attachments[0]?.sha256,
      }), columns)
      return {
        sql: `${insert.sql} SELECT ${insert.placeholders} WHERE EXISTS (SELECT 1 FROM bill_import_drafts WHERE ${where})`,
        params: [...insert.params, ...whereParams],
      }
    }),
    {
      sql: `UPDATE bill_import_drafts SET ${filtered.sets.join(', ')} WHERE ${where}`,
      params: [...filtered.params, ...whereParams],
    },
  ])
  if (error) throw new Error(error.message)
  return getBillImportDraft(draftId)
}

/**
 * 加密 PDF 原位解锁（AC-03）：脱密后直接覆盖 R2 原对象，后续 Web/iOS 预览免二次输密。
 * 解密本身由 lib/email-core 的 PDF 管道提供（HUB-155），这里只编排。
 */
export async function unlockEncryptedDraft(
  draftId: string,
  input: UnlockDraftInput,
  userId?: string,
): Promise<{ drafts: BillImportDraft[]; vault_rule_saved: boolean }> {
  const draft = await getBillImportDraftById(draftId, userId)
  if (!input || typeof input !== 'object') {
    throw new RpcDomainError('VALIDATION_FAILED', '缺少解锁参数')
  }
  const password = typeof input.password === 'string' ? input.password : ''
  if (!password) {
    throw new RpcDomainError('VALIDATION_FAILED', '请输入 PDF 密码')
  }
  if (draft.parse_status !== 'needs_password') {
    throw new RpcDomainError('CONFLICT', '该草稿不需要解锁')
  }
  if (!draft.file_ref) {
    throw new RpcDomainError('VALIDATION_FAILED', '该草稿没有可解锁的原始附件')
  }

  const [attachment] = await loadAttachments([draft.file_ref], userId ?? draft.created_by, 'pdf')
  const decrypted = await runPdfDecrypt(attachment.bytes, password)
  if (!decrypted.ok) {
    throw new RpcDomainError(
      'VALIDATION_FAILED',
      decrypted.reason === 'wrong_password' ? '密码错误，请重试' : '该 PDF 加密方式暂不支持解锁',
      { reason: decrypted.reason },
    )
  }

  // 原位覆盖：同一个 storage_path，后续读取不再需要密码。
  const bucket = r2Bucket()
  await bucket.put(attachment.record.storage_path, decrypted.bytes, {
    httpMetadata: { contentType: 'application/pdf' },
  })

  let vaultRuleSaved = false
  if (input.save_to_vault) {
    await createPasswordRule({
      user_id: userId ?? draft.created_by,
      label: input.vault_label?.trim() || '解锁时保存的月结单密码',
      password,
      holder_id: input.vault_holder_id ?? draft.holder_id ?? null,
      bank_id: input.vault_bank_id ?? null,
      bank_keyword: input.vault_bank_keyword ?? null,
      hint: input.vault_hint ?? null,
    })
    vaultRuleSaved = true
  }

  const updated = await retryParseDraft(draftId, undefined, userId)
  return { drafts: await draftsInBatch(updated), vault_rule_saved: vaultRuleSaved }
}

// ─── 确认入账 ────────────────────────────────────────────────

function resolveEffectiveAmount(row: {
  bill_amount: number
  bill_amount_override?: number | null
}): number {
  return effectiveBillAmount(row)
}

async function applyLegacyLedgerPayment(params: {
  draft: BillImportDraft
  billId: string
}): Promise<void> {
  const legacy = params.draft.parsed_payload?.legacy_ledger
  if (params.draft.source_type !== 'legacy_ledger' || !legacy) return
  const paidAmount = Number(legacy.paid_amount || 0)
  if (!(paidAmount > 0)) return

  const { data: billRow } = await queryOne<{ bill_amount: number; bill_amount_override: number | null }>(
    'SELECT bill_amount, bill_amount_override FROM bills WHERE id = ?',
    [params.billId],
  )
  const effective = billRow ? resolveEffectiveAmount(billRow) : 0
  // 0022 的 PAYMENT_EXCEEDS_REMAINING 触发器按「生效金额 + 0.01」设上界，
  // 历史已还金额可能略高于账单金额，这里截断到账单金额以免整笔迁入失败。
  const amount = Math.max(0, Math.min(paidAmount, effective > 0 ? effective : paidAmount))
  if (!(amount > 0)) return

  const { error } = await execute(
    `INSERT OR IGNORE INTO payments (id, bill_id, amount, paid_at, channel, note, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      uuid(),
      params.billId,
      amount,
      legacy.payment_date || now().slice(0, 10),
      '历史邮箱账本迁入',
      legacy.payment_note || null,
      `legacy_ledger_pay:${legacy.ledger_id}`,
    ],
  )
  if (error) throw new Error(error.message)

  const recalc = billStatusRecalcStatement(params.billId)
  await execute(recalc.sql, recalc.params)

  await execute('UPDATE gmail_ledger_entries SET matched_bill_id = ? WHERE id = ?', [
    params.billId,
    legacy.entry_id,
  ])
}

export async function confirmBillImportDraft(
  draftId: string,
  opts?: ConfirmDraftOptions,
  userId?: string,
): Promise<Bill> {
  const draft = await getBillImportDraftById(draftId, userId)
  if (draft.status !== 'draft') {
    throw new RpcDomainError('CONFLICT', '只能确认草稿状态的账单')
  }

  const patch = opts?.patch
  if (patch !== undefined && (patch === null || typeof patch !== 'object' || Array.isArray(patch))) {
    throw new RpcDomainError('VALIDATION_FAILED', '草稿更新参数格式无效')
  }
  if (patch?.card_id) {
    const { data: cardExists } = await queryOne<{ id: string }>(
      'SELECT id FROM credit_cards WHERE id = ?',
      [patch.card_id],
    )
    if (!cardExists) throw new RpcDomainError('VALIDATION_FAILED', '所选信用卡不存在')
  }

  const payload: BillDraftPayload | null =
    patch?.parsed_payload !== undefined
      ? { ...draft.parsed_payload, ...patch.parsed_payload }
      : draft.parsed_payload
  if (payload?.is_bill === false) {
    throw new RpcDomainError('VALIDATION_FAILED', '该草稿不是可入账的账单，请先补全信息')
  }
  const rawAmount: unknown = payload?.bill_amount
  if (
    rawAmount === null ||
    rawAmount === undefined ||
    (typeof rawAmount === 'string' && rawAmount.trim() === '') ||
    !Number.isFinite(Number(rawAmount))
  ) {
    throw new RpcDomainError('VALIDATION_FAILED', '账单金额缺失，请补全后再确认入账')
  }
  const billAmount = Number(rawAmount)
  const noPaymentBill = billAmount <= 0
  const screenshotDraft = isScreenshotDraftSource(draft.source_type, draft.source_label)
  const derivedPeriod = screenshotDraft
    ? resolveStatementPeriodFromBillingDay({
        billMonth: payload?.bill_month,
        statementDate: payload?.statement_date,
        statementDay: payload?.statement_day,
        referenceDate: draft.created_at?.slice(0, 10),
      })
    : {
        billMonth: payload?.bill_month,
        statementDate: payload?.statement_date,
        statementDay: payload?.statement_day ?? null,
      }
  const resolvedBillMonth = derivedPeriod.billMonth?.trim() ?? ''
  const resolvedStatementDate = derivedPeriod.statementDate ?? payload?.statement_date
  if (!resolvedBillMonth || !/^\d{4}-(0[1-9]|1[0-2])$/.test(resolvedBillMonth)) {
    throw new RpcDomainError('VALIDATION_FAILED', '账单月份缺失或格式非法，请补全后再确认入账')
  }
  const rawDueDate = typeof payload.due_date === 'string' ? payload.due_date.trim() : ''
  // 提供了还款日则必须为确切 YYYY-MM-DD；
  // 未提供还款日时：0 元/负金额溢缴款账单放行，截图导入草稿放行（入账时按卡片规则自动推算还款日）。
  if (rawDueDate ? !isExactDueDate(rawDueDate) : !noPaymentBill && !screenshotDraft) {
    throw new RpcDomainError(
      'VALIDATION_FAILED',
      '还款日缺失或不精确，请补全确切的还款截止日后再确认入账',
    )
  }
  const resolvedMinPayment = noPaymentBill ? 0 : (payload.min_payment ?? 0)

  let cardId = patch?.card_id !== undefined ? patch.card_id : draft.card_id
  let quickCreatedHolderId: string | null = null
  if (opts?.quick_create_card) {
    const quick = opts.quick_create_card
    if (!quick?.holder_id || (!quick.card_product_id && !quick.bank_id)) {
      throw new RpcDomainError('VALIDATION_FAILED', '快捷建卡缺少必要信息（持卡人或发卡银行/卡产品）')
    }
    const billingDay = Number(quick.billing_day)
    if (!Number.isInteger(billingDay) || billingDay < 1 || billingDay > 31) {
      throw new RpcDomainError('VALIDATION_FAILED', '账单日必须是 1–31 的整数')
    }
    const cleanedLast4 = normalizeSuggestedLast4(quick.card_number_last4)
    const validLimit = extractValidCreditLimit(quick.credit_limit)
    const createdCard = await createCard({
      holder_id: quick.holder_id,
      card_product_id: quick.card_product_id || undefined,
      bank_id: quick.bank_id || undefined,
      name_override: quick.card_name?.trim() || undefined,
      card_number_last4: cleanedLast4,
      billing_day: billingDay,
      credit_limit: validLimit ?? 0,
      status: 'active',
      card_type: 'credit',
    })
    cardId = createdCard.id
    quickCreatedHolderId = quick.holder_id
  }
  if (!cardId) {
    throw new RpcDomainError('VALIDATION_FAILED', '请先选择信用卡')
  }

  let resolvedDueDate = rawDueDate
  if (!resolvedDueDate) {
    if (noPaymentBill) {
      // 0 元/负金额账单入库即为 paid，若未提供还款日则按账单日或账期 28 日兜底以满足 bills.due_date NOT NULL 约束
      resolvedDueDate = resolvedStatementDate || `${resolvedBillMonth}-28`
    } else {
      // 截图导入未提供还款日：按已匹配/新建信用卡的还款日规则自动推算
      const { data: cardDueCfg } = await queryOne<{
        billing_day: number | null
        override_billing_day: number | null
        override_due_type: string | null
        override_due_value: number | null
        payment_due_type: string | null
        payment_due_value: number | null
      }>(
        `SELECT cc.billing_day, cc.override_billing_day, cc.override_due_type, cc.override_due_value,
                cp.payment_due_type, cp.payment_due_value
         FROM credit_cards cc
         LEFT JOIN card_products cp ON cp.id = cc.card_product_id
         WHERE cc.id = ?`,
        [cardId],
      )
      resolvedDueDate = deriveDueDateForScreenshot({
        billMonth: resolvedBillMonth,
        statementDate: resolvedStatementDate,
        billingDay: cardDueCfg?.override_billing_day ?? cardDueCfg?.billing_day ?? derivedPeriod.statementDay ?? null,
        dueType: cardDueCfg?.override_due_type ?? cardDueCfg?.payment_due_type ?? 'after_billing',
        dueValue: cardDueCfg?.override_due_value ?? cardDueCfg?.payment_due_value ?? 20,
      })
    }
  }

  const existing = await buildDuplicateBillPreview(cardId, resolvedBillMonth)
  if (existing && opts?.conflict_resolution !== 'merge_update') {
    throw new RpcDomainError(
      'CONFLICT',
      `该信用卡在 ${resolvedBillMonth} 已存在账单`,
      {
        reason: 'DUPLICATE_BILL',
        existing_bill: existing,
        draft_bill: {
          bill_month: resolvedBillMonth,
          bill_amount: billAmount,
          min_payment: resolvedMinPayment,
          due_date: resolvedDueDate,
          statement_date: resolvedStatementDate ?? null,
        },
      },
    )
  }

  const items: BillItemInput[] = (payload.items || []).map(item => ({
    transaction_date: item.transaction_date,
    description: item.description,
    amount: item.amount,
    category: item.category,
    currency: item.currency,
    item_type: item.item_type || 'purchase',
    source: 'llm' as const,
    confidence: item.confidence,
    raw_text: item.raw_text,
    metadata: { draft_id: draftId, import_source: draft.source_type },
  }))

  let billId: string
  if (existing) {
    // 合并更新：只写导入列，绝不触碰 *_override（spec 13 的钉住语义），
    // 还款状态由 payments 重算保护（keepPaidStatus 的同口径实现）。
    const stmts: { sql: string; params: unknown[] }[] = [
      {
        sql: `UPDATE bills SET statement_start = ?, statement_end = ?, statement_date = ?,
                bill_amount = ?, min_payment = ?, due_date = ?
         WHERE id = ?`,
        params: [
          payload.statement_start || null,
          payload.statement_end || null,
          resolvedStatementDate || null,
          billAmount,
          resolvedMinPayment,
          resolvedDueDate,
          existing.bill_id,
        ],
      },
    ]

    if (items.length > 0) {
      const existingItem = await queryOne<{ id: string }>(
        'SELECT id FROM bill_items WHERE bill_id = ? LIMIT 1',
        [existing.bill_id],
      )
      if (!existingItem.data) {
        const { data: scopeRow } = await queryOne<{
          card_id: string
          account_id: string | null
          holder_id: string
          currency: string | null
          statement_mode: string | null
          managed_by: string | null
        }>(
          `SELECT b.card_id, b.account_id, cc.holder_id, cp.currency, ca.statement_mode, ch.managed_by
           FROM bills b
           JOIN credit_cards cc ON cc.id = b.card_id
           JOIN card_holders ch ON ch.id = cc.holder_id
           LEFT JOIN card_products cp ON cp.id = cc.card_product_id
           LEFT JOIN credit_accounts ca ON ca.id = b.account_id
           WHERE b.id = ?`,
          [existing.bill_id],
        )
        if (scopeRow) {
          const { statements: itemStatements } = await prepareBillItemInserts(
            existing.bill_id,
            {
              card_id: scopeRow.card_id,
              account_id: scopeRow.account_id,
              holder_id: scopeRow.holder_id,
              currency: scopeRow.currency || 'CNY',
              statement_mode: scopeRow.statement_mode,
              managed_by: scopeRow.managed_by || userId || draft.created_by,
            },
            items,
            userId ?? draft.created_by,
          )
          stmts.push(...itemStatements)
        }
      }
    }

    stmts.push(billStatusRecalcStatement(existing.bill_id))
    const { error } = await batch(stmts)
    if (error) throw new Error(error.message)
    billId = existing.bill_id
  } else {
    const bill = await createBill({
      card_id: cardId,
      bill_month: resolvedBillMonth,
      statement_start: payload.statement_start,
      statement_end: payload.statement_end,
      statement_date: resolvedStatementDate,
      bill_amount: billAmount,
      min_payment: resolvedMinPayment,
      due_date: resolvedDueDate,
      status: noPaymentBill ? 'paid' : 'unpaid',
      items,
    })
    billId = bill.id
  }

  const confirmPairs: Array<{ column: string; value: unknown }> = [
    { column: 'status', value: 'confirmed' },
    { column: 'confirmed_at', value: now() },
  ]
  if (cardId !== draft.card_id) confirmPairs.push({ column: 'card_id', value: cardId })
  const effectiveHolderId = patch?.holder_id !== undefined ? patch.holder_id : quickCreatedHolderId
  if (effectiveHolderId !== null && effectiveHolderId !== undefined) {
    confirmPairs.push({ column: 'holder_id', value: effectiveHolderId })
    if (effectiveHolderId) {
      confirmPairs.push({ column: 'attribution_source', value: 'manual' })
      confirmPairs.push({ column: 'attribution_trusted', value: true })
    }
  } else if (patch?.holder_id === null) {
    confirmPairs.push({ column: 'holder_id', value: null })
  }
  if (patch?.parsed_payload !== undefined) {
    confirmPairs.push({ column: 'parsed_payload', value: JSON.stringify(payload) })
    confirmPairs.push({ column: 'error_message', value: null })
  }
  if (patch?.confidence !== undefined) {
    confirmPairs.push({ column: 'confidence', value: patch.confidence })
  }
  confirmPairs.push({ column: 'confirmed_bill_id', value: billId })
  confirmPairs.push({ column: 'updated_at', value: now() })
  const confirmFiltered = await filterUpdatePairs('bill_import_drafts', confirmPairs)
  if (!confirmFiltered) throw new Error('草稿表缺少可写列')
  const { error: confirmError } = await execute(
    `UPDATE bill_import_drafts SET ${confirmFiltered.sets.join(', ')} WHERE id = ?`,
    [...confirmFiltered.params, draftId],
  )
  if (confirmError) throw new Error(confirmError.message)

  await applyLegacyLedgerPayment({ draft, billId })

  // 附件挂到正式账单上，草稿箱清空后原件仍可预览（HUB-154 §1.4）。
  if (draft.file_ref) {
    await execute(
      `UPDATE record_attachments SET record_type = 'bill', record_id = ? WHERE id = ? AND record_type = 'draft'
       AND NOT EXISTS (SELECT 1 FROM bill_import_drafts WHERE created_by = ? AND file_ref = ? AND status = 'draft')`,
      [billId, draft.file_ref, draft.created_by, draft.file_ref],
    )
  }

  if (opts?.remember_sender_mapping || opts?.remember_bank_alias) {
    const ownerId = userId ?? draft.created_by
    const { fromEmail } = await resolveDraftEmailMetadata(draft, ownerId)
    const sender = extractSenderEmail(fromEmail)
    const bankAlias = payload.bank_name?.trim() || null
    if (opts.remember_sender_mapping && sender) {
      await createEmailRecognitionRule(
        {
          rule_type: 'sender_card_mapping',
          sender_email: sender,
          target_card_id: cardId,
          source_draft_id: draft.id,
        },
        ownerId,
      )
    } else if ((opts.remember_bank_alias || opts.remember_sender_mapping) && bankAlias) {
      await createEmailRecognitionRule(
        {
          rule_type: 'bank_alias_mapping',
          bank_alias: bankAlias,
          target_card_id: cardId,
          source_draft_id: draft.id,
        },
        ownerId,
      )
    }
  }

  const { data: bill } = await queryOne<Bill>('SELECT * FROM bills WHERE id = ?', [billId])
  if (!bill) throw new Error('账单确认失败')
  return bill
}

export async function checkDuplicateBill(cardId: string, billMonth: string): Promise<Bill | null> {
  const mergedAccountId = await resolveMergedAccountId(cardId)
  const { data } = mergedAccountId
    ? await queryOne<Bill>(
        'SELECT * FROM bills WHERE bill_month = ? AND (card_id = ? OR account_id = ?) LIMIT 1',
        [billMonth, cardId, mergedAccountId],
      )
    : await queryOne<Bill>(
        'SELECT * FROM bills WHERE card_id = ? AND bill_month = ? LIMIT 1',
        [cardId, billMonth],
      )
  return data
}

// ─── 历史邮箱账本 → 草稿箱（AC-09） ───────────────────────────

interface LegacyLedgerRow {
  id: string
  ledger_id: string
  bank: string
  account_tail: string | null
  currency: string | null
  statement_amount: number
  minimum_payment: number | null
  due_date: string | null
  statement_date: string | null
  subject: string | null
  evidence: string | null
  cardholder_name: string | null
  is_overpayment: number | boolean | null
  amount_direction: string | null
  manually_priced: number | boolean | null
  paid_amount: number | null
  payment_status: string | null
  payment_date: string | null
  payment_note: string | null
  matched_card_id: string | null
  matched_bill_id: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

function flag(value: unknown): boolean {
  return value === 1 || value === true
}

/**
 * 把历史 `gmail_ledger_entries` 里「未关联正式账单」的条目幂等转入草稿箱。
 * 与 0036 迁移同一套分流规则（已关联归档 / 溢缴款与附属卡噪音跳过 / 同卡同期
 * 去重保留已还最高的一条），区别是这里按用户执行、可重复调用（AC-09）。
 */
export async function migrateLegacyLedgerToDrafts(
  userId?: string,
): Promise<{ migrated: number; skipped: number }> {
  if (!userId) throw new MemberScopeError('未登录，无法迁移历史邮箱账本')

  const columns = await tableColumns('gmail_ledger_entries')
  const hasMigrationColumns =
    hasColumn(columns, 'migration_status') && hasColumn(columns, 'migrated_draft_id')

  const { data, error } = await query<LegacyLedgerRow>(
    'SELECT * FROM gmail_ledger_entries WHERE created_by = ? AND matched_bill_id IS NULL',
    [userId],
  )
  if (error) throw new Error(error.message)
  const rows = (data || []).filter(row => {
    if (!hasMigrationColumns) return true
    const status = (row as LegacyLedgerRow & { migration_status?: string | null }).migration_status
    return !status
  })

  // 1) 噪音：溢缴款 / 贷方余额 / 无账期附属卡明细（人工补录的保留）
  const priced = rows.filter(row => Number(row.statement_amount || 0) > 0)
  const signal = priced.filter(row => {
    if (flag(row.is_overpayment)) return false
    if ((row.amount_direction || '') === 'credit') return false
    if (!flag(row.manually_priced) && !row.due_date && !row.statement_date) return false
    return true
  })

  // 2) 同卡同期同金额去重：保留已还金额最高、最新的一条
  const groups = new Map<string, LegacyLedgerRow[]>()
  for (const row of signal) {
    const key = JSON.stringify([
      row.bank,
      row.account_tail || '',
      row.due_date || row.statement_date || '',
      row.statement_amount,
    ])
    const bucket = groups.get(key)
    if (bucket) bucket.push(row)
    else groups.set(key, [row])
  }
  const keep: LegacyLedgerRow[] = []
  for (const bucket of groups.values()) {
    bucket.sort((a, b) => {
      const paidDiff = Number(b.paid_amount || 0) - Number(a.paid_amount || 0)
      if (paidDiff !== 0) return paidDiff
      return String(b.updated_at).localeCompare(String(a.updated_at))
    })
    keep.push(bucket[0])
  }

  // 3) 无金额条目同样要进草稿箱（原 UI 的「待补金额」），但单独成组
  const unpriced = rows.filter(row => Number(row.statement_amount || 0) <= 0)

  let migrated = 0
  const draftIds: string[] = []
  for (const row of [...keep, ...unpriced]) {
    const draftId = `draft_leg_${row.id}`
    const { data: existing } = await queryOne<{ id: string }>(
      'SELECT id FROM bill_import_drafts WHERE id = ?',
      [draftId],
    )
    if (existing) {
      draftIds.push(row.id)
      continue
    }
    const amount = Number(row.statement_amount || 0)
    const payload: BillDraftPayload = {
      is_bill: true,
      bank_name: row.bank,
      card_last4: row.account_tail,
      currency: row.currency || 'CNY',
      bill_amount: amount > 0 ? amount : null,
      min_payment: Number(row.minimum_payment || 0) > 0 ? Number(row.minimum_payment) : null,
      due_date: row.due_date,
      due_date_status: row.due_date ? 'exact' : 'missing',
      statement_date: row.statement_date ?? undefined,
      bill_month: (row.statement_date || row.due_date || '').slice(0, 7) || undefined,
      holder_hint: row.cardholder_name,
      warnings: [
        ...(amount <= 0 ? ['原邮件无金额，请补录后确认入账'] : []),
        ...(!row.due_date ? ['缺少确切还款截止日，请补全后确认入账'] : []),
      ],
      legacy_ledger: {
        entry_id: row.id,
        ledger_id: row.ledger_id,
        paid_amount: Number(row.paid_amount || 0),
        payment_status: row.payment_status || '未还款',
        payment_date: row.payment_date,
        payment_note: row.payment_note,
      },
      raw_text: row.evidence || row.subject || undefined,
    }
    await createBillImportDraft({
      id: draftId,
      created_by: userId,
      card_id: row.matched_card_id,
      source_type: 'legacy_ledger',
      source_label: '历史邮箱账本迁入',
      raw_text: row.evidence || row.subject || null,
      parsed_payload: payload,
      confidence: amount > 0 && row.due_date ? 0.8 : 0.4,
      parse_status: 'ready',
      attribution_source: 'unknown',
      attribution_trusted: false,
      client_request_id: `legacy_ledger:${row.id}`,
    })
    migrated++
    draftIds.push(row.id)
  }

  // 4) 回写迁移标记（列不存在时静默跳过：0036 落地后自动生效）
  if (hasMigrationColumns) {
    for (const entryId of draftIds) {
      await execute(
        "UPDATE gmail_ledger_entries SET migration_status = 'migrated_to_draft', migrated_draft_id = ? WHERE id = ? AND matched_bill_id IS NULL",
        [`draft_leg_${entryId}`, entryId],
      )
    }
    const skippedIds = rows
      .filter(row => !draftIds.includes(row.id))
      .map(row => row.id)
    for (const entryId of skippedIds) {
      await execute(
        "UPDATE gmail_ledger_entries SET migration_status = 'skipped_noise' WHERE id = ? AND matched_bill_id IS NULL",
        [entryId],
      )
    }
  }

  return { migrated, skipped: rows.length - draftIds.length }
}
