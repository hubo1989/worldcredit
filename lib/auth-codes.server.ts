// lib/auth-codes.server.ts — 一次性 6 位数字验证码签发、校验与防刷限流（W2-S）。

import { getDb } from './db/client'
import { hasTable } from './db/schema-capabilities'
import { hmacSign, hmacVerify } from './hmac'
import { toB64Url, fromB64Url } from './base64url'

export type AuthCodePurpose =
  | 'register_verify'
  | 'login_otp'
  | 'reset_password'
  | 'delete_account'

export const VALID_AUTH_CODE_PURPOSES = new Set<AuthCodePurpose>([
  'register_verify',
  'login_otp',
  'reset_password',
  'delete_account',
])

export const AUTH_CODE_TTL_SECONDS = 10 * 60
export const AUTH_CODE_COOLDOWN_SECONDS = 60
export const AUTH_CODE_EMAIL_HOURLY_LIMIT = 5
export const AUTH_CODE_IP_HOURLY_LIMIT = 15
export const AUTH_CODE_MAX_ATTEMPTS = 5

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function normalizeEmailInput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized || normalized.length > 320 || !EMAIL_RE.test(normalized)) return null
  return normalized
}

export function extractClientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  )
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 密码学安全 6 位数字验证码（无模偏差拒绝采样）。 */
export function generateSixDigitCode(): string {
  const limit = 1_000_000
  const maxValid = Math.floor(0x1_0000_0000 / limit) * limit
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    if (buf[0] < maxValid) {
      return String(buf[0] % limit).padStart(6, '0')
    }
  }
}

async function computeCodeHash(email: string, purpose: AuthCodePurpose, code: string): Promise<string> {
  const message = `${purpose}:${email.trim().toLowerCase()}:${code.trim()}`
  return toB64Url(await hmacSign(message))
}

async function verifyCodeHash(email: string, purpose: AuthCodePurpose, code: string, storedHash: string): Promise<boolean> {
  try {
    const message = `${purpose}:${email.trim().toLowerCase()}:${code.trim()}`
    return await hmacVerify(message, fromB64Url(storedHash))
  } catch {
    return false
  }
}

async function incrementBucket(
  bucketKey: string,
  windowSeconds: number,
  limit: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const nowSec = Math.floor(Date.now() / 1000)
  const row = await getDb()
    .prepare(
      `INSERT INTO auth_login_attempts (bucket_key, failure_count, window_expires_at, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         failure_count = CASE
           WHEN auth_login_attempts.window_expires_at <= excluded.updated_at THEN 1
           ELSE auth_login_attempts.failure_count + 1 END,
         window_expires_at = CASE
           WHEN auth_login_attempts.window_expires_at <= excluded.updated_at THEN excluded.window_expires_at
           ELSE auth_login_attempts.window_expires_at END,
         updated_at = excluded.updated_at
       RETURNING failure_count, window_expires_at`,
    )
    .bind(bucketKey, nowSec + windowSeconds, nowSec)
    .first<{ failure_count: number; window_expires_at: number }>()
  if (!row || row.failure_count <= limit) {
    return { allowed: true, retryAfter: 0 }
  }
  return { allowed: false, retryAfter: Math.max(1, row.window_expires_at - nowSec) }
}

/**
 * 验证码发信频控（原子计数窗口）：
 * - 同一 email + purpose 60 秒冷却；
 * - 同一 email + purpose 每小时最多 5 次；
 * - 同一 IP 每小时最多 15 次。
 */
export async function checkAndConsumeSendCodeRateLimit(
  request: Request,
  email: string,
  purpose: AuthCodePurpose,
): Promise<{ allowed: true } | { allowed: false; retryAfter: number; message: string }> {
  const ip = extractClientIp(request)
  const ipHash = await sha256Hex(`ip:${ip}`)
  const emailHash = await sha256Hex(`email:${email.trim().toLowerCase()}:${purpose}`)

  const cooldown = await incrementBucket(`otp_cool:${emailHash}`, AUTH_CODE_COOLDOWN_SECONDS, 1)
  if (!cooldown.allowed) {
    return {
      allowed: false,
      retryAfter: cooldown.retryAfter,
      message: `发送过于频繁，请 ${cooldown.retryAfter} 秒后再试`,
    }
  }

  const emailHourly = await incrementBucket(`otp_hr:${emailHash}`, 3600, AUTH_CODE_EMAIL_HOURLY_LIMIT)
  if (!emailHourly.allowed) {
    return {
      allowed: false,
      retryAfter: emailHourly.retryAfter,
      message: '验证码发送次数已达每小时上限，请稍后再试',
    }
  }

  const ipHourly = await incrementBucket(`otp_ip:${ipHash}`, 3600, AUTH_CODE_IP_HOURLY_LIMIT)
  if (!ipHourly.allowed) {
    return {
      allowed: false,
      retryAfter: ipHourly.retryAfter,
      message: '请求过于频繁，请稍后再试',
    }
  }

  return { allowed: true }
}

export async function checkIpRegisterRateLimit(
  request: Request,
): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  const ip = extractClientIp(request)
  const ipHash = await sha256Hex(`reg_ip:${ip}`)
  const res = await incrementBucket(`reg_hr:${ipHash}`, 3600, 15)
  return res.allowed ? { allowed: true } : { allowed: false, retryAfter: res.retryAfter }
}

