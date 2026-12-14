import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyLocalMigrations,
  auditOwnershipMigration,
  captureReconciliationSnapshot,
  compareReconciliationSnapshots,
  generateMigrationSql,
  openLocalDatabase,
  runOwnershipMigration,
} from "../../scripts/t1-7-ownership-migration.mjs";
import type { OwnershipMigrationReport } from "../../scripts/t1-7-ownership-migration";
import { createSqliteD1, SQLITE_D1_MIGRATIONS_DIR, type SqliteD1 } from "./helpers/sqlite-d1";

const MIGRATION_0045 = "0045_seed_mainstream_card_rules.sql";
// main 已经占用的 0046/0047：重编号后 W1/W2-S 从 0048 起，存量库升级必须先补齐这两条。
const MIGRATION_0046_MAIN = "0046_bill_auto_matched_without_last4.sql";
const MIGRATION_0047_MAIN = "0047_email_recognition_rules.sql";
/** W1/W2-S 之前的最新 main 基线（存量库升级场景的起点）。 */
const PRE_W1_BASELINE = MIGRATION_0047_MAIN;
const MIGRATION_0048 = "0048_w1_ownership_and_private_catalog.sql";
const MIGRATION_0049 = "0049_w2_account_apple_and_deletion.sql";
const SCRIPT_PATH = join(SQLITE_D1_MIGRATIONS_DIR, "../../scripts/t1-7-ownership-migration.mjs");

const openDbs: SqliteD1[] = [];
const tempDirs: string[] = [];

function newDb(): SqliteD1 {
  const db = createSqliteD1();
  db.exec("PRAGMA trusted_schema = OFF");
  openDbs.push(db);
  return db;
}

function readMigration(filename: string): string {
  return readFileSync(join(SQLITE_D1_MIGRATIONS_DIR, filename), "utf8");
}

function readRollback(filename: string): string {
  return readMigration(filename)
    .split("\n")
    .filter((line) => line.startsWith("-- rollback: "))
    .map((line) => line.slice("-- rollback: ".length))
    .join("\n");
}

