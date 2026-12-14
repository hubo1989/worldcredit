import { getDb } from "@/lib/db";
import { getWorkerEnv } from "@/lib/db/client";
import { hasColumns } from "@/lib/db/schema-capabilities";
import { createSessionValue, SESSION_TTL_SECONDS, type SessionUser } from "@/lib/session";
import { isAdminEmail } from "@/lib/admin-emails";
import { verifyGoogleIdToken } from "@/lib/google-id-token";
import { passwordLoginFailure, verifyPasswordLoginDetailed } from "@/lib/password-login";
import { issueRefreshToken } from "@/lib/refresh-tokens.server";
import { checkMaintenanceMode } from "@/lib/auth-guard.server";
import { getOperationalSettings } from "@/lib/system-settings.server";
import { normalizeEmailInput, verifyAndConsumeAuthCode } from "@/lib/auth-codes.server";
import {
  exchangeAppleAuthorizationCode,
  resolveAppleOAuthConfig,
  verifyAppleIdToken,
} from "@/lib/apple/oauth.server";
import { encryptAppleRefreshToken } from "@/lib/apple/token-crypto";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

async function issueTokenResponse(user: SessionUser): Promise<Response> {
  const token = await createSessionValue(user);
  // App 端静默续期凭据：原文仅此一次下发（库内只存哈希）
  const refresh = await issueRefreshToken(user.id);
  return Response.json(
    {
      token,
      token_type: "Bearer",
      expires_in: SESSION_TTL_SECONDS,
      user,
      refresh_token: refresh.token,
    },
    { headers: NO_STORE_HEADERS },
  );
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      grant_type?: string;
      email?: string;
      password?: string;
      code?: string;
      id_token?: string;
      authorization_code?: string;
      nonce?: string;
      full_name?: string;
    };

    const grantType = body.grant_type || "password";

    if (grantType === "password") {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !password) {
        return Response.json(
          { error: "缺少邮箱或密码" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      // 维护闸门不得在验密前按邮箱白名单分流（否则可用 503/401 差异枚举管理员邮箱，
      // 且白名单邮箱在维护期仍可无限试密）。与 /api/auth/login 一致：
      // 先按 member 口径判定，凭据校验通过且确认为管理员后才放行。
      const maint = await checkMaintenanceMode();
      const result = await verifyPasswordLoginDetailed(email, password, request);
      if (result instanceof Response) return result;
      if (!result) {
        // 凭据错误时统一返回维护期 503，不区分账号是否存在
        return maint ?? passwordLoginFailure();
      }
      if (maint && !isAdminEmail(result.user.email)) return maint;
      if (!result.emailVerified) {
        return Response.json(
          {
            error: "邮箱尚未验证，请先输入验证码完成验证",
            code: "EMAIL_NOT_VERIFIED",
          },
          { status: 403, headers: NO_STORE_HEADERS },
        );
      }
      return issueTokenResponse(result.user);
    }

    if (grantType === "otp") {
      const email = normalizeEmailInput(body.email);
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (!email || !code) {
        return Response.json(
          { error: "缺少邮箱或验证码", code: "VALIDATION_FAILED" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      // 同 password 分支：先按 member 口径判维护，验证码消费成功并确认管理员身份后才放行
      const maint = await checkMaintenanceMode();
      const verified = await verifyAndConsumeAuthCode({ email, purpose: "login_otp", code });
      if (!verified.ok) {
        // 验证码错误时统一返回维护期 503，不泄露账号是否存在
        if (maint) return maint;
        return Response.json(
          { error: verified.message, code: verified.reason.toUpperCase() },
          { status: verified.status, headers: NO_STORE_HEADERS },
        );
      }

      const db = getDb();
      const [hasEmailVerified, hasSessionEpoch] = await Promise.all([
        hasColumns("users", ["email_verified_at"]),
        hasColumns("users", ["session_epoch"]),
      ]);
      const row = await db
        .prepare(
          `SELECT id, email, name, created_at${hasSessionEpoch ? ", session_epoch" : ""}
           FROM users WHERE lower(email) = ? LIMIT 1`,
        )
        .bind(email)
        .first<{
          id: string;
          email: string;
          name: string | null;
          created_at: string;
          session_epoch?: number;
        }>();
      if (!row) {
        return maint ??
          Response.json(
            { error: "该邮箱尚未注册，请先创建账号", code: "USER_NOT_FOUND" },
            { status: 404, headers: NO_STORE_HEADERS },
          );
      }
      if (maint && !isAdminEmail(row.email)) return maint;
      if (hasEmailVerified) {
        await db
          .prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?")
          .bind(new Date().toISOString(), row.id)
          .run();
      }
      const ep = typeof row.session_epoch === "number" && row.session_epoch >= 1 ? row.session_epoch : 1;
      const user: SessionUser = {
        id: row.id,
        email: row.email,
        name: row.name,
        role: isAdminEmail(row.email) ? "admin" : "member",
        created_at: row.created_at,
        ...(hasSessionEpoch ? { ep } : {}),
      };
      return issueTokenResponse(user);
    }

    if (grantType === "google") {
      const { id_token, nonce } = body;
      if (!id_token) {
        return Response.json(
          { error: "缺少 id_token" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }

      const wv = getWorkerEnv();
      const webClientId = process.env.GOOGLE_CLIENT_ID || (typeof wv.GOOGLE_CLIENT_ID === "string" ? wv.GOOGLE_CLIENT_ID : "");
      const iosClientId = process.env.GOOGLE_IOS_CLIENT_ID || (typeof wv.GOOGLE_IOS_CLIENT_ID === "string" ? wv.GOOGLE_IOS_CLIENT_ID : "");
      const allowedClientIds = [webClientId, iosClientId].filter((c): c is string => Boolean(c));

      if (!allowedClientIds.length) {
        return Response.json(
          { error: "服务端未配置 Google Client ID" },
          { status: 500, headers: NO_STORE_HEADERS },
        );
      }

      const verified = await verifyGoogleIdToken(id_token, {
        clientId: allowedClientIds,
        ...(typeof nonce === "string" && nonce ? { nonce } : {}),
      });
      if (!verified.ok) {
        return Response.json(
          { error: `Google ID token 验证失败: ${verified.reason}` },
          { status: 401, headers: NO_STORE_HEADERS },
        );
      }

      const email = verified.identity.email.trim().toLowerCase();
      const { name, sub: googleId } = verified.identity;
      const role = isAdminEmail(email) ? "admin" : "member";
      const maint = await checkMaintenanceMode(role);
      if (maint) return maint;

      const db = getDb();
      const [hasEmailVerified, hasGoogleSub, hasSessionEpoch] = await Promise.all([
        hasColumns("users", ["email_verified_at"]),
        hasColumns("users", ["google_sub"]),
        hasColumns("users", ["session_epoch"]),
      ]);

      const cols = [
        "id",
        "email",
        "name",
        "created_at",
        hasEmailVerified ? "email_verified_at" : "created_at AS email_verified_at",
        hasGoogleSub ? "google_sub" : "NULL AS google_sub",
        hasSessionEpoch ? "session_epoch" : "1 AS session_epoch",
      ].join(", ");

      type OAuthUserRow = {
        id: string;
        email: string;
        name: string | null;
        created_at: string;
        email_verified_at: string | null;
        google_sub: string | null;
        session_epoch: number | null;
      };

      let row: OAuthUserRow | null = null;
      if (hasGoogleSub) {
        row = await db
          .prepare(`SELECT ${cols} FROM users WHERE google_sub = ? LIMIT 1`)
          .bind(googleId)
          .first<OAuthUserRow>();
      }
      if (!row) {
        row = await db
          .prepare(`SELECT ${cols} FROM users WHERE lower(email) = ? LIMIT 1`)
          .bind(email)
          .first<OAuthUserRow>();
        if (row && hasEmailVerified && !row.email_verified_at) {
          // T2-4 防抢注合并规则：同邮箱存在未验证账号时拒绝自动合并
          return Response.json(
            {
              error: "该邮箱存在未验证的注册记录，请先验证邮箱或重置密码",
              code: "EMAIL_UNVERIFIED_CONFLICT",
            },
            { status: 409, headers: NO_STORE_HEADERS },
          );
        }
        if (row && hasGoogleSub && !row.google_sub) {
          await db
            .prepare("UPDATE users SET google_sub = ? WHERE id = ?")
            .bind(googleId, row.id)
            .run();
        }
      }

      if (!row) {
        const opSettings = await getOperationalSettings();
        if (!opSettings.allow_registration && role !== "admin") {
          return Response.json(
            { error: "当前暂未开放新用户注册，如有疑问请联系客服支持", code: "REGISTRATION_CLOSED" },
            { status: 403, headers: NO_STORE_HEADERS },
          );
        }
        const id = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        if (hasEmailVerified && hasGoogleSub) {
          await db
            .prepare(
              "INSERT INTO users (id, email, password_hash, name, role, created_at, email_verified_at, google_sub) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING",
            )
            .bind(id, email, `google:${googleId}`, name || null, role, createdAt, createdAt, googleId)
            .run();
        } else {
          await db
            .prepare(
              "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING",
            )
            .bind(id, email, `google:${googleId}`, name || null, role, createdAt)
            .run();
        }
        row = await db
          .prepare(`SELECT ${cols} FROM users WHERE lower(email) = ? LIMIT 1`)
          .bind(email)
          .first<OAuthUserRow>();
        if (!row) {
          throw new Error("Google 用户创建失败");
        }
      }

      const ep = typeof row.session_epoch === "number" && row.session_epoch >= 1 ? row.session_epoch : 1;
      const user: SessionUser = {
        id: row.id,
        email: row.email,
        name: row.name,
        role: isAdminEmail(row.email) ? "admin" : "member",
        created_at: row.created_at,
        ...(hasSessionEpoch ? { ep } : {}),
      };
      return issueTokenResponse(user);
    }

    if (grantType === "apple") {
      const { id_token, authorization_code, nonce, full_name } = body;
      if (!id_token || typeof id_token !== "string") {
        return Response.json(
          { error: "缺少 Apple id_token", code: "VALIDATION_FAILED" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }

      const appleCfg = resolveAppleOAuthConfig();
      const verified = await verifyAppleIdToken(id_token, {
        clientIds: appleCfg.allowedClientIds,
        ...(typeof nonce === "string" && nonce ? { nonce } : {}),
      });
      if (!verified.ok) {
        return Response.json(
          { error: `Apple ID token 验证失败: ${verified.reason}`, code: "APPLE_TOKEN_INVALID" },
          { status: 401, headers: NO_STORE_HEADERS },
        );
      }

      const { sub: appleSub, email: tokenEmail, isPrivateEmail } = verified.identity;
      const email = tokenEmail ?? `${appleSub}@appleid.local`;
      const role = isAdminEmail(email) ? "admin" : "member";
      const maint = await checkMaintenanceMode(role);
      if (maint) return maint;

      // 用 authorization_code 向 Apple 换取 refresh_token（供删号时调用 /auth/revoke）
      const db = getDb();

      let plainAppleRefreshToken: string | null = null;
      if (typeof authorization_code === "string" && authorization_code.trim()) {
        const exchanged = await exchangeAppleAuthorizationCode(authorization_code.trim(), appleCfg);
        if (!exchanged.ok) {
          // 换码失败不必然阻断登录：库内已加密的 refresh_token 仍可用于删号吊销，沿用它即可。
          // 只有「既换不到新令牌、库里也没有旧令牌」才拒绝，避免用户卡在既无法登录也无法注销。
          const hasStored = await db
            .prepare(
              "SELECT 1 AS ok FROM users WHERE apple_sub = ? AND apple_refresh_token_enc IS NOT NULL LIMIT 1",
            )
            .bind(appleSub)
            .first<{ ok: number }>();
          if (!hasStored) {
            return Response.json(
              { error: `Apple 授权码换取令牌失败: ${exchanged.error}`, code: "APPLE_CODE_EXCHANGE_FAILED" },
              { status: 401, headers: NO_STORE_HEADERS },
            );
          }
          console.warn("[auth/token] Apple 授权码换取失败，沿用库内 refresh_token:", exchanged.error);
        } else {
          if (exchanged.idToken) {
            const check = await verifyAppleIdToken(exchanged.idToken, {
              clientIds: appleCfg.allowedClientIds,
            });
            if (!check.ok || check.identity.sub !== appleSub) {
              return Response.json(
                { error: "Apple 授权码与身份令牌不匹配", code: "APPLE_SUB_MISMATCH" },
                { status: 401, headers: NO_STORE_HEADERS },
              );
            }
          }
          plainAppleRefreshToken = exchanged.refreshToken;
        }
      }

      const [hasAppleCols, hasEmailVerified, hasSessionEpoch] = await Promise.all([
        hasColumns("users", ["apple_sub", "apple_refresh_token_enc", "apple_email_is_private"]),
        hasColumns("users", ["email_verified_at"]),
        hasColumns("users", ["session_epoch"]),
      ]);
      if (!hasAppleCols) {
        return Response.json(
          { error: "Apple 登录数据库迁移（0049）尚未就绪", code: "PRECONDITION_FAILED" },
          { status: 412, headers: NO_STORE_HEADERS },
        );
      }

      const secret = String(getWorkerEnv().SESSION_SECRET ?? "");
      if (!secret) {
        // 加解密本身 fail-closed，但配置缺失要给出可定位的错误码，而不是被兜底成泛化 500
        return Response.json(
          { error: "服务端 SESSION_SECRET 未配置，Apple 登录暂不可用", code: "PRECONDITION_FAILED" },
          { status: 412, headers: NO_STORE_HEADERS },
        );
      }
      const cols = [
        "id",
        "email",
        "name",
        "created_at",
        hasEmailVerified ? "email_verified_at" : "created_at AS email_verified_at",
        "apple_sub",
        hasSessionEpoch ? "session_epoch" : "1 AS session_epoch",
      ].join(", ");

      type AppleUserRow = {
        id: string;
        email: string;
        name: string | null;
        created_at: string;
        email_verified_at: string | null;
        apple_sub: string | null;
        session_epoch: number | null;
      };

      let trimmedFullName: string | null = null;
      if (typeof full_name === "string" && full_name.trim()) {
        trimmedFullName = full_name.trim().slice(0, 40);
      } else if (full_name && typeof full_name === "object" && !Array.isArray(full_name)) {
        const obj = full_name as { givenName?: unknown; familyName?: unknown };
        const fam = typeof obj.familyName === "string" ? obj.familyName.trim() : "";
        const giv = typeof obj.givenName === "string" ? obj.givenName.trim() : "";
        const combined = `${fam}${giv}`.trim();
        if (combined) trimmedFullName = combined.slice(0, 40);
      }

      // 1. 优先按 apple_sub 查找（支持隐藏中继邮箱与后续不返回 email/fullName 的复用登录）
      let row = await db
        .prepare(`SELECT ${cols} FROM users WHERE apple_sub = ? LIMIT 1`)
        .bind(appleSub)
        .first<AppleUserRow>();

      if (row) {
        const updates: string[] = [];
        const updateParams: unknown[] = [];
        if (plainAppleRefreshToken) {
          const enc = await encryptAppleRefreshToken(plainAppleRefreshToken, row.id, secret);
          updates.push("apple_refresh_token_enc = ?");
          updateParams.push(enc);
        }
        if (trimmedFullName && !row.name) {
          updates.push("name = ?");
          updateParams.push(trimmedFullName);
          row.name = trimmedFullName;
        }
        if (updates.length > 0) {
          updateParams.push(row.id);
          await db.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`).bind(...updateParams).run();
        }
      } else {
        // 2. 未命中 apple_sub 时按真实邮箱查重（遵守 T2-4 防抢注规则）
        if (tokenEmail) {
          const byEmail = await db
            .prepare(`SELECT ${cols} FROM users WHERE lower(email) = ? LIMIT 1`)
            .bind(tokenEmail)
            .first<AppleUserRow>();
          if (byEmail) {
            if (hasEmailVerified && !byEmail.email_verified_at) {
              return Response.json(
                {
                  error: "该邮箱存在未验证的注册记录，请先验证邮箱或重置密码",
                  code: "EMAIL_UNVERIFIED_CONFLICT",
                },
                { status: 409, headers: NO_STORE_HEADERS },
              );
            }
            // 与 Google 分支一致：仅在该账号尚未绑定 apple_sub 时才绑定，
            // 绝不覆盖已有绑定（否则两个 Apple ID 会互相抢同一邮箱账号，删号时吊销到错误账号）
            if (byEmail.apple_sub && byEmail.apple_sub !== appleSub) {
              return Response.json(
                { error: "该邮箱已绑定其他 Apple ID", code: "APPLE_SUB_CONFLICT" },
                { status: 409, headers: NO_STORE_HEADERS },
              );
            }
            const enc = plainAppleRefreshToken
              ? await encryptAppleRefreshToken(plainAppleRefreshToken, byEmail.id, secret)
              : null;
            await db
              .prepare(
                `UPDATE users
                 SET apple_sub = ?,
                     apple_refresh_token_enc = COALESCE(?, apple_refresh_token_enc),
                     apple_email_is_private = ?,
                     name = COALESCE(name, ?)
                 WHERE id = ? AND (apple_sub IS NULL OR apple_sub = ?)`,
              )
              .bind(appleSub, enc, isPrivateEmail ? 1 : 0, trimmedFullName, byEmail.id, appleSub)
              .run();
            row = { ...byEmail, name: byEmail.name ?? trimmedFullName, apple_sub: appleSub };
          }
        }

        // 3. 新建 Apple 登录用户（首次保存 full_name 与加密 refresh_token）
        if (!row) {
          const opSettings = await getOperationalSettings();
          if (!opSettings.allow_registration && role !== "admin") {
            return Response.json(
              { error: "当前暂未开放新用户注册，如有疑问请联系客服支持", code: "REGISTRATION_CLOSED" },
              { status: 403, headers: NO_STORE_HEADERS },
            );
          }
          const id = crypto.randomUUID();
          const createdAt = new Date().toISOString();
          const enc = plainAppleRefreshToken
            ? await encryptAppleRefreshToken(plainAppleRefreshToken, id, secret)
            : null;
          // 与 SELECT cols 一致按 hasEmailVerified 降级插入列集合，
          // 否则「apple 三列已存在但 email_verified_at 缺失」的库会直接 no such column 变 500
          const insertCols = [
            "id",
            "email",
            "password_hash",
            "name",
            "role",
            "created_at",
            ...(hasEmailVerified ? ["email_verified_at"] : []),
            "apple_sub",
            "apple_refresh_token_enc",
            "apple_email_is_private",
          ];
          const insertVals: unknown[] = [
            id,
            email,
            `apple:${appleSub}`,
            trimmedFullName,
            role,
            createdAt,
            ...(hasEmailVerified ? [createdAt] : []),
            appleSub,
            enc,
            isPrivateEmail ? 1 : 0,
          ];
          // 与 Google 分支一致：并发/重试时靠唯一约束兜底，冲突后回查权威行继续登录，
          // 而不是让唯一约束异常冒泡成泛化 500
          try {
            await db
              .prepare(
                `INSERT INTO users (${insertCols.join(", ")})
                 VALUES (${insertCols.map(() => "?").join(", ")})`,
              )
              .bind(...insertVals)
              .run();
            row = {
              id,
              email,
              name: trimmedFullName,
              created_at: createdAt,
              email_verified_at: createdAt,
              apple_sub: appleSub,
              session_epoch: 1,
            };
          } catch (insertErr) {
            console.warn("[auth/token] Apple 用户创建冲突，回查权威行:", insertErr);
            row = await db
              .prepare(`SELECT ${cols} FROM users WHERE apple_sub = ? LIMIT 1`)
              .bind(appleSub)
              .first<AppleUserRow>();
            if (!row) throw insertErr;
          }
        }
      }

      const ep = typeof row.session_epoch === "number" && row.session_epoch >= 1 ? row.session_epoch : 1;
      const user: SessionUser = {
        id: row.id,
        email: row.email,
        name: row.name,
        role: isAdminEmail(row.email) ? "admin" : "member",
        created_at: row.created_at,
        ...(hasSessionEpoch ? { ep } : {}),
      };
      return issueTokenResponse(user);
    }

    return Response.json({ error: `不支持的 grant_type: ${grantType}` }, { status: 400 });
  } catch (err) {
    console.error("[auth/token] Error:", err);
    return Response.json({ error: "登录失败" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
