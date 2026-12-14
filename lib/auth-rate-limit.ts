import { getDb } from "@/lib/db";

export const AUTH_FAILURE_LIMIT = 5;
export const AUTH_FAILURE_WINDOW_SECONDS = 15 * 60;

/**
 * 客户端 IP 的唯一可信来源。
 *
 * 线上请求必经 Cloudflare 边缘，`CF-Connecting-IP` 由平台覆写、不可伪造；
 * `X-Forwarded-For` 可由客户端任意伪造，因此一律不参与限流分桶（缺失时归为 "unknown"，
 * 宁可让未知来源共用一个桶，也不给伪造者绕开限流的机会）。
 */
export function extractClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

async function bucketKey(request: Request, email: string): Promise<string> {
  const ip = extractClientIp(request);
  const normalizedEmail = email.trim().toLowerCase().slice(0, 320);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${ip}\n${normalizedEmail}`),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 通用原子窗口计数桶（登录失败、验证码签发等共用同一套 SQL 语义）。
 * 放行判定与计数在同一条语句内完成，消掉「先查后写」的 TOCTOU 竞态。
 */
export async function incrementWindowBucket(
  bucketKey: string,
  windowSeconds: number,
  limit: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const now = Math.floor(Date.now() / 1000);
  const row = await getDb()
    .prepare(
      `INSERT INTO auth_login_attempts (bucket_key, failure_count, window_expires_at, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         failure_count = CASE
           WHEN auth_login_attempts.window_expires_at <= excluded.updated_at THEN 1
           ELSE auth_login_attempts.failure_count + 1 END,
         window_expires_at = CASE
           WHEN auth_login_attempts.window_expires_at <= excluded.updated_at THEN excluded.window_expires_at
           ELSE auth_login_attempts.window_expires_at END,
         updated_at = excluded.updated_at
       RETURNING failure_count, window_expires_at`,
    )
    .bind(bucketKey, now + windowSeconds, now)
    .first<{ failure_count: number; window_expires_at: number }>();
  if (!row || row.failure_count > limit) {
    return { allowed: false, retryAfter: Math.max(1, (row?.window_expires_at ?? now + windowSeconds) - now) };
  }
  return { allowed: true, retryAfter: 0 };
}

export async function passwordRateLimitRetryAfter(
  request: Request,
  email: string,
): Promise<number | null> {
  const key = await bucketKey(request, email);
  const now = Math.floor(Date.now() / 1000);
  // 原子占位递增：放行判定与计数在同一条语句内，消掉「先查后写」的 TOCTOU 竞态。
  // 窗口过期自动重置为 1；返回值即本次递增后的失败次数。
  const row = await getDb()
    .prepare(
      `INSERT INTO auth_login_attempts (bucket_key, failure_count, window_expires_at, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         failure_count = CASE
           WHEN auth_login_attempts.window_expires_at <= excluded.updated_at THEN 1
           ELSE auth_login_attempts.failure_count + 1 END,
         window_expires_at = CASE
           WHEN auth_login_attempts.window_expires_at <= excluded.updated_at THEN excluded.window_expires_at
           ELSE auth_login_attempts.window_expires_at END,
         updated_at = excluded.updated_at
       RETURNING failure_count, window_expires_at`,
    )
    .bind(key, now + AUTH_FAILURE_WINDOW_SECONDS, now)
    .first<{ failure_count: number; window_expires_at: number }>();
  if (!row || row.failure_count <= AUTH_FAILURE_LIMIT) return null;
  return Math.max(1, row.window_expires_at - now);
}

export async function clearPasswordFailures(request: Request, email: string): Promise<void> {
  await getDb()
    .prepare("DELETE FROM auth_login_attempts WHERE bucket_key = ?")
    .bind(await bucketKey(request, email))
    .run();
}

/** 清空指定窗口桶（登录成功 / 重认证成功后调用）。 */
export async function clearWindowBucket(bucketKey: string): Promise<void> {
  await getDb().prepare("DELETE FROM auth_login_attempts WHERE bucket_key = ?").bind(bucketKey).run();
}
