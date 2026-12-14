// POST /api/auth/profile — 修改用户昵称（T2-9）。

import { getDb } from '@/lib/db'
import { requireVerifiedActiveSession } from '@/lib/auth-guard.server'
import { incrementWindowBucket } from '@/lib/auth-rate-limit'
import { NO_STORE_HEADERS } from '@/lib/no-store-headers'

/** 每用户每小时最多 30 次改昵称，防止脚本化刷写。 */
const PROFILE_LIMIT = 30
const PROFILE_WINDOW_SECONDS = 3600

/**
 * 清洗昵称：去掉控制字符与零宽字符（入库后会造成展示/搜索异常），
 * 并按码点（而非 UTF-16 单元）计数，避免 emoji 被算成 2 个字符。
 */
function sanitizeDisplayName(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '')
    .trim()
}

export async function POST(request: Request) {
  try {
    const guard = await requireVerifiedActiveSession(request, { isWrite: true })
    if (!guard.ok) return guard.response
    const session = guard.session

    const rate = await incrementWindowBucket(
      `profile:${session.id}`,
      PROFILE_WINDOW_SECONDS,
      PROFILE_LIMIT,
    )
    if (!rate.allowed) {
      return Response.json(
        { error: '操作过于频繁，请稍后再试', code: 'RATE_LIMITED', retry_after: rate.retryAfter },
        {
          status: 429,
          headers: { ...NO_STORE_HEADERS, 'Retry-After': String(rate.retryAfter) },
        },
      )
    }

    const body = (await request.json().catch(() => ({}))) as { name?: unknown }
    const cleaned = typeof body.name === 'string' ? sanitizeDisplayName(body.name) : ''
    const length = Array.from(cleaned).length
    if (length < 1 || length > 40) {
      return Response.json(
        { error: '昵称长度须在 1–40 个字符之间', code: 'VALIDATION_FAILED' },
        { status: 400, headers: NO_STORE_HEADERS },
      )
    }

    await getDb()
      .prepare('UPDATE users SET name = ? WHERE id = ?')
      .bind(cleaned, session.id)
      .run()

    return Response.json(
      { ok: true, user: { ...session, name: cleaned } },
      { headers: NO_STORE_HEADERS },
    )
  } catch (err) {
    console.error('[auth/profile] Error:', err)
    return Response.json(
      { error: '修改昵称失败，请稍后重试', code: 'INTERNAL_ERROR' },
      { status: 500, headers: NO_STORE_HEADERS },
    )
  }
}
