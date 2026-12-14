import type { BillItemInput } from "../finance/bill-item-import";
import { getBillItems, prepareBillItemInserts, validateBillItemImport } from "./billItems.server";
import { query, queryByChunks, queryOne, execute, batch, uuid, now, today } from "../db";
import type { Bill, BillItem, Payment, CreditCard, CardProduct, BillCardSubtotal, CreditAccount, CardHolder } from "../types";
import {
  getDueDate,
  effectiveBillAmount,
  billEffectiveMinPayment,
  billEffectiveDueDate,
  billEffectiveStatementDate,
  billStatusRecalcStatement,
  deriveInitialBillStatus,
  nextBillingDateOf,
  isValidCalendarDate,
  isBillUnissued,
  calculateCardGracePeriod,
  diffInCalendarDays,
  getLocalTodayString,
} from "../utils";
import { format } from "date-fns";
import { RpcDomainError } from "./errors";
import { buildHolderScopeSql, MemberScopeError } from "./member-scope";
import { getWorkerEnv } from "../db/client";
import { isValidUuid } from "../validation-patterns";
import { validateAndNormalizeFxLock } from "./direction3.shared";
import { currencySymbol } from "../fx";
import {
  DEFAULT_MISSING_STATEMENT_GRACE_DAYS,
  detectMissingStatements,
  normalizeMissingStatementGraceDays,
  type MissingStatementBillRef,
  type MissingStatementDraftRef,
  type MissingStatementSummary,
} from "../missing-statement";

/** 还款汇率锁定的三个可空列；只有客户端显式传入时才参与 INSERT / UPDATE。 */
export interface PaymentFxInput {
  settled_currency?: string | null;
  settled_amount?: number | null;
  locked_fx_rate?: number | null;
}

/** 账单币种（卡产品币种），用于汇率锁定归一与货币符号。 */
async function getBillCurrency(billId: string): Promise<string> {
  const { data, error } = await queryOne<{ currency: string | null }>(
    `SELECT cp.currency FROM bills b
     JOIN credit_cards cc ON cc.id = b.card_id
     LEFT JOIN card_products cp ON cp.id = cc.card_product_id
     WHERE b.id = ?`,
    [billId],
  );
  if (error) throw new Error(error.message);
  return data?.currency || "CNY";
}

export type BillDashboardItem = Bill & {
  card: CreditCard & { card_product: CardProduct };
  payments: Pick<Payment, "id" | "amount" | "paid_at" | "channel" | "note">[];
  attachments?: { id: string; file_name: string; public_url?: string }[];
  paid_amount: number;
  remaining_amount: number;
  days_until_due: number;
  interest_free_days_left: number;
  computed_status: Bill["status"];
  subtotals?: BillCardSubtotal[];
  unallocated_amount?: number;
};

export type BillWithCard = Bill & {
  credit_cards: CreditCard & {
    bank_name?: string;
    card_name?: string;
    card_number_last4?: string;
    card_product?: CardProduct;
  };
  account?: Partial<CreditAccount>;
  account_card_tails?: string;
};

export type PaymentWithBill = Payment & {
  bill: BillWithCard;
};

function withCreditCardProductFields(bill: BillWithCard): BillWithCard {
  const card = bill.credit_cards;
  return {
    ...bill,
    credit_cards: {
      ...card,
      bank_name: card.bank_name ?? card.card_product?.bank_name,
      card_name: card.name_override ?? card.card_name ?? card.card_product?.card_name,
    },
  };
}

function computeStatus(bill: Bill, paidAmount: number): Bill["status"] {
  if (bill.status === "paid") return "paid";
  // 一律用生效金额：用户手填值优先，否则已还金额会跟展示的金额对不上
  // （屏幕上写着 800、状态却按导入的 1200 判定部分还款）。
  const amount = effectiveBillAmount(bill);
  if (amount <= 0 || paidAmount >= amount - 0.01) return "paid";
  if (paidAmount > 0) return "partial";
  // 待出账保护：未出账前绝无逾期概念，状态为 unpaid（统一复用 isBillUnissued 日历日口径）
  if (isBillUnissued(bill)) return "unpaid";
  const dueDate = billEffectiveDueDate(bill) || bill.due_date;
  if (dueDate && diffInCalendarDays(dueDate) < 0) return "overdue";
  return "unpaid";
}

// ---- Row types for JOIN queries ----

interface BillJoinRow extends Record<string, unknown> {
  // bills fields
  id: string;
  account_id: string | null;
  card_id: string;
  bill_month: string;
  statement_start: string | null;
  statement_end: string | null;
  statement_date: string | null;
  statement_date_override: string | null;
  bill_amount: number;
  bill_amount_override: number | null;
  min_payment: number | null;
  min_payment_override: number | null;
  due_date: string;
  due_date_override: string | null;
  status: Bill["status"];
  auto_matched_without_last4?: number | boolean | null;
  created_at: string;
  // credit_cards fields
  cc_id: string | null;
  cc_holder_id: string | null;
  cc_card_product_id: string | null;
  cc_card_number_last4: string | null;
  cc_credit_limit: number | null;
  cc_billing_day: number | null;
  cc_status: string | null;
  cc_card_type: string | null;
  cc_loan_due_day: number | null;
  cc_override_billing_day: number | null;
  cc_override_due_type: string | null;
  cc_override_due_value: number | null;
  cc_name_override: string | null;
  cc_annual_fee_override: number | null;
  cc_created_at: string | null;
  // card_products fields
  cp_id: string | null;
  cp_bank_name: string | null;
  cp_card_name: string | null;
  cp_currency: string | null;
  cp_country: string | null;
  cp_payment_due_type: string | null;
  cp_payment_due_value: number | null;
  cp_is_active: number | null;
  cp_created_at: string | null;
}

function mapJoinRowToDashboard(
  row: BillJoinRow,
  payments: Pick<Payment, "id" | "amount" | "paid_at" | "channel" | "note">[],
  attachments?: { id: string; file_name: string; public_url?: string }[],
): BillDashboardItem {
  const effectiveDueDate = row.due_date_override || row.due_date;
  const effectiveStatementDate = row.statement_date_override || row.statement_date;
  const effectiveMinPayment =
    row.min_payment_override != null ? row.min_payment_override : row.min_payment;
  const bill: Bill = {
    id: row.id,
    account_id: row.account_id ? String(row.account_id) : undefined,
    card_id: row.card_id,
    bill_month: row.bill_month,
    statement_start: row.statement_start || undefined,
    statement_end: row.statement_end || undefined,
    statement_date: effectiveStatementDate || undefined,
    statement_date_override: row.statement_date_override || undefined,
    // 读边界统一把 bill_amount 归一化为「生效金额」（手填值优先）。
    // 让每个消费方自己调用 effectiveBillAmount 是行不通的——本文件与
    // analytics/holders/cards/cron 共有二十多处读取点，漏一处就会两处显示不一致。
    bill_amount: row.bill_amount_override != null ? row.bill_amount_override : row.bill_amount,
    // 手填值原样带出：界面要能显示「已手动设定」并允许改回，
    bill_amount_override: row.bill_amount_override != null ? row.bill_amount_override : undefined,
    min_payment: effectiveMinPayment ?? undefined,
    min_payment_override: row.min_payment_override != null ? row.min_payment_override : undefined,
    due_date: effectiveDueDate,
    due_date_override: row.due_date_override || undefined,
    status: row.status,
    ...(row.auto_matched_without_last4 === 1 || row.auto_matched_without_last4 === true
      ? { auto_matched_without_last4: true }
      : {}),
    created_at: row.created_at,
  };
  const product: CardProduct = row.cp_id
    ? {
        id: row.cp_id,
        country: row.cp_country || "CN",
        bank_name: row.cp_bank_name || "",
        card_name: row.cp_card_name || "",
        currency: row.cp_currency || "CNY",
        payment_due_type: (row.cp_payment_due_type ||
          "after_billing") as CardProduct["payment_due_type"],
        payment_due_value: row.cp_payment_due_value || 20,
        is_active: row.cp_is_active === 1,
        created_at: row.cp_created_at || row.created_at,
      }
    : {
        id: row.cc_card_product_id || "",
        bank_name: "银行卡",
        card_name: "标准信用卡",
        country: "CN",
        currency: "CNY",
        payment_due_type: "after_billing",
        payment_due_value: 20,
        is_active: true,
        created_at: new Date().toISOString(),
      };
  const card: CreditCard & { card_product: CardProduct } = {
    id: row.cc_id || "",
    holder_id: row.cc_holder_id || "",
    card_product_id: row.cc_card_product_id || "",
    card_number_last4: row.cc_card_number_last4 || undefined,
    credit_limit: row.cc_credit_limit || 0,
    billing_day: row.cc_billing_day || 1,
    status: (row.cc_status || "active") as CreditCard["status"],
    card_type: (row.cc_card_type || "credit") as CreditCard["card_type"],
    loan_due_day: row.cc_loan_due_day || undefined,
    override_billing_day: row.cc_override_billing_day || undefined,
    override_due_type: (row.cc_override_due_type as CreditCard["override_due_type"]) || undefined,
    override_due_value: row.cc_override_due_value || undefined,
    name_override: row.cc_name_override || undefined,
    annual_fee_override:
      row.cc_annual_fee_override != null ? row.cc_annual_fee_override : undefined,
    created_at: row.cc_created_at || row.created_at,
    card_product: product,
  };
  const paidAmount = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
  const amount = effectiveBillAmount(bill);
  const days = diffInCalendarDays(effectiveDueDate);
  return {
    ...bill,
    card,
    payments,
    attachments,
    paid_amount: paidAmount,
    remaining_amount: Math.max(0, amount - paidAmount),
    days_until_due: days,
    interest_free_days_left: Math.max(0, days),
    computed_status: computeStatus(bill, paidAmount),
  };
}

export async function getBillsByCard(cardId: string): Promise<Bill[]> {
  const { data, error } = await query<Bill>(
    "SELECT * FROM bills WHERE card_id = ? ORDER BY statement_end DESC",
    [cardId],
  );
  if (error) throw new Error(error.message);
  return data || [];
}

export async function getRecentBills(
  limit = 10,
): Promise<(Bill & { card: CreditCard & { card_product: CardProduct } })[]> {
  const { data, error } = await query<BillJoinRow>(
    `SELECT b.*, cc.id AS cc_id, cc.holder_id AS cc_holder_id, cc.card_product_id AS cc_card_product_id,
            cc.card_number_last4 AS cc_card_number_last4, cc.credit_limit AS cc_credit_limit,
            cc.billing_day AS cc_billing_day, cc.status AS cc_status, cc.card_type AS cc_card_type,
            cc.loan_due_day AS cc_loan_due_day, cc.override_billing_day AS cc_override_billing_day,
            cc.override_due_type AS cc_override_due_type, cc.override_due_value AS cc_override_due_value,
            cc.name_override AS cc_name_override, cc.annual_fee_override AS cc_annual_fee_override,
            cc.created_at AS cc_created_at,
            cp.id AS cp_id, cp.bank_name AS cp_bank_name, cp.card_name AS cp_card_name,
            cp.currency AS cp_currency, cp.country AS cp_country,
            cp.payment_due_type AS cp_payment_due_type, cp.payment_due_value AS cp_payment_due_value,
            cp.is_active AS cp_is_active, cp.created_at AS cp_created_at
     FROM bills b
     JOIN credit_cards cc ON b.card_id = cc.id
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     ORDER BY b.due_date ASC LIMIT ?`,
    [limit],
  );
  if (error) throw new Error(error.message);
  return (data || []).map((row) => {
    const item = mapJoinRowToDashboard(row, []);
    return { ...item, card: item.card };
  });
}

