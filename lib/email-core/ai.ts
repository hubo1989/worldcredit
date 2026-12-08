/**
 * OpenAI 账单解析器（email-worker 与 Gmail 拉取同步共用）。
 *
 * loadAiConfig 从 system_settings 读三个独立 key（ai_api_key / ai_base_url /
 * ai_model），与主工程 AI 功能读的形状一致。更老的构建读单个 'ai_config'
 * blob，但从来没有东西写过它，账单解析因此一直无法鉴权；这里先读产品
 * key，'ai_config' 保留为兼容兜底。
 */

import type { AiConfig, BillParseResult } from "./types";

export async function loadAiConfig(db: D1Database): Promise<AiConfig> {
  const rows = await db
    .prepare(
      "SELECT key, value FROM system_settings WHERE key IN ('ai_api_key', 'ai_base_url', 'ai_model', 'ai_config')",
    )
    .all<{ key: string; value: string }>();

  const settings = new Map<string, unknown>();
  for (const row of rows.results || []) {
    try {
      settings.set(row.key, JSON.parse(row.value));
    } catch {
      settings.set(row.key, row.value);
    }
  }

  const legacy = settings.get("ai_config");
  const legacyConfig =
    legacy && typeof legacy === "object" ? (legacy as Partial<AiConfig>) : undefined;

  const pick = (key: string, legacyValue?: string): string => {
    const value = settings.get(key);
    return (typeof value === "string" && value) || legacyValue || "";
  };

  return {
    apiKey: pick("ai_api_key", legacyConfig?.apiKey),
    baseURL: pick("ai_base_url", legacyConfig?.baseURL) || "https://api.openai.com/v1",
    model: pick("ai_model", legacyConfig?.model) || "gpt-4o",
  };
}

// ─── OpenAI bill parser ───────────────────────────────────────────────────────

export const BILL_SYSTEM_PROMPT = `你是银行账单解析助手。从邮件内容中提取信用卡账单信息，以 JSON 格式返回：
{"is_bill":true,"email_kind":"statement","bank_name":"","card_last4":"","bill_amount":0,"min_payment":null,"credit_limit":null,"due_date":"YYYY-MM-DD","due_date_status":"exact","bill_month":"YYYY-MM","statement_date":null,"statement_day":null,"currency":"CNY","confidence":0.9}
字段 card_last4 请填邮件中出现的"卡号/账户结尾"完整数字，不要截断：
- 大陆/香港卡通常是末 4 位，如 "1234"
- American Express 的账户结尾是 5 位，如 "93001"，请原样填 5 位
- 如邮件明确给出更长结尾（如 6 位 "671006"），也请原样填写
不要把它补零或改写。若邮件中没有出现任何卡号/账户结尾，填 null。
email_kind 是邮件类型，按实际内容选：
- "statement"：本期账单/电子对账单（含本期应还金额和还款日）
- "autopay_scheduled"：自动还款/扣款计划通知（如 "automatic payment scheduled"）
- "payment_reminder"：还款提醒/催缴通知
- "other"：营销或其他
只有 email_kind 是 "statement" 时 is_bill 才为 true；自动扣款通知、还款提醒即使提到金额和还款日，也不是新一期账单，is_bill 必须为 false（它们对应的那期账单已由真正的账单邮件建过，再解析会造出重复账单）。
due_date 与 due_date_status 规则（严禁编造或推算还款日）：
- 仅当邮件正文白纸黑字给出本期确切完整的还款截止日期（具体年月日，格式 YYYY-MM-DD）时，due_date 填该日期，due_date_status 填 "exact"。
- 若邮件仅提到宽限期或相对规则（如「账单日后20天」「免息还款期最短20天」「每月15日还款」但未写明当期具体年月日）或日期表述模糊，禁止从账单日推算 due_date，due_date 必须填 null，due_date_status 填 "ambiguous_or_grace_only"。
- 若邮件完全未提供还款日，due_date 填 null，due_date_status 填 "missing"。
credit_limit 只在邮件正文明确写出卡片信用额度具体正数时填数值（纯数字）；未提供填 null，禁止填写 0 或从账单金额/可用额度推算。
statement_date 只在邮件明确给出本期出账日/Statement Date（完整日期）时填写。注意：自动扣款通知里的 "Statement balance as of Oct 16" 不是出账日，不要填进 statement_date。
statement_day 只在邮件正文明确写出「账单日」及其数值（如「账单日 09」「账单日：每月21日」「Statement day: 22」）时填 1-31 的整数。不要从账期起止日期、还款日或 statement_date 推算；没有就填 null。
如果不是账单邮件，返回 {"is_bill": false}
只返回 JSON。`;

