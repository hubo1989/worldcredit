// lib/email/sender.server.ts — D8 事务邮件发送抽象（Resend 首选 / Cloudflare Email / 发送日志与退信抑制）。

import { getDb, getWorkerEnv } from '../db/client'
import { hasTable } from '../db/schema-capabilities'

export type EmailTemplate =
  | 'register_verify'
  | 'login_otp'
  | 'reset_password'
  | 'delete_account_confirm'
  | 'password_changed_notice'

export interface SendTransactionalEmailInput {
  to: string
  userId?: string | null
  template: EmailTemplate
  code?: string
  expiresMinutes?: number
}

export interface EmailProviderSendParams {
  from: string
  to: string
  subject: string
  text: string
  html: string
}

export interface EmailProviderResult {
  ok: boolean
  provider: string
  messageId?: string
  errorCode?: string
  errorMessage?: string
}

export interface EmailSender {
  readonly providerName: string
  send(params: EmailProviderSendParams): Promise<EmailProviderResult>
}

export interface SendTransactionalEmailResult {
  ok: boolean
  suppressed?: boolean
  provider: string
  messageId?: string
  errorCode?: string
  errorMessage?: string
}

// 发件人身份属运营配置，不做代码级兜底：EMAIL_FROM 未配置时按显式失败处理，
// 避免域名/发信身份变更时静默用旧身份发信（与凭证缺失同一 fail-fast 口径）。

const testSenderRef = globalThis as unknown as { __worldcreditTestEmailSender?: EmailSender | null }

/** 仅测试用：注入自定义发信器，验证模板、日志与退信抑制链路。 */
export function setEmailSenderForTest(sender: EmailSender | null): void {
  testSenderRef.__worldcreditTestEmailSender = sender
}

export async function sha256EmailHash(email: string): Promise<string> {
  const normalized = email.trim().toLowerCase()
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderEmailTemplate(
  template: EmailTemplate,
  opts: { code?: string; expiresMinutes?: number },
): { subject: string; text: string; html: string } {
  const code = opts.code ?? ''
  const mins = opts.expiresMinutes ?? 10

  switch (template) {
    case 'register_verify':
      return {
        subject: '【WorldCredit】请验证您的注册邮箱',
        text: `您好，欢迎注册 WorldCredit。\n\n您的邮箱验证码为：${code}\n验证码将在 ${mins} 分钟后失效，请勿向他人泄露。\n\n如非本人操作，请忽略此邮件。`,
        html: `<div style="font-family:sans-serif;line-height:1.6;color:#111"><h2>欢迎注册 WorldCredit</h2><p>您的邮箱验证码为：</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p><p>验证码将在 ${mins} 分钟后失效，请勿向他人泄露。如非本人操作，请忽略此邮件。</p></div>`,
      }
    case 'login_otp':
      return {
        subject: '【WorldCredit】登录验证码',
        text: `您好，您正在使用邮箱验证码登录 WorldCredit。\n\n您的登录验证码为：${code}\n验证码将在 ${mins} 分钟后失效，单次有效。\n\n如非本人操作，请立即忽略并检查账号安全。`,
        html: `<div style="font-family:sans-serif;line-height:1.6;color:#111"><h2>登录验证码</h2><p>您的 WorldCredit 登录验证码为：</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p><p>验证码将在 ${mins} 分钟后失效且仅可使用一次。如非本人操作，请忽略此邮件。</p></div>`,
      }
    case 'reset_password':
      return {
        subject: '【WorldCredit】重置密码验证码',
        text: `您好，您正在申请重置 WorldCredit 登录密码。\n\n您的重置验证码为：${code}\n验证码将在 ${mins} 分钟后失效。重置成功后，其他设备的登录态将自动失效。\n\n如非本人操作，请忽略此邮件。`,
        html: `<div style="font-family:sans-serif;line-height:1.6;color:#111"><h2>重置登录密码</h2><p>您的重置验证码为：</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p><p>验证码将在 ${mins} 分钟后失效。重置成功后，所有其他设备的会话将被吊销。</p></div>`,
      }
    case 'delete_account_confirm':
      return {
        subject: '【WorldCredit】删除账号安全验证码',
        text: `您好，您正在申请永久删除 WorldCredit 账号及全部个人数据。\n\n您的确认验证码为：${code}\n验证码将在 ${mins} 分钟后失效。删除账号不可撤销。\n\n如非本人操作，请立即修改密码并忽略此邮件。`,
        html: `<div style="font-family:sans-serif;line-height:1.6;color:#111"><h2>删除账号确认</h2><p>您正在申请永久删除 WorldCredit 账号，该操作不可恢复。确认验证码：</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p><p>验证码将在 ${mins} 分钟后失效。如非本人操作，请立即修改密码。</p></div>`,
      }
    case 'password_changed_notice':
      return {
        subject: '【WorldCredit】密码已修改通知',
        text: '您好，您的 WorldCredit 账号密码刚刚已成功修改，除当前设备外的其他登录会话已全部吊销。\n\n如非本人操作，请立即通过“忘记密码”重置密码。',
        html: '<div style="font-family:sans-serif;line-height:1.6;color:#111"><h2>密码已修改</h2><p>您的 WorldCredit 账号密码刚刚已成功修改，其他设备的登录态均已吊销。</p><p>如非本人操作，请立即通过“忘记密码”重新设置密码。</p></div>',
      }
  }
}

class ResendEmailSender implements EmailSender {
  readonly providerName = 'resend'
  constructor(private readonly apiKey: string) {}

  async send(params: EmailProviderSendParams): Promise<EmailProviderResult> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: params.from,
          to: [params.to],
          subject: params.subject,
          text: params.text,
          html: params.html,
        }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        id?: string
        name?: string
        message?: string
      }
      if (!res.ok) {
        return {
          ok: false,
          provider: this.providerName,
          errorCode: body.name || `HTTP_${res.status}`,
          errorMessage: body.message || `Resend HTTP ${res.status}`,
        }
      }
      return { ok: true, provider: this.providerName, messageId: body.id }
    } catch (err) {
      return {
        ok: false,
        provider: this.providerName,
        errorCode: 'NETWORK_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
      }
    } finally {
      clearTimeout(timeout)
    }
  }
}

