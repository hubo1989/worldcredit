// lib/account-deletion.server.ts — T2-6 全量级联销户（重认证、Apple/Google 吊销、R2 清零、D1 全表清零、匿名审计）。

import { getDb, getWorkerEnv } from './db/client'
import { hasColumns, hasTable } from './db/schema-capabilities'
import { pbkdf2Verify } from './auth-crypto'
import { hmacSign } from './hmac'
import { toB64Url } from './base64url'
import { verifyAndConsumeAuthCode } from './auth-codes.server'
import { sha256EmailHash } from './email/sender.server'
import { verifyGoogleIdToken } from './google-id-token'
import { decryptAppleRefreshToken } from './apple/token-crypto'
import {
  exchangeAppleAuthorizationCode,
  resolveAppleOAuthConfig,
  revokeAppleToken,
  verifyAppleIdToken,
} from './apple/oauth.server'
import { revokeGoogleTokensBestEffort } from './api/gmail.server'

export interface DeleteAccountCredentials {
  password?: string
  otp_code?: string
  apple_id_token?: string
  apple_authorization_code?: string
  apple_nonce?: string
  google_id_token?: string
  google_nonce?: string
}

export type DeleteAccountResult =
  | {
      ok: true
      r2_objects_deleted: number
      apple_revoke_status: 'not_applicable' | 'revoked' | 'failed'
      gmail_revoke_status: 'not_applicable' | 'revoked' | 'partial_failed'
    }
  | {
      ok: false
      status: number
      code: string
      error: string
    }

interface UserDeletionRow {
  id: string
  email: string
  password_hash: string
  role: string
  google_sub: string | null
  apple_sub: string | null
  apple_refresh_token_enc: string | null
}

async function verifyReauth(
  user: UserDeletionRow,
  creds: DeleteAccountCredentials,
): Promise<{ ok: true; freshAppleRefreshToken?: string } | { ok: false; status: number; code: string; error: string }> {
  const hasPassword =
    Boolean(user.password_hash) &&
    !user.password_hash.startsWith('google:') &&
    !user.password_hash.startsWith('apple:')
  const hasApple = Boolean(user.apple_sub) || user.password_hash.startsWith('apple:')
  const hasGoogle = Boolean(user.google_sub) || user.password_hash.startsWith('google:')

  // 1. 密码重认证
  if (typeof creds.password === 'string' && creds.password.length > 0 && hasPassword) {
    const valid = await pbkdf2Verify(creds.password, user.password_hash)
    if (!valid) {
      return { ok: false, status: 401, code: 'REAUTH_FAILED', error: '当前登录密码错误，无法注销账号' }
    }
    return { ok: true }
  }

  // 2. 一次性邮箱验证码重认证
  if (typeof creds.otp_code === 'string' && creds.otp_code.trim().length > 0) {
    const verified = await verifyAndConsumeAuthCode({
      email: user.email,
      purpose: 'delete_account',
      code: creds.otp_code.trim(),
    })
    if (!verified.ok) {
      return {
        ok: false,
        status: verified.status,
        code: 'REAUTH_FAILED',
        error: verified.message,
      }
    }
    return { ok: true }
  }

  // 3. Apple 重认证（支持传入新鲜 apple_id_token 和/或 apple_authorization_code）
  if (hasApple && (creds.apple_id_token || creds.apple_authorization_code)) {
    const appleCfg = resolveAppleOAuthConfig()
    let verifiedSub: string | null = null
    if (creds.apple_id_token) {
      const idRes = await verifyAppleIdToken(creds.apple_id_token, {
        clientIds: appleCfg.allowedClientIds,
        ...(creds.apple_nonce ? { nonce: creds.apple_nonce } : {}),
      })
      if (!idRes.ok) {
        return { ok: false, status: 401, code: 'REAUTH_FAILED', error: `Apple 身份重认证失败: ${idRes.reason}` }
      }
      verifiedSub = idRes.identity.sub
    }

    let freshAppleRefreshToken: string | undefined
    if (creds.apple_authorization_code) {
      const exchanged = await exchangeAppleAuthorizationCode(creds.apple_authorization_code, appleCfg)
      if (!exchanged.ok) {
        return { ok: false, status: 502, code: 'APPLE_REAUTH_FAILED', error: 'Apple 授权校验失败，请重试' }
      }
      freshAppleRefreshToken = exchanged.refreshToken
      if (exchanged.idToken) {
        const tokenIdRes = await verifyAppleIdToken(exchanged.idToken, {
          clientIds: appleCfg.allowedClientIds,
        })
        if (!tokenIdRes.ok) {
          return { ok: false, status: 401, code: 'REAUTH_FAILED', error: 'Apple 返回的身份令牌校验失败' }
        }
        verifiedSub = tokenIdRes.identity.sub
      }
    }

    const expectedSub = user.apple_sub || (user.password_hash.startsWith('apple:') ? user.password_hash.slice(6) : null)
    if (!verifiedSub || (expectedSub && verifiedSub !== expectedSub)) {
      return { ok: false, status: 401, code: 'REAUTH_FAILED', error: 'Apple 账号与当前登录账号不匹配' }
    }
    return { ok: true, freshAppleRefreshToken }
  }

  // 4. Google 重认证
  if (hasGoogle && creds.google_id_token) {
    const allowedClientIds = [
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_IOS_CLIENT_ID,
      String(getWorkerEnv().GOOGLE_CLIENT_ID ?? ''),
      String(getWorkerEnv().GOOGLE_IOS_CLIENT_ID ?? ''),
    ].filter(Boolean)
    const verified = await verifyGoogleIdToken(creds.google_id_token, {
      clientId: allowedClientIds,
      ...(creds.google_nonce ? { nonce: creds.google_nonce } : {}),
    })
    if (!verified.ok) {
      return { ok: false, status: 401, code: 'REAUTH_FAILED', error: `Google 身份重认证失败: ${verified.reason}` }
    }
    const expectedSub = user.google_sub || (user.password_hash.startsWith('google:') ? user.password_hash.slice(7) : null)
    if (
      (expectedSub && verified.identity.sub !== expectedSub) ||
      verified.identity.email.toLowerCase() !== user.email.toLowerCase()
    ) {
      return { ok: false, status: 401, code: 'REAUTH_FAILED', error: 'Google 账号与当前登录账号不匹配' }
    }
    return { ok: true }
  }

  return {
    ok: false,
    status: 400,
    code: 'REAUTH_REQUIRED',
    error: '删除账号前需要完成重新认证（请输入密码、邮箱验证码或重新完成第三方登录验证）',
  }
}

