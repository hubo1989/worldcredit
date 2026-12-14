// lib/__tests__/email-recognition-rules.test.ts — HUBO-39 邮件识别规则与草稿箱纠错沉淀集成测试。
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createOpportunityDb, type SqliteD1, autoVerifyTestUsers } from "./helpers/sqlite-d1";
import { setDb, setWorkerEnv } from "../db/client";
import { encryptToken } from "../gmail/token-crypto";
import {
  confirmBillImportDraft,
  createBillImportDraft,
  discardBillImportDraft,
} from "../api/billDrafts.server";
import {
  createEmailRecognitionRule,
  deleteEmailRecognitionRule,
  listEmailRecognitionRules,
} from "../api/emailRules.server";
import { resolveBillAttribution } from "../email-core/bills";
import { ingestStatementEmail } from "../email-core/ingest";
import { parseRawMessage } from "../email-core/mime";
import { syncUserGmail, __setGmailSyncDeps } from "../gmail/sync.server";

let db: SqliteD1;
const SECRET = "test-email-rules-secret";

function toRawB64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function seedBase(userId: string, holderId: string, cardId: string, last4: string) {
  await db
    .prepare(
      "INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(userId, `${userId}@example.test`, "x", userId, "2026-10-01T00:00:00Z")
    .run();
  await db
    .prepare(
      "INSERT INTO card_holders (id, created_by, managed_by, name, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(holderId, userId, userId, `Holder-${userId}`, "2026-10-01T00:00:00Z")
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO banks (id, name, short_name, is_active, created_at) VALUES (?, ?, ?, 1, ?)",
    )
    .bind("bank-cmb", "招商银行", "招行", "2026-10-01T00:00:00Z")
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO card_products (id, bank_id, bank_name, card_name, currency, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind("prod-cmb", "bank-cmb", "招商银行", "经典白", "CNY", "2026-10-01T00:00:00Z")
    .run();
  await db
    .prepare(
      `INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, billing_day, credit_limit, status, card_type, created_at)
       VALUES (?, ?, 'prod-cmb', ?, 5, 50000, 'active', 'credit', '2026-10-01T00:00:00Z')`,
    )
    .bind(cardId, holderId, last4)
    .run();
}

describe("HUBO-39 user email recognition rules", () => {
  beforeEach(async () => {
    db = await createOpportunityDb();
    autoVerifyTestUsers(db);
    setDb(db as unknown as D1Database);
    setWorkerEnv({ SESSION_SECRET: SECRET });
    await seedBase("u1", "h1", "c1", "8888");
    await seedBase("u2", "h2", "c2", "9999");
  });

  afterEach(() => {
    __setGmailSyncDeps(null);
    vi.restoreAllMocks();
  });

  it("discarding a draft with ignore_sender skips subsequent emails from the same sender without calling LLM", async () => {
    const draft = await createBillImportDraft({
      created_by: "u1",
      source_type: "email",
      parsed_payload: {
        is_bill: false,
        from_email: "promo@spam-bank.test",
        email_subject: "积分兑换优惠",
      },
    });

    await discardBillImportDraft(draft.id, { ignore_sender: true }, "u1");

    const rules = await listEmailRecognitionRules("u1");
    expect(rules).toHaveLength(1);
    expect(rules[0].rule_type).toBe("ignore_sender");
    expect(rules[0].sender_email).toBe("promo@spam-bank.test");

    const enc = await encryptToken("rt-u1", SECRET);
    await db
      .prepare(
        "INSERT INTO gmail_connections (id, user_id, google_sub, email, refresh_token_enc, scopes, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind("conn-1", "u1", "sub-1", "u1@example.test", enc, "gmail.readonly", "active")
      .run();

    const rawBytes = new TextEncoder().encode(
      "From: Promo <promo@spam-bank.test>\r\nTo: u1@example.test\r\nSubject: 积分活动通知\r\nMessage-ID: <msg-ignored-1@spam-bank.test>\r\n\r\n本期应还 999.00",
    );
    const parseSpy = vi.fn(async () => ({
      is_bill: true,
      bill_amount: 999,
      bill_month: "2026-11",
      due_date: "2026-11-25",
    }));
    __setGmailSyncDeps({
      sessionSecret: SECRET,
      bucket: null,
      parse: parseSpy,
      fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/token")) {
          return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }));
        }
        if (url.includes("/messages?")) {
          return new Response(JSON.stringify({ messages: [{ id: "gm-1", threadId: "th-1" }] }));
        }
        return new Response(JSON.stringify({ raw: toRawB64(rawBytes) }));
      }),
    });

    const summary = await syncUserGmail("u1");
    expect(summary.scanned).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.drafted).toBe(0);
    expect(summary.written).toBe(0);
    expect(parseSpy).not.toHaveBeenCalled();

    const syncRow = await db
      .prepare(
        "SELECT status, error_msg FROM gmail_sync_messages WHERE user_id = ? AND gmail_message_id = ?",
      )
      .bind("u1", "gm-1")
      .first<{ status: string; error_msg: string | null }>();
    expect(syncRow?.status).toBe("skipped");
    expect(syncRow?.error_msg).toContain("忽略发件人");

    // Deleting the rule restores default behavior
    await deleteEmailRecognitionRule(rules[0].id, "u1");
    expect(await listEmailRecognitionRules("u1")).toHaveLength(0);

    const secondRaw = new TextEncoder().encode(
      "From: Promo <promo@spam-bank.test>\r\nTo: u1@example.test\r\nSubject: 积分活动通知2\r\nMessage-ID: <msg-restored-2@spam-bank.test>\r\n\r\n本期应还 999.00",
    );
    const ingestRes = await ingestStatementEmail({
      db: db as unknown as D1Database,
      userId: "u1",
      top: parseRawMessage(secondRaw),
      deliveryId: "msg-restored-2",
      parseText: parseSpy,
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(ingestRes.draftIds).toHaveLength(1);
  });

  it("confirming a draft with remember_sender_mapping prioritizes target card in resolveBillAttribution", async () => {
    const draft = await createBillImportDraft({
      created_by: "u1",
      card_id: "c1",
      source_type: "email",
      parsed_payload: {
        is_bill: true,
        bank_name: "Mystery Global Bank",
        bill_month: "2026-10",
        bill_amount: 1200,
        due_date: "2026-11-15",
        due_date_status: "exact",
        currency: "CNY",
        from_email: "ebill@mystery-bank.test",
      },
    });

    await confirmBillImportDraft(
      draft.id,
      { remember_sender_mapping: true, remember_bank_alias: true },
      "u1",
    );

    const rules = await listEmailRecognitionRules("u1");
    expect(rules).toHaveLength(1);
    expect(rules[0].rule_type).toBe("sender_card_mapping");
    expect(rules[0].target_card_id).toBe("c1");
    expect(rules[0].target_bank_id).toBe("bank-cmb");

    const attribution = await resolveBillAttribution(db as unknown as D1Database, {
      userId: "u1",
      fromEmail: "Billing <ebill@mystery-bank.test>",
      statement: {
        is_bill: true,
        bank_name: "Unrecognized Alias",
        currency: "CNY",
        bill_amount: 500,
        bill_month: "2026-11",
        due_date: "2026-12-05",
        due_date_status: "exact",
      },
    });

    expect(attribution.trusted).toBe(true);
    expect(attribution.cardId).toBe("c1");
    expect(attribution.holderId).toBe("h1");
    expect(attribution.source).toBe("unique_card");

    // After deleting rule, attribution returns unknown
    await deleteEmailRecognitionRule(rules[0].id, "u1");
    const afterDelete = await resolveBillAttribution(db as unknown as D1Database, {
      userId: "u1",
      fromEmail: "Billing <ebill@mystery-bank.test>",
      statement: {
        is_bill: true,
        bank_name: "Unrecognized Alias",
        currency: "CNY",
        bill_amount: 500,
        bill_month: "2026-11",
        due_date: "2026-12-05",
        due_date_status: "exact",
      },
    });
    expect(afterDelete.cardId).toBeNull();
    expect(afterDelete.source).toBe("unknown");
  });

  it("enforces strict user_id isolation across list, delete, and attribution", async () => {
    const u1Rule = await createEmailRecognitionRule(
      {
        rule_type: "sender_card_mapping",
        sender_email: "shared-sender@bank.test",
        target_card_id: "c1",
      },
      "u1",
    );

    expect(await listEmailRecognitionRules("u2")).toHaveLength(0);
    await expect(deleteEmailRecognitionRule(u1Rule.id, "u2")).rejects.toThrow(/无权删除|不存在/);

    // u1's mapping rule must NOT leak into u2's attribution
    const u2Attr = await resolveBillAttribution(db as unknown as D1Database, {
      userId: "u2",
      fromEmail: "shared-sender@bank.test",
      statement: {
        is_bill: true,
        bank_name: "Unknown",
        currency: "CNY",
      },
    });
    expect(u2Attr.cardId).toBeNull();
    expect(u2Attr.source).toBe("unknown");
  });
});
