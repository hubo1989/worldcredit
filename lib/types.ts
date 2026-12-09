import type { BillItemType, SpendCategory } from './finance/categories'
import type { BillItemSource } from './finance/bill-item-import'

export type { BillItemType, SpendCategory } from './finance/categories'
export type { BillItemSource, BillItemInput } from './finance/bill-item-import'

/**
 * 银行目录
 */
export interface Bank {
  id: string
  name: string
  /** 简称（如「招行」）。列表窄栏与卡片标题用；与 full_name 是两端。 */
  short_name?: string
  full_name?: string
  logo_url?: string
  country: string
  customer_service_phone?: string
  website_url?: string
  /** 额度模式：independent=每卡独立额度 / shared=多卡共享额度（额度是一个池不叠加） */
  quota_mode?: 'independent' | 'shared'
  /** 账单模式：independent=每卡单独账单 / merged=多卡合并账单（同银行多卡合一张账单） */
  statement_mode?: 'independent' | 'merged'
  is_active: boolean
  created_at: string
}

/**
 * 信用卡产品目录
 */
export interface CardProduct {
  id: string
  country: string
  bank_id?: string
  bank_name: string
  card_name: string
  card_image_id?: string
  description_md?: string
  apply_url?: string
  rewards_summary?: string
  currency: string
  payment_due_type: 'fixed' | 'after_billing' | 'fixed_before_billing'
  payment_due_value: number
  annual_fee?: number
  annual_fee_waiver?: string
  /** 所属银行的额度模式（从 banks.quota_mode 联查带出，供用户侧分组展示） */
  bank_quota_mode?: 'independent' | 'shared'
  /** 所属银行的账单模式（从 banks.statement_mode 联查带出） */
  bank_statement_mode?: 'independent' | 'merged'
  /** 0043：外币手续费率（0.015 = 1.5%），未配置为 null */
  ftf_rate?: number | null
  /** 0043：免外币手续费的币种代码 JSON 数组（如 ["USD","HKD"]） */
  fx_free_currencies_json?: string | null
  /** 0043：分类回报规则 RewardRulesV1（JSON 字符串，未配置为 null） */
  reward_rules_json?: string | null
  /** 0043：年费周期类型 */
  annual_fee_cycle_type?:
    | 'none'
    | 'anniversary_issued'
    | 'anniversary_activated'
    | 'calendar_year'
    | 'custom_date'
    | null
  /** 0043：免年费规则模板 AnnualFeeWaiverRuleV1（JSON 字符串） */
  annual_fee_waiver_rules_json?: string | null
  /** 0043：管理员最后一次保存结构化规则的时间；非空时任何回填脚本都不得覆盖 */
  rules_updated_at?: string | null
  is_active: boolean
  created_at: string
}

/**
 * 卡产品权益
 */
export interface Benefit {
  id: string
  card_product_id: string
  name: string
  description?: string
  quota: number
  period: 'yearly' | 'monthly' | 'one_time'
  reset_month?: number
  expiry_date?: string
  created_at: string
}

/**
 * 优惠活动
 */
export interface Promo {
  id: string
  card_product_id?: string
  bank_name: string
  title: string
  description?: string
  discount_type?: string
  start_date?: string
  end_date?: string
  conditions?: string
  max_uses?: number
  /** 结构化使用规则（前端示例数据/展示用，云端可空） */
  rules?: { category: string; quota: string; channel: string }
  created_at: string
}

/**
 * 用户角色（应用层邮箱判定的逻辑角色，非数据库字段）
 */
export type UserRole = 'admin' | 'member'

/**
 * 应用层用户（自建 wc_user 表，见 lib/permissions.ts 的 toUser）
 */
export interface User {
  id: string
  auth_id: string
  email: string
  name: string
  role: UserRole
  created_at: string
}

/**
 * 持卡人档案
 */
export interface CardHolder {
  id: string
  created_by: string
  auth_user_id?: string | null
  managed_by?: string
  name: string
  phone?: string
  email?: string
  avatar_color: string
  aliases?: string[]
  created_at: string
}

/**
 * 信用账户（多卡统一聚合实体）
 */
export interface CreditAccount {
  id: string
  holder_id: string
  bank_id?: string | null
  bank_name: string
  currency: string
  account_tail?: string | null
  statement_mode: 'merged' | 'independent'
  quota_mode: 'shared' | 'independent'
  shared_credit_limit?: number | null
  billing_day?: number | null
  due_type?: 'fixed' | 'after_billing' | 'fixed_before_billing' | null
  due_value?: number | null
  primary_card_id?: string | null
  label?: string | null
  status: 'active' | 'archived'
  created_at: string
  updated_at: string
}

