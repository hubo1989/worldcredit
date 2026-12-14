// POST /api/auth/refresh — App 端静默续期：refresh token 换新 access token。
// 一次性轮换：旧 refresh token 移入墓碑，响应携带新的。
// 公开入口按客户端 IP 简单限流（复用 auth_login_attempts 的窗口机制）。
import { getDb } from "@/lib/db";
import { hasColumns } from "@/lib/db/schema-capabilities";
import { isAdminEmail } from "@/lib/admin-emails";
import { createSessionValue, SESSION_TTL_SECONDS, type SessionUser } from "@/lib/session";
import { rotateRefreshToken } from "@/lib/refresh-tokens.server";
import { checkMaintenanceMode } from "@/lib/auth-guard.server";
import { extractClientIp } from "@/lib/auth-rate-limit";
import { NO_STORE_HEADERS } from "@/lib/no-store-headers";

// 与 auth_login_attempts 同款 durable 窗口：每 IP 每小时至多 30 次尝试
const REFRESH_LIMIT = 30;
const REFRESH_WINDOW_SECONDS = 3600;

async function rateLimited(request: Request): Promise<boolean> {
  // 只信任 Cloudflare 覆写的 CF-Connecting-IP（与登录/验证码限流同一来源）
  const ip = extractClientIp(request);
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % REFRESH_WINDOW_SECONDS);
  const bucketKey = `refresh:${ip}:${windowStart}`;
  const db = getDb();
  const row = await db
    .prepare("SELECT failure_count FROM auth_login_attempts WHERE bucket_key = ?")
    .bind(bucketKey)
    .first<{ failure_count: number }>();
  if (row && row.failure_count >= REFRESH_LIMIT) return true;
  await db
    .prepare(
      `INSERT INTO auth_login_attempts (bucket_key, failure_count, window_expires_at, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET failure_count = failure_count + 1, updated_at = ?`,
    )
    .bind(bucketKey, windowStart + REFRESH_WINDOW_SECONDS, now, now)
    .run();
  return false;
}

export async function POST(request: Request) {
  try {
    if (await rateLimited(request)) {
      return Response.json({ error: "尝试过于频繁，请稍后再试" }, { status: 429, headers: NO_STORE_HEADERS });
    }

    const body = (await request.json().catch(() => ({}))) as { refresh_token?: string };
    const refreshToken = body.refresh_token?.trim();
    if (!refreshToken) {
      return Response.json({ error: "缺少 refresh_token" }, { status: 400, headers: NO_STORE_HEADERS });
    }

    // 维护检查必须先于一次性轮换：先轮换再返回 503 会让新 refresh_token 随响应丢失、
    // 旧 token 已入墓碑（客户端重试还会触发全量吊销），维护窗口内所有用户被迫重新登录。
    const maint = await checkMaintenanceMode();
    if (maint) return maint;

    const rotated = await rotateRefreshToken(refreshToken);
    if (!rotated.ok) {
      // 重放命中墓碑：该用户凭据可能失窃，已全量吊销（rotateRefreshToken 内处理），
      // 错误文案与普通失效一致，不向攻击者泄露失窃检测的存在
      return Response.json({ error: "refresh token 无效或已过期" }, { status: 401, headers: NO_STORE_HEADERS });
    }

    const hasSessionEpoch = await hasColumns("users", ["session_epoch"]);
    // 角色一律以白名单为准，库内 role 列不再查询，避免误导后续维护者
    const row = await getDb()
      .prepare(
        `SELECT id, email, name, created_at${hasSessionEpoch ? ", session_epoch" : ""} FROM users WHERE id = ?`,
      )
      .bind(rotated.userId)
      .first<{
        id: string;
        email: string;
        name: string | null;
        created_at: string;
        session_epoch?: number | null;
      }>();
    if (!row) {
      return Response.json({ error: "用户不存在" }, { status: 401, headers: NO_STORE_HEADERS });
    }

    const resolvedRole = isAdminEmail(row.email) ? "admin" : "member";

    const ep = typeof row.session_epoch === "number" && row.session_epoch >= 1 ? row.session_epoch : 1;
    const user: SessionUser = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: resolvedRole,
      created_at: row.created_at,
      ...(hasSessionEpoch ? { ep } : {}),
    };
    const token = await createSessionValue(user);
    return Response.json(
      { token, token_type: "Bearer", expires_in: SESSION_TTL_SECONDS, user, refresh_token: rotated.rotatedToken },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    console.error("[auth/refresh] Error:", err);
    return Response.json({ error: "服务器错误" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