/** 生成并落库一次性 6 位验证码（同一 email+purpose 旧未消费码自动作废）。 */
export async function createAuthVerificationCode(params: {
  email: string
  userId?: string | null
  purpose: AuthCodePurpose
  request?: Request
}): Promise<{ id: string; code: string; expiresAt: string }> {
  if (!(await hasTable('auth_verification_codes'))) {
    throw new Error('auth_verification_codes 表尚未迁移（0047）')
  }
  const email = params.email.trim().toLowerCase()
  const code = generateSixDigitCode()
  const codeHash = await computeCodeHash(email, params.purpose, code)
  const id = crypto.randomUUID()
  const nowMs = Date.now()
  const createdAt = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + AUTH_CODE_TTL_SECONDS * 1000).toISOString()
  const requestIpHash = params.request ? await sha256Hex(extractClientIp(params.request)) : null

  const db = getDb()
  await db.batch([
    // 签发新码时令同邮箱同用途的旧未消费码立即失效
    db
      .prepare(
        `UPDATE auth_verification_codes
         SET consumed_at = ?
         WHERE lower(email) = ? AND purpose = ? AND consumed_at IS NULL`,
      )
      .bind(createdAt, email, params.purpose),
    db
      .prepare(
        `INSERT INTO auth_verification_codes
         (id, email, user_id, purpose, code_hash, attempt_count, max_attempts, expires_at, consumed_at, request_ip_hash, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?)`,
      )
      .bind(
        id,
        email,
        params.userId ?? null,
        params.purpose,
        codeHash,
        AUTH_CODE_MAX_ATTEMPTS,
        expiresAt,
        requestIpHash,
        createdAt,
      ),
  ])

  return { id, code, expiresAt }
}

export type VerifyCodeResult =
  | { ok: true; codeId: string; userId: string | null }
  | { ok: false; reason: 'invalid_format' | 'not_found' | 'expired' | 'too_many_attempts' | 'mismatch'; status: number; message: string }

/**
 * 恒定时间比对并原子消费一次性验证码：
 * - 单次有效：UPDATE ... WHERE consumed_at IS NULL 防止并发重放；
 * - 错误递增 attempt_count，达到 max_attempts (5) 后该码永久作废并返回 429。
 */
export async function verifyAndConsumeAuthCode(params: {
  email: string
  purpose: AuthCodePurpose
  code: string
}): Promise<VerifyCodeResult> {
  const email = params.email.trim().toLowerCase()
  const trimmedCode = typeof params.code === 'string' ? params.code.trim() : ''
  if (!/^\d{6}$/.test(trimmedCode)) {
    return {
      ok: false,
      reason: 'invalid_format',
      status: 400,
      message: '请输入 6 位数字验证码',
    }
  }
  if (!(await hasTable('auth_verification_codes'))) {
    return {
      ok: false,
      reason: 'not_found',
      status: 400,
      message: '验证码服务尚未初始化',
    }
  }

  const db = getDb()
  const row = await db
    .prepare(
      `SELECT id, user_id, code_hash, attempt_count, max_attempts, expires_at
       FROM auth_verification_codes
       WHERE lower(email) = ? AND purpose = ? AND consumed_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .bind(email, params.purpose)
    .first<{
      id: string
      user_id: string | null
      code_hash: string
      attempt_count: number
      max_attempts: number
      expires_at: string
    }>()

  if (!row) {
    return {
      ok: false,
      reason: 'not_found',
      status: 400,
      message: '验证码无效或已使用，请重新获取',
    }
  }

  const nowIso = new Date().toISOString()
  if (row.expires_at <= nowIso) {
    return {
      ok: false,
      reason: 'expired',
      status: 400,
      message: '验证码已过期，请重新获取',
    }
  }

  if (row.attempt_count >= row.max_attempts) {
    return {
      ok: false,
      reason: 'too_many_attempts',
      status: 429,
      message: '验证尝试次数过多，请重新获取验证码',
    }
  }

  const matched = await verifyCodeHash(email, params.purpose, trimmedCode, row.code_hash)
  if (!matched) {
    const nextAttempts = row.attempt_count + 1
    await db
      .prepare(
        `UPDATE auth_verification_codes
         SET attempt_count = attempt_count + 1
         WHERE id = ? AND consumed_at IS NULL`,
      )
      .bind(row.id)
      .run()
    if (nextAttempts >= row.max_attempts) {
      return {
        ok: false,
        reason: 'too_many_attempts',
        status: 429,
        message: '验证连续错误次数过多，该验证码已作废，请重新获取',
      }
    }
    return {
      ok: false,
      reason: 'mismatch',
      status: 400,
      message: '验证码错误，请核对后重试',
    }
  }

  // 原子消费：并发重放仅首次 changes === 1
  const consumed = await db
    .prepare(
      `UPDATE auth_verification_codes
       SET consumed_at = ?
       WHERE id = ? AND consumed_at IS NULL AND attempt_count < max_attempts AND expires_at > ?`,
    )
    .bind(nowIso, row.id, nowIso)
    .run()

  if (Number(consumed.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      reason: 'not_found',
      status: 400,
      message: '验证码已被使用或已过期，请重新获取',
    }
  }

  return { ok: true, codeId: row.id, userId: row.user_id }
}
