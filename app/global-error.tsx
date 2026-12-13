'use client'

import { useEffect } from 'react'

// 根布局本身崩溃时的最后兜底：此时全局样式可能未加载，只用内联样式。
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error('[global-error]', error)
  }, [error])

  return (
    <html lang='zh-CN'>
      <body
        style={{
          margin: 0,
          minHeight: '100dvh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#0a0f1e',
          color: '#f5f7fa',
          fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif',
        }}
      >
        <div role='alert' style={{ maxWidth: 320, padding: 24, textAlign: 'center' }}>
          <p style={{ margin: 0, fontSize: 19, fontWeight: 600, lineHeight: '24px' }}>WorldCredit 暂时无法打开</p>
          <p style={{ margin: '8px 0 0', fontSize: 13, lineHeight: '20px', color: '#9aa6bc' }}>
            应用启动时出错了。请重试；如果持续出现，稍后再打开。
          </p>
          <div style={{ display: 'flex', gap: 8, marginTop: 24 }}>
            <button
              type='button'
              onClick={reset}
              style={{ flex: 1, height: 44, border: 0, borderRadius: 12, background: '#3b6fe0', color: '#fff', fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
            >
              重试
            </button>
            <button
              type='button'
              onClick={() => window.location.assign('/dashboard')}
              style={{ flex: 1, height: 44, borderRadius: 12, border: '1px solid #26304a', background: '#1a2334', color: '#f5f7fa', fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
            >
              回到首页
            </button>
          </div>
        </div>
      </body>
    </html>
  )
}
