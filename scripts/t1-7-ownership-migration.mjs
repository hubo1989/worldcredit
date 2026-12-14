#!/usr/bin/env node
// scripts/t1-7-ownership-migration.mjs — T1-7 存量数据归属校验、幂等迁移与对账脚本。
//
// 对应方案：docs/plans/2026-11-29-ios-launch-architecture.md §2.1, §2.5, §3.1
// 对应任务：HUB-481（T1-7）
//
// 安全契约：
//   - 默认 dry-run，仅输出审计与对账基线，不写入任何数据；
//   - 写入本地 SQLite 必须同时显式传入 (--db <file> 或 --persist-to <dir>) 与 --apply；
//   - 明确拒绝 --remote（生产 D1 须先导出备份，再用 --emit-sql 生成可审计幂等 SQL 走变更窗口）；
//   - 默认 Expand 阶段（不传 --clear-legacy-auth-user-id）只补齐 holder_shares 与归属修复，
//     保留有效 auth_user_id 兼容尚未切流的旧版代码；待 HUB-482 服务端上线后再传
//     --clear-legacy-auth-user-id 执行 Contract 阶段清理遗留 auth_user_id；
//   - 全部变更在单一事务内执行，提交前校验迁移前后全局计数、分币种金额与外键完整性，
//     任何漂移立即 ROLLBACK 并返回非零退出码；
//   - 100% 幂等：重复执行零写入、零新增 sync_changes、零 sync_epoch 漂移。
//
// 用法：
//   node scripts/t1-7-ownership-migration.mjs --persist-to /tmp/wc-t1-7
//   node scripts/t1-7-ownership-migration.mjs --persist-to /tmp/wc-t1-7 --apply
//   node scripts/t1-7-ownership-migration.mjs --persist-to /tmp/wc-t1-7 --apply --clear-legacy-auth-user-id
//   node scripts/t1-7-ownership-migration.mjs --db /path/to/worldcredit.sqlite3 --apply-migrations --apply --json
//   node scripts/t1-7-ownership-migration.mjs --db /path/to/worldcredit.sqlite3 --emit-sql ./t1-7.sql

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations", "d1");

// ---------------------------------------------------------------------------
// Database helpers (compatible with raw DatabaseSync and SqliteD1.raw)
// ---------------------------------------------------------------------------

/** @param {DatabaseSync | { raw: DatabaseSync }} dbOrWrapper */
function unwrapDb(dbOrWrapper) {
  if (dbOrWrapper && typeof dbOrWrapper === "object" && "raw" in dbOrWrapper && dbOrWrapper.raw) {
    return dbOrWrapper.raw;
  }
  return dbOrWrapper;
}

export function openLocalDatabase(persistDir) {
  if (!existsSync(persistDir)) mkdirSync(persistDir, { recursive: true });
  return openDatabaseFile(join(persistDir, "worldcredit.sqlite3"));
}

export function openDatabaseFile(dbPath) {
  const parent = dirname(dbPath);
  if (parent && !existsSync(parent)) mkdirSync(parent, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA trusted_schema = OFF");
  return db;
}

function ensureD1MigrationsTable(db) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS d1_migrations (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT UNIQUE,
       applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
     )`,
  );
}

function hasAnyUserTables(db) {
  return (
    countRows(
      db,
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ) > 0
  );
}

function findMigrationStartIndex(files, fromMigration) {
  const idx = files.findIndex((file) => file === fromMigration || file.startsWith(fromMigration));
  if (idx === -1) {
    throw new Error(`--from-migration 未匹配到任何迁移文件: ${fromMigration}`);
  }
  return idx;
}

/**
 * 无 d1_migrations 台账时的起始迁移推断。
 *
 * 按顺序探测最近若干迁移的落库指纹，返回第一个「尚未落库」的迁移下标，
 * 其后的迁移一律重放——重编号后 main 的 0046/0047 必须先于 W1/W2-S 的 0048/0049 补齐，
 * 不能因为探测到 0045 级别基线就直接跳到 0048。
 */
function inferStartIndexWithoutLedger(db, files) {
  const legacyBaseline =
    hasTable(db, "users") &&
    hasColumn(db, "credit_cards", "annual_fee_cycle_type") &&
    hasTable(db, "bill_items") &&
    hasTable(db, "installment_plans") &&
    hasTable(db, "opportunity_accounts");
  if (!legacyBaseline) {
    throw new Error(
      "现有数据库缺少 d1_migrations 记录表且未能唯一识别当前迁移版本；请通过 --from-migration <前缀或文件名>（如 --from-migration 0048）显式指定起始迁移。",
    );
  }

  const probes = [
    { prefix: "0046_", applied: () => hasColumn(db, "bills", "auto_matched_without_last4") },
    { prefix: "0047_", applied: () => hasTable(db, "user_email_rules") },
    {
      prefix: "0048_",
      applied: () =>
        hasTable(db, "holder_shares") &&
        hasTable(db, "_cascade_purge_locks") &&
        hasColumn(db, "banks", "owner_user_id"),
    },
    {
      prefix: "0049_",
      applied: () =>
        hasTable(db, "account_deletion_audit_logs") &&
        hasColumn(db, "device_tokens", "apns_environment"),
    },
  ];

  let start = files.length;
  for (const probe of probes) {
    const idx = files.findIndex((file) => file.startsWith(probe.prefix));
    if (idx === -1) continue;
    if (!probe.applied()) return idx;
    start = idx + 1;
  }
  return start;
}

/**
 * @param {DatabaseSync | { raw: DatabaseSync }} dbOrWrapper
 * @param {string} [dir]
 * @param {string | null} [upToFile]
 * @param {{ fromMigration?: string | null }} [options]
 */
export function applyLocalMigrations(
  dbOrWrapper,
  dir = MIGRATIONS_DIR,
  upToFile = null,
  options = {},
) {
  const db = unwrapDb(dbOrWrapper);
  const fromMigration = options?.fromMigration ?? null;
  const allFiles = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const boundedFiles = upToFile ? allFiles.filter((file) => file <= upToFile) : allFiles;

  const hasLedger = hasTable(db, "d1_migrations");
  let filesToApply = boundedFiles;
  let recordToLedger = hasLedger;

  if (hasLedger) {
    const appliedNames = new Set(
      db
        .prepare("SELECT name FROM d1_migrations")
        .all()
        .map((row) => String(row.name)),
    );
    let candidates = boundedFiles;
    if (fromMigration) {
      const startIndex = findMigrationStartIndex(boundedFiles, fromMigration);
      candidates = boundedFiles.slice(startIndex);
    }
    filesToApply = candidates.filter((file) => !appliedNames.has(file));
  } else if (!hasAnyUserTables(db)) {
    ensureD1MigrationsTable(db);
    recordToLedger = true;
    if (fromMigration) {
      const startIndex = findMigrationStartIndex(boundedFiles, fromMigration);
      filesToApply = boundedFiles.slice(startIndex);
    }
  } else if (fromMigration) {
    const startIndex = findMigrationStartIndex(boundedFiles, fromMigration);
    filesToApply = boundedFiles.slice(startIndex);
  } else {
    const startIndex = inferStartIndexWithoutLedger(db, boundedFiles);
    filesToApply = boundedFiles.slice(startIndex);
  }

  const recordStmt = recordToLedger
    ? db.prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)")
    : null;
  const applied = [];
  for (const file of filesToApply) {
    db.exec(readFileSync(join(dir, file), "utf8"));
    if (recordStmt) {
      recordStmt.run(file);
    }
    applied.push(file);
  }
  return applied;
}

function hasTable(db, tableName) {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
}

function hasColumn(db, tableName, columnName) {
  if (!hasTable(db, tableName)) return false;
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return rows.some((row) => row.name === columnName);
}

function countRows(db, sql, params = []) {
  const row = db.prepare(sql).get(...params);
  return Number(row?.n ?? 0);
}

function deterministicShareId(holderId, granteeUserId) {
  const digest = createHash("sha256")
    .update(`t1-7-holder-share/v1:${holderId}:${granteeUserId}`)
    .digest("hex")
    .slice(0, 24);
  return `hs_t17_${digest}`;
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${String(value).replaceAll("'", "''")}'`;
}

// ---------------------------------------------------------------------------
// Reconciliation snapshot & comparison
// ---------------------------------------------------------------------------