async function cleanupUserR2Objects(db: D1Database, userId: string): Promise<number> {
  const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined
  if (!bucket) return 0

  const keys = new Set<string>()

  // 1. 精确收集 record_attachments.storage_path
  const attRes = await db
    .prepare(
      `SELECT storage_path FROM record_attachments
       WHERE uploaded_by = ?
          OR (record_type = 'draft' AND record_id IN (SELECT id FROM bill_import_drafts WHERE created_by = ?))
          OR (record_type = 'bill' AND record_id IN (
            SELECT b.id FROM bills b
            JOIN credit_cards cc ON cc.id = b.card_id
            JOIN card_holders ch ON ch.id = cc.holder_id
            WHERE ch.managed_by = ?
          ))
          OR (record_type = 'card' AND record_id IN (
            SELECT cc.id FROM credit_cards cc
            JOIN card_holders ch ON ch.id = cc.holder_id
            WHERE ch.managed_by = ?
          ))
          OR (record_type = 'holder' AND record_id IN (SELECT id FROM card_holders WHERE managed_by = ?))`,
    )
    .bind(userId, userId, userId, userId, userId)
    .all<{ storage_path: string }>()
  for (const row of attRes.results ?? []) {
    if (row.storage_path) keys.add(row.storage_path)
  }

  // 2. 精确收集 gmail_sync_messages.raw_r2_key
  const gmailRes = await db
    .prepare('SELECT raw_r2_key FROM gmail_sync_messages WHERE user_id = ? AND raw_r2_key IS NOT NULL')
    .bind(userId)
    .all<{ raw_r2_key: string }>()
  for (const row of gmailRes.results ?? []) {
    if (row.raw_r2_key) keys.add(row.raw_r2_key)
  }

  // 3. 扫描用户前缀兜底（draft-files/{uid}/ 与 gmail-raw/{uid}/）
  for (const prefix of [`draft-files/${userId}/`, `gmail-raw/${userId}/`]) {
    let cursor: string | undefined
    do {
      const listed = await bucket.list({ prefix, cursor })
      for (const obj of listed.objects) {
        if (obj.key) keys.add(obj.key)
      }
      cursor = listed.truncated ? listed.cursor : undefined
    } while (cursor)
  }

  const allKeys = Array.from(keys)
  let deleted = 0
  for (let i = 0; i < allKeys.length; i += 1000) {
    const chunk = allKeys.slice(i, i + 1000)
    await bucket.delete(chunk)
    deleted += chunk.length
  }
  return deleted
}

