// app/api/rpc/[module]/[fn]/route.ts — HTTP entry point for the named RPC API.

import { requireVerifiedActiveSession } from "@/lib/auth-guard.server";
import { dispatchRpc, rpcErrorResponseBody } from "@/lib/api/rpc-dispatch";

const READ_ONLY_PREFIXES = ["get", "list", "has", "export", "preview"];

function isReadOnlyRpc(fn: string): boolean {
  return READ_ONLY_PREFIXES.some((prefix) => fn.startsWith(prefix));
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ module: string; fn: string }> },
) {
  const { module, fn } = await params;

  const guard = await requireVerifiedActiveSession(request, {
    isWrite: !isReadOnlyRpc(fn),
  });
  if (!guard.ok) {
    return guard.response;
  }
  const session = guard.session;

  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (contentLength > 1_000_000) {
    return Response.json({ error: "请求体过大" }, { status: 413 });
  }

  let body: { args?: unknown };
  try {
    body = (await request.json()) as { args?: unknown };
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }
  if (!Array.isArray(body.args)) {
    return Response.json({ error: "缺少 args 数组" }, { status: 400 });
  }

  const result = await dispatchRpc(module, fn, body.args, session);
  if (!result.ok) {
    const { body: errorBody } = rpcErrorResponseBody(result);
    return Response.json(errorBody, { status: result.status });
  }

  return Response.json({ data: result.data, error: null });
}
