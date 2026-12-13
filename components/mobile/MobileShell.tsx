'use client'

import { useEffect, ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useAuth } from '@/lib/auth'
import { CardIcon } from '@/components/icons/WcIcon'
import { BottomNav } from './BottomNav'
import { PushPermission } from './PushPermission'
import { checkAndSendReminders } from '@/lib/reminders'

/**
 * MobileShell 负责路由保护和移动端布局包装。
 * 如果用户未登录，自动重定向到 /login。
 * 外壳走 ObsidianUI 暗色 token，避免浅色 MUI 底从暗色页四周漏出来。
 */
export function MobileShell({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  const router = useRouter()
  const userId = user?.id

  useEffect(() => {
    if (!loading && !user) {
      router.replace('/login')
    }
  }, [user, loading, router])

  // 每个登录用户只注册一次 SW 并检查一次到期提醒（缓存用户 → 校验用户不会重复触发）
  useEffect(() => {
    if (!userId) return

    // 新版本 SW 接管时自动刷新一次，修复每次部署后首屏命中旧预缓存的问题。
    // 首次安装时的 clients.claim() 也会触发 controllerchange，那不是新版本，不刷新。
    const sw = 'serviceWorker' in navigator ? navigator.serviceWorker : null
    let hadController = !!sw?.controller
    let refreshing = false
    const onControllerChange = () => {
      if (!hadController) {
        hadController = true
        return
      }
      if (refreshing) return
      refreshing = true
      window.location.reload()
    }
    if (sw) {
      sw.addEventListener('controllerchange', onControllerChange)
      sw.register('/sw.js', { scope: '/' }).catch(err => console.warn('[SW] registration failed:', err))
    }

    checkAndSendReminders(userId).catch(err =>
      console.warn('[reminders] check failed:', err)
    )
    return () => sw?.removeEventListener('controllerchange', onControllerChange)
  }, [userId])

  // 加载状态显示全屏加载动画
  if (loading) {
    return (
      <div className='obsidian-dashboard flex min-h-dvh flex-col items-center justify-center gap-4 bg-d-bg text-d-text'>
        <span className='wc-anim-rise-in flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-d-surface to-d-accent text-white shadow-2xl'>
          <CardIcon size={26} />
        </span>
        <span
          role='status'
          aria-label='正在加载'
          className='h-5 w-5 animate-spin rounded-full border-2 border-d-border border-t-d-accent-light'
        />
      </div>
    )
  }

  // 未登录时不渲染内容，等待重定向
  if (!user) {
    return null
  }

  return (
    <div className='obsidian-dashboard relative min-h-dvh bg-d-bg pb-24 text-d-text'>
      <div className='mx-auto max-w-[600px]'>
        {children}
      </div>
      <BottomNav />
      <PushPermission />
    </div>
  )
}