interface CloudflareSendEmailBinding {
  send(message: { from: string; to: string; subject: string; text: string; html?: string }): Promise<{ messageId?: string } | void>
}

class CloudflareEmailSender implements EmailSender {
  readonly providerName = 'cloudflare'
  constructor(private readonly binding: CloudflareSendEmailBinding) {}

  async send(params: EmailProviderSendParams): Promise<EmailProviderResult> {
    try {
      const res = await this.binding.send(params)
      return {
        ok: true,
        provider: this.providerName,
        messageId: res && typeof res === 'object' && 'messageId' in res ? res.messageId : undefined,
      }
    } catch (err) {
      return {
        ok: false,
        provider: this.providerName,
        errorCode: 'CF_EMAIL_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
      }
    }
  }
}

class UnconfiguredEmailSender implements EmailSender {
  readonly providerName = 'unconfigured'
  async send(): Promise<EmailProviderResult> {
    return {
      ok: false,
      provider: this.providerName,
      errorCode: 'EMAIL_PROVIDER_NOT_CONFIGURED',
      errorMessage: '服务端尚未配置发信服务凭证（RESEND_API_KEY 或 SEND_EMAIL）',
    }
  }
}

function resolveEmailSender(): EmailSender {
  if (testSenderRef.__worldcreditTestEmailSender) {
    return testSenderRef.__worldcreditTestEmailSender
  }
  const env = getWorkerEnv()
  const resendKey =
    (typeof env.RESEND_API_KEY === 'string' && env.RESEND_API_KEY.trim()) ||
    (typeof process !== 'undefined' && process.env?.RESEND_API_KEY?.trim()) ||
    ''
  if (resendKey) return new ResendEmailSender(resendKey)

  const cfBinding = env.SEND_EMAIL as CloudflareSendEmailBinding | undefined
  if (cfBinding && typeof cfBinding.send === 'function') {
    return new CloudflareEmailSender(cfBinding)
  }
  return new UnconfiguredEmailSender()
}

export async function isEmailSuppressed(email: string): Promise<boolean> {
  if (!(await hasTable('email_suppressions'))) return false
  const recipientHash = await sha256EmailHash(email)
  const row = await getDb()
    .prepare('SELECT recipient_hash FROM email_suppressions WHERE recipient_hash = ? LIMIT 1')
    .bind(recipientHash)
    .first<{ recipient_hash: string }>()
  return Boolean(row)
}

