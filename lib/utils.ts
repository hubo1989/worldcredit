// lib/utils.ts
import { addDays, setDate, addMonths, lastDayOfMonth } from "date-fns";
import type { CreditCard, CardProduct } from "./types";

/**
 * 计算实际账单日（处理 billing_day > 当月最后一天的情况）
 */
export function getActualBillingDate(billingDay: number, month: Date): Date {
  const lastDay = lastDayOfMonth(month).getDate();
  const actualDay = Math.min(billingDay, lastDay);
  return setDate(month, actualDay);
}

/**
 * 返回卡的实际生效账单日（override > CardProduct 默认 billing_day）
 * 注意：billing_day 存在于 CreditCard，不在 CardProduct，故此处只返回 override 或卡自身的 billing_day
 */
export function getEffectiveBillingDay(card: CreditCard): number {
  return card.override_billing_day ?? card.billing_day;
}

/**
 * 返回卡片实际生效的名称（卡级别覆盖 > 卡产品默认）
 */
export function getEffectiveCardName(
  card: Pick<CreditCard, "name_override"> | undefined | null,
  cardProduct: Pick<CardProduct, "card_name"> | undefined | null,
): string {
  return card?.name_override || cardProduct?.card_name || "信用卡";
}

/**
 * 返回卡片实际生效的年费（卡级别覆盖 > 卡产品默认）
 */
export function getEffectiveAnnualFee(
  card: Pick<CreditCard, "annual_fee_override"> | undefined | null,
  cardProduct: Pick<CardProduct, "annual_fee"> | undefined | null,
): number | null {
  if (card?.annual_fee_override != null) return Number(card.annual_fee_override);
  if (cardProduct?.annual_fee != null) return Number(cardProduct.annual_fee);
  return null;
}

/**
 * 返回卡片实际生效的信用额度（正数）；未获取时返回 null，绝不把兼容值 0 当作真实额度。
 *
 * 优先级：credit_limit_override（正数） > credit_limit（正数） > null（未获取）。
 * credit_cards.credit_limit 在数据库与 iOS 离线库中均为 NOT NULL DEFAULT 0，
 * 自动建卡/未填额度时存 0 作为兼容值，展示与计算时必须识别为 null（「未获取」）。
 */
export function getEffectiveCreditLimit(
  card: Pick<CreditCard, "credit_limit" | "credit_limit_override"> | undefined | null,
): number | null {
  if (!card) return null;
  if (card.credit_limit_override != null) {
    const over = Number(card.credit_limit_override);
    if (Number.isFinite(over) && over > 0) return over;
  }
  const raw = Number(card.credit_limit);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return null;
}

/**
 * 卡片信用额度是否已由用户手动设置（持久化在 credit_limit_override）。
 */
export function isCreditLimitManuallySet(
  card: Pick<CreditCard, "credit_limit_override"> | undefined | null,
): boolean {
  if (!card || card.credit_limit_override == null) return false;
  const over = Number(card.credit_limit_override);
  return Number.isFinite(over) && over > 0;
}

/**
 * 返回实际生效的还款规则（优先使用卡级别 override，否则用卡产品默认）
 */
export function getEffectiveDueConfig(
  card: CreditCard,
  cardProduct: CardProduct,
): { type: "fixed" | "after_billing" | "fixed_before_billing"; value: number } {
  if (card.override_due_type != null && card.override_due_value != null) {
    return { type: card.override_due_type, value: card.override_due_value };
  }
  return { type: cardProduct.payment_due_type, value: cardProduct.payment_due_value };
}

/**
 * 计算还款截止日
 *
 * 支持三种 due_type：
 *  - `after_billing`：账单日后 X 天（due_value = 天数）
 *  - `fixed`：每月固定还款日，还款日在账单月的「下一个月」（due_value = 1-31）
 *  - `fixed_before_billing`：还款日是固定日，账单日往前推，还款日在账单月同月（due_value = 1-31）
 *
 * @param card 信用卡（提供 billing_day 及可选 override 字段）
 * @param cardProduct 卡产品（提供默认 payment_due_type / payment_due_value）
 * @param billMonth 账单月份（任意该月内的 Date 即可）
 */
export function getDueDate(card: CreditCard, cardProduct: CardProduct, billMonth: Date): Date {
  const { type, value } = getEffectiveDueConfig(card, cardProduct);
  const effectiveBillingDay = getEffectiveBillingDay(card);

  if (type === "fixed") {
    // 还款日在账单月的下一个月
    const nextMonth = addMonths(billMonth, 1);
    const lastDay = lastDayOfMonth(nextMonth).getDate();
    const actualDay = Math.min(value, lastDay);
    return setDate(nextMonth, actualDay);
  } else if (type === "fixed_before_billing") {
    // 还款日在账单月同月（账单日倒推模式）
    const lastDay = lastDayOfMonth(billMonth).getDate();
    const actualDay = Math.min(value, lastDay);
    return setDate(billMonth, actualDay);
  } else {
    // after_billing：账单日 + X 天
    const billingDate = getActualBillingDate(effectiveBillingDay, billMonth);
    return addDays(billingDate, value);
  }
}

