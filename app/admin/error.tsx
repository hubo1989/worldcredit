'use client'

import { RouteErrorFallback } from '@/components/obsidian/RouteError'

// 渲染在 AdminShell 内：侧边栏保留，可切到其他管理模块。
export default function AdminError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteErrorFallback error={error} reset={reset} homeHref='/admin' homeLabel='回到控制台' />
}
