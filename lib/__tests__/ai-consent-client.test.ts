// lib/__tests__/ai-consent-client.test.ts — AI 解析授权浏览器端读写封装（/api/auth/ai-consent）。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiConsentError,
  getAiConsentState,
  isAiConsentRequiredError,
  setAiConsent,
} from "../api/aiConsent";
import { RpcError } from "../api/rpc-client";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AI 解析授权客户端", () => {
  it("读取授权状态：GET /api/auth/ai-consent", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        granted: true,
        version: "2026-11-29",
        consented_at: "2026-12-01T10:00:00.000Z",
        revoked_at: null,
        current_version: "2026-11-29",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const state = await getAiConsentState();

    expect(state.granted).toBe(true);
    expect(state.current_version).toBe("2026-11-29");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/auth/ai-consent");
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("same-origin");
  });

  it("开启授权：只提交 granted 布尔值，同意版本由服务端写入", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        granted: true,
        version: "2026-11-29",
        consented_at: "2026-12-22T01:02:03.000Z",
        revoked_at: null,
        current_version: "2026-11-29",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const state = await setAiConsent(true);

    expect(state.granted).toBe(true);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ granted: true });
  });

  it("撤回授权：提交 granted=false", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        granted: false,
        version: "2026-11-29",
        consented_at: "2026-12-01T10:00:00.000Z",
        revoked_at: "2026-12-22T01:02:03.000Z",
        current_version: "2026-11-29",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const state = await setAiConsent(false);

    expect(state.granted).toBe(false);
    expect(state.revoked_at).toBe("2026-12-22T01:02:03.000Z");
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ granted: false });
  });

  it("服务端失败时抛出带业务码的 AiConsentError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(412, {
          error: "AI 同意记录表结构尚未迁移（0049）",
          code: "PRECONDITION_FAILED",
        }),
      ),
    );

    await expect(setAiConsent(true)).rejects.toMatchObject({
      name: "AiConsentError",
      status: 412,
      code: "PRECONDITION_FAILED",
    });
  });

  it("识别 RPC 与 REST 两条链路的 AI_CONSENT_REQUIRED", () => {
    expect(
      isAiConsentRequiredError(
        new RpcError("请先开启 AI 智能账单解析授权后再使用该功能", "AI_CONSENT_REQUIRED"),
      ),
    ).toBe(true);
    expect(
      isAiConsentRequiredError(new AiConsentError("未开启", 403, "AI_CONSENT_REQUIRED")),
    ).toBe(true);
    expect(isAiConsentRequiredError(new RpcError("同步失败", "INTERNAL_ERROR"))).toBe(false);
    expect(isAiConsentRequiredError(new Error("网络错误"))).toBe(false);
    expect(isAiConsentRequiredError(null)).toBe(false);
  });
});