/**
 * 计算贷款类卡的下一个还款日
 * - 今天是还款日 → 返回今天
 * - 今天在还款日之前 → 返回本月该日
 * - 今天在还款日之后 → 返回下月该日
 *
 * @param loanDueDay 每月还款日（1-31）
 * @param today 当前日期（默认 new Date()）
 */
export function getLoanNextDueDate(loanDueDay: number, today: Date = new Date()): Date {
  const d = new Date(today);
  d.setHours(0, 0, 0, 0);

  // 本月实际还款日（处理月末不足的情况）
  const thisMonthLastDay = lastDayOfMonth(d).getDate();
  const thisMonthDueDay = Math.min(loanDueDay, thisMonthLastDay);
  const thisMonthDue = setDate(new Date(d.getFullYear(), d.getMonth(), 1), thisMonthDueDay);

  if (d.getDate() <= thisMonthDue.getDate()) {
    return thisMonthDue;
  }

  // 下月实际还款日
  const nextMonth = addMonths(d, 1);
  const nextMonthLastDay = lastDayOfMonth(nextMonth).getDate();
  const nextMonthDueDay = Math.min(loanDueDay, nextMonthLastDay);
  return setDate(new Date(nextMonth.getFullYear(), nextMonth.getMonth(), 1), nextMonthDueDay);
}

/**
 * 格式化金额
 */
export function formatAmount(amount: number, currency: string = "CNY"): string {
  return new Intl.NumberFormat("zh-CN", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(amount);
}

/**
 * 生成幂等键
 */
export function generateIdempotencyKey(): string {
  return crypto.randomUUID();
}

/**
 * 获取指定时区下的本地日期串（YYYY-MM-DD，默认 Asia/Shanghai）。
 * 解决 Cloudflare Workers / Node 运行在 UTC 环境下，在 00:00-08:00 间比本地日期少一天的问题。
 */
export function getLocalTodayString(
  timeZone: string = "Asia/Shanghai",
  now: Date = new Date(),
): string {
  const dateParts = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, ...dateParts }).format(now);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", ...dateParts }).format(
      now,
    );
  }
}

/**
 * 归一化持卡人别名。
 *
 * D1 把 `card_holders.aliases` 声明为 TEXT，读回来是 JSON 字符串（如
 * `'["呼金堂"]'`）而不是数组；旧 Postgres 形态才是 `text[]`。
 * 组件里存在 `aliases.join('、')`、`aliases.length`、`aliases.forEach` 这类
 * 数组用法，直接吃字符串会抛 `aliases.join is not a function` 并让整页白屏。
 *
 * 在读取边界统一走这个函数，数组与 JSON 字符串两种历史形态都能安全通过；
 * 非 JSON 的脏值按「无别名」处理，宁可少显示也不阻断页面。
 */
export function normalizeAliases(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * 卡片尾号展示：只显示末 4 位。
 *
 * 存储层保留完整尾号原值（大陆/香港卡 4 位、American Express 5 位如 `93001`、
 * 个别 6 位如 `671006`），因为压缩成 4 位会撞车——`71006` 与 `671006` 的末四位
 * 都是 `1006`，截断后两张卡无法区分。因此展示层单独收敛到末 4 位。
 *
 * 仅供展示使用：不要把这个返回值写回数据库，也不要用于匹配/比较。
 * 输入为空或无数字时返回 `''`；不足 4 位时原样返回。
 */
export function formatCardTail(value: string | null | undefined): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : digits;
}

// 账单的生效金额：用户手填值优先于一切导入来源。
//
// 导入方（邮件解析、Gmail 同步、LLM 抽取）只写 bill_amount；用户手填写
// bill_amount_override。两者都存、读取时按优先级合成，导入因此可以继续更新
// 「账单原始值」，而不会覆盖用户已经确认过的数字。
export function effectiveBillAmount(bill: {
  bill_amount?: number | null;
  bill_amount_override?: number | null;
}): number {
  const override = bill.bill_amount_override;
  if (override !== null && override !== undefined) return Number(override);
  return Number(bill.bill_amount || 0);
}

export type PaymentDrivenStatus = "unpaid" | "partial" | "paid" | "overdue";

/**
 * 还款变更（增/改/删）后的账单状态重算，全站唯一口径。
 *
 * 与展示层 computeStatus 的关键差异：没有 `status === 'paid'` 短路——
 * 那个短路让「改低账单金额 / 删还款」后状态永久停在 paid 不可自愈
 * （spec 13 §6.3 的核心缺陷）。这里一律按 Σpayments 与生效金额现场判定：
 *   - 已还 ≥ 生效金额 − 0.01（浮点容差，与金额列 REAL 精度对齐）→ paid
 *   - 有还款未还清 → partial
 *   - 未还清且到期日已过 → overdue
 *   - 其余 → unpaid
 */