/**
 * 账单分卡小计（多卡合并账单中单卡归因）
 */
export interface BillCardSubtotal {
  id: string
  bill_id: string
  card_id?: string | null
  card_tail: string
  subtotal_amount: number
  currency?: string | null
  source: 'email' | 'manual'
  created_at: string
}

/**
 * 用户持有的信用卡
 */
export interface CreditCard {
  id: string
  holder_id: string
  account_id?: string | null
  card_product_id: string
  card_number_last4?: string
  credit_limit: number
  /** 用户手动设置的信用额度（非空正数表示已手动设置；NULL 且 credit_limit <= 0 表示未获取） */
  credit_limit_override?: number | null
  billing_day: number
  status: 'active' | 'frozen' | 'cancelled'
  /** 卡类型：信用卡 / 贷款类 */
  card_type: 'credit' | 'loan'
  /** 贷款类专用：每月固定还款日（1-31） */
  loan_due_day?: number
  /** 覆盖卡产品默认账单日（NULL = 使用卡产品默认值） */
  override_billing_day?: number | null
  /** 覆盖还款规则类型 */
  override_due_type?: 'fixed' | 'after_billing' | 'fixed_before_billing' | null
  /** 覆盖还款规则值 */
  override_due_value?: number | null
  /** 卡片名称覆盖（NULL = 使用卡产品默认名称） */
  name_override?: string | null
  /** 年费覆盖（NULL = 使用卡产品默认年费） */
  annual_fee_override?: number | null
  /** 账户模式覆盖：multi=多卡一账户 / single=单卡单账户（NULL = 自动推导） */
  account_mode_override?: 'multi' | 'single' | null
  /** 发卡日（civil date，未知为 null；周年权益锚点用，不映射 created_at） */
  issued_on?: string | null
  /** 激活日（civil date，未知为 null） */
  activated_on?: string | null
  /** 0044：年费周期类型 */
  annual_fee_cycle_type?:
    | 'none'
    | 'anniversary_issued'
    | 'anniversary_activated'
    | 'calendar_year'
    | 'custom_date'
    | null
  /** 0044：下次年费扣费日（YYYY-MM-DD，未知为 null，绝不编造） */
  next_annual_fee_date?: string | null
  /** 0044：年费状态 */
  annual_fee_status?: 'not_applicable' | 'in_progress' | 'waived' | 'paid' | 'unknown' | null
  /** 0044：免年费达标进度 WaiverProgressV1（JSON 字符串） */
  waiver_progress_json?: string | null
  /** 0044：本周期实付年费（用户补录） */
  actual_fee_paid?: number | null
  /** 0044：手动补录的年度返现价值（原卡币种） */
  manual_reward_value?: number | null
  created_at: string
}

/**
 * 账单
 */
export interface Bill {
  id: string
  account_id?: string | null
  card_id: string
  bill_month: string // '2026-03'
  statement_start?: string
  statement_end?: string
  statement_date?: string
  bill_amount: number
  /** 用户手填的金额（优先级高于一切导入来源）。非空时即为「人工钉住」。 */
  bill_amount_override?: number
  /** 用户钉住的最低还款额（spec 13 / 0025）：非空时优先于导入的 min_payment。 */
  min_payment_override?: number
  min_payment?: number
  /** 用户钉住的到期日（spec 13 / 0025）：非空时优先于导入的 due_date。 */
  due_date_override?: string
  /** 用户钉住的账单日（spec 13 / 0025）：非空时优先于导入的 statement_date。 */
  statement_date_override?: string
  due_date: string
  status: 'unpaid' | 'partial' | 'paid' | 'overdue'
  /** 多卡合并账单的分卡小计列表（可选） */
  card_subtotals?: BillCardSubtotal[]
  /** 无卡尾号时通过「银行 + 持卡人 + 币种」唯一匹配自动入账 */
  auto_matched_without_last4?: boolean
  created_at: string
}

export interface BillItem {
  id: string
  bill_id: string
  card_id: string | null
  card_tail: string | null
  transaction_date: string | null
  post_date: string | null
  description: string
  merchant_name: string | null
  category: SpendCategory | null
  amount: number
  currency: string
  item_type: BillItemType
  source: BillItemSource
  confidence: number | null
  raw_text: string | null
  metadata: string | null
  updated_at: string
  created_at: string
}

export interface MerchantCategoryRule {
  id: string
  user_id: string
  normalized_merchant: string
  display_merchant: string
  category: SpendCategory
  updated_at: string
  created_at: string
}

