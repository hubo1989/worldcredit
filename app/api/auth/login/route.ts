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
    // 维护闸门不得在验密前按邮箱白名单分流：否则「白名单邮箱」在维护期仍可无限次试密，
    // 而非白名单邮箱会被 503 暴露差异。这里先按 member 口径判定，
    // 只有在凭据校验通过且确认是管理员时才放行（管理员豁免与守卫侧保持一致）。
    const maint = await checkMaintenanceMode();
    const loginRes = await verifyPasswordLoginDetailed(email, password, request);
    if (loginRes instanceof Response) return loginRes;
    if (!loginRes) {
      // 凭据错误时统一返回 503，不区分账号是否存在
      return maint ?? passwordLoginFailure();
    }
    if (maint && !isAdminEmail(loginRes.user.email)) return maint;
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
