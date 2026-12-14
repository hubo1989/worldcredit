// lib/auth-codes.server.ts — 一次性 6 位数字验证码签发、校验与防刷限流（W2-S）。

import { getDb } from './db/client'
import { hasTable } from './db/schema-capabilities'
import { hmacSign, hmacVerify } from './hmac'
import { toB64Url, fromB64Url } from './base64url'
import { extractClientIp, incrementWindowBucket } from './auth-rate-limit'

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
/** 验证码有效期（分钟），供发信模板与文案统一引用。 */
export const AUTH_CODE_TTL_MINUTES = AUTH_CODE_TTL_SECONDS / 60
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

// 客户端 IP 统一取自 lib/auth-rate-limit 的 extractClientIp：
// 只信任 Cloudflare 覆写的 CF-Connecting-IP，不使用可伪造的 X-Forwarded-For。
export { extractClientIp }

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

const incrementBucket = incrementWindowBucket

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

  // 占用顺序：先占小时级配额，最后才占 60 秒冷却。
  // 这样「被冷却拦下」的请求不会白白烧掉小时配额，被小时配额拦下也不会卡住冷却。
  const ipHourly = await incrementBucket(`otp_ip:${ipHash}`, 3600, AUTH_CODE_IP_HOURLY_LIMIT)
  if (!ipHourly.allowed) {
    return { allowed: false, retryAfter: ipHourly.retryAfter, message: '请求过于频繁，请稍后再试' }
  }
  const emailHourly = await incrementBucket(`otp_hr:${emailHash}`, 3600, AUTH_CODE_EMAIL_HOURLY_LIMIT)
  if (!emailHourly.allowed) {
    return { allowed: false, retryAfter: emailHourly.retryAfter, message: '该邮箱发送过于频繁，请稍后再试' }
  }
  const cooldown = await incrementBucket(`otp_cool:${emailHash}`, AUTH_CODE_COOLDOWN_SECONDS, 1)
  if (!cooldown.allowed) {
    return { allowed: false, retryAfter: cooldown.retryAfter, message: '发送太频繁，请稍后再试' }
  }

  return { allowed: true }
}

/**
 * 发信失败时回退本次占用的配额。
 *
 * 计数采用「先占后发」（原子、fail-closed，避免并发绕过），但发信失败（例如服务商故障）
 * 不应该让用户白等 60 秒冷却甚至被小时上限锁死，因此在失败路径上把本次占用还回去。
 */
export async function refundSendCodeRateLimit(
  request: Request,
  email: string,
  purpose: AuthCodePurpose,
): Promise<void> {
  try {
    const ip = extractClientIp(request)
    const ipHash = await sha256Hex(`ip:${ip}`)
    const emailHash = await sha256Hex(`email:${email.trim().toLowerCase()}:${purpose}`)
    const db = getDb()
    await db.batch([
      db.prepare('DELETE FROM auth_login_attempts WHERE bucket_key = ?').bind(`otp_cool:${emailHash}`),
      db
        .prepare('UPDATE auth_login_attempts SET failure_count = failure_count - 1 WHERE bucket_key = ? AND failure_count > 1')
        .bind(`otp_hr:${emailHash}`),
      db
        .prepare('UPDATE auth_login_attempts SET failure_count = failure_count - 1 WHERE bucket_key = ? AND failure_count > 1')
        .bind(`otp_ip:${ipHash}`),
    ])
  } catch (err) {
    console.error('[auth-codes] refund rate limit failed:', err)
  }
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
    throw new Error('auth_verification_codes 表尚未迁移（0049）')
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

/**
 * 消费成功后若后续业务写入失败，尽力把验证码恢复为未消费状态，
 * 让用户可以直接重试同一验证码，而不必重新发信（补偿动作，失败只记日志）。
 */
export async function restoreConsumedAuthCode(codeId: string): Promise<void> {
  try {
    await getDb()
      .prepare('UPDATE auth_verification_codes SET consumed_at = NULL WHERE id = ?')
      .bind(codeId)
      .run()
  } catch (err) {
    console.error('[auth-codes] restore consumed code failed:', err)
  }
}
