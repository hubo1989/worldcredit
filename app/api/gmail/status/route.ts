// app/api/gmail/status/route.ts — iOS：Gmail 连接状态（Bearer 鉴权，与 api/sync/* 同款）。
import { requireVerifiedActiveSession } from "@/lib/auth-guard.server";
import { getGmailConnection } from "@/lib/api/gmail.server";

export async function GET(request: Request) {
  const guard = await requireVerifiedActiveSession(request, { isWrite: false });
  if (!guard.ok) return guard.response;
  const session = guard.session;
  return Response.json(await getGmailConnection(session.id));
}
