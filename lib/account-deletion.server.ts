// lib/account-deletion.server.ts — T2-6 全量级联销户（重认证、Apple/Google 吊销、R2 清零、D1 全表清零、匿名审计）。

import { getDb, getWorkerEnv } from './db/client'
import { hasColumns, hasTable } from './db/schema-capabilities'
import { isOAuthOnlyPasswordHash, pbkdf2Verify } from './auth-crypto'
import { hmacSign } from './hmac'
import { toB64Url } from './base64url'
import { verifyAndConsumeAuthCode } from './auth-codes.server'
import { clearWindowBucket, incrementWindowBucket } from './auth-rate-limit'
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
      // 吊销失败一律在 Apple 分支提前返回 502（用户可安全重试），成功分支不存在 'failed'
      apple_revoke_status: 'not_applicable' | 'revoked'
      gmail_revoke_status: 'not_applicable' | 'revoked' | 'partial_failed'
    }
  | {
      ok: false
      status: number
      code: string
      error: string
    }

/**
 * R2 用户级前缀（与上传侧 lib/api/attachments.server.ts 的 buildStoragePath 约定一致）。
 * 抽成单一来源，避免上传与清理两处各写一份目录名导致漏删。
 */
const R2_USER_PREFIXES: Array<(userId: string) => string> = [
  (userId) => `draft-files/${userId}/`,
  (userId) => `gmail-raw/${userId}/`,
]