export function computePaymentDrivenStatus(
  bill: {
    bill_amount?: number | null;
    bill_amount_override?: number | null;
    due_date: string;
    due_date_override?: string | null;
  },
  totalPaid: number,
): PaymentDrivenStatus {
  const amount = effectiveBillAmount(bill);
  if (totalPaid >= amount - 0.01) return "paid";
  if (totalPaid > 0) return "partial";
  // 逾期判定走生效到期日（billEffectiveDueDate 合成 override），与
  // updateBillStatusChecked 同口径——否则用户先编辑到期日再改还款时，
  // 两条重算路径会对同一账单算出不同状态。
  return diffInCalendarDays(billEffectiveDueDate(bill)) < 0 ? "overdue" : "unpaid";
}

/** 账单初始状态推导：金额 ≤ 0（零账单/溢缴款）无需还款直接判 paid，否则 unpaid。 */
export function deriveInitialBillStatus(billAmount: number): "paid" | "unpaid" {
  return billAmount <= 0 ? "paid" : "unpaid";
}

/**
 * 账单状态重算的 SQL 片段：与 computePaymentDrivenStatus 同一口径
 * （paid → partial → overdue → unpaid），参数顺序 [billId, billId, 今天, billId]。
 * 服务端各写入路径共用这一份，避免 SQL 文本多处漂移。
 */
export function billStatusRecalcStatement(billId: string): {
  sql: string;
  params: [string, string, string, string];
} {
  return {
    sql: `UPDATE bills SET status = CASE
      WHEN (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE bill_id = ?) >= COALESCE(bill_amount_override, bill_amount) - 0.01
      THEN 'paid'
      WHEN (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE bill_id = ?) > 0
      THEN 'partial'
      WHEN COALESCE(due_date_override, due_date) < ?
      THEN 'overdue'
      ELSE 'unpaid'
    END WHERE id = ?`,
    params: [billId, billId, getLocalTodayString(), billId],
  };
}

// 是否被用户手填值钉住（导入不得覆盖）。
export function hasManualBillAmount(bill: { bill_amount_override?: number | null }): boolean {
  return bill.bill_amount_override !== null && bill.bill_amount_override !== undefined;
}

// ── 账单编辑 override 字段族（spec 13 §6.1/§6.2）────────────────────────────
//
// 与 effectiveBillAmount 同一合成规则：用户编辑写 *_override 列，导入方只写
// 原始列，读取时按优先级合成。bill_month / card_id 等身份字段不提供 override——
// UNIQUE(card_id, bill_month) 约束的一半，换卡/换期等于删旧建新。

/** 生效最低还款额：override 优先于导入值。 */
export function billEffectiveMinPayment(bill: {
  min_payment?: number | null;
  min_payment_override?: number | null;
}): number | null {
  const override = bill.min_payment_override;
  if (override !== null && override !== undefined) return Number(override);
  if (bill.min_payment === null || bill.min_payment === undefined) return null;
  return Number(bill.min_payment);
}

/** 生效还款到期日：override 优先于导入值。 */
export function billEffectiveDueDate(bill: {
  due_date: string;
  due_date_override?: string | null;
}): string {
  return bill.due_date_override ?? bill.due_date;
}

/** 生效账单日（出账日）：override 优先于导入值。 */
export function billEffectiveStatementDate(bill: {
  statement_date?: string | null;
  statement_date_override?: string | null;
}): string | null {
  return bill.statement_date_override ?? bill.statement_date ?? null;
}

/**
 * 判定账单是否未出账（日历日口径）：
 * 出账日（优先生效出账日，兜底 statement_end）在今天之后（diffInCalendarDays > 0）即为未出账。
 * 当天出账（diffInCalendarDays === 0）算已出账。
 * 未出账前绝无逾期概念。
 */
export function isBillUnissued(
  bill: {
    statement_date?: string | null;
    statement_date_override?: string | null;
    statement_end?: string | null;
  },
  today: Date = new Date(),
): boolean {
  const stmtDate = billEffectiveStatementDate(bill) || bill.statement_end;
  if (!stmtDate) return false;
  return diffInCalendarDays(stmtDate, today) > 0;
}

/**
 * 计算卡片今日刷卡的免息期与关键日期（今日交易动态口径）
 * 今天交易 → 进下一期账单 → 到该期还款日的天数
 */
export function calculateCardGracePeriod(
  card: CreditCard & { card_product: CardProduct },
  today: Date = new Date(),
) {
  const d = new Date(today);
  d.setHours(0, 0, 0, 0);
  const billingDay = Number(card.override_billing_day ?? card.billing_day ?? 10);
  if (card.card_type === "loan" && card.loan_due_day) {
    const nextDueDate = getLoanNextDueDate(card.loan_due_day, d);
    const diffMs = nextDueDate.getTime() - d.getTime();
    return {
      billingDay,
      nextBillingDate: nextDueDate,
      nextDueDate,
      graceDays: Math.max(1, Math.ceil(diffMs / (24 * 60 * 60 * 1000))),
    };
  }
  let purchaseMonth = new Date(d.getFullYear(), d.getMonth(), 1);
  const effectiveBillingDay = Math.min(
    billingDay,
    new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(),
  );
  // 账单日次日起的交易归下一期：账单日当天刷卡当天出账（多数国内行
  // 口径），当天交易进当期账单、免息最短；账单日后一天刷卡才是最长
  // 免息的第一天（今天 == 账单日 → purchaseMonth 留在本月，当期出账
  // 最早、免息天数最小；今天 == 账单日+1 → 归下一期，免息期最长）。
  if (d.getDate() > effectiveBillingDay) {
    purchaseMonth = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  }
  const nextBillingDate = new Date(
    purchaseMonth.getFullYear(),
    purchaseMonth.getMonth(),
    effectiveBillingDay,
  );
  const nextDueDate = getDueDate(card, card.card_product, purchaseMonth);
  const diffMs = nextDueDate.getTime() - d.getTime();
  return {
    billingDay,
    nextBillingDate,
    nextDueDate,
    graceDays: Math.max(1, Math.ceil(diffMs / (24 * 60 * 60 * 1000))),
  };
}