/**
 * 执行全量级联销户（严格遵循 Architecture §3.4 40 步拓扑序）：
 * 1. 校验账号存在性 & 管理员共享目录保护；
 * 2. 执行二次重认证；
 * 3. 吊销 Apple / Google OAuth 令牌（Apple 吊销失败中止并返 502，保护用户可安全重试）；
 * 4. 清空 R2 附件与原始邮件；
 * 5. D1 单事务 db.batch 按叶→根拓扑顺序清零全部用户表，删除 users，清理 sync_changes，写匿名审计记录。
 */
export async function executeAccountDeletion(
  userId: string,
  creds: DeleteAccountCredentials,
): Promise<DeleteAccountResult> {
  const db = getDb()
  const [hasAppleCols, hasGoogleCol, hasPurgeLocks, hasHolderShares, hasPrivateCatalog, hasAuthCodes, hasEmailLogs, hasAuditTable] =
    await Promise.all([
      hasColumns('users', ['apple_sub', 'apple_refresh_token_enc']),
      hasColumns('users', ['google_sub']),
      hasTable('_cascade_purge_locks'),
      hasTable('holder_shares'),
      hasColumns('banks', ['owner_user_id']),
      hasTable('auth_verification_codes'),
      hasTable('email_delivery_logs'),
      hasTable('account_deletion_audit_logs'),
    ])

  const userSelect = [
    'id',
    'email',
    'password_hash',
    'role',
    hasGoogleCol ? 'google_sub' : 'NULL AS google_sub',
    hasAppleCols ? 'apple_sub' : 'NULL AS apple_sub',
    hasAppleCols ? 'apple_refresh_token_enc' : 'NULL AS apple_refresh_token_enc',
  ].join(', ')

  const user = await db
    .prepare(`SELECT ${userSelect} FROM users WHERE id = ? LIMIT 1`)
    .bind(userId)
    .first<UserDeletionRow>()

  if (!user) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: '账号不存在或已被删除' }
  }

  // 保护持有平台共享目录创建记录的管理员账号
  const sharedDef = await db
    .prepare("SELECT id FROM opportunity_definitions WHERE visibility = 'shared' AND created_by = ? LIMIT 1")
    .bind(userId)
    .first<{ id: string }>()
  if (sharedDef) {
    return {
      ok: false,
      status: 409,
      code: 'ADMIN_ACCOUNT_PROTECTED',
      error: '该管理员账号名下关联平台共享目录定义，禁止自助注销',
    }
  }

  // 1. 重认证
  const reauth = await verifyReauth(user, creds)
  if (!reauth.ok) return reauth

  // 2. Apple OAuth 令牌吊销（若绑定了 Apple 登录）
  const providers: string[] = []
  if (!user.password_hash.startsWith('google:') && !user.password_hash.startsWith('apple:')) {
    providers.push('password')
  }
  if (user.google_sub || user.password_hash.startsWith('google:')) providers.push('google')
  const isAppleAccount = Boolean(user.apple_sub) || user.password_hash.startsWith('apple:')
  if (isAppleAccount) providers.push('apple')

  let appleRevokeStatus: 'not_applicable' | 'revoked' | 'failed' = 'not_applicable'
  if (isAppleAccount) {
    const appleCfg = resolveAppleOAuthConfig()
    let tokenToRevoke = reauth.freshAppleRefreshToken ?? null
    if (!tokenToRevoke && user.apple_refresh_token_enc) {
      const secret = String(getWorkerEnv().SESSION_SECRET ?? '')
      tokenToRevoke = await decryptAppleRefreshToken(user.apple_refresh_token_enc, userId, secret)
    }
    if (!tokenToRevoke) {
      return {
        ok: false,
        status: 400,
        code: 'APPLE_REAUTH_REQUIRED',
        error: '请重新通过 Apple 登录授权以完成令牌吊销',
      }
    }
    const revoked = await revokeAppleToken(tokenToRevoke, appleCfg, 'refresh_token')
    if (!revoked.ok) {
      return {
        ok: false,
        status: 502,
        code: 'APPLE_REVOKE_FAILED',
        error: 'Apple 授权吊销服务暂时不可用，未删除任何数据，请稍后重试',
      }
    }
    appleRevokeStatus = 'revoked'
  }

  // 3. Gmail OAuth 令牌吊销（如有历史连接）
  const gmailConns = await db
    .prepare('SELECT refresh_token_enc, access_token_enc FROM gmail_connections WHERE user_id = ?')
    .bind(userId)
    .all<{ refresh_token_enc: string | null; access_token_enc: string | null }>()
  const gmailRevokeStatus = await revokeGoogleTokensBestEffort(gmailConns.results ?? [])

  // 4. R2 附件与原始邮件对象清理
  const r2ObjectsDeleted = await cleanupUserR2Objects(db, userId)

  // 5. 统计核心待删行数用于匿名审计记录
  const [holdersCnt, cardsCnt, billsCnt] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS n FROM card_holders WHERE managed_by = ?').bind(userId).first<{ n: number }>(),
    db
      .prepare('SELECT COUNT(*) AS n FROM credit_cards WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)')
      .bind(userId)
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM bills
         WHERE card_id IN (
           SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId)
      .first<{ n: number }>(),
  ])
  const ownedHolders = await db
    .prepare('SELECT id FROM card_holders WHERE managed_by = ?')
    .bind(userId)
    .all<{ id: string }>()
  const ownedHolderIds = (ownedHolders.results ?? []).map((r) => r.id)

  const recipientHash = await sha256EmailHash(user.email)
  const userIdHash = toB64Url(await hmacSign(`account-delete-audit/v1:${userId}`))
  const completedAt = new Date().toISOString()

  // 6. D1 全量 42 张表拓扑逆序级联清零（单次隐式事务 db.batch）
  const stmts: D1PreparedStatement[] = []

  // Step 0: 加 _cascade_purge_locks 受控门闩
  if (hasPurgeLocks) {
    stmts.push(
      db
        .prepare("INSERT OR REPLACE INTO _cascade_purge_locks (scope_type, scope_id) VALUES ('user', ?)")
        .bind(userId),
    )
    for (const hid of ownedHolderIds) {
      stmts.push(
        db
          .prepare("INSERT OR REPLACE INTO _cascade_purge_locks (scope_type, scope_id) VALUES ('holder', ?)")
          .bind(hid),
      )
    }
  }

  // Steps 1–17: opportunity_* 14 张 RESTRICT 表（叶 → 根）
  stmts.push(
    // 1. opportunity_notification_deliveries
    db
      .prepare(
        `DELETE FROM opportunity_notification_deliveries
         WHERE job_id IN (
           SELECT id FROM opportunity_notification_jobs
           WHERE user_id = ? OR holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)
         )`,
      )
      .bind(userId, userId),
    // 2. opportunity_notification_jobs
    db
      .prepare(
        `DELETE FROM opportunity_notification_jobs
         WHERE user_id = ? OR holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)`,
      )
      .bind(userId, userId),
    // 3. opportunity_reminder_states
    db.prepare('DELETE FROM opportunity_reminder_states WHERE user_id = ?').bind(userId),
    // 4. opportunity_user_states
    db
      .prepare(
        `DELETE FROM opportunity_user_states
         WHERE user_id = ? OR account_id IN (
           SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)
         )`,
      )
      .bind(userId, userId),
    // 5. opportunity_fulfillments
    db
      .prepare(
        `DELETE FROM opportunity_fulfillments
         WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)
            OR created_by = ? OR updated_by = ?`,
      )
      .bind(userId, userId, userId),
    // 6. opportunity_legacy_links
    db
      .prepare(
        `DELETE FROM opportunity_legacy_links
         WHERE assigned_by = ? OR target_usage_id IN (
           SELECT id FROM opportunity_usages
           WHERE created_by = ? OR updated_by = ?
              OR account_id IN (
                SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)
              )
         )`,
      )
      .bind(userId, userId, userId, userId),
    // 7. opportunity_events
    db
      .prepare(
        `DELETE FROM opportunity_events
         WHERE command_id IN (SELECT id FROM opportunity_commands WHERE actor_user_id = ?)
            OR account_id IN (
              SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)
            )`,
      )
      .bind(userId, userId),
    // 8. opportunity_write_checks
    db
      .prepare(
        `DELETE FROM opportunity_write_checks
         WHERE command_id IN (SELECT id FROM opportunity_commands WHERE actor_user_id = ?)`,
      )
      .bind(userId),
    // 9. opportunity_commands
    db.prepare('DELETE FROM opportunity_commands WHERE actor_user_id = ?').bind(userId),
    // 10. opportunity_usages
    db
      .prepare(
        `DELETE FROM opportunity_usages
         WHERE account_id IN (
           SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)
         ) OR created_by = ? OR updated_by = ?`,
      )
      .bind(userId, userId, userId),
    // 11. opportunity_task_cycles
    db.prepare('UPDATE opportunity_task_cycles SET updated_by = NULL WHERE updated_by = ?').bind(userId),
    db
      .prepare(
        `DELETE FROM opportunity_task_cycles
         WHERE task_id IN (
           SELECT id FROM opportunity_tasks
           WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?
         )`,
      )
      .bind(userId, userId),
    // 12. opportunity_tasks
    db
      .prepare(
        `DELETE FROM opportunity_tasks
         WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?`,
      )
      .bind(userId, userId),
    // 13. opportunity_cycles
    db.prepare('UPDATE opportunity_cycles SET verified_by = NULL WHERE verified_by = ?').bind(userId),
    db
      .prepare(
        `DELETE FROM opportunity_cycles
         WHERE account_id IN (
           SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)
         )`,
      )
      .bind(userId),
    // 14. opportunity_account_cards
    db
      .prepare(
        `DELETE FROM opportunity_account_cards
         WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)`,
      )
      .bind(userId),
    // 15. opportunity_accounts
    db
      .prepare('UPDATE opportunity_accounts SET eligibility_confirmed_by = NULL WHERE eligibility_confirmed_by = ?')
      .bind(userId),
    db
      .prepare(
        `DELETE FROM opportunity_accounts
         WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?`,
      )
      .bind(userId, userId),
    // 16. opportunity_rule_versions (private)
    db
      .prepare(
        `DELETE FROM opportunity_rule_versions
         WHERE definition_id IN (
           SELECT id FROM opportunity_definitions
           WHERE visibility = 'private'
             AND (private_holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?)
         )`,
      )
      .bind(userId, userId),
    // 17. opportunity_definitions (private)
    db
      .prepare(
        `DELETE FROM opportunity_definitions
         WHERE visibility = 'private'
           AND (private_holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?)`,
      )
      .bind(userId, userId),
    // 18. promo_usages (必须在删 credit_cards 之前，避免 ON DELETE SET NULL 留孤儿行)
    db
      .prepare(
        `DELETE FROM promo_usages
         WHERE card_id IN (
           SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId),
    // 19. record_attachments
    db
      .prepare(
        `DELETE FROM record_attachments
         WHERE uploaded_by = ?
            OR (record_type = 'draft' AND record_id IN (SELECT id FROM bill_import_drafts WHERE created_by = ?))
            OR (record_type = 'bill' AND record_id IN (
              SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
            ))
            OR (record_type = 'card' AND record_id IN (
              SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
            ))
            OR (record_type = 'holder' AND record_id IN (SELECT id FROM card_holders WHERE managed_by = ?))`,
      )
      .bind(userId, userId, userId, userId, userId),
    // 20. payments / bill_items / bill_card_subtotals / reminder_logs
    db
      .prepare(
        `DELETE FROM payments WHERE bill_id IN (
           SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId),
    db
      .prepare(
        `DELETE FROM bill_items WHERE bill_id IN (
           SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId),
    db
      .prepare(
        `DELETE FROM bill_card_subtotals WHERE bill_id IN (
           SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId),
    db
      .prepare(
        `DELETE FROM reminder_logs
         WHERE card_id IN (
           SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         ) OR bill_id IN (
           SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId, userId),
    // 21. installment_plans
    db
      .prepare(
        `DELETE FROM installment_plans
         WHERE card_id IN (
           SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId),
    // 22. bills (必须在 credit_accounts 之前删除)
    db
      .prepare(
        `DELETE FROM bills
         WHERE card_id IN (
           SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
         ) OR account_id IN (
           SELECT ca.id FROM credit_accounts ca JOIN card_holders ch ON ch.id = ca.holder_id WHERE ch.managed_by = ?
         )`,
      )
      .bind(userId, userId),
    // 23. credit_cards (必须在私有 card_products 之前删除)
    db
      .prepare('DELETE FROM credit_cards WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)')
      .bind(userId),
    // 24. credit_accounts
    db
      .prepare('DELETE FROM credit_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)')
      .bind(userId),
    // 25. statement_password_vault
    db.prepare('DELETE FROM statement_password_vault WHERE user_id = ?').bind(userId),
    // 26. gmail_sync_messages & gmail_connections
    db.prepare('DELETE FROM gmail_sync_messages WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM gmail_connections WHERE user_id = ?').bind(userId),
    // 27. bill_import_drafts / gmail_ledger_entries / email_parse_logs
    db.prepare('DELETE FROM bill_import_drafts WHERE created_by = ?').bind(userId),
    db.prepare('DELETE FROM gmail_ledger_entries WHERE created_by = ?').bind(userId),
    db.prepare('DELETE FROM email_parse_logs WHERE user_id = ?').bind(userId),
  )

  // 28. holder_shares
  if (hasHolderShares) {
    stmts.push(
      db
        .prepare(
          `DELETE FROM holder_shares
           WHERE grantee_user_id = ? OR granted_by_user_id = ?
              OR holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)`,
        )
        .bind(userId, userId, userId),
    )
  }

  // 29. card_holders (先清空他人持卡人可能残留的历史 auth_user_id 引用，再删本人管理的持卡人)
  stmts.push(
    db.prepare('UPDATE card_holders SET auth_user_id = NULL WHERE auth_user_id = ?').bind(userId),
    db.prepare('DELETE FROM card_holders WHERE managed_by = ?').bind(userId),
  )

  // 30. 私有 card_products & banks（公共目录 owner_user_id IS NULL 保持不动）
  if (hasPrivateCatalog) {
    stmts.push(
      db.prepare('DELETE FROM card_products WHERE owner_user_id = ?').bind(userId),
      db.prepare('DELETE FROM banks WHERE owner_user_id = ?').bind(userId),
    )
  }

  // 31–35. 固定支出、商户规则、通知、偏好、推送、刷新令牌
  stmts.push(
    db
      .prepare(
        `DELETE FROM recurring_payable_payments
         WHERE payable_id IN (SELECT id FROM recurring_payables WHERE created_by = ?)`,
      )
      .bind(userId),
    db.prepare('DELETE FROM recurring_payables WHERE created_by = ?').bind(userId),
    db.prepare('DELETE FROM payable_custom_categories WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM merchant_category_rules WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM notification_history WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM notification_preferences WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM user_preferences WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM device_tokens WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM session_refresh_tokens WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM session_refresh_tombstones WHERE user_id = ?').bind(userId),
  )

  // 36. auth_verification_codes / email_delivery_logs / sync_mutations
  if (hasAuthCodes) {
    stmts.push(
      db
        .prepare('DELETE FROM auth_verification_codes WHERE user_id = ? OR lower(email) = lower(?)')
        .bind(userId, user.email),
    )
  }
  if (hasEmailLogs) {
    stmts.push(
      db
        .prepare('DELETE FROM email_delivery_logs WHERE user_id = ? OR recipient_hash = ?')
        .bind(userId, recipientHash),
    )
  }
  stmts.push(db.prepare('DELETE FROM sync_mutations WHERE user_id = ?').bind(userId))

  // 37. users 根表
  stmts.push(db.prepare('DELETE FROM users WHERE id = ?').bind(userId))

  // 38. sync_changes 必须在 DELETE FROM users 之后执行，清掉触发器追加的 delete 变更行
  stmts.push(db.prepare('DELETE FROM sync_changes WHERE owner_id = ?').bind(userId))

  // 39. 释放 _cascade_purge_locks + 写入匿名审计记录（零 PII）
  if (hasPurgeLocks) {
    stmts.push(
      db.prepare("DELETE FROM _cascade_purge_locks WHERE scope_type = 'user' AND scope_id = ?").bind(userId),
    )
    for (const hid of ownedHolderIds) {
      stmts.push(
        db.prepare("DELETE FROM _cascade_purge_locks WHERE scope_type = 'holder' AND scope_id = ?").bind(hid),
      )
    }
  }
  if (hasAuditTable) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO account_deletion_audit_logs
           (id, user_id_hash, auth_providers_json, deleted_counts_json, apple_revoke_status, gmail_revoke_status, r2_objects_deleted, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          userIdHash,
          JSON.stringify(providers),
          JSON.stringify({
            card_holders: Number(holdersCnt?.n ?? 0),
            credit_cards: Number(cardsCnt?.n ?? 0),
            bills: Number(billsCnt?.n ?? 0),
          }),
          appleRevokeStatus,
          gmailRevokeStatus,
          r2ObjectsDeleted,
          completedAt,
        ),
    )
  }

  await db.batch(stmts)

  return {
    ok: true,
    r2_objects_deleted: r2ObjectsDeleted,
    apple_revoke_status: appleRevokeStatus,
    gmail_revoke_status: gmailRevokeStatus,
  }
}
