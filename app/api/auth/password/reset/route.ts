// POST /api/auth/password/reset — 忘记密码重置（校验一次性验证码、递增 session_epoch、全量吊销 refresh token）。

import { getDb } from '@/lib/db'
import { hasColumns } from '@/lib/db/schema-capabilities'
import { pbkdf2Hash } from '@/lib/auth-crypto'
import {
  normalizeEmailInput,
  restoreConsumedAuthCode,
  verifyAndConsumeAuthCode,
} from '@/lib/auth-codes.server'

import { NO_STORE_HEADERS, validateNewPassword } from '@/lib/password-policy'

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      email?: unknown
      code?: unknown
      new_password?: unknown
    }

    const email = normalizeEmailInput(body.email)
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (!body.email || !code || !body.new_password) {
      return Response.json(
        { error: '缺少邮箱、验证码或新密码', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    // 区分「漏填」与「格式非法」（与注册端口径一致），避免用户填了邮箱却被告知缺少邮箱
    if (!email) {
      return Response.json(
        { error: '邮箱格式不正确', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    const newPasswordCheck = validateNewPassword(body.new_password)
    if (!newPasswordCheck.ok) {
      return Response.json(
        { error: newPasswordCheck.error, code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    const newPassword = newPasswordCheck.password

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
      // 与 password/change 对齐：存量 NULL 回退为 1 后再自增，
      // 否则 NULL + 1 仍是 NULL，守卫侧回退成 1 会让旧令牌继续有效，「全量吊销」承诺失效
      setParts.push('session_epoch = COALESCE(session_epoch, 1) + 1')
    }
    setParams.push(userRow.id)

    try {
      await db.batch([
        db.prepare(`UPDATE users SET ${setParts.join(', ')} WHERE id = ?`).bind(...setParams),
        db.prepare('DELETE FROM session_refresh_tokens WHERE user_id = ?').bind(userRow.id),
      ])
    } catch (batchErr) {
      // 验证码已被消费但改密失败：恢复验证码可重试状态，避免用户被迫重新发信
      await restoreConsumedAuthCode(verified.codeId)
      throw batchErr
    }

    return Response.json(
      { ok: true, message: '密码已重置，所有设备的历史登录态均已失效，请使用新密码登录' },
      { headers: NO_STORE_HEADERS },
    )
  } catch (err) {
    console.error('[auth/password/reset] Error:', err)
    return Response.json(
      { error: '重置密码失败，请稍后重试', code: 'INTERNAL_ERROR' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
