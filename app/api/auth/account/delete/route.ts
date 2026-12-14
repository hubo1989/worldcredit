// POST /api/auth/account/delete — 永久删除账号（重认证 + Apple/Google 吊销 + R2 & D1 全量级联清零 + 匿名审计）。

import { clearSessionCookieHeader } from '@/lib/session'
import { requireVerifiedActiveSession } from '@/lib/auth-guard.server'
import {
  executeAccountDeletion,
  type DeleteAccountCredentials,
} from '@/lib/account-deletion.server'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

export async function POST(request: Request) {
  try {
    // 允许未验证邮箱的用户也可自助删除账号
    const guard = await requireVerifiedActiveSession(request, {
      isWrite: true,
      allowUnverified: true,
    })
    if (!guard.ok) return guard.response

    const body = (await request.json().catch(() => ({}))) as DeleteAccountCredentials
    const result = await executeAccountDeletion(guard.session.id, {
      password: typeof body.password === 'string' ? body.password : undefined,
      otp_code: typeof body.otp_code === 'string' ? body.otp_code : undefined,
      apple_id_token: typeof body.apple_id_token === 'string' ? body.apple_id_token : undefined,
      apple_authorization_code:
        typeof body.apple_authorization_code === 'string' ? body.apple_authorization_code : undefined,
      apple_nonce: typeof body.apple_nonce === 'string' ? body.apple_nonce : undefined,
      google_id_token: typeof body.google_id_token === 'string' ? body.google_id_token : undefined,
      google_nonce: typeof body.google_nonce === 'string' ? body.google_nonce : undefined,
    })

    if (!result.ok) {
      return Response.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: NO_STORE_HEADERS },
      )
    }

    return Response.json(
      {
        ok: true,
        r2_objects_deleted: result.r2_objects_deleted,
        apple_revoke_status: result.apple_revoke_status,
        gmail_revoke_status: result.gmail_revoke_status,
      },
      {
        headers: {
          ...NO_STORE_HEADERS,
          'Set-Cookie': clearSessionCookieHeader(),
        },
      },
    )
  } catch (err) {
    console.error('[auth/account/delete] Error:', err)
    return Response.json(
      { error: '删除账号失败，请稍后重试' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
