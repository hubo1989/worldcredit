-- 0049_w2_account_apple_and_deletion.sql
-- W2-S 账号邮箱验证、OTP/找回密码验证码、发信投递日志与退信抑制名单、
-- Sign in with Apple 身份与加密刷新令牌、AI 单独同意记录、APNs 环境分流与删号匿名审计日志。
-- 对应架构方案：docs/plans/2026-11-29-ios-launch-architecture.md §3.1

-- ============================================================
-- 1. users 表扩展：邮箱验证、第三方身份、Apple 加密刷新令牌、会话/同步纪元、AI 单独同意
-- ============================================================

ALTER TABLE users ADD COLUMN email_verified_at TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN google_sub TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN apple_sub TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN apple_refresh_token_enc TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN apple_email_is_private INTEGER NOT NULL DEFAULT 0
  CHECK (apple_email_is_private IN (0, 1));
ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 1
  CHECK (session_epoch >= 1);
ALTER TABLE users ADD COLUMN sync_epoch INTEGER NOT NULL DEFAULT 1
  CHECK (sync_epoch >= 1);
ALTER TABLE users ADD COLUMN ai_consent_version TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN ai_consent_at TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN ai_consent_revoked_at TEXT DEFAULT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
  ON users(google_sub) WHERE google_sub IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_sub
  ON users(apple_sub) WHERE apple_sub IS NOT NULL;
-- 登录 / 注册 / 验证码等链路一律按 lower(email) 查询，0001 的 UNIQUE(email) 是大小写敏感的，
-- 补一条函数索引让这些查询走索引而不是全表扫描。
CREATE INDEX IF NOT EXISTS idx_users_email_lower
  ON users(lower(email));

-- 幂等回填历史 Google 登录账号的 google_sub 与存量账号的 email_verified_at（防上线锁死既有家庭用户）
UPDATE users
SET google_sub = substr(password_hash, 8)
WHERE password_hash LIKE 'google:%'
  AND length(password_hash) > 7
  AND google_sub IS NULL;

UPDATE users
SET email_verified_at = created_at
WHERE email_verified_at IS NULL;

-- ============================================================
-- 2. 一次性验证码表（注册邮箱验证 / OTP 登录 / 重置密码 / 销户确认）
-- ============================================================

CREATE TABLE IF NOT EXISTS auth_verification_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (
    purpose IN ('register_verify', 'login_otp', 'reset_password', 'delete_account')
  ),
  code_hash TEXT NOT NULL, -- HMAC-SHA256(SESSION_SECRET, purpose || ':' || lower(email) || ':' || code)
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  expires_at TEXT NOT NULL,
  consumed_at TEXT DEFAULT NULL,
  request_ip_hash TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_auth_codes_lookup
  ON auth_verification_codes(email, purpose, consumed_at, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_codes_user
  ON auth_verification_codes(user_id) WHERE user_id IS NOT NULL;

-- ============================================================
-- 3. 邮件投递日志与退信抑制名单（支撑 T2-1 发信审计与硬退信/投诉熔断）
-- ============================================================

CREATE TABLE IF NOT EXISTS email_delivery_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  recipient_hash TEXT NOT NULL, -- SHA-256(lower(email))，销户后零明文邮箱残留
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

CREATE INDEX IF NOT EXISTS idx_email_delivery_provider_msg
  ON email_delivery_logs(provider, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_email_delivery_recipient
  ON email_delivery_logs(recipient_hash, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_delivery_user
  ON email_delivery_logs(user_id) WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_suppressions (
  recipient_hash TEXT PRIMARY KEY, -- SHA-256(lower(email))
  reason TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'manual')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ============================================================
-- 4. 推送设备表新增 APNs 环境列（支撑 T5-3 开发/生产双通道精准路由）
-- ============================================================

ALTER TABLE device_tokens
  ADD COLUMN apns_environment TEXT NOT NULL DEFAULT 'production'
  CHECK (apns_environment IN ('development', 'production'));

CREATE INDEX IF NOT EXISTS idx_device_tokens_user_env
  ON device_tokens(user_id, platform, apns_environment);

-- ============================================================
-- 5. 删号匿名审计日志表（支撑 T2-6 合规留痕，严禁包含邮箱/姓名/IP/卡号等任何个人信息）
-- ============================================================

CREATE TABLE IF NOT EXISTS account_deletion_audit_logs (
  id TEXT PRIMARY KEY,
  user_id_hash TEXT NOT NULL, -- HMAC-SHA256(SESSION_SECRET, 'account-delete-audit/v1:' || user_id)
  auth_providers_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(auth_providers_json) AND json_type(auth_providers_json) = 'array'),
  deleted_counts_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(deleted_counts_json) AND json_type(deleted_counts_json) = 'object'),
  apple_revoke_status TEXT NOT NULL DEFAULT 'not_applicable'
    CHECK (apple_revoke_status IN ('not_applicable', 'revoked', 'failed')),
  gmail_revoke_status TEXT NOT NULL DEFAULT 'not_applicable'
    CHECK (gmail_revoke_status IN ('not_applicable', 'revoked', 'partial_failed')),
  r2_objects_deleted INTEGER NOT NULL DEFAULT 0 CHECK (r2_objects_deleted >= 0),
  completed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_account_deletion_audit_completed
  ON account_deletion_audit_logs(completed_at DESC);

-- ============================================================
-- Rollback (execute in order after reverting Worker code)
-- ============================================================
-- rollback: DROP INDEX IF EXISTS idx_account_deletion_audit_completed;
-- rollback: DROP TABLE IF EXISTS account_deletion_audit_logs;
-- rollback: DROP INDEX IF EXISTS idx_device_tokens_user_env;
-- rollback: ALTER TABLE device_tokens DROP COLUMN apns_environment;
-- rollback: DROP TABLE IF EXISTS email_suppressions;
-- rollback: DROP INDEX IF EXISTS idx_email_delivery_user;
-- rollback: DROP INDEX IF EXISTS idx_email_delivery_recipient;
-- rollback: DROP INDEX IF EXISTS idx_email_delivery_provider_msg;
-- rollback: DROP TABLE IF EXISTS email_delivery_logs;
-- rollback: DROP INDEX IF EXISTS idx_auth_codes_user;
-- rollback: DROP INDEX IF EXISTS idx_auth_codes_lookup;
-- rollback: DROP TABLE IF EXISTS auth_verification_codes;
-- rollback: DROP INDEX IF EXISTS idx_users_email_lower;
-- rollback: DROP INDEX IF EXISTS idx_users_apple_sub;
-- rollback: DROP INDEX IF EXISTS idx_users_google_sub;
-- rollback: ALTER TABLE users DROP COLUMN ai_consent_revoked_at;
-- rollback: ALTER TABLE users DROP COLUMN ai_consent_at;
-- rollback: ALTER TABLE users DROP COLUMN ai_consent_version;
-- rollback: ALTER TABLE users DROP COLUMN sync_epoch;
-- rollback: ALTER TABLE users DROP COLUMN session_epoch;
-- rollback: ALTER TABLE users DROP COLUMN apple_email_is_private;
-- rollback: ALTER TABLE users DROP COLUMN apple_refresh_token_enc;
-- rollback: ALTER TABLE users DROP COLUMN apple_sub;
-- rollback: ALTER TABLE users DROP COLUMN google_sub;
-- rollback: ALTER TABLE users DROP COLUMN email_verified_at;