// 账单日临近判定：距下一次账单日不足 days 天（含当天）时允许手填金额。
// 用账单日而非到期日——出账前金额还是空的，正是需要用户先记一笔的时候。
export function canManuallySetBillAmount(
  billingDay: number,
  today: Date = new Date(),
  days = 5,
): boolean {
  const remaining = daysUntilNextBilling(billingDay, today);
  return remaining >= 0 && remaining < days;
}

// ── 周期性固定支出（房租 / 贷款 / 其他周期应付） ────────────────────────────

export interface PayableCycleConfig {
  cycle_type?: "monthly" | "every_n_months" | "yearly" | null;
  cycle_months?: number | null;
  due_month?: number | null;
  due_day?: number | null;
  anchor_period?: string | null;
  created_at?: string | null;
}

function formatPayableYearMonth(year: number, month1Based: number): string {
  return `${year}-${String(month1Based).padStart(2, "0")}`;
}

function parsePayableYearMonth(period: string | null | undefined): { year: number; month: number } | null {
  if (typeof period !== "string") return null;
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (year < 1970 || year > 2100) return null;
  return { year, month };
}

/** 账期按月平移（months 可正可负），返回 'YYYY-MM'。 */
export function addMonthsToPayablePeriod(period: string, months: number): string {
  const parsed = parsePayableYearMonth(period);
  if (!parsed) {
    const [year, month] = period.split("-").map(Number);
    const next = addMonths(new Date(year, month - 1, 1), months);
    return formatPayableYearMonth(next.getFullYear(), next.getMonth() + 1);
  }
  const totalMonths = parsed.year * 12 + (parsed.month - 1) + months;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (((totalMonths % 12) + 12) % 12) + 1;
  return formatPayableYearMonth(nextYear, nextMonth);
}

/**
 * 某个应付事项在 today 所处的账期（'YYYY-MM'）。
 *
 * - monthly（默认）：按 today 所在月，不做「过了应付日就算下期」的滚动，保留逾期表达；
 * - every_n_months：从起算账期 anchor_period 起每 X 个月一档，落在当前档位内直到下一档开始；
 * - yearly：按每年 due_month 所在月（12 个月一档），未到达首个 anchor_period 前钳制在首期。
 */
export function payablePeriodOf(today: Date = new Date(), cycle?: PayableCycleConfig): string {
  const todayYear = today.getFullYear();
  const todayMonth = today.getMonth() + 1;
  const rawTodayPeriod = formatPayableYearMonth(todayYear, todayMonth);

  if (!cycle || !cycle.cycle_type || cycle.cycle_type === "monthly") {
    return rawTodayPeriod;
  }

  if (cycle.cycle_type === "yearly") {
    const parsedAnchor = parsePayableYearMonth(cycle.anchor_period);
    const dueMonth =
      typeof cycle.due_month === "number" &&
      Number.isInteger(cycle.due_month) &&
      cycle.due_month >= 1 &&
      cycle.due_month <= 12
        ? cycle.due_month
        : parsedAnchor
          ? parsedAnchor.month
          : todayMonth;

    let anchorYear = todayYear;
    if (parsedAnchor && parsedAnchor.month === dueMonth) {
      anchorYear = parsedAnchor.year;
    } else if (typeof cycle.created_at === "string" && cycle.created_at.trim()) {
      const createdDate = new Date(cycle.created_at);
      if (!Number.isNaN(createdDate.getTime())) {
        const createdYear = createdDate.getFullYear();
        const dueDay =
          typeof cycle.due_day === "number" && cycle.due_day >= 1 && cycle.due_day <= 31
            ? cycle.due_day
            : 1;
        const candidateDue = payableDueDate(dueDay, formatPayableYearMonth(createdYear, dueMonth));
        anchorYear = diffInCalendarDays(candidateDue, createdDate) >= 0 ? createdYear : createdYear + 1;
      }
    }

    const anchorPeriod = formatPayableYearMonth(anchorYear, dueMonth);
    const diffMonths = (todayYear - anchorYear) * 12 + (todayMonth - dueMonth);
    if (diffMonths < 0) return anchorPeriod;
    const cyclesElapsed = Math.floor(diffMonths / 12);
    return formatPayableYearMonth(anchorYear + cyclesElapsed, dueMonth);
  }

  // every_n_months
  const step =
    typeof cycle.cycle_months === "number" &&
    Number.isInteger(cycle.cycle_months) &&
    cycle.cycle_months >= 2
      ? cycle.cycle_months
      : 1;
  if (step <= 1) return rawTodayPeriod;

  let anchor = parsePayableYearMonth(cycle.anchor_period);
  if (!anchor && typeof cycle.created_at === "string") {
    const createdDate = new Date(cycle.created_at);
    if (!Number.isNaN(createdDate.getTime())) {
      anchor = { year: createdDate.getFullYear(), month: createdDate.getMonth() + 1 };
    }
  }
  if (!anchor) {
    anchor = { year: todayYear, month: todayMonth };
  }

  const anchorStr = formatPayableYearMonth(anchor.year, anchor.month);
  const diffMonths = (todayYear - anchor.year) * 12 + (todayMonth - anchor.month);
  if (diffMonths < 0) return anchorStr;
  const cyclesElapsed = Math.floor(diffMonths / step);
  return addMonthsToPayablePeriod(anchorStr, cyclesElapsed * step);
}