function queryFinancialsByCurrency(db, holderFilterIds = null) {
  if (holderFilterIds !== null && holderFilterIds.length === 0) return [];
  const filterClause =
    holderFilterIds === null
      ? ""
      : `WHERE cc.holder_id IN (${holderFilterIds.map(() => "?").join(", ")})`;
  const params = holderFilterIds === null ? [] : [...holderFilterIds];

  const rows = db
    .prepare(
      `WITH bill_paid AS (
         SELECT bill_id,
                COUNT(*) AS payment_count,
                COALESCE(SUM(CAST(ROUND(COALESCE(amount, 0) * 100) AS INTEGER)), 0) AS paid_cents
         FROM payments
         GROUP BY bill_id
       ),
       scoped_bills AS (
         SELECT b.id,
                UPPER(COALESCE(NULLIF(TRIM(cp.currency), ''), NULLIF(TRIM(ca.currency), ''), 'CNY')) AS currency,
                b.status,
                CAST(ROUND(COALESCE(b.bill_amount, 0) * 100) AS INTEGER) AS bill_cents,
                CAST(ROUND(COALESCE(b.bill_amount_override, b.bill_amount, 0) * 100) AS INTEGER) AS effective_cents,
                COALESCE(bp.paid_cents, 0) AS paid_cents,
                COALESCE(bp.payment_count, 0) AS payment_count
         FROM bills b
         JOIN credit_cards cc ON cc.id = b.card_id
         LEFT JOIN card_products cp ON cp.id = cc.card_product_id
         LEFT JOIN credit_accounts ca ON ca.id = COALESCE(b.account_id, cc.account_id)
         LEFT JOIN bill_paid bp ON bp.bill_id = b.id
         ${filterClause}
       )
       SELECT currency,
              COUNT(*) AS bill_count,
              SUM(CASE WHEN status != 'paid' THEN 1 ELSE 0 END) AS unpaid_bill_count,
              COALESCE(SUM(bill_cents), 0) AS bill_amount_cents,
              COALESCE(SUM(effective_cents), 0) AS effective_bill_amount_cents,
              COALESCE(SUM(paid_cents), 0) AS paid_amount_cents,
              COALESCE(SUM(payment_count), 0) AS payment_count,
              COALESCE(SUM(CASE WHEN effective_cents > paid_cents THEN effective_cents - paid_cents ELSE 0 END), 0)
                AS remaining_amount_cents
       FROM scoped_bills
       GROUP BY currency
       ORDER BY currency ASC`,
    )
    .all(...params);

  return rows.map((row) => ({
    currency: String(row.currency),
    bill_count: Number(row.bill_count),
    unpaid_bill_count: Number(row.unpaid_bill_count),
    bill_amount_cents: Number(row.bill_amount_cents),
    effective_bill_amount_cents: Number(row.effective_bill_amount_cents),
    paid_amount_cents: Number(row.paid_amount_cents),
    payment_count: Number(row.payment_count),
    remaining_amount_cents: Number(row.remaining_amount_cents),
  }));
}

export function captureReconciliationSnapshot(dbOrWrapper) {
  const db = unwrapDb(dbOrWrapper);
  const hasHolderShares = hasTable(db, "holder_shares");
  const hasSyncEpoch = hasColumn(db, "users", "sync_epoch");
  const hasAuthUserId = hasColumn(db, "card_holders", "auth_user_id");

  const globalCounts = {
    users: countRows(db, "SELECT COUNT(*) AS n FROM users"),
    banks: countRows(db, "SELECT COUNT(*) AS n FROM banks"),
    card_products: countRows(db, "SELECT COUNT(*) AS n FROM card_products"),
    card_holders: countRows(db, "SELECT COUNT(*) AS n FROM card_holders"),
    holder_shares_total: hasHolderShares
      ? countRows(db, "SELECT COUNT(*) AS n FROM holder_shares")
      : 0,
    holder_shares_active: hasHolderShares
      ? countRows(db, "SELECT COUNT(*) AS n FROM holder_shares WHERE status = 'active'")
      : 0,
    credit_accounts: hasTable(db, "credit_accounts")
      ? countRows(db, "SELECT COUNT(*) AS n FROM credit_accounts")
      : 0,
    credit_cards: countRows(db, "SELECT COUNT(*) AS n FROM credit_cards"),
    bills: countRows(db, "SELECT COUNT(*) AS n FROM bills"),
    bill_card_subtotals: hasTable(db, "bill_card_subtotals")
      ? countRows(db, "SELECT COUNT(*) AS n FROM bill_card_subtotals")
      : 0,
    payments: countRows(db, "SELECT COUNT(*) AS n FROM payments"),
    bill_items: countRows(db, "SELECT COUNT(*) AS n FROM bill_items"),
    installment_plans: hasTable(db, "installment_plans")
      ? countRows(db, "SELECT COUNT(*) AS n FROM installment_plans")
      : 0,
    recurring_payables: hasTable(db, "recurring_payables")
      ? countRows(db, "SELECT COUNT(*) AS n FROM recurring_payables")
      : 0,
    recurring_payable_payments: hasTable(db, "recurring_payable_payments")
      ? countRows(db, "SELECT COUNT(*) AS n FROM recurring_payable_payments")
      : 0,
    opportunity_accounts: hasTable(db, "opportunity_accounts")
      ? countRows(db, "SELECT COUNT(*) AS n FROM opportunity_accounts")
      : 0,
    opportunity_usages: hasTable(db, "opportunity_usages")
      ? countRows(db, "SELECT COUNT(*) AS n FROM opportunity_usages")
      : 0,
  };

  const globalFinancialsByCurrency = queryFinancialsByCurrency(db, null);

  const users = db
    .prepare(
      hasSyncEpoch
        ? "SELECT id, email, role, sync_epoch FROM users ORDER BY id ASC"
        : "SELECT id, email, role, NULL AS sync_epoch FROM users ORDER BY id ASC",
    )
    .all();

  const holders = db
    .prepare(
      hasAuthUserId
        ? "SELECT id, created_by, managed_by, auth_user_id FROM card_holders ORDER BY id ASC"
        : "SELECT id, created_by, managed_by, NULL AS auth_user_id FROM card_holders ORDER BY id ASC",
    )
    .all();

  const activeShares = hasHolderShares
    ? db
        .prepare("SELECT holder_id, grantee_user_id FROM holder_shares WHERE status = 'active'")
        .all()
    : [];

  const perUserSummary = users.map((user) => {
    const uid = String(user.id);
    const ownedSet = new Set(holders.filter((h) => h.managed_by === uid).map((h) => String(h.id)));
    const sharedSet = new Set();
    for (const share of activeShares) {
      if (share.grantee_user_id === uid && !ownedSet.has(String(share.holder_id))) {
        sharedSet.add(String(share.holder_id));
      }
    }
    for (const h of holders) {
      if (h.auth_user_id === uid && !ownedSet.has(String(h.id))) {
        sharedSet.add(String(h.id));
      }
    }
    const accessibleHolderIds = [...new Set([...ownedSet, ...sharedSet])].sort();
    const accessibleCardCount =
      accessibleHolderIds.length === 0
        ? 0
        : countRows(
            db,
            `SELECT COUNT(*) AS n FROM credit_cards WHERE holder_id IN (${accessibleHolderIds.map(() => "?").join(", ")})`,
            accessibleHolderIds,
          );
    const accessibleBillCount =
      accessibleHolderIds.length === 0
        ? 0
        : countRows(
            db,
            `SELECT COUNT(*) AS n FROM bills b JOIN credit_cards cc ON cc.id = b.card_id
             WHERE cc.holder_id IN (${accessibleHolderIds.map(() => "?").join(", ")})`,
            accessibleHolderIds,
          );
    const accessiblePaymentCount =
      accessibleHolderIds.length === 0
        ? 0
        : countRows(
            db,
            `SELECT COUNT(*) AS n FROM payments p JOIN bills b ON b.id = p.bill_id JOIN credit_cards cc ON cc.id = b.card_id
             WHERE cc.holder_id IN (${accessibleHolderIds.map(() => "?").join(", ")})`,
            accessibleHolderIds,
          );

    return {
      user_id: uid,
      email: String(user.email),
      role: String(user.role),
      sync_epoch: user.sync_epoch === null ? null : Number(user.sync_epoch),
      owned_holder_count: ownedSet.size,
      shared_holder_count: sharedSet.size,
      accessible_holder_ids: accessibleHolderIds,
      accessible_holder_count: accessibleHolderIds.length,
      accessible_card_count: accessibleCardCount,
      accessible_bill_count: accessibleBillCount,
      accessible_payment_count: accessiblePaymentCount,
      accessible_financials_by_currency: queryFinancialsByCurrency(db, accessibleHolderIds),
    };
  });

  const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
  const ownershipInvariants = {
    holders_missing_managed_by_user: countRows(
      db,
      `SELECT COUNT(*) AS n FROM card_holders ch
       WHERE ch.managed_by IS NULL OR TRIM(ch.managed_by) = ''
          OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ch.managed_by)`,
    ),
    holders_missing_created_by_user: countRows(
      db,
      `SELECT COUNT(*) AS n FROM card_holders ch
       WHERE ch.created_by IS NULL OR TRIM(ch.created_by) = ''
          OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ch.created_by)`,
    ),
    holders_created_by_differs_from_managed_by: countRows(
      db,
      "SELECT COUNT(*) AS n FROM card_holders WHERE created_by IS NOT managed_by",
    ),
    holders_with_legacy_auth_user_id: hasAuthUserId
      ? countRows(db, "SELECT COUNT(*) AS n FROM card_holders WHERE auth_user_id IS NOT NULL")
      : 0,
    holders_with_unmigrated_auth_user_id: hasAuthUserId
      ? countRows(
          db,
          hasHolderShares
            ? `SELECT COUNT(*) AS n FROM card_holders ch
               WHERE ch.auth_user_id IS NOT NULL
                 AND (
                   NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ch.auth_user_id)
                   OR (
                     ch.auth_user_id IS NOT ch.managed_by
                     AND NOT EXISTS (
                       SELECT 1 FROM holder_shares hs
                       WHERE hs.holder_id = ch.id
                         AND hs.grantee_user_id = ch.auth_user_id
                         AND hs.status = 'active'
                     )
                   )
                 )`
            : "SELECT COUNT(*) AS n FROM card_holders WHERE auth_user_id IS NOT NULL",
        )
      : 0,
    active_self_shares: hasHolderShares
      ? countRows(
          db,
          `SELECT COUNT(*) AS n FROM holder_shares hs
           JOIN card_holders ch ON ch.id = hs.holder_id
           WHERE hs.status = 'active' AND hs.grantee_user_id = ch.managed_by`,
        )
      : 0,
    foreign_key_violations: fkViolations.length,
  };

  const maxSyncSeq = hasTable(db, "sync_changes")
    ? countRows(db, "SELECT COALESCE(MAX(seq), 0) AS n FROM sync_changes")
    : 0;

  return {
    captured_at: new Date().toISOString(),
    schema: {
      has_holder_shares: hasHolderShares,
      has_sync_epoch: hasSyncEpoch,
      max_sync_seq: maxSyncSeq,
    },
    global_counts: globalCounts,
    global_financials_by_currency: globalFinancialsByCurrency,
    per_user_summary: perUserSummary,
    ownership_invariants: ownershipInvariants,
  };
}

