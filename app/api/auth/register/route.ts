import { getDb, uuid } from '@/lib/db'
import { hasColumns, hasTable } from '@/lib/db/schema-capabilities'
import { pbkdf2Hash } from '@/lib/auth-crypto'
import {
  createSessionValue,
  sessionCookieHeader,
  SESSION_TTL_SECONDS,
  type SessionUser,
} from '@/lib/session'
import { isAdminEmail } from '@/lib/admin-emails'
import { prepareIssueRefreshToken } from '@/lib/refresh-tokens.server'
import { checkMaintenanceMode } from '@/lib/auth-guard.server'
import { getOperationalSettings } from '@/lib/system-settings.server'
import {
  checkIpRegisterRateLimit,
  createAuthVerificationCode,
  normalizeEmailInput,
  refundSendCodeRateLimit,
} from '@/lib/auth-codes.server'
import { isEmailSuppressed, sendTransactionalEmail } from '@/lib/email/sender.server'
import { NO_STORE_HEADERS, parseBooleanFlag, validateNewPassword } from '@/lib/password-policy'
import { AUTH_CODE_TTL_MINUTES } from '@/lib/auth-codes.server'

export async function POST(request: Request) {
  const withHeaders = (extra?: Record<string, string>) => ({
    ...NO_STORE_HEADERS,
    ...extra,
  })

  try {
    const body = (await request.json().catch(() => ({}))) as {
      email?: unknown
      password?: unknown
      name?: unknown
      issue_token?: unknown
    }
    // 严格 opt-in：只有真正的 boolean true 才签发 refresh token
    const issueToken = parseBooleanFlag(body.issue_token, false)
    const rawEmail = typeof body.email === 'string' ? body.email.trim() : ''
    const passwordCheck = validateNewPassword(body.password)
    const name = typeof body.name === 'string' ? body.name.trim() || null : null

    if (!rawEmail) {
      return Response.json(
        { error: '缺少邮箱或密码' },
        { status: 400, headers: withHeaders() }
      )
    }

    const email = normalizeEmailInput(rawEmail)
    if (!email) {
      return Response.json(
        { error: '邮箱格式不正确', code: 'VALIDATION_FAILED' },
        { status: 400, headers: withHeaders() }
      )
    }
    // 与改密 / 重置共用同一份密码策略（lib/password-policy.ts）
    if (!passwordCheck.ok) {
      return Response.json(
        { error: passwordCheck.error, code: 'VALIDATION_FAILED' },
        { status: 400, headers: withHeaders() }
      )
    }
    const password = passwordCheck.password

    const role = isAdminEmail(email) ? 'admin' : 'member'

    // T2-7: 维护模式与注册开关守卫（管理员邮箱豁免）
    const maint = await checkMaintenanceMode(role)
    if (maint) return maint

    const opSettings = await getOperationalSettings()
    if (!opSettings.allow_registration && role !== 'admin') {
      return Response.json(
        { error: '当前暂未开放新用户注册，如有疑问请联系客服支持', code: 'REGISTRATION_CLOSED' },
        { status: 403, headers: withHeaders() }
      )
    }

    const ipRate = await checkIpRegisterRateLimit(request)
    if (!ipRate.allowed) {
      return Response.json(
        { error: '注册请求过于频繁，请稍后再试', code: 'RATE_LIMITED' },
        { status: 429, headers: withHeaders({ 'Retry-After': String(ipRate.retryAfter) }) }
      )
    }

    if (await isEmailSuppressed(email)) {
      return Response.json(
        { error: '该邮箱因退信或投诉已被限制投递，请更换其他邮箱地址', code: 'EMAIL_SUPPRESSED' },
        { status: 400, headers: withHeaders() }
      )
    }

    const db = getDb()
    const existing = await db
      .prepare('SELECT id FROM users WHERE lower(email) = ? LIMIT 1')
      .bind(email)
      .first()
    if (existing) {
      return Response.json(
        { error: '该邮箱已注册' },
        { status: 409, headers: withHeaders() }
      )
    }

    const [hasEmailVerified, hasSessionEpoch, hasCodesTable] = await Promise.all([
      hasColumns('users', ['email_verified_at']),
      hasColumns('users', ['session_epoch']),
      hasTable('auth_verification_codes'),
    ])

    const hash = await pbkdf2Hash(password)
    const id = uuid()
    const createdAt = new Date().toISOString()
    const user: SessionUser = {
      id,
      email,
      name,
      role,
      created_at: createdAt,
      ...(hasSessionEpoch ? { ep: 1 } : {}),
    }
    const token = await createSessionValue(user)
    const insertUserStmt = hasEmailVerified
      ? db
          .prepare(
            'INSERT INTO users (id, email, password_hash, name, role, created_at, email_verified_at) VALUES (?, ?, ?, ?, ?, ?, NULL)'
          )
          .bind(id, email, hash, name, role, createdAt)
      : db
          .prepare(
            'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .bind(id, email, hash, name, role, createdAt)

    const preparedRefresh = issueToken ? await prepareIssueRefreshToken(id) : null
    try {
      if (preparedRefresh) {
        await db.batch([insertUserStmt, preparedRefresh.statement])
      } else {
        await insertUserStmt.run()
      }
    } catch (insertErr) {
      const msg = insertErr instanceof Error ? insertErr.message : String(insertErr)
      if (msg.includes('UNIQUE constraint failed: users.email')) {
        return Response.json(
          { error: '该邮箱已注册' },
          { status: 409, headers: withHeaders() }
        )
      }
      throw insertErr
    }

    // T2-2: 0049 迁移后生成 6 位验证码并经 D8 发信服务投递。
    // 判定口径与 auth-guard 一致：只要 email_verified_at 列存在即视为「已迁移」，
    // 新注册账号一律未验证（守卫会按未验证拒绝业务接口），不再依赖验证码表是否就绪。
    const verificationRequired = hasEmailVerified
    let deliveryFailed = false
    if (verificationRequired && hasCodesTable) {
      try {
        const issued = await createAuthVerificationCode({
          email,
          userId: id,
          purpose: 'register_verify',
          request,
        })
        const sent = await sendTransactionalEmail({
          to: email,
          userId: id,
          template: 'register_verify',
          code: issued.code,
          expiresMinutes: AUTH_CODE_TTL_MINUTES,
        })
        // 发信服务返回失败（未配置凭证 / 被抑制 / 服务商报错）时也要让前端感知，
        // 否则用户会一直等一封永远不会到的验证码
        if (!sent.ok) {
          deliveryFailed = true
          console.error('[register] Verification email dispatch failed:', sent.errorCode, sent.errorMessage)
          // 发信失败不应锁死用户：回退本次占用的验证码限流配额
          await refundSendCodeRateLimit(request, email, 'register_verify')
        }
      } catch (mailErr) {
        deliveryFailed = true
        console.error('[register] Verification email dispatch failed:', mailErr)
      }
    }

    const responseUser = verificationRequired ? { ...user, email_verified: false } : user
    const verificationPayload = verificationRequired
      ? { verification_required: true, ...(deliveryFailed ? { delivery_failed: true } : {}) }
      : {}

    if (preparedRefresh) {
      return Response.json(
        {
          token,
          token_type: 'Bearer',
          expires_in: SESSION_TTL_SECONDS,
          user: responseUser,
          refresh_token: preparedRefresh.token,
          ...verificationPayload,
        },
        {
          headers: withHeaders({
            'Set-Cookie': sessionCookieHeader(token),
          }),
        }
      )
    }

    return Response.json(
      { user: responseUser, ...verificationPayload },
      {
        headers: withHeaders({
          'Set-Cookie': sessionCookieHeader(token),
        }),
      }
    )
  } catch (err) {
    console.error('[register] Error:', err)
    return Response.json(
      { error: '注册失败' },
      { status: 500, headers: withHeaders() }
    )
  }
}
