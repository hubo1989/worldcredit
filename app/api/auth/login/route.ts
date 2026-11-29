import { createSessionValue, sessionCookieHeader, type SessionUser } from "@/lib/session";
import { isAdminEmail } from "@/lib/admin-emails";
import { passwordLoginFailure, verifyPasswordLoginDetailed } from "@/lib/password-login";
import { checkMaintenanceMode } from "@/lib/auth-guard.server";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { email?: unknown; password?: unknown };
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    if (!email || !password) {
      return Response.json({ error: "缺少邮箱或密码" }, { status: 400 });
    }
    const maint = await checkMaintenanceMode(isAdminEmail(email) ? "admin" : "member");
    if (maint) return maint;

    const loginRes = await verifyPasswordLoginDetailed(email, password, request);
    if (loginRes instanceof Response) return loginRes;
    if (!loginRes) return passwordLoginFailure();
    if (!loginRes.emailVerified) {
      return Response.json(
        {
          error: "邮箱尚未验证，请先输入验证码完成验证",
          code: "EMAIL_NOT_VERIFIED",
          verification_required: true,
        },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }

    const result = loginRes.user;
    // 角色以白名单为准，不照抄 users.role：历史 admin 行在下次登录时自动降级。
    const user: SessionUser = {
      ...result,
      role: isAdminEmail(result.email) ? "admin" : "member",
    };
    const cookieValue = await createSessionValue(user);
    return Response.json(
      { user },
      {
        headers: {
          "Set-Cookie": sessionCookieHeader(cookieValue),
        },
      },
    );
  } catch (err) {
    console.error("[login] Error:", err);
    return Response.json({ error: "登录失败" }, { status: 500 });
  }
}
