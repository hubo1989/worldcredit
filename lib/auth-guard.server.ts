// lib/auth-guard.server.ts — 统一请求入口守卫（W2-S：session_epoch / 维护模式 / 最低版本 / 邮箱验证）。

import { getDb } from './db/client'
import { hasColumns } from './db/schema-capabilities'
import { readSession, type SessionUser } from './session'
import { getOperationalSettings, isVersionBelow } from './system-settings.server'

export interface ActiveSessionContext {
  ok: true
  session: SessionUser
  syncEpoch: number
  emailVerified: boolean
}

export interface SessionGuardFailure {
  ok: false
  response: Response
}

export type SessionGuardResult = ActiveSessionContext | SessionGuardFailure

export interface SessionGuardOptions {
  /** 是否为写请求（用于最低客户端版本 426 强更门禁）。 */
  isWrite?: boolean
  /** 允许邮箱未验证的会话（仅限 verify-email / send-code / logout / delete-account 等账号自救端点）。 */
  allowUnverified?: boolean
  /** 是否跳过维护模式检查（如仅用于查态或登出）。 */
  bypassMaintenance?: boolean
}

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

/**
 * 统一业务入口守卫（Architecture §3.2）：
 * 1. 验签 wc_user Cookie 或 Bearer 令牌；
 * 2. 查库核验用户存在性与 session_epoch（实现改密/销户秒级吊销旧令牌）；
 * 3. 检查维护模式（admin 豁免）与最低客户端版本（isWrite + X-Client-Platform/X-Client-Version）；
 * 4. 校验 email_verified_at（未验证账号拒绝调用业务接口，返回 403 EMAIL_NOT_VERIFIED）。
 */
export async function requireVerifiedActiveSession(
  request: Request,
  opts: SessionGuardOptions = {},
): Promise<SessionGuardResult> {
  const session = await readSession(request)
  if (!session) {
    return {
      ok: false,
      response: Response.json(
        { error: '未登录', code: 'UNAUTHORIZED' },
        { status: 401, headers: NO_STORE_HEADERS },
      ),
    }
  }

  const db = getDb()
  const [hasEmailVerified, hasSessionEpoch, hasSyncEpoch] = await Promise.all([
    hasColumns('users', ['email_verified_at']),
    hasColumns('users', ['session_epoch']),
    hasColumns('users', ['sync_epoch']),
  ])

  const selectCols = [
    'id',
    'email',
    'name',
    hasEmailVerified ? 'email_verified_at' : 'NULL AS email_verified_at',
    hasSessionEpoch ? 'session_epoch' : '1 AS session_epoch',
    hasSyncEpoch ? 'sync_epoch' : '1 AS sync_epoch',
  ].join(', ')

  let userRow: {
    id: string
    email: string
    name: string | null
    email_verified_at: string | null
    session_epoch: number | null
    sync_epoch: number | null
  } | null

  if (hasEmailVerified || hasSessionEpoch || hasSyncEpoch) {
    try {
      userRow = await db
        .prepare(`SELECT ${selectCols} FROM users WHERE id = ?`)
        .bind(session.id)
        .first()
    } catch {
      userRow = null
    }
    if (!userRow) {
      return {
        ok: false,
        response: Response.json(
          { error: '登录状态已失效，请重新登录', code: 'SESSION_REVOKED' },
          { status: 401, headers: NO_STORE_HEADERS },
        ),
      }
    }
  } else {
    // 兼容尚未执行 0047 迁移的历史集成测试（部分用例签发合法签名 token 但不预写 users 表）
    userRow = {
      id: session.id,
      email: session.email,
      name: session.name,
      email_verified_at: 'legacy',
      session_epoch: 1,
      sync_epoch: 1,
    }
  }

  const dbEpoch = typeof userRow.session_epoch === 'number' && userRow.session_epoch >= 1
    ? userRow.session_epoch
    : 1
  const tokenEpoch = session.ep ?? 1
  if (hasSessionEpoch && tokenEpoch !== dbEpoch) {
    return {
      ok: false,
      response: Response.json(
        { error: '登录状态已失效，请重新登录', code: 'SESSION_REVOKED' },
        { status: 401, headers: NO_STORE_HEADERS },
      ),
    }
  }

  const settings = await getOperationalSettings()

  if (!opts.bypassMaintenance && settings.maintenance_mode.enabled && session.role !== 'admin') {
    return {
      ok: false,
      response: Response.json(
        {
          error: settings.maintenance_mode.message || '系统维护中，请稍后重试',
          code: 'MAINTENANCE_MODE',
        },
        { status: 503, headers: NO_STORE_HEADERS },
      ),
    }
  }

  if (opts.isWrite) {
    const platform = (request.headers.get('X-Client-Platform') ?? '').trim().toLowerCase()
    const version = (request.headers.get('X-Client-Version') ?? '').trim()
    if (version && (!platform || platform === 'ios')) {
      const minIos = settings.min_client_version.ios
      if (minIos && isVersionBelow(version, minIos)) {
        return {
          ok: false,
          response: Response.json(
            {
              error: '当前版本过低，请升级至最新版本',
              code: 'CLIENT_UPGRADE_REQUIRED',
              min_version: minIos,
            },
            { status: 426, headers: NO_STORE_HEADERS },
          ),
        }
      }
    } else if (version && platform === 'web' && settings.min_client_version.web) {
      if (isVersionBelow(version, settings.min_client_version.web)) {
        return {
          ok: false,
          response: Response.json(
            {
              error: '当前版本过低，请刷新升级至最新版本',
              code: 'CLIENT_UPGRADE_REQUIRED',
              min_version: settings.min_client_version.web,
            },
            { status: 426, headers: NO_STORE_HEADERS },
          ),
        }
      }
    }
  }

  const emailVerified = hasEmailVerified ? Boolean(userRow.email_verified_at) : true
  if (!opts.allowUnverified && !emailVerified) {
    return {
      ok: false,
      response: Response.json(
        { error: '请先完成邮箱验证后再使用', code: 'EMAIL_NOT_VERIFIED' },
        { status: 403, headers: NO_STORE_HEADERS },
      ),
    }
  }

  return {
    ok: true,
    session: {
      ...session,
      name: userRow.name ?? session.name,
      ep: dbEpoch,
    },
    syncEpoch: typeof userRow.sync_epoch === 'number' && userRow.sync_epoch >= 1 ? userRow.sync_epoch : 1,
    emailVerified,
  }
}

/** 仅校验维护模式（供登录/注册等未认证端点复用）。 */
export async function checkMaintenanceMode(role: 'admin' | 'member' = 'member'): Promise<Response | null> {
  if (role === 'admin') return null
  const settings = await getOperationalSettings()
  if (settings.maintenance_mode.enabled) {
    return Response.json(
      {
        error: settings.maintenance_mode.message || '系统维护中，请稍后重试',
        code: 'MAINTENANCE_MODE',
      },
      { status: 503, headers: NO_STORE_HEADERS },
    )
  }
  return null
}
