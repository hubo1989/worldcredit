// lib/opportunities/scope.server.ts — unified actor → holder universe and
// object-level authorization for the opportunity ledger (W1 / T1-2 / T1-3).
//
// Scope rules apply identically to BOTH admin and member:
//   h.managed_by = actor.user_id OR EXISTS (active holder_shares for actor.user_id)
// “Not found” and “not yours” are the same error so private objects cannot
// be probed.

import { getDb } from '../db/client'
import { buildHolderScopeSql, holderScopeSql } from '../api/member-scope'
import type { OpportunityActor } from './types'
import { forbiddenOrNotFound, invalidId } from './errors'

/** All holder ids the actor may see. Empty array is a valid, load-bearing state. */
export async function resolveOpportunityScope(actor: OpportunityActor): Promise<string[]> {
  const db = getDb()
  const scope = await buildHolderScopeSql('h', actor.user_id)
  const rows = await db
    .prepare(`SELECT h.id FROM card_holders h WHERE ${scope.sql}`)
    .bind(...scope.params)
    .all<{ id: string }>()
  return rows.results.map((r) => r.id)
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    throw invalidId(value, field)
  }
  return value
}

/**
 * Synchronous holder-scope predicate (requires 0046 holder_shares table).
 * Prefer `holderScopePredicateAsync` inside async DB functions for pre-0046 compat.
 */
export function holderScopePredicate(actor: OpportunityActor): { sql: string; binds: unknown[] } {
  const { sql, params } = holderScopeSql('h', actor.user_id)
  return { sql, binds: params }
}

/** Migration-safe async holder-scope predicate (unified across admin & member). */
export async function holderScopePredicateAsync(
  actor: OpportunityActor,
): Promise<{ sql: string; binds: unknown[] }> {
  const { sql, params } = await buildHolderScopeSql('h', actor.user_id)
  return { sql, binds: params }
}

async function findScopedHolder(
  sql: string,
  binds: unknown[],
): Promise<Record<string, unknown> | null> {
  const { results } = await getDb()
    .prepare(sql)
    .bind(...binds)
    .all<Record<string, unknown>>()
  return results[0] ?? null
}

export interface ScopedAccount {
  id: string
  definition_id: string
  holder_id: string
  scope_kind: 'card' | 'holder'
  scope_key: string
}

/** Loads the account only when its holder is in the actor's scope. */
export async function assertAccountAccess(
  accountId: unknown,
  actor: OpportunityActor,
): Promise<ScopedAccount> {
  const id = requireId(accountId, 'account_id')
  const scope = await holderScopePredicateAsync(actor)
  const row = await findScopedHolder(
    `SELECT a.id, a.definition_id, a.holder_id, a.scope_kind, a.scope_key
     FROM opportunity_accounts a
     JOIN card_holders h ON h.id = a.holder_id
     WHERE a.id = ? AND ${scope.sql}
     LIMIT 1`,
    [id, ...scope.binds],
  )
  if (!row) throw forbiddenOrNotFound('account')
  return row as unknown as ScopedAccount
}

export interface ScopedCard {
  id: string
  holder_id: string
}

/** Loads the card only when its holder is in the actor's scope. */
export async function assertCardAccess(
  cardId: unknown,
  actor: OpportunityActor,
): Promise<ScopedCard> {
  const id = requireId(cardId, 'card_id')
  const scope = await holderScopePredicateAsync(actor)
  const row = await findScopedHolder(
    `SELECT c.id, c.holder_id
     FROM credit_cards c
     JOIN card_holders h ON h.id = c.holder_id
     WHERE c.id = ? AND ${scope.sql}
     LIMIT 1`,
    [id, ...scope.binds],
  )
  if (!row) throw forbiddenOrNotFound('card')
  return row as unknown as ScopedCard
}

export interface ScopedUsage {
  id: string
  account_id: string
  cycle_id: string
  card_id: string
  status: 'active' | 'voided'
}

/** Loads the usage via its account's holder scope. */
export async function assertUsageAccess(
  usageId: unknown,
  actor: OpportunityActor,
): Promise<ScopedUsage> {
  const id = requireId(usageId, 'usage_id')
  const scope = await holderScopePredicateAsync(actor)
  const row = await findScopedHolder(
    `SELECT u.id, u.account_id, u.cycle_id, u.card_id, u.status
     FROM opportunity_usages u
     JOIN opportunity_accounts a ON a.id = u.account_id
     JOIN card_holders h ON h.id = a.holder_id
     WHERE u.id = ? AND ${scope.sql}
     LIMIT 1`,
    [id, ...scope.binds],
  )
  if (!row) throw forbiddenOrNotFound('usage')
  return row as unknown as ScopedUsage
}
