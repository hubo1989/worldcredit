// lib/api/reminders.server.ts — server-side data access for the client
// reminder scheduler (lib/reminders.ts). The scheduler itself stays in the
// browser (it shows local notifications), but all reads/writes to D1 happen
// through these allowlisted functions.

import { query, queryOne, execute, uuid } from '../db'
import { getLoanNextDueDate } from '../utils'
import { buildHolderScopeSql } from './member-scope'

export interface DueBillRow {
  id: string
  due_date: string
  bill_amount: number
  card_id: string
  card_product_id: string | null
  bank_name: string | null
  card_name: string | null
  /** 账单币种（来自卡产品），推送文案据此渲染金额，不能一律标 ¥。 */
  currency: string | null
  /** 卡级别名称覆盖（NULL = 使用卡产品默认名称）。 */
  name_override: string | null
}

export async function getDueBillsForReminders(
  userId: string,
  todayStr: string,
  maxStr: string
): Promise<DueBillRow[]> {
  if (!userId) return []
  const scope = await buildHolderScopeSql('ch', userId)
  const { data, error } = await query<DueBillRow>(
    `SELECT b.id, b.due_date, b.bill_amount, b.card_id,
            cc.card_product_id, cc.name_override, cp.bank_name, cp.card_name, cp.currency
     FROM bills b
     JOIN credit_cards cc ON b.card_id = cc.id
     JOIN card_holders ch ON cc.holder_id = ch.id
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     WHERE ${scope.sql} AND b.status IN ('unpaid', 'partial', 'overdue')
       AND b.due_date >= ? AND b.due_date <= ?`,
    [...scope.params, todayStr, maxStr]
  )
  if (error) throw new Error(error.message)
  return data || []
}

export async function getSentReminderKeys(billIds: string[]): Promise<string[]> {
  if (billIds.length === 0) return []
  const placeholders = billIds.map(() => '?').join(',')
  const { data, error } = await query<{ bill_id: string; remind_type: string }>(
    `SELECT bill_id, remind_type FROM reminder_logs WHERE bill_id IN (${placeholders})`,
    billIds
  )
  if (error) throw new Error(error.message)
  return (data || []).map(l => `${l.bill_id}:${l.remind_type}`)
}

export async function recordBillReminder(billId: string, remindType: string): Promise<void> {
  const { error } = await execute(
    'INSERT INTO reminder_logs (id, bill_id, remind_type) VALUES (?, ?, ?)',
    [uuid(), billId, remindType]
  )
  if (error) throw new Error(error.message)
}

export interface ActiveLoanCard {
  id: string
  holder_id: string
  card_product_id: string | null
  loan_due_day: number
  bank_name: string | null
  card_name: string | null
  /** 贷款币种（来自卡产品），用于贷后金额展示。 */
  currency: string | null
  /** 卡级别名称覆盖（NULL = 使用卡产品默认名称）。 */
  name_override: string | null
}

export async function getActiveLoanCards(userId?: string): Promise<ActiveLoanCard[]> {
  if (!userId) return []
  const scope = await buildHolderScopeSql('ch', userId)
  const { data, error } = await query<ActiveLoanCard>(
    `SELECT cc.id, cc.holder_id, cc.card_product_id, cc.loan_due_day,
            cc.name_override, cp.bank_name, cp.card_name, cp.currency
     FROM credit_cards cc
     JOIN card_holders ch ON cc.holder_id = ch.id
     LEFT JOIN card_products cp ON cc.card_product_id = cp.id
     WHERE ${scope.sql} AND cc.card_type = 'loan' AND cc.status = 'active'`,
    scope.params,
  )
  if (error) throw new Error(error.message)
  return data || []
}

export async function hasLoanReminderLog(
  cardId: string,
  remindType: string,
  remindDate: string
): Promise<boolean> {
  const { data } = await queryOne<{ id: string }>(
    'SELECT id FROM reminder_logs WHERE card_id = ? AND remind_type = ? AND remind_date = ?',
    [cardId, remindType, remindDate]
  )
  return !!data
}

export async function recordLoanReminder(
  cardId: string,
  remindType: string,
  remindDate: string
): Promise<void> {
  const { error } = await execute(
    'INSERT INTO reminder_logs (id, card_id, remind_type, remind_date) VALUES (?, ?, ?, ?)',
    [uuid(), cardId, remindType, remindDate]
  )
  if (error) throw new Error(error.message)
}

// Re-export for local computations shared with the client scheduler.
export { getLoanNextDueDate }