export async function sendTransactionalEmail(
  input: SendTransactionalEmailInput,
): Promise<SendTransactionalEmailResult> {
  const recipient = input.to.trim().toLowerCase()
  const recipientHash = await sha256EmailHash(recipient)
  const db = getDb()

  // 1. 退信抑制名单熔断（硬退信 / 投诉地址不再重发）
  if (await isEmailSuppressed(recipient)) {
    return {
      ok: false,
      suppressed: true,
      provider: 'suppression',
      errorCode: 'EMAIL_SUPPRESSED',
      errorMessage: '该邮箱因退信或投诉已被限制投递，请更换其他邮箱地址',
    }
  }

  const env = getWorkerEnv()
  const from =
    (typeof env.EMAIL_FROM === 'string' && env.EMAIL_FROM.trim()) ||
    (typeof process !== 'undefined' && process.env?.EMAIL_FROM?.trim()) ||
    ''
  const sender = resolveEmailSender()
  // 发件人身份属运营配置，不做代码级兜底（测试替身除外）：缺失时显式失败，
  // 避免域名/发信身份变更后静默用旧身份发信。
  if (!from && !testSenderRef.__worldcreditTestEmailSender) {
    return {
      ok: false,
      provider: 'unconfigured',
      errorCode: 'EMAIL_PROVIDER_NOT_CONFIGURED',
      errorMessage: '服务端尚未配置发件人身份（EMAIL_FROM）',
    }
  }
  const rendered = renderEmailTemplate(input.template, {
    code: input.code,
    expiresMinutes: input.expiresMinutes,
  })
  const result = await sender.send({
    from,
    to: recipient,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
  })

  // 2. 写入发送审计日志（零明文邮箱，仅存 SHA-256 哈希）
  if (await hasTable('email_delivery_logs')) {
    const logId = crypto.randomUUID()
    const ts = new Date().toISOString()
    try {
      await db
        .prepare(
          `INSERT INTO email_delivery_logs
           (id, user_id, recipient_hash, template, provider, provider_message_id, status, error_code, error_message, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          logId,
          input.userId ?? null,
          recipientHash,
          input.template,
          result.provider,
          result.messageId ?? null,
          result.ok ? 'sent' : 'failed',
          result.errorCode ?? null,
          result.errorMessage ?? null,
          ts,
          ts,
        )
        .run()
    } catch (err) {
      console.error('[email] Failed to persist email_delivery_logs:', err)
    }
  }

  return {
    ok: result.ok,
    provider: result.provider,
    messageId: result.messageId,
    errorCode: result.errorCode,
    errorMessage: result.errorMessage,
  }
}

export interface EmailWebhookEvent {
  type: 'email.delivered' | 'email.bounced' | 'email.complained' | string
  provider?: string
  messageId?: string
  recipientEmail?: string
  bounceType?: 'hard' | 'soft' | string
}

/** 处理发信服务商回执/退信/投诉 Webhook：更新日志并在硬退信或投诉时写入抑制名单。 */
export async function recordEmailWebhookEvent(event: EmailWebhookEvent): Promise<{ updated: boolean; suppressed: boolean }> {
  const db = getDb()
  const nowIso = new Date().toISOString()
  const provider = event.provider || 'resend'

  let status: 'delivered' | 'bounced' | 'complained' | null = null
  let suppressReason: 'hard_bounce' | 'complaint' | null = null
  if (event.type === 'email.delivered') {
    status = 'delivered'
  } else if (event.type === 'email.bounced') {
    status = 'bounced'
    if (!event.bounceType || event.bounceType === 'hard') {
      suppressReason = 'hard_bounce'
    }
  } else if (event.type === 'email.complained') {
    status = 'complained'
    suppressReason = 'complaint'
  }

  let updated = false
  // 纵深防御：收件人只认本方投递记录里的 recipient_hash，绝不采信请求体里的裸邮箱。
  // 否则伪造（或漏配密钥）的事件能把任意地址永久拉黑，直接打掉验证码/OTP/销户确认邮件。
  let recipientHash: string | null = null

  if (status && event.messageId && (await hasTable('email_delivery_logs'))) {
    const existing = await db
      .prepare('SELECT id, recipient_hash FROM email_delivery_logs WHERE provider = ? AND provider_message_id = ? LIMIT 1')
      .bind(provider, event.messageId)
      .first<{ id: string; recipient_hash: string }>()
    if (existing) {
      recipientHash = existing.recipient_hash
      await db
        .prepare('UPDATE email_delivery_logs SET status = ?, updated_at = ? WHERE id = ?')
        .bind(status, nowIso, existing.id)
        .run()
      updated = true
    }
  }

  let suppressed = false
  if (suppressReason && updated && recipientHash && (await hasTable('email_suppressions'))) {
    await db
      .prepare(
        `INSERT INTO email_suppressions (recipient_hash, reason, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(recipient_hash) DO UPDATE SET reason = excluded.reason`,
      )
      .bind(recipientHash, suppressReason, nowIso)
      .run()
    suppressed = true
  }

  return { updated, suppressed }
}
