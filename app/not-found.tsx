import Link from 'next/link'

export default function NotFound() {
  return (
    <main className='obsidian-dashboard flex min-h-dvh flex-col items-center justify-center bg-d-bg px-6 text-center text-d-text'>
      <p className='num-tabular text-[56px] font-bold leading-none tracking-[-0.04em] text-d-accent-light'>404</p>
      <h1 className='mt-4 text-[19px] font-semibold leading-6 tracking-[-0.01em]'>没有找到这个页面</h1>
      <p className='mt-2 max-w-xs text-[13px] leading-5 text-d-muted'>链接可能已经失效，或者页面已被移动。</p>
      <div className='mt-7 flex w-full max-w-xs gap-2'>
        <Link
          href='/dashboard'
          className='wc-press flex h-11 flex-1 items-center justify-center rounded-xl bg-d-accent text-[14px] font-semibold text-white hover:bg-d-accent/90'
        >
          回到首页
        </Link>
        <Link
          href='/bills'
          className='wc-press flex h-11 flex-1 items-center justify-center rounded-xl border border-d-border bg-d-subtle text-[14px] font-semibold text-d-text hover:bg-d-border/40'
        >
          查看账单
        </Link>
      </div>
    </main>
  )
}
