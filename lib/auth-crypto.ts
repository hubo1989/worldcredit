// lib/auth-crypto.ts — PBKDF2 password hashing using Web Crypto (Workers compatible)
// Format: pbkdf2$<iterations>$<salt_b64>$<hash_b64>

const ITERATIONS = 100_000;
const HASH_ALG = "SHA-256";
const KEY_LEN_BYTES = 32; // 256 bits

function toB64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromB64(s: string): Uint8Array {
  const binary = atob(s);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function pbkdf2Hash(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password) as unknown as ArrayBuffer,
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: salt as unknown as ArrayBuffer,
      iterations: ITERATIONS,
      hash: HASH_ALG,
    },
    keyMaterial,
    KEY_LEN_BYTES * 8,
  );
  return `pbkdf2$${ITERATIONS}$${toB64(salt)}$${toB64(bits)}`;
}

/** Fixed salt for nonexistent-account verification; keeps the same PBKDF2 cost. */
export function pbkdf2DummyHash(): string {
  return `pbkdf2$${ITERATIONS}$${toB64(new Uint8Array(16))}$${toB64(new Uint8Array(KEY_LEN_BYTES))}`;
}

export async function pbkdf2Verify(password: string, stored: string): Promise<boolean> {
  const [alg, iterStr, saltB64, hashB64] = stored.split("$");
  if (alg !== "pbkdf2") return false;
  const iterations = parseInt(iterStr, 10);
  if (!iterations || !saltB64 || !hashB64) return false;
  const salt = fromB64(saltB64);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password) as unknown as ArrayBuffer,
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  // Always derive exactly 256 bits (32 bytes) — matches pbkdf2Hash
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as unknown as ArrayBuffer, iterations, hash: HASH_ALG },
    keyMaterial,
    KEY_LEN_BYTES * 8,
  );
  const expected = fromB64(hashB64);
  const actual = new Uint8Array(bits);
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ actual[i];
  return diff === 0;
}

/**
 * 纯第三方登录账号的 password_hash 占位前缀（写入端：google/callback 与 token 路由）。
 * 判定「该账号没有可用密码」时必须走这里，避免各处散落魔法串导致口径漂移。
 */
export const OAUTH_PASSWORD_PREFIXES = ['google:', 'apple:'] as const

export function isOAuthOnlyPasswordHash(hash: string | null | undefined): boolean {
  if (!hash) return false
  return OAUTH_PASSWORD_PREFIXES.some((prefix) => hash.startsWith(prefix))
}
