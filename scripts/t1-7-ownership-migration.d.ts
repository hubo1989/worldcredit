import type { DatabaseSync } from "node:sqlite";

export interface SqliteDbLike {
  raw: DatabaseSync;
}

export type MigrationDbInput = DatabaseSync | SqliteDbLike;

export interface CurrencyFinancialSummary {
  currency: string;
  bill_count: number;
  unpaid_bill_count: number;
  bill_amount_cents: number;
  effective_bill_amount_cents: number;
  paid_amount_cents: number;
  payment_count: number;
  remaining_amount_cents: number;
}

export interface GlobalCountsSnapshot {
  users: number;
  banks: number;
  card_products: number;
  card_holders: number;
  holder_shares_total: number;
  holder_shares_active: number;
  credit_accounts: number;
  credit_cards: number;
  bills: number;
  bill_card_subtotals: number;
  payments: number;
  bill_items: number;
  installment_plans: number;
  recurring_payables: number;
  recurring_payable_payments: number;
  opportunity_accounts: number;
  opportunity_usages: number;
}

export interface PerUserReconciliationSummary {
  user_id: string;
  email: string;
  role: string;
  sync_epoch: number | null;
  owned_holder_count: number;
  shared_holder_count: number;
  accessible_holder_ids: string[];
  accessible_holder_count: number;
  accessible_card_count: number;
  accessible_bill_count: number;
  accessible_payment_count: number;
  accessible_financials_by_currency: CurrencyFinancialSummary[];
}

export interface OwnershipInvariantsSnapshot {
  holders_missing_managed_by_user: number;
  holders_missing_created_by_user: number;
  holders_created_by_differs_from_managed_by: number;
  holders_with_legacy_auth_user_id: number;
  holders_with_unmigrated_auth_user_id: number;
  active_self_shares: number;
  foreign_key_violations: number;
}

export interface ReconciliationSnapshot {
  captured_at: string;
  schema: {
    has_holder_shares: boolean;
    has_sync_epoch: boolean;
    max_sync_seq: number;
  };
  global_counts: GlobalCountsSnapshot;
  global_financials_by_currency: CurrencyFinancialSummary[];
  per_user_summary: PerUserReconciliationSummary[];
  ownership_invariants: OwnershipInvariantsSnapshot;
}

export interface ReconciliationMismatch {
  scope: string;
  key: string;
  before: unknown;
  after: unknown;
}

export interface PerUserReconciliationDelta {
  user_id: string;
  before_holders: string[];
  after_holders: string[];
  before_cards: number;
  after_cards: number;
  before_bills: number;
  after_bills: number;
  before_financials: CurrencyFinancialSummary[];
  after_financials: CurrencyFinancialSummary[];
}

export interface ReconciliationResult {
  passed: boolean;
  expect_per_user_parity: boolean;
  mismatches: ReconciliationMismatch[];
  per_user_deltas: PerUserReconciliationDelta[];
}

export interface OwnershipMigrationOptions {
  apply?: boolean;
  preserveLegacyShares?: boolean;
  clearLegacyAuthUserId?: boolean;
  revokeHolderBinds?: Iterable<string>;
  ownerOverrides?: Record<string, string>;
  defaultOwnerUserId?: string | null;
  alignCreatedByToManagedBy?: boolean;
}

export interface HolderMigrationFix {
  holder_id: string;
  holder_name: string;
  current_managed_by: string | null;
  target_managed_by: string;
  current_created_by: string | null;
  target_created_by: string;
  current_auth_user_id: string | null;
  target_auth_user_id: string | null;
  share_action:
    | "none"
    | "create_share"
    | "already_shared"
    | "respect_existing_non_active_share"
    | "clear_self_bind"
    | "retain_self_bind_for_legacy_readers"
    | "clear_dangling_bind"
    | "revoke_implicit_bind";
  share_id: string | null;
  removed_phase2_creator_user_id: string | null;
  needs_holder_row_update: boolean;
  reasons: string[];
}

export interface OwnershipMigrationPlan {
  options: {
    preserve_legacy_shares: boolean;
    clear_legacy_auth_user_id: boolean;
    revoke_holder_binds: string[];
    owner_overrides: Record<string, string>;
    default_owner_user_id: string | null;
    align_created_by_to_managed_by: boolean;
  };
  anomalies: {
    dangling_managed_by: string[];
    dangling_created_by: string[];
    created_by_managed_by_mismatches: Array<{
      holder_id: string;
      created_by: string | null;
      managed_by: string | null;
    }>;
    dangling_auth_user_ids: Array<{ holder_id: string; auth_user_id: string }>;
    legacy_auth_bindings: Array<{
      holder_id: string;
      managed_by: string;
      auth_user_id: string;
    }>;
  };
  unresolvable_holders: Array<{
    holder_id: string;
    holder_name: string;
    current_managed_by: string | null;
    current_created_by: string | null;
  }>;
  holder_fixes: HolderMigrationFix[];
  self_shares_to_delete: Array<{
    id: string;
    holder_id: string;
    grantee_user_id: string;
  }>;
  missing_sync_upsert_estimate: number;
  has_changes: boolean;
}

export interface AppliedMigrationSummary {
  shares_created: number;
  holders_updated: number;
  self_shares_deleted: number;
  tombstones_emitted: number;
  sync_upserts_backfilled: number;
  sync_epochs_bumped: string[];
}

export interface OwnershipMigrationReport {
  mode: "dry-run" | "apply";
  before: ReconciliationSnapshot;
  after: ReconciliationSnapshot;
  plan: OwnershipMigrationPlan;
  applied: AppliedMigrationSummary;
  reconciliation: ReconciliationResult;
}

export function openLocalDatabase(persistDir: string): DatabaseSync;
export function openDatabaseFile(dbPath: string): DatabaseSync;
export function applyLocalMigrations(
  dbOrWrapper: MigrationDbInput,
  dir?: string,
  upToFile?: string | null,
  options?: { fromMigration?: string | null },
): string[];
export function captureReconciliationSnapshot(
  dbOrWrapper: MigrationDbInput,
): ReconciliationSnapshot;
export function compareReconciliationSnapshots(
  before: ReconciliationSnapshot,
  after: ReconciliationSnapshot,
  options?: {
    expectPerUserParity?: boolean;
    checkPostMigrationInvariants?: boolean;
    requireClearedLegacyAuthUserId?: boolean;
  },
): ReconciliationResult;
export function auditOwnershipMigration(
  dbOrWrapper: MigrationDbInput,
  options?: OwnershipMigrationOptions,
): OwnershipMigrationPlan;
export function runOwnershipMigration(
  dbOrWrapper: MigrationDbInput,
  options?: OwnershipMigrationOptions,
): OwnershipMigrationReport;
export function generateMigrationSql(
  dbOrWrapper: MigrationDbInput,
  options?: OwnershipMigrationOptions,
): string;
