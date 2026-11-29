// GET /api/app-config — 公开免登录客户端运行配置与合规链接（T2-7 / T2-8 / T2-12 / T2-13）。

import { getWorkerEnv } from '@/lib/db/client'
import { getOperationalSettings } from '@/lib/system-settings.server'
import { CURRENT_AI_CONSENT_VERSION } from '@/lib/ai-consent.server'

const DEFAULT_ORIGIN = 'https://app.all-bill.com'

export async function GET() {
  const settings = await getOperationalSettings()
  const envOrigin = getWorkerEnv().APP_ORIGIN
  const origin =
    typeof envOrigin === 'string' && /^https?:\/\//.test(envOrigin.trim())
      ? envOrigin.trim().replace(/\/+$/, '')
      : DEFAULT_ORIGIN

  return Response.json(
    {
      allow_registration: settings.allow_registration,
      maintenance_mode: settings.maintenance_mode,
      min_client_version: settings.min_client_version,
      current_ai_consent_version: CURRENT_AI_CONSENT_VERSION,
      legal_urls: {
        privacy: `${origin}/privacy`,
        terms: `${origin}/terms`,
        support: `${origin}/support`,
      },
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=30',
      },
    },
  )
}
