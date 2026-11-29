// POST /api/auth/send-code — 发送一次性 6 位邮箱验证码（注册验证 / OTP 登录 / 重置密码 / 销户确认）。

import { getDb } from '@/lib/db'
import { isAdminEmail } from '@/lib/admin-emails'
import { checkMaintenanceMode, requireVerifiedActiveSession } from '@/lib/auth-guard.server'
import {
  checkAndConsumeSendCodeRateLimit,
  createAuthVerificationCode,
  normalizeEmailInput,
  VALID_AUTH_CODE_PURPOSES,
  type AuthCodePurpose,
} from '@/lib/auth-codes.server'
import { sendTransactionalEmail, type EmailTemplate } from '@/lib/email/sender.server'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

const PURPOSE_TO_TEMPLATE: Record<AuthCodePurpose, EmailTemplate> = {
  register_verify: 'register_verify',
  login_otp: 'login_otp',
  reset_password: 'reset_password',
  delete_account: 'delete_account_confirm',
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      email?: unknown
      purpose?: unknown
    }
    const purpose = typeof body.purpose === 'string' ? (body.purpose.trim() as AuthCodePurpose) : null
    if (!purpose || !VALID_AUTH_CODE_PURPOSES.has(purpose)) {
      return Response.json(
        { error: '不支持的验证码用途', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    let email: string | null = null
    let userId: string | null = null

    if (purpose === 'delete_account') {
      const guard = await requireVerifiedActiveSession(request, {
        isWrite: true,
        allowUnverified: true,
      })
      if (!guard.ok) return guard.response
      email = normalizeEmailInput(guard.session.email)
      userId = guard.session.id
    } else {
      email = normalizeEmailInput(body.email)
      if (!email) {
        return Response.json(
          { error: '请输入合法的邮箱地址', code: 'VALIDATION_FAILED' },
          { status: 400, headers: NO_STORE_HEADERS },
        )
      }
      const maint = await checkMaintenanceMode(isAdminEmail(email) ? 'admin' : 'member')
      if (maint) return maint
    }

    if (!email) {
      return Response.json(
        { error: '当前账号缺少合法邮箱地址', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    const rateCheck = await checkAndConsumeSendCodeRateLimit(request, email, purpose)
    if (!rateCheck.allowed) {
      return Response.json(
        { error: rateCheck.message, code: 'RATE_LIMITED', retry_after: rateCheck.retryAfter },
        {
          status: 429,
          headers: { ...NO_STORE_HEADERS, 'Retry-After': String(rateCheck.retryAfter) },
        },
      )
    }

    const db = getDb()
    const existing = await db
      .prepare('SELECT id FROM users WHERE lower(email) = ? LIMIT 1')
      .bind(email)
      .first<{ id: string }>()

    if (purpose === 'login_otp' || purpose === 'reset_password') {
      if (!existing) {
        // 防邮箱枚举：未注册地址不发邮件但返回同口径成功响应
        return Response.json(
          {
            ok: true,
            message: '如果该邮箱已注册，6 位验证码已发送至您的邮箱，请注意查收（10 分钟内有效）',
          },
          { headers: NO_STORE_HEADERS },
        )
      }
      userId = existing.id
    } else if (purpose === 'register_verify') {
      if (!existing) {
        return Response.json(
          { error: '该邮箱尚未注册，请先注册账号', code: 'NOT_FOUND' },
          { status: 404, headers: NO_STORE_HEADERS },
        )
      }
      userId = existing.id
    }

    const issued = await createAuthVerificationCode({
      email,
      userId,
      purpose,
      request,
    })

    const sendRes = await sendTransactionalEmail({
      to: email,
      userId,
      template: PURPOSE_TO_TEMPLATE[purpose],
      code: issued.code,
      expiresMinutes: 10,
    })

    if (sendRes.suppressed) {
      return Response.json(
        { error: sendRes.errorMessage || '该邮箱已被限制投递', code: 'EMAIL_SUPPRESSED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }
    if (!sendRes.ok) {
      return Response.json(
        {
          error: '验证码发送失败，请稍后重试',
          code: sendRes.errorCode || 'EMAIL_DELIVERY_FAILED',
        },
        { status: 502, headers: NO_STORE_HEADERS },
      )
    }

    return Response.json(
      {
        ok: true,
        expires_at: issued.expiresAt,
        message: '验证码已发送至您的邮箱，10 分钟内有效',
      },
      { headers: NO_STORE_HEADERS },
    )
  } catch (err) {
    console.error('[auth/send-code] Error:', err)
    return Response.json(
      { error: '发送验证码失败，请稍后重试' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
