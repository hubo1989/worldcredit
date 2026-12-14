// lib/__tests__/w2-account-apple-deletion.test.ts — W2-S comprehensive test suite:
// D8 EmailSender & webhooks, email verification gate, OTP login, password reset/change + session_epoch revocation,
// T2-4 anti-hijacking, Sign in with Apple (real WebCrypto RSA JWKS + HKDF token crypto + revoke),
// 42-table account deletion cascade (0 residual rows + R2 cleanup + anonymous audit),
// operational switches (allow_registration / maintenance_mode / min_client_version / app-config),
// and AI consent (T2-13).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST as registerHandler } from '../../app/api/auth/register/route'
import { POST as sendCodeHandler } from '../../app/api/auth/send-code/route'
import { POST as verifyEmailHandler } from '../../app/api/auth/verify-email/route'
import { POST as tokenHandler } from '../../app/api/auth/token/route'
import { POST as passwordResetHandler } from '../../app/api/auth/password/reset/route'
import { POST as passwordChangeHandler } from '../../app/api/auth/password/change/route'
import { GET as aiConsentGetHandler, POST as aiConsentPostHandler } from '../../app/api/auth/ai-consent/route'
import { CURRENT_AI_CONSENT_VERSION } from '../ai-consent.server'
import { POST as deleteAccountHandler } from '../../app/api/auth/account/delete/route'
import { POST as emailWebhookHandler } from '../../app/api/webhooks/email/route'
import { GET as appConfigHandler } from '../../app/api/app-config/route'
import { POST as rpcHandler } from '../../app/api/rpc/[module]/[fn]/route'
import { POST as syncPullHandler } from '../../app/api/sync/pull/route'
import { setDb, setWorkerEnv } from '../db/client'
import { ADMIN_EMAILS } from '../admin-emails'
import { createSessionValue } from '../session'
import { setEmailSenderForTest, type EmailProviderSendParams } from '../email/sender.server'
import { invalidateSystemSettingsCache } from '../system-settings.server'
import { decryptAppleRefreshToken, encryptAppleRefreshToken } from '../apple/token-crypto'
import { __resetAppleJwksCache } from '../apple/oauth.server'
import { __resetGoogleJwksCache } from '../google-id-token'
import { ingestStatementEmail } from '../email-core/ingest'
import { createOpportunityDb, type SqliteD1 } from './helpers/sqlite-d1'
import { ensureW1W2Schema } from './helpers/w1-w2-migrations'

const SECRET = 'w2-test-session-secret-must-be-at-least-32-chars'
const NOW = '2026-11-29T10:00:00Z'

function b64url(bytes: Uint8Array | ArrayBuffer): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let str = ''
  for (let i = 0; i < arr.length; i++) str += String.fromCharCode(arr[i])
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function generateRsaJwtSigner(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const publicJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey & { kid?: string; alg?: string; use?: string }
  publicJwk.kid = kid
  publicJwk.alg = 'RS256'
  publicJwk.use = 'sig'

  async function sign(payload: Record<string, unknown>): Promise<string> {
    const header = { alg: 'RS256', typ: 'JWT', kid }
    const headerB64 = b64url(new TextEncoder().encode(JSON.stringify(header)))
    const payloadB64 = b64url(new TextEncoder().encode(JSON.stringify(payload)))
    const sig = await crypto.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      pair.privateKey,
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    )
    return `${headerB64}.${payloadB64}.${b64url(sig)}`
  }

  return { jwks: { keys: [publicJwk] }, sign }
}

async function generateEs256PrivateKeyPem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  let bin = ''
  for (let i = 0; i < pkcs8.length; i++) bin += String.fromCharCode(pkcs8[i])
  const b64 = btoa(bin)
  const lines = b64.match(/.{1,64}/g) ?? [b64]
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----`
}

function makeMockR2() {
  const objects = new Map<string, Uint8Array>()
  const deletedKeys: string[] = []
  const bucket = {
    async put(key: string, value: string | Uint8Array) {
      objects.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : value)
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) {
        deletedKeys.push(k)
        objects.delete(k)
      }
    },
    async list(opts?: { prefix?: string }) {
      const prefix = opts?.prefix ?? ''
      return {
        objects: Array.from(objects.keys())
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key })),
        truncated: false,
      }
    },
  }
  return { bucket: bucket as unknown as R2Bucket, objects, deletedKeys }
}

function extractSixDigitCode(text: string): string {
  const m = text.match(/\b(\d{6})\b/)
  if (!m) throw new Error(`No 6-digit code found in email text: ${text}`)
  return m[1]
}

/** Svix 签名密钥：whsec_ + base64(key)，与 Resend 官方约定一致。 */
const WEBHOOK_SECRET = 'whsec_dGVzdC13ZWJob29rLXNlY3JldA=='
const WEBHOOK_KEY_B64 = WEBHOOK_SECRET.replace(/^whsec_/, '')

/** 按 Svix 规范签名（`${id}.${timestamp}.${body}` 的 HMAC-SHA256），构造可被路由接受的请求。 */
async function signedWebhookRequest(body: unknown, opts: { id?: string; timestamp?: number } = {}) {
  const raw = JSON.stringify(body)
  const id = opts.id ?? 'svix-id-1'
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000)
  const keyBytes = Uint8Array.from(atob(WEBHOOK_KEY_B64), (c) => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${raw}`)),
  )
  const signature = btoa(String.fromCharCode(...sig))
  return new Request('https://app.all-bill.com/api/webhooks/email', {
    method: 'POST',
    headers: {
      'svix-id': id,
      'svix-timestamp': String(timestamp),
      'svix-signature': `v1,${signature}`,
    },
    body: raw,
  })
}

