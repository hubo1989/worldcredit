// lib/apple/oauth.server.ts — Sign in with Apple JWKS 验签、ES256 client_secret、授权码换 token 与 /auth/revoke 吊销。

import { fromB64Url, toB64Url } from '../base64url'
import { getWorkerEnv } from '../db/client'

const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys'
const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token'
const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke'
const APPLE_ISSUER = 'https://appleid.apple.com'
const CLOCK_SKEW_SECONDS = 60

interface JwksKey extends JsonWebKey {
  kid?: string
}

interface JwksCache {
  keys: JwksKey[]
  fetchedAt: number
  maxAgeMs: number
}

const cacheRef = globalThis as unknown as { __worldcreditAppleJwks?: JwksCache }

export interface AppleIdentity {
  sub: string
  email: string | null
  emailVerified: boolean
  isPrivateEmail: boolean
}

export type AppleIdTokenFailure =
  | 'malformed'
  | 'bad-algorithm'
  | 'unknown-key'
  | 'bad-signature'
  | 'bad-issuer'
  | 'bad-audience'
  | 'expired'
  | 'bad-nonce'
  | 'jwks-unavailable'

export interface AppleOAuthConfig {
  clientId: string
  allowedClientIds: string[]
  teamId: string
  keyId: string
  privateKeyP8: string
}

function readEnvStr(name: string): string {
  const wv = getWorkerEnv()[name]
  if (typeof wv === 'string' && wv.trim()) return wv.trim()
  if (typeof process !== 'undefined' && typeof process.env?.[name] === 'string' && process.env[name]!.trim()) {
    return process.env[name]!.trim()
  }
  return ''
}

/**
 * 解析 Apple OAuth 配置。
 *
 * - APPLE_BUNDLE_ID 缺失时显式抛错：静默回退到硬编码 bundleId 只会让 aud 校验 /
 *   client_secret / 换码 / 吊销在远处以 bad-audience、invalid_client 等难以定位的方式失败。
 * - 只接受原生 bundleId 作为 aud：服务端没有 Web SIWA 回调路由，
 *   用 Services ID 签发的授权码既换不了 token（client_id 不匹配）也吊销不掉，
 *   放进白名单只会制造「验签通过但换码必败」的断裂路径。
 */
export function resolveAppleOAuthConfig(): AppleOAuthConfig {
  const bundleId = readEnvStr('APPLE_BUNDLE_ID')
  if (!bundleId) {
    throw new Error('Apple OAuth 配置不完整（缺少 APPLE_BUNDLE_ID）')
  }
  return {
    clientId: bundleId,
    allowedClientIds: [bundleId],
    teamId: readEnvStr('APPLE_TEAM_ID'),
    keyId: readEnvStr('APPLE_KEY_ID'),
    privateKeyP8: readEnvStr('APPLE_PRIVATE_KEY'),
  }
}

function parseMaxAgeMs(header: string | null): number {
  const match = header ? /max-age=(\d+)/i.exec(header) : null
  const seconds = match ? Number(match[1]) : 3600
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 3600_000
}

async function getAppleJwks(forceRefresh = false): Promise<JwksKey[] | null> {
  const cached = cacheRef.__worldcreditAppleJwks
  const nowMs = Date.now()
  if (!forceRefresh && cached && nowMs - cached.fetchedAt < cached.maxAgeMs) {
    return cached.keys
  }
  try {
    const res = await fetch(APPLE_JWKS_URL, { headers: { Accept: 'application/json' } })
    if (!res.ok) throw new Error(`Apple JWKS HTTP ${res.status}`)
    const body = (await res.json()) as { keys?: JwksKey[] }
    const keys = Array.isArray(body.keys) ? body.keys : []
    if (keys.length === 0) throw new Error('Apple JWKS empty')
    cacheRef.__worldcreditAppleJwks = {
      keys,
      fetchedAt: nowMs,
      maxAgeMs: parseMaxAgeMs(res.headers.get('Cache-Control')),
    }
    return keys
  } catch (err) {
    console.error('[apple-oauth] JWKS fetch failed:', err)
    if (cached) return cached.keys
    return null
  }
}

