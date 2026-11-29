// POST /api/auth/profile — 修改用户昵称（T2-9）。

import { getDb } from '@/lib/db'
import { requireVerifiedActiveSession } from '@/lib/auth-guard.server'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

export async function POST(request: Request) {
  try {
    const guard = await requireVerifiedActiveSession(request, { isWrite: true })
    if (!guard.ok) return guard.response
    const session = guard.session

    const body = (await request.json().catch(() => ({}))) as { name?: unknown }
    const trimmed = typeof body.name === 'string' ? body.name.trim() : ''
    if (trimmed.length < 1 || trimmed.length > 40) {
      return Response.json(
        { error: '昵称长度须在 1–40 个字符之间', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    await getDb()
      .prepare('UPDATE users SET name = ? WHERE id = ?')
      .bind(trimmed, session.id)
      .run()

    return Response.json(
      { ok: true, user: { ...session, name: trimmed } },
      { headers: NO_STORE_HEADERS },
    )
  } catch (err) {
    console.error('[auth/profile] Error:', err)
    return Response.json(
      { error: '修改昵称失败，请稍后重试' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
