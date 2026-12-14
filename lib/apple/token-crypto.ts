// lib/apple/token-crypto.ts — Apple refresh_token 静态加密（HKDF 域隔离 + 按 userId 绑定，server only）。

import { fromB64Url, toB64Url } from '../base64url'

export class AppleCryptoError extends Error {}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const VERSION_PREFIX = 'v1:'

async function deriveAppleKey(secret: string, userId: string): Promise<CryptoKey> {
  if (!secret) throw new AppleCryptoError('SESSION_SECRET 未配置，无法加解密 Apple token')
  if (!userId) throw new AppleCryptoError('缺少 userId，无法派生 Apple token 加密密钥')
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('worldcredit-apple-auth'),
      info: encoder.encode(`apple-refresh-token/v1:${userId}`),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** 密文格式：'v1:' + base64url(12B IV || AES-GCM Ciphertext)。跨模块、跨用户密文不可互解。 */
export async function encryptAppleRefreshToken(
  plain: string,
  userId: string,
  secret: string,
): Promise<string> {
  if (!plain) throw new AppleCryptoError('Apple refresh_token 不能为空')
  const key = await deriveAppleKey(secret, userId)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plain)),
  )
  const joined = new Uint8Array(iv.length + ct.length)
  joined.set(iv, 0)
  joined.set(ct, iv.length)
  return VERSION_PREFIX + toB64Url(joined)
}

export async function decryptAppleRefreshToken(
  enc: string,
  userId: string,
  secret: string,
): Promise<string> {
  if (!enc || !enc.startsWith(VERSION_PREFIX)) {
    throw new AppleCryptoError('Apple token 密文格式非法')
  }
  try {
    const joined = fromB64Url(enc.slice(VERSION_PREFIX.length))
    if (joined.length <= 12) throw new AppleCryptoError('Apple token 密文长度非法')
    const key = await deriveAppleKey(secret, userId)
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: joined.slice(0, 12) },
      key,
      joined.slice(12),
    )
    return decoder.decode(plain)
  } catch (err) {
    if (err instanceof AppleCryptoError) throw err
    throw new AppleCryptoError('Apple token 解密失败（密钥或用户上下文不匹配）')
  }
}
