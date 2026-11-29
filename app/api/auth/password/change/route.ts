// POST /api/auth/password/change — 已登录修改/首次设置密码（递增 session_epoch，吊销其他设备会话并续发当前设备令牌）。

import { getDb } from '@/lib/db'
import { hasColumns } from '@/lib/db/schema-capabilities'
import { pbkdf2Hash, pbkdf2Verify } from '@/lib/auth-crypto'
import { requireVerifiedActiveSession } from '@/lib/auth-guard.server'
import {
  createSessionValue,
  sessionCookieHeader,
  SESSION_TTL_SECONDS,
  type SessionUser,
} from '@/lib/session'
import { prepareIssueRefreshToken } from '@/lib/refresh-tokens.server'
import { verifyAndConsumeAuthCode } from '@/lib/auth-codes.server'
import { sendTransactionalEmail } from '@/lib/email/sender.server'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }
const MIN_PASSWORD_LENGTH = 8
const MAX_PASSWORD_LENGTH = 128

export async function POST(request: Request) {
  try {
    const guard = await requireVerifiedActiveSession(request, { isWrite: true })
    if (!guard.ok) return guard.response
    const session = guard.session

    const body = (await request.json().catch(() => ({}))) as {
      current_password?: unknown
      otp_code?: unknown
      new_password?: unknown
      issue_token?: unknown
    }
    const currentPassword = typeof body.current_password === 'string' ? body.current_password : ''
    const otpCode = typeof body.otp_code === 'string' ? body.otp_code.trim() : ''
    const newPassword = typeof body.new_password === 'string' ? body.new_password : ''
    const issueToken = body.issue_token !== false

    if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      return Response.json(
        { error: `新密码长度须在 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 个字符之间`, code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    const db = getDb()
    const hasSessionEpoch = await hasColumns('users', ['session_epoch'])
    const row = await db
      .prepare(
        `SELECT id, email, name, password_hash, created_at${hasSessionEpoch ? ', session_epoch' : ''}
         FROM users WHERE id = ? LIMIT 1`,
      )
      .bind(session.id)
      .first<{
        id: string
        email: string
        name: string | null
        password_hash: string
        created_at: string
        session_epoch?: number
      }>()

    if (!row) {
      return Response.json(
        { error: '账号不存在', code: 'NOT_FOUND' },
        { status: 404, headers: NO_STORE_HEADERS },
      )
    }

    const isOAuthOnly =
      row.password_hash.startsWith('google:') || row.password_hash.startsWith('apple:')

    if (isOAuthOnly) {
      // 纯第三方登录首次设置密码：要求一次性邮箱验证码确认本人
      if (!otpCode) {
        return Response.json(
          { error: '首次设置密码请先获取并输入邮箱验证码', code: 'OTP_REQUIRED' },
          { status: 400, headers: NO_STORE_HEADERS },
        )
      }
      const verified = await verifyAndConsumeAuthCode({
        email: row.email,
        purpose: 'reset_password',
        code: otpCode,
      })
      if (!verified.ok) {
        return Response.json(
          { error: verified.message, code: verified.reason.toUpperCase() },
          { status: verified.status, headers: NO_STORE_HEADERS },
        )
      }
    } else {
      if (!currentPassword) {
        return Response.json(
          { error: '请输入当前登录密码', code: 'VALIDATION_FAILED' },
          { status: 400, headers: NO_STORE_HEADERS },
        )
      }
      const valid = await pbkdf2Verify(currentPassword, row.password_hash)
      if (!valid) {
        return Response.json(
          { error: '当前密码不正确', code: 'INVALID_CURRENT_PASSWORD' },
          { status: 401, headers: NO_STORE_HEADERS },
        )
      }
    }

    const newHash = await pbkdf2Hash(newPassword)
    const nextEpoch = (typeof row.session_epoch === 'number' && row.session_epoch >= 1 ? row.session_epoch : 1) + 1
    const updatedUser: SessionUser = {
      ...session,
      ep: nextEpoch,
    }
    const newToken = await createSessionValue(updatedUser)
    const preparedRefresh = issueToken ? await prepareIssueRefreshToken(row.id) : null

    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          hasSessionEpoch
            ? 'UPDATE users SET password_hash = ?, session_epoch = ? WHERE id = ?'
            : 'UPDATE users SET password_hash = ? WHERE id = ?',
        )
        .bind(...(hasSessionEpoch ? [newHash, nextEpoch, row.id] : [newHash, row.id])),
      db.prepare('DELETE FROM session_refresh_tokens WHERE user_id = ?').bind(row.id),
    ]
    if (preparedRefresh) {
      stmts.push(preparedRefresh.statement)
    }
    await db.batch(stmts)

    // 最佳努力发送安全提醒邮件（失败不阻断已生效的改密）
    await sendTransactionalEmail({
      to: row.email,
      userId: row.id,
      template: 'password_changed_notice',
    }).catch(() => undefined)

    return Response.json(
      {
        ok: true,
        token: newToken,
        token_type: 'Bearer',
        expires_in: SESSION_TTL_SECONDS,
        ...(preparedRefresh ? { refresh_token: preparedRefresh.token } : {}),
        user: updatedUser,
      },
      {
        headers: {
          ...NO_STORE_HEADERS,
          'Set-Cookie': sessionCookieHeader(newToken),
        },
      },
    )
  } catch (err) {
    console.error('[auth/password/change] Error:', err)
    return Response.json(
      { error: '修改密码失败，请稍后重试' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