const IMMUTABLE_GLOBAL_COUNT_KEYS = [
  "users",
  "banks",
  "card_products",
  "card_holders",
  "credit_accounts",
  "credit_cards",
  "bills",
  "bill_card_subtotals",
  "payments",
  "bill_items",
  "installment_plans",
  "recurring_payables",
  "recurring_payable_payments",
  "opportunity_accounts",
  "opportunity_usages",
];

export function compareReconciliationSnapshots(before, after, options = {}) {
  const {
    expectPerUserParity = true,
    checkPostMigrationInvariants = true,
    requireClearedLegacyAuthUserId = false,
  } = options;
  const mismatches = [];

  for (const key of IMMUTABLE_GLOBAL_COUNT_KEYS) {
    if (before.global_counts[key] !== after.global_counts[key]) {
      mismatches.push({
        scope: "global_counts",
        key,
        before: before.global_counts[key],
        after: after.global_counts[key],
      });
    }
  }

  const beforeFin = JSON.stringify(before.global_financials_by_currency);
  const afterFin = JSON.stringify(after.global_financials_by_currency);
  if (beforeFin !== afterFin) {
    mismatches.push({
      scope: "global_financials_by_currency",
      key: "currency_totals",
      before: before.global_financials_by_currency,
      after: after.global_financials_by_currency,
    });
  }

  const perUserDeltas = [];
  const afterByUser = new Map(after.per_user_summary.map((u) => [u.user_id, u]));
  for (const beforeUser of before.per_user_summary) {
    const afterUser = afterByUser.get(beforeUser.user_id);
    if (!afterUser) {
      mismatches.push({
        scope: "per_user",
        key: beforeUser.user_id,
        before: beforeUser,
        after: null,
      });
      continue;
    }
    const holdersChanged =
      JSON.stringify(beforeUser.accessible_holder_ids) !==
      JSON.stringify(afterUser.accessible_holder_ids);
    const cardsChanged = beforeUser.accessible_card_count !== afterUser.accessible_card_count;
    const billsChanged = beforeUser.accessible_bill_count !== afterUser.accessible_bill_count;
    const financialsChanged =
      JSON.stringify(beforeUser.accessible_financials_by_currency) !==
      JSON.stringify(afterUser.accessible_financials_by_currency);

    if (holdersChanged || cardsChanged || billsChanged || financialsChanged) {
      const delta = {
        user_id: beforeUser.user_id,
        before_holders: beforeUser.accessible_holder_ids,
        after_holders: afterUser.accessible_holder_ids,
        before_cards: beforeUser.accessible_card_count,
        after_cards: afterUser.accessible_card_count,
        before_bills: beforeUser.accessible_bill_count,
        after_bills: afterUser.accessible_bill_count,
        before_financials: beforeUser.accessible_financials_by_currency,
        after_financials: afterUser.accessible_financials_by_currency,
      };
      perUserDeltas.push(delta);
      if (expectPerUserParity) {
        mismatches.push({
          scope: "per_user_parity",
          key: beforeUser.user_id,
          before: delta.before_financials,
          after: delta.after_financials,
        });
      }
    }
  }

  if (checkPostMigrationInvariants) {
    const inv = after.ownership_invariants;
    if (inv.holders_missing_managed_by_user > 0) {
      mismatches.push({
        scope: "invariants",
        key: "holders_missing_managed_by_user",
        before: 0,
        after: inv.holders_missing_managed_by_user,
      });
    }
    if (inv.holders_missing_created_by_user > 0) {
      mismatches.push({
        scope: "invariants",
        key: "holders_missing_created_by_user",
        before: 0,
        after: inv.holders_missing_created_by_user,
      });
    }
    if (inv.holders_with_unmigrated_auth_user_id > 0) {
      mismatches.push({
        scope: "invariants",
        key: "holders_with_unmigrated_auth_user_id",
        before: 0,
        after: inv.holders_with_unmigrated_auth_user_id,
      });
    }
    if (requireClearedLegacyAuthUserId && inv.holders_with_legacy_auth_user_id > 0) {
      mismatches.push({
        scope: "invariants",
        key: "holders_with_legacy_auth_user_id",
        before: 0,
        after: inv.holders_with_legacy_auth_user_id,
      });
    }
    if (inv.active_self_shares > 0) {
      mismatches.push({
        scope: "invariants",
        key: "active_self_shares",
        before: 0,
        after: inv.active_self_shares,
      });
    }
    if (inv.foreign_key_violations > 0) {
      mismatches.push({
        scope: "invariants",
        key: "foreign_key_violations",
        before: 0,
        after: inv.foreign_key_violations,
      });
    }
  }

  return {
    passed: mismatches.length === 0,
    expect_per_user_parity: expectPerUserParity,
    mismatches,
    per_user_deltas: perUserDeltas,
  };
}

// ---------------------------------------------------------------------------
// Audit & Migration Planner
// ---------------------------------------------------------------------------

function normalizeOptions(options = {}) {
  const revokeSet = new Set(options.revokeHolderBinds ?? []);
  const ownerOverrides = { ...(options.ownerOverrides ?? {}) };
  return {
    preserveLegacyShares: options.preserveLegacyShares !== false,
    clearLegacyAuthUserId: options.clearLegacyAuthUserId === true,
    revokeHolderBinds: revokeSet,
    ownerOverrides,
    defaultOwnerUserId: options.defaultOwnerUserId ?? null,
    alignCreatedByToManagedBy: options.alignCreatedByToManagedBy !== false,
  };
}

