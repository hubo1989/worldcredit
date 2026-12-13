'use client'

import { useEffect, useRef } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { AlertCircleIcon, RetryIcon } from '@/components/icons/WcIcon'

/**
 * 路由段错误兜底（error.tsx 共用）。渲染期异常不再白屏：可重试，也可回到安全页面。
 * vinext 的 ErrorBoundary 不随路由重置，这里在路径变化时主动 reset，
 * 否则在底部导航切到别的 tab 后仍停留在错误页。
 */
export function RouteErrorFallback({
  error,
  reset,
  homeHref,
  homeLabel,
}: {
  error: Error & { digest?: string }
  reset: () => void
  homeHref: string
  homeLabel: string
}) {
  const pathname = usePathname()
  const pathAtError = useRef(pathname)

  useEffect(() => {
    console.error('[route-error]', error)
  }, [error])

  useEffect(() => {
    if (pathname !== pathAtError.current) reset()
  }, [pathname, reset])

  return (
    <div
      role='alert'
      className='obsidian-dashboard wc-anim-rise-in mx-auto flex min-h-[70dvh] w-full max-w-sm flex-col items-center justify-center px-6 py-12 text-center text-d-text'
    >
      <span className='flex h-14 w-14 items-center justify-center rounded-2xl bg-d-danger-soft text-d-danger-ink'>
        <AlertCircleIcon size={28} />
      </span>
      <h1 className='mt-5 text-[19px] font-semibold leading-6 tracking-[-0.01em]'>这一页没能正常显示</h1>
      <p className='mt-2 text-[13px] leading-5 text-d-muted'>
        可以先重试一次；如果仍然出错，先离开这一页，其他功能不受影响。
      </p>
      <div className='mt-6 flex w-full gap-2'>
        <button
          type='button'
          onClick={reset}
          className='wc-press flex h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-d-accent text-[14px] font-semibold text-white hover:bg-d-accent/90'
        >
          <RetryIcon size={16} />
          重试
        </button>
        <Link
          href={homeHref}
          className='wc-press flex h-11 flex-1 items-center justify-center rounded-xl border border-d-border bg-d-subtle text-[14px] font-semibold text-d-text hover:bg-d-border/40'
        >
          {homeLabel}
        </Link>
      </div>
      {error.message || error.digest ? (
        <details className='mt-6 w-full text-left'>
          <summary className='cursor-pointer text-[12px] text-d-muted'>查看错误详情</summary>
          <p className='mt-2 break-all rounded-xl bg-d-subtle px-3 py-2 font-mono text-[11px] leading-4 text-d-muted'>
            {error.message}
            {error.digest ? ` · ${error.digest}` : ''}
          </p>
        </details>
      ) : null}
    </div>
  )
}