export async function getBillDashboardItems(
  limit = 100,
  userId?: string,
): Promise<BillDashboardItem[]> {
  if (!userId) return [];
  const scope = await buildHolderScopeSql("ch", userId);
  const where = ` WHERE ${scope.sql}`;
  const params: unknown[] = [...scope.params];

  const { data: bills, error } = await query<BillJoinRow>(
    `SELECT b.*, cc.id AS cc_id, cc.holder_id AS cc_holder_id, cc.card_product_id AS cc_card_product_id,
            cc.card_number_last4 AS cc_card_number_last4, cc.credit_limit AS cc_credit_limit,
            cc.billing_day AS cc_billing_day, cc.status AS cc_status, cc.card_type AS cc_card_type,
            cc.loan_due_day AS cc_loan_due_day, cc.override_billing_day AS cc_override_billing_day,
            cc.override_due_type AS cc_override_due_type, cc.override_due_value AS cc_override_due_value,
            cc.name_override AS cc_name_override, cc.annual_fee_override AS cc_annual_fee_override,
            cc.created_at AS cc_created_at,
            cp.id AS cp_id, cp.bank_name AS cp_bank_name, cp.card_name AS cp_card_name,
            cp.currency AS cp_currency, cp.country AS cp_country,
            cp.payment_due_type AS cp_payment_due_type, cp.payment_due_value AS cp_payment_due_value,
            cp.is_active AS cp_is_active, cp.created_at AS cp_created_at
     FROM bills b
     JOIN credit_cards cc ON b.card_id = cc.id
     JOIN card_holders ch ON cc.holder_id = ch.id
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     ${where}
     ORDER BY b.due_date ASC LIMIT ?`,
    [...params, limit],
  );
  if (error) throw new Error(error.message);
  const rawBills = bills || [];
  if (rawBills.length === 0) return [];

  const billIds = rawBills.map((b) => b.id);

  // Batch fetch payments, attachments, and card subtotals (chunked for D1 100-bind limit)
  const [paymentsRes, attachmentsRes, subtotalsRes] = await Promise.all([
    queryByChunks<Payment & { bill_id: string }>(billIds, (chunk, placeholders) => ({
      sql: `SELECT id, bill_id, amount, paid_at, channel, note FROM payments WHERE bill_id IN (${placeholders})`,
      params: chunk,
    })),
    queryByChunks<{ id: string; record_id: string; file_name: string }>(
      billIds,
      (chunk, placeholders) => ({
        sql: `SELECT id, record_id, file_name FROM record_attachments WHERE record_type = 'bill' AND record_id IN (${placeholders})`,
        params: chunk,
      }),
    ),
    queryByChunks<BillCardSubtotal>(billIds, (chunk, placeholders) => ({
      sql: `SELECT * FROM bill_card_subtotals WHERE bill_id IN (${placeholders})`,
      params: chunk,
    })),
  ]);
  if (paymentsRes.error) throw new Error(paymentsRes.error.message);
  if (attachmentsRes.error) throw new Error(attachmentsRes.error.message);
  if (subtotalsRes.error) throw new Error(subtotalsRes.error.message);

  const paymentsByBill: Record<string, NonNullable<typeof paymentsRes.data>> = {};
  for (const p of paymentsRes.data || []) {
    if (!paymentsByBill[p.bill_id]) paymentsByBill[p.bill_id] = [];
    paymentsByBill[p.bill_id].push(p);
  }
  const attachmentsByBill: Record<
    string,
    { id: string; file_name: string; public_url?: string }[]
  > = {};
  for (const a of attachmentsRes.data || []) {
    if (!attachmentsByBill[a.record_id]) attachmentsByBill[a.record_id] = [];
    attachmentsByBill[a.record_id].push({
      id: a.id,
      file_name: a.file_name,
      public_url: `/api/attachments/${a.id}`,
    });
  }
  const subtotalsByBill: Record<string, BillCardSubtotal[]> = {};
  for (const s of subtotalsRes.data || []) {
    if (!subtotalsByBill[s.bill_id]) subtotalsByBill[s.bill_id] = [];
    subtotalsByBill[s.bill_id].push(s);
  }

  return rawBills.map((row) => {
    const item = mapJoinRowToDashboard(
      row,
      (paymentsByBill[row.id] || []).map((p) => ({
        id: p.id,
        amount: p.amount,
        paid_at: p.paid_at,
        channel: p.channel,
        note: p.note,
      })),
      attachmentsByBill[row.id],
    );
    const subs = subtotalsByBill[row.id] || [];
    let unallocated_amount: number | undefined;
    if (subs.length > 0) {
      const subSum = subs.reduce((sum, s) => sum + s.subtotal_amount, 0);
      const diff = item.bill_amount - subSum;
      if (Math.abs(diff) >= 0.01) {
        unallocated_amount = Math.round(diff * 100) / 100;
      }
    }
    return {
      ...item,
      subtotals: subs,
      unallocated_amount,
    };
  });
}

export async function getBillById(id: string): Promise<BillWithCard | null> {
  const { data, error } = await queryOne<BillJoinRow>(
    `SELECT b.*, cc.id AS cc_id, cc.holder_id AS cc_holder_id, cc.card_product_id AS cc_card_product_id,
            cc.card_number_last4 AS cc_card_number_last4, cc.credit_limit AS cc_credit_limit,
            cc.billing_day AS cc_billing_day, cc.status AS cc_status, cc.card_type AS cc_card_type,
            cc.loan_due_day AS cc_loan_due_day, cc.override_billing_day AS cc_override_billing_day,
            cc.override_due_type AS cc_override_due_type, cc.override_due_value AS cc_override_due_value,
            cc.name_override AS cc_name_override, cc.annual_fee_override AS cc_annual_fee_override,
            cc.created_at AS cc_created_at,
            cp.id AS cp_id, cp.bank_name AS cp_bank_name, cp.card_name AS cp_card_name,
            cp.currency AS cp_currency, cp.country AS cp_country,
            cp.payment_due_type AS cp_payment_due_type, cp.payment_due_value AS cp_payment_due_value,
            cp.is_active AS cp_is_active, cp.created_at AS cp_created_at
     FROM bills b
     JOIN credit_cards cc ON b.card_id = cc.id
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     WHERE b.id = ?`,
    [id],
  );
  if (error) throw new Error(error.message);
  if (!data) return null;
  const dashboard = mapJoinRowToDashboard(data, []);
  const billWithCard: BillWithCard = {
    ...dashboard,
    credit_cards: dashboard.card,
  };
  return withCreditCardProductFields(billWithCard);
}

export { calculateCardGracePeriod };

export type { MissingStatementSummary };

export interface CardWithBillsSummary {
  card: CreditCard & { card_product: CardProduct };
  holder_id: string;
  status: "overdue" | "unpaid" | "partial" | "unissued";
  activeBill: BillDashboardItem | null;
  unpaidAmount: number;
  graceDays: number;
  billingDay: number;
  /** 下期账单日（今天交易落在下一期，到这天出账） */
  nextBillingDate: Date;
  nextDueDate: Date;
  historyBills: BillDashboardItem[];
  account?: CreditAccount;
  isAnchorCard?: boolean;
  suppressMissingStatement?: boolean;
  memberCards?: CreditCard[];
  missingStatement?: MissingStatementSummary | null;
}