export function auditOwnershipMigration(dbOrWrapper, rawOptions = {}) {
  const db = unwrapDb(dbOrWrapper);
  const opts = normalizeOptions(rawOptions);

  if (!hasTable(db, "holder_shares")) {
    throw new Error(
      "缺少 holder_shares 表：请先应用 migrations/d1/0048_w1_ownership_and_private_catalog.sql 与 0049_w2_account_apple_and_deletion.sql",
    );
  }

  const users = db.prepare("SELECT id, email, role FROM users ORDER BY id ASC").all();
  const userMap = new Map(users.map((u) => [String(u.id), u]));

  if (opts.defaultOwnerUserId && !userMap.has(opts.defaultOwnerUserId)) {
    throw new Error(`--default-owner-user-id 指定的用户不存在: ${opts.defaultOwnerUserId}`);
  }
  for (const [holderId, targetUserId] of Object.entries(opts.ownerOverrides)) {
    if (!userMap.has(targetUserId)) {
      throw new Error(`--owner-override 为持卡人 ${holderId} 指定的用户不存在: ${targetUserId}`);
    }
  }

  const hasAuthUserId = hasColumn(db, "card_holders", "auth_user_id");
  const holders = db
    .prepare(
      hasAuthUserId
        ? "SELECT id, name, created_by, managed_by, auth_user_id FROM card_holders ORDER BY id ASC"
        : "SELECT id, name, created_by, managed_by, NULL AS auth_user_id FROM card_holders ORDER BY id ASC",
    )
    .all();

  const holderMap = new Map(holders.map((h) => [String(h.id), h]));
  for (const holderId of Object.keys(opts.ownerOverrides)) {
    if (!holderMap.has(holderId)) {
      throw new Error(`--owner-override 指定的持卡人不存在: ${holderId}`);
    }
  }
  for (const holderId of opts.revokeHolderBinds) {
    if (!holderMap.has(holderId)) {
      throw new Error(`--revoke-holder-bind 指定的持卡人不存在: ${holderId}`);
    }
  }

  const existingShares = db
    .prepare(
      "SELECT id, holder_id, grantee_user_id, granted_by_user_id, permission, status FROM holder_shares ORDER BY id ASC",
    )
    .all();

  const shareByPair = new Map(
    existingShares.map((s) => [`${s.holder_id}::${s.grantee_user_id}`, s]),
  );

  const holderFixes = [];
  const unresolvableHolders = [];
  const anomalies = {
    dangling_managed_by: [],
    dangling_created_by: [],
    created_by_managed_by_mismatches: [],
    dangling_auth_user_ids: [],
    legacy_auth_bindings: [],
  };

  const targetOwnerByHolder = new Map();

  for (const h of holders) {
    const holderId = String(h.id);
    const holderName = String(h.name);
    const currentManagedBy = h.managed_by === null ? null : String(h.managed_by);
    const currentCreatedBy = h.created_by === null ? null : String(h.created_by);
    const currentAuthUserId = h.auth_user_id === null ? null : String(h.auth_user_id);

    const managedByValid = currentManagedBy !== null && userMap.has(currentManagedBy);
    const createdByValid = currentCreatedBy !== null && userMap.has(currentCreatedBy);

    if (!managedByValid) anomalies.dangling_managed_by.push(holderId);
    if (!createdByValid) anomalies.dangling_created_by.push(holderId);
    if (currentCreatedBy !== currentManagedBy) {
      anomalies.created_by_managed_by_mismatches.push({
        holder_id: holderId,
        created_by: currentCreatedBy,
        managed_by: currentManagedBy,
      });
    }

    let targetManagedBy = null;
    const reasons = [];

    if (Object.hasOwn(opts.ownerOverrides, holderId)) {
      targetManagedBy = opts.ownerOverrides[holderId];
      if (targetManagedBy !== currentManagedBy) reasons.push("owner_override");
    } else if (managedByValid) {
      targetManagedBy = currentManagedBy;
    } else if (createdByValid) {
      targetManagedBy = currentCreatedBy;
      reasons.push("repair_managed_by_from_created_by");
    } else if (opts.defaultOwnerUserId) {
      targetManagedBy = opts.defaultOwnerUserId;
      reasons.push("repair_managed_by_from_default_owner");
    } else {
      unresolvableHolders.push({
        holder_id: holderId,
        holder_name: holderName,
        current_managed_by: currentManagedBy,
        current_created_by: currentCreatedBy,
      });
      continue;
    }

    targetOwnerByHolder.set(holderId, targetManagedBy);

    let targetCreatedBy = currentCreatedBy;
    if (!createdByValid) {
      targetCreatedBy = targetManagedBy;
      reasons.push("repair_dangling_created_by");
    } else if (opts.alignCreatedByToManagedBy && currentCreatedBy !== targetManagedBy) {
      targetCreatedBy = targetManagedBy;
      reasons.push("align_created_by_to_managed_by");
    }

    let shareAction = "none";
    let shareId = null;
    let targetAuthUserId = currentAuthUserId;
    if (currentAuthUserId !== null) {
      if (!userMap.has(currentAuthUserId)) {
        shareAction = "clear_dangling_bind";
        targetAuthUserId = null;
        anomalies.dangling_auth_user_ids.push({
          holder_id: holderId,
          auth_user_id: currentAuthUserId,
        });
        reasons.push("clear_dangling_auth_user_id");
      } else if (currentAuthUserId === targetManagedBy) {
        if (opts.clearLegacyAuthUserId) {
          shareAction = "clear_self_bind";
          targetAuthUserId = null;
          reasons.push("clear_redundant_self_auth_user_id");
        } else {
          shareAction = "retain_self_bind_for_legacy_readers";
        }
      } else {
        anomalies.legacy_auth_bindings.push({
          holder_id: holderId,
          managed_by: targetManagedBy,
          auth_user_id: currentAuthUserId,
        });
        const shouldRevoke = !opts.preserveLegacyShares || opts.revokeHolderBinds.has(holderId);
        if (shouldRevoke) {
          shareAction = "revoke_implicit_bind";
          targetAuthUserId = null;
          reasons.push("revoke_implicit_auth_user_id");
        } else {
          const existing = shareByPair.get(`${holderId}::${currentAuthUserId}`);
          if (existing && existing.status === "active") {
            shareAction = "already_shared";
            shareId = String(existing.id);
            if (opts.clearLegacyAuthUserId) {
              targetAuthUserId = null;
              reasons.push("clear_migrated_auth_user_id");
            }
          } else if (existing) {
            shareAction = "respect_existing_non_active_share";
            shareId = String(existing.id);
            targetAuthUserId = null;
            reasons.push(`respect_existing_${existing.status}_share_and_clear_auth_user_id`);
          } else {
            shareAction = "create_share";
            shareId = deterministicShareId(holderId, currentAuthUserId);
            reasons.push("migrate_auth_user_id_to_holder_shares");
            if (opts.clearLegacyAuthUserId) {
              targetAuthUserId = null;
              reasons.push("clear_migrated_auth_user_id");
            }
          }
        }
      }
    }

    // Legacy 0038 view granted Phase 2 sync to created_by even when created_by != managed_by.
    // If that distinct valid creator is not the target owner and holds no active share, emit
    // Phase 2 tombstones so stale caches drop cleanly.
    let removedPhase2CreatorUserId = null;
    if (
      createdByValid &&
      currentCreatedBy !== targetManagedBy &&
      currentCreatedBy !== currentAuthUserId
    ) {
      const creatorShare = shareByPair.get(`${holderId}::${currentCreatedBy}`);
      if (!creatorShare || creatorShare.status !== "active") {
        removedPhase2CreatorUserId = currentCreatedBy;
      }
    }

    const needsHolderRowUpdate =
      targetManagedBy !== currentManagedBy ||
      targetCreatedBy !== currentCreatedBy ||
      targetAuthUserId !== currentAuthUserId;

    if (
      needsHolderRowUpdate ||
      shareAction === "create_share" ||
      removedPhase2CreatorUserId !== null
    ) {
      holderFixes.push({
        holder_id: holderId,
        holder_name: holderName,
        current_managed_by: currentManagedBy,
        target_managed_by: targetManagedBy,
        current_created_by: currentCreatedBy,
        target_created_by: targetCreatedBy,
        current_auth_user_id: currentAuthUserId,
        target_auth_user_id: targetAuthUserId,
        share_action: shareAction,
        share_id: shareId,
        removed_phase2_creator_user_id: removedPhase2CreatorUserId,
        needs_holder_row_update: needsHolderRowUpdate,
        reasons,
      });
    }
  }

  const selfSharesToDelete = existingShares
    .filter((s) => {
      const targetOwner = targetOwnerByHolder.get(String(s.holder_id));
      return targetOwner && String(s.grantee_user_id) === targetOwner;
    })
    .map((s) => ({
      id: String(s.id),
      holder_id: String(s.holder_id),
      grantee_user_id: String(s.grantee_user_id),
    }));

  const missingSyncUpsertEstimate = countMissingSyncUpserts(db);

  return {
    options: {
      preserve_legacy_shares: opts.preserveLegacyShares,
      clear_legacy_auth_user_id: opts.clearLegacyAuthUserId,
      revoke_holder_binds: [...opts.revokeHolderBinds].sort(),
      owner_overrides: opts.ownerOverrides,
      default_owner_user_id: opts.defaultOwnerUserId,
      align_created_by_to_managed_by: opts.alignCreatedByToManagedBy,
    },
    anomalies,
    unresolvable_holders: unresolvableHolders,
    holder_fixes: holderFixes,
    self_shares_to_delete: selfSharesToDelete,
    missing_sync_upsert_estimate: missingSyncUpsertEstimate,
    has_changes:
      holderFixes.length > 0 || selfSharesToDelete.length > 0 || missingSyncUpsertEstimate > 0,
  };
}