/** 某账期内该应付事项的到期日（处理 due_day > 当月天数，如 31 日或平年 2 月 29 日）。 */
export function payableDueDate(dueDay: number, period: string): Date {
  const [year, month] = period.split("-").map(Number);
  const monthDate = new Date(year, month - 1, 1);
  return getActualBillingDate(dueDay, monthDate);
}

/** 当前账期的下一期（'YYYY-MM'）：每月 +1 月，每 X 月 +X 月，每年同月（年份 +1）。 */
export function nextPayablePeriodOf(period: string, cycle?: PayableCycleConfig): string {
  if (!cycle || !cycle.cycle_type || cycle.cycle_type === "monthly") {
    return addMonthsToPayablePeriod(period, 1);
  }
  if (cycle.cycle_type === "yearly") {
    const parsed = parsePayableYearMonth(period);
    const baseYear = parsed ? parsed.year : Number(period.split("-")[0]);
    const fallbackMonth = parsed ? parsed.month : Number(period.split("-")[1]);
    const month =
      typeof cycle.due_month === "number" &&
      Number.isInteger(cycle.due_month) &&
      cycle.due_month >= 1 &&
      cycle.due_month <= 12
        ? cycle.due_month
        : fallbackMonth;
    return formatPayableYearMonth(baseYear + 1, month);
  }
  const step =
    typeof cycle.cycle_months === "number" &&
    Number.isInteger(cycle.cycle_months) &&
    cycle.cycle_months >= 2
      ? cycle.cycle_months
      : 1;
  return addMonthsToPayablePeriod(period, step);
}

/**
 * 推导下一期到期日：
 *   - monthly：下月同日（月末收拢）；
 *   - every_n_months：间隔 X 个月后的同日（月末收拢）；
 *   - yearly：次年同月同日（如闰年 02-29 → 平年 02-28，遇闰年恢复 02-29）。
 */
export function nextPayableDueDate(
  dueDay: number,
  period: string,
  cycle?: PayableCycleConfig,
): Date {
  return payableDueDate(dueDay, nextPayablePeriodOf(period, cycle));
}

/**
 * 账单页卡片排序分组：逾期(0) → 待还款(1) → 其他(2)。
 *
 * 分组优先级是固定的，与用户选择的排序方式无关——排序方式只决定组内顺序。
 * 「部分还款」仍欠着钱，因此与「待还款」同组；只有未出账单/已结清落到最后一组。
 *
 * 之所以要固定分组：只按免息期或还款日排序时，一笔刚到期的账单会和一堆
 * 未出账单的卡混在一起，用户得逐张翻才能看出哪张该还。
 */
export type CardUrgencyStatus = "overdue" | "unpaid" | "partial" | "unissued";

export function cardUrgencyRank(status: CardUrgencyStatus): number {
  if (status === "overdue") return 0;
  if (status === "unpaid" || status === "partial") return 1;
  return 2;
}

/**
 * 账单距到期日的自然天数差：负数 = 已逾期天数，0 = 今天到期，正数 = 还剩几天。
 *
 * 为什么不用毫秒差：'2026-09-16' 这种无时区的日期串按 UTC 解析，在东八区会
 * 落回本地当天 08:00。直接用 (target - now) / 86400000 再取整，在跨日边界会
 * 差一天——用户看到「距离还款日 2 日」而徽章写着「逾期」。
 *
 * 为什么用固定业务时区而不是进程本地时区：生产跑在 Cloudflare Workers（UTC）、
 * CI 也是 UTC，用户却在中国。若按进程时区取「今天」，UTC 下东八区凌晨
 * 00:00-08:00 会比用户日历日早一天，出账日当天被误判为「未出账」。因此两侧
 * 都归一到 Asia/Shanghai 的日历日（与 getLocalTodayString 同口径）再相减，
 * 行为在任何运行时区下一致。date-only 字符串（YYYY-MM-DD）本身就是日历日，
 * 直接透传不经过时区换算。
 */
