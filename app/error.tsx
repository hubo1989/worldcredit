'use client'

import { RouteErrorFallback } from '@/components/obsidian/RouteError'

export default function RootError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className='flex min-h-dvh bg-d-bg'>
      <RouteErrorFallback error={error} reset={reset} homeHref='/' homeLabel='回到首页' />
    </div>
  )
}
