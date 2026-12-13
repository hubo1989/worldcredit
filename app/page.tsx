'use client'

import { useRouter } from 'next/navigation'
import { Button } from '@/components/obsidian/controls'
import { CardVisual } from '@/components/auth/AuthShell'
import { CardIcon, WalletIcon, ShieldIcon, GaugeIcon, RocketIcon } from '@/components/icons/WcIcon'

const FEATURES = [
  {
    icon: <WalletIcon size={22} />,
    tone: 'text-d-accent-light',
    title: '全景账单',
    body: '一站式聚合所有信用卡账单，清爽直观的负债总览，告别逾期风险。',
  },
  {
    icon: <ShieldIcon size={22} />,
    tone: 'text-d-success-ink',
    title: '数据安全',
    body: '独立部署的基础设施，严格的访问控制保护，您的财务数据仅您可见。',
  },
  {
    icon: <GaugeIcon size={22} />,
    tone: 'text-d-warn-ink',
    title: '极致体验',
    body: '专为移动端优化的交互设计，功能全面且无广告打扰，秒级触达。',
  },
]

export default function LandingPage() {
  const router = useRouter()

  return (
    <div className='obsidian-dashboard relative flex min-h-dvh flex-col overflow-hidden bg-d-bg text-d-text'>
      {/* 背景辉光：与登录页品牌面板同一光源方向 */}
      <div
        aria-hidden='true'
        className='pointer-events-none absolute -right-[20%] -top-[10%] h-[620px] w-[620px] rounded-full bg-[radial-gradient(circle,color-mix(in_srgb,var(--color-d-accent-light)_16%,transparent)_0%,transparent_70%)]'
      />

      <header className='relative mx-auto flex w-full max-w-5xl items-center justify-between px-5 py-4 md:px-8'>
        <span className='flex items-center gap-2'>
          <span className='flex h-9 w-9 items-center justify-center rounded-[10px] bg-gradient-to-br from-[#0a1230] to-d-accent text-white'>
            <CardIcon size={19} />
          </span>
          <span className='text-[16px] font-bold tracking-[-0.01em]'>WorldCredit</span>
        </span>
        <Button variant='secondary' size='sm' onClick={() => router.push('/login')}>
          登录
        </Button>
      </header>

      <main className='relative mx-auto grid w-full max-w-5xl flex-1 items-center gap-10 px-5 py-10 md:grid-cols-[1.1fr_0.9fr] md:gap-12 md:px-8 md:py-16'>
        <div className='wc-anim-rise-in'>
          <h1 className='text-[2.5rem] font-extrabold leading-[1.15] tracking-[-0.03em] md:text-[3.5rem]'>
            家庭信用卡管理
            <br />
            <span className='text-d-accent-light'>全新体验</span>
          </h1>
          <p className='mt-6 max-w-xl text-[16px] leading-[1.7] text-d-muted'>
            专业、简洁地聚合您的账单、权益和信用卡资产。提供智能分析与提醒，帮您轻松掌控家庭财务健康。
          </p>
          <div className='mt-9 flex flex-col gap-3 sm:flex-row'>
            <Button onClick={() => router.push('/dashboard')} className='h-12 px-8 text-[16px]'>
              开始使用
              <RocketIcon size={18} />
            </Button>
            <Button variant='secondary' onClick={() => router.push('/login')} className='h-12 px-8 text-[16px]'>
              登录系统
            </Button>
          </div>
        </div>

        <div aria-hidden='true' className='flex justify-center py-4 md:py-0'>
          <CardVisual />
        </div>
      </main>

      {/* 卖点：并列三栏 + 顶部细线，不再做三张一样的盒子卡片 */}
      <section className='relative mx-auto grid w-full max-w-5xl gap-8 px-5 pb-14 md:grid-cols-3 md:px-8'>
        {FEATURES.map((f) => (
          <div key={f.title} className='border-t border-d-border pt-5'>
            <span className={'flex items-center gap-2 text-[16px] font-bold ' + f.tone}>
              {f.icon}
              <span className='text-d-text'>{f.title}</span>
            </span>
            <p className='mt-2 text-[14px] leading-[1.7] text-d-muted'>{f.body}</p>
          </div>
        ))}
      </section>

      <footer className='relative py-6 text-center text-[13px] text-d-muted'>
        &copy; {new Date().getFullYear()} WorldCredit. All rights reserved.
      </footer>
    </div>
  )
}
