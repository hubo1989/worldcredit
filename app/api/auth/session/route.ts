import { readSession } from '@/lib/session'
import { getDb } from '@/lib/db'
import { hasColumns } from '@/lib/db/schema-capabilities'

export async function GET(request: Request) {
  const rawCookie = request.headers.get('Cookie') ?? ''
  const hasCookie = /(?:^|;\s*)wc_user=/.test(rawCookie)
  const user = await readSession(request)
  const wcMatch = rawCookie.match(/wc_user=([^;]*)/)
  const wcValue = wcMatch?.[1] ?? ''
  const shape = `len=${wcValue.length} hasDot=${wcValue.includes(".")} head=${wcValue.slice(0, 8)}`
  console.log(`[session] cookiePresent=${hasCookie} verified=${!!user}${user ? ` role=${user.role}` : ''} cookieCount=${(rawCookie.match(/wc_user=/g) || []).length} ${shape}`)

  if (!user) {
    return Response.json({ user: null })
  }

  const [hasEmailVerified, hasSessionEpoch, hasAiConsent] = await Promise.all([
    hasColumns('users', ['email_verified_at']),
    hasColumns('users', ['session_epoch']),
    hasColumns('users', ['ai_consent_at', 'ai_consent_revoked_at', 'ai_consent_version']),
  ])

  const cols = [
    'name',
    hasEmailVerified ? 'email_verified_at' : 'NULL AS email_verified_at',
    hasSessionEpoch ? 'session_epoch' : '1 AS session_epoch',
    hasAiConsent ? 'ai_consent_at, ai_consent_revoked_at, ai_consent_version' : 'NULL AS ai_consent_at, NULL AS ai_consent_revoked_at, NULL AS ai_consent_version',
  ].join(', ')

  const row = await getDb()
    .prepare(`SELECT ${cols} FROM users WHERE id = ?`)
    .bind(user.id)
    .first<{
      name: string | null
      email_verified_at: string | null
      session_epoch: number | null
      ai_consent_at: string | null
      ai_consent_revoked_at: string | null
      ai_consent_version: string | null
    }>()

  // 用户已注销或 session_epoch 已吊销 → 立即返回未登录态
  if (!row) {
    return Response.json({ user: null })
  }
  const dbEpoch = typeof row.session_epoch === 'number' && row.session_epoch >= 1 ? row.session_epoch : 1
  if (hasSessionEpoch && (user.ep ?? 1) !== dbEpoch) {
    return Response.json({ user: null })
  }

  user.name = row.name
  const extras: Record<string, unknown> = {}
  if (hasEmailVerified) {
    extras.email_verified = Boolean(row.email_verified_at)
  }
  if (hasAiConsent) {
    extras.ai_consent_granted = Boolean(row.ai_consent_at) && !row.ai_consent_revoked_at
    extras.ai_consent_version = row.ai_consent_version
  }

  return Response.json({
    user: Object.keys(extras).length > 0 ? { ...user, ...extras } : user,
  })
}
