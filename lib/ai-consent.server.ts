// lib/ai-consent.server.ts — T2-13 AI 单独同意查询与服务端硬阻断（server only）。

/// <reference types="@cloudflare/workers-types" />

import { getDb } from './db/client'
import { RpcDomainError } from './api/errors'

export const CURRENT_AI_CONSENT_VERSION = '2026-11-29'

/** 引入 AI 同意列的迁移编号（仅用于「尚未迁移」的错误文案，避免各处硬编码）。 */
export const AI_CONSENT_MIGRATION_ID = '0049'

export interface AiConsentState {
  granted: boolean
  version: string | null
  consented_at: string | null
  revoked_at: string | null
  current_version: string
}

const aiConsentColumnReady = new WeakMap<object, Promise<boolean>>()

export async function hasAiConsentColumns(db: D1Database): Promise<boolean> {
  const key = db as unknown as object
  const cached = aiConsentColumnReady.get(key)
  if (cached) return cached
  const pending = (async () => {
    try {
      const { results } = await db
        .prepare("SELECT name FROM pragma_table_info('users')")
        .all<{ name: string }>()
      const cols = new Set((results ?? []).map((r) => r.name))
      return cols.has('ai_consent_at') && cols.has('ai_consent_revoked_at')
    } catch {
      return false
    }
  })()
  aiConsentColumnReady.set(key, pending)
  return pending
}

/**
 * 严格判定（迁移未落地时视为「未同意」）。
 *
 * 邮件入库等无人值守链路使用本函数：宁可把邮件落成待手动填写草稿，
 * 也不能在同意记录表缺失时默认放行、把账单内容发给第三方 AI。
 */
export async function hasUserAiConsentStrict(db: D1Database, userId: string): Promise<boolean> {
  if (!userId) return false
  if (!(await hasAiConsentColumns(db))) return false
  return hasUserAiConsent(db, userId)
}

/**
 * 判定用户是否已开启且未撤回 AI 智能解析单独同意。
 * - 若数据库尚未执行 0049 迁移（无 ai_consent_at 列），按兼容模式放行；
 * - 0049 迁移后严格校验 `ai_consent_at IS NOT NULL AND ai_consent_revoked_at IS NULL`。
 */
export async function hasUserAiConsent(db: D1Database, userId: string): Promise<boolean> {
  if (!userId) return false
  if (!(await hasAiConsentColumns(db))) return true
  const row = await db
    .prepare('SELECT ai_consent_at, ai_consent_revoked_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{ ai_consent_at: string | null; ai_consent_revoked_at: string | null }>()
  if (!row) return false
  return Boolean(row.ai_consent_at) && !row.ai_consent_revoked_at
}

export async function getUserAiConsentState(db: D1Database, userId: string): Promise<AiConsentState> {
  if (!(await hasAiConsentColumns(db))) {
    return {
      granted: true,
      version: null,
      consented_at: null,
      revoked_at: null,
      current_version: CURRENT_AI_CONSENT_VERSION,
    }
  }
  const row = await db
    .prepare('SELECT ai_consent_version, ai_consent_at, ai_consent_revoked_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{
      ai_consent_version: string | null
      ai_consent_at: string | null
      ai_consent_revoked_at: string | null
    }>()
  const granted = Boolean(row?.ai_consent_at) && !row?.ai_consent_revoked_at
  return {
    granted,
    version: row?.ai_consent_version ?? null,
    consented_at: row?.ai_consent_at ?? null,
    revoked_at: row?.ai_consent_revoked_at ?? null,
    current_version: CURRENT_AI_CONSENT_VERSION,
  }
}

/**
 * AI 调用点守卫（全量核对，勿新增未覆盖的调用点）：
 * - lib/email-core/ingest.ts：邮件（Email Routing / Gmail）入库解析 → hasUserAiConsentStrict
 * - lib/api/gmail.server.ts：Gmail 同步两条入口 → assertUserAiConsent
 * - lib/api/billDrafts.server.ts：草稿创建 / 重新解析 → assertUserAiConsent
 * - lib/api/ai.server.ts：aiComplete 的 bill_text / card_text（用户内容解析）→ assertUserAiConsent
 *   （bank / card_product 仅补全公共目录信息，不携带用户账单或附件内容，不在单独同意范围内）
 */
export async function assertUserAiConsent(userId?: string): Promise<void> {
  if (!userId) {
    throw new RpcDomainError('AI_CONSENT_REQUIRED', '请先登录并开启 AI 智能账单解析授权')
  }
  const db = getDb()
  if (!(await hasAiConsentColumns(db))) {
    // 迁移未落地时不能静默放行：否则「未同意」形同虚设，AI 会在用户不知情下拿到账单内容
    throw new RpcDomainError(
      'PRECONDITION_FAILED',
      `AI 同意记录表结构尚未迁移（${AI_CONSENT_MIGRATION_ID}）`,
    )
  }
  const allowed = await hasUserAiConsent(db, userId)
  if (!allowed) {
    throw new RpcDomainError(
      'AI_CONSENT_REQUIRED',
      '请先开启 AI 智能账单解析授权后再使用该功能',
      { current_version: CURRENT_AI_CONSENT_VERSION },
    )
  }
}

/**
 * 授予 / 撤回 AI 同意（服务端唯一写入口）。
 *
 * 同意版本一律由服务端写入 CURRENT_AI_CONSENT_VERSION，
 * 绝不接受客户端传入的 version——同意记录是合规审计凭据，客户端可篡改的版本号没有审计价值。
 */
export async function setUserAiConsent(
  db: D1Database,
  userId: string,
  granted: boolean,
): Promise<AiConsentState> {
  if (!(await hasAiConsentColumns(db))) {
    throw new RpcDomainError(
      'PRECONDITION_FAILED',
      `AI 同意记录表结构尚未迁移（${AI_CONSENT_MIGRATION_ID}）`,
    )
  }
  const nowIso = new Date().toISOString()
  if (granted) {
    await db
      .prepare(
        `UPDATE users
         SET ai_consent_version = ?, ai_consent_at = ?, ai_consent_revoked_at = NULL
         WHERE id = ?`,
      )
      .bind(CURRENT_AI_CONSENT_VERSION, nowIso, userId)
      .run()
  } else {
    await db
      .prepare('UPDATE users SET ai_consent_revoked_at = ? WHERE id = ?')
      .bind(nowIso, userId)
      .run()
  }
  return getUserAiConsentState(db, userId)
}