async function findAppleKey(kid: string | undefined): Promise<JwksKey | null> {
  if (!kid) return null
  let keys = await getAppleJwks(false)
  let key = keys?.find((k) => k.kid === kid)
  if (!key) {
    keys = await getAppleJwks(true)
    key = keys?.find((k) => k.kid === kid)
  }
  return key ?? null
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function parseAppleBool(val: unknown): boolean {
  return val === true || val === 'true'
}

/**
 * 校验 Sign in with Apple 返回的 id_token（RS256 公钥验签 + iss/aud/exp/nonce 校验）。
 * 兼容 Apple 规范：iOS 传给 Apple SHA256(nonce)，服务端可接收明文 nonce 或已哈希 nonce。
 */
export async function verifyAppleIdToken(
  idToken: string,
  opts: { clientIds: string[]; nonce?: string },
): Promise<{ ok: true; identity: AppleIdentity } | { ok: false; reason: AppleIdTokenFailure }> {
  const parts = idToken.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed' }
  const [headerB64, payloadB64, signatureB64] = parts

  let header: { alg?: string; kid?: string }
  let payload: {
    iss?: string
    aud?: string
    exp?: number
    sub?: string
    nonce?: string
    email?: string
    email_verified?: boolean | string
    is_private_email?: boolean | string
  }
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64Url(headerB64))) as typeof header
    payload = JSON.parse(new TextDecoder().decode(fromB64Url(payloadB64))) as typeof payload
  } catch {
    return { ok: false, reason: 'malformed' }
  }

  if (header.alg !== 'RS256') return { ok: false, reason: 'bad-algorithm' }

  const jwk = await findAppleKey(header.kid)
  if (!jwk) return { ok: false, reason: 'unknown-key' }

  let verified: boolean
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true } as JsonWebKey,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      fromB64Url(signatureB64) as unknown as ArrayBuffer,
      new TextEncoder().encode(`${headerB64}.${payloadB64}`) as unknown as ArrayBuffer,
    )
  } catch {
    return { ok: false, reason: 'bad-signature' }
  }
  if (!verified) return { ok: false, reason: 'bad-signature' }

  if (payload.iss !== APPLE_ISSUER) return { ok: false, reason: 'bad-issuer' }
  if (!payload.aud || !opts.clientIds.includes(payload.aud)) {
    return { ok: false, reason: 'bad-audience' }
  }
  const nowSec = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS < nowSec) {
    return { ok: false, reason: 'expired' }
  }
  if (opts.nonce) {
    const hashed = await sha256Hex(opts.nonce)
    if (payload.nonce !== opts.nonce && payload.nonce !== hashed) {
      return { ok: false, reason: 'bad-nonce' }
    }
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    return { ok: false, reason: 'malformed' }
  }

  const email = typeof payload.email === 'string' && payload.email.trim()
    ? payload.email.trim().toLowerCase()
    : null
  const isPrivateEmail =
    parseAppleBool(payload.is_private_email) ||
    Boolean(email && email.endsWith('@privaterelay.appleid.com'))

  return {
    ok: true,
    identity: {
      sub: payload.sub.trim(),
      email,
      emailVerified: parseAppleBool(payload.email_verified),
      isPrivateEmail,
    },
  }
}

function pemToBytes(pem: string): Uint8Array {
  const clean = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '')
  const bin = atob(clean)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** 现场签发有效期 300 秒的 Apple ES256 client_secret JWT。 */
export async function createAppleClientSecret(config: AppleOAuthConfig): Promise<string> {
  if (!config.teamId || !config.keyId || !config.privateKeyP8 || !config.clientId) {
    throw new Error('Apple OAuth 密钥配置不完整（缺少 APPLE_TEAM_ID / APPLE_KEY_ID / APPLE_PRIVATE_KEY）')
  }
  const nowSec = Math.floor(Date.now() / 1000)
  const header = toB64Url(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', kid: config.keyId })))
  const payload = toB64Url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: config.teamId,
        iat: nowSec,
        exp: nowSec + 300,
        aud: APPLE_ISSUER,
        sub: config.clientId,
      }),
    ),
  )
  const signingInput = new TextEncoder().encode(`${header}.${payload}`)
  const keyBytes = pemToBytes(config.privateKeyP8)
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyBytes.buffer as ArrayBuffer,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    cryptoKey,
    signingInput,
  )
  return `${header}.${payload}.${toB64Url(new Uint8Array(sig))}`
}

export interface AppleTokenExchangeResult {
  ok: true
  accessToken?: string
  /** Apple 仅在首次授权时返回 refresh_token，复用登录时可能为 null */
  refreshToken: string | null
  idToken?: string
}

export async function exchangeAppleAuthorizationCode(
  authorizationCode: string,
  config: AppleOAuthConfig,
): Promise<AppleTokenExchangeResult | { ok: false; status: number; error: string }> {
  try {
    const clientSecret = await createAppleClientSecret(config)
    const res = await fetch(APPLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: clientSecret,
        code: authorizationCode,
        grant_type: 'authorization_code',
      }),
    })
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string
      refresh_token?: string
      id_token?: string
      error?: string
      error_description?: string
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status || 502,
        error: body.error_description || body.error || `Apple token exchange HTTP ${res.status}`,
      }
    }
    // refresh_token 只在用户首次授权时由 Apple 返回，复用登录时可能缺失；
    // 缺失不是失败（id_token 已由调用方独立验签），调用方应回退使用库内已加密的旧令牌。
    return {
      ok: true,
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? null,
      idToken: body.id_token,
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * 调用 Apple /auth/revoke 吊销用户授权令牌（5xx 或网络异常自动重试 1 次）。
 */
export async function revokeAppleToken(
  token: string,
  config: AppleOAuthConfig,
  tokenTypeHint: 'refresh_token' | 'access_token' = 'refresh_token',
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  let lastError = 'Apple revoke failed'
  let lastStatus = 502
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const clientSecret = await createAppleClientSecret(config)
      const res = await fetch(APPLE_REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: clientSecret,
          token,
          token_type_hint: tokenTypeHint,
        }),
      })
      if (res.ok) {
        return { ok: true }
      }
      lastStatus = res.status
      lastError = (await res.text().catch(() => '')) || `Apple revoke HTTP ${res.status}`
      if (res.status < 500) {
        return { ok: false, status: lastStatus, error: lastError }
      }
    } catch (err) {
      lastStatus = 502
      lastError = err instanceof Error ? err.message : String(err)
    }
  }
  return { ok: false, status: lastStatus, error: lastError }
}

/** 仅测试用：清空 Apple JWKS 缓存。 */
export function __resetAppleJwksCache(): void {
  delete cacheRef.__worldcreditAppleJwks
}
