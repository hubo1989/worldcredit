// lib/__tests__/w5-apns-silent-env.test.ts — W5 (T5-1 & T5-3) tests:
// 1. D6 (T5-1): Daily cron sends ONLY silent APNs sync wakes (isSilent: true, no alert/sound/badge)
//    to registered iOS devices while preserving visible Web Push alerts.
// 2. T5-3: devices.registerDeviceToken persists per-device `apns_environment` ('development' | 'production'),
//    rejects invalid values, and broadcastApnsToUser routes sandbox & production devices of the SAME user
//    to `api.sandbox.push.apple.com` and `api.push.apple.com` respectively.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchRpc } from '../api/rpc-dispatch'
import { broadcastApnsToUser } from '../apns-broadcast'
import { handleScheduled } from '../../worker/cron'
import { setDb } from '../db/client'
import type { SessionUser } from '../session'
import { createOpportunityDb, type SqliteD1 } from './helpers/sqlite-d1'
import { ensureW1W2Schema } from './helpers/w1-w2-migrations'

const { sendWebPush } = vi.hoisted(() => ({ sendWebPush: vi.fn() }))
vi.mock('web-push', () => ({
  default: { sendNotification: sendWebPush, setVapidDetails: vi.fn() },
}))

async function generateEs256Pem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  let bin = ''
  for (let i = 0; i < pkcs8.length; i++) bin += String.fromCharCode(pkcs8[i])
  const b64 = btoa(bin)
  return `-----BEGIN PRIVATE KEY-----\n${(b64.match(/.{1,64}/g) ?? [b64]).join('\n')}\n-----END PRIVATE KEY-----`
}

const USER: SessionUser = {
  id: 'u-w5',
  email: 'w5@example.test',
  name: 'W5 User',
  role: 'member',
  created_at: '2026-11-29T00:00:00Z',
}

