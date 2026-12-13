'use client'

import { useEffect, useState } from 'react'

// 挂载式进出场的共用时序：打开立即挂载，关闭后保留 exitMs 播完退场动画再卸载。
// 测试环境（jsdom 没有 matchMedia）不播退场、立即卸载，断言保持同步。

function canAnimateExit(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
}

export function usePresence(open: boolean, exitMs: number) {
  const [mounted, setMounted] = useState(open)
  useEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    if (!mounted) return
    if (!canAnimateExit()) {
      setMounted(false)
      return
    }
    const timer = window.setTimeout(() => setMounted(false), exitMs)
    return () => window.clearTimeout(timer)
  }, [open, mounted, exitMs])
  return { present: open || mounted, closing: !open && mounted }
}
