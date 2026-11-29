// lib/ai-consent.server.ts — T2-13 AI 单独同意查询与服务端硬阻断（server only）。

/// <reference types="@cloudflare/workers-types" />

import { getDb } from './db/client'
import { RpcDomainError } from './api/errors'

export const CURRENT_AI_CONSENT_VERSION = '2026-11-29'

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
 * 判定用户是否已开启且未撤回 AI 智能解析单独同意。
 * - 若数据库尚未执行 0047 迁移（无 ai_consent_at 列），按兼容模式放行；
 * - 0047 迁移后严格校验 `ai_consent_at IS NOT NULL AND ai_consent_revoked_at IS NULL`。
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

export async function assertUserAiConsent(userId?: string): Promise<void> {
  if (!userId) {
    throw new RpcDomainError('AI_CONSENT_REQUIRED', '请先登录并开启 AI 智能账单解析授权')
  }
  const allowed = await hasUserAiConsent(getDb(), userId)
  if (!allowed) {
    throw new RpcDomainError(
      'AI_CONSENT_REQUIRED',
      '请先开启 AI 智能账单解析授权后再使用该功能',
      { current_version: CURRENT_AI_CONSENT_VERSION },
    )
  }
}
