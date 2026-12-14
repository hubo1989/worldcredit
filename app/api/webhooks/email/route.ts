// POST /api/webhooks/email — 发信服务商（Resend）投递状态/退信/投诉回执 Webhook（T2-1）。
//
// 鉴权遵循 Resend 官方约定：Svix 签名（svix-id / svix-timestamp / svix-signature），
// 签名内容为 `${svixId}.${svixTimestamp}.${rawBody}` 的 HMAC-SHA256（密钥为 whsec_ 前缀的 base64）。
// 未配置 RESEND_WEBHOOK_SECRET 时 fail-closed（503）：否则任何人都能伪造退信/投诉事件，
// 把任意地址永久写入抑制名单，直接打掉验证码 / OTP / 销户确认邮件。

import { getWorkerEnv } from '@/lib/db/client'
import { recordEmailWebhookEvent } from '@/lib/email/sender.server'

/** 允许的签名时间漂移（秒），防重放。 */
const SVIX_TOLERANCE_SECONDS = 5 * 60

function fromBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value)
    return Uint8Array.from(binary, (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/** 校验 Svix 签名；任何一步不满足都返回 false（调用方一律拒绝）。 */
async function verifySvixSignature(
  rawBody: string,
  headers: Headers,
  secret: string,
): Promise<boolean> {
  const svixId = headers.get('svix-id')?.trim()
  const svixTimestamp = headers.get('svix-timestamp')?.trim()
  const svixSignature = headers.get('svix-signature')?.trim()
  if (!svixId || !svixTimestamp || !svixSignature) return false

  const timestamp = Number(svixTimestamp)
  if (!Number.isFinite(timestamp)) return false
  const nowSec = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSec - timestamp) > SVIX_TOLERANCE_SECONDS) return false

  const keyBytes = fromBase64(secret.replace(/^whsec_/, ''))
  if (!keyBytes) return false

  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes as unknown as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const expected = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(`${svixId}.${svixTimestamp}.${rawBody}`) as unknown as ArrayBuffer,
    ),
  )

  // svix-signature 形如 "v1,<base64> v1,<base64>"（轮换期可能有多个）
  for (const part of svixSignature.split(/\s+/)) {
    const [version, signature] = part.split(',')
    if (version !== 'v1' || !signature) continue
    const provided = fromBase64(signature)
    if (provided && timingSafeEqualBytes(provided, expected)) return true
  }
  return false
}

export async function POST(request: Request) {
  const env = getWorkerEnv()
  const webhookSecret =
    (typeof env.RESEND_WEBHOOK_SECRET === 'string' && env.RESEND_WEBHOOK_SECRET.trim()) ||
    (typeof process !== 'undefined' && process.env?.RESEND_WEBHOOK_SECRET?.trim()) ||
    ''
  if (!webhookSecret) {
    // fail-closed：未配置密钥时绝不处理任何事件
    return Response.json(
      { error: 'Webhook 密钥未配置', code: 'WEBHOOK_NOT_CONFIGURED' },
      { status: 503 },
    )
  }

  const rawBody = await request.text()
  if (!(await verifySvixSignature(rawBody, request.headers, webhookSecret))) {
    return Response.json({ error: 'Webhook 签名无效', code: 'WEBHOOK_SIGNATURE_INVALID' }, { status: 401 })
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
    body = JSON.parse(rawBody) as typeof body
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
