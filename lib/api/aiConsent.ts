// lib/api/aiConsent.ts — AI 智能账单解析单独同意（REST：GET/POST /api/auth/ai-consent）。
//
// 服务端硬阻断（T2-13）：未开启授权时 Gmail 同步、账单草稿解析与 AI 填充一律返回
// 403 AI_CONSENT_REQUIRED。本文件是浏览器端唯一的读写入口，供「我的 → AI 智能解析授权」
// 开关与各功能失败时的补授权弹层使用。

import { SESSION_EXPIRED_EVENT } from "./rpc-client";

export interface AiConsentState {
  granted: boolean;
  version: string | null;
  consented_at: string | null;
  revoked_at: string | null;
  current_version: string;
}

/** REST 失败：code 与服务端 JSON 的 code 字段一致（如 PRECONDITION_FAILED / UNAUTHORIZED）。 */
export class AiConsentError extends Error {
  readonly code?: string;
  readonly status: number;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "AiConsentError";
    this.status = status;
    this.code = code;
  }
}

async function readConsent(res: Response): Promise<AiConsentState> {
  const payload = (await res.json().catch(() => null)) as
    | (Partial<AiConsentState> & { error?: string; code?: string })
    | null;

  if (res.status === 401 && typeof window !== "undefined") {
    window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
  }

  if (!res.ok || !payload || typeof payload.granted !== "boolean") {
    throw new AiConsentError(
      payload?.error || `AI 解析授权接口请求失败 (${res.status})`,
      res.status,
      payload?.code,
    );
  }

  return {
    granted: payload.granted,
    version: payload.version ?? null,
    consented_at: payload.consented_at ?? null,
    revoked_at: payload.revoked_at ?? null,
    current_version: payload.current_version ?? "",
  };
}

/** 查询当前用户的 AI 解析授权状态。 */
export async function getAiConsentState(): Promise<AiConsentState> {
  const res = await fetch("/api/auth/ai-consent", {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
  });
  return readConsent(res);
}

/** 开启（granted=true）或撤回（granted=false）AI 解析授权；同意版本由服务端固定写入。 */
export async function setAiConsent(granted: boolean): Promise<AiConsentState> {
  const res = await fetch("/api/auth/ai-consent", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ granted }),
  });
  return readConsent(res);
}

/**
 * 判断某个失败是否是「未开启 AI 解析授权」导致的服务端硬阻断。
 * RPC 链路抛 RpcError（code），REST 链路抛 AiConsentError（code），两边都认。
 */
export function isAiConsentRequiredError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === "AI_CONSENT_REQUIRED";
}