// ---------------------------------------------------------------------------
// Sync tail replay & tombstones (monotonic seq, parent-first / child-first)
// ---------------------------------------------------------------------------

/** Parent-first queries returning (owner_id, row_id) for all holder-scoped synced tables. */
const PARENT_FIRST_SYNC_SPECS = [
  {
    tbl: "card_holders",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM card_holders t
      JOIN sync_holder_owners o ON o.holder_id = t.id`,
  },
  {
    tbl: "credit_accounts",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM credit_accounts t
      JOIN sync_holder_owners o ON o.holder_id = t.holder_id`,
  },
  {
    tbl: "credit_cards",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM credit_cards t
      JOIN sync_holder_owners o ON o.holder_id = t.holder_id`,
  },
  {
    tbl: "bills",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM bills t
      JOIN credit_cards cc ON cc.id = t.card_id
      JOIN sync_holder_owners o ON o.holder_id = cc.holder_id`,
  },
  {
    tbl: "bill_card_subtotals",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM bill_card_subtotals t
      JOIN bills b ON b.id = t.bill_id
      JOIN credit_cards cc ON cc.id = b.card_id
      JOIN sync_holder_owners o ON o.holder_id = cc.holder_id`,
  },
  {
    tbl: "payments",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM payments t
      JOIN bills b ON b.id = t.bill_id
      JOIN credit_cards cc ON cc.id = b.card_id
      JOIN sync_holder_owners o ON o.holder_id = cc.holder_id`,
  },
  {
    tbl: "bill_items",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM bill_items t
      JOIN bills b ON b.id = t.bill_id
      JOIN credit_cards cc ON cc.id = b.card_id
      JOIN sync_holder_owners o ON o.holder_id = cc.holder_id`,
  },
  {
    tbl: "installment_plans",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM installment_plans t
      JOIN credit_cards cc ON cc.id = t.card_id
      JOIN sync_holder_owners o ON o.holder_id = cc.holder_id`,
  },
  {
    tbl: "opportunity_definitions",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_definitions t
      JOIN sync_holder_owners o ON o.holder_id = t.private_holder_id
      WHERE t.visibility = 'private'`,
  },
  {
    tbl: "opportunity_rule_versions",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_rule_versions t
      JOIN opportunity_definitions d ON d.id = t.definition_id
      JOIN sync_holder_owners o ON o.holder_id = d.private_holder_id
      WHERE d.visibility = 'private'`,
  },
  {
    tbl: "opportunity_accounts",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_accounts t
      JOIN sync_holder_owners o ON o.holder_id = t.holder_id`,
  },
  {
    tbl: "opportunity_account_cards",
    selectSql: `
      SELECT o.owner_id, json_array(t.account_id, t.card_id) AS row_id
      FROM opportunity_account_cards t
      JOIN sync_holder_owners o ON o.holder_id = t.holder_id`,
  },
  {
    tbl: "opportunity_cycles",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_cycles t
      JOIN opportunity_accounts a ON a.id = t.account_id
      JOIN sync_holder_owners o ON o.holder_id = a.holder_id`,
  },
  {
    tbl: "opportunity_usages",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_usages t
      JOIN opportunity_accounts a ON a.id = t.account_id
      JOIN sync_holder_owners o ON o.holder_id = a.holder_id`,
  },
  {
    tbl: "opportunity_tasks",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_tasks t
      JOIN sync_holder_owners o ON o.holder_id = t.holder_id`,
  },
  {
    tbl: "opportunity_task_cycles",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_task_cycles t
      JOIN opportunity_tasks ot ON ot.id = t.task_id
      JOIN sync_holder_owners o ON o.holder_id = ot.holder_id`,
  },
  {
    tbl: "opportunity_fulfillments",
    selectSql: `
      SELECT o.owner_id, t.id AS row_id
      FROM opportunity_fulfillments t
      JOIN sync_holder_owners o ON o.holder_id = t.holder_id`,
  },
  {
    tbl: "opportunity_user_states",
    selectSql: `
      SELECT t.user_id AS owner_id, json_array(t.user_id, t.account_id) AS row_id
      FROM opportunity_user_states t
      JOIN opportunity_accounts a ON a.id = t.account_id
      JOIN sync_holder_owners o ON o.holder_id = a.holder_id AND o.owner_id = t.user_id`,
  },
];

function countMissingSyncUpserts(db) {
  if (!hasTable(db, "sync_changes")) return 0;
  let total = 0;
  for (const spec of PARENT_FIRST_SYNC_SPECS) {
    if (!hasTable(db, spec.tbl)) continue;
    const n = countRows(
      db,
      `SELECT COUNT(*) AS n
       FROM (${spec.selectSql}) src
       WHERE COALESCE(
         (
           SELECT s.op FROM sync_changes s
           WHERE s.owner_id = src.owner_id AND s.tbl = ? AND s.row_id = src.row_id
           ORDER BY s.seq DESC LIMIT 1
         ),
         ''
       ) != 'upsert'`,
      [spec.tbl],
    );
    total += n;
  }
  return total;
}

function backfillMissingSyncUpserts(db, affectedUsers) {
  let inserted = 0;
  for (const spec of PARENT_FIRST_SYNC_SPECS) {
    if (!hasTable(db, spec.tbl)) continue;
    const missingRows = db
      .prepare(
        `SELECT src.owner_id, src.row_id
         FROM (${spec.selectSql}) src
         WHERE COALESCE(
           (
             SELECT s.op FROM sync_changes s
             WHERE s.owner_id = src.owner_id AND s.tbl = ? AND s.row_id = src.row_id
             ORDER BY s.seq DESC LIMIT 1
           ),
           ''
         ) != 'upsert'
         ORDER BY src.owner_id ASC, src.row_id ASC`,
      )
      .all(spec.tbl);

    if (missingRows.length === 0) continue;
    const stmt = db.prepare(
      "INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (?, ?, ?, 'upsert')",
    );
    for (const row of missingRows) {
      stmt.run(row.owner_id, spec.tbl, row.row_id);
      affectedUsers.add(String(row.owner_id));
      inserted += 1;
    }
  }
  return inserted;
}

function emitHolderTombstonesForUser(db, holderId, removedUserId, phase2Only = false) {
  let count = 0;
  const insert = db.prepare(
    "INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (?, ?, ?, 'delete')",
  );
  const emitRows = (rows) => {
    for (const row of rows) {
      insert.run(removedUserId, row.tbl, row.row_id);
      count += 1;
    }
  };

  // Child-first Phase 2 activity rows
  emitRows(
    db
      .prepare(
        `SELECT r.tbl, r.row_id
         FROM phase2_sync_holder_activity_rows r
         WHERE r.holder_id = ? AND (r.row_user_id IS NULL OR r.row_user_id = ?)
         ORDER BY CASE r.tbl
           WHEN 'opportunity_tasks' THEN 1
           WHEN 'opportunity_task_cycles' THEN 2
           WHEN 'opportunity_fulfillments' THEN 4
           ELSE 3 END DESC, r.row_id ASC`,
      )
      .all(holderId, removedUserId),
  );

  // Child-first Phase 2 account rows
  emitRows(
    db
      .prepare(
        `SELECT r.tbl, r.row_id
         FROM phase2_sync_holder_account_rows r
         WHERE r.holder_id = ? AND (r.row_user_id IS NULL OR r.row_user_id = ?)
         ORDER BY CASE r.tbl
           WHEN 'opportunity_definitions' THEN 1
           WHEN 'opportunity_rule_versions' THEN 2
           WHEN 'opportunity_accounts' THEN 3
           WHEN 'opportunity_account_cards' THEN 4
           ELSE 5 END DESC, r.row_id ASC`,
      )
      .all(holderId, removedUserId),
  );

  if (phase2Only) return count;

  // Child-first Phase 1 + Direction 3 rows
  const childFirstQueries = [
    [
      "payments",
      `SELECT p.id AS row_id FROM payments p JOIN bills b ON b.id = p.bill_id JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ? ORDER BY p.id ASC`,
    ],
    [
      "bill_items",
      `SELECT bi.id AS row_id FROM bill_items bi JOIN bills b ON b.id = bi.bill_id JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ? ORDER BY bi.id ASC`,
    ],
    [
      "bill_card_subtotals",
      `SELECT bcs.id AS row_id FROM bill_card_subtotals bcs JOIN bills b ON b.id = bcs.bill_id JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ? ORDER BY bcs.id ASC`,
    ],
    [
      "bills",
      `SELECT b.id AS row_id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id WHERE cc.holder_id = ? ORDER BY b.id ASC`,
    ],
    [
      "installment_plans",
      `SELECT ip.id AS row_id FROM installment_plans ip JOIN credit_cards cc ON cc.id = ip.card_id WHERE cc.holder_id = ? ORDER BY ip.id ASC`,
    ],
    [
      "credit_cards",
      `SELECT cc.id AS row_id FROM credit_cards cc WHERE cc.holder_id = ? ORDER BY cc.id ASC`,
    ],
    [
      "credit_accounts",
      `SELECT ca.id AS row_id FROM credit_accounts ca WHERE ca.holder_id = ? ORDER BY ca.id ASC`,
    ],
  ];

  for (const [tbl, querySql] of childFirstQueries) {
    const rows = db.prepare(querySql).all(holderId);
    for (const row of rows) {
      insert.run(removedUserId, tbl, row.row_id);
      count += 1;
    }
  }
  insert.run(removedUserId, "card_holders", holderId);
  count += 1;

  return count;
}

// ---------------------------------------------------------------------------
// Execution (atomic + idempotent + verified reconciliation)
// ---------------------------------------------------------------------------

export function runOwnershipMigration(dbOrWrapper, options = {}) {
  const db = unwrapDb(dbOrWrapper);
  const apply = options.apply === true;
  const opts = normalizeOptions(options);
  const before = captureReconciliationSnapshot(db);
  const plan = auditOwnershipMigration(db, options);
  const hasExplicitNonActiveShareDrop = plan.holder_fixes.some(
    (fix) => fix.share_action === "respect_existing_non_active_share",
  );
  const expectPerUserParity =
    opts.preserveLegacyShares &&
    opts.revokeHolderBinds.size === 0 &&
    Object.keys(opts.ownerOverrides).length === 0 &&
    !hasExplicitNonActiveShareDrop &&
    plan.anomalies.dangling_managed_by.length === 0;

  if (plan.unresolvable_holders.length > 0) {
    throw new Error(
      `发现 ${plan.unresolvable_holders.length} 条无法自动确定归属用户的 card_holders 记录（需通过 --owner-override 或 --default-owner-user-id 明确指定）: ${JSON.stringify(plan.unresolvable_holders)}`,
    );
  }

  const applied = {
    shares_created: 0,
    holders_updated: 0,
    self_shares_deleted: 0,
    tombstones_emitted: 0,
    sync_upserts_backfilled: 0,
    sync_epochs_bumped: [],
  };

  if (!apply) {
    return {
      mode: "dry-run",
      before,
      after: before,
      plan,
      applied,
      reconciliation: compareReconciliationSnapshots(before, before, {
        expectPerUserParity,
        checkPostMigrationInvariants: false,
      }),
    };
  }

  const affectedUsers = new Set();
  const hasSyncEpoch = hasColumn(db, "users", "sync_epoch");

  db.exec("BEGIN IMMEDIATE");
  try {
    const insertShareStmt = db.prepare(
      `INSERT OR IGNORE INTO holder_shares
         (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)
       VALUES (?, ?, ?, ?, 'write', 'active')`,
    );
    const updateHolderStmt = db.prepare(
      "UPDATE card_holders SET managed_by = ?, created_by = ?, auth_user_id = ? WHERE id = ?",
    );
    const deleteShareStmt = db.prepare("DELETE FROM holder_shares WHERE id = ?");

    for (const fix of plan.holder_fixes) {
      if (fix.share_action === "create_share" && fix.current_auth_user_id && fix.share_id) {
        const res = insertShareStmt.run(
          fix.share_id,
          fix.holder_id,
          fix.current_auth_user_id,
          fix.target_managed_by,
        );
        if (Number(res.changes) > 0) {
          applied.shares_created += 1;
          affectedUsers.add(fix.current_auth_user_id);
        }
      }

      if (fix.needs_holder_row_update) {
        const res = updateHolderStmt.run(
          fix.target_managed_by,
          fix.target_created_by,
          fix.target_auth_user_id,
          fix.holder_id,
        );
        if (Number(res.changes) > 0) {
          applied.holders_updated += 1;
        }
        if (fix.current_managed_by !== fix.target_managed_by) {
          if (fix.current_managed_by) affectedUsers.add(fix.current_managed_by);
          affectedUsers.add(fix.target_managed_by);
        }
      }

      if (
        (fix.share_action === "revoke_implicit_bind" ||
          fix.share_action === "respect_existing_non_active_share") &&
        fix.current_auth_user_id
      ) {
        applied.tombstones_emitted += emitHolderTombstonesForUser(
          db,
          fix.holder_id,
          fix.current_auth_user_id,
          false,
        );
        affectedUsers.add(fix.current_auth_user_id);
      }

      if (fix.removed_phase2_creator_user_id) {
        applied.tombstones_emitted += emitHolderTombstonesForUser(
          db,
          fix.holder_id,
          fix.removed_phase2_creator_user_id,
          true,
        );
        affectedUsers.add(fix.removed_phase2_creator_user_id);
      }
    }

    for (const selfShare of plan.self_shares_to_delete) {
      const res = deleteShareStmt.run(selfShare.id);
      if (Number(res.changes) > 0) {
        applied.self_shares_deleted += 1;
      }
    }

    applied.sync_upserts_backfilled = backfillMissingSyncUpserts(db, affectedUsers);

    if (hasSyncEpoch && affectedUsers.size > 0) {
      const bumpStmt = db.prepare("UPDATE users SET sync_epoch = sync_epoch + 1 WHERE id = ?");
      for (const uid of [...affectedUsers].sort()) {
        const res = bumpStmt.run(uid);
        if (Number(res.changes) > 0) {
          applied.sync_epochs_bumped.push(uid);
        }
      }
    }

    const after = captureReconciliationSnapshot(db);
    const reconciliation = compareReconciliationSnapshots(before, after, {
      expectPerUserParity,
      checkPostMigrationInvariants: true,
      requireClearedLegacyAuthUserId: opts.clearLegacyAuthUserId,
    });

    if (!reconciliation.passed) {
      throw new Error(
        `T1-7 迁移后对账校验失败，事务已回滚: ${JSON.stringify(reconciliation.mismatches)}`,
      );
    }

    db.exec("COMMIT");

    return {
      mode: "apply",
      before,
      after,
      plan,
      applied,
      reconciliation,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback error if transaction was already aborted by SQLite
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Production SQL generator (--emit-sql)
// ---------------------------------------------------------------------------

export function generateMigrationSql(dbOrWrapper, options = {}) {
  const db = unwrapDb(dbOrWrapper);
  const opts = normalizeOptions(options);
  const plan = auditOwnershipMigration(db, options);
  if (plan.unresolvable_holders.length > 0) {
    throw new Error(
      `存在无法自动确定归属的 card_holders，无法生成 SQL: ${JSON.stringify(plan.unresolvable_holders)}`,
    );
  }

  const hasSyncEpoch = hasColumn(db, "users", "sync_epoch");
  const currentEpochByUser = new Map(
    hasSyncEpoch
      ? db
          .prepare("SELECT id, sync_epoch FROM users")
          .all()
          .map((row) => [String(row.id), Number(row.sync_epoch)])
      : [],
  );

  const lines = [
    "-- Generated by scripts/t1-7-ownership-migration.mjs (idempotent T1-7 D1 script)",
    opts.clearLegacyAuthUserId
      ? "-- Phase 2 (Contract): Execute AFTER HUB-482 Workers are deployed (clears card_holders.auth_user_id)."
      : "-- Phase 1 (Expand): Safe to execute BEFORE HUB-482 Workers deploy (preserves active card_holders.auth_user_id).",
    "-- Execute AFTER backing up production D1 and applying 0048 + 0049 migrations.",
    "",
  ];

  const affectedUsers = new Set();

  const pushGuardedTombstone = (ownerId, tblExpr, rowIdExpr, fromClause, whereClause) => {
    lines.push(
      `INSERT INTO sync_changes (owner_id, tbl, row_id, op)` +
        ` SELECT ${sqlLiteral(ownerId)}, ${tblExpr}, ${rowIdExpr}, 'delete'` +
        ` ${fromClause}` +
        ` WHERE ${whereClause}` +
        ` AND COALESCE((SELECT s.op FROM sync_changes s WHERE s.owner_id = ${sqlLiteral(ownerId)} AND s.tbl = ${tblExpr} AND s.row_id = ${rowIdExpr} ORDER BY s.seq DESC LIMIT 1), '') != 'delete';`,
    );
  };

  for (const fix of plan.holder_fixes) {
    lines.push(`-- Holder ${fix.holder_id} (${fix.holder_name}): ${fix.reasons.join(", ")}`);
    if (fix.share_action === "create_share" && fix.current_auth_user_id && fix.share_id) {
      lines.push(
        `INSERT OR IGNORE INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status)` +
          ` VALUES (${sqlLiteral(fix.share_id)}, ${sqlLiteral(fix.holder_id)}, ${sqlLiteral(fix.current_auth_user_id)}, ${sqlLiteral(fix.target_managed_by)}, 'write', 'active');`,
      );
      affectedUsers.add(fix.current_auth_user_id);
    }
    if (fix.needs_holder_row_update) {
      const authDiffPredicate =
        fix.target_auth_user_id === null
          ? "auth_user_id IS NOT NULL"
          : `auth_user_id IS NOT ${sqlLiteral(fix.target_auth_user_id)}`;
      lines.push(
        `UPDATE card_holders SET managed_by = ${sqlLiteral(fix.target_managed_by)}, created_by = ${sqlLiteral(fix.target_created_by)}, auth_user_id = ${sqlLiteral(fix.target_auth_user_id)}` +
          ` WHERE id = ${sqlLiteral(fix.holder_id)} AND (managed_by IS NOT ${sqlLiteral(fix.target_managed_by)} OR created_by IS NOT ${sqlLiteral(fix.target_created_by)} OR ${authDiffPredicate});`,
      );
      if (fix.current_managed_by !== fix.target_managed_by) {
        if (fix.current_managed_by) affectedUsers.add(fix.current_managed_by);
        affectedUsers.add(fix.target_managed_by);
      }
    }
    if (
      (fix.share_action === "revoke_implicit_bind" ||
        fix.share_action === "respect_existing_non_active_share") &&
      fix.current_auth_user_id
    ) {
      const uid = fix.current_auth_user_id;
      const hid = fix.holder_id;
      affectedUsers.add(uid);
      lines.push(`-- Emit idempotent child-first delete tombstones for removed user ${uid}`);
      pushGuardedTombstone(
        uid,
        "r.tbl",
        "r.row_id",
        "FROM phase2_sync_holder_activity_rows r",
        `r.holder_id = ${sqlLiteral(hid)} AND (r.row_user_id IS NULL OR r.row_user_id = ${sqlLiteral(uid)})`,
      );
      pushGuardedTombstone(
        uid,
        "r.tbl",
        "r.row_id",
        "FROM phase2_sync_holder_account_rows r",
        `r.holder_id = ${sqlLiteral(hid)} AND (r.row_user_id IS NULL OR r.row_user_id = ${sqlLiteral(uid)})`,
      );
      pushGuardedTombstone(
        uid,
        "'payments'",
        "p.id",
        "FROM payments p JOIN bills b ON b.id = p.bill_id JOIN credit_cards cc ON cc.id = b.card_id",
        `cc.holder_id = ${sqlLiteral(hid)}`,
      );
      pushGuardedTombstone(
        uid,
        "'bill_items'",
        "bi.id",
        "FROM bill_items bi JOIN bills b ON b.id = bi.bill_id JOIN credit_cards cc ON cc.id = b.card_id",
        `cc.holder_id = ${sqlLiteral(hid)}`,
      );
      pushGuardedTombstone(
        uid,
        "'bill_card_subtotals'",
        "bcs.id",
        "FROM bill_card_subtotals bcs JOIN bills b ON b.id = bcs.bill_id JOIN credit_cards cc ON cc.id = b.card_id",
        `cc.holder_id = ${sqlLiteral(hid)}`,
      );
      pushGuardedTombstone(
        uid,
        "'bills'",
        "b.id",
        "FROM bills b JOIN credit_cards cc ON cc.id = b.card_id",
        `cc.holder_id = ${sqlLiteral(hid)}`,
      );
      pushGuardedTombstone(
        uid,
        "'installment_plans'",
        "ip.id",
        "FROM installment_plans ip JOIN credit_cards cc ON cc.id = ip.card_id",
        `cc.holder_id = ${sqlLiteral(hid)}`,
      );
      pushGuardedTombstone(
        uid,
        "'credit_cards'",
        "cc.id",
        "FROM credit_cards cc",
        `cc.holder_id = ${sqlLiteral(hid)}`,
      );
      pushGuardedTombstone(
        uid,
        "'credit_accounts'",
        "ca.id",
        "FROM credit_accounts ca",
        `ca.holder_id = ${sqlLiteral(hid)}`,
      );
      pushGuardedTombstone(
        uid,
        "'card_holders'",
        sqlLiteral(hid),
        "FROM card_holders ch",
        `ch.id = ${sqlLiteral(hid)}`,
      );
    }
    if (fix.removed_phase2_creator_user_id) {
      const uid = fix.removed_phase2_creator_user_id;
      const hid = fix.holder_id;
      affectedUsers.add(uid);
      lines.push(`-- Emit idempotent Phase 2 tombstones for former created_by user ${uid}`);
      pushGuardedTombstone(
        uid,
        "r.tbl",
        "r.row_id",
        "FROM phase2_sync_holder_activity_rows r",
        `r.holder_id = ${sqlLiteral(hid)} AND (r.row_user_id IS NULL OR r.row_user_id = ${sqlLiteral(uid)})`,
      );
      pushGuardedTombstone(
        uid,
        "r.tbl",
        "r.row_id",
        "FROM phase2_sync_holder_account_rows r",
        `r.holder_id = ${sqlLiteral(hid)} AND (r.row_user_id IS NULL OR r.row_user_id = ${sqlLiteral(uid)})`,
      );
    }
    lines.push("");
  }

  for (const selfShare of plan.self_shares_to_delete) {
    lines.push(`DELETE FROM holder_shares WHERE id = ${sqlLiteral(selfShare.id)};`);
  }

  // Also include owners that currently have missing live upserts in affectedUsers
  for (const spec of PARENT_FIRST_SYNC_SPECS) {
    if (!hasTable(db, spec.tbl)) continue;
    const owners = db
      .prepare(
        `SELECT DISTINCT src.owner_id
         FROM (${spec.selectSql}) src
         WHERE COALESCE((SELECT s.op FROM sync_changes s WHERE s.owner_id = src.owner_id AND s.tbl = ? AND s.row_id = src.row_id ORDER BY s.seq DESC LIMIT 1), '') != 'upsert'`,
      )
      .all(spec.tbl);
    for (const row of owners) affectedUsers.add(String(row.owner_id));
  }

  lines.push("-- Parent-first idempotent sync_changes tail replay for missing live rows");
  for (const spec of PARENT_FIRST_SYNC_SPECS) {
    lines.push(
      `INSERT INTO sync_changes (owner_id, tbl, row_id, op)` +
        ` SELECT src.owner_id, ${sqlLiteral(spec.tbl)}, src.row_id, 'upsert'` +
        ` FROM (${spec.selectSql.replaceAll(/\s+/g, " ").trim()}) src` +
        ` WHERE COALESCE((SELECT s.op FROM sync_changes s WHERE s.owner_id = src.owner_id AND s.tbl = ${sqlLiteral(spec.tbl)} AND s.row_id = src.row_id ORDER BY s.seq DESC LIMIT 1), '') != 'upsert';`,
    );
  }
  lines.push("");

  if (hasSyncEpoch && affectedUsers.size > 0) {
    lines.push(
      "-- Idempotent sync_epoch floor bump for affected users (v6 client resync fallback)",
    );
    for (const uid of [...affectedUsers].sort()) {
      const nextEpoch = (currentEpochByUser.get(uid) ?? 1) + 1;
      lines.push(
        `UPDATE users SET sync_epoch = MAX(sync_epoch, ${nextEpoch}) WHERE id = ${sqlLiteral(uid)};`,
      );
    }
    lines.push("");
  }

  lines.push(
    "-- Post-migration verification queries",
    "SELECT COUNT(*) AS holders_count FROM card_holders;",
    "SELECT COUNT(*) AS active_shares_count FROM holder_shares WHERE status = 'active';",
    "SELECT COUNT(*) AS unmigrated_auth_user_id FROM card_holders ch" +
      " WHERE ch.auth_user_id IS NOT NULL AND (" +
      " NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ch.auth_user_id)" +
      " OR (ch.auth_user_id IS NOT ch.managed_by AND NOT EXISTS (" +
      "   SELECT 1 FROM holder_shares hs WHERE hs.holder_id = ch.id AND hs.grantee_user_id = ch.auth_user_id AND hs.status = 'active'" +
      " )));",
    "SELECT COUNT(*) AS remaining_legacy_auth_user_id FROM card_holders WHERE auth_user_id IS NOT NULL;",
    "SELECT UPPER(COALESCE(NULLIF(TRIM(cp.currency), ''), NULLIF(TRIM(ca.currency), ''), 'CNY')) AS bill_currency," +
      " COUNT(*) AS bill_count," +
      " SUM(CAST(ROUND(COALESCE(b.bill_amount, 0) * 100) AS INTEGER)) AS bill_amount_cents," +
      " SUM(CAST(ROUND(COALESCE(b.bill_amount_override, b.bill_amount, 0) * 100) AS INTEGER)) AS effective_bill_amount_cents" +
      " FROM bills b JOIN credit_cards cc ON cc.id = b.card_id" +
      " LEFT JOIN card_products cp ON cp.id = cc.card_product_id" +
      " LEFT JOIN credit_accounts ca ON ca.id = COALESCE(b.account_id, cc.account_id)" +
      " GROUP BY bill_currency ORDER BY bill_currency ASC;",
  );

  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function formatCents(cents) {
  return (Number(cents) / 100).toFixed(2);
}

function printHumanReport(result) {
  console.log(`\n=== T1-7 存量归属校验与幂等迁移报告 (${result.mode}) ===`);
  console.log(
    `全局行数: users=${result.after.global_counts.users}, holders=${result.after.global_counts.card_holders}, active_shares=${result.after.global_counts.holder_shares_active}, accounts=${result.after.global_counts.credit_accounts}, cards=${result.after.global_counts.credit_cards}, bills=${result.after.global_counts.bills}, payments=${result.after.global_counts.payments}`,
  );
  console.log(
    `计划变更: holderFixes=${result.plan.holder_fixes.length}, selfShares=${result.plan.self_shares_to_delete.length}, missingSyncUpserts=${result.plan.missing_sync_upsert_estimate}`,
  );
  if (result.mode === "apply") {
    console.log(
      `已执行: sharesCreated=${result.applied.shares_created}, holdersUpdated=${result.applied.holders_updated}, selfSharesDeleted=${result.applied.self_shares_deleted}, tombstones=${result.applied.tombstones_emitted}, syncBackfilled=${result.applied.sync_upserts_backfilled}, syncEpochsBumped=${result.applied.sync_epochs_bumped.length}`,
    );
  }
  console.log("分币种账单与已还汇总:");
  for (const row of result.after.global_financials_by_currency) {
    console.log(
      `  - ${row.currency}: bills=${row.bill_count} (unpaid=${row.unpaid_bill_count}), bill_sum=${formatCents(row.bill_amount_cents)}, effective_sum=${formatCents(row.effective_bill_amount_cents)}, paid_sum=${formatCents(row.paid_amount_cents)} (${row.payment_count} 笔), remaining=${formatCents(row.remaining_amount_cents)}`,
    );
  }
  console.log(
    `归属不变量: missingManagedBy=${result.after.ownership_invariants.holders_missing_managed_by_user}, missingCreatedBy=${result.after.ownership_invariants.holders_missing_created_by_user}, unmigratedAuthUserId=${result.after.ownership_invariants.holders_with_unmigrated_auth_user_id}, legacyAuthUserId=${result.after.ownership_invariants.holders_with_legacy_auth_user_id}, fkViolations=${result.after.ownership_invariants.foreign_key_violations}`,
  );
  console.log(`对账结论: ${result.reconciliation.passed ? "PASS (100% 一致)" : "FAIL"}`);
  if (!result.reconciliation.passed) {
    console.error("对账差异:", JSON.stringify(result.reconciliation.mismatches, null, 2));
  }
}

function parseCliArgs(argv) {
  const args = {
    persistTo: null,
    dbPath: null,
    apply: false,
    applyMigrations: false,
    fromMigration: null,
    preserveLegacyShares: true,
    clearLegacyAuthUserId: false,
    alignCreatedByToManagedBy: true,
    revokeHolderBinds: [],
    ownerOverrides: {},
    defaultOwnerUserId: null,
    emitSql: null,
    json: false,
    remote: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--remote") {
      args.remote = true;
    } else if (token === "--apply") {
      args.apply = true;
    } else if (token === "--apply-migrations") {
      args.applyMigrations = true;
    } else if (token === "--from-migration") {
      const value = argv[++i];
      if (!value) throw new Error("--from-migration 需要传入迁移前缀或文件名");
      args.fromMigration = value;
    } else if (token === "--clear-legacy-auth-user-id") {
      args.clearLegacyAuthUserId = true;
    } else if (token === "--revoke-legacy-shares") {
      args.preserveLegacyShares = false;
    } else if (token === "--preserve-legacy-shares") {
      args.preserveLegacyShares = true;
    } else if (token === "--keep-created-by") {
      args.alignCreatedByToManagedBy = false;
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--persist-to") {
      args.persistTo = argv[++i] ?? null;
    } else if (token === "--db") {
      args.dbPath = argv[++i] ?? null;
    } else if (token === "--default-owner-user-id") {
      args.defaultOwnerUserId = argv[++i] ?? null;
    } else if (token === "--revoke-holder-bind") {
      const value = argv[++i];
      if (!value) throw new Error("--revoke-holder-bind 需要传入 holderId");
      args.revokeHolderBinds.push(value);
    } else if (token === "--owner-override") {
      const pair = argv[++i] ?? "";
      const idx = pair.indexOf("=");
      if (idx <= 0 || idx === pair.length - 1) {
        throw new Error(`--owner-override 格式必须为 <holderId>=<userId>，收到: ${pair}`);
      }
      args.ownerOverrides[pair.slice(0, idx)] = pair.slice(idx + 1);
    } else if (token === "--emit-sql") {
      args.emitSql = argv[++i] ?? null;
    } else if (token === "--help" || token === "-h") {
      console.log(
        [
          "用法: node scripts/t1-7-ownership-migration.mjs (--db <sqlite文件> | --persist-to <目录>) [选项]",
          "选项:",
          "  --apply                        执行原子迁移并做迁移前后对账（默认 dry-run）",
          "  --apply-migrations             迁移前对本地库增量应用未执行的 migrations/d1/*.sql",
          "  --from-migration <prefix>      配合 --apply-migrations 指定起始迁移前缀/文件名（如 0048）",
          "  --clear-legacy-auth-user-id    Contract 阶段：清理已迁移/自绑定的 card_holders.auth_user_id（须在 HUB-482 上线后执行）",
          "  --preserve-legacy-shares       将存量 auth_user_id 转为显式 holder_shares（默认）",
          "  --revoke-legacy-shares         撤销全部存量隐式 auth_user_id 绑定并下发删除墓碑",
          "  --revoke-holder-bind <id>      仅撤销指定持卡人的隐式 auth_user_id 绑定（可重复）",
          "  --owner-override <hid>=<uid>   显式调整指定持卡人的 managed_by/created_by（可重复）",
          "  --default-owner-user-id <uid>  当某持卡人 managed_by 与 created_by 均失效时的兜底属主",
          "  --keep-created-by              仅修复失效 created_by，不强制对齐到 managed_by",
          "  --emit-sql <path>              输出可审计幂等 D1 SQL 脚本（供预发/生产审批后执行）",
          "  --json                         以 JSON 格式输出完整报告",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${token}`);
    }
  }

  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.remote) {
    console.error(
      "拒绝直接操作 --remote 生产 D1：请先导出备份至本地 SQLite 验证对账，或使用 --emit-sql 生成幂等 SQL 走变更窗口执行。",
    );
    process.exit(2);
  }
  if (!args.dbPath && !args.persistTo) {
    console.error("必须指定 --db <sqlite文件> 或 --persist-to <目录>（查看 --help）");
    process.exit(2);
  }

  const db = args.dbPath ? openDatabaseFile(args.dbPath) : openLocalDatabase(args.persistTo);
  try {
    if (args.applyMigrations) {
      applyLocalMigrations(db, MIGRATIONS_DIR, null, {
        fromMigration: args.fromMigration,
      });
    }

    const migrationOptions = {
      apply: args.apply,
      preserveLegacyShares: args.preserveLegacyShares,
      clearLegacyAuthUserId: args.clearLegacyAuthUserId,
      revokeHolderBinds: args.revokeHolderBinds,
      ownerOverrides: args.ownerOverrides,
      defaultOwnerUserId: args.defaultOwnerUserId,
      alignCreatedByToManagedBy: args.alignCreatedByToManagedBy,
    };

    if (args.emitSql) {
      const sqlText = generateMigrationSql(db, migrationOptions);
      const target = resolve(args.emitSql);
      writeFileSync(target, sqlText, "utf8");
      if (!args.json) {
        console.log(`已生成可审计幂等 SQL: ${target}`);
      }
    }

    const result = runOwnershipMigration(db, migrationOptions);
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printHumanReport(result);
    }
    if (!result.reconciliation.passed) {
      process.exit(1);
    }
  } finally {
    db.close();
  }
}

const isDirectEntry =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isDirectEntry) {
  main();
}