export function diffInCalendarDays(target: string | Date, today: Date = new Date()): number {
  const BUSINESS_TIME_ZONE = "Asia/Shanghai";
  const calendarDay = (input: string | Date): string => {
    if (typeof input === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input)) return input;
    return getLocalTodayString(BUSINESS_TIME_ZONE, input as Date);
  };
  const targetDay = calendarDay(target);
  const todayDay = calendarDay(today);
  // 两串都是 YYYY-MM-DD，Date.parse 一律按 UTC 零点解析，差值恒为整日。
  return Math.round((Date.parse(targetDay) - Date.parse(todayDay)) / 86_400_000);
}

/**
 * 真实日历日校验（全站唯一定义）：格式必须是 YYYY-MM-DD，且日子真实存在
 * （2026-02-30、2027-04-31 这类格式对但日子不存在的值必须拦下）。
 * 服务端（bills.server / payments）与前端表单共享这一份，防止校验口径漂移。
 */
export function isValidCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/**
 * 从多张未结清账单里挑出最该关注的一张：已逾期就挑逾期最久的，否则挑最近到期的。
 *
 * 为什么不能直接用第一张：一张卡可能同时挂着早期漏还的账单和刚出的新账单。
 * 只取第一张会让「本期还款日 2027-01-01」旁边写着「逾期 62 日」——日期和天数
 * 指向两张不同的账单，用户无法判断该还哪笔。
 */
export function pickDueReference<T extends { due_date: string }>(
  bills: T[],
  today: Date = new Date(),
): { bill: T; days: number } | null {
  let best: { bill: T; days: number } | null = null;
  for (const bill of bills) {
    const days = diffInCalendarDays(bill.due_date, today);
    if (best === null || days < best.days) {
      best = { bill, days };
    }
  }
  return best;
}

/**
 * 到期距离的展示文案：逾期 X 日 / 今天还款日 / 距离还款日 X 日。
 *
 * 与 bills.server 的 computeStatus 保持同一口径：到期日当天不算逾期
 * （days = 0 是「今天还款日」），只有 days < 0 才进入逾期分支。
 */
export function dueDistanceLabel(days: number): string {
  if (days < 0) return `逾期 ${-days} 日`;
  if (days === 0) return "今天还款日";
  return `距离还款日 ${days} 日`;
}

/**
 * 下一次账单日：本月还没到账单日就用本月，否则用下月。
 *
 * 账单日大于当月天数时按当月最后一天算（2 月 30 日 → 2 月 28/29 日）。
 * 与 bills.server 的 calculateCardGracePeriod 是同一口径，那边算的是
 * 下期还款日，这里只取账单日本身。
 */
export function nextBillingDateOf(billingDay: number, today: Date = new Date()): Date {
  const day = Number.isFinite(billingDay) && billingDay >= 1 ? Math.min(billingDay, 31) : 10;
  const thisMonthDay = Math.min(day, lastDayOfMonth(today).getDate());
  if (today.getDate() <= thisMonthDay) {
    return new Date(today.getFullYear(), today.getMonth(), thisMonthDay);
  }
  const nextMonth = addMonths(today, 1);
  return new Date(
    nextMonth.getFullYear(),
    nextMonth.getMonth(),
    Math.min(day, lastDayOfMonth(nextMonth).getDate()),
  );
}

/** 距下一次账单日还有几天（0 = 今天就是账单日）。 */
export function daysUntilNextBilling(billingDay: number, today: Date = new Date()): number {
  return diffInCalendarDays(nextBillingDateOf(billingDay, today), today);
}

/**
 * 「已过账单日但没收到新账单」提醒（2026-10-20 规则）。
 *
 * 判定：最新一期账单（latestBillMonth）的下一期出账日 = 账单日落在
 * latestBillMonth+1 的那个月；该日期已过 graceDays 天（默认 3 天，容忍账单
 * 邮件晚到）而系统里还没有那一期账单，说明账单至今没进系统——可能是邮件
 * 没转发、解析失败或银行没发。返回已过出账日的天数（>0），不满足返回 null。
 *
 * 基准取「下一期」而不是「本月」：账单落后两个月以上时（连续几期没收到），
 * 「本月账单日过了没」会漏报——10 月的账单日还没到，但 9 月那期早就该到了。
 *
 * 从未收过账单的卡（latestBillMonth 为空）不提醒：没有基线，出账时间
 * 本来就不确定，提醒只会是噪音。
 */
export function missingStatementDays(
  billingDay: number,
  latestBillMonth: string | null,
  today: Date = new Date(),
  graceDays = 3,
): number | null {
  if (!latestBillMonth) return null;
  const [year, month] = latestBillMonth.split("-").map(Number);
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return null;
  // 下一期出账月：latestBillMonth + 1 个月
  const nextMonth = month === 12 ? new Date(year + 1, 0, 1) : new Date(year, month, 1);
  // 账单日大于当月天数时按当月最后一天算（与 nextBillingDateOf 同口径）
  const day = Math.min(
    Number.isFinite(billingDay) && billingDay >= 1 ? Math.min(billingDay, 31) : 1,
    lastDayOfMonth(nextMonth).getDate(),
  );
  const expected = new Date(nextMonth.getFullYear(), nextMonth.getMonth(), day);
  // diffInCalendarDays(expected, today) 是 expected 距今天的差，取负数 = 已过天数
  const daysPast = -diffInCalendarDays(expected, today);
  return daysPast > graceDays ? daysPast : null;
}

