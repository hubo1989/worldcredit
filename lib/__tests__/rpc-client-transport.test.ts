// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { callRpc, RpcError, RPC_TIMEOUT_MS, SESSION_EXPIRED_EVENT } from '../api/rpc-client'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function captureError(promise: Promise<unknown>): Promise<RpcError> {
  let caught: unknown
  await promise.catch((err: unknown) => {
    caught = err
  })
  expect(caught).toBeInstanceOf(RpcError)
  return caught as RpcError
}

describe('rpc-client 传输层', () => {
  it('网络失败归一为 NETWORK，文案告诉用户怎么恢复', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch')
    }) as typeof fetch
    const err = await captureError(callRpc('bills', 'getBills'))
    expect(err.code).toBe('NETWORK')
    expect(err.message).toBe('网络连接失败，请稍后重试')
  })

  it('离线时提示联网后重试', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    globalThis.fetch = (async () => {
      throw new TypeError('Load failed')
    }) as typeof fetch
    const err = await captureError(callRpc('bills', 'getBills'))
    expect(err.code).toBe('NETWORK')
    expect(err.message).toBe('网络已断开，请联网后重试')
  })

  it('超过上限仍无响应时中止请求并报 TIMEOUT', async () => {
    vi.useFakeTimers()
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })) as typeof fetch
    const pending = captureError(callRpc('ai', 'complete'))
    await vi.advanceTimersByTimeAsync(RPC_TIMEOUT_MS)
    const err = await pending
    expect(err.code).toBe('TIMEOUT')
    expect(err.message).toBe('请求超时，请检查网络后重试')
  })

  it('401 广播会话失效事件，并保留服务端文案', async () => {
    const onExpired = vi.fn()
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: '未登录' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    await expect(callRpc('bills', 'getBills')).rejects.toThrow('未登录')
    expect(onExpired).toHaveBeenCalledTimes(1)
    window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired)
  })

  it('网关 5xx 返回非 JSON 时给出可读文案而不是内部函数名', async () => {
    globalThis.fetch = (async () =>
      new Response('<html>Bad Gateway</html>', { status: 502 })) as typeof fetch
    await expect(callRpc('bills', 'getBills')).rejects.toThrow('服务暂时不可用（502），请稍后重试')
  })

  it('成功响应不受超时计时器影响', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [1, 2], error: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    await expect(callRpc('bills', 'getBills')).resolves.toEqual([1, 2])
  })
})
