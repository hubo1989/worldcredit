'use client'

import { RouteErrorFallback } from '@/components/obsidian/RouteError'

// 渲染在 MobileShell 内：出错时底部导航仍在，可直接切到其他 tab。
export default function MobileError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteErrorFallback error={error} reset={reset} homeHref='/dashboard' homeLabel='回到首页' />
}