export interface InstallmentPlan {
  id: string
  card_id: string
  source_bill_id?: string | null
  source_item_id?: string | null
  title: string
  plan_type: 'purchase' | 'bill' | 'cash'
  currency: string
  principal_amount: number
  total_periods: number
  paid_periods: number
  fee_mode: 'equal_principal_fee' | 'interest_free' | 'equal_installment_apr'
  fee_charge_mode: 'per_period' | 'upfront'
  fee_rate_per_period?: number | null
  custom_period_fee?: number | null
  apr?: number | null
  start_month: string
  due_day: number
  due_month_offset: 0 | 1
  billing_mode: 'included_in_statement' | 'independent'
  status: 'active' | 'completed' | 'early_settled' | 'cancelled'
  early_settled_at?: string | null
  early_settled_amount?: number | null
  note?: string | null
  created_at: string
  updated_at: string
}

/**
 * 还款记录
 */
export interface Payment {
  id: string
  bill_id: string
  amount: number
  paid_at: string
  channel?: string
  note?: string
  idempotency_key: string
  settled_currency?: string | null
  settled_amount?: number | null
  locked_fx_rate?: number | null
  created_at: string
}

/**
 * 权益使用记录
 */
export interface BenefitUsage {
  id: string
  benefit_id: string
  used_at: string
  note?: string
  created_at: string
}

/**
 * 优惠使用记录
 */
export interface PromoUsage {
  id: string
  promo_id: string
  card_id?: string
  used_at: string
  note?: string
  /** 0044：本次优惠实得返现金额 */
  cashback_amount?: number | null
  /** 0044：返现币种（三字母代码） */
  cashback_currency?: string | null
  created_at: string
}

/**
 * PWA Web Push 订阅
 */
export interface PushSubscription {
  id: string
  user_id: string
  endpoint: string
  p256dh: string
  auth: string
  created_at: string
}

/**
 * 提醒发送日志
 */
export interface ReminderLog {
  id: string
  bill_id?: string
  card_id?: string
  remind_date?: string
  remind_type: '3days' | '1day' | 'due_day' | 'loan_3days' | 'loan_1day' | 'loan_due_day'
  sent_at: string
}

/**
 * 邮件解析日志（账单自动录入审计）
 */
export interface EmailParseLog {
  id: string
  user_id: string
  from_email?: string
  subject?: string
  bill_id?: string
  status: 'success' | 'failed' | 'skipped'
  error_msg?: string
  raw_ai_response?: string
  created_at: string
}

/**
 * 还款日缺失原因枚举（严禁编造日期，无确切日期时归入以下四类）
 */
export type DueDateMissingReasonCode =
  | 'missing_in_email'
  | 'parse_failed'
  | 'ambiguous_or_grace_only'
  | 'unsynced'

export interface CardDueDateEmailEvidence {
  source: 'email_parse_log' | 'gmail_sync' | 'bill_draft'
  id: string
  subject?: string | null
  from_email?: string | null
  created_at: string
  reason_code: DueDateMissingReasonCode
  reason_label: string
  detail: string
}

export interface CardDueDateResolution {
  /** 是否存在邮件或账单人工覆盖提供的确切还款日期（YYYY-MM-DD） */
  has_exact_due_date: boolean
  /** 确切还款日期（YYYY-MM-DD）；无确切日期时为 null，绝不编造 */
  exact_due_date: string | null
  /** 确切还款日期来源：账单邮件落库 / 账单人工覆盖 */
  exact_source: 'bill_email' | 'bill_override' | null
  /** 对应的账单月份（如 '2026-09'） */
  exact_bill_month: string | null
  /** 若无确切账单日期，用户是否在卡片上配置了明确的每月固定还款日（1-31） */
  manual_fixed_day: number | null
  /** 无确切还款日期时的主原因分类 */
  reason_code: DueDateMissingReasonCode | null
  /** 主原因中文标签（邮件未提供 / 解析失败 / 日期模糊/只有宽限期 / 未同步） */
  reason_label: string | null
  /** 面向用户展示的一句话原因汇总 */
  summary: string
  /** 关联邮件/草稿的原因明细 */
  email_evidences: CardDueDateEmailEvidence[]
  /** 四类原因各自的命中邮件数 */
  reason_counts: Record<DueDateMissingReasonCode, number>
}

/**
 * 通用记录附件 metadata。文件保存在 R2 桶 worldcredit-attachments。
 */
export interface RecordAttachment {
  id: string
  record_type: string
  record_id: string
  bucket: string
  storage_path: string
  file_name: string
  file_type?: string
  file_size?: number
  public_url?: string
  uploaded_by?: string
  created_at: string
}

/**
 * 用户自定义显示偏好设置
 */
export interface UserDisplayConfig {
  privacy_mode: boolean
  show_min_payment: boolean
  show_statement_date: boolean
  show_annual_fee: boolean
  show_card_last4: boolean
  default_currency: string
}

