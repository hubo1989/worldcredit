// lib/api/banks.server.ts — 平台公共目录 + 用户私有银行目录（W1 / T4-2）。
import { batch, query, queryOne, uuid, now } from '../db'
import { hasColumns } from '../db/schema-capabilities'
import { MemberScopeError } from './member-scope'
import { RpcDomainError } from './errors'
import type { CardProduct } from '../types'

export interface BankOption {
  id: string
  name: string
  is_private?: boolean
}

export interface BankItem {
  id: string
  name: string
  short_name?: string | null
  quota_mode?: string | null
  statement_mode?: string | null
  is_private?: boolean
}

export interface CreatePrivateBankInput {
  name: string
  short_name?: string | null
  currency?: string
  country?: string
}

export interface CreatePrivateBankResult {
  bank: BankItem
  card_product: CardProduct
  reused: boolean
}

/** 启用中的银行（公共目录 + 当前用户私有银行），按名称排序。 */
export async function getBankNames(userId?: string): Promise<BankOption[]> {
  const hasPrivate = await hasColumns('banks', ['owner_user_id', 'display_name'])
  if (!hasPrivate) {
    const { data, error } = await query<BankOption>(
      'SELECT id, name FROM banks WHERE is_active = 1 ORDER BY name'
    )
    if (error) throw new Error(error.message)
    return data ?? []
  }

  const sql = userId
    ? `SELECT id, COALESCE(display_name, name) AS name,
              CASE WHEN owner_user_id IS NOT NULL THEN 1 ELSE 0 END AS is_private_num
       FROM banks
       WHERE is_active = 1 AND (owner_user_id IS NULL OR owner_user_id = ?)
       ORDER BY name`
    : `SELECT id, COALESCE(display_name, name) AS name, 0 AS is_private_num
       FROM banks
       WHERE is_active = 1 AND owner_user_id IS NULL
       ORDER BY name`
  const { data, error } = await query<{ id: string; name: string; is_private_num: number }>(
    sql,
    userId ? [userId] : [],
  )
  if (error) throw new Error(error.message)
  return (data ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    is_private: row.is_private_num === 1,
  }))
}

/** 启用中的完整银行列表（公共目录 + 当前用户私有银行），含简称与额度/账单模式。 */
export async function getBanks(userId?: string): Promise<BankItem[]> {
  const hasPrivate = await hasColumns('banks', ['owner_user_id', 'display_name'])
  if (!hasPrivate) {
    const { data, error } = await query<BankItem>(
      'SELECT id, name, short_name, quota_mode, statement_mode FROM banks WHERE is_active = 1 ORDER BY name'
    )
    if (error) throw new Error(error.message)
    return data ?? []
  }

  const sql = userId
    ? `SELECT id, COALESCE(display_name, name) AS name, short_name, quota_mode, statement_mode,
              CASE WHEN owner_user_id IS NOT NULL THEN 1 ELSE 0 END AS is_private_num
       FROM banks
       WHERE is_active = 1 AND (owner_user_id IS NULL OR owner_user_id = ?)
       ORDER BY name`
    : `SELECT id, COALESCE(display_name, name) AS name, short_name, quota_mode, statement_mode,
              0 AS is_private_num
       FROM banks
       WHERE is_active = 1 AND owner_user_id IS NULL
       ORDER BY name`
  const { data, error } = await query<
    Omit<BankItem, 'is_private'> & { is_private_num: number }
  >(sql, userId ? [userId] : [])
  if (error) throw new Error(error.message)
  return (data ?? []).map(({ is_private_num, ...rest }) => ({
    ...rest,
    is_private: is_private_num === 1,
  }))
}

/**
 * 创建用户私有银行及默认私有卡产品（支撑 T4-2 目录外“其他银行”）。
 * - 命中平台公共银行：返回 409 CONFLICT 引导选用公共目录；
 * - 命中本人已有私有银行：直接复用返回 reused=true；
 * - 其他用户不可见、不污染平台公共目录。
 */