export async function getCardsWithBillsSummary(userId?: string): Promise<CardWithBillsSummary[]> {
  if (!userId) return [];
  const scope = await buildHolderScopeSql("ch", userId);
  const where = ` WHERE ${scope.sql}`;
  const params: unknown[] = [...scope.params];
  const { data: rawCards, error: cardError } = await query<Record<string, unknown>>(
    `SELECT cc.* FROM credit_cards cc JOIN card_holders ch ON cc.holder_id = ch.id${where} ORDER BY cc.created_at DESC`,
    params,
  );
  if (cardError) throw new Error(cardError.message);

  const cards = (rawCards || []) as unknown as CreditCard[];
  if (cards.length === 0) return [];

  // 联查 credit_accounts
  const accountIds = Array.from(new Set(cards.map((c) => c.account_id).filter(Boolean))) as string[];
  let accountMap: Record<string, CreditAccount> = {};
  if (accountIds.length > 0) {
    const { data: accounts, error: accountsError } = await queryByChunks<CreditAccount>(
      accountIds,
      (chunk, placeholders) => ({
        sql: `SELECT * FROM credit_accounts WHERE id IN (${placeholders})`,
        params: chunk,
      }),
    );
    if (accountsError) throw new Error(accountsError.message);
    if (accounts) {
      accountMap = accounts.reduce((acc, a) => ({ ...acc, [a.id]: a }), {});
    }
  }

  // 按 account_id 聚合同账户成员卡
  const memberCardsByAccountId: Record<string, CreditCard[]> = {};
  for (const c of cards) {
    if (c.account_id) {
      if (!memberCardsByAccountId[c.account_id]) memberCardsByAccountId[c.account_id] = [];
      memberCardsByAccountId[c.account_id].push(c);
    }
  }

  const productIds = Array.from(new Set(cards.map((c) => c.card_product_id).filter(Boolean)));
  let productMap: Record<string, CardProduct> = {};
  if (productIds.length > 0) {
    // 联查 banks 带出银行维度的额度/账单模式，用户侧按银行分组时要区分
    // 共享额度（额度是一个池不叠加）与合并账单（同银行多卡合一张账单）
    const { data: products, error: productsError } = await queryByChunks<CardProduct>(
      productIds,
      (chunk, placeholders) => ({
        sql: `SELECT cp.*, b.quota_mode AS bank_quota_mode, b.statement_mode AS bank_statement_mode
       FROM card_products cp LEFT JOIN banks b ON b.id = cp.bank_id
       WHERE cp.id IN (${placeholders})`,
        params: chunk,
      }),
    );
    if (productsError) throw new Error(productsError.message);
    if (products) {
      productMap = products.reduce((acc, p) => ({ ...acc, [p.id]: p }), {});
    }
  }

  const [allBills, fullBillRefsRes, prefRes, draftsRes] = await Promise.all([
    getBillDashboardItems(500, userId),
    query<MissingStatementBillRef>(
      `SELECT b.id, b.card_id, COALESCE(b.account_id, cc.account_id) AS account_id, b.bill_month
       FROM bills b
       JOIN credit_cards cc ON b.card_id = cc.id
       JOIN card_holders ch ON cc.holder_id = ch.id${where}`,
      params,
    ),
    userId
      ? queryOne<{ reminder_config: string | null }>(
          "SELECT reminder_config FROM user_preferences WHERE user_id = ?",
          [userId],
        )
      : Promise.resolve({ data: null, error: null }),
    query<MissingStatementDraftRef>(
      userId
        ? `SELECT id, card_id, matched_account_id,
                  json_extract(parsed_payload, '$.bill_month') AS bill_month,
                  parse_status
           FROM bill_import_drafts
           WHERE created_by = ? AND status = 'draft'`
        : `SELECT id, card_id, matched_account_id,
                  json_extract(parsed_payload, '$.bill_month') AS bill_month,
                  parse_status
           FROM bill_import_drafts
           WHERE status = 'draft'`,
      userId ? [userId] : [],
    ),
  ]);
  if (fullBillRefsRes.error) throw new Error(fullBillRefsRes.error.message);

  let missingGraceDays = DEFAULT_MISSING_STATEMENT_GRACE_DAYS;
  if (prefRes.data?.reminder_config) {
    try {
      const parsed = JSON.parse(prefRes.data.reminder_config) as {
        missing_statement_grace_days?: unknown;
      };
      missingGraceDays = normalizeMissingStatementGraceDays(parsed.missing_statement_grace_days);
    } catch {
      missingGraceDays = DEFAULT_MISSING_STATEMENT_GRACE_DAYS;
    }
  }

  const missingResult = detectMissingStatements({
    cards: cards.map((card) => ({
      card: {
        ...card,
        card_product: productMap[card.card_product_id] ?? null,
      },
      account: card.account_id ? accountMap[card.account_id] ?? null : null,
    })),
    bills: fullBillRefsRes.data || [],
    drafts: draftsRes.error ? [] : draftsRes.data || [],
    graceDays: missingGraceDays,
  });

  const billsByCardId = new Map<string, BillDashboardItem[]>();
  const billsByAccountId = new Map<string, BillDashboardItem[]>();
  for (const b of allBills) {
    const cid = b.card_id;
    if (!billsByCardId.has(cid)) billsByCardId.set(cid, []);
    billsByCardId.get(cid)!.push(b);

    if (b.account_id) {
      if (!billsByAccountId.has(b.account_id)) billsByAccountId.set(b.account_id, []);
      billsByAccountId.get(b.account_id)!.push(b);
    }
  }

  return cards.map((card) => {
    const product = productMap[card.card_product_id] || {
      id: card.card_product_id,
      bank_name: "银行卡",
      card_name: "标准信用卡",
      country: "CN",
      currency: "CNY",
      payment_due_type: "after_billing" as const,
      payment_due_value: 20,
      is_active: true,
      created_at: new Date().toISOString(),
    };
    const cardWithProduct = { ...card, card_product: product };
    const graceInfo = calculateCardGracePeriod(cardWithProduct);

    const account = card.account_id ? accountMap[card.account_id] : undefined;
    const isMergedAccount = account?.statement_mode === "merged";
    const resolvedCarrierId =
      isMergedAccount && card.account_id
        ? missingResult.carrierCardIdByAccountId.get(card.account_id)
        : undefined;
    const isAnchorCard = !isMergedAccount
      ? true
      : resolvedCarrierId
        ? resolvedCarrierId === card.id
        : account
          ? account.primary_card_id === card.id
          : true;
    const memberCards = card.account_id ? (memberCardsByAccountId[card.account_id] || [card]) : [card];

    // 获取账单列表：合并账户以 account_id 聚合并去重
    let cardBills: BillDashboardItem[];
    if (isMergedAccount && card.account_id) {
      const accBills = billsByAccountId.get(card.account_id) || [];
      const directBills = billsByCardId.get(card.id) || [];
      const seen = new Set<string>();
      cardBills = [];
      for (const b of [...accBills, ...directBills]) {
        if (!seen.has(b.id)) {
          seen.add(b.id);
          cardBills.push(b);
        }
      }
    } else {
      cardBills = billsByCardId.get(card.id) || [];
    }

    const normalizeMonth = (m?: string | null) => {
      if (!m) return "";
      const cleaned = m.replace(/[^0-9]/g, "");
      return cleaned.length === 6 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}` : m;
    };
    const historyBills = [...cardBills].sort((a, b) => {
      const mA = normalizeMonth(a.bill_month);
      const mB = normalizeMonth(b.bill_month);
      if (mA && mB && mA !== mB) {
        return mB.localeCompare(mA);
      }
      if (mA && !mB) return -1;
      if (!mA && mB) return 1;
      const dueA =
        billEffectiveDueDate(a) || a.due_date || a.statement_end || a.statement_date || "2000-01-01";
      const dueB =
        billEffectiveDueDate(b) || b.due_date || b.statement_end || b.statement_date || "2000-01-01";
      const timeA = new Date(dueA).getTime();
      const timeB = new Date(dueB).getTime();
      return timeB - timeA;
    });

    const unpaidBills = historyBills.filter((b) => b.computed_status !== "paid");
    const activeBill = unpaidBills.length > 0 ? unpaidBills[0] : historyBills[0] || null;

    // 非锚点副卡不重复计算待还金额（避免列表按卡累加时额度翻倍）
    const unpaidAmount = isAnchorCard
      ? unpaidBills.reduce(
          (sum, b) => sum + (b.remaining_amount > 0 ? b.remaining_amount : effectiveBillAmount(b)),
          0,
        )
      : 0;

    const isUnissuedBill = (b: BillDashboardItem) => isBillUnissued(b);

    let status: CardWithBillsSummary["status"] = "unissued";
    if (
      unpaidBills.some(
        (b) =>
          b.computed_status === "overdue" ||
          (b.days_until_due < 0 && b.computed_status !== "paid" && !isUnissuedBill(b)),
      )
    ) {
      status = "overdue";
    } else if (unpaidBills.some((b) => b.computed_status === "partial")) {
      status = "partial";
    } else if (unpaidBills.length > 0) {
      status = "unpaid";
    }

    // 合并账户的非锚点卡抑制缺账告警
    const suppressMissingStatement =
      missingResult.suppressedCardIds.has(card.id) || (isMergedAccount && !isAnchorCard);
    const missingStatement = missingResult.byCarrierCardId.get(card.id) ?? null;

    return {
      card: cardWithProduct,
      holder_id: card.holder_id,
      status,
      activeBill,
      unpaidAmount,
      graceDays: graceInfo.graceDays,
      billingDay: graceInfo.billingDay,
      nextBillingDate: graceInfo.nextBillingDate,
      nextDueDate: graceInfo.nextDueDate,
      historyBills,
      account,
      isAnchorCard,
      suppressMissingStatement,
      memberCards,
      missingStatement,
    };
  });
}

export type { BillItemInput } from "../finance/bill-item-import";

export async function createBill(
  bill: Omit<Bill, "id" | "created_at"> & {
    /** Client-generated UUID for offline sync (Phase 2); omitted on the web path. */
    id?: string;
    created_by?: string;
    items?: BillItemInput[];
    subtotals?: Array<{
      card_id?: string | null;
      card_tail: string;
      subtotal_amount: number;
      currency?: string;
    }>;
  },
): Promise<Bill> {
  const { id: rawClientId, items, subtotals, created_by, ...billRow } = bill;
  const clientId = normalizeClientBillId(rawClientId);
  const id = clientId ?? uuid();
  if (items != null) validateBillItemImport(items);

  const { data: card, error: cardError } = await queryOne<{
    account_id: string | null; holder_id: string; managed_by: string; currency: string;
  }>(
    "SELECT cc.account_id, cc.holder_id, h.managed_by, cp.currency FROM credit_cards cc " +
    "JOIN card_holders h ON h.id = cc.holder_id JOIN card_products cp ON cp.id = cc.card_product_id WHERE cc.id = ?",
    [billRow.card_id],
  );
  if (cardError) throw new Error(cardError.message);
  if (!card) throw new RpcDomainError("NOT_FOUND", "卡片不存在");

  const accountId = billRow.account_id || card.account_id;
  let anchorCardId = billRow.card_id;
  let statementMode: string | null = null;
  let currency = card.currency;
  if (accountId) {
    const { data: account, error: accountError } = await queryOne<{
      statement_mode: string; holder_id: string; anchor_id: string | null; anchor_currency: string | null;
    }>(
      "SELECT a.statement_mode, a.holder_id, c.id AS anchor_id, p.currency AS anchor_currency " +
      "FROM credit_accounts a LEFT JOIN credit_cards c ON c.id = a.primary_card_id AND c.holder_id = a.holder_id " +
      "LEFT JOIN card_products p ON p.id = c.card_product_id WHERE a.id = ?",
      [accountId],
    );
    if (accountError) throw new Error(accountError.message);
    if (!account || account.holder_id !== card.holder_id) {
      throw new RpcDomainError("VALIDATION_FAILED", "信用账户与卡片归属不符");
    }
    statementMode = account.statement_mode;
    if (statementMode === "merged" && account.anchor_id) {
      anchorCardId = account.anchor_id;
      currency = account.anchor_currency ?? currency;
    }
  }

  // Offline retry with the same client UUID replays the stored bill. Ownership
  // is the card's holder (merged accounts re-anchor card_id to the primary
  // card), so the check compares holders rather than the raw card id.
  if (clientId) {
    const { data: existing } = await queryOne<{ id: string; card_id: string }>(
      "SELECT id, card_id FROM bills WHERE id = ?",
      [clientId],
    );
    if (existing) {
      const sameHolder = await isSameCardHolder(existing.card_id, billRow.card_id);
      if (!sameHolder) {
        throw new RpcDomainError("CONFLICT", "该账单标识已被其他持卡人使用，请重新创建", {
          bill_id: clientId,
        });
      }
      const replayed = await getBillById(clientId);
      if (replayed) return replayed as unknown as Bill;
    }
  }

  const { statements: itemInserts } = await prepareBillItemInserts(id, {
    card_id: anchorCardId, account_id: accountId, holder_id: card.holder_id,
    currency, statement_mode: statementMode, managed_by: card.managed_by,
  }, items ?? [], created_by);
  const { error } = await batch([
    {
      sql: "INSERT INTO bills (id, account_id, card_id, bill_month, statement_start, statement_end, " +
        "statement_date, bill_amount, min_payment, due_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params: [
        id, accountId, anchorCardId, billRow.bill_month, billRow.statement_start || null,
        billRow.statement_end || null, billRow.statement_date || null, billRow.bill_amount,
        billRow.min_payment || 0, billRow.due_date, billRow.status || deriveInitialBillStatus(Number(billRow.bill_amount)),
      ],
    },
    ...(subtotals ?? []).map(sub => ({
      sql: "INSERT INTO bill_card_subtotals (id, bill_id, card_id, card_tail, subtotal_amount, currency, source) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'manual') ON CONFLICT(bill_id, card_tail) DO UPDATE SET " +
        "card_id = excluded.card_id, subtotal_amount = excluded.subtotal_amount, currency = excluded.currency",
      params: [uuid(), id, sub.card_id || null, sub.card_tail, sub.subtotal_amount, sub.currency || "CNY"],
    })),
    ...itemInserts,
  ]);
  if (error) {
    const replayed = await classifyBillCreateFailure(error.message, {
      cardId: anchorCardId,
      accountId,
      billMonth: billRow.bill_month,
      clientId,
    });
    if (!replayed) throw new Error(error.message);
    return replayed;
  }

  const created = await getBillById(id);
  if (!created) throw new Error("账单创建失败");
  return created as unknown as Bill;
}

/** Offline sync sends the client UUID as the real primary key; lowercase it so replays compare equal. */
function normalizeClientBillId(value: unknown): string | null {
  return isValidUuid(value) ? value.toLowerCase() : null;
}

/** True when both cards belong to the same holder (merged accounts re-anchor card_id). */
async function isSameCardHolder(leftCardId: string, rightCardId: string): Promise<boolean> {
  if (leftCardId === rightCardId) return true;
  const { data } = await queryOne<{ ok: number }>(
    `SELECT 1 AS ok FROM credit_cards a
     JOIN credit_cards b ON b.holder_id = a.holder_id
     WHERE a.id = ? AND b.id = ?`,
    [leftCardId, rightCardId],
  );
  return data?.ok === 1;
}

/**
 * Classifies a failed bill insert so an offline client gets a `permanent: true`
 * verdict it can act on. A same-month duplicate returns 409 together with the
 * winning bill id, letting the client reconcile that exact row. Returns the
 * replayed bill when a concurrent identical retry already committed it.
 */
async function classifyBillCreateFailure(
  message: string,
  identity: { cardId: string; accountId: string | null; billMonth: string; clientId: string | null },
): Promise<Bill | null> {
  if (message.includes("UNIQUE constraint failed")) {
    if (identity.clientId) {
      const { data: twin } = await queryOne<{ id: string }>(
        "SELECT id FROM bills WHERE id = ?",
        [identity.clientId],
      );
      if (twin) {
        const replayed = await getBillById(identity.clientId);
        if (replayed) return replayed as unknown as Bill;
      }
    }
    const { data: winner } = await queryOne<{ id: string }>(
      `SELECT id FROM bills
       WHERE bill_month = ?
         AND (card_id = ? OR (account_id IS NOT NULL AND account_id = ?))
       ORDER BY created_at ASC LIMIT 1`,
      [identity.billMonth, identity.cardId, identity.accountId],
    );
    throw new RpcDomainError(
      "CONFLICT",
      "该卡片或合并账户当月账单已存在",
      winner ? { existing_bill_id: winner.id } : {},
    );
  }
  if (message.includes("FOREIGN KEY constraint failed")) {
    throw new RpcDomainError("NOT_FOUND", "关联的卡片不存在");
  }
  if (message.includes("CHECK constraint failed")) {
    throw new RpcDomainError("VALIDATION_FAILED", "账单字段不满足约束，请检查后重试");
  }
  return null;
}

export interface BillDetail {
  bill: Bill & {
    card?: CreditCard & {
      card_product?: CardProduct;
      card_holder?: CardHolder;
    };
    account?: CreditAccount;
    subtotals?: BillCardSubtotal[];
    unallocated_amount?: number;
    member_cards?: Array<{
      id: string;
      card_number_last4?: string;
      name_override?: string;
      status: CreditCard["status"];
    }>;
  };
  payments: Payment[];
  items: BillItem[];
}

/** Bill detail page: bill + card + product + holder + payments + account + subtotals in one call. */
export async function getBillDetail(billId: string): Promise<BillDetail> {
  const { data: billRow, error } = await queryOne<Record<string, unknown>>(
    `SELECT b.*, cc.id AS c_id, cc.holder_id AS c_holder_id, cc.card_product_id AS c_card_product_id,
            cc.card_number_last4 AS c_card_number_last4, cc.credit_limit AS c_credit_limit,
            cc.credit_limit_override AS c_credit_limit_override,
            cc.billing_day AS c_billing_day, cc.status AS c_status, cc.card_type AS c_card_type,
            cc.loan_due_day AS c_loan_due_day, cc.override_billing_day AS c_override_billing_day,
            cc.override_due_type AS c_override_due_type, cc.override_due_value AS c_override_due_value,
            cc.name_override AS c_name_override, cc.annual_fee_override AS c_annual_fee_override,
            cc.created_at AS c_created_at,
            cp.id AS p_id, cp.country AS p_country, cp.bank_id AS p_bank_id, cp.bank_name AS p_bank_name,
            cp.card_name AS p_card_name, cp.currency AS p_currency, cp.payment_due_type AS p_payment_due_type,
            cp.payment_due_value AS p_payment_due_value, cp.annual_fee AS p_annual_fee,
            cp.annual_fee_waiver AS p_annual_fee_waiver, cp.is_active AS p_is_active, cp.created_at AS p_created_at,
            ch.id AS h_id, ch.name AS h_name, ch.created_by AS h_created_by,
            ch.avatar_color AS h_avatar_color, ch.created_at AS h_created_at,
            ch.phone AS h_phone, ch.email AS h_email, ch.managed_by AS h_managed_by,
            ch.auth_user_id AS h_auth_user_id,
            ca.id AS ca_id, ca.holder_id AS ca_holder_id, ca.bank_id AS ca_bank_id,
            ca.bank_name AS ca_bank_name, ca.currency AS ca_currency, ca.account_tail AS ca_account_tail,
            ca.statement_mode AS ca_statement_mode, ca.quota_mode AS ca_quota_mode,
            ca.shared_credit_limit AS ca_shared_credit_limit, ca.billing_day AS ca_billing_day,
            ca.due_type AS ca_due_type, ca.due_value AS ca_due_value,
            ca.primary_card_id AS ca_primary_card_id, ca.label AS ca_label, ca.status AS ca_status,
            ca.created_at AS ca_created_at, ca.updated_at AS ca_updated_at
     FROM bills b
     LEFT JOIN credit_cards cc ON b.card_id = cc.id
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     LEFT JOIN card_holders ch ON cc.holder_id = ch.id
     LEFT JOIN credit_accounts ca ON (b.account_id = ca.id OR (b.account_id IS NULL AND cc.account_id = ca.id))
     WHERE b.id = ?`,
    [billId],
  );
  if (error) throw new Error(error.message);
  if (!billRow) throw new Error("账单不存在");

  const row = billRow as Record<string, unknown>;
  const bill = row as unknown as BillDetail["bill"];
  // b.* 里带的是导入的原始金额；展示与还款校验必须用生效金额。
  bill.bill_amount = effectiveBillAmount(bill);
  // 其余可编辑字段同样按 override 优先合成，否则编辑后详情页仍显示导入值。
  bill.min_payment = billEffectiveMinPayment(bill) ?? undefined;
  bill.due_date = billEffectiveDueDate(bill);
  bill.statement_date = billEffectiveStatementDate(bill) ?? undefined;
  const rawAutoMatched = row.auto_matched_without_last4;
  bill.auto_matched_without_last4 =
    rawAutoMatched === 1 || rawAutoMatched === true ? true : undefined;
  if (row.c_id) {
    const card: CreditCard & {
      card_product?: CardProduct;
      card_holder?: CardHolder;
    } = {
      id: row.c_id as string,
      holder_id: row.c_holder_id as string,
      card_product_id: row.c_card_product_id as string,
      card_number_last4: (row.c_card_number_last4 as string) || undefined,
      credit_limit: row.c_credit_limit as number,
      credit_limit_override:
        row.c_credit_limit_override != null ? (row.c_credit_limit_override as number) : undefined,
      billing_day: row.c_billing_day as number,
      status: row.c_status as CreditCard["status"],
      card_type: row.c_card_type as CreditCard["card_type"],
      loan_due_day: (row.c_loan_due_day as number) || undefined,
      override_billing_day: (row.c_override_billing_day as number) || undefined,
      override_due_type: (row.c_override_due_type as CreditCard["override_due_type"]) || undefined,
      override_due_value: (row.c_override_due_value as number) || undefined,
      name_override: (row.c_name_override as string) || undefined,
      annual_fee_override:
        row.c_annual_fee_override != null ? (row.c_annual_fee_override as number) : undefined,
      created_at: row.c_created_at as string,
    };
    if (row.p_id) {
      card.card_product = {
        id: row.p_id as string,
        country: (row.p_country as string) || "CN",
        bank_id: (row.p_bank_id as string) || undefined,
        bank_name: (row.p_bank_name as string) || "",
        card_name: (row.p_card_name as string) || "",
        currency: (row.p_currency as string) || "CNY",
        payment_due_type: row.p_payment_due_type as CardProduct["payment_due_type"],
        payment_due_value: (row.p_payment_due_value as number) ?? 20,
        annual_fee: (row.p_annual_fee as number) ?? 0,
        annual_fee_waiver: (row.p_annual_fee_waiver as string) || undefined,
        is_active: row.p_is_active === 1,
        created_at: (row.p_created_at as string) || (row.c_created_at as string),
      };
    }
    if (row.h_id) {
      card.card_holder = {
        id: row.h_id as string,
        name: (row.h_name as string) || "",
        created_by: (row.h_created_by as string) || "",
        avatar_color: (row.h_avatar_color as string) || "#1976d2",
        created_at: (row.h_created_at as string) || "",
        phone: (row.h_phone as string) || undefined,
        email: (row.h_email as string) || undefined,
        managed_by: (row.h_managed_by as string) || undefined,
        auth_user_id: (row.h_auth_user_id as string) || undefined,
      };
    }
    bill.card = card;
  }

  // 组装 account
  if (row.ca_id) {
    bill.account = {
      id: row.ca_id as string,
      holder_id: row.ca_holder_id as string,
      bank_id: (row.ca_bank_id as string) || undefined,
      bank_name: (row.ca_bank_name as string) || "",
      currency: (row.ca_currency as string) || "CNY",
      account_tail: (row.ca_account_tail as string) || undefined,
      statement_mode: row.ca_statement_mode as CreditAccount["statement_mode"],
      quota_mode: row.ca_quota_mode as CreditAccount["quota_mode"],
      shared_credit_limit:
        row.ca_shared_credit_limit != null ? (row.ca_shared_credit_limit as number) : undefined,
      billing_day: row.ca_billing_day as number,
      due_type: row.ca_due_type as CreditAccount["due_type"],
      due_value: row.ca_due_value as number,
      primary_card_id: (row.ca_primary_card_id as string) || undefined,
      label: (row.ca_label as string) || undefined,
      status: row.ca_status as CreditAccount["status"],
      created_at: row.ca_created_at as string,
      updated_at: row.ca_updated_at as string,
    };
  }

  // 查询分卡小计
  const { data: subtotals } = await query<BillCardSubtotal>(
    "SELECT * FROM bill_card_subtotals WHERE bill_id = ? ORDER BY card_tail ASC",
    [billId],
  );
  const subs = subtotals || [];
  bill.subtotals = subs;

  // 计算未归卡差额
  if (subs.length > 0) {
    const sum = subs.reduce((acc, s) => acc + s.subtotal_amount, 0);
    const diff = bill.bill_amount - sum;
    if (Math.abs(diff) >= 0.01) {
      bill.unallocated_amount = Math.round(diff * 100) / 100;
    }
  }

  // 查询同账户成员卡
  const targetAccountId = bill.account_id || (row.ca_id as string | undefined);
  if (targetAccountId) {
    const { data: memberCards } = await query<{
      id: string;
      card_number_last4: string | null;
      name_override: string | null;
      status: string;
    }>(
      "SELECT id, card_number_last4, name_override, status FROM credit_cards WHERE account_id = ?",
      [targetAccountId],
    );
    bill.member_cards = (memberCards || []).map((m) => ({
      id: m.id,
      card_number_last4: m.card_number_last4 || undefined,
      name_override: m.name_override || undefined,
      status: m.status as CreditCard["status"],
    }));
  }

  const [{ data: paymentRows, error: payError }, items] = await Promise.all([
    query<Payment>("SELECT * FROM payments WHERE bill_id = ? ORDER BY paid_at DESC", [billId]),
    getBillItems(billId),
  ]);
  if (payError) throw new Error(payError.message);
  return { bill, payments: paymentRows || [], items };
}

export interface UnpaidBillLite {
  id: string;
  bill_month: string;
  bill_amount: number;
  bill_amount_override: number | null;
  status: string;
  due_date: string;
  /** 账单币种（卡产品币种）；缺卡产品时为 null，调用方回落默认币种。 */
  currency: string | null;
}

/** Quick "record a payment" picker: unpaid bills ordered by due date.
 * holderIds scopes the result to the RPC member context. */
export async function getUnpaidBills(limit = 50, holderIds?: string[]): Promise<UnpaidBillLite[]> {
  // W1 安全硬规则：空或未传 holderIds 直接返回空列表，严禁退化为全表扫描。
  if (!Array.isArray(holderIds) || holderIds.length === 0) {
    return [];
  }
  const placeholders = holderIds.map(() => "?").join(",");
  const sql =
    "SELECT b.id, b.bill_month, b.bill_amount, b.bill_amount_override, b.status, b.due_date, cp.currency AS currency FROM bills b " +
    "JOIN credit_cards cc ON b.card_id = cc.id " +
    "LEFT JOIN card_products cp ON cc.card_product_id = cp.id " +
    `WHERE b.status != 'paid' AND cc.holder_id IN (` +
    placeholders +
    `) ORDER BY b.due_date ASC LIMIT ?`;
  const params: unknown[] = [...holderIds, limit];
  const { data, error } = await query<UnpaidBillLite>(sql, params);
  if (error) throw new Error(error.message);
  // 这两个投影专门喂给「选择账单 / 还款 / 表单回填」，用的都是生效金额，
  // 所以直接把 bill_amount 归一化为生效值，调用方无需各自记得合成。
  return (data || []).map((row) => ({ ...row, bill_amount: effectiveBillAmount(row) }));
}

export interface BillLiteForForm {
  id: string;
  bill_amount: number;
  bill_amount_override: number | null;
  min_payment: number | null;
  min_payment_override: number | null;
  statement_date: string | null;
  statement_date_override: string | null;
  due_date: string;
  due_date_override: string | null;
}

/** Bill-entry form duplicate check: existing bill for card (or merged account) + month. */
export async function getBillByCardMonth(
  cardId: string,
  billMonth: string,
): Promise<BillLiteForForm | null> {
  const { data: cardAcc, error: accErr } = await queryOne<{
    account_id: string | null;
    statement_mode: string | null;
  }>(
    `SELECT cc.account_id, ca.statement_mode
     FROM credit_cards cc
     LEFT JOIN credit_accounts ca ON cc.account_id = ca.id
     WHERE cc.id = ?`,
    [cardId],
  );
  if (accErr) throw new Error(accErr.message);

  const mergedAccountId =
    cardAcc?.statement_mode === "merged" && cardAcc.account_id ? cardAcc.account_id : null;
  const { data, error } = mergedAccountId
    ? await queryOne<BillLiteForForm>(
        `SELECT id, bill_amount, bill_amount_override, min_payment, min_payment_override,
                statement_date, statement_date_override, due_date, due_date_override
         FROM bills
         WHERE bill_month = ?
           AND (card_id = ? OR account_id = ?)
         LIMIT 1`,
        [billMonth, cardId, mergedAccountId],
      )
    : await queryOne<BillLiteForForm>(
        `SELECT id, bill_amount, bill_amount_override, min_payment, min_payment_override,
                statement_date, statement_date_override, due_date, due_date_override
         FROM bills
         WHERE card_id = ? AND bill_month = ?
         LIMIT 1`,
        [cardId, billMonth],
      );
  if (error) throw new Error(error.message);
  return data
    ? {
        ...data,
        bill_amount: effectiveBillAmount(data),
        min_payment: billEffectiveMinPayment(data),
        statement_date: billEffectiveStatementDate(data) ?? null,
        due_date: billEffectiveDueDate(data),
      }
    : null;
}

/** Total paid amount across all payments of one bill. */
export async function getPaymentTotal(billId: string): Promise<number> {
  const { data, error } = await query<{ total: number | null }>(
    "SELECT SUM(amount) AS total FROM payments WHERE bill_id = ?",
    [billId],
  );
  if (error) throw new Error(error.message);
  return Number(data?.[0]?.total ?? 0);
}

export async function updateBill(
  id: string,
  data: Partial<Omit<Bill, "id" | "created_at">>,
): Promise<Bill> {
  const fields: string[] = [];
  const params: unknown[] = [];
  const updatableKeys: (keyof Bill)[] = [
    "bill_month",
    "statement_start",
    "statement_end",
    "statement_date",
    "bill_amount",
    "min_payment",
    "due_date",
    "status",
  ];
  for (const key of updatableKeys) {
    const val = (data as Record<string, unknown>)[key];
    if (val !== undefined) {
      fields.push(`${key} = ?`);
      params.push(val);
    }
  }
  if (fields.length === 0) throw new Error("没有需要更新的字段");
  params.push(id);
  const { error } = await execute(`UPDATE bills SET ${fields.join(", ")} WHERE id = ?`, params);
  if (error) throw new Error(error.message);
  const updated = await getBillById(id);
  if (!updated) throw new Error("账单更新失败");
  return updated as unknown as Bill;
}

export async function updateBillStatus(id: string, status: Bill["status"]): Promise<Bill> {
  const { error } = await execute("UPDATE bills SET status = ? WHERE id = ?", [status, id]);
  if (error) throw new Error(error.message);
  const updated = await getBillById(id);
  if (!updated) throw new Error("账单更新失败");
  return updated as unknown as Bill;
}

/**
 * 设置/清除账单的人工金额。
 *
 * `amount = null` 表示撤销手填、回落到导入值。写入成功后 imported（bill_amount）
 * 保持不动，因此撤销是可逆的——这也正是把覆盖值单独存一列的原因。
 */
export async function setBillAmountOverride(billId: string, amount: number | null): Promise<Bill> {
  if (typeof billId !== "string" || !billId.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的账单 ID");
  }
  if (amount !== null) {
    if (!Number.isFinite(amount)) {
      throw new RpcDomainError("VALIDATION_FAILED", "账单金额必须是有效数字");
    }
  }
  // 金额覆盖改变后需在同一事务内重算状态（例如 0 -> 500 必须从 paid 回退到 unpaid/overdue）。
  const { error } = await batch([
    {
      sql: "UPDATE bills SET bill_amount_override = ? WHERE id = ?",
      params: [amount, billId],
    },
    buildAtomicBillStatusRecalcStatement(billId),
  ]);
  if (error) throw new Error(error.message);
  const updated = await getBillById(billId);
  if (!updated) throw new RpcDomainError("NOT_FOUND", "账单不存在");
  return updated as unknown as Bill;
}

/**
 * 按「卡 + 当前账期」设置人工金额，账单尚未生成时先建一条再钉住。
 *
 * 账单日临近时（见 canManuallySetBillAmount）账单往往还没出，此时没有 bill 行
 * 可以改，所以这里需要 upsert。账期由卡的生效账单日推算，与账单页排序同一口径。
 */
export async function setCardManualBillAmount(cardId: string, amount: number): Promise<Bill> {
  if (!Number.isFinite(amount)) {
    throw new Error("账单金额必须是有效数字");
  }

  const { data: row, error } = await queryOne<{
    id: string;
    billing_day: number;
    override_billing_day: number | null;
    card_type: string;
    loan_due_day: number | null;
    card_product_id: string;
    p_payment_due_type: string | null;
    p_payment_due_value: number | null;
  }>(
    `SELECT cc.id, cc.billing_day, cc.override_billing_day, cc.card_type, cc.loan_due_day,
            cc.card_product_id, cp.payment_due_type AS p_payment_due_type,
            cp.payment_due_value AS p_payment_due_value
     FROM credit_cards cc LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     WHERE cc.id = ?`,
    [cardId],
  );
  if (error) throw new Error(error.message);
  if (!row) throw new Error("卡片不存在");

  // 账期取「下一次账单日」所在月：今天已过账单日就落在下月，否则本月。
  const billingDay = Number(row.override_billing_day ?? row.billing_day ?? 10);
  const billMonth = format(nextBillingDateOf(billingDay), "yyyy-MM");

  const existing = await queryOne<{ id: string }>(
    "SELECT id FROM bills WHERE card_id = ? AND bill_month = ? LIMIT 1",
    [cardId, billMonth],
  );

  let billId = existing.data?.id;
  if (!billId) {
    const product = {
      payment_due_type: (row.p_payment_due_type ||
        "after_billing") as CardProduct["payment_due_type"],
      payment_due_value: row.p_payment_due_value ?? 20,
    } as CardProduct;
    const card = {
      billing_day: Number(row.billing_day),
      override_billing_day: row.override_billing_day ?? undefined,
      override_due_type: undefined,
      override_due_value: undefined,
      card_type: row.card_type,
      loan_due_day: row.loan_due_day ?? undefined,
    } as unknown as CreditCard;
    const dueDate = format(
      getDueDate(card, product, new Date(`${billMonth}-01T00:00:00`)),
      "yyyy-MM-dd",
    );
    billId = uuid();
    const initialStatus = deriveInitialBillStatus(amount);
    const { error: insertError } = await execute(
      `INSERT INTO bills (id, card_id, bill_month, bill_amount, due_date, status)
       VALUES (?, ?, ?, 0, ?, ?)`,
      [billId, cardId, billMonth, dueDate, initialStatus],
    );
    if (insertError) throw new Error(insertError.message);
  }

  return setBillAmountOverride(billId, amount);
}

export async function getBillsByHolder(holderId: string): Promise<BillWithCard[]> {
  const { data, error } = await query<
    BillJoinRow & {
      ca_id?: string | null;
      ca_statement_mode?: string | null;
      ca_quota_mode?: string | null;
    }
  >(
    `SELECT b.*, cc.id AS cc_id, cc.holder_id AS cc_holder_id, cc.card_product_id AS cc_card_product_id,
            cc.card_number_last4 AS cc_card_number_last4, cc.credit_limit AS cc_credit_limit,
            cc.billing_day AS cc_billing_day, cc.status AS cc_status, cc.card_type AS cc_card_type,
            cc.loan_due_day AS cc_loan_due_day, cc.override_billing_day AS cc_override_billing_day,
            cc.override_due_type AS cc_override_due_type, cc.override_due_value AS cc_override_due_value,
            cc.name_override AS cc_name_override, cc.annual_fee_override AS cc_annual_fee_override,
            cc.created_at AS cc_created_at,
            cp.id AS cp_id, cp.bank_name AS cp_bank_name, cp.card_name AS cp_card_name,
            cp.currency AS cp_currency, cp.country AS cp_country,
            cp.payment_due_type AS cp_payment_due_type, cp.payment_due_value AS cp_payment_due_value,
            cp.is_active AS cp_is_active, cp.created_at AS cp_created_at,
            ca.id AS ca_id, ca.statement_mode AS ca_statement_mode, ca.quota_mode AS ca_quota_mode
     FROM bills b
     JOIN credit_cards cc ON b.card_id = cc.id
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     LEFT JOIN credit_accounts ca ON (b.account_id = ca.id OR (b.account_id IS NULL AND cc.account_id = ca.id))
     WHERE cc.holder_id = ?
     ORDER BY b.bill_month DESC`,
    [holderId],
  );
  if (error) throw new Error(error.message);

  const rawRows = data || [];
  // 查找涉及的合并账户，收集同账户卡尾号
  const mergedAccountIds = Array.from(
    new Set(
      rawRows
        .filter((r) => r.ca_statement_mode === "merged" && r.ca_id)
        .map((r) => r.ca_id as string),
    ),
  );
  const tailsByAccountId: Record<string, string[]> = {};
  if (mergedAccountIds.length > 0) {
    const { data: memberCards, error: memberCardsError } = await queryByChunks<{
      account_id: string;
      card_number_last4: string | null;
    }>(mergedAccountIds, (chunk, placeholders) => ({
      sql: `SELECT account_id, card_number_last4 FROM credit_cards WHERE account_id IN (${placeholders})`,
      params: chunk,
    }));
    if (memberCardsError) throw new Error(memberCardsError.message);
    for (const mc of memberCards || []) {
      if (mc.card_number_last4) {
        if (!tailsByAccountId[mc.account_id]) tailsByAccountId[mc.account_id] = [];
        tailsByAccountId[mc.account_id].push(mc.card_number_last4);
      }
    }
  }

  return rawRows.map((row) => {
    const dashboard = mapJoinRowToDashboard(row, []);
    const accountTails = row.ca_id && tailsByAccountId[row.ca_id]
      ? tailsByAccountId[row.ca_id].join(" / ")
      : undefined;
    return withCreditCardProductFields({
      ...dashboard,
      credit_cards: dashboard.card,
      account: row.ca_id
        ? {
            id: row.ca_id,
            statement_mode: row.ca_statement_mode,
            quota_mode: row.ca_quota_mode,
          }
        : undefined,
      account_card_tails: accountTails,
    } as unknown as BillWithCard);
  });
}

export async function getPaymentsByBill(billId: string): Promise<Payment[]> {
  const { data, error } = await query<Payment>(
    "SELECT * FROM payments WHERE bill_id = ? ORDER BY paid_at DESC",
    [billId],
  );
  if (error) throw new Error(error.message);
  return data || [];
}

export async function createPayment(
  payment: Omit<Payment, "id" | "created_at" | "idempotency_key"> & PaymentFxInput,
): Promise<Payment & PaymentFxInput> {
  const id = uuid();
  const key = `pay_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const ts = now();
  const billCurrency = await getBillCurrency(payment.bill_id);
  const fxLock = validateAndNormalizeFxLock(
    {
      settled_currency: payment.settled_currency ?? null,
      settled_amount: payment.settled_amount ?? null,
      locked_fx_rate: payment.locked_fx_rate ?? null,
    },
    payment.amount,
    billCurrency,
  );
  // 未锁定的还款不写这三列：旧库（0042 之前）没有这些列，保持向后兼容。
  const hasFxLock = fxLock.settled_currency !== null;
  const { error } = await execute(
    `INSERT INTO payments (id, bill_id, amount, paid_at, channel, note, idempotency_key, created_at${
      hasFxLock ? ", settled_currency, settled_amount, locked_fx_rate" : ""
    }) VALUES (?, ?, ?, ?, ?, ?, ?, ?${hasFxLock ? ", ?, ?, ?" : ""})`,
    [
      id,
      payment.bill_id,
      payment.amount,
      payment.paid_at,
      payment.channel || null,
      payment.note || null,
      key,
      ts,
      ...(hasFxLock
 ? [fxLock.settled_currency, fxLock.settled_amount, fxLock.locked_fx_rate]
        : []),
    ],
  );
  if (error) throw new Error(error.message);
  const created = await queryOne<Payment & PaymentFxInput>("SELECT * FROM payments WHERE id = ?", [id]);
  if (!created.data) throw new Error("还款记录创建失败");
  return created.data;
}

/** 把 D1 还款防超还触发器错误映射为可读的 409 冲突错误。 */
function throwPaymentBatchError(
  errorMessage: string,
  conflictMessages: { settled: string; exceeds: string },
): never {
  if (errorMessage.includes("PAYMENT_ALREADY_SETTLED")) {
    throw new RpcDomainError("CONFLICT", conflictMessages.settled);
  }
  if (errorMessage.includes("PAYMENT_EXCEEDS_REMAINING")) {
    throw new RpcDomainError("CONFLICT", conflictMessages.exceeds);
  }
  throw new Error(errorMessage);
}

/**
 * 一键结清。
 *
 * 金额由客户端传入，因此必须服务端校验：生产上真实发生过同一笔 30334.51
 * 相隔 12 秒被提交两次、第二次挂到一张 254.06 元的账单上，而 computeStatus
 * 的 `status === 'paid'` 短路让这笔错误永久不可见。这里做三件事：
 *   1. 拒绝已结清账单（重复提交是主要入口）
 *   2. 拒绝 NaN / 负数 / 超过剩余应还的金额
 *   3. 支付记录与状态更新放进同一个 batch（隐式事务），避免「记了还款但状态没改」
 */
export async function markBillAsPaid(
  billId: string,
  amount: number,
  note = "一键结清",
): Promise<void> {
  const bill = await getBillById(billId);
  if (!bill) throw new Error("账单不存在");

  if (bill.status === "paid") throw new Error("该账单已结清，无需重复还款");

  const billAmount = effectiveBillAmount(bill);
  const alreadyPaid = await getPaymentTotal(billId);
  const remaining = Math.max(0, billAmount - alreadyPaid);
  if (remaining <= 0) throw new Error("该账单已无应还金额，无需重复还款");
  const billCurrency = await getBillCurrency(billId);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("还款金额必须是大于 0 的数字");
  }
  // 金额列为 REAL，留 0.01 的浮点余量；超过剩余一律拒绝（不再有「已还 > 应还」的账单）
  if (amount > remaining + 0.01) {
    throw new Error(
      `还款金额超过剩余应还（剩余 ${currencySymbol(billCurrency)}${remaining.toFixed(2)}）`,
    );
  }

  const covered = alreadyPaid + amount >= billAmount - 0.01;
  const { error } = await batch([
    {
      sql: "INSERT INTO payments (id, bill_id, amount, paid_at, channel, note, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      params: [uuid(), billId, amount, today(), "快捷全额结清", note, `pay_${uuid()}`, now()],
    },
    {
      sql: "UPDATE bills SET status = ? WHERE id = ?",
      params: [covered ? "paid" : "partial", billId],
    },
  ]);
  if (error) {
    throwPaymentBatchError(error.message, {
      settled: "该账单已结清，无需重复还款",
      exceeds: "还款金额超过当前剩余应还，请刷新后重试",
    });
  }
}

export interface RecordPaymentInput {
  id?: string;
  bill_id: string;
  amount: number;
  paid_at?: string;
  channel?: string | null;
  note?: string | null;
  idempotency_key: string;
  /** 还款汇率锁定（可选）：实付币种 / 实付金额 / 锁定汇率。 */
  settled_currency?: string | null;
  settled_amount?: number | null;
  locked_fx_rate?: number | null;
}

export interface RecordPaymentResult {
  payment: Payment & PaymentFxInput;
  bill_status: Bill["status"];
  already_processed?: boolean;
}

/**
 * 离线同步与客户端优先还款。
 * 1. 客户端生成 id 与 idempotency_key，防重并支持多次重放。
 * 2. 校验账单状态与剩余应还金额（留 0.01 浮点容差）。
 * 3. 插入还款记录并原子更新账单状态（paid / partial）。
 */
export async function recordPayment(input: RecordPaymentInput): Promise<RecordPaymentResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的还款参数");
  }
  if (typeof input.idempotency_key !== "string" || !input.idempotency_key.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少 idempotency_key");
  }
  if (typeof input.bill_id !== "string" || !input.bill_id.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的账单 ID");
  }
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new RpcDomainError("VALIDATION_FAILED", "还款金额必须是大于 0 的数字");
  }
  if (
    input.id !== undefined &&
    (typeof input.id !== "string" || !input.id.trim() || input.id.length > 256)
  ) {
    throw new RpcDomainError("VALIDATION_FAILED", "还款记录 ID 不合法");
  }
  if (
    input.paid_at !== undefined &&
    (typeof input.paid_at !== "string" || !isValidCalendarDate(input.paid_at))
  ) {
    throw new RpcDomainError("VALIDATION_FAILED", "还款日期必须是 YYYY-MM-DD 格式");
  }
  for (const field of ["channel", "note"] as const) {
    if (input[field] !== undefined && input[field] !== null && typeof input[field] !== "string") {
      throw new RpcDomainError("VALIDATION_FAILED", `还款 ${field} 不合法`);
    }
  }

  // 1. 幂等检查：若已存在则直接返回
  const existing = await queryOne<Payment>("SELECT * FROM payments WHERE idempotency_key = ?", [
    input.idempotency_key,
  ]);
  if (existing.error) throw new Error(existing.error.message);
  if (existing.data) {
    if (existing.data.bill_id !== input.bill_id) {
      throw new RpcDomainError("CONFLICT", "幂等键已关联其他账单");
    }
    const bill = await getBillById(input.bill_id);
    if (!bill) throw new RpcDomainError("NOT_FOUND", "账单不存在");
    return {
      payment: existing.data,
      bill_status: bill.status,
      already_processed: true,
    };
  }

  // 2. 校验账单
  const bill = await getBillById(input.bill_id);
  if (!bill) throw new RpcDomainError("NOT_FOUND", "账单不存在");
  if (bill.status === "paid") throw new RpcDomainError("CONFLICT", "该账单已结清，无需重复还款");

  const billAmount = effectiveBillAmount(bill);
  const alreadyPaid = await getPaymentTotal(input.bill_id);
  const remaining = Math.max(0, billAmount - alreadyPaid);
  if (remaining <= 0) throw new RpcDomainError("CONFLICT", "该账单已无应还金额，无需重复还款");
  const billCurrency = await getBillCurrency(input.bill_id);

  if (input.amount > remaining + 0.01) {
    throw new RpcDomainError(
      "CONFLICT",
      `还款金额超过剩余应还（剩余 ${currencySymbol(billCurrency)}${remaining.toFixed(2)}）`,
    );
  }

  const paymentId = input.id || uuid();
  const paidAt = input.paid_at || today();
  const channel = input.channel || "手动还款";
  const note = input.note || null;
  const fxLock = validateAndNormalizeFxLock(
    {
      settled_currency: input.settled_currency ?? null,
      settled_amount: input.settled_amount ?? null,
      locked_fx_rate: input.locked_fx_rate ?? null,
    },
    input.amount,
    billCurrency,
  );
  // 未锁定的还款不写这三列：旧库（0042 之前）没有这些列，保持向后兼容。
  const hasFxLock = fxLock.settled_currency !== null;
  const covered = alreadyPaid + input.amount >= billAmount - 0.01;
  const newStatus: Bill["status"] = covered ? "paid" : "partial";
  const ts = now();

  // 3. 原子批处理插入与状态更新
  const { error } = await batch([
    {
      sql: `INSERT INTO payments (id, bill_id, amount, paid_at, channel, note, idempotency_key, created_at${
        hasFxLock ? ", settled_currency, settled_amount, locked_fx_rate" : ""
      }) VALUES (?, ?, ?, ?, ?, ?, ?, ?${hasFxLock ? ", ?, ?, ?" : ""})`,
      params: [
        paymentId,
        input.bill_id,
        input.amount,
        paidAt,
        channel,
        note,
        input.idempotency_key,
        ts,
        ...(hasFxLock
          ? [fxLock.settled_currency, fxLock.settled_amount, fxLock.locked_fx_rate]
          : []),
      ],
    },
    {
      sql: `UPDATE bills SET status = CASE
        WHEN (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE bill_id = ?) >= COALESCE(bill_amount_override, bill_amount) - 0.01
        THEN 'paid' ELSE 'partial' END WHERE id = ?`,
      params: [input.bill_id, input.bill_id],
    },
  ]);
  if (error) {
    if (
      error.message.includes("UNIQUE constraint failed: payments.idempotency_key") ||
      error.message.includes("UNIQUE constraint failed: payments.id")
    ) {
      const winner = await queryOne<Payment>(
        "SELECT * FROM payments WHERE idempotency_key = ? OR id = ?",
        [input.idempotency_key, paymentId],
      );
      if (winner.error) throw new Error(winner.error.message);
      if (winner.data && winner.data.bill_id === input.bill_id) {
        const latestBill = await getBillById(input.bill_id);
        return {
          payment: winner.data,
          bill_status: latestBill?.status ?? newStatus,
          already_processed: true,
        };
      }
      throw new RpcDomainError("CONFLICT", "还款记录冲突");
    }
    if (error.message.includes("PAYMENT_ALREADY_SETTLED")) {
      throw new RpcDomainError("CONFLICT", "该账单已结清，无需重复还款");
    }
    if (error.message.includes("PAYMENT_EXCEEDS_REMAINING")) {
      const latestPaid = await getPaymentTotal(input.bill_id);
      const latestRemaining = Math.max(0, billAmount - latestPaid);
      if (latestRemaining <= 0)
        throw new RpcDomainError("CONFLICT", "该账单已无应还金额，无需重复还款");
      throw new RpcDomainError(
        "CONFLICT",
        `还款金额超过剩余应还（剩余 ${currencySymbol(billCurrency)}${latestRemaining.toFixed(2)}）`,
      );
    }
    throw new Error(error.message);
  }

  const created = await queryOne<Payment & PaymentFxInput>("SELECT * FROM payments WHERE id = ?", [paymentId]);
  const updatedBill = await getBillById(input.bill_id);
  if (!created.data) throw new Error("还款记录保存失败");

  return {
    payment: created.data,
    bill_status: updatedBill?.status ?? newStatus,
  };
}