export type NotificationCategory =
  | 'bill_due_today'
  | 'payable_due_today'
  | 'bill_due_advance'
  | 'payable_due_advance'
  | 'bill_overdue'
  | 'bill_missing_statement'
  | 'grace_period_longest'
  | 'annual_fee_decision'
  | 'opportunity_expiry'
  | 'opportunity_claim'
  | 'opportunity_activity'
  | 'opportunity_task'
  | 'opportunity_reset'
  | 'opportunity_booking'
  | 'system'

export interface NotificationItemSwitches {
  bill_due_today: boolean
  payable_due_today: boolean
  bill_due_advance: boolean
  payable_due_advance: boolean
  bill_overdue: boolean
  bill_missing_statement: boolean
  grace_period_longest: boolean
  annual_fee_decision: boolean
  opportunity_expiry: boolean
  opportunity_claim: boolean
  opportunity_activity: boolean
  opportunity_task: boolean
  opportunity_reset: boolean
  opportunity_booking: boolean
}

export interface UserNotificationItem {
  id: string
  user_id: string
  notification_key: string
  category: NotificationCategory
  title: string
  body: string | null
  target_url: string | null
  metadata_json: string | null
  sent_at: string
  status: 'sent' | 'failed' | 'skipped'
  error: string | null
  read_at: string | null
  deleted_at: string | null
  push_sent_at: string | null
}

/**
 * 用户自定义提醒规则与通道设置
 */
export interface UserReminderConfig {
  remind_days_before: number[]
  missing_statement_grace_days?: number
  quiet_hours_start?: string
  quiet_hours_end?: string
  enabled_channels: ('web_push' | 'email' | 'webhook')[]
  custom_reminder_email?: string
  /**
   * 全部通知项的细粒度开关（缺省全开，兼容存量配置）
   */
  items?: Partial<NotificationItemSwitches>
  /**
   * 权益提醒子树（Task 14）：深合并 OpportunityReminderConfig 默认值；
   * 旧字段保持原语义，读取时两者并列生效（旧 quiet hours 约束推送时段）。
   */
  opportunities?: Partial<{
    enabled: boolean
    web_push_enabled: boolean
    time_zone: string
    local_time: string
    expiry_days_before: number[]
    activity_days_before: number[]
    claim_days_before: number[]
    task_days_before: number[]
    reset_enabled: boolean
    booking_enabled: boolean
  }>
}

/**
 * 用户全局个性化配置
 */
export interface UserPreferences {
  id?: string
  user_id: string
  display_config: UserDisplayConfig
  reminder_config: UserReminderConfig
  updated_at?: string
}

/* ============================================================
 * AI 助手相关类型
 * ============================================================ */

/**
 * AI 助手页面模式（驱动空状态/加载/错误/对话视图切换）
 */
export type AiPageMode = 'empty' | 'loading' | 'error' | 'conversation'

/**
 * AI 单条对话消息
 */
export interface AiMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  model?: string
  created_at: number
  error?: boolean
}

/**
 * AI 助手欢迎横幅所需的真实个性化上下文
 */
export interface AiWelcomeContext {
  /** 用于问候语的持卡人姓名（优先取第一个持卡人，否则用兜底文案） */
  holderName?: string
  /** 当前用户名下活跃卡数量 */
  cardCount: number
  /** 未结清账单数 */
  pendingBills: number
  /** 已逾期账单数 */
  overdueCount: number
  /** 未来 7 天内到期账单数 */
  dueSoonCount: number
  /** 剩余应还总额（CNY） */
  totalRemaining: number
}

/**
 * 场景化快捷问题分组
 */
export interface ScenarioGroup {
  /** 分组唯一标识，如 'bills' */
  id: string
  /** 分组标题，如 "查账单" */
  title: string
  /** 图标 emoji 或 MUI icon 名 */
  emoji: string
  /** 该分组下的快捷问题列表 */
  questions: string[]
}

// ---------------------------------------------------------------------------
// 信用卡优惠权益台账（opportunities）— 增量导出，客户端安全。
// 行类型在 lib/db/types.ts；这里只导出枚举与共享值类型。
// ---------------------------------------------------------------------------

export type {
  OpportunityActor,
  OpportunityDefinitionKind,
  OpportunityVisibility,
  OpportunityDefinitionStatus,
  OpportunityRuleVerification,
  OpportunityAccountScopeKind,
  OpportunityAccountEligibility,
  OpportunityAccountStatus,
  OpportunityCycleAllocation,
  OpportunityCycleActivationState,
  OpportunityUsageStatus,
  OpportunityEventEntityKind,
  OpportunityEventDeltas,
} from './opportunities/types'