/** 注销密码重认证限流：每用户每小时最多 5 次失败尝试，超出后要求改用邮箱验证码。 */
const DELETE_REAUTH_LIMIT = 5
const DELETE_REAUTH_WINDOW_SECONDS = 3600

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
  // password_hash 在库内可能为 NULL（纯第三方账号 / 历史脏行）：
  // 直接 .startsWith 会抛 TypeError，把这些用户永久锁死在「注销恒 500」。
  const passwordHash = user.password_hash ?? ''
  const hasPassword = Boolean(passwordHash) && !isOAuthOnlyPasswordHash(passwordHash)
  const hasApple = Boolean(user.apple_sub) || passwordHash.startsWith('apple:')
  const hasGoogle = Boolean(user.google_sub) || passwordHash.startsWith('google:')

  // 1. 密码重认证（按用户维度限流：毁灭性端点绝不能被无限次暴力猜测）
  if (typeof creds.password === 'string' && creds.password.length > 0 && hasPassword) {
    const rate = await incrementWindowBucket(
      `delete-account:${user.id}`,
      DELETE_REAUTH_WINDOW_SECONDS,
      DELETE_REAUTH_LIMIT,
    )
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        error: '密码尝试次数过多，请改用邮箱验证码完成注销确认',
      }
    }
    const valid = await pbkdf2Verify(creds.password, passwordHash)
    if (!valid) {
      return { ok: false, status: 401, code: 'REAUTH_FAILED', error: '当前登录密码错误，无法注销账号' }
    }
    await clearWindowBucket(`delete-account:${user.id}`)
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
      freshAppleRefreshToken = exchanged.refreshToken ?? undefined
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
    // 与登录链路同源：Worker 变量优先，node 环境下回落 process.env（不再两处各自取值）
    const workerEnv = getWorkerEnv()
    const allowedClientIds = [
      String(workerEnv.GOOGLE_CLIENT_ID ?? ''),
      String(workerEnv.GOOGLE_IOS_CLIENT_ID ?? ''),
      typeof process !== 'undefined' ? String(process.env?.GOOGLE_CLIENT_ID ?? '') : '',
      typeof process !== 'undefined' ? String(process.env?.GOOGLE_IOS_CLIENT_ID ?? '') : '',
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

/**
 * 收集待清理的 R2 对象键（只读，不做任何删除）。
 *
 * 删除必须发生在 D1 事务提交之后：先删 R2 再删库，一旦批处理失败，用户账号还在但附件已永久丢失。
 * 因此这里只把键收集好，交给调用方在提交后统一删除。
 */
async function collectUserR2Keys(db: D1Database, userId: string): Promise<string[]> {
  const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined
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

  if (!bucket) {
    // 库内明明还有附件/原始邮件对象，却没有 R2 binding：静默跳过等于留下永久孤儿 PII。
    // 直接失败让配置问题在删除前暴露，而不是删完账号才发现数据没清干净。
    if (keys.size > 0) {
      throw new Error('R2 附件存储未配置（ATTACHMENTS binding 缺失），无法清理用户附件')
    }
    return []
  }

  // 3. 扫描用户前缀兜底（与上传侧约定的目录前缀保持一致）
  for (const prefix of R2_USER_PREFIXES.map((build) => build(userId))) {
    let cursor: string | undefined
    do {
      const listed = await bucket.list({ prefix, cursor })
      for (const obj of listed.objects) {
        if (obj.key) keys.add(obj.key)
      }
      cursor = listed.truncated ? listed.cursor : undefined
    } while (cursor)
  }

  return Array.from(keys)
}

/** 删除收集到的 R2 对象（提交后执行；失败只记日志并返回实际删除数）。 */
async function deleteR2Keys(keys: string[]): Promise<number> {
  if (keys.length === 0) return 0
  const bucket = getWorkerEnv().ATTACHMENTS as R2Bucket | undefined
  if (!bucket) {
    console.error('[account-deletion] R2 binding 缺失，无法删除已收集的对象:', keys.length)
    return 0
  }
  let deleted = 0
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000)
    try {
      await bucket.delete(chunk)
      deleted += chunk.length
    } catch (err) {
      // 账号已删除，无法让用户重试；记录到日志由运维兜底清理
      console.error('[account-deletion] R2 对象删除失败（需人工兜底清理）:', err)
    }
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
  const [
    hasAppleCols,
    hasGoogleCol,
    hasPurgeLocks,
    hasHolderShares,
    hasPrivateCatalog,
    hasAuthCodes,
    hasEmailLogs,
    hasAuditTable,
    hasEmailSuppressions,
    hasUserEmailRules,
  ] = await Promise.all([
      hasColumns('users', ['apple_sub', 'apple_refresh_token_enc']),
      hasColumns('users', ['google_sub']),
      hasTable('_cascade_purge_locks'),
      hasTable('holder_shares'),
      hasColumns('banks', ['owner_user_id']),
      hasTable('auth_verification_codes'),
      hasTable('email_delivery_logs'),
      hasTable('account_deletion_audit_logs'),
      hasTable('email_suppressions'),
      hasTable('user_email_rules'),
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
  if (!isOAuthOnlyPasswordHash(user.password_hash)) {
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

  // 4. 只收集 R2 对象键（不删除）：真正的删除必须等 D1 事务提交之后，
  //    否则批处理失败时用户账号还在、附件却已永久丢失。
  let r2Keys: string[]
  try {
    r2Keys = await collectUserR2Keys(db, userId)
  } catch (err) {
    console.error('[account-deletion] R2 清理前置检查失败:', err)
    return {
      ok: false,
      status: 500,
      code: 'R2_CLEANUP_UNAVAILABLE',
      error: '附件存储不可用，暂时无法完成注销，请稍后重试',
    }
  }

  const ownedHolders = await db
    .prepare('SELECT id FROM card_holders WHERE managed_by = ?')
    .bind(userId)
    .all<{ id: string }>()
  const ownedHolderIds = (ownedHolders.results ?? []).map((r) => r.id)

  const recipientHash = await sha256EmailHash(user.email)
  const userIdHash = toB64Url(await hmacSign(`account-delete-audit/v1:${userId}`))
  const completedAt = new Date().toISOString()
  const auditId = crypto.randomUUID()

  // 5. D1 全量用户表拓扑逆序级联清零（单次隐式事务 db.batch）
  const stmts: D1PreparedStatement[] = []

  // Step 0: 匿名审计记录放在最前面，行数用 COUNT 子查询在同事务内取，
  // 避免「事务外先查、事务内再删」造成的审计数字漂移。
  if (hasAuditTable) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO account_deletion_audit_logs
           (id, user_id_hash, auth_providers_json, deleted_counts_json, apple_revoke_status, gmail_revoke_status, r2_objects_deleted, completed_at)
           VALUES (
             ?, ?, ?,
             json_object(
               'card_holders', (SELECT COUNT(*) FROM card_holders WHERE managed_by = ?),
               'credit_cards', (SELECT COUNT(*) FROM credit_cards WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)),
               'bills', (SELECT COUNT(*) FROM bills WHERE card_id IN (
                 SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?
               ))
             ),
             ?, ?, ?, ?
           )`,
        )
        .bind(
          auditId,
          userIdHash,
          JSON.stringify(providers),
          userId,
          userId,
          userId,
          appleRevokeStatus,
          gmailRevokeStatus,
          r2Keys.length,
          completedAt,
        ),
    )
  }

  // Step 1: 加 _cascade_purge_locks 受控门闩。
  // 说明：这些锁行不是给外部读者看的互斥锁（批处理是隐式事务，外部读不到中间态），
  // 而是给 opportunity_events_no_delete / opportunity_versions_no_delete 等不可变触发器看的开关：
  // 同一个事务里持有对应锁行时，触发器才放行级联删除。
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

  // 35b. main 0047 引入的用户级邮件识别规则（user_id 隔离，无 FK，必须显式清零）
  if (hasUserEmailRules) {
    stmts.push(db.prepare('DELETE FROM user_email_rules WHERE user_id = ?').bind(userId))
  }

  // 36. auth_verification_codes / email_delivery_logs / email_suppressions / sync_mutations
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
  if (hasEmailSuppressions) {
    // 抑制名单以 recipient_hash = SHA-256(lower(email)) 为键，属于可关联到已删账号的假名化标识，一并清零
    stmts.push(db.prepare('DELETE FROM email_suppressions WHERE recipient_hash = ?').bind(recipientHash))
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
  await db.batch(stmts)

  // 6. 事务提交后再物理删除 R2 对象（失败只记日志 + 回写审计实际值，账号已不可恢复）
  const r2ObjectsDeleted = await deleteR2Keys(r2Keys)
  if (hasAuditTable && r2ObjectsDeleted !== r2Keys.length) {
    console.error(
      '[account-deletion] R2 清理未完成:',
      `expected=${r2Keys.length} deleted=${r2ObjectsDeleted}`,
    )
    try {
      await db
        .prepare('UPDATE account_deletion_audit_logs SET r2_objects_deleted = ? WHERE id = ?')
        .bind(r2ObjectsDeleted, auditId)
        .run()
    } catch (err) {
      console.error('[account-deletion] 审计回写失败:', err)
    }
  }

  return {
    ok: true,
    r2_objects_deleted: r2ObjectsDeleted,
    apple_revoke_status: appleRevokeStatus,
    gmail_revoke_status: gmailRevokeStatus,
  }
}
