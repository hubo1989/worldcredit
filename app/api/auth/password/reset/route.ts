// POST /api/auth/password/reset — 忘记密码重置（校验一次性验证码、递增 session_epoch、全量吊销 refresh token）。

import { getDb } from '@/lib/db'
import { hasColumns } from '@/lib/db/schema-capabilities'
import { pbkdf2Hash } from '@/lib/auth-crypto'
import { normalizeEmailInput, verifyAndConsumeAuthCode } from '@/lib/auth-codes.server'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }
const MIN_PASSWORD_LENGTH = 8
const MAX_PASSWORD_LENGTH = 128

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      email?: unknown
      code?: unknown
      new_password?: unknown
    }

    const email = normalizeEmailInput(body.email)
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    const newPassword = typeof body.new_password === 'string' ? body.new_password : ''

    if (!email || !code || !newPassword) {
      return Response.json(
        { error: '缺少邮箱、验证码或新密码', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      return Response.json(
        { error: `新密码长度须在 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 个字符之间`, code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    const verified = await verifyAndConsumeAuthCode({
      email,
      purpose: 'reset_password',
      code,
    })
    if (!verified.ok) {
      return Response.json(
        { error: verified.message, code: verified.reason.toUpperCase() },
        { status: verified.status, headers: NO_STORE_HEADERS },
      )
    }

    const db = getDb()
    const userRow = await db
      .prepare('SELECT id FROM users WHERE lower(email) = ? LIMIT 1')
      .bind(email)
      .first<{ id: string }>()
    if (!userRow) {
      return Response.json(
        { error: '账号不存在', code: 'NOT_FOUND' },
        { status: 404, headers: NO_STORE_HEADERS },
      )
    }

    const newHash = await pbkdf2Hash(newPassword)
    const nowIso = new Date().toISOString()
    const [hasEmailVerified, hasSessionEpoch] = await Promise.all([
      hasColumns('users', ['email_verified_at']),
      hasColumns('users', ['session_epoch']),
    ])

    const setParts = ['password_hash = ?']
    const setParams: unknown[] = [newHash]
    if (hasEmailVerified) {
      setParts.push('email_verified_at = COALESCE(email_verified_at, ?)')
      setParams.push(nowIso)
    }
    if (hasSessionEpoch) {
      setParts.push('session_epoch = session_epoch + 1')
    }
    setParams.push(userRow.id)

    await db.batch([
      db.prepare(`UPDATE users SET ${setParts.join(', ')} WHERE id = ?`).bind(...setParams),
      db.prepare('DELETE FROM session_refresh_tokens WHERE user_id = ?').bind(userRow.id),
    ])

    return Response.json(
      { ok: true, message: '密码已重置，所有设备的历史登录态均已失效，请使用新密码登录' },
      { headers: NO_STORE_HEADERS },
    )
  } catch (err) {
    console.error('[auth/password/reset] Error:', err)
    return Response.json(
      { error: '重置密码失败，请稍后重试' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
