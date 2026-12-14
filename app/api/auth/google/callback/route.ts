import { getDb } from '@/lib/db'
import { hasColumns } from '@/lib/db/schema-capabilities'
import { createSessionValue, sessionCookieHeader, type SessionUser } from '@/lib/session'
import { isAdminEmail } from '@/lib/admin-emails'
import { googleRedirectUri, resolveAuthOrigin } from '@/lib/auth-origin'
import { clearOAuthStateCookie, verifyOAuthState } from '@/lib/oauth-state'
import { verifyGoogleIdToken } from '@/lib/google-id-token'
import { getOperationalSettings } from '@/lib/system-settings.server'

export async function GET(request: Request) {
  const url = new URL(request.url)
  // 下面所有回跳都落在规范域名上（与 start 发出的 redirect_uri 保持一致）。
  // 若这里改用请求自身的 origin，从 workers.dev 之类地址进来的回调会把 session
  // cookie 种在那个域名上，再跳去 APP_ORIGIN/dashboard 时反而没有登录态。
  const origin = resolveAuthOrigin(request)
  // state 校验必须在任何其他处理之前：它决定「这次回调是否来自本浏览器的本次授权」。
  // 失败时一并清掉 state cookie，避免把上一次的合法值留在浏览器里被复用，
  // 这样每个 start 只能对应一次成功的回调（详见 lib/oauth-state.ts）。
  const stateFromQuery = url.searchParams.get('state')
  const stateOk = await verifyOAuthState(request, stateFromQuery)
  if (!stateOk) {
    console.warn('[google-callback] state 校验失败，拒绝本次回调')
    const headers = new Headers()
    headers.set('Location', `${origin}/login?error=google_state_invalid`)
    headers.append('Set-Cookie', clearOAuthStateCookie())
    return new Response(null, { status: 302, headers })
  }

  const code = url.searchParams.get('code')
  if (!code) {
    return Response.redirect(`${origin}/login?error=google_no_code`, 302)
  }

  const clientId = process.env.GOOGLE_CLIENT_ID
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET
  if (!clientId || !clientSecret) {
    console.error('[google-callback] Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET')
    return Response.redirect(`${origin}/login?error=google_not_configured`, 302)
  }

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        // 必须与授权请求阶段逐字符一致，否则 Google 会拒绝换取 token。
        redirect_uri: googleRedirectUri(request),
        grant_type: 'authorization_code',
      }),
    })
    if (!tokenRes.ok) {
      const errText = await tokenRes.text()
      console.error('[google-callback] Token exchange failed:', errText.slice(0, 500))
      return Response.redirect(`${origin}/login?error=google_token_exchange`, 302)
    }
    const tokens = await tokenRes.json() as { id_token?: string }
    if (!tokens.id_token) {
      return Response.redirect(`${origin}/login?error=google_no_id_token`, 302)
    }

    // 身份只能来自验签通过的 ID token。此前是直接把 payload 解码出来就用，等于
    // 自签一个 JWT 就能冒充任意邮箱（含白名单管理员）登录。nonce 用同一请求的
    // state，保证这个 token 是本次授权流程签发的，而不是别处捡来的。
    const verified = await verifyGoogleIdToken(tokens.id_token, {
      clientId,
      nonce: stateFromQuery ?? undefined,
    })
    if (!verified.ok) {
      console.warn(`[google-callback] ID token 校验失败: ${verified.reason}`)
      return Response.redirect(`${origin}/login?error=google_id_token_invalid`, 302)
    }
    const email = verified.identity.email.trim().toLowerCase()
    const { name, sub: googleId } = verified.identity
    const resolvedRole = isAdminEmail(email) ? 'admin' : 'member'
    const opSettings = await getOperationalSettings()
    if (opSettings.maintenance_mode.enabled && resolvedRole !== 'admin') {
      return Response.redirect(`${origin}/login?error=maintenance_mode`, 302)
    }

    const db = getDb()
    const [hasEmailVerified, hasGoogleSub, hasSessionEpoch] = await Promise.all([
      hasColumns('users', ['email_verified_at']),
      hasColumns('users', ['google_sub']),
      hasColumns('users', ['session_epoch']),
    ])
    // 角色一律以 isAdminEmail 白名单为准，库内 role 列不参与任何判定，因此不再查询
    const cols = [
      'id',
      'email',
      'name',
      'created_at',
      // 降级：尚未执行 0049 迁移的库没有 email_verified_at 列，按已验证处理（迁移随本 PR 交付）
      hasEmailVerified ? 'email_verified_at' : 'created_at AS email_verified_at',
      hasGoogleSub ? 'google_sub' : 'NULL AS google_sub',
      hasSessionEpoch ? 'session_epoch' : '1 AS session_epoch',
    ].join(', ')

    type CallbackUser = {
      id: string
      email: string
      name: string | null
      created_at: string
      email_verified_at: string | null
      google_sub: string | null
      session_epoch: number | null
    }

    const selectByGoogleSub = async (): Promise<CallbackUser | null> =>
      hasGoogleSub
        ? db.prepare(`SELECT ${cols} FROM users WHERE google_sub = ? LIMIT 1`).bind(googleId).first<CallbackUser>()
        : null
    const selectByEmail = async (): Promise<CallbackUser | null> =>
      db.prepare(`SELECT ${cols} FROM users WHERE lower(email) = ? LIMIT 1`).bind(email).first<CallbackUser>()

    // 「查库 → 插入/绑定」不是原子的：并发回调会撞 users.email UNIQUE 与 idx_users_google_sub。
    // 统一策略：先按 google_sub 找，再按邮箱找；写入冲突时回查复用已存在行，绝不二次创建。
    let user: CallbackUser | null = await selectByGoogleSub()
    if (!user) {
      const byEmail = await selectByEmail()
      if (byEmail) {
        if (hasEmailVerified && !byEmail.email_verified_at) {
          // T2-4 防抢注规则：同邮箱存在未验证密码账号时拒绝自动合并
          return Response.redirect(`${origin}/login?error=email_unverified_conflict`, 302)
        }
        user = byEmail
        if (hasGoogleSub && !byEmail.google_sub) {
          try {
            await db
              .prepare('UPDATE users SET google_sub = ? WHERE id = ? AND google_sub IS NULL')
              .bind(googleId, byEmail.id)
              .run()
          } catch (bindErr) {
            // 另一个并发回调已绑定同一 google_sub：回查它，若不是本账号则按 google_sub 身份登录
            console.warn('[google-callback] google_sub 绑定冲突，回查权威行:', bindErr)
            const rebound = await selectByGoogleSub()
            if (rebound) user = rebound
          }
        }
      }
    }

    if (!user) {
      if (!opSettings.allow_registration && resolvedRole !== 'admin') {
        return Response.redirect(`${origin}/login?error=registration_closed`, 302)
      }
      const id = crypto.randomUUID()
      const createdAt = new Date().toISOString()
      const insertCols = ['id', 'email', 'password_hash', 'name', 'role', 'created_at']
      const insertVals: unknown[] = [id, email, `google:${googleId}`, name || null, resolvedRole, createdAt]
      // created_at 一律显式落库：回落表默认值会得到 datetime('now') 的另一种格式，与内存态不一致
      if (hasEmailVerified) {
        insertCols.push('email_verified_at')
        insertVals.push(createdAt)
      }
      if (hasGoogleSub) {
        insertCols.push('google_sub')
        insertVals.push(googleId)
      }
      try {
        await db
          .prepare(
            `INSERT INTO users (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`,
          )
          .bind(...insertVals)
          .run()
        user = {
          id,
          email,
          name: name || null,
          created_at: createdAt,
          email_verified_at: hasEmailVerified ? createdAt : null,
          google_sub: hasGoogleSub ? googleId : null,
          session_epoch: 1,
        }
      } catch (insertErr) {
        console.warn('[google-callback] 用户创建冲突，回查权威行:', insertErr)
        const existing = (await selectByGoogleSub()) ?? (await selectByEmail())
        if (!existing) throw insertErr
        if (hasEmailVerified && !existing.email_verified_at) {
          return Response.redirect(`${origin}/login?error=email_unverified_conflict`, 302)
        }
        user = existing
      }
    }

    const ep = typeof user.session_epoch === 'number' && user.session_epoch >= 1 ? user.session_epoch : 1
    const sessionUser: SessionUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: isAdminEmail(user.email) ? 'admin' : 'member',
      created_at: user.created_at,
      ...(hasSessionEpoch ? { ep } : {}),
    }
    const cookieValue = await createSessionValue(sessionUser)
    console.log(`[google-callback] session issued for ${sessionUser.email} role=${sessionUser.role} cookieBytes=${cookieValue.length}`)
    const headers = new Headers()
    headers.set('Location', `${origin}/dashboard`)
    headers.set('Set-Cookie', sessionCookieHeader(cookieValue))
    // 本次 state 用完即废：留在浏览器里会让同一个 state 还能再次通过校验。
    headers.append('Set-Cookie', clearOAuthStateCookie())
    return new Response(null, { status: 302, headers })
  } catch (err) {
    console.error('[google-callback] Error:', err)
    return Response.redirect(`${origin}/login?error=google_callback_error`, 302)
  }
}