/** 账单页排序所需的最小卡片形状（便于单测，不依赖完整 RPC 类型）。 */
export interface BillsListCard {
  status: CardUrgencyStatus;
  billingDay: number;
  /**
   * 今日刷卡可享的免息天数：今天交易 → 进下一期账单 → 到该期还款日的天数
   * （服务端 calculateCardGracePeriod 同口径），无数据时为 0。
   */
  graceDays: number;
  /** 下期账单日（今天交易落在下一期，到这天出账）；无数据时省略。 */
  nextBillingDate?: Date | string;
  /** 下期还款日；服务端给 Date，测试里允许 string（YYYY-MM-DD）。 */
  nextDueDate: Date | string;
  historyBills: Array<{
    due_date: string;
    computed_status: string;
    days_until_due?: number;
  }>;
  /** 固定支出适配标记：true 表示这是房贷/贷款等按月应付，非信用卡。 */
  payableSource?: boolean;
  /** 超期未获得账单：在未出账单组（tier=2）中排在正常未出账单之前，按 daysPast 降序。 */
  missingStatement?: { daysPast: number } | null;
}

/**
 * 固定支出（房租/贷款等）还款后的下期状态（2026-10-21 规则）。
 *
 * 本期付清后周期滚动到下一期，按距下期还款日的远近分两态：
 *   - ≥30 天：待出账——账单还没生成，出账日 = 还款日 − 30 天；
 *   - <30 天：待还款——进入应付窗口，还款日 = 设置的每月应付日。
 *
 * 与信用卡「出账→还款」节奏对齐：出账前金额未定、不需要行动，
 * 待出账态让用户不会把一个月后的应付误当成眼前要还的钱。
 */
export function payableNextCycleStatus(
  dueDay: number,
  period: string,
  today: Date = new Date(),
  statementLeadDays = 30,
  cycle?: PayableCycleConfig,
): {
  phase: "awaiting_statement" | "awaiting_payment";
  /** awaiting_statement → 出账日；awaiting_payment → 还款日 */
  date: Date;
  /** 距该日期的天数 */
  days: number;
} {
  // 下期还款日按「due_day + 下期账期（含周期步长/每年同月）」算（月末收拢）
  const due = payableDueDate(dueDay, nextPayablePeriodOf(period, cycle));
  const days = diffInCalendarDays(due, today);
  if (days >= statementLeadDays) {
    const statementDate = addDays(due, -statementLeadDays);
    return { phase: "awaiting_statement", date: statementDate, days };
  }
  return { phase: "awaiting_payment", date: due, days };
}

/** 账单页排序模式（对应顶部快捷切换栏）。最近账单日模式已移除——免息期排序已覆盖选卡场景。 */
export type BillsSortMode = "nearest_due" | "max_interest_free";

/**
 * 卡片剩余免息天数：今天刷卡 → 这笔交易落在下一期账单 → 到该期还款日的天数。
 *
 * 口径与卡档账单日/还款规则同源（服务端 nextDueDate），与账单是否已还清无关：
 * 今天的新交易永远进下一期账单，当前未还账单的还款日只约束过去的消费，
 * 不是今天刷卡的免息期。未结清卡曾退化为「距当前还款日」，会把免息期
 * 少算一个账期并让排序失真。
 */
function interestFreeRank(card: BillsListCard, today: Date = new Date()): number {
  if (!card.nextDueDate) return 0;
  return Math.max(0, diffInCalendarDays(new Date(card.nextDueDate), today));
}

/**
 * 按模式比较两张卡片。
 *
 * - max_interest_free：纯按今日刷卡免息天数降序，**不参与「逾期→待还→未出账单」
 *   分组**——这个模式回答的是「现在刷哪张卡最划算」，免息最长的排最前；
 *   逾期/待还卡当前欠款的压力和今天的新交易无关，分组会让 51 天的卡
 *   排到 41 天的卡后面。
 * - nearest_due：保留「逾期 → 待还款 → 未出账单」大分组（欠钱的永远排前面），
 *   组内按距还款日升序。
 */
export function compareBillsListCardsByMode(
  a: BillsListCard,
  b: BillsListCard,
  mode: BillsSortMode,
  today: Date = new Date(),
): number {
  if (mode === "max_interest_free") {
    return interestFreeRank(b, today) - interestFreeRank(a, today);
  }

  const tierA = cardUrgencyRank(a.status);
  const tierB = cardUrgencyRank(b.status);
  if (tierA !== tierB) return tierA - tierB;

  // nearest_due（默认）
  const ka = billsListSortKey(a, today);
  const kb = billsListSortKey(b, today);
  return ka.distance - kb.distance;
}

/**
 * 把固定支出（房贷/贷款/房租等）适配成排序卡片，让它和信用卡一起参与
 * 「逾期 → 待还 → 已结清」的统一排序：
 *   - paid → unissued 组（钱已付清，展示为下期）
 *   - overdue / unpaid → 同名组，用距应付日做组内距离
 *
 * 适配成一个「只有一期账单」的卡片：固定支出按月滚动，本期就是全部。
 */
