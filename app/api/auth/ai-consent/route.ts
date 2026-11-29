// GET/POST /api/auth/ai-consent — AI 智能解析单独同意与撤回开关（T2-13）。

import { getDb } from '@/lib/db'
import { requireVerifiedActiveSession } from '@/lib/auth-guard.server'
import {
  CURRENT_AI_CONSENT_VERSION,
  getUserAiConsentState,
  hasAiConsentColumns,
} from '@/lib/ai-consent.server'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

export async function GET(request: Request) {
  const guard = await requireVerifiedActiveSession(request, { isWrite: false })
  if (!guard.ok) return guard.response
  const state = await getUserAiConsentState(getDb(), guard.session.id)
  return Response.json(state, { headers: NO_STORE_HEADERS })
}

export async function POST(request: Request) {
  try {
    const guard = await requireVerifiedActiveSession(request, { isWrite: true })
    if (!guard.ok) return guard.response
    const session = guard.session

    const body = (await request.json().catch(() => ({}))) as {
      granted?: unknown
      version?: unknown
    }
    if (typeof body.granted !== 'boolean') {
      return Response.json(
        { error: '缺少布尔值参数 granted', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    const db = getDb()
    if (!(await hasAiConsentColumns(db))) {
      return Response.json(
        { error: 'AI 同意记录表结构尚未迁移（0047）', code: 'PRECONDITION_FAILED' },
        { status: 412, headers: NO_STORE_HEADERS },
      )
    }

    const nowIso = new Date().toISOString()
    if (body.granted) {
      const version =
        typeof body.version === 'string' && body.version.trim()
          ? body.version.trim().slice(0, 64)
          : CURRENT_AI_CONSENT_VERSION
      await db
        .prepare(
          `UPDATE users
           SET ai_consent_version = ?, ai_consent_at = ?, ai_consent_revoked_at = NULL
           WHERE id = ?`,
        )
        .bind(version, nowIso, session.id)
        .run()
    } else {
      await db
        .prepare('UPDATE users SET ai_consent_revoked_at = ? WHERE id = ?')
        .bind(nowIso, session.id)
        .run()
    }

    const state = await getUserAiConsentState(db, session.id)
    return Response.json({ ok: true, ...state }, { headers: NO_STORE_HEADERS })
  } catch (err) {
    console.error('[auth/ai-consent] Error:', err)
    return Response.json(
      { error: '更新 AI 解析授权失败' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
