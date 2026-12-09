export interface Env {
  DB: D1Database
  ATTACHMENTS?: R2Bucket
  IMAGES?: ImagesBinding
  SESSION_SECRET?: string
  APNS_KEY_P8?: string
  APNS_KEY_ID?: string
  APNS_TEAM_ID?: string
  APNS_BUNDLE_ID?: string
  APNS_ENVIRONMENT?: string
}

export interface AiConfig {
  apiKey: string
  baseURL: string
  model: string
}

export interface BillParseResult {
  is_bill: boolean
  bank_name?: string
  /** Card/account ending as printed in the mail: 4 digits, or 5-6 for Amex. */
  card_last4?: string | null
  bill_amount?: number
  min_payment?: number | null
  /**
   * 邮件白纸黑字写出的当期确切完整还款截止日（YYYY-MM-DD）。
   * 若未提供或仅有宽限期/相对规则，必须为 null，禁止推算或编造。
   */
  due_date?: string | null
  /**
   * 还款日提取状态：
   * - exact：邮件明确给出完整日期 YYYY-MM-DD
   * - ambiguous_or_grace_only：仅给出宽限期（如「账单日后20天」「免息期20天」）或每月固定日无具体年月、日期模糊
   * - missing：邮件未提及还款日
   */
  due_date_status?: 'exact' | 'ambiguous_or_grace_only' | 'missing' | null
  /**
   * 邮件正文明确写出的信用额度（正数）；未提及填 null，禁止推算或编造。
   */
  credit_limit?: number | null
  bill_month?: string
  statement_date?: string | null
  /**
   * 邮件正文明确写出的「账单日」数值（1-31，如「账单日 09」「账单日：每月21日」）。
   * 只认白纸黑字的数值，禁止从账期起止日或还款日推算——邮储 3293 曾把周期首日
   * 22 当账单日写进卡档，就是推算出来的错值。
   */
  statement_day?: number | null
  /**
   * 邮件类型：statement=本期账单/电子对账单；autopay_scheduled=自动还款/扣款
   * 计划通知；payment_reminder=还款提醒；other=其他。非 statement 不建账单
   * （Chase 7491 的 2026-10 重复账单就是 autopay 通知被当成了账单）。
   */
  email_kind?: 'statement' | 'autopay_scheduled' | 'payment_reminder' | 'other' | null
  currency?: string
  confidence?: number
  /**
   * 账单范围：
   * - account_merged: 个人消费账户/多卡统一账单
   * - single_card: 独立单卡账单
   * - unknown: 未知/未指定
   */
  statement_scope?: 'account_merged' | 'single_card' | 'unknown' | null
  /** 账户尾号（若银行区分账户号与卡号） */
  account_tail?: string | null
  /** 分卡消费/应还小计列表 */
  card_subtotals?: Array<{
    card_last4: string
    card_name?: string | null
    amount: number
    currency?: string | null
  }>
  /** 应还公式分解（上期/还款/新增/调整/利息） */
  formula_breakdown?: {
    previous_balance?: number | null
    previous_payment?: number | null
    new_charges?: number | null
    adjustment?: number | null
    interest?: number | null
  } | null
}

export interface BillRow {
  id?: string
  card_id: string
  bill_month: string
  bill_amount: number
  min_payment: number | null
  due_date: string
  statement_date: string | null
  status: 'unpaid' | 'partial' | 'paid' | 'overdue'
}

export interface EmailParseLogRow {
  user_id: string
  from_email: string | null
  subject: string | null
  bill_id: string | null
  status: 'success' | 'failed' | 'skipped'
  error_msg: string | null
  raw_ai_response: string | null
}

// ─── 原始 MIME 解析 ───────────────────────────────────────────────────────────

/** 从原始邮件里解出的附件（字节已按 Content-Transfer-Encoding 还原）。 */
export interface RawAttachment {
  /** 附件文件名；邮件没给名字时是空串。 */
  filename: string
  contentType: string
  bytes: Uint8Array
  disposition?: string | null
  /** Content-ID for embedded MIME resources. */
  contentId: string | null
}

/** 顶层邮件头（未解码原文），供上层解 RFC 2047 与判债主用。 */
export interface RawHeaders {
  from: string | null
  to: string | null
  subject: string | null
  date: string | null
  charset: string | null
  contentType: string
  encoding: string
}

export interface ParsedRawMessage {
  headers: RawHeaders
  /** text/plain 优先，没有才退回去标签后的 text/html，已截断到 8000 字。 */
  text: string
  attachments: RawAttachment[]
}

// ─── 转发账单包 ───────────────────────────────────────────────────────────────

/** 一封嵌套账单邮件解析后的中间结果，尚未落库。 */
export interface NestedBillMessage {
  /** 附件文件名或编号，仅用于日志定位。 */
  label: string
  subject: string | null
  from: string | null
  /** 嵌套邮件的 To 头原文。 */
  to: string | null
  /** 嵌套邮件的 Date 头原文（RFC 2822），50 天启发式用它当收件日期。 */
  date: string | null
  text: string
  /** 从 To 头里解出的显示名（如「张改菊 女士」），取不到为 null。 */
  headerName: string | null
  /** 从正文称呼里解出的名字（如「高敏」），取不到为 null。 */
  bodyName: string | null
  attachments: RawAttachment[]
}

export type AttributionSource =
  | 'unique_card' | 'header_name' | 'body_honorific' | 'pdf_holder_hint'
  | 'connection_default' | 'holder_email' | 'conflict' | 'unknown' | 'manual'

export interface ParsedStatementItem extends BillParseResult {
  holder_hint?: string | null
  warnings?: string[]
  items?: Array<{
    transaction_date?: string
    description: string
    amount: number
    currency?: string
    category?: string
    item_type?: 'purchase' | 'refund' | 'fee' | 'interest'
  }>
}

export interface MultimodalParseEnvelope {
  is_bill: boolean
  email_kind: 'statement' | 'autopay_scheduled' | 'payment_reminder' | 'other'
  non_bill_reason?: string | null
  statements: ParsedStatementItem[]
}

export interface AttributionResolution {
  holderId: string | null
  cardId: string | null
  accountId: string | null
  trusted: boolean
  source: AttributionSource
  candidateCardIds: string[]
  /** 无卡尾号时通过「银行 + 持卡人 + 币种」唯一匹配自动入账 */
  matchedWithoutLast4?: boolean
}
