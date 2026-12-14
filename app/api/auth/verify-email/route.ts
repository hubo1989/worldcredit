// POST /api/auth/verify-email — 校验注册邮箱 6 位验证码并激活账号（T2-2）。

import { getDb } from '@/lib/db'
import { hasColumns } from '@/lib/db/schema-capabilities'
import { isAdminEmail } from '@/lib/admin-emails'
import {
  createSessionValue,
  sessionCookieHeader,
  SESSION_TTL_SECONDS,
  type SessionUser,
} from '@/lib/session'
import { prepareIssueRefreshToken } from '@/lib/refresh-tokens.server'
import {
  normalizeEmailInput,
  restoreConsumedAuthCode,
  verifyAndConsumeAuthCode,
} from '@/lib/auth-codes.server'
import { checkMaintenanceMode } from '@/lib/auth-guard.server'
import { NO_STORE_HEADERS, parseBooleanFlag } from '@/lib/password-policy'

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      email?: unknown
      code?: unknown
      issue_token?: unknown
    }
    const email = normalizeEmailInput(body.email)
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    const issueToken = parseBooleanFlag(body.issue_token, false)

    if (!email || !code) {
      return Response.json(
        { error: '缺少邮箱或验证码', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    // 账号激活属于写操作：维护期内一律暂停（不按邮箱白名单分流，避免暴露白名单成员）
    const maint = await checkMaintenanceMode()
    if (maint) return maint

    const verified = await verifyAndConsumeAuthCode({
      email,
      purpose: 'register_verify',
      code,
    })
    if (!verified.ok) {
      return Response.json(
        { error: verified.message, code: verified.reason.toUpperCase() },
        { status: verified.status, headers: NO_STORE_HEADERS },
      )
    }

    const db = getDb()
    const [hasEmailVerified, hasSessionEpoch] = await Promise.all([
      hasColumns('users', ['email_verified_at']),
      hasColumns('users', ['session_epoch']),
    ])

    const row = await db
      .prepare(
        `SELECT id, email, name, created_at${hasSessionEpoch ? ', session_epoch' : ''}
         FROM users WHERE lower(email) = ? LIMIT 1`,
      )
      .bind(email)
      .first<{
        id: string
        email: string
        name: string | null
        created_at: string
        session_epoch?: number
      }>()

    if (!row) {
      return Response.json(
        { error: '账号不存在', code: 'NOT_FOUND' },
        { status: 404, headers: NO_STORE_HEADERS },
      )
    }

    const nowIso = new Date().toISOString()
    const sessionEpoch = typeof row.session_epoch === 'number' && row.session_epoch >= 1 ? row.session_epoch : 1
    const user: SessionUser = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: isAdminEmail(row.email) ? 'admin' : 'member',
      created_at: row.created_at,
      ep: sessionEpoch,
    }
    const token = await createSessionValue(user)

    const stmts: D1PreparedStatement[] = []
    if (hasEmailVerified) {
      stmts.push(
        db
          .prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?')
          .bind(nowIso, row.id),
      )
    }
    const preparedRefresh = issueToken ? await prepareIssueRefreshToken(row.id) : null
    if (preparedRefresh) {
      stmts.push(preparedRefresh.statement)
    }
    if (stmts.length > 0) {
      try {
        await db.batch(stmts)
      } catch (batchErr) {
        // 验证码已被消费但激活失败：恢复验证码可重试状态，避免用户被迫重新发信
        await restoreConsumedAuthCode(verified.codeId)
        throw batchErr
      }
    }

    const headers = {
      ...NO_STORE_HEADERS,
      'Set-Cookie': sessionCookieHeader(token),
    }

    if (preparedRefresh) {
      return Response.json(
        {
          ok: true,
          token,
          token_type: 'Bearer',
          expires_in: SESSION_TTL_SECONDS,
          refresh_token: preparedRefresh.token,
          user: { ...user, email_verified: true },
        },
        { headers },
      )
    }

    return Response.json(
      { ok: true, user: { ...user, email_verified: true } },
      { headers },
    )
  } catch (err) {
    console.error('[auth/verify-email] Error:', err)
    return Response.json(
      { error: '邮箱验证失败，请稍后重试', code: 'INTERNAL_ERROR' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
