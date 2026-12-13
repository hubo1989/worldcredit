// lib/api/rpc-client.ts
// Browser-side transport for the dedicated RPC API. Every client component
// reaches the database through lib/api/*.ts wrappers, which call named,
// allowlisted server functions via /api/rpc/<module>/<fn>. No raw SQL and no
// generic table access ever leaves the browser.

type AnyFn = (...args: never[]) => unknown

/**
 * Structured RPC failure. Extends Error so legacy `catch (e) { e.message }`
 * sites keep working; new code reads code/details/request_id when present.
 */
export class RpcError extends Error {
  readonly code?: string
  readonly details?: unknown
  readonly request_id?: string

  constructor(message: string, code?: string, details?: unknown, requestId?: string) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.details = details
    this.request_id = requestId
  }
}

/** 超过这个时长仍无响应就放弃等待，避免无限转圈；上限放宽到 2 分钟，给 AI 解析等慢操作留足余量。 */
export const RPC_TIMEOUT_MS = 120_000

/** 服务端判定会话失效（401）时广播，AuthProvider 据此清理登录态并回到登录页。 */
export const SESSION_EXPIRED_EVENT = 'wc:session-expired'

function transportError(timedOut: boolean): RpcError {
  if (timedOut) return new RpcError('请求超时，请检查网络后重试', 'TIMEOUT')
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  return new RpcError(offline ? '网络已断开，请联网后重试' : '网络连接失败，请稍后重试', 'NETWORK')
}

export async function callRpc<F extends AnyFn>(
  module: string,
  fn: string,
  ...args: Parameters<F>
): Promise<Awaited<ReturnType<F>>> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, RPC_TIMEOUT_MS)

  let res: Response
  let payload: {
    data?: unknown
    error?: string
    code?: string
    details?: unknown
    request_id?: string
  } | null
  try {
    try {
      res = await fetch(`/api/rpc/${module}/${fn}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args }),
        credentials: 'same-origin',
        signal: controller.signal,
      })
    } catch {
      throw transportError(timedOut)
    }
    // Invalid JSON bodies resolve to null and are treated as transport failures.
    payload = await res.json().catch(() => {
      if (timedOut) throw transportError(true)
      return null
    })
  } finally {
    clearTimeout(timer)
  }

  if (res.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT))
  }

  if (!res.ok || !payload || payload.error) {
    const fallback = res.status >= 500
      ? `服务暂时不可用（${res.status}），请稍后重试`
      : `RPC ${module}.${fn} failed (${res.status})`
    const message = payload?.error || fallback
    if (payload?.code || payload?.details || payload?.request_id) {
      throw new RpcError(message, payload?.code, payload?.details, payload?.request_id)
    }
    throw new Error(message)
  }
  return payload.data as Awaited<ReturnType<F>>
}