function applyUpTo(db: SqliteD1, upToFile: string | null = null): string[] {
  const files = readdirSync(SQLITE_D1_MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const applied: string[] = [];
  for (const file of files) {
    if (upToFile && file > upToFile) break;
    db.exec(readMigration(file));
    applied.push(file);
  }
  return applied;
}

function seedLegacy0045FamilyWorld(db: { exec(sql: string): void }): void {
  db.exec(`
    INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
      ('u_admin', 'hubo1989@gmail.com', 'google:google-sub-admin-1', '主账号', 'admin', '2026-01-01T00:00:00Z'),
      ('u_wife', 'wife@example.test', 'pbkdf2:hash-wife', '家人', 'member', '2026-01-02T00:00:00Z'),
      ('u_member', 'member@example.test', 'pbkdf2:hash-member', '普通成员', 'member', '2026-01-03T00:00:00Z'),
      ('u_stranger', 'stranger@example.test', 'google:google-sub-stranger', '陌生用户', 'member', '2026-01-04T00:00:00Z');

    INSERT INTO banks (id, name, country) VALUES
      ('bk_cmb', '测试招商银行', 'CN'),
      ('bk_chase', 'Test Chase', 'US'),
      ('bk_hsbc_hk', 'Test HSBC HK', 'HK');

    INSERT INTO card_products (id, bank_id, bank_name, card_name, currency) VALUES
      ('cp_cny', 'bk_cmb', '测试招商银行', '经典白', 'CNY'),
      ('cp_usd', 'bk_chase', 'Test Chase', 'Sapphire Preferred', 'USD'),
      ('cp_hkd', 'bk_hsbc_hk', 'Test HSBC HK', 'Pulse', 'HKD');

    -- h_self: admin 自己管理；h_wife: admin 管理且历史 auth_user_id 绑定到 u_wife；
    -- h_member: u_member 自己管理且冗余自绑定 auth_user_id = u_member；
    -- h_legacy_creator: created_by 为失效旧 InsForge ID，managed_by 为 u_admin；
    -- h_stranger: 陌生用户数据（完全独立）
    INSERT INTO card_holders (id, created_by, managed_by, auth_user_id, name, email) VALUES
      ('h_self', 'u_admin', 'u_admin', NULL, '本人', 'hubo1989@gmail.com'),
      ('h_wife', 'u_admin', 'u_admin', 'u_wife', '配偶', 'wife@example.test'),
      ('h_member', 'u_member', 'u_member', 'u_member', '普通成员本人', 'member@example.test'),
      ('h_legacy_creator', 'legacy-insforge-deleted-uid', 'u_admin', NULL, '父母卡', NULL),
      ('h_stranger', 'u_stranger', 'u_stranger', NULL, '陌生人', 'stranger@example.test');

    INSERT INTO credit_accounts (id, holder_id, bank_id, bank_name, currency, statement_mode, quota_mode, billing_day) VALUES
      ('acc_self_cny', 'h_self', 'bk_cmb', '测试招商银行', 'CNY', 'merged', 'shared', 5),
      ('acc_wife_usd', 'h_wife', 'bk_chase', 'Test Chase', 'USD', 'independent', 'independent', 12),
      ('acc_wife_hkd', 'h_wife', 'bk_hsbc_hk', 'Test HSBC HK', 'HKD', 'independent', 'independent', 18),
      ('acc_parent_cny', 'h_legacy_creator', 'bk_cmb', '测试招商银行', 'CNY', 'independent', 'independent', 8),
      ('acc_stranger_cny', 'h_stranger', 'bk_cmb', '测试招商银行', 'CNY', 'independent', 'independent', 15);

    INSERT INTO credit_cards (id, holder_id, account_id, card_product_id, card_number_last4, credit_limit, billing_day) VALUES
      ('cc_self_1', 'h_self', 'acc_self_cny', 'cp_cny', '1001', 50000, 5),
      ('cc_wife_usd', 'h_wife', 'acc_wife_usd', 'cp_usd', '2002', 10000, 12),
      ('cc_wife_hkd', 'h_wife', 'acc_wife_hkd', 'cp_hkd', '2003', 30000, 18),
      ('cc_parent_1', 'h_legacy_creator', 'acc_parent_cny', 'cp_cny', '3001', 20000, 8),
      ('cc_stranger_1', 'h_stranger', 'acc_stranger_cny', 'cp_cny', '9001', 15000, 15);

    UPDATE credit_accounts SET primary_card_id = 'cc_self_1' WHERE id = 'acc_self_cny';
    UPDATE credit_accounts SET primary_card_id = 'cc_wife_usd' WHERE id = 'acc_wife_usd';
    UPDATE credit_accounts SET primary_card_id = 'cc_wife_hkd' WHERE id = 'acc_wife_hkd';
    UPDATE credit_accounts SET primary_card_id = 'cc_parent_1' WHERE id = 'acc_parent_cny';
    UPDATE credit_accounts SET primary_card_id = 'cc_stranger_1' WHERE id = 'acc_stranger_cny';

    INSERT INTO bills (id, account_id, card_id, bill_month, bill_amount, bill_amount_override, due_date, status) VALUES
      ('b_self_1', 'acc_self_cny', 'cc_self_1', '2026-10', 3200.50, NULL, '2026-10-25', 'partial'),
      ('b_wife_usd_1', 'acc_wife_usd', 'cc_wife_usd', '2026-10', 500.00, 480.25, '2026-11-05', 'partial'),
      ('b_wife_hkd_1', 'acc_wife_hkd', 'cc_wife_hkd', '2026-10', 1800.00, NULL, '2026-11-08', 'unpaid'),
      ('b_parent_1', 'acc_parent_cny', 'cc_parent_1', '2026-10', 999.99, NULL, '2026-10-28', 'unpaid'),
      ('b_stranger_1', 'acc_stranger_cny', 'cc_stranger_1', '2026-10', 600.00, NULL, '2026-11-05', 'unpaid');

    INSERT INTO bill_card_subtotals (id, bill_id, card_id, card_tail, subtotal_amount, currency) VALUES
      ('bcs_self_1', 'b_self_1', 'cc_self_1', '1001', 3200.50, 'CNY'),
      ('bcs_wife_usd_1', 'b_wife_usd_1', 'cc_wife_usd', '2002', 480.25, 'USD');

    INSERT INTO payments (id, bill_id, amount, paid_at, idempotency_key) VALUES
      ('pay_self_1', 'b_self_1', 1000.00, '2026-10-15', 'idem-self-1'),
      ('pay_self_2', 'b_self_1', 200.50, '2026-10-18', 'idem-self-2'),
      ('pay_wife_usd_1', 'b_wife_usd_1', 200.25, '2026-10-20', 'idem-wife-usd-1'),
      ('pay_parent_1', 'b_parent_1', 999.99, '2026-10-21', 'idem-parent-1');

    UPDATE bills SET status = 'paid' WHERE id = 'b_parent_1';

    INSERT INTO bill_items (id, bill_id, description, amount, currency) VALUES
      ('bi_wife_1', 'b_wife_usd_1', 'Whole Foods', 120.25, 'USD');

    INSERT INTO installment_plans (
      id, card_id, title, currency, principal_amount, total_periods, paid_periods,
      start_month, due_day, status
    ) VALUES (
      'ip_wife_1', 'cc_wife_hkd', 'Apple Store', 'HKD', 1800, 6, 1, '2026-10', 18, 'active'
    );

    INSERT INTO device_tokens (id, user_id, platform, token, app_version) VALUES
      ('dt_admin', 'u_admin', 'ios', 'apns-token-admin-1', '1.0.0');

    -- Opportunity ledger rows for h_wife (to verify Phase 2 fan-out & purge locks)
    INSERT INTO opportunity_definitions (id, kind, visibility, private_holder_id, created_by, created_at) VALUES
      ('odef_shared', 'benefit', 'shared', NULL, 'u_admin', '2026-01-01T00:00:00Z'),
      ('odef_priv_wife', 'private_reward', 'private', 'h_wife', 'u_admin', '2026-01-01T00:00:00Z');

    INSERT INTO opportunity_rule_versions (id, definition_id, version, effective_from, rules_json, verification, published_at) VALUES
      ('orv_shared', 'odef_shared', 1, '2026-01-01', '{"limit":6}', 'official_verified', '2026-01-01T00:00:00Z'),
      ('orv_priv_wife', 'odef_priv_wife', 1, '2026-01-01', '{"limit":2}', 'user_confirmed', '2026-01-01T00:00:00Z');

    INSERT INTO opportunity_accounts (id, definition_id, holder_id, scope_kind, scope_key, created_by, created_at) VALUES
      ('oacc_wife', 'odef_priv_wife', 'h_wife', 'card', 'card:cc_wife_usd', 'u_admin', '2026-01-01T00:00:00Z');

    INSERT INTO opportunity_account_cards (account_id, definition_id, holder_id, card_id) VALUES
      ('oacc_wife', 'odef_priv_wife', 'h_wife', 'cc_wife_usd');

    INSERT INTO opportunity_cycles (
      id, account_id, version_id, version_as_of_on, cycle_key, allocation_kind,
      period_start_on, usable_start_on, time_zone, count_limit, created_at
    ) VALUES (
      'ocyc_wife', 'oacc_wife', 'orv_priv_wife', '2026-10-01', '2026', 'regular',
      '2026-01-01', '2026-10-01', 'Asia/Shanghai', 2, '2026-10-01T00:00:00Z'
    );

    INSERT INTO opportunity_commands (id, actor_user_id, request_key, request_hash, command_type, created_at) VALUES
      ('ocmd_wife', 'u_admin', 'req-1', 'hash-1', 'record_usage', '2026-10-05T00:00:00Z');

    INSERT INTO opportunity_events (
      id, command_id, entity_kind, entity_id, event_type, account_id, cycle_id,
      delta_used_count, created_at
    ) VALUES (
      'oev_wife', 'ocmd_wife', 'usage', 'ousg_wife', 'usage.recorded', 'oacc_wife', 'ocyc_wife',
      1, '2026-10-05T00:00:00Z'
    );

    INSERT INTO opportunity_usages (
      id, account_id, cycle_id, card_id, used_on, quantity, created_by, updated_by, created_at, updated_at
    ) VALUES (
      'ousg_wife', 'oacc_wife', 'ocyc_wife', 'cc_wife_usd', '2026-10-05', 1,
      'u_admin', 'u_admin', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z'
    );
  `);
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("0048 & 0049 D1 migrations (W1 ownership + W2-S account/Apple/deletion)", () => {
  it("applies cleanly from an empty database through 0049 with trusted_schema=OFF and passes integrity checks", () => {
    const db = newDb();
    const applied = applyUpTo(db, null);
    expect(applied).toContain(MIGRATION_0045);
    expect(applied).toContain(MIGRATION_0048);
    expect(applied).toContain(MIGRATION_0049);

    const tables = db.raw
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
          'holder_shares', '_cascade_purge_locks', 'auth_verification_codes',
          'email_delivery_logs', 'email_suppressions', 'account_deletion_audit_logs'
        ) ORDER BY name`,
      )
      .all()
      .map((row) => String(row.name));
    expect(tables).toEqual([
      "_cascade_purge_locks",
      "account_deletion_audit_logs",
      "auth_verification_codes",
      "email_delivery_logs",
      "email_suppressions",
      "holder_shares",
    ]);

    const views = db.raw
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'view' AND name IN (
          'sync_holder_owners', 'phase2_sync_holder_owners'
        ) ORDER BY name`,
      )
      .all()
      .map((row) => String(row.name));
    expect(views).toEqual(["phase2_sync_holder_owners", "sync_holder_owners"]);

    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.raw.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it("upgrades a populated pre-W1 (main 0047) database, backfills google_sub/email_verified_at, and enforces all CHECK/UNIQUE constraints", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);

    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));

    // Backfilled users fields
    expect(
      db.raw
        .prepare(
          "SELECT id, google_sub, email_verified_at, session_epoch, sync_epoch, apple_email_is_private FROM users ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: "u_admin",
        google_sub: "google-sub-admin-1",
        email_verified_at: "2026-01-01T00:00:00Z",
        session_epoch: 1,
        sync_epoch: 1,
        apple_email_is_private: 0,
      },
      {
        id: "u_member",
        google_sub: null,
        email_verified_at: "2026-01-03T00:00:00Z",
        session_epoch: 1,
        sync_epoch: 1,
        apple_email_is_private: 0,
      },
      {
        id: "u_stranger",
        google_sub: "google-sub-stranger",
        email_verified_at: "2026-01-04T00:00:00Z",
        session_epoch: 1,
        sync_epoch: 1,
        apple_email_is_private: 0,
      },
      {
        id: "u_wife",
        google_sub: null,
        email_verified_at: "2026-01-02T00:00:00Z",
        session_epoch: 1,
        sync_epoch: 1,
        apple_email_is_private: 0,
      },
    ]);

    // Existing device_tokens default to production; CHECK enforces enum
    expect(
      db.raw.prepare("SELECT apns_environment FROM device_tokens WHERE id = 'dt_admin'").get(),
    ).toEqual({ apns_environment: "production" });
    db.exec(`
      INSERT INTO device_tokens (id, user_id, platform, token, apns_environment)
      VALUES ('dt_dev', 'u_admin', 'ios', 'apns-token-dev-1', 'development');
    `);
    expect(() =>
      db.exec(`
        INSERT INTO device_tokens (id, user_id, platform, token, apns_environment)
        VALUES ('dt_bad', 'u_admin', 'ios', 'apns-token-bad', 'sandbox');
      `),
    ).toThrow(/CHECK/);

    // Private banks & card_products: per-user case-insensitive uniqueness + owner_id sync routing
    db.exec("DELETE FROM sync_changes;");
    db.exec(`
      INSERT INTO banks (id, name, display_name, owner_user_id, country) VALUES
        ('bk_priv_a', 'priv:u_member:local bank', 'Local Bank', 'u_member', 'CN'),
        ('bk_priv_b', 'priv:u_stranger:local bank', 'Local Bank', 'u_stranger', 'CN');
      INSERT INTO card_products (id, bank_id, bank_name, card_name, owner_user_id) VALUES
        ('cp_priv_a', 'bk_priv_a', 'Local Bank', '标准信用卡', 'u_member');
    `);
    expect(() =>
      db.exec(`
        INSERT INTO banks (id, name, display_name, owner_user_id, country)
        VALUES ('bk_priv_a_dup', 'priv:u_member:local bank 2', 'local bank', 'u_member', 'CN');
      `),
    ).toThrow(/UNIQUE/);
    expect(
      db.raw.prepare("SELECT owner_id, tbl, row_id, op FROM sync_changes ORDER BY seq").all(),
    ).toEqual([
      { owner_id: "u_member", tbl: "banks", row_id: "bk_priv_a", op: "upsert" },
      { owner_id: "u_stranger", tbl: "banks", row_id: "bk_priv_b", op: "upsert" },
      { owner_id: "u_member", tbl: "card_products", row_id: "cp_priv_a", op: "upsert" },
    ]);

    // Changing owner_user_id on banks / card_products must emit delete for OLD scope before upsert for NEW scope
    db.exec("DELETE FROM sync_changes;");
    db.exec(`
      UPDATE banks SET owner_user_id = 'u_wife', name = 'priv:u_wife:local bank moved' WHERE id = 'bk_priv_a';
      UPDATE banks SET owner_user_id = 'u_admin' WHERE id = 'bk_cmb';
      UPDATE card_products SET owner_user_id = NULL WHERE id = 'cp_priv_a';
      UPDATE banks SET display_name = 'Local Bank Renamed' WHERE id = 'bk_priv_a';
    `);
    expect(
      db.raw.prepare("SELECT owner_id, tbl, row_id, op FROM sync_changes ORDER BY seq").all(),
    ).toEqual([
      { owner_id: "u_member", tbl: "banks", row_id: "bk_priv_a", op: "delete" },
      { owner_id: "u_wife", tbl: "banks", row_id: "bk_priv_a", op: "upsert" },
      { owner_id: null, tbl: "banks", row_id: "bk_cmb", op: "delete" },
      { owner_id: "u_admin", tbl: "banks", row_id: "bk_cmb", op: "upsert" },
      { owner_id: "u_member", tbl: "card_products", row_id: "cp_priv_a", op: "delete" },
      { owner_id: null, tbl: "card_products", row_id: "cp_priv_a", op: "upsert" },
      { owner_id: "u_wife", tbl: "banks", row_id: "bk_priv_a", op: "upsert" },
    ]);
    // Restore bk_cmb to public so later assertions match fixture expectations
    db.exec("UPDATE banks SET owner_user_id = NULL WHERE id = 'bk_cmb';");

    // Apple / Google unique partial indexes allow multiple NULLs and reject duplicates
    db.exec(`
      UPDATE users SET apple_sub = 'apple-sub-1', apple_refresh_token_enc = 'v1:enc', apple_email_is_private = 1
      WHERE id = 'u_member';
    `);
    expect(() => db.exec("UPDATE users SET apple_sub = 'apple-sub-1' WHERE id = 'u_wife'")).toThrow(
      /UNIQUE/,
    );
    expect(() =>
      db.exec("UPDATE users SET google_sub = 'google-sub-admin-1' WHERE id = 'u_wife'"),
    ).toThrow(/UNIQUE/);
    expect(() => db.exec("UPDATE users SET session_epoch = 0 WHERE id = 'u_wife'")).toThrow(
      /CHECK/,
    );

    // AI consent columns
    db.exec(`
      UPDATE users
      SET ai_consent_version = '2026-11-29', ai_consent_at = '2026-11-29T12:00:00Z', ai_consent_revoked_at = NULL
      WHERE id = 'u_member';
    `);
    expect(
      db.raw
        .prepare(
          "SELECT ai_consent_version, ai_consent_at, ai_consent_revoked_at FROM users WHERE id = 'u_member'",
        )
        .get(),
    ).toEqual({
      ai_consent_version: "2026-11-29",
      ai_consent_at: "2026-11-29T12:00:00Z",
      ai_consent_revoked_at: null,
    });

    // auth_verification_codes, email_delivery_logs, email_suppressions, account_deletion_audit_logs CHECKs
    db.exec(`
      INSERT INTO auth_verification_codes (id, email, user_id, purpose, code_hash, expires_at)
      VALUES ('code_1', 'member@example.test', 'u_member', 'register_verify', 'hmac-1', '2026-11-30T00:10:00Z');
      INSERT INTO email_delivery_logs (id, user_id, recipient_hash, template, provider, status)
      VALUES ('edl_1', 'u_member', 'sha256-1', 'register_verify', 'resend', 'sent');
      INSERT INTO email_suppressions (recipient_hash, reason) VALUES ('sha256-bounced', 'hard_bounce');
      INSERT INTO account_deletion_audit_logs (id, user_id_hash, auth_providers_json, deleted_counts_json, apple_revoke_status, gmail_revoke_status, r2_objects_deleted)
      VALUES ('audit_1', 'hmac-uid', '["apple","password"]', '{"bills":2}', 'revoked', 'not_applicable', 3);
    `);
    expect(() =>
      db.exec(`
        INSERT INTO auth_verification_codes (id, email, purpose, code_hash, expires_at)
        VALUES ('code_bad', 'a@b.c', 'invalid_purpose', 'h', '2026-11-30T00:10:00Z');
      `),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(`
        INSERT INTO account_deletion_audit_logs (id, user_id_hash, auth_providers_json)
        VALUES ('audit_bad', 'hmac-uid', '{"not":"array"}');
      `),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(`
        INSERT INTO account_deletion_audit_logs (id, user_id_hash, deleted_counts_json)
        VALUES ('audit_bad_2', 'hmac-uid', '["not-object"]');
      `),
    ).toThrow(/CHECK/);

    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("enforces _cascade_purge_locks on immutable opportunity tables and protects shared versions", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));

    // Without lock: immutable triggers abort deletes
    expect(() => db.exec("DELETE FROM opportunity_events WHERE id = 'oev_wife'")).toThrow(
      /OPPORTUNITY_IMMUTABLE_EVENT/,
    );
    expect(() =>
      db.exec("DELETE FROM opportunity_rule_versions WHERE id = 'orv_priv_wife'"),
    ).toThrow(/OPPORTUNITY_IMMUTABLE_VERSION/);

    // Unrelated user lock still aborts
    db.exec(
      "INSERT INTO _cascade_purge_locks (scope_type, scope_id) VALUES ('user', 'u_stranger');",
    );
    expect(() => db.exec("DELETE FROM opportunity_events WHERE id = 'oev_wife'")).toThrow(
      /OPPORTUNITY_IMMUTABLE_EVENT/,
    );
    expect(() =>
      db.exec("DELETE FROM opportunity_rule_versions WHERE id = 'orv_priv_wife'"),
    ).toThrow(/OPPORTUNITY_IMMUTABLE_VERSION/);

    // Matching holder lock allows deleting private events & private rule versions in topological order
    db.exec("INSERT INTO _cascade_purge_locks (scope_type, scope_id) VALUES ('holder', 'h_wife');");
    // Shared version MUST remain undeletable even with locks present
    expect(() => db.exec("DELETE FROM opportunity_rule_versions WHERE id = 'orv_shared'")).toThrow(
      /OPPORTUNITY_IMMUTABLE_VERSION/,
    );

    db.exec(`
      DELETE FROM opportunity_events WHERE id = 'oev_wife';
      DELETE FROM opportunity_usages WHERE id = 'ousg_wife';
      DELETE FROM opportunity_cycles WHERE id = 'ocyc_wife';
      DELETE FROM opportunity_account_cards WHERE account_id = 'oacc_wife';
      DELETE FROM opportunity_accounts WHERE id = 'oacc_wife';
      DELETE FROM opportunity_rule_versions WHERE id = 'orv_priv_wife';
      DELETE FROM opportunity_definitions WHERE id = 'odef_priv_wife';
      DELETE FROM _cascade_purge_locks;
    `);

    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM opportunity_events WHERE id = 'oev_wife'").get(),
    ).toEqual({ n: 0 });
    expect(
      db.raw
        .prepare("SELECT COUNT(*) AS n FROM opportunity_rule_versions WHERE id = 'orv_priv_wife'")
        .get(),
    ).toEqual({ n: 0 });
    expect(
      db.raw
        .prepare("SELECT COUNT(*) AS n FROM opportunity_rule_versions WHERE id = 'orv_shared'")
        .get(),
    ).toEqual({ n: 1 });
    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("fans out sync_changes to active holder_shares grantees and captures 0032 cascade deletes", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));
    db.exec("DELETE FROM sync_changes;");

    // Granting active share emits parent-first upserts for grantee u_wife
    db.exec(`
      INSERT INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)
      VALUES ('hs_wife', 'h_wife', 'u_wife', 'u_admin', 'write', 'active');
    `);
    const grantChanges = db.raw
      .prepare("SELECT tbl, row_id, op FROM sync_changes WHERE owner_id = 'u_wife' ORDER BY seq")
      .all() as Array<{ tbl: string; row_id: string; op: string }>;

    expect(grantChanges.every((c) => c.op === "upsert")).toBe(true);
    const firstSeq = (tbl: string) => grantChanges.findIndex((c) => c.tbl === tbl);
    expect(firstSeq("card_holders")).toBeGreaterThanOrEqual(0);
    expect(firstSeq("card_holders")).toBeLessThan(firstSeq("credit_accounts"));
    expect(firstSeq("credit_accounts")).toBeLessThan(firstSeq("credit_cards"));
    expect(firstSeq("credit_cards")).toBeLessThan(firstSeq("bills"));
    expect(firstSeq("bills")).toBeLessThan(firstSeq("bill_card_subtotals"));
    expect(firstSeq("bills")).toBeLessThan(firstSeq("payments"));
    expect(firstSeq("bills")).toBeLessThan(firstSeq("bill_items"));
    expect(firstSeq("credit_cards")).toBeLessThan(firstSeq("installment_plans"));

    // Live writes fan out to both managed_by (u_admin) and active grantee (u_wife)
    db.exec("DELETE FROM sync_changes;");
    db.exec(`
      INSERT INTO payments (id, bill_id, amount, paid_at, idempotency_key)
      VALUES ('pay_shared_live', 'b_wife_usd_1', 50.00, '2026-10-22', 'idem-shared-live');
    `);
    expect(
      db.raw
        .prepare(
          "SELECT owner_id, tbl, row_id, op FROM sync_changes WHERE tbl = 'payments' ORDER BY owner_id",
        )
        .all(),
    ).toEqual([
      { owner_id: "u_admin", tbl: "payments", row_id: "pay_shared_live", op: "upsert" },
      { owner_id: "u_wife", tbl: "payments", row_id: "pay_shared_live", op: "upsert" },
    ]);

    // Direct bill delete captures bill_card_subtotals for BOTH owners (fixing 0032 gap)
    db.exec("DELETE FROM sync_changes;");
    db.exec("DELETE FROM bills WHERE id = 'b_wife_usd_1';");
    const subtotalDeletes = db.raw
      .prepare(
        "SELECT owner_id, tbl, row_id, op FROM sync_changes WHERE tbl = 'bill_card_subtotals' AND op = 'delete' ORDER BY owner_id",
      )
      .all();
    expect(subtotalDeletes).toEqual([
      { owner_id: "u_admin", tbl: "bill_card_subtotals", row_id: "bcs_wife_usd_1", op: "delete" },
      { owner_id: "u_wife", tbl: "bill_card_subtotals", row_id: "bcs_wife_usd_1", op: "delete" },
    ]);

    // Revoking share emits child-first delete tombstones for grantee u_wife
    db.exec("DELETE FROM sync_changes;");
    db.exec("UPDATE holder_shares SET status = 'revoked' WHERE id = 'hs_wife';");
    const revokeChanges = db.raw
      .prepare("SELECT tbl, row_id, op FROM sync_changes WHERE owner_id = 'u_wife' ORDER BY seq")
      .all() as Array<{ tbl: string; row_id: string; op: string }>;
    expect(revokeChanges.length).toBeGreaterThan(0);
    expect(revokeChanges.every((c) => c.op === "delete")).toBe(true);
    expect(revokeChanges.at(-1)).toEqual({ tbl: "card_holders", row_id: "h_wife", op: "delete" });

    // Deleting a holder with credit_accounts (after removing RESTRICT bills) captures credit_accounts delete
    db.exec("DELETE FROM sync_changes;");
    db.exec(`
      DELETE FROM bills WHERE id = 'b_self_1';
      DELETE FROM card_holders WHERE id = 'h_self';
    `);
    expect(
      db.raw
        .prepare(
          "SELECT owner_id, tbl, row_id, op FROM sync_changes WHERE tbl = 'credit_accounts' AND row_id = 'acc_self_cny' AND op = 'delete'",
        )
        .all(),
    ).toEqual([
      { owner_id: "u_admin", tbl: "credit_accounts", row_id: "acc_self_cny", op: "delete" },
    ]);
  });

  it("supports clean rollback of 0049 and 0048 followed by idempotent re-application", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));

    // Roll back 0049 then 0048
    db.exec(readRollback(MIGRATION_0049));
    db.exec(readRollback(MIGRATION_0048));

    expect(
      db.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'holder_shares'").get(),
    ).toBeUndefined();
    expect(
      db.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'auth_verification_codes'").get(),
    ).toBeUndefined();
    expect(
      db.raw
        .prepare("PRAGMA table_info(users)")
        .all()
        .some((col) => col.name === "email_verified_at"),
    ).toBe(false);
    expect(
      db.raw
        .prepare("PRAGMA table_info(banks)")
        .all()
        .some((col) => col.name === "owner_user_id"),
    ).toBe(false);

    // Re-apply 0048 and 0049 cleanly
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));
    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.raw.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.raw.prepare("SELECT google_sub FROM users WHERE id = 'u_admin'").get()).toEqual({
      google_sub: "google-sub-admin-1",
    });
  });

  it("supports Architecture §3.4 topological account deletion with _cascade_purge_locks and anonymized audit log", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));

    // Seed private bank/product + auth codes + email delivery log + share for u_admin
    db.exec(`
      INSERT INTO banks (id, name, display_name, owner_user_id, country)
      VALUES ('bk_admin_priv', 'priv:u_admin:test bank', 'Test Private Bank', 'u_admin', 'CN');
      INSERT INTO card_products (id, bank_id, bank_name, card_name, owner_user_id)
      VALUES ('cp_admin_priv', 'bk_admin_priv', 'Test Private Bank', '标准信用卡', 'u_admin');
      INSERT INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)
      VALUES ('hs_admin_wife', 'h_wife', 'u_wife', 'u_admin', 'write', 'active');
      INSERT INTO auth_verification_codes (id, email, user_id, purpose, code_hash, expires_at)
      VALUES ('avc_admin', 'hubo1989@gmail.com', 'u_admin', 'delete_account', 'h1', '2026-12-01T00:00:00Z');
      INSERT INTO email_delivery_logs (id, user_id, recipient_hash, template, provider, status)
      VALUES ('edl_admin', 'u_admin', 'sha256-admin', 'delete_account_confirm', 'resend', 'sent');
    `);

    // Execute topological purge for u_admin under foreign_keys = ON
    db.exec(`
      BEGIN IMMEDIATE;
      INSERT OR REPLACE INTO _cascade_purge_locks (scope_type, scope_id) VALUES ('user', 'u_admin');
      INSERT OR REPLACE INTO _cascade_purge_locks (scope_type, scope_id)
        SELECT 'holder', id FROM card_holders WHERE managed_by = 'u_admin';

      DELETE FROM opportunity_events
        WHERE command_id IN (SELECT id FROM opportunity_commands WHERE actor_user_id = 'u_admin')
           OR account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin'));
      DELETE FROM opportunity_write_checks
        WHERE command_id IN (SELECT id FROM opportunity_commands WHERE actor_user_id = 'u_admin');
      DELETE FROM opportunity_commands WHERE actor_user_id = 'u_admin';
      DELETE FROM opportunity_usages
        WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin'))
           OR created_by = 'u_admin' OR updated_by = 'u_admin';
      DELETE FROM opportunity_cycles
        WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin'));
      DELETE FROM opportunity_account_cards
        WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin');
      DELETE FROM opportunity_accounts
        WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin') OR created_by = 'u_admin';
      DELETE FROM opportunity_rule_versions
        WHERE definition_id IN (
          SELECT id FROM opportunity_definitions
          WHERE visibility = 'private'
            AND (private_holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin') OR created_by = 'u_admin')
        );
      DELETE FROM opportunity_definitions
        WHERE visibility = 'private'
          AND (private_holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin') OR created_by = 'u_admin');
      -- Shared definition created_by is nullable when backed by legacy catalog; detach test fixture shared def
      UPDATE opportunity_definitions SET created_by = 'u_stranger' WHERE id = 'odef_shared';

      DELETE FROM payments WHERE bill_id IN (
        SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id
        JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = 'u_admin'
      );
      DELETE FROM bill_items WHERE bill_id IN (
        SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id
        JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = 'u_admin'
      );
      DELETE FROM bill_card_subtotals WHERE bill_id IN (
        SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id
        JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = 'u_admin'
      );
      DELETE FROM installment_plans WHERE card_id IN (
        SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = 'u_admin'
      );
      DELETE FROM bills WHERE card_id IN (
        SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = 'u_admin'
      );
      DELETE FROM credit_cards WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin');
      DELETE FROM credit_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin');
      DELETE FROM holder_shares
        WHERE grantee_user_id = 'u_admin' OR granted_by_user_id = 'u_admin'
           OR holder_id IN (SELECT id FROM card_holders WHERE managed_by = 'u_admin');
      UPDATE card_holders SET auth_user_id = NULL WHERE auth_user_id = 'u_admin';
      DELETE FROM card_holders WHERE managed_by = 'u_admin';
      DELETE FROM card_products WHERE owner_user_id = 'u_admin';
      DELETE FROM banks WHERE owner_user_id = 'u_admin';
      DELETE FROM device_tokens WHERE user_id = 'u_admin';
      DELETE FROM auth_verification_codes WHERE user_id = 'u_admin' OR lower(email) = 'hubo1989@gmail.com';
      DELETE FROM email_delivery_logs WHERE user_id = 'u_admin' OR recipient_hash = 'sha256-admin';
      DELETE FROM users WHERE id = 'u_admin';
      DELETE FROM sync_changes WHERE owner_id = 'u_admin';
      DELETE FROM _cascade_purge_locks;
      INSERT INTO account_deletion_audit_logs (id, user_id_hash, auth_providers_json, deleted_counts_json, apple_revoke_status, gmail_revoke_status, r2_objects_deleted)
      VALUES ('audit_admin_1', 'hmac-u-admin', '["google"]', '{"card_holders":3,"bills":4}', 'not_applicable', 'not_applicable', 0);
      COMMIT;
    `);

    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u_admin'").get()).toEqual({
      n: 0,
    });
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM sync_changes WHERE owner_id = 'u_admin'").get(),
    ).toEqual({ n: 0 });
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM banks WHERE owner_user_id = 'u_admin'").get(),
    ).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM _cascade_purge_locks").get()).toEqual({
      n: 0,
    });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM account_deletion_audit_logs").get()).toEqual({
      n: 1,
    });
    // Unrelated user & public catalog untouched
    expect(
      db.raw.prepare("SELECT COUNT(*) AS n FROM bills WHERE id = 'b_stranger_1'").get(),
    ).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM banks WHERE id = 'bk_cmb'").get()).toEqual({
      n: 1,
    });
    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("T1-7 ownership audit, idempotent migration, reconciliation & sync tail replay", () => {
  it("migrates 0045 legacy data with 100% count & multi-currency reconciliation and zero drift on replay", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);

    // Capture baseline directly on 0045 BEFORE applying 0048/0049
    const snapshotAt0045 = captureReconciliationSnapshot(db);
    expect(snapshotAt0045.schema.has_holder_shares).toBe(false);
    expect(snapshotAt0045.global_counts.card_holders).toBe(5);
    expect(snapshotAt0045.global_counts.credit_cards).toBe(5);
    expect(snapshotAt0045.global_counts.bills).toBe(5);
    expect(snapshotAt0045.global_financials_by_currency).toEqual([
      {
        currency: "CNY",
        bill_count: 3,
        unpaid_bill_count: 2,
        bill_amount_cents: 480049, // 3200.50 + 999.99 + 600.00
        effective_bill_amount_cents: 480049,
        paid_amount_cents: 220049, // 1000.00 + 200.50 + 999.99
        payment_count: 3,
        remaining_amount_cents: 260000, // 2000.00 + 0 + 600.00
      },
      {
        currency: "HKD",
        bill_count: 1,
        unpaid_bill_count: 1,
        bill_amount_cents: 180000,
        effective_bill_amount_cents: 180000,
        paid_amount_cents: 0,
        payment_count: 0,
        remaining_amount_cents: 180000,
      },
      {
        currency: "USD",
        bill_count: 1,
        unpaid_bill_count: 1,
        bill_amount_cents: 50000,
        effective_bill_amount_cents: 48025, // bill_amount_override respected
        paid_amount_cents: 20025,
        payment_count: 1,
        remaining_amount_cents: 28000,
      },
    ]);

    // Apply 0048 + 0049
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));
    const cursorBeforeT17 = Number(
      db.raw.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_changes").get()?.seq ?? 0,
    );

    // Dry-run mutates nothing
    const dryRun = runOwnershipMigration(db, { apply: false });
    expect(dryRun.mode).toBe("dry-run");
    expect(dryRun.plan.has_changes).toBe(true);
    expect(dryRun.plan.anomalies.dangling_created_by).toEqual(["h_legacy_creator"]);
    expect(dryRun.plan.anomalies.legacy_auth_bindings).toEqual([
      { holder_id: "h_wife", managed_by: "u_admin", auth_user_id: "u_wife" },
    ]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM holder_shares").get()).toEqual({ n: 0 });
    expect(
      Number(
        db.raw.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_changes").get()?.seq ?? 0,
      ),
    ).toBe(cursorBeforeT17);

    // Phase 1 (Expand, default): creates holder_shares and repairs created_by while retaining
    // active/self auth_user_id so pre-HUB-482 readers keep working with zero downtime.
    const firstRun = runOwnershipMigration(db, { apply: true });
    expect(firstRun.mode).toBe("apply");
    expect(firstRun.reconciliation.passed).toBe(true);
    expect(firstRun.reconciliation.mismatches).toEqual([]);
    expect(firstRun.applied.shares_created).toBe(1);
    expect(firstRun.applied.holders_updated).toBe(1); // h_legacy_creator only
    expect(firstRun.applied.sync_epochs_bumped).toContain("u_wife");
    expect(firstRun.after.ownership_invariants.holders_with_unmigrated_auth_user_id).toBe(0);
    expect(firstRun.after.ownership_invariants.holders_with_legacy_auth_user_id).toBe(2);

    // Compare directly against the pre-0048 (0045) baseline: 100% parity!
    const crossMigrationExpand = compareReconciliationSnapshots(snapshotAt0045, firstRun.after, {
      expectPerUserParity: true,
      checkPostMigrationInvariants: true,
    });
    expect(crossMigrationExpand.passed).toBe(true);
    expect(crossMigrationExpand.mismatches).toEqual([]);

    // Verify ownership state in Expand phase
    expect(
      db.raw
        .prepare(
          "SELECT created_by, managed_by, auth_user_id FROM card_holders WHERE id = 'h_legacy_creator'",
        )
        .get(),
    ).toEqual({ created_by: "u_admin", managed_by: "u_admin", auth_user_id: null });
    expect(
      db.raw
        .prepare(
          "SELECT holder_id, grantee_user_id, granted_by_user_id, permission, status FROM holder_shares",
        )
        .all(),
    ).toEqual([
      {
        holder_id: "h_wife",
        grantee_user_id: "u_wife",
        granted_by_user_id: "u_admin",
        permission: "write",
        status: "active",
      },
    ]);
    expect(
      db.raw
        .prepare(
          "SELECT id, auth_user_id FROM card_holders WHERE auth_user_id IS NOT NULL ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: "h_member", auth_user_id: "u_member" },
      { id: "h_wife", auth_user_id: "u_wife" },
    ]);

    // Verify monotonic tail replay in sync_changes (seq > cursorBeforeT17) for u_wife in parent-first order
    const wifeTail = db.raw
      .prepare(
        "SELECT seq, tbl, row_id, op FROM sync_changes WHERE owner_id = 'u_wife' AND seq > ? ORDER BY seq ASC",
      )
      .all(cursorBeforeT17) as Array<{ seq: number; tbl: string; row_id: string; op: string }>;
    expect(wifeTail.length).toBeGreaterThan(0);
    expect(wifeTail.every((row) => row.op === "upsert")).toBe(true);
    const seqOf = (tbl: string) => wifeTail.find((row) => row.tbl === tbl)?.seq ?? -1;
    expect(seqOf("card_holders")).toBeGreaterThan(cursorBeforeT17);
    expect(seqOf("card_holders")).toBeLessThan(seqOf("credit_accounts"));
    expect(seqOf("credit_accounts")).toBeLessThan(seqOf("credit_cards"));
    expect(seqOf("credit_cards")).toBeLessThan(seqOf("bills"));
    expect(seqOf("bills")).toBeLessThan(seqOf("bill_card_subtotals"));
    expect(seqOf("bills")).toBeLessThan(seqOf("payments"));
    expect(seqOf("bills")).toBeLessThan(seqOf("bill_items"));
    expect(seqOf("credit_cards")).toBeLessThan(seqOf("installment_plans"));

    // Second Expand apply: strictly idempotent (zero mutations, zero new sync_changes, zero epoch bumps)
    const seqAfterFirst = firstRun.after.schema.max_sync_seq;
    const epochsAfterFirst = db.raw.prepare("SELECT id, sync_epoch FROM users ORDER BY id").all();
    const secondRun = runOwnershipMigration(db, { apply: true });
    expect(secondRun.plan.has_changes).toBe(false);
    expect(secondRun.applied).toEqual({
      shares_created: 0,
      holders_updated: 0,
      self_shares_deleted: 0,
      tombstones_emitted: 0,
      sync_upserts_backfilled: 0,
      sync_epochs_bumped: [],
    });
    expect(secondRun.after.schema.max_sync_seq).toBe(seqAfterFirst);
    expect(db.raw.prepare("SELECT id, sync_epoch FROM users ORDER BY id").all()).toEqual(
      epochsAfterFirst,
    );
    expect(secondRun.reconciliation.passed).toBe(true);

    // Phase 2 (Contract, after HUB-482 deploys): clear legacy auth_user_id cleanly
    const contractRun = runOwnershipMigration(db, {
      apply: true,
      clearLegacyAuthUserId: true,
    });
    expect(contractRun.reconciliation.passed).toBe(true);
    expect(contractRun.applied.shares_created).toBe(0);
    expect(contractRun.applied.holders_updated).toBe(2); // h_member, h_wife
    expect(contractRun.after.ownership_invariants.holders_with_legacy_auth_user_id).toBe(0);
    expect(contractRun.after.ownership_invariants.holders_with_unmigrated_auth_user_id).toBe(0);

    const crossMigrationContract = compareReconciliationSnapshots(
      snapshotAt0045,
      contractRun.after,
      {
        expectPerUserParity: true,
        checkPostMigrationInvariants: true,
        requireClearedLegacyAuthUserId: true,
      },
    );
    expect(crossMigrationContract.passed).toBe(true);
    expect(crossMigrationContract.mismatches).toEqual([]);

    // Second Contract apply: strictly idempotent
    const seqAfterContract = contractRun.after.schema.max_sync_seq;
    const contractRepeat = runOwnershipMigration(db, {
      apply: true,
      clearLegacyAuthUserId: true,
    });
    expect(contractRepeat.plan.has_changes).toBe(false);
    expect(contractRepeat.applied.holders_updated).toBe(0);
    expect(contractRepeat.after.schema.max_sync_seq).toBe(seqAfterContract);
  });

  it("revokes implicit auth_user_id binds with child-first delete tombstones when requested", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));
    const cursorBefore = Number(
      db.raw.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_changes").get()?.seq ?? 0,
    );

    const result = runOwnershipMigration(db, {
      apply: true,
      revokeHolderBinds: ["h_wife"],
    });
    expect(result.reconciliation.passed).toBe(true);
    expect(result.applied.shares_created).toBe(0);
    expect(result.applied.tombstones_emitted).toBeGreaterThan(0);
    expect(result.applied.sync_epochs_bumped).toContain("u_wife");
    expect(result.reconciliation.per_user_deltas.map((d) => d.user_id)).toEqual(["u_wife"]);

    // u_wife receives child-first delete tombstones ending with card_holders
    const wifeDeletes = db.raw
      .prepare(
        "SELECT tbl, row_id, op FROM sync_changes WHERE owner_id = 'u_wife' AND seq > ? ORDER BY seq ASC",
      )
      .all(cursorBefore) as Array<{ tbl: string; row_id: string; op: string }>;
    expect(wifeDeletes.every((r) => r.op === "delete")).toBe(true);
    const idxOf = (tbl: string) => wifeDeletes.findIndex((r) => r.tbl === tbl);
    expect(idxOf("payments")).toBeLessThan(idxOf("bills"));
    expect(idxOf("bills")).toBeLessThan(idxOf("credit_cards"));
    expect(idxOf("credit_cards")).toBeLessThan(idxOf("card_holders"));
    expect(wifeDeletes.at(-1)).toEqual({ tbl: "card_holders", row_id: "h_wife", op: "delete" });

    // Repeat run is a pure no-op
    const repeat = runOwnershipMigration(db, { apply: true, revokeHolderBinds: ["h_wife"] });
    expect(repeat.plan.has_changes).toBe(false);
    expect(repeat.applied.tombstones_emitted).toBe(0);
  });

  it("respects pre-existing revoked holder_shares and fails closed on unresolvable holders", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));

    // Pre-existing explicitly revoked share must NOT be resurrected back to active
    db.exec(`
      INSERT INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)
      VALUES ('hs_explicit_revoked', 'h_wife', 'u_wife', 'u_admin', 'write', 'revoked');
    `);
    const res = runOwnershipMigration(db, { apply: true });
    expect(res.reconciliation.passed).toBe(true);
    expect(
      db.raw.prepare("SELECT status FROM holder_shares WHERE id = 'hs_explicit_revoked'").get(),
    ).toEqual({ status: "revoked" });

    // Unresolvable dangling managed_by + created_by fails closed unless --default-owner-user-id is passed
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec(`
      INSERT INTO card_holders (id, created_by, managed_by, name)
      VALUES ('h_orphan', 'ghost_creator', 'ghost_manager', '孤儿档案');
    `);
    db.exec("PRAGMA foreign_keys = ON;");

    const audit = auditOwnershipMigration(db);
    expect(audit.unresolvable_holders.map((h) => h.holder_id)).toEqual(["h_orphan"]);
    expect(() => runOwnershipMigration(db, { apply: true })).toThrow(/无法自动确定归属/);

    // With explicit defaultOwnerUserId, repairs cleanly and restores 0 FK violations
    const repaired = runOwnershipMigration(db, {
      apply: true,
      defaultOwnerUserId: "u_admin",
    });
    expect(repaired.reconciliation.passed).toBe(true);
    expect(repaired.after.ownership_invariants.foreign_key_violations).toBe(0);
    expect(
      db.raw.prepare("SELECT created_by, managed_by FROM card_holders WHERE id = 'h_orphan'").get(),
    ).toEqual({ created_by: "u_admin", managed_by: "u_admin" });

    // Unknown holder IDs in --owner-override and --revoke-holder-bind must fail closed
    expect(() =>
      auditOwnershipMigration(db, { ownerOverrides: { h_nonexistent: "u_admin" } }),
    ).toThrow(/--owner-override 指定的持卡人不存在: h_nonexistent/);
    expect(() => auditOwnershipMigration(db, { revokeHolderBinds: ["h_nonexistent"] })).toThrow(
      /--revoke-holder-bind 指定的持卡人不存在: h_nonexistent/,
    );
  });

  it("generates idempotent Expand and Contract SQL scripts via generateMigrationSql", () => {
    const db = newDb();
    applyUpTo(db, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(db);
    const before = captureReconciliationSnapshot(db);
    db.exec(readMigration(MIGRATION_0048));
    db.exec(readMigration(MIGRATION_0049));

    // Phase 1 (Expand) SQL
    const expandSql = generateMigrationSql(db);
    expect(expandSql).toContain("Phase 1 (Expand)");
    expect(expandSql).toContain("INSERT OR IGNORE INTO holder_shares");
    expect(expandSql).toContain("UPDATE card_holders SET managed_by");

    db.exec(expandSql);
    const afterExpand = captureReconciliationSnapshot(db);
    expect(afterExpand.ownership_invariants.holders_with_unmigrated_auth_user_id).toBe(0);
    expect(afterExpand.ownership_invariants.holders_with_legacy_auth_user_id).toBe(2);
    expect(
      compareReconciliationSnapshots(before, afterExpand, {
        expectPerUserParity: true,
        checkPostMigrationInvariants: true,
      }).passed,
    ).toBe(true);

    // Executing Expand SQL a second time must not advance sync_changes or sync_epoch
    const epochsAfterExpand = db.raw.prepare("SELECT id, sync_epoch FROM users ORDER BY id").all();
    db.exec(expandSql);
    const afterExpandSecond = captureReconciliationSnapshot(db);
    expect(afterExpandSecond.schema.max_sync_seq).toBe(afterExpand.schema.max_sync_seq);
    expect(db.raw.prepare("SELECT id, sync_epoch FROM users ORDER BY id").all()).toEqual(
      epochsAfterExpand,
    );

    // Phase 2 (Contract) SQL
    const contractSql = generateMigrationSql(db, { clearLegacyAuthUserId: true });
    expect(contractSql).toContain("Phase 2 (Contract)");
    db.exec(contractSql);
    const afterContract = captureReconciliationSnapshot(db);
    expect(afterContract.ownership_invariants.holders_with_legacy_auth_user_id).toBe(0);
    expect(
      compareReconciliationSnapshots(before, afterContract, {
        expectPerUserParity: true,
        checkPostMigrationInvariants: true,
        requireClearedLegacyAuthUserId: true,
      }).passed,
    ).toBe(true);

    // Executing Contract SQL a second time must not advance sync_changes or sync_epoch
    const epochsAfterContract = db.raw
      .prepare("SELECT id, sync_epoch FROM users ORDER BY id")
      .all();
    db.exec(contractSql);
    const afterContractSecond = captureReconciliationSnapshot(db);
    expect(afterContractSecond.schema.max_sync_seq).toBe(afterContract.schema.max_sync_seq);
    expect(db.raw.prepare("SELECT id, sync_epoch FROM users ORDER BY id").all()).toEqual(
      epochsAfterContract,
    );
  });

  it("upgrades existing pre-0048 backups via applyLocalMigrations / --apply-migrations with or without d1_migrations", () => {
    // 1. Existing backup WITHOUT d1_migrations (e.g., stripped dump at main 0047): auto-detects and applies 0048+0049
    const ledgerlessDb = newDb();
    applyUpTo(ledgerlessDb, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(ledgerlessDb);
    expect(applyLocalMigrations(ledgerlessDb, SQLITE_D1_MIGRATIONS_DIR)).toEqual([
      MIGRATION_0048,
      MIGRATION_0049,
    ]);
    // Re-running is a clean no-op
    expect(applyLocalMigrations(ledgerlessDb, SQLITE_D1_MIGRATIONS_DIR)).toEqual([]);

    // 1b. 重编号回归：停在 main 0046/0047 之前的存量库必须先补齐 main 的两条迁移，
    //     绝不能因为探测到 0045 级别基线就跳过 0046/0047 直接跑 0048/0049。
    const legacy0045Db = newDb();
    applyUpTo(legacy0045Db, MIGRATION_0045);
    seedLegacy0045FamilyWorld(legacy0045Db);
    expect(applyLocalMigrations(legacy0045Db, SQLITE_D1_MIGRATIONS_DIR)).toEqual([
      MIGRATION_0046_MAIN,
      MIGRATION_0047_MAIN,
      MIGRATION_0048,
      MIGRATION_0049,
    ]);

    // 2. Explicit --from-migration on a ledger-less pre-W1 backup
    const explicitFromDb = newDb();
    applyUpTo(explicitFromDb, PRE_W1_BASELINE);
    seedLegacy0045FamilyWorld(explicitFromDb);
    expect(
      applyLocalMigrations(explicitFromDb, SQLITE_D1_MIGRATIONS_DIR, null, {
        fromMigration: "0048",
      }),
    ).toEqual([MIGRATION_0048, MIGRATION_0049]);
    expect(() =>
      applyLocalMigrations(explicitFromDb, SQLITE_D1_MIGRATIONS_DIR, null, {
        fromMigration: "9999",
      }),
    ).toThrow(/--from-migration 未匹配到任何迁移文件/);

    // 3. Unrecognized older ledger-less DB fails closed asking for --from-migration
    const oldDb = newDb();
    applyUpTo(oldDb, "0002_member_binding.sql");
    expect(() => applyLocalMigrations(oldDb, SQLITE_D1_MIGRATIONS_DIR)).toThrow(/--from-migration/);
  });

  it("refuses --remote and runs --apply-migrations, Expand/Contract, and fail-closed checks via CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "wc-t1-7-cli-"));
    tempDirs.push(dir);

    // Seed a local file database at 0045 (with d1_migrations tracked) WITHOUT applying 0048/0049 yet
    const localDb = openLocalDatabase(dir);
    try {
      applyLocalMigrations(localDb, SQLITE_D1_MIGRATIONS_DIR, PRE_W1_BASELINE);
      seedLegacy0045FamilyWorld(localDb);
    } finally {
      localDb.close();
    }

    // --remote is always refused
    expect(() =>
      execFileSync(process.execPath, [SCRIPT_PATH, "--remote"], {
        stdio: "pipe",
        encoding: "utf8",
      }),
    ).toThrow();

    // --apply-migrations on an existing pre-W1 backup skips 0001..0047 and applies 0048+0049 cleanly
    const dryJson = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--persist-to", dir, "--apply-migrations", "--json"],
      { encoding: "utf8" },
    );
    const dryReport = JSON.parse(dryJson) as OwnershipMigrationReport;
    expect(dryReport.mode).toBe("dry-run");
    expect(dryReport.plan.has_changes).toBe(true);

    // Unknown holder ID fails closed via CLI
    expect(() =>
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--persist-to", dir, "--owner-override", "h_typo=u_admin", "--apply"],
        { stdio: "pipe", encoding: "utf8" },
      ),
    ).toThrow();
    expect(() =>
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--persist-to", dir, "--revoke-holder-bind", "h_typo", "--apply"],
        { stdio: "pipe", encoding: "utf8" },
      ),
    ).toThrow();

    // Phase 1 (Expand) Apply via CLI (with --apply-migrations re-run as no-op)
    const applyJson = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--persist-to", dir, "--apply-migrations", "--apply", "--json"],
      { encoding: "utf8" },
    );
    const applyReport = JSON.parse(applyJson) as OwnershipMigrationReport;
    expect(applyReport.mode).toBe("apply");
    expect(applyReport.reconciliation.passed).toBe(true);
    expect(applyReport.applied.shares_created).toBe(1);
    expect(applyReport.after.ownership_invariants.holders_with_unmigrated_auth_user_id).toBe(0);
    expect(applyReport.after.ownership_invariants.holders_with_legacy_auth_user_id).toBe(2);

    // Re-apply Expand via CLI is a verified no-op
    const replayJson = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--persist-to", dir, "--apply", "--json"],
      { encoding: "utf8" },
    );
    const replayReport = JSON.parse(replayJson) as OwnershipMigrationReport;
    expect(replayReport.plan.has_changes).toBe(false);
    expect(replayReport.applied.shares_created).toBe(0);
    expect(replayReport.applied.holders_updated).toBe(0);
    expect(replayReport.reconciliation.passed).toBe(true);

    // Phase 2 (Contract) via CLI clears remaining legacy auth_user_id
    const contractJson = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--persist-to", dir, "--apply", "--clear-legacy-auth-user-id", "--json"],
      { encoding: "utf8" },
    );
    const contractReport = JSON.parse(contractJson) as OwnershipMigrationReport;
    expect(contractReport.reconciliation.passed).toBe(true);
    expect(contractReport.after.ownership_invariants.holders_with_legacy_auth_user_id).toBe(0);

    // --owner-override transfers holder ownership and cleans up redundant self-share
    const overrideJson = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--persist-to", dir, "--owner-override", "h_wife=u_wife", "--apply", "--json"],
      { encoding: "utf8" },
    );
    const overrideReport = JSON.parse(overrideJson) as OwnershipMigrationReport;
    expect(overrideReport.reconciliation.passed).toBe(true);
    expect(overrideReport.applied.holders_updated).toBe(1);
    expect(overrideReport.applied.self_shares_deleted).toBe(1);
    expect(overrideReport.after.ownership_invariants.active_self_shares).toBe(0);

    // --emit-sql writes reviewable SQL file
    const sqlOutPath = join(dir, "t1-7-generated.sql");
    execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--persist-to", dir, "--emit-sql", sqlOutPath, "--json"],
      { encoding: "utf8" },
    );
    expect(readFileSync(sqlOutPath, "utf8")).toContain("Post-migration verification queries");
  });
});