export async function parseBillWithAI(
  config: AiConfig,
  emailBody: string,
): Promise<BillParseResult> {
  return (await requestBillJson(config, BILL_SYSTEM_PROMPT, emailBody)) as BillParseResult;
}

export type BillAiContent = string | Array<
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail: "high" } }
  | { type: "file"; file: { filename: string; file_data: string } }
>;

export type AiErrorKind =
  | "rate_limit"
  | "server_error"
  | "timeout"
  | "network"
  | "auth"
  | "http_error"
  | "invalid_response";

export class AiServiceError extends Error {
  readonly kind: AiErrorKind;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly isInfra: boolean;

  constructor(opts: {
    kind: AiErrorKind;
    message: string;
    statusCode?: number;
    retryable: boolean;
    isInfra: boolean;
  }) {
    super(opts.message);
    this.name = "AiServiceError";
    this.kind = opts.kind;
    this.statusCode = opts.statusCode;
    this.retryable = opts.retryable;
    this.isInfra = opts.isInfra;
  }
}

function extractErrorSnippet(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.startsWith("<")) return "";
  try {
    const parsed = JSON.parse(cleaned) as { error?: { message?: string } | string };
    const msg =
      typeof parsed?.error === "string"
        ? parsed.error
        : typeof parsed?.error?.message === "string"
          ? parsed.error.message
          : "";
    if (msg) return msg.slice(0, 120);
  } catch {
    // 非 JSON 响应体，直接截断摘要
  }
  return cleaned.slice(0, 120);
}

export async function requestBillJson(
  config: AiConfig,
  prompt: string,
  content: BillAiContent,
): Promise<unknown> {
  if (!config.apiKey) {
    throw new AiServiceError({
      kind: "auth",
      message: "AI API Key 未配置",
      retryable: false,
      isInfra: true,
    });
  }
  const endpoint = config.baseURL.replace(/\/$/, "") + "/chat/completions";
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(45_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          { role: "system", content: prompt },
          { role: "user", content },
        ],
        response_format: { type: "json_object" },
      }),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new AiServiceError({
        kind: "timeout",
        message: "AI 请求超时 (45s)",
        retryable: true,
        isInfra: true,
      });
    }
    const detail = err instanceof Error && err.message ? err.message.slice(0, 120) : "网络异常";
    throw new AiServiceError({
      kind: "network",
      message: `AI 网络请求失败: ${detail}`,
      retryable: true,
      isInfra: true,
    });
  }
  if (!res.ok) {
    const rawBody = await res.text().catch(() => "");
    const snippet = extractErrorSnippet(rawBody);
    const suffix = snippet ? `: ${snippet}` : "";
    if (res.status === 429) {
      throw new AiServiceError({
        kind: "rate_limit",
        statusCode: 429,
        message: `AI 接口限流 (HTTP 429)${suffix}`.slice(0, 200),
        retryable: true,
        isInfra: true,
      });
    }
    if (res.status >= 500) {
      throw new AiServiceError({
        kind: "server_error",
        statusCode: res.status,
        message: `AI 服务异常 (HTTP ${res.status})${suffix}`.slice(0, 200),
        retryable: true,
        isInfra: true,
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new AiServiceError({
        kind: "auth",
        statusCode: res.status,
        message: `AI 接口鉴权失败 (HTTP ${res.status})${suffix}`.slice(0, 200),
        retryable: false,
        isInfra: true,
      });
    }
    throw new AiServiceError({
      kind: "http_error",
      statusCode: res.status,
      message: `AI 请求失败 (HTTP ${res.status})${suffix}`.slice(0, 200),
      retryable: false,
      isInfra: true,
    });
  }
  const json = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  const response = json.choices?.[0]?.message?.content;
  if (!response) {
    throw new AiServiceError({
      kind: "invalid_response",
      message: "AI 返回空结果",
      retryable: false,
      isInfra: false,
    });
  }
  try {
    return JSON.parse(response);
  } catch {
    throw new AiServiceError({
      kind: "invalid_response",
      message: "AI 返回内容不是合法 JSON",
      retryable: false,
      isInfra: false,
    });
  }
}
