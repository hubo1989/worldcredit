// GET/POST /api/auth/ai-consent — AI 智能解析单独同意与撤回开关（T2-13）。

import { getDb } from '@/lib/db'
import { requireVerifiedActiveSession } from '@/lib/auth-guard.server'
import { NO_STORE_HEADERS } from '@/lib/no-store-headers'
import { RpcDomainError } from '@/lib/api/errors'
import { getUserAiConsentState, setUserAiConsent } from '@/lib/ai-consent.server'

export async function GET(request: Request) {
  try {
    const guard = await requireVerifiedActiveSession(request, { isWrite: false })
    if (!guard.ok) return guard.response
    const state = await getUserAiConsentState(getDb(), guard.session.id)
    return Response.json(state, { headers: NO_STORE_HEADERS })
  } catch (err) {
    console.error('[auth/ai-consent] GET error:', err)
    return Response.json(
      { error: '查询 AI 解析授权失败', code: 'INTERNAL_ERROR' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}

export async function POST(request: Request) {
  try {
    // isWrite=true：走统一守卫（会话纪元 / 维护模式 / 最低客户端版本 / 邮箱验证）
    const guard = await requireVerifiedActiveSession(request, { isWrite: true })
    if (!guard.ok) return guard.response

    const body = (await request.json().catch(() => ({}))) as { granted?: unknown }
    if (typeof body.granted !== 'boolean') {
      return Response.json(
        { error: '缺少布尔值参数 granted', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    // 同意版本由服务端固定写入 CURRENT_AI_CONSENT_VERSION，不接受客户端指定（审计可信）
    const state = await setUserAiConsent(getDb(), guard.session.id, body.granted)
    return Response.json(state, { headers: NO_STORE_HEADERS })
  } catch (err) {
    if (err instanceof RpcDomainError) {
      return Response.json(
        { error: err.message, code: err.code },
        { status: err.status, headers: NO_STORE_HEADERS },
      )
    }
    console.error('[auth/ai-consent] POST error:', err)
    return Response.json(
      { error: '更新 AI 解析授权失败', code: 'INTERNAL_ERROR' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