export async function markAllOverdueBillsAsPaid(
  userId: string,
  targetBills?: { id: string; remaining_amount?: number; bill_amount?: number }[],
): Promise<{ count: number; totalAmount: number }> {
  // 金额一律以服务端重算为准：入参里的 remaining_amount 来自客户端，与
  // markBillAsPaid 的 amount 同样不可信。getBillDashboardItems 返回的
  // remaining_amount 是服务端按 payments 聚合出来的，才是可用口径。
  const allBills = await getBillDashboardItems(300, userId);
  const onlyIds =
    targetBills && targetBills.length > 0 ? new Set(targetBills.map((b) => b.id)) : null;
  const overdueBills = allBills.filter(
    (b) =>
      (!onlyIds || onlyIds.has(b.id)) &&
      b.computed_status !== "paid" &&
      // payments.amount 有 CHECK (amount > 0)，剩余为 0 的账单绝不能进 batch，否则整批失败
      (b.remaining_amount ?? 0) > 0 &&
      (b.computed_status === "overdue" || b.days_until_due < 0),
  );
  if (overdueBills.length === 0) {
    return { count: 0, totalAmount: 0 };
  }

  const paidAt = today();
  let totalAmount = 0;

  const statements = overdueBills.map((bill) => {
    const remaining = bill.remaining_amount;
    totalAmount += remaining;
    return {
      sql: `INSERT INTO payments (id, bill_id, amount, paid_at, channel, note, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [uuid(), bill.id, remaining, paidAt, "快捷全额结清", "一键全部还款结清", uuid()],
    };
  });

  for (const bill of overdueBills) {
    statements.push({ sql: "UPDATE bills SET status = ? WHERE id = ?", params: ["paid", bill.id] });
  }

  const { error } = await batch(statements);
  if (error) {
    throwPaymentBatchError(error.message, {
      settled: "存在已结清的逾期账单，请刷新页面后重试",
      exceeds: "存在逾期账单余额已变动或已还清，请刷新页面后重试",
    });
  }

  return { count: overdueBills.length, totalAmount };
}

// ── 账单编辑（spec 13 §6.1/§6.2/§6.4）────────────────────────────────────────

function buildAtomicBillStatusRecalcStatement(billId: string) {
  return billStatusRecalcStatement(billId);
}

/** updateBillFields 接受的字段白名单（spec §6.2）。 */
export interface BillFieldPatch {
  amount?: number;
  min_payment?: number | null;
  due_date?: string;
  statement_date?: string | null;
  statement_start?: string | null;
  statement_end?: string | null;
}

function assertOptionalDate(
  value: unknown,
  field: string,
  { allowNull = false }: { allowNull?: boolean } = {},
): void {
  if (value === undefined) return;
  if (value === null) {
    if (allowNull) return;
    throw new RpcDomainError("VALIDATION_FAILED", `${field}不能为空`);
  }
  if (typeof value !== "string" || !isValidCalendarDate(value)) {
    throw new RpcDomainError("VALIDATION_FAILED", `${field}必须是 YYYY-MM-DD 格式的真实日历日`);
  }
}

function assertOptionalAmount(
  value: unknown,
  field: string,
  options?: { allowNegative?: boolean },
): void {
  if (value === undefined) return;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (!options?.allowNegative && value < 0)
  ) {
    throw new RpcDomainError(
      "VALIDATION_FAILED",
      options?.allowNegative ? `${field}必须是有效数字` : `${field}必须是不小于 0 的数字`,
    );
  }
}

/**
 * 结构化编辑入口（spec 13 §6.2）：金额与日期类字段一律写 *_override 列
 * （amount → bill_amount_override），导入值（bill_amount 等）保持不动，
 * 这样下一封账单邮件 / Gmail 同步不会把用户改过的数字悄悄覆盖回去。
 * statement_start/end 无自动化争抢，直接 UPDATE 原列。
 */
export async function updateBillFields(billId: string, patch: BillFieldPatch): Promise<Bill> {
  if (typeof billId !== "string" || !billId.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的账单 ID");
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的编辑参数");
  }
  const allowedKeys = [
    "amount",
    "min_payment",
    "due_date",
    "statement_date",
    "statement_start",
    "statement_end",
  ] as const;
  const unknownKey = Object.keys(patch).find((k) => !allowedKeys.includes(k as never));
  if (unknownKey) {
    throw new RpcDomainError("VALIDATION_FAILED", `不支持编辑字段 ${unknownKey}`);
  }
  assertOptionalAmount(patch.amount, "账单金额", { allowNegative: true });
  assertOptionalAmount(patch.min_payment ?? undefined, "最低还款额");
  assertOptionalDate(patch.due_date, "到期日");
  assertOptionalDate(patch.statement_date, "账单日", { allowNull: true });
  assertOptionalDate(patch.statement_start, "账期开始日", { allowNull: true });
  assertOptionalDate(patch.statement_end, "账期结束日", { allowNull: true });
  // 单字段补丁也要与库内已存的另一端比对，否则只改开始日（或只改结束日）
  // 可以绕过同批双字段校验，落库成「开始晚于结束」的倒挂账期。
  if (patch.statement_start !== undefined || patch.statement_end !== undefined) {
    const existing = await queryOne<{
      statement_start: string | null;
      statement_end: string | null;
    }>("SELECT statement_start, statement_end FROM bills WHERE id = ?", [billId]);
    if (existing.error) throw new Error(existing.error.message);
    // null 是「清空」意图，不能退化成「沿用旧值」
    const start =
      patch.statement_start !== undefined
        ? patch.statement_start
        : (existing.data?.statement_start ?? null);
    const end =
      patch.statement_end !== undefined
        ? patch.statement_end
        : (existing.data?.statement_end ?? null);
    if (start && end && start > end) {
      throw new RpcDomainError("VALIDATION_FAILED", "账期开始日不能晚于账期结束日");
    }
  }

  const statements: { sql: string; params: unknown[] }[] = [];
  if (patch.amount !== undefined) {
    statements.push({
      sql: "UPDATE bills SET bill_amount_override = ? WHERE id = ?",
      params: [patch.amount, billId],
    });
  }
  if (patch.min_payment !== undefined) {
    statements.push({
      sql: "UPDATE bills SET min_payment_override = ? WHERE id = ?",
      params: [patch.min_payment, billId],
    });
  }
  if (patch.due_date !== undefined) {
    statements.push({
      sql: "UPDATE bills SET due_date_override = ? WHERE id = ?",
      params: [patch.due_date, billId],
    });
  }
  if (patch.statement_date !== undefined) {
    statements.push({
      sql: "UPDATE bills SET statement_date_override = ? WHERE id = ?",
      params: [patch.statement_date, billId],
    });
  }
  // 账期首末日是展示口径，没有导入自动化写这两列，直接 UPDATE。
  for (const [field, value] of [
    ["statement_start", patch.statement_start],
    ["statement_end", patch.statement_end],
  ] as const) {
    if (value !== undefined) {
      statements.push({
        sql: `UPDATE bills SET ${field} = ? WHERE id = ?`,
        params: [value, billId],
      });
    }
  }
  if (statements.length === 0) {
    throw new RpcDomainError("VALIDATION_FAILED", "没有需要更新的字段");
  }
  // 金额/到期日变更会改变「已还 ≥ 生效金额」与逾期判定；状态更新与字段写入放进同一个 batch，
  // 避免第二步失败导致「字段已落库、状态仍是旧值」的半保存状态（spec §6.3 编辑→重算闭环）。
  if (patch.amount !== undefined || patch.due_date !== undefined) {
    statements.push(buildAtomicBillStatusRecalcStatement(billId));
  }

  const { error } = await batch(statements);
  if (error) throw new Error(error.message);
  const updated = await getBillById(billId);
  if (!updated) throw new RpcDomainError("NOT_FOUND", "账单不存在");
  return updated;
}

const OVERRIDABLE_FIELDS = ["amount", "min_payment", "due_date", "statement_date"] as const;
type OverridableField = (typeof OVERRIDABLE_FIELDS)[number];

const OVERRIDE_COLUMN_BY_FIELD: Record<OverridableField, string> = {
  amount: "bill_amount_override",
  min_payment: "min_payment_override",
  due_date: "due_date_override",
  statement_date: "statement_date_override",
};

/**
 * 按字段清空 override，回落到导入值（setBillAmountOverride(id, null) 语义的推广）。
 * 导入值列在钉住期间一直没被改过，因此清空即可恢复，撤销是可逆的。
 */
export async function clearOverride(billId: string, fields: string[]): Promise<Bill> {
  if (typeof billId !== "string" || !billId.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的账单 ID");
  }
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new RpcDomainError("VALIDATION_FAILED", "没有需要撤销的字段");
  }
  const unknown = fields.filter((f) => !OVERRIDABLE_FIELDS.includes(f as never));
  if (unknown.length > 0) {
    throw new RpcDomainError("VALIDATION_FAILED", `不支持撤销字段 ${unknown.join(", ")}`);
  }
  const statements: { sql: string; params: unknown[] }[] = fields.map((field) => ({
    sql: `UPDATE bills SET ${OVERRIDE_COLUMN_BY_FIELD[field as OverridableField]} = NULL WHERE id = ?`,
    params: [billId],
  }));
  // 撤销 amount/due_date 钉住后生效金额或生效到期日回落，必须在同一事务内联动重算状态。
  if (fields.includes("amount") || fields.includes("due_date")) {
    statements.push(buildAtomicBillStatusRecalcStatement(billId));
  }
  const { error } = await batch(statements);
  if (error) throw new Error(error.message);
  const updated = await getBillById(billId);
  if (!updated) throw new RpcDomainError("NOT_FOUND", "账单不存在");
  return updated;
}

/**
 * 改状态前先重算（spec 13 §6.3）：computeStatus 的 `status === 'paid'` 短路
 * 让已结清账单永远自愈不了——手工改小金额后它仍显示 paid。这里去掉短路，
 * 统一按「Σpayments ≥ 生效金额 − 0.01 即 paid，允许从 paid 回退」重算；
 * 无入参 status 时直接落重算值。
 *
 * 生效金额/到期日从 raw 列取（Bill 投影不携带 override 字段），与
 * getBillDashboardItems 的 COALESCE 口径一致。
 */
export async function updateBillStatusChecked(
  billId: string,
  status?: Bill["status"],
): Promise<Bill> {
  if (typeof billId !== "string" || !billId.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的账单 ID");
  }
  if (status !== undefined && !["unpaid", "partial", "paid", "overdue"].includes(status)) {
    throw new RpcDomainError("VALIDATION_FAILED", "状态必须是 unpaid/partial/paid/overdue 之一");
  }
  // 单条 UPDATE 内完成「读 SUM + 判定 + 写入」，消除读→写窗口；
  // 服务端内部调用可显式传入 status；RPC 表面仅转交 billId。
  const { data: changed, error } =
    status !== undefined
      ? await execute("UPDATE bills SET status = ? WHERE id = ?", [status, billId])
      : await (() => {
          const stmt = billStatusRecalcStatement(billId);
          return execute(stmt.sql, stmt.params);
        })();
  if (error) throw new Error(error.message);
  if (!changed || changed.changes === 0) throw new RpcDomainError("NOT_FOUND", "账单不存在");
  const updated = await getBillById(billId);
  if (!updated) throw new RpcDomainError("NOT_FOUND", "账单不存在");
  return updated;
}

/**
 * 删除账单（admin only，注册层用 admin: true 强制）。
 *
 * sync_changes 不在此手写：0019 的 trg_bills_delete / trg_payments_delete
 * 触发器会在删除事务内按 managed_by 归属自动落 delete 变更（payments 由
 * ON DELETE CASCADE 连带删除并逐条记录），与持卡人/卡片级联删除同一套
 * 离线同步口径，iOS 端无需特判——手写一份反而会与触发器重复。
 */
export async function deleteBill(billId: string): Promise<void> {
  if (typeof billId !== "string" || !billId.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的账单 ID");
  }
  const existing = await queryOne<{ id: string }>("SELECT id FROM bills WHERE id = ?", [billId]);
  if (existing.error) throw new Error(existing.error.message);
  if (!existing.data) throw new RpcDomainError("NOT_FOUND", "账单不存在");

  // 先清理关联 R2 附件对象（对象不存在视为幂等成功）
  const { data: attRows } = await query<{ storage_path: string }>(
    "SELECT storage_path FROM record_attachments WHERE record_type = 'bill' AND record_id = ?",
    [billId],
  );
  const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined;
  if (bucket && attRows && attRows.length > 0) {
    const keys = Array.from(new Set(attRows.map((r) => r.storage_path).filter(Boolean)));
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      try {
        await bucket.delete(chunk);
      } catch {
        for (const k of chunk) await bucket.delete(k).catch(() => undefined);
      }
    }
  }

  const { error } = await batch([
    {
      sql: "DELETE FROM record_attachments WHERE record_type = 'bill' AND record_id = ?",
      params: [billId],
    },
    { sql: "DELETE FROM bills WHERE id = ?", params: [billId] },
  ]);
  if (error) throw new Error(error.message);
}

// ── 超期未获得账单：手动补录 / 0 元零账单确认（HUB-269）─────────────────────

export interface SupplementMissingBillInput {
  /** 客户端幂等 UUID（可选；传入时作为 bills.id 支持离线/弱网安全重试） */
  id?: string;
  /** 服务端由 bindField 强制覆写，客户端不传 */
  user_id?: string;
  card_id: string;
  /** 'YYYY-MM' */
  bill_month: string;
  /** >= 0；0 表示确认「本期无消费 / 0 元零账单」 */
  bill_amount: number;
  /** 选填，>= 0 */
  min_payment?: number | null;
  /** 必填，'YYYY-MM-DD' 真实日历日 */
  due_date: string;
  /** 选填，'YYYY-MM-DD' 真实日历日 */
  statement_date?: string | null;
  statement_start?: string | null;
  statement_end?: string | null;
  pin_due_date?: boolean;
  pin_statement_date?: boolean;
  pin_min_payment?: boolean;
  /** 仅当 bill_amount > 0 时有效：同事务生成一笔等额还款（channel='手动补录结清'）并置为 paid */
  mark_as_paid?: boolean;
  subtotals?: Array<{
    card_id?: string | null;
    card_tail: string;
    subtotal_amount: number;
    currency?: string;
  }>;
}

export interface SupplementMissingBillResult {
  bill: Bill;
  action: "created" | "updated_existing" | "replayed";
  is_zero_bill: boolean;
  payment_created: boolean;
}

export async function supplementMissingBill(
  input: SupplementMissingBillInput,
): Promise<SupplementMissingBillResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的补录参数");
  }
  if (typeof input.card_id !== "string" || !input.card_id.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少合法的卡片 ID");
  }
  if (
    typeof input.bill_month !== "string" ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.bill_month.trim())
  ) {
    throw new RpcDomainError("VALIDATION_FAILED", "账单月份必须是 YYYY-MM 格式");
  }
  const billMonth = input.bill_month.trim();

  if (typeof input.bill_amount !== "number" || !Number.isFinite(input.bill_amount)) {
    throw new RpcDomainError("VALIDATION_FAILED", "账单金额必须是有效数字");
  }
  if (
    input.min_payment !== undefined &&
    input.min_payment !== null &&
    (typeof input.min_payment !== "number" || !Number.isFinite(input.min_payment) || input.min_payment < 0)
  ) {
    throw new RpcDomainError("VALIDATION_FAILED", "最低还款额必须是不小于 0 的数字");
  }
  if (typeof input.due_date !== "string" || !isValidCalendarDate(input.due_date)) {
    throw new RpcDomainError("VALIDATION_FAILED", "最后还款日必须是 YYYY-MM-DD 格式的真实日历日");
  }
  assertOptionalDate(input.statement_date, "账单日", { allowNull: true });
  assertOptionalDate(input.statement_start, "账期开始日", { allowNull: true });
  assertOptionalDate(input.statement_end, "账期结束日", { allowNull: true });
  if (input.statement_start && input.statement_end && input.statement_start > input.statement_end) {
    throw new RpcDomainError("VALIDATION_FAILED", "账期开始日不能晚于账期结束日");
  }

  const clientId = normalizeClientBillId(input.id);
  const { data: card, error: cardError } = await queryOne<{
    id: string;
    account_id: string | null;
    holder_id: string;
    created_by: string | null;
    managed_by: string | null;
    auth_user_id: string | null;
    currency: string | null;
  }>(
    `SELECT cc.id, cc.account_id, cc.holder_id,
            h.created_by, h.managed_by, h.auth_user_id, cp.currency
     FROM credit_cards cc
     JOIN card_holders h ON h.id = cc.holder_id
     LEFT JOIN card_products cp ON cp.id = cc.card_product_id
     WHERE cc.id = ?`,
    [input.card_id],
  );
  if (cardError) throw new Error(cardError.message);
  if (!card) throw new RpcDomainError("NOT_FOUND", "卡片不存在");

  if (input.user_id) {
    const owned =
      card.created_by === input.user_id ||
      card.managed_by === input.user_id ||
      card.auth_user_id === input.user_id;
    if (!owned) {
      throw new MemberScopeError("无权操作其他用户的卡片");
    }
  }

  const accountId = card.account_id;
  let anchorCardId = card.id;
  let statementMode: string | null = null;
  let currency = card.currency || "CNY";

  if (accountId) {
    const { data: account, error: accountError } = await queryOne<{
      id: string;
      statement_mode: string;
      holder_id: string;
      primary_card_id: string | null;
    }>(
      "SELECT id, statement_mode, holder_id, primary_card_id FROM credit_accounts WHERE id = ?",
      [accountId],
    );
    if (accountError) throw new Error(accountError.message);
    if (!account || account.holder_id !== card.holder_id) {
      throw new RpcDomainError("VALIDATION_FAILED", "信用账户与卡片归属不符");
    }
    statementMode = account.statement_mode;
    if (statementMode === "merged") {
      const { data: memberRows, error: memberErr } = await query<{
        id: string;
        status: string;
        card_type: string | null;
        created_at: string;
        currency: string | null;
        bill_count: number;
      }>(
        `SELECT cc.id, cc.status, cc.card_type, cc.created_at, cp.currency,
                (SELECT COUNT(*) FROM bills bi WHERE bi.card_id = cc.id) AS bill_count
         FROM credit_cards cc
         LEFT JOIN card_products cp ON cp.id = cc.card_product_id
         WHERE cc.account_id = ? AND cc.holder_id = ?`,
        [accountId, card.holder_id],
      );
      if (memberErr) throw new Error(memberErr.message);
      const members = memberRows || [];
      const activeMembers = members.filter(
        (m) => m.status === "active" && (m.card_type ?? "credit") === "credit",
      );
      const primaryActive = account.primary_card_id
        ? activeMembers.find((m) => m.id === account.primary_card_id)
        : undefined;
      if (primaryActive) {
        anchorCardId = primaryActive.id;
        currency = primaryActive.currency || currency;
      } else if (activeMembers.length > 0) {
        const sorted = [...activeMembers].sort((a, b) => {
          const diff = Number(b.bill_count || 0) - Number(a.bill_count || 0);
          if (diff !== 0) return diff;
          if (a.created_at !== b.created_at) return a.created_at.localeCompare(b.created_at);
          return a.id.localeCompare(b.id);
        });
        anchorCardId = sorted[0].id;
        currency = sorted[0].currency || currency;
      } else if (account.primary_card_id && members.some((m) => m.id === account.primary_card_id)) {
        anchorCardId = account.primary_card_id;
      }
    }
  }

  // Idempotent replay by client UUID
  if (clientId) {
    const { data: existingById } = await queryOne<{ id: string; card_id: string }>(
      "SELECT id, card_id FROM bills WHERE id = ?",
      [clientId],
    );
    if (existingById) {
      const sameHolder = await isSameCardHolder(existingById.card_id, anchorCardId);
      if (!sameHolder) {
        throw new RpcDomainError("CONFLICT", "该账单标识已被其他持卡人使用，请重新创建", {
          bill_id: clientId,
        });
      }
      const replayed = await getBillById(clientId);
      if (replayed) {
        return {
          bill: replayed as unknown as Bill,
          action: "replayed",
          is_zero_bill: effectiveBillAmount(replayed) === 0,
          payment_created: false,
        };
      }
    }
  }

  const findExistingBill = async () => {
    if (statementMode === "merged" && accountId) {
      const res = await queryOne<{ id: string; bill_amount_override: number | null }>(
        `SELECT id, bill_amount_override
         FROM bills
         WHERE bill_month = ?
           AND (account_id = ? OR card_id IN (SELECT id FROM credit_cards WHERE account_id = ?))
         ORDER BY created_at ASC
         LIMIT 1`,
        [billMonth, accountId, accountId],
      );
      if (res.error) throw new Error(res.error.message);
      return res.data;
    }
    const res = await queryOne<{ id: string; bill_amount_override: number | null }>(
      `SELECT id, bill_amount_override
       FROM bills
       WHERE card_id = ? AND bill_month = ?
       LIMIT 1`,
      [anchorCardId, billMonth],
    );
    if (res.error) throw new Error(res.error.message);
    return res.data;
  };

  const applyUpdateExisting = async (existingId: string): Promise<SupplementMissingBillResult> => {
    const patch: BillFieldPatch = {
      amount: input.bill_amount,
    };
    if (input.pin_due_date) patch.due_date = input.due_date;
    if (input.pin_statement_date) patch.statement_date = input.statement_date ?? null;
    if (input.pin_min_payment) patch.min_payment = input.min_payment ?? null;
    if (input.statement_start !== undefined) patch.statement_start = input.statement_start;
    if (input.statement_end !== undefined) patch.statement_end = input.statement_end;

    await updateBillFields(existingId, patch);

    if (input.subtotals && input.subtotals.length > 0) {
      const subStmts = input.subtotals.map((sub) => ({
        sql:
          "INSERT INTO bill_card_subtotals (id, bill_id, card_id, card_tail, subtotal_amount, currency, source) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'manual') ON CONFLICT(bill_id, card_tail) DO UPDATE SET " +
          "card_id = excluded.card_id, subtotal_amount = excluded.subtotal_amount, currency = excluded.currency",
        params: [
          uuid(),
          existingId,
          sub.card_id || null,
          sub.card_tail,
          sub.subtotal_amount,
          sub.currency || currency,
        ],
      }));
      const { error: subErr } = await batch(subStmts);
      if (subErr) throw new Error(subErr.message);
    }

    let paymentCreated = false;
    if (input.mark_as_paid && input.bill_amount > 0) {
      const alreadyPaid = await getPaymentTotal(existingId);
      const remaining = Math.max(0, input.bill_amount - alreadyPaid);
      if (remaining > 0.01) {
        await recordPayment({
          bill_id: existingId,
          amount: remaining,
          paid_at: getLocalTodayString(),
          channel: "手动补录结清",
          note: "超期未出账手动补录并标记已还清",
          idempotency_key: `supp_pay_${existingId}`,
        });
        paymentCreated = true;
      }
    }

    const updated = await getBillById(existingId);
    if (!updated) throw new Error("账单补录更新失败");
    return {
      bill: updated as unknown as Bill,
      action: "updated_existing",
      is_zero_bill: input.bill_amount === 0,
      payment_created: paymentCreated,
    };
  };

  const existing = await findExistingBill();
  if (existing) {
    if (existing.bill_amount_override != null) {
      throw new RpcDomainError("CONFLICT", "该账期账单已存在记录", {
        existing_bill_id: existing.id,
      });
    }
    return applyUpdateExisting(existing.id);
  }

  const id = clientId ?? uuid();
  // is_zero_bill 仅标识 0 元零账单（供客户端展示零账单文案兼容）；
  // noPaymentNeeded 覆盖 0 元与负金额溢缴款，统一跳过生成还款记录并直接置为 paid。
  const isZeroBill = input.bill_amount === 0;
  const noPaymentNeeded = input.bill_amount <= 0;
  const markAsPaid = Boolean(input.mark_as_paid) && !noPaymentNeeded;
  const minPaymentBase = noPaymentNeeded ? 0 : (input.min_payment ?? 0);
  const initialStatus: Bill["status"] = noPaymentNeeded ? "paid" : "unpaid";

  const stmts: { sql: string; params: unknown[] }[] = [
    {
      sql:
        "INSERT INTO bills (" +
        "id, account_id, card_id, bill_month, statement_start, statement_end, " +
        "statement_date, statement_date_override, bill_amount, bill_amount_override, " +
        "min_payment, min_payment_override, due_date, due_date_override, status" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params: [
        id,
        accountId,
        anchorCardId,
        billMonth,
        input.statement_start || null,
        input.statement_end || null,
        input.statement_date || null,
        input.pin_statement_date ? (input.statement_date ?? null) : null,
        input.bill_amount,
        input.bill_amount,
        minPaymentBase,
        input.pin_min_payment ? (input.min_payment ?? null) : null,
        input.due_date,
        input.pin_due_date ? input.due_date : null,
        initialStatus,
      ],
    },
  ];

  if (markAsPaid) {
    stmts.push({
      sql:
        "INSERT INTO payments (id, bill_id, amount, paid_at, channel, note, idempotency_key, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      params: [
        uuid(),
        id,
        input.bill_amount,
        getLocalTodayString(),
        "手动补录结清",
        "超期未出账手动补录并标记已还清",
        `supp_pay_${id}`,
        now(),
      ],
    });
  }

  if (!noPaymentNeeded) {
    stmts.push(buildAtomicBillStatusRecalcStatement(id));
  }

  for (const sub of input.subtotals ?? []) {
    stmts.push({
      sql:
        "INSERT INTO bill_card_subtotals (id, bill_id, card_id, card_tail, subtotal_amount, currency, source) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'manual') ON CONFLICT(bill_id, card_tail) DO UPDATE SET " +
        "card_id = excluded.card_id, subtotal_amount = excluded.subtotal_amount, currency = excluded.currency",
      params: [
        uuid(),
        id,
        sub.card_id || null,
        sub.card_tail,
        sub.subtotal_amount,
        sub.currency || currency,
      ],
    });
  }

  const { error } = await batch(stmts);
  if (error) {
    if (error.message.includes("UNIQUE constraint failed")) {
      if (clientId) {
        const { data: twin } = await queryOne<{ id: string }>(
          "SELECT id FROM bills WHERE id = ?",
          [clientId],
        );
        if (twin) {
          const replayed = await getBillById(clientId);
          if (replayed) {
            return {
              bill: replayed as unknown as Bill,
              action: "replayed",
              is_zero_bill: effectiveBillAmount(replayed) === 0,
              payment_created: false,
            };
          }
        }
      }
      const winner = await findExistingBill();
      if (winner && winner.bill_amount_override == null) {
        return applyUpdateExisting(winner.id);
      }
      throw new RpcDomainError(
        "CONFLICT",
        "该账期账单已存在记录",
        winner ? { existing_bill_id: winner.id } : {},
      );
    }
    throw new Error(error.message);
  }

  const created = await getBillById(id);
  if (!created) throw new Error("账单补录创建失败");
  return {
    bill: created as unknown as Bill,
    action: "created",
    is_zero_bill: isZeroBill,
    payment_created: markAsPaid,
  };
}