export function payableToSortCard(
  payable: {
    status: "unpaid" | "paid" | "overdue";
    due_date: string;
    days_until_due: number;
    due_day: number;
    period?: string;
    cycle_type?: "monthly" | "every_n_months" | "yearly" | null;
    cycle_months?: number | null;
    due_month?: number | null;
    anchor_period?: string | null;
  },
  _today: Date = new Date(),
): BillsListCard & { payableSource: true } {
  const status: CardUrgencyStatus = payable.status === "paid" ? "unissued" : payable.status;
  // 下期应付日按「due_day + 下期账期」重算，而不是 due_date 顺延一个月：
  // setMonth 在 10-31 这类日期会溢出成 12-01，收拢口径要求落在 11-30。
  const currentPeriod = payable.period ?? payable.due_date.slice(0, 7);
  const nextDue = payableDueDate(
    payable.due_day,
    nextPayablePeriodOf(currentPeriod, payable),
  );
  return {
    status,
    billingDay: payable.due_day,
    graceDays: 0,
    nextDueDate: nextDue,
    historyBills: [
      {
        due_date: payable.due_date,
        computed_status: payable.status,
        days_until_due: payable.days_until_due,
      },
    ],
    payableSource: true,
  };
}

/** 统一账单列表项：信用卡卡片的排序键已由 billsListSortKey 覆盖，固定支出用适配键。 */
export function unifiedBillSortKey(
  card: BillsListCard,
  today: Date = new Date(),
): { tier: number; distance: number } {
  // 固定支出：paid 落到第 2 组（和未出账单一起），组内按下期应付日距离排
  if ("payableSource" in card && card.payableSource) {
    const tier = cardUrgencyRank(card.status);
    if (card.status === "unissued") {
      return { tier, distance: diffInCalendarDays(card.nextDueDate, today) };
    }
    return { tier, distance: card.historyBills[0]?.days_until_due ?? 0 };
  }
  return billsListSortKey(card, today);
}

/**
 * 统一比较器：信用卡与固定支出混排。
 *
 * - max_interest_free：纯按今日刷卡免息天数降序，不分组（与
 *   compareBillsListCardsByMode 同口径）；固定支出无免息概念，恒排最后。
 * - nearest_due：保留「逾期 → 待还 → 未出账单」大分组，组内按距还款日升序。
 */
export function compareUnifiedBills(
  a: BillsListCard,
  b: BillsListCard,
  mode: BillsSortMode,
  today: Date = new Date(),
): number {
  if (mode === "max_interest_free") {
    // 普通卡片按免息降序（免息最长的在前）；固定支出无免息概念，排最后。
    const rankOf = (c: BillsListCard) =>
      c.payableSource ? Number.MIN_SAFE_INTEGER : interestFreeRank(c, today);
    return rankOf(b) - rankOf(a);
  }

  const tierA = cardUrgencyRank(a.status);
  const tierB = cardUrgencyRank(b.status);
  if (tierA !== tierB) return tierA - tierB;

  // nearest_due（默认）
  return unifiedBillSortKey(a, today).distance - unifiedBillSortKey(b, today).distance;
}

/**
 * 卡片在账单页里的排序键。
 *
 * tier 决定大分组，固定为：逾期(0) → 待还款/部分还款(1) → 未出账单/已结清(2)。
 * distance 是组内的「还有多远」，三个组各自用不同轴，但方向一致——都按
 * 距离升序，于是自然形成：
 *
 *   逾期组：days 为负，升序 = 逾期最长 → 逾期最短
 *   待还款组：days 非负，升序 = 距还款日最近 → 最远
 *   未出账单组：升序 = 距账单日最近 → 最远
 *
 * 逾期/待还款组用 pickDueReference 而不是 activeBill：卡片上显示的「逾期 X 日」
 * 就是拿这张账单算的，排序和显示必须同源，否则可见数字会不单调、看起来像坏了。
 */
export function billsListSortKey(
  card: BillsListCard,
  today: Date = new Date(),
): { tier: number; distance: number } {
  const tier = cardUrgencyRank(card.status);
  if (tier === 2) {
    if (card.missingStatement && Number.isFinite(card.missingStatement.daysPast)) {
      return { tier, distance: -100_000 - card.missingStatement.daysPast };
    }
    return { tier, distance: daysUntilNextBilling(card.billingDay, today) };
  }
  const unpaid = card.historyBills.filter((b) => b.computed_status !== "paid");
  const ref = pickDueReference(unpaid, today);
  // 理论上 tier<2 时一定有未结清账单；真出现空集时给 0，不让它排到最前或最后。
  return { tier, distance: ref ? ref.days : 0 };
}

/** 账单页卡片比较器：先比 tier，再比组内 distance，都按升序。 */
export function compareBillsListCards(
  a: BillsListCard,
  b: BillsListCard,
  today: Date = new Date(),
): number {
  const ka = billsListSortKey(a, today);
  const kb = billsListSortKey(b, today);
  if (ka.tier !== kb.tier) return ka.tier - kb.tier;
  return ka.distance - kb.distance;
}