export async function createPrivateBank(
  input: CreatePrivateBankInput,
  userId?: string,
): Promise<CreatePrivateBankResult> {
  if (!userId) throw new MemberScopeError('未登录，无法创建私有银行')
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RpcDomainError('VALIDATION_FAILED', '缺少私有银行信息')
  }
  const trimmedName = typeof input.name === 'string' ? input.name.trim() : ''
  if (trimmedName.length < 1 || trimmedName.length > 30) {
    throw new RpcDomainError('VALIDATION_FAILED', '银行名称长度须在 1–30 个字符之间')
  }
  const rawShort = typeof input.short_name === 'string' ? input.short_name.trim() : ''
  if (rawShort.length > 10) {
    throw new RpcDomainError('VALIDATION_FAILED', '银行简称不能超过 10 个字符')
  }
  const shortName = rawShort || trimmedName.slice(0, 10)
  const currency = (typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '') || 'CNY'
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new RpcDomainError('VALIDATION_FAILED', '币种必须是 3 位大写字母（如 CNY、USD）')
  }
  const country = (typeof input.country === 'string' ? input.country.trim().toUpperCase() : '') || 'CN'
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new RpcDomainError('VALIDATION_FAILED', '国家/地区必须是 2 位大写字母（如 CN、US）')
  }

  const [banksReady, productsReady] = await Promise.all([
    hasColumns('banks', ['owner_user_id', 'display_name']),
    hasColumns('card_products', ['owner_user_id']),
  ])
  if (!banksReady || !productsReady) {
    throw new RpcDomainError('PRECONDITION_FAILED', '私有银行数据迁移（0046）尚未就绪')
  }

  const normalizedKey = trimmedName.toLowerCase()

  // 1. 禁止与平台公共银行重名
  const { data: existingPublic, error: pubErr } = await queryOne<{ id: string; name: string }>(
    `SELECT id, COALESCE(display_name, name) AS name
     FROM banks
     WHERE owner_user_id IS NULL AND is_active = 1 AND lower(COALESCE(display_name, name)) = ?
     LIMIT 1`,
    [normalizedKey],
  )
  if (pubErr) throw new Error(pubErr.message)
  if (existingPublic) {
    throw new RpcDomainError('CONFLICT', `「${existingPublic.name}」已在公共银行目录中，请直接选择`, {
      existing_bank_id: existingPublic.id,
      existing_bank_name: existingPublic.name,
    })
  }

  // 2. 命中本人已有私有银行：直接复用
  const { data: existingPrivate, error: privErr } = await queryOne<{
    id: string
    name: string
    display_name: string | null
    short_name: string | null
    quota_mode: string | null
    statement_mode: string | null
  }>(
    `SELECT id, name, display_name, short_name, quota_mode, statement_mode
     FROM banks
     WHERE owner_user_id = ? AND lower(COALESCE(display_name, name)) = ?
     LIMIT 1`,
    [userId, normalizedKey],
  )
  if (privErr) throw new Error(privErr.message)
  if (existingPrivate) {
    const { data: existingProduct } = await queryOne<Record<string, unknown>>(
      `SELECT * FROM card_products
       WHERE owner_user_id = ? AND bank_id = ? AND is_active = 1
       ORDER BY created_at ASC LIMIT 1`,
      [userId, existingPrivate.id],
    )
    let productRow = existingProduct
    if (!productRow) {
      const productId = uuid()
      const ts = now()
      const { error: insertProdErr } = await batch([
        {
          sql: `INSERT INTO card_products
                (id, country, bank_id, bank_name, card_name, currency, payment_due_type, payment_due_value, annual_fee, is_active, owner_user_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'after_billing', 20, 0, 1, ?, ?)`,
          params: [productId, country, existingPrivate.id, existingPrivate.display_name ?? trimmedName, '标准信用卡', currency, userId, ts],
        },
      ])
      if (insertProdErr) throw new Error(insertProdErr.message)
      const fetched = await queryOne<Record<string, unknown>>('SELECT * FROM card_products WHERE id = ?', [productId])
      productRow = fetched.data
    }
    return {
      bank: {
        id: existingPrivate.id,
        name: existingPrivate.display_name ?? trimmedName,
        short_name: existingPrivate.short_name,
        quota_mode: existingPrivate.quota_mode,
        statement_mode: existingPrivate.statement_mode,
        is_private: true,
      },
      card_product: {
        ...(productRow as unknown as CardProduct),
        is_active: productRow?.is_active === 1 || productRow?.is_active === true,
      },
      reused: true,
    }
  }

  // 3. 原子创建私有银行与默认私有卡产品
  const bankId = uuid()
  const productId = uuid()
  const ts = now()
  const uniqueInternalName = `priv:${userId}:${normalizedKey}`

  const { error: batchErr } = await batch([
    {
      sql: `INSERT INTO banks
            (id, name, display_name, short_name, full_name, country, quota_mode, statement_mode, is_active, owner_user_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'independent', 'independent', 1, ?, ?)`,
      params: [bankId, uniqueInternalName, trimmedName, shortName, trimmedName, country, userId, ts],
    },
    {
      sql: `INSERT INTO card_products
            (id, country, bank_id, bank_name, card_name, currency, payment_due_type, payment_due_value, annual_fee, is_active, owner_user_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'after_billing', 20, 0, 1, ?, ?)`,
      params: [productId, country, bankId, trimmedName, '标准信用卡', currency, userId, ts],
    },
  ])
  if (batchErr) throw new Error(batchErr.message)

  const { data: createdProduct } = await queryOne<Record<string, unknown>>(
    'SELECT * FROM card_products WHERE id = ?',
    [productId],
  )
  return {
    bank: {
      id: bankId,
      name: trimmedName,
      short_name: shortName,
      quota_mode: 'independent',
      statement_mode: 'independent',
      is_private: true,
    },
    card_product: {
      ...(createdProduct as unknown as CardProduct),
      is_active: true,
    },
    reused: false,
  }
}
