'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { HomeIcon, BillsIcon, WalletIcon, BenefitIcon, MineIcon } from '@/components/icons/WcIcon'

const navItems: Array<{
  label: string
  icon: React.ReactNode
  path: string
  matchPrefixes?: string[]
}> = [
  // Phase 1 5-Tab 同构导航（首页 / 账单 / 账户 / 权益 / 我的）；图标统一来自 WcIcon 线性 SVG 库
  { label: '首页', icon: <HomeIcon />, path: '/dashboard' },
  { label: '账单', icon: <BillsIcon />, path: '/bills' },
  { label: '账户', icon: <WalletIcon />, path: '/accounts', matchPrefixes: ['/cards', '/holders'] },
  { label: '权益', icon: <BenefitIcon />, path: '/benefits', matchPrefixes: ['/promos'] },
  { label: '我的', icon: <MineIcon />, path: '/settings' },
]

/**
 * 底部导航（暗色）。5 tab，选中态顶部品牌色短线沿用 §7.3 语义。
 * 用 Link 而非 router.push：进入视口即预取各 tab，点击不再等首个请求。
 */
export function BottomNav() {
  const pathname = usePathname()

  const currentIndex = navItems.findIndex(item =>
    pathname === item.path ||
    (item.path !== '/' && pathname.startsWith(item.path)) ||
    item.matchPrefixes?.some(prefix => pathname.startsWith(prefix))
  )
  const activeIdx = currentIndex === -1 ? 0 : currentIndex

  // 再点一次当前 tab：回到顶部（iOS 惯例），不重复导航
  const onSelectCurrent = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (pathname !== path) return
    e.preventDefault()
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
  }

  return (
    <nav
      aria-label='底部导航'
      className='fixed bottom-0 left-0 right-0 z-[1000] border-t border-d-border bg-d-surface supports-[backdrop-filter]:bg-d-surface/85 supports-[backdrop-filter]:backdrop-blur-xl'
      style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      <div className='relative mx-auto flex max-w-[600px]'>
        {/* 选中态顶部品牌色短线（§7.3 语义的暗色表达）：单个指示器按索引平移，切换时滑向新 tab */}
        <span
          aria-hidden='true'
          className='pointer-events-none absolute left-0 top-0 flex h-[3px] justify-center transition-transform duration-300 ease-out-strong'
          style={{ width: `${100 / navItems.length}%`, transform: `translateX(${activeIdx * 100}%)` }}
        >
          <span className='h-full w-6 rounded-full bg-d-accent' />
        </span>
        {navItems.map((item, idx) => {
          const selected = idx === activeIdx
          return (
            <Link
              key={item.path}
              href={item.path}
              aria-current={selected ? 'page' : undefined}
              onClick={e => onSelectCurrent(e, item.path)}
              className={
                'group relative flex h-[60px] min-h-[44px] flex-1 flex-col items-center justify-center gap-0.5 transition-colors duration-200 ' +
                (selected ? 'text-d-accent-light' : 'text-d-muted hover:text-d-text')
              }
            >
              <span className='transition-[scale] duration-150 ease-out-strong group-active:scale-90'>{item.icon}</span>
              <span className={'text-[12px] leading-4 ' + (selected ? 'font-semibold' : 'font-normal')}>
                {item.label}
              </span>
            </Link>
          )
        })}
      </div>
    </nav>
  )
}