describe('W5 · T5-1 静默同步推送与 T5-3 按设备 APNs 环境精准路由', () => {
  let db: SqliteD1
  let d1: D1Database

  beforeEach(() => {
    db = createOpportunityDb()
    ensureW1W2Schema(db)
    d1 = db as unknown as D1Database
    setDb(d1)
    sendWebPush.mockReset().mockResolvedValue({ statusCode: 201 })
    db.exec(`
      INSERT INTO users (id, email, password_hash, role, email_verified_at) VALUES
        ('${USER.id}', '${USER.email}', 'hash', 'member', '2026-11-29T00:00:00Z');
    `)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    setDb(null)
    db.close()
  })

  it('T5-3: devices.registerDeviceToken 持久化 apns_environment 并校验非法值，broadcastApnsToUser 同用户双设备分流 sandbox/production', async () => {
    const devToken = 'a'.repeat(64)
    const prodToken = 'b'.repeat(64)

    // Register development device & production device via RPC
    const regDev = await dispatchRpc(
      'devices',
      'registerToken',
      [{ platform: 'ios', token: devToken, appVersion: '1.0.0', apnsEnvironment: 'development' }],
      USER,
    )
    expect(regDev.status).toBe(200)

    const regProd = await dispatchRpc(
      'devices',
      'registerToken',
      [{ platform: 'ios', token: prodToken, appVersion: '1.0.0', apns_environment: 'production' }],
      USER,
    )
    expect(regProd.status).toBe(200)

    // Invalid apns_environment -> 400 VALIDATION_FAILED
    const badEnv = await dispatchRpc(
      'devices',
      'registerToken',
      [{ platform: 'ios', token: 'c'.repeat(64), apnsEnvironment: 'staging' }],
      USER,
    )
    expect(badEnv.status).toBe(400)
    expect(badEnv.code).toBe('VALIDATION_FAILED')

    const rows = db.raw
      .prepare('SELECT token, apns_environment FROM device_tokens WHERE user_id = ? ORDER BY token')
      .all(USER.id)
    expect(rows).toEqual([
      { token: devToken, apns_environment: 'development' },
      { token: prodToken, apns_environment: 'production' },
    ])

    // Broadcast to user: verify real APNs HTTP URLs route dev -> api.sandbox.push.apple.com and prod -> api.push.apple.com
    const pem = await generateEs256Pem()
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {}
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>
      for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = v
      calls.push({
        url: String(input),
        headers,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response('', { status: 200, headers: { 'apns-id': 'ok' } })
    })

    const res = await broadcastApnsToUser(
      d1,
      USER.id,
      { isSilent: true, customData: { type: 'sync' } },
      { keyP8: pem, keyId: 'KEY1234567', teamId: 'TEAM123456', isProduction: true },
    )
    expect(res.total).toBe(2)
    expect(res.sent).toBe(2)

    const devCall = calls.find((c) => c.url.endsWith(`/3/device/${devToken}`))
    const prodCall = calls.find((c) => c.url.endsWith(`/3/device/${prodToken}`))
    expect(devCall?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${devToken}`)
    expect(prodCall?.url).toBe(`https://api.push.apple.com/3/device/${prodToken}`)
    expect(devCall?.headers['apns-push-type']).toBe('background')
    expect(prodCall?.headers['apns-push-type']).toBe('background')
    expect(devCall?.body).toMatchObject({ aps: { 'content-available': 1 }, type: 'sync' })
    expect((devCall?.body.aps as Record<string, unknown>).alert).toBeUndefined()
  })

  it('T5-1 (D6): worker/cron.ts 对 iOS 设备仅发送静默同步（无 alert/sound/badge），同时保留 Web Push 可见提醒', async () => {
    const today = '2026-11-25'
    const dueDate = '2026-11-28'
    db.exec(`
      INSERT INTO banks (id, name) VALUES ('b-w5', '招商银行');
      INSERT INTO card_products (id, bank_id, bank_name, card_name, currency, payment_due_type, payment_due_value)
        VALUES ('cp-w5', 'b-w5', '招商银行', '经典白', 'CNY', 'after_billing', 20);
      INSERT INTO card_holders (id, created_by, managed_by, name)
        VALUES ('h-w5', '${USER.id}', '${USER.id}', 'W5 持卡人');
      INSERT INTO credit_cards (id, holder_id, card_product_id, billing_day, card_number_last4, status)
        VALUES ('c-w5', 'h-w5', 'cp-w5', 1, '8888', 'active');
      INSERT INTO bills (id, card_id, bill_month, bill_amount, due_date, status)
        VALUES ('bill-w5', 'c-w5', '2026-11', 2500, '${dueDate}', 'unpaid');
      INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
        VALUES ('web-w5', '${USER.id}', 'https://webpush.example/w5', 'p', 'a');
      INSERT INTO device_tokens (id, user_id, platform, token, apns_environment)
        VALUES ('ios-w5', '${USER.id}', 'ios', '${'d'.repeat(64)}', 'development');
    `)

    const pem = await generateEs256Pem()
    const apnsCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {}
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>
      for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = v
      apnsCalls.push({
        url: String(input),
        headers,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response('', { status: 200 })
    })

    const event = { cron: '0 * * * *', scheduledTime: Date.parse(`${today}T01:00:00Z`) } as ScheduledEvent
    await handleScheduled(
      event,
      {
        DB: d1,
        VAPID_PUBLIC_KEY: 'pub',
        VAPID_PRIVATE_KEY: 'priv',
        APNS_KEY_P8: pem,
        APNS_KEY_ID: 'KEY1234567',
        APNS_TEAM_ID: 'TEAM123456',
        APNS_ENVIRONMENT: 'production',
      },
      {} as ExecutionContext,
    )

    // Web Push still delivers visible alert
    expect(sendWebPush).toHaveBeenCalledTimes(1)
    const webPayload = JSON.parse(String(sendWebPush.mock.calls[0][1])) as { title: string; body: string }
    expect(webPayload.title).toBeTruthy()
    expect(webPayload.body).toBeTruthy()

    // iOS APNs receives ONLY silent background sync routed to sandbox per device apns_environment
    expect(apnsCalls).toHaveLength(1)
    expect(apnsCalls[0].url).toBe(`https://api.sandbox.push.apple.com/3/device/${'d'.repeat(64)}`)
    expect(apnsCalls[0].headers['apns-push-type']).toBe('background')
    expect(apnsCalls[0].headers['apns-priority']).toBe('5')
    expect(apnsCalls[0].body.aps).toEqual({ 'content-available': 1 })
    expect((apnsCalls[0].body.aps as Record<string, unknown>).alert).toBeUndefined()
    expect((apnsCalls[0].body.aps as Record<string, unknown>).sound).toBeUndefined()
    expect((apnsCalls[0].body.aps as Record<string, unknown>).badge).toBeUndefined()
  })
})
