// POST /api/webhooks/email — 发信服务商（Resend）投递状态/退信/投诉回执 Webhook（T2-1）。

import { getWorkerEnv } from '@/lib/db/client'
import { recordEmailWebhookEvent } from '@/lib/email/sender.server'

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export async function POST(request: Request) {
  const env = getWorkerEnv()
  const webhookSecret =
    (typeof env.RESEND_WEBHOOK_SECRET === 'string' && env.RESEND_WEBHOOK_SECRET.trim()) ||
    (typeof process !== 'undefined' && process.env?.RESEND_WEBHOOK_SECRET?.trim()) ||
    ''

  if (webhookSecret) {
    const provided =
      request.headers.get('X-Webhook-Secret')?.trim() ||
      request.headers.get('Authorization')?.replace(/^\s*bearer\s+/i, '').trim() ||
      ''
    if (!provided || !timingSafeEqualStr(provided, webhookSecret)) {
      return Response.json({ error: 'Webhook 签名无效' }, { status: 401 })
    }
  }

  let body: {
    type?: string
    provider?: string
    data?: {
      email_id?: string
      to?: string[] | string
      bounce?: { type?: string }
    }
  }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return Response.json({ error: '非法 JSON 请求体' }, { status: 400 })
  }

  if (!body || typeof body.type !== 'string') {
    return Response.json({ error: '缺少事件类型' }, { status: 400 })
  }

  const rawTo = body.data?.to
  const recipientEmail = Array.isArray(rawTo)
    ? typeof rawTo[0] === 'string'
      ? rawTo[0]
      : undefined
    : typeof rawTo === 'string'
      ? rawTo
      : undefined

  const result = await recordEmailWebhookEvent({
    type: body.type,
    provider: body.provider || 'resend',
    messageId: body.data?.email_id,
    recipientEmail,
    bounceType: body.data?.bounce?.type,
  })

  return Response.json({ ok: true, ...result })
}
