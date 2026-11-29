// lib/__tests__/helpers/w1-w2-migrations.ts — idempotently applies Architecture §3.1
// 0046 & 0047 DDL on top of SqliteD1 when HUB-481 migrations are not yet merged.

import type { SqliteD1 } from './sqlite-d1'
import { resetSchemaCapabilityCache } from '../../db/schema-capabilities'

function hasCol(db: SqliteD1, table: string, col: string): boolean {
  const rows = db.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.some((r) => r.name === col)
}

function addColIfMissing(db: SqliteD1, table: string, col: string, ddl: string): void {
  if (!hasCol(db, table, col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
  }
}

/**
 * Ensures the 0046 (W1 ownership/private catalog/purge locks) and 0047
 * (W2-S account/OTP/Apple/deletion/APNs env) schema exists on a test SqliteD1.
 * Safe to run whether or not HUB-481's 0046/0047 SQL files are already in migrations/d1/.
 */
export function ensureW1W2Schema(db: SqliteD1): void {
  // ── 0046: W1 ownership, private catalog, cascade purge locks, sync triggers ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS holder_shares (
      id TEXT PRIMARY KEY,
      holder_id TEXT NOT NULL REFERENCES card_holders(id) ON DELETE CASCADE,
      grantee_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      granted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      permission TEXT NOT NULL DEFAULT 'write' CHECK (permission IN ('read', 'write')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'revoked')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE(holder_id, grantee_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_holder_shares_grantee ON holder_shares(grantee_user_id, status);
    CREATE INDEX IF NOT EXISTS idx_holder_shares_holder ON holder_shares(holder_id, status);
  `)

  addColIfMissing(db, 'banks', 'owner_user_id', 'owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE')
  addColIfMissing(db, 'banks', 'display_name', 'display_name TEXT DEFAULT NULL')
  addColIfMissing(db, 'card_products', 'owner_user_id', 'owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE')

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_banks_owner ON banks(owner_user_id, is_active);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_banks_private_owner_display
      ON banks(owner_user_id, lower(display_name))
      WHERE owner_user_id IS NOT NULL AND display_name IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_card_products_owner ON card_products(owner_user_id, is_active);

    CREATE TABLE IF NOT EXISTS _cascade_purge_locks (
      scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'holder', 'card')),
      scope_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (scope_type, scope_id)
    );

    DROP TRIGGER IF EXISTS opportunity_events_no_delete;
    CREATE TRIGGER opportunity_events_no_delete BEFORE DELETE ON opportunity_events
    WHEN NOT EXISTS (
      SELECT 1 FROM _cascade_purge_locks l
      WHERE (l.scope_type = 'user' AND l.scope_id = (SELECT actor_user_id FROM opportunity_commands WHERE id = OLD.command_id))
         OR (l.scope_type = 'holder' AND OLD.account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = l.scope_id))
         OR (l.scope_type = 'card' AND OLD.account_id IN (SELECT account_id FROM opportunity_account_cards WHERE card_id = l.scope_id))
    )
    BEGIN
      SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_EVENT');
    END;

    DROP TRIGGER IF EXISTS opportunity_versions_no_delete;
    CREATE TRIGGER opportunity_versions_no_delete BEFORE DELETE ON opportunity_rule_versions
    WHEN EXISTS (
      SELECT 1 FROM opportunity_definitions d WHERE d.id = OLD.definition_id AND d.visibility = 'shared'
    ) OR NOT EXISTS (
      SELECT 1 FROM _cascade_purge_locks l
      JOIN opportunity_definitions d ON d.id = OLD.definition_id
      WHERE d.visibility = 'private'
        AND (
          (l.scope_type = 'user' AND l.scope_id = d.created_by)
          OR (l.scope_type = 'holder' AND l.scope_id = d.private_holder_id)
        )
    )
    BEGIN
      SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_VERSION');
    END;

    DROP VIEW IF EXISTS phase2_sync_holder_owners;
    CREATE VIEW phase2_sync_holder_owners AS
      SELECT id AS holder_id, managed_by AS owner_id FROM card_holders WHERE managed_by IS NOT NULL
      UNION
      SELECT holder_id, grantee_user_id AS owner_id FROM holder_shares WHERE status = 'active';

    DROP TRIGGER IF EXISTS trg_banks_insert;
    DROP TRIGGER IF EXISTS trg_banks_update;
    DROP TRIGGER IF EXISTS trg_banks_delete;
    CREATE TRIGGER trg_banks_insert AFTER INSERT ON banks BEGIN
      INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'banks', NEW.id, 'upsert');
    END;
    CREATE TRIGGER trg_banks_update AFTER UPDATE ON banks BEGIN
      INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'banks', NEW.id, 'upsert');
    END;
    CREATE TRIGGER trg_banks_delete AFTER DELETE ON banks BEGIN
      INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (OLD.owner_user_id, 'banks', OLD.id, 'delete');
    END;

    DROP TRIGGER IF EXISTS trg_card_products_insert;
    DROP TRIGGER IF EXISTS trg_card_products_update;
    DROP TRIGGER IF EXISTS trg_card_products_delete;
    CREATE TRIGGER trg_card_products_insert AFTER INSERT ON card_products BEGIN
      INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'card_products', NEW.id, 'upsert');
    END;
    CREATE TRIGGER trg_card_products_update AFTER UPDATE ON card_products BEGIN
      INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'card_products', NEW.id, 'upsert');
    END;
    CREATE TRIGGER trg_card_products_delete AFTER DELETE ON card_products BEGIN
      INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (OLD.owner_user_id, 'card_products', OLD.id, 'delete');
    END;
  `)

  // ── 0047: W2-S account, OTP, email delivery, APNs env, deletion audit ──
  addColIfMissing(db, 'users', 'email_verified_at', 'email_verified_at TEXT DEFAULT NULL')
  addColIfMissing(db, 'users', 'google_sub', 'google_sub TEXT DEFAULT NULL')
  addColIfMissing(db, 'users', 'apple_sub', 'apple_sub TEXT DEFAULT NULL')
  addColIfMissing(db, 'users', 'apple_refresh_token_enc', 'apple_refresh_token_enc TEXT DEFAULT NULL')
  addColIfMissing(
    db,
    'users',
    'apple_email_is_private',
    'apple_email_is_private INTEGER NOT NULL DEFAULT 0 CHECK (apple_email_is_private IN (0, 1))',
  )
  addColIfMissing(db, 'users', 'session_epoch', 'session_epoch INTEGER NOT NULL DEFAULT 1 CHECK (session_epoch >= 1)')
  addColIfMissing(db, 'users', 'sync_epoch', 'sync_epoch INTEGER NOT NULL DEFAULT 1 CHECK (sync_epoch >= 1)')
  addColIfMissing(db, 'users', 'ai_consent_version', 'ai_consent_version TEXT DEFAULT NULL')
  addColIfMissing(db, 'users', 'ai_consent_at', 'ai_consent_at TEXT DEFAULT NULL')
  addColIfMissing(db, 'users', 'ai_consent_revoked_at', 'ai_consent_revoked_at TEXT DEFAULT NULL')
  addColIfMissing(
    db,
    'device_tokens',
    'apns_environment',
    "apns_environment TEXT NOT NULL DEFAULT 'production' CHECK (apns_environment IN ('development', 'production'))",
  )

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_sub ON users(apple_sub) WHERE apple_sub IS NOT NULL;

    CREATE TABLE IF NOT EXISTS auth_verification_codes (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK (purpose IN ('register_verify', 'login_otp', 'reset_password', 'delete_account')),
      code_hash TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
      expires_at TEXT NOT NULL,
      consumed_at TEXT DEFAULT NULL,
      request_ip_hash TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_auth_codes_lookup
      ON auth_verification_codes(email, purpose, consumed_at, expires_at DESC);

    CREATE TABLE IF NOT EXISTS email_delivery_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      recipient_hash TEXT NOT NULL,
      template TEXT NOT NULL CHECK (
        template IN ('register_verify', 'login_otp', 'reset_password', 'delete_account_confirm', 'password_changed_notice')
      ),
      provider TEXT NOT NULL,
      provider_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (
        status IN ('queued', 'sent', 'delivered', 'bounced', 'complained', 'failed')
      ),
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS email_suppressions (
      recipient_hash TEXT PRIMARY KEY,
      reason TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'manual')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS account_deletion_audit_logs (
      id TEXT PRIMARY KEY,
      user_id_hash TEXT NOT NULL,
      auth_providers_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(auth_providers_json)),
      deleted_counts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(deleted_counts_json)),
      apple_revoke_status TEXT NOT NULL DEFAULT 'not_applicable'
        CHECK (apple_revoke_status IN ('not_applicable', 'revoked', 'failed')),
      gmail_revoke_status TEXT NOT NULL DEFAULT 'not_applicable'
        CHECK (gmail_revoke_status IN ('not_applicable', 'revoked', 'partial_failed')),
      r2_objects_deleted INTEGER NOT NULL DEFAULT 0 CHECK (r2_objects_deleted >= 0),
      completed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
  `)

  resetSchemaCapabilityCache()
}
