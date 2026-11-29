import { getDb } from "@/lib/db";
import { hasColumns } from "@/lib/db/schema-capabilities";
import { pbkdf2Verify, pbkdf2DummyHash } from "@/lib/auth-crypto";
import { isAdminEmail } from "@/lib/admin-emails";
import type { SessionUser } from "@/lib/session";
import { passwordRateLimitRetryAfter, clearPasswordFailures } from "@/lib/auth-rate-limit";

interface PasswordUserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string | null;
  created_at: string;
  email_verified_at?: string | null;
  session_epoch?: number | null;
}

export interface VerifiedPasswordLogin {
  user: SessionUser;
  emailVerified: boolean;
}

/** 校验密码登录并返回完整会话信息（含 session_epoch 与邮箱验证态）。 */
export async function verifyPasswordLoginDetailed(
  email: string,
  password: string,
  request: Request,
): Promise<VerifiedPasswordLogin | null | Response> {
  const normalizedEmail = email.trim().toLowerCase();
  const retryAfter = await passwordRateLimitRetryAfter(request, normalizedEmail);
  if (retryAfter !== null) {
    return Response.json(
      { error: "尝试次数过多，请稍后重试", code: "RATE_LIMITED" },
      {
        status: 429,
        headers: { "Cache-Control": "no-store", "Retry-After": String(retryAfter) },
      },
    );
  }
  const [hasEmailVerified, hasSessionEpoch] = await Promise.all([
    hasColumns("users", ["email_verified_at"]),
    hasColumns("users", ["session_epoch"]),
  ]);
  const cols = [
    "id",
    "email",
    "password_hash",
    "name",
    "created_at",
    hasEmailVerified ? "email_verified_at" : "NULL AS email_verified_at",
    hasSessionEpoch ? "session_epoch" : "1 AS session_epoch",
  ].join(", ");

  const row = await getDb()
    .prepare(`SELECT ${cols} FROM users WHERE lower(email) = ? LIMIT 1`)
    .bind(normalizedEmail)
    .first<PasswordUserRow>();
  const verified = await pbkdf2Verify(password, row?.password_hash ?? pbkdf2DummyHash());
  if (!row || !verified) {
    return null;
  }
  await clearPasswordFailures(request, normalizedEmail);
  const ep = typeof row.session_epoch === "number" && row.session_epoch >= 1 ? row.session_epoch : 1;
  return {
    user: {
      id: row.id,
      email: row.email,
      name: row.name,
      role: isAdminEmail(row.email) ? "admin" : "member",
      created_at: row.created_at,
      ...(hasSessionEpoch ? { ep } : {}),
    },
    emailVerified: hasEmailVerified ? Boolean(row.email_verified_at) : true,
  };
}

/** 兼容入口：仅返回 SessionUser（用于保留旧调用签名）。 */
export async function verifyPasswordLogin(
  email: string,
  password: string,
  request: Request,
): Promise<SessionUser | null | Response> {
  const res = await verifyPasswordLoginDetailed(email, password, request);
  if (!res || res instanceof Response) return res;
  return res.user;
}

export function passwordLoginFailure(): Response {
  return Response.json(
    { error: "邮箱或密码错误" },
    { status: 401, headers: { "Cache-Control": "no-store" } },
  );
}