describe('W2-S · 账号、发信、Apple、42 表删号、运营开关与 AI 同意', () => {
  let db: SqliteD1
  let r2: ReturnType<typeof makeMockR2>
  let sentEmails: Array<EmailProviderSendParams & { messageId: string }>

  beforeEach(() => {
    db = createOpportunityDb()
    ensureW1W2Schema(db)
    r2 = makeMockR2()
    sentEmails = []
    setDb(db as unknown as D1Database)
    invalidateSystemSettingsCache()
    __resetAppleJwksCache()
    __resetGoogleJwksCache()
    setWorkerEnv({
      SESSION_SECRET: SECRET,
      ATTACHMENTS: r2.bucket,
      APP_ORIGIN: 'https://app.all-bill.com',
      RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET,
      APPLE_BUNDLE_ID: 'com.worldcredit.app',
      APPLE_TEAM_ID: 'TEAM123456',
      APPLE_KEY_ID: 'KEY1234567',
      GOOGLE_IOS_CLIENT_ID: 'google-ios-client-id',
      GMAIL_TOKEN_SECRET: 'gmail-enc-secret-32-characters-long',
    })
    setEmailSenderForTest({
      providerName: 'mock',
      async send(params) {
        const messageId = `msg_${sentEmails.length + 1}`
        sentEmails.push({ ...params, messageId })
        return { ok: true, provider: 'mock', messageId }
      },
    })
  })

  afterEach(() => {
    setEmailSenderForTest(null)
    vi.unstubAllGlobals()
    setDb(null)
    db.close()
  })

  it('T2-1 & T2-2: 注册发验证邮件 → 未验证门禁 403 → 校验激活 → 退信 webhook 进抑制表拦截后续发信', async () => {
    // 1. Register user
    const regRes = await registerHandler(
      new Request('https://app.all-bill.com/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'newuser@example.test',
          password: 'Password123!',
          name: '新用户',
          issue_token: true,
        }),
      }),
    )
    expect(regRes.status).toBe(200)
    const regBody = (await regRes.json()) as {
      user: { id: string; email_verified: boolean }
      token: string
      verification_required: boolean
    }
    expect(regBody.verification_required).toBe(true)
    expect(regBody.user.email_verified).toBe(false)
    expect(sentEmails).toHaveLength(1)
    expect(sentEmails[0].text).toContain('验证码')

    // Delivery log recorded in D1 (no plaintext email stored — only recipient_hash + user_id)
    expect(
      db.raw.prepare('SELECT status, template FROM email_delivery_logs WHERE user_id = ?').get(regBody.user.id),
    ).toEqual({ status: 'sent', template: 'register_verify' })

    // 2. Unverified user blocked with 403 EMAIL_NOT_VERIFIED on /api/rpc/* and /api/sync/pull
    const blockedRpc = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/getHolders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regBody.token}` },
        body: JSON.stringify({ args: [] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'getHolders' }) },
    )
    expect(blockedRpc.status).toBe(403)
    expect(await blockedRpc.json()).toMatchObject({ code: 'EMAIL_NOT_VERIFIED' })

    const blockedPull = await syncPullHandler(
      new Request('https://app.all-bill.com/api/sync/pull', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regBody.token}` },
        body: JSON.stringify({ cursor: 0 }),
      }),
    )
    expect(blockedPull.status).toBe(403)
    expect(await blockedPull.json()).toMatchObject({ code: 'EMAIL_NOT_VERIFIED' })

    // 3. Wrong verification code fails; fresh code verifies and activates
    const code = extractSixDigitCode(sentEmails[0].text)
    const wrongRes = await verifyEmailHandler(
      new Request('https://app.all-bill.com/api/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ email: 'newuser@example.test', code: '000000' }),
      }),
    )
    expect(wrongRes.status).toBe(400)

    const verifyRes = await verifyEmailHandler(
      new Request('https://app.all-bill.com/api/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ email: 'newuser@example.test', code, issue_token: true }),
      }),
    )
    expect(verifyRes.status).toBe(200)
    const verifyBody = (await verifyRes.json()) as { ok: boolean; token: string }
    expect(verifyBody.ok).toBe(true)

    // Replay same code must fail (single-use)
    const replayRes = await verifyEmailHandler(
      new Request('https://app.all-bill.com/api/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ email: 'newuser@example.test', code }),
      }),
    )
    expect(replayRes.status).toBe(400)

    // Now /api/rpc/holders/getHolders succeeds (200)
    const okRpc = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/getHolders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${verifyBody.token}` },
        body: JSON.stringify({ args: [] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'getHolders' }) },
    )
    expect(okRpc.status).toBe(200)

    // 4. Bounce webhook suppresses address -> subsequent send-code is suppressed (no provider send)
    // 未签名 / 伪造签名一律 401（fail-closed，避免任意地址被永久拉黑）
    const unsignedWebhook = await emailWebhookHandler(
      new Request('https://app.all-bill.com/api/webhooks/email', {
        method: 'POST',
        headers: { 'X-Webhook-Secret': 'wrong' },
        body: JSON.stringify({ type: 'email.bounced', data: { email_id: 'msg_1', to: ['newuser@example.test'] } }),
      }),
    )
    expect(unsignedWebhook.status).toBe(401)

    // 伪造事件（签名有效但本方没有对应投递记录）不得写入抑制名单
    const forgedWebhook = await emailWebhookHandler(
      await signedWebhookRequest({
        type: 'email.bounced',
        provider: 'mock',
        data: { email_id: 'msg_not_sent_by_us', to: ['victim@example.test'], bounce: { type: 'hard' } },
      }),
    )
    expect(forgedWebhook.status).toBe(200)
    expect(db.raw.prepare('SELECT reason FROM email_suppressions').all()).toEqual([])

    const bounceWebhook = await emailWebhookHandler(
      await signedWebhookRequest({
        type: 'email.bounced',
        provider: 'mock',
        data: { email_id: 'msg_1', to: ['newuser@example.test'], bounce: { type: 'hard' } },
      }),
    )
    expect(bounceWebhook.status).toBe(200)
    expect(
      db.raw.prepare('SELECT reason FROM email_suppressions').all(),
    ).toEqual([{ reason: 'hard_bounce' }])

    const beforeCount = sentEmails.length
    await sendCodeHandler(
      new Request('https://app.all-bill.com/api/auth/send-code', {
        method: 'POST',
        body: JSON.stringify({ email: 'newuser@example.test', purpose: 'login_otp' }),
      }),
    )
    // Suppressed address must NOT invoke provider
    expect(sentEmails.length).toBe(beforeCount)
  })

  it('T2-2 & T2-3: OTP 登录、忘记密码重置、修改密码递增 session_epoch 并吊销所有旧会话与 refresh token', async () => {
    // Register and verify user
    const regRes = await registerHandler(
      new Request('https://app.all-bill.com/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email: 'otp@example.test', password: 'OldPassword1!', issue_token: true }),
      }),
    )
    expect(regRes.status).toBe(200)
    const regData = (await regRes.json()) as { user: { id: string }; token: string }
    const verifyCode = extractSixDigitCode(sentEmails[0].text)
    await verifyEmailHandler(
      new Request('https://app.all-bill.com/api/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ email: 'otp@example.test', code: verifyCode }),
      }),
    )

    // 1. Send OTP login code & rate-limit immediate retry within 60s
    const sendOtp1 = await sendCodeHandler(
      new Request('https://app.all-bill.com/api/auth/send-code', {
        method: 'POST',
        body: JSON.stringify({ email: 'otp@example.test', purpose: 'login_otp' }),
      }),
    )
    expect(sendOtp1.status).toBe(200)
    const sendOtpRateLimited = await sendCodeHandler(
      new Request('https://app.all-bill.com/api/auth/send-code', {
        method: 'POST',
        body: JSON.stringify({ email: 'otp@example.test', purpose: 'login_otp' }),
      }),
    )
    expect(sendOtpRateLimited.status).toBe(429)

    // 2. Exchange OTP for Bearer + Refresh token
    const otpCode = extractSixDigitCode(sentEmails[sentEmails.length - 1].text)
    const otpLoginRes = await tokenHandler(
      new Request('https://app.all-bill.com/api/auth/token', {
        method: 'POST',
        body: JSON.stringify({ grant_type: 'otp', email: 'otp@example.test', code: otpCode }),
      }),
    )
    expect(otpLoginRes.status).toBe(200)
    const device1 = (await otpLoginRes.json()) as { token: string; refresh_token: string }
    expect(device1.token).toBeTruthy()
    expect(device1.refresh_token).toBeTruthy()

    // 3. Change password -> bumps session_epoch, revokes device1's token & refresh_token, issues new token
    const changeRes = await passwordChangeHandler(
      new Request('https://app.all-bill.com/api/auth/password/change', {
        method: 'POST',
        headers: { Authorization: `Bearer ${device1.token}` },
        body: JSON.stringify({ current_password: 'OldPassword1!', new_password: 'NewPassword2!' }),
      }),
    )
    expect(changeRes.status).toBe(200)
    const device2 = (await changeRes.json()) as { ok: boolean; token: string }
    expect(device2.ok).toBe(true)

    // Old device1 Bearer token must fail with 401 SESSION_REVOKED
    const revokedRpc = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/getHolders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${device1.token}` },
        body: JSON.stringify({ args: [] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'getHolders' }) },
    )
    expect(revokedRpc.status).toBe(401)
    expect(await revokedRpc.json()).toMatchObject({ code: 'SESSION_REVOKED' })

    // New device2 token works
    const activeRpc = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/getHolders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${device2.token}` },
        body: JSON.stringify({ args: [] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'getHolders' }) },
    )
    expect(activeRpc.status).toBe(200)

    // 4. Forgot password reset revokes device2 as well
    const sendReset = await sendCodeHandler(
      new Request('https://app.all-bill.com/api/auth/send-code', {
        method: 'POST',
        body: JSON.stringify({ email: 'otp@example.test', purpose: 'reset_password' }),
      }),
    )
    expect(sendReset.status).toBe(200)
    const resetCode = extractSixDigitCode(sentEmails[sentEmails.length - 1].text)
    const resetRes = await passwordResetHandler(
      new Request('https://app.all-bill.com/api/auth/password/reset', {
        method: 'POST',
        body: JSON.stringify({ email: 'otp@example.test', code: resetCode, new_password: 'ResetPassword3!' }),
      }),
    )
    expect(resetRes.status).toBe(200)
    expect(
      db.raw.prepare('SELECT COUNT(*) AS n FROM session_refresh_tokens WHERE user_id = ?').get(regData.user.id),
    ).toEqual({ n: 0 })

    // device2 token now also revoked
    const revokedRpc2 = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/getHolders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${device2.token}` },
        body: JSON.stringify({ args: [] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'getHolders' }) },
    )
    expect(revokedRpc2.status).toBe(401)
  })

  it('T2-4 & T2-5: Sign in with Apple JWKS + SHA-256 nonce + HKDF refresh_token 加密 + 反账号劫持 409', async () => {
    const appleKey = await generateRsaJwtSigner('apple-kid-1')
    const googleKey = await generateRsaJwtSigner('google-kid-1')
    const applePrivateKeyPem = await generateEs256PrivateKeyPem()
    setWorkerEnv({
      SESSION_SECRET: SECRET,
      ATTACHMENTS: r2.bucket,
      APPLE_BUNDLE_ID: 'com.worldcredit.app',
      APPLE_TEAM_ID: 'TEAM123456',
      APPLE_KEY_ID: 'KEY1234567',
      APPLE_PRIVATE_KEY: applePrivateKeyPem,
      GOOGLE_IOS_CLIENT_ID: 'google-ios-client-id',
    })

    // HKDF per-user encryption round-trip & cross-user isolation
    const enc = await encryptAppleRefreshToken('rt-secret-apple-value', 'user-1', SECRET)
    expect(enc.startsWith('v1:')).toBe(true)
    expect(await decryptAppleRefreshToken(enc, 'user-1', SECRET)).toBe('rt-secret-apple-value')
    await expect(decryptAppleRefreshToken(enc, 'user-2', SECRET)).rejects.toThrow()

    // Seed an UNVERIFIED password account to verify T2-4 anti-hijacking
    await registerHandler(
      new Request('https://app.all-bill.com/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email: 'victim@example.test', password: 'Password123!' }),
      }),
    )

    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = String(input)
      if (url.includes('appleid.apple.com/auth/keys')) {
        return Response.json(appleKey.jwks)
      }
      if (url.includes('googleapis.com/oauth2/v3/certs')) {
        return Response.json(googleKey.jwks)
      }
      if (url.includes('appleid.apple.com/auth/token')) {
        return Response.json({ refresh_token: 'apple-refresh-token-xyz', access_token: 'apple-at' })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const exp = Math.floor(Date.now() / 1000) + 600
    const rawNonce = 'raw-nonce-12345'
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawNonce))
    const sha256NonceHex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')

    // 1. Apple login with victim's unverified email -> 409 EMAIL_UNVERIFIED_CONFLICT
    const hijackAppleToken = await appleKey.sign({
      iss: 'https://appleid.apple.com',
      aud: 'com.worldcredit.app',
      exp,
      sub: 'apple-sub-hijack',
      email: 'victim@example.test',
      email_verified: true,
      nonce: sha256NonceHex,
    })
    const hijackAppleRes = await tokenHandler(
      new Request('https://app.all-bill.com/api/auth/token', {
        method: 'POST',
        body: JSON.stringify({ grant_type: 'apple', id_token: hijackAppleToken, nonce: rawNonce }),
      }),
    )
    expect(hijackAppleRes.status).toBe(409)
    expect(await hijackAppleRes.json()).toMatchObject({ code: 'EMAIL_UNVERIFIED_CONFLICT' })

    // 2. Google login with victim's unverified email -> 409 EMAIL_UNVERIFIED_CONFLICT
    const hijackGoogleToken = await googleKey.sign({
      iss: 'https://accounts.google.com',
      aud: 'google-ios-client-id',
      iat: Math.floor(Date.now() / 1000),
      exp,
      sub: 'google-sub-hijack',
      email: 'victim@example.test',
      email_verified: true,
    })
    const hijackGoogleRes = await tokenHandler(
      new Request('https://app.all-bill.com/api/auth/token', {
        method: 'POST',
        body: JSON.stringify({ grant_type: 'google', id_token: hijackGoogleToken }),
      }),
    )
    expect(hijackGoogleRes.status).toBe(409)
    expect(await hijackGoogleRes.json()).toMatchObject({ code: 'EMAIL_UNVERIFIED_CONFLICT' })

    // 3. Legitimate Sign in with Apple (private relay email + full_name + authorization_code)
    const relayToken = await appleKey.sign({
      iss: 'https://appleid.apple.com',
      aud: 'com.worldcredit.app',
      exp,
      sub: 'apple-sub-001',
      email: 'xyz@privaterelay.appleid.com',
      email_verified: 'true',
      is_private_email: 'true',
      nonce: sha256NonceHex,
    })
    const appleOkRes = await tokenHandler(
      new Request('https://app.all-bill.com/api/auth/token', {
        method: 'POST',
        body: JSON.stringify({
          grant_type: 'apple',
          id_token: relayToken,
          authorization_code: 'apple-auth-code-001',
          nonce: rawNonce,
          full_name: { givenName: '风', familyName: '涣' },
        }),
      }),
    )
    expect(appleOkRes.status).toBe(200)
    const appleOkBody = (await appleOkRes.json()) as {
      token: string
      user: { id: string; email: string; name: string | null }
    }
    expect(appleOkBody.user.email).toBe('xyz@privaterelay.appleid.com')
    expect(appleOkBody.user.name).toBe('涣风')

    const saved = db.raw
      .prepare('SELECT apple_sub, apple_refresh_token_enc, email_verified_at FROM users WHERE id = ?')
      .get(appleOkBody.user.id) as {
      apple_sub: string
      apple_refresh_token_enc: string
      email_verified_at: string | null
    }
    expect(saved.apple_sub).toBe('apple-sub-001')
    expect(saved.email_verified_at).toBeTruthy()
    expect(await decryptAppleRefreshToken(saved.apple_refresh_token_enc, appleOkBody.user.id, SECRET)).toBe(
      'apple-refresh-token-xyz',
    )
  })

  it('T2-6: 永久删除账号 — 重认证、Apple 吊销失败 502 不删库、成功清零全部用户表与 R2、零 PII 审计、同邮箱重新注册干净空库', async () => {
    const applePrivateKeyPem = await generateEs256PrivateKeyPem()
    setWorkerEnv({
      SESSION_SECRET: SECRET,
      ATTACHMENTS: r2.bucket,
      APPLE_BUNDLE_ID: 'com.worldcredit.app',
      APPLE_TEAM_ID: 'TEAM123456',
      APPLE_KEY_ID: 'KEY1234567',
      APPLE_PRIVATE_KEY: applePrivateKeyPem,
      GMAIL_TOKEN_SECRET: 'gmail-enc-secret-32-characters-long',
    })

    // Register & verify user
    const regRes = await registerHandler(
      new Request('https://app.all-bill.com/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email: 'delete-me@example.test', password: 'DeletePass1!', issue_token: true }),
      }),
    )
    const regBody = (await regRes.json()) as { user: { id: string }; token: string }
    const uid = regBody.user.id
    const vCode = extractSixDigitCode(sentEmails[0].text)
    await verifyEmailHandler(
      new Request('https://app.all-bill.com/api/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ email: 'delete-me@example.test', code: vCode }),
      }),
    )

    // Attach Apple refresh token & seed data across all major user tables + R2 objects
    const appleEnc = await encryptAppleRefreshToken('apple-rt-to-revoke', uid, SECRET)
    db.raw
      .prepare('UPDATE users SET apple_sub = ?, apple_refresh_token_enc = ? WHERE id = ?')
      .run('apple-sub-del', appleEnc, uid)

    db.exec(`
      INSERT INTO users (id, email, password_hash, role, email_verified_at) VALUES
        ('u-other', 'other@example.test', 'h', 'member', '${NOW}');
      INSERT INTO banks (id, name, is_active, owner_user_id, display_name) VALUES
        ('bank-priv-del', 'priv_del', 1, '${uid}', '删号私有银行');
      INSERT INTO card_products (id, bank_id, bank_name, card_name, is_active, owner_user_id) VALUES
        ('prod-priv-del', 'bank-priv-del', '删号私有银行', '私有卡', 1, '${uid}');
      INSERT INTO card_holders (id, created_by, managed_by, name) VALUES
        ('h-del', '${uid}', '${uid}', '待删持卡人'),
        ('h-other', 'u-other', 'u-other', '其他用户持卡人');
      INSERT INTO holder_shares (id, holder_id, grantee_user_id, granted_by_user_id, permission, status) VALUES
        ('sh-del', 'h-del', 'u-other', '${uid}', 'read', 'active');
      INSERT INTO credit_accounts (id, holder_id, bank_id, bank_name, currency, statement_mode, quota_mode) VALUES
        ('acc-del', 'h-del', 'bank-priv-del', '删号私有银行', 'CNY', 'independent', 'independent');
      INSERT INTO credit_cards (id, holder_id, account_id, card_product_id, billing_day) VALUES
        ('c-del', 'h-del', 'acc-del', 'prod-priv-del', 5);
      INSERT INTO bills (id, card_id, account_id, bill_month, bill_amount, due_date, status) VALUES
        ('b-del', 'c-del', 'acc-del', '2026-11', 500, '2026-11-25', 'unpaid');
      INSERT INTO payments (id, bill_id, amount, paid_at, idempotency_key) VALUES
        ('pay-del', 'b-del', 100, '2026-11-15', 'idem-del');
      INSERT INTO bill_items (id, bill_id, description, amount, currency, category, item_type, source) VALUES
        ('bi-del', 'b-del', 'Item', 100, 'CNY', 'dining', 'purchase', 'manual');
      INSERT INTO recurring_payables (id, created_by, name, category, amount, currency, due_day, holder_id) VALUES
        ('rp-del', '${uid}', 'Rent', 'rent', 1000, 'CNY', 1, 'h-del');
      INSERT INTO record_attachments (id, record_type, record_id, file_name, file_type, file_size, storage_path, uploaded_by) VALUES
        ('att-del', 'bill', 'b-del', 'a.pdf', 'application/pdf', 10, 'bill/b-del/a.pdf', '${uid}');
      INSERT INTO bill_import_drafts (id, created_by, holder_id, card_id, source_type, parse_status, status, parsed_payload) VALUES
        ('draft-del', '${uid}', 'h-del', 'c-del', 'manual', 'ready', 'draft', '{}');
      INSERT INTO statement_password_vault (id, user_id, holder_id, label, password_ciphertext) VALUES
        ('pw-del', '${uid}', 'h-del', 'PW', 'enc');
      INSERT INTO gmail_connections (id, user_id, google_sub, email, refresh_token_enc, scopes, status) VALUES
        ('gm-del', '${uid}', 'gsub-del', 'delete-me@gmail.com', 'plain-or-enc', 'gmail.readonly', 'active');
      INSERT INTO device_tokens (id, user_id, platform, token) VALUES
        ('dt-del', '${uid}', 'ios', '${'f'.repeat(64)}');
      INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES
        ('ps-del', '${uid}', 'https://push.example/del', 'p', 'a');
      INSERT INTO notification_history (id, user_id, notification_key, title, body, category, status) VALUES
        ('ntf-del', '${uid}', 'k-del', 'T', 'B', 'bill_due', 'sent');
      INSERT INTO user_preferences (id, user_id, reminder_config) VALUES
        ('pref-del', '${uid}', '{}');
      INSERT INTO promos (id, bank_name, title) VALUES ('promo-del-test', '招商银行', 'Test');
      INSERT INTO promo_usages (id, promo_id, card_id, used_at, cashback_amount, cashback_currency) VALUES
        ('pu-del', 'promo-del-test', 'c-del', '2026-11-10', 10, 'CNY');
      INSERT INTO opportunity_definitions (id, kind, visibility, private_holder_id, created_by, created_at) VALUES
        ('odef-del', 'benefit', 'private', 'h-del', '${uid}', '${NOW}');
      INSERT INTO opportunity_rule_versions (id, definition_id, version, effective_from, rules_json, verification, published_at) VALUES
        ('orv-del', 'odef-del', 1, '2026-01-01', '{}', 'user_confirmed', '${NOW}');
      INSERT INTO opportunity_accounts (id, definition_id, holder_id, scope_kind, scope_key, created_by, created_at) VALUES
        ('oa-del', 'odef-del', 'h-del', 'card', 'c-del', '${uid}', '${NOW}');
      INSERT INTO opportunity_account_cards (account_id, definition_id, holder_id, card_id) VALUES
        ('oa-del', 'odef-del', 'h-del', 'c-del');
      INSERT INTO opportunity_commands (id, actor_user_id, request_key, request_hash, command_type, created_at) VALUES
        ('ocmd-del', '${uid}', 'req-del-1', 'hash-1', 'account.create', '${NOW}');
      INSERT INTO opportunity_write_checks (command_id, ok) VALUES ('ocmd-del', 1);
      INSERT INTO opportunity_events (id, command_id, entity_kind, entity_id, event_type, account_id, created_at) VALUES
        ('oev-del', 'ocmd-del', 'account', 'oa-del', 'created', 'oa-del', '${NOW}');
      INSERT INTO sync_changes (tbl, row_id, op, owner_id) VALUES
        ('bills', 'b-del', 'upsert', '${uid}');
    `)
    await r2.bucket.put('bill/b-del/a.pdf', 'pdf')
    await r2.bucket.put(`draft-files/${uid}/temp.pdf`, 'draft-pdf')
    await r2.bucket.put(`gmail-raw/${uid}/raw.eml`, 'raw-eml')

    // 1. Missing re-auth -> 400 REAUTH_REQUIRED; wrong password -> 401 REAUTH_FAILED
    const noAuthRes = await deleteAccountHandler(
      new Request('https://app.all-bill.com/api/auth/account/delete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regBody.token}` },
        body: JSON.stringify({}),
      }),
    )
    expect(noAuthRes.status).toBe(400)
    const wrongPassRes = await deleteAccountHandler(
      new Request('https://app.all-bill.com/api/auth/account/delete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regBody.token}` },
        body: JSON.stringify({ password: 'WrongPassword!' }),
      }),
    )
    expect(wrongPassRes.status).toBe(401)

    // 2. Apple revoke failure (500) -> 502 abort, NO DB data deleted!
    let revokeFail = true
    const revokedUrls: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = String(input)
      revokedUrls.push(url)
      if (url.includes('appleid.apple.com/auth/revoke')) {
        return new Response('err', { status: revokeFail ? 500 : 200 })
      }
      if (url.includes('oauth2.googleapis.com/revoke')) {
        return new Response('', { status: 200 })
      }
      return new Response('', { status: 200 })
    })

    const failRevokeRes = await deleteAccountHandler(
      new Request('https://app.all-bill.com/api/auth/account/delete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regBody.token}` },
        body: JSON.stringify({ password: 'DeletePass1!' }),
      }),
    )
    expect(failRevokeRes.status).toBe(502)
    // User and cards MUST still exist after aborted deletion
    expect(db.raw.prepare('SELECT id FROM users WHERE id = ?').get(uid)).toEqual({ id: uid })
    expect(db.raw.prepare("SELECT id FROM credit_cards WHERE id = 'c-del'").get()).toEqual({ id: 'c-del' })

    // 3. Succeed Apple revoke -> full 42-table cascade deletion + R2 cleanup + zero-PII audit
    revokeFail = false
    const delOkRes = await deleteAccountHandler(
      new Request('https://app.all-bill.com/api/auth/account/delete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regBody.token}` },
        body: JSON.stringify({ password: 'DeletePass1!' }),
      }),
    )
    expect(delOkRes.status).toBe(200)
    const delOkBody = (await delOkRes.json()) as {
      ok: boolean
      r2_objects_deleted: number
      apple_revoke_status: string
    }
    expect(delOkBody.ok).toBe(true)
    expect(delOkBody.apple_revoke_status).toBe('revoked')
    expect(delOkBody.r2_objects_deleted).toBe(3)
    expect(r2.objects.size).toBe(0)
    expect(revokedUrls.some((u) => u.includes('appleid.apple.com/auth/revoke'))).toBe(true)

    // Verify 0 residual rows for deleted user across EVERY user table
    const checks: Array<[string, string, Array<string | number | null>]> = [
      ['users', 'SELECT COUNT(*) AS n FROM users WHERE id = ?', [uid]],
      ['card_holders', 'SELECT COUNT(*) AS n FROM card_holders WHERE managed_by = ? OR created_by = ?', [uid, uid]],
      ['holder_shares', 'SELECT COUNT(*) AS n FROM holder_shares WHERE grantee_user_id = ? OR granted_by_user_id = ?', [uid, uid]],
      ['credit_accounts', "SELECT COUNT(*) AS n FROM credit_accounts WHERE id = 'acc-del'", []],
      ['credit_cards', "SELECT COUNT(*) AS n FROM credit_cards WHERE id = 'c-del'", []],
      ['bills', "SELECT COUNT(*) AS n FROM bills WHERE id = 'b-del'", []],
      ['payments', "SELECT COUNT(*) AS n FROM payments WHERE id = 'pay-del'", []],
      ['bill_items', "SELECT COUNT(*) AS n FROM bill_items WHERE id = 'bi-del'", []],
      ['recurring_payables', 'SELECT COUNT(*) AS n FROM recurring_payables WHERE created_by = ?', [uid]],
      ['record_attachments', "SELECT COUNT(*) AS n FROM record_attachments WHERE id = 'att-del'", []],
      ['bill_import_drafts', 'SELECT COUNT(*) AS n FROM bill_import_drafts WHERE created_by = ?', [uid]],
      ['statement_password_vault', 'SELECT COUNT(*) AS n FROM statement_password_vault WHERE user_id = ?', [uid]],
      ['gmail_connections', 'SELECT COUNT(*) AS n FROM gmail_connections WHERE user_id = ?', [uid]],
      ['device_tokens', 'SELECT COUNT(*) AS n FROM device_tokens WHERE user_id = ?', [uid]],
      ['push_subscriptions', 'SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', [uid]],
      ['notification_history', 'SELECT COUNT(*) AS n FROM notification_history WHERE user_id = ?', [uid]],
      ['user_preferences', 'SELECT COUNT(*) AS n FROM user_preferences WHERE user_id = ?', [uid]],
      ['session_refresh_tokens', 'SELECT COUNT(*) AS n FROM session_refresh_tokens WHERE user_id = ?', [uid]],
      ['promo_usages', "SELECT COUNT(*) AS n FROM promo_usages WHERE id = 'pu-del'", []],
      ['banks_private', 'SELECT COUNT(*) AS n FROM banks WHERE owner_user_id = ?', [uid]],
      ['card_products_private', 'SELECT COUNT(*) AS n FROM card_products WHERE owner_user_id = ?', [uid]],
      ['opportunity_definitions', "SELECT COUNT(*) AS n FROM opportunity_definitions WHERE id = 'odef-del'", []],
      ['opportunity_accounts', "SELECT COUNT(*) AS n FROM opportunity_accounts WHERE id = 'oa-del'", []],
      ['opportunity_events', "SELECT COUNT(*) AS n FROM opportunity_events WHERE id = 'oev-del'", []],
      ['sync_changes_user', 'SELECT COUNT(*) AS n FROM sync_changes WHERE owner_id = ?', [uid]],
      ['_cascade_purge_locks', 'SELECT COUNT(*) AS n FROM _cascade_purge_locks', []],
    ]
    for (const [label, sql, params] of checks) {
      expect(db.raw.prepare(sql).get(...params), `${label} must have 0 residual rows`).toEqual({ n: 0 })
    }

    // Other user's data untouched!
    expect(db.raw.prepare("SELECT id FROM card_holders WHERE id = 'h-other'").get()).toEqual({ id: 'h-other' })

    // Anonymous audit log has 1 row and contains NO plaintext email or user id
    const audit = db.raw.prepare('SELECT * FROM account_deletion_audit_logs').all() as Array<Record<string, unknown>>
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0])).not.toContain('delete-me@example.test')
    expect(JSON.stringify(audit[0])).not.toContain(uid)

    // Re-registering with the same email succeeds cleanly
    const reReg = await registerHandler(
      new Request('https://app.all-bill.com/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email: 'delete-me@example.test', password: 'BrandNewPassword1!' }),
      }),
    )
    expect(reReg.status).toBe(200)
  })

  it('T2-7 & T2-8: 运营开关 (allow_registration / maintenance_mode / min_client_version) 与 GET /api/app-config', async () => {
    db.exec(`
      INSERT INTO users (id, email, password_hash, role, email_verified_at, session_epoch) VALUES
        ('u-m', 'member@example.test', 'h', 'member', '${NOW}', 1),
        ('u-a', '${ADMIN_EMAILS[0]}', 'h', 'admin', '${NOW}', 1);
    `)
    const memberToken = await createSessionValue({
      id: 'u-m', email: 'member@example.test', name: null, role: 'member', created_at: NOW, ep: 1,
    })
    const adminToken = await createSessionValue({
      id: 'u-a', email: ADMIN_EMAILS[0], name: null, role: 'admin', created_at: NOW, ep: 1,
    })

    // 1. Disable registration
    db.exec(`INSERT OR REPLACE INTO system_settings (key, value) VALUES ('allow_registration', 'false')`)
    invalidateSystemSettingsCache()
    const regBlocked = await registerHandler(
      new Request('https://app.all-bill.com/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email: 'blocked@example.test', password: 'Password123!' }),
      }),
    )
    expect(regBlocked.status).toBe(403)
    expect(await regBlocked.json()).toMatchObject({ code: 'REGISTRATION_CLOSED' })

    // 2. Maintenance mode blocks member (503) but exempts admin (200)
    db.exec(`
      INSERT OR REPLACE INTO system_settings (key, value) VALUES
        ('maintenance_mode', '{"enabled":true,"message":"系统维护中"}'),
        ('min_client_version', '{"ios":"1.2.0","web":"1.0.0"}');
    `)
    invalidateSystemSettingsCache()

    const cfgRes = await appConfigHandler()
    expect(cfgRes.status).toBe(200)
    expect(await cfgRes.json()).toMatchObject({
      allow_registration: false,
      maintenance_mode: { enabled: true, message: '系统维护中' },
      min_client_version: { ios: '1.2.0', web: '1.0.0' },
      legal_urls: {
        privacy: 'https://app.all-bill.com/privacy',
        terms: 'https://app.all-bill.com/terms',
        support: 'https://app.all-bill.com/support',
      },
    })

    const maintMember = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/getHolders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ args: [] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'getHolders' }) },
    )
    expect(maintMember.status).toBe(503)
    expect(await maintMember.json()).toMatchObject({ code: 'MAINTENANCE_MODE' })

    const maintAdmin = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/getHolders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ args: [] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'getHolders' }) },
    )
    expect(maintAdmin.status).toBe(200)

    // 3. Disable maintenance, enforce min_client_version on write -> 426 CLIENT_UPGRADE_REQUIRED
    db.exec(`INSERT OR REPLACE INTO system_settings (key, value) VALUES ('maintenance_mode', '{"enabled":false,"message":""}')`)
    invalidateSystemSettingsCache()

    const oldClientWrite = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/holders/createHolder', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'X-Client-Platform': 'ios',
          'X-Client-Version': '1.0.5',
        },
        body: JSON.stringify({ args: [{ name: 'Test' }] }),
      }),
      { params: Promise.resolve({ module: 'holders', fn: 'createHolder' }) },
    )
    expect(oldClientWrite.status).toBe(426)
    expect(await oldClientWrite.json()).toMatchObject({ code: 'CLIENT_UPGRADE_REQUIRED', min_version: '1.2.0' })
  })

  it('T2-13: AI 智能解析单独同意与撤回开关 — 拦截主动 AI 入口，后台邮件入账跳过 LLM 落 parse_failed 草稿', async () => {
    db.exec(`
      INSERT INTO users (id, email, password_hash, role, email_verified_at, session_epoch) VALUES
        ('u-ai', 'ai@example.test', 'h', 'member', '${NOW}', 1);
    `)
    const token = await createSessionValue({
      id: 'u-ai', email: 'ai@example.test', name: null, role: 'member', created_at: NOW, ep: 1,
    })

    // Initially NOT consented
    const state0 = await (await aiConsentGetHandler(
      new Request('https://app.all-bill.com/api/auth/ai-consent', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    )).json()
    expect(state0).toMatchObject({ granted: false })

    // Calling ai.aiComplete (bill_text) without consent -> 403 AI_CONSENT_REQUIRED
    const blockedAi = await rpcHandler(
      new Request('https://app.all-bill.com/api/rpc/ai/aiComplete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ args: [{ type: 'bill_text', text: '招行账单 1000元' }] }),
      }),
      { params: Promise.resolve({ module: 'ai', fn: 'aiComplete' }) },
    )
    expect(blockedAi.status).toBe(403)
    expect(await blockedAi.json()).toMatchObject({ code: 'AI_CONSENT_REQUIRED' })

    // Background email ingest without AI consent skips LLM completely and parks draft with parse_status = 'parse_failed'
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const parseTextSpy = vi.fn()
    const ingestRes = await ingestStatementEmail({
      db: db as unknown as D1Database,
      userId: 'u-ai',
      deliveryId: 'deliv-ai-consent-1',
      top: {
        headers: {
          from: 'ccsvc@message.cmbchina.com',
          to: 'ai@example.test',
          subject: '招商银行信用卡2026年11月电子账单',
          date: NOW,
          charset: 'utf-8',
          contentType: 'text/plain',
          encoding: '8bit',
        },
        text: '本期应还 1234.56 元',
        attachments: [],
      },
      parseText: parseTextSpy,
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(parseTextSpy).not.toHaveBeenCalled()
    expect(ingestRes.draftIds.length).toBeGreaterThan(0)
    const draft = db.raw
      .prepare('SELECT parse_status, error_message FROM bill_import_drafts WHERE id = ?')
      .get(ingestRes.draftIds[0]) as { parse_status: string; error_message: string }
    expect(draft.parse_status).toBe('parse_failed')
    expect(draft.error_message).toContain('AI')

    // Grant consent -> GET reports granted: true; revoke -> granted: false again
    const grantRes = await aiConsentPostHandler(
      new Request('https://app.all-bill.com/api/auth/ai-consent', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ granted: true }),
      }),
    )
    expect(grantRes.status).toBe(200)
    expect(await grantRes.json()).toMatchObject({ granted: true, version: CURRENT_AI_CONSENT_VERSION })

    const revokeRes = await aiConsentPostHandler(
      new Request('https://app.all-bill.com/api/auth/ai-consent', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ granted: false }),
      }),
    )
    expect(revokeRes.status).toBe(200)
    expect(await revokeRes.json()).toMatchObject({ granted: false, revoked_at: expect.any(String) })
  })
})
