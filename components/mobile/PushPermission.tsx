'use client'

import { useEffect, useState } from 'react'
import { BellIcon } from '@/components/icons/WcIcon'
import { usePresence } from '@/components/obsidian/presence'
import { subscribePush } from '@/lib/api/push'
import { useAuth } from '@/lib/auth'

// 「稍后」只是暂缓，不是拒绝：7 天内不再打扰，之后再提示一次。
const SNOOZE_KEY = 'worldcredit_push_prompt_snooze_until'
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000

function isSnoozed(): boolean {
  try {
    return Number(localStorage.getItem(SNOOZE_KEY) || 0) > Date.now()
  } catch {
    return false
  }
}

function snoozePrompt() {
  try {
    localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS))
  } catch {
    // 存储不可用时只在本次会话内隐藏
  }
}

/** Fetch the VAPID public key at runtime so production works without a rebuild. */
async function fetchVapidPublicKey(): Promise<string | null> {
  try {
    const res = await fetch('/api/push/public-key')
    if (!res.ok) return null
    const data = (await res.json()) as { publicKey?: string }
    return data.publicKey || null
  } catch {
    return null
  }
}

/** Convert base64url string to Uint8Array for PushManager.subscribe */
function urlBase64ToUint8Array(base64String: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = atob(base64)
  const arr = new Uint8Array(rawData.length)
  for (let i = 0; i < rawData.length; i++) arr[i] = rawData.charCodeAt(i)
  return arr.buffer
}

/**
 * Saves a PushSubscription through the dedicated RPC API (upsert on endpoint).
 */
async function savePushSubscription(
  sub: globalThis.PushSubscription
): Promise<void> {
  const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
    throw new Error('推送订阅缺少必要的密钥')
  }
  await subscribePush({ endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth })
}

/**
 * PushPermission:
 * - Shown when Push is supported and configured but not yet granted; 「稍后」snoozes it for 7 days.
 * - Requests permission → subscribes → saves via RPC.
 */
export function PushPermission() {
  const { user } = useAuth()
  const [show, setShow] = useState(false)
  const [subscribed, setSubscribed] = useState(false)
  const [supported, setSupported] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return

    let cancelled = false
    let timer: number | undefined
    fetchVapidPublicKey().then(publicKey => {
      if (cancelled || !publicKey) return

      setSupported(true)

      // Already granted → subscribe silently
      if (Notification.permission === 'granted') {
        subscribeSilently(publicKey)
        return
      }

      // Denied, or snoozed via 「稍后」 → don't prompt
      if (Notification.permission === 'denied' || isSnoozed()) return

      // default → show banner after short delay
      timer = window.setTimeout(() => setShow(true), 3000)
    })
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user])

  const subscribeSilently = async (publicKey: string) => {
    if (!user || subscribed) return
    try {
      const reg = await navigator.serviceWorker.ready
      let sub = await reg.pushManager.getSubscription()
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        })
      }
      await savePushSubscription(sub)
      setSubscribed(true)
    } catch (err) {
      console.warn('[PushPermission] silent subscribe failed', err)
    }
  }

  const handleAllow = async () => {
    setShow(false)
    if (!user) return
    try {
      const publicKey = await fetchVapidPublicKey()
      if (!publicKey) return
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') return

      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      })
      await savePushSubscription(sub)
      setSubscribed(true)
    } catch (err) {
      console.warn('[PushPermission] subscribe failed', err)
    }
  }

  const { present, closing } = usePresence(show && supported && !subscribed, 170)
  if (!present) return null

  // 顶部居中横幅：窄屏放不下时按钮整行下移，文字保持完整（nowrap + 不收缩）
  return (
    <div className='pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)_+_0.5rem)] z-[1400] flex justify-center px-4'>
      <div
        role='status'
        className={
          'flex w-full max-w-md flex-wrap items-center gap-x-2 gap-y-1.5 rounded-2xl border border-d-accent/40 bg-d-surface px-3 py-2 text-d-text shadow-2xl ' +
          (closing ? 'wc-anim-banner-out' : 'pointer-events-auto wc-anim-banner-in')
        }
      >
        <BellIcon size={18} className='shrink-0 text-d-accent-light' />
        <span className='min-w-0 flex-1 text-[14.5px] leading-[18px]'>开启还款提醒，到期前不再遗忘</span>
        <span className='ml-auto flex shrink-0 flex-nowrap items-center gap-1.5'>
          <button
            type='button'
            onClick={() => {
              snoozePrompt()
              setShow(false)
            }}
            className='wc-press min-h-[36px] whitespace-nowrap rounded-full px-2.5 py-1 text-[14.5px] leading-[18px] font-semibold text-d-muted active:text-d-text'
          >
            稍后
          </button>
          <button
            type='button'
            onClick={handleAllow}
            className='wc-press min-h-[36px] whitespace-nowrap rounded-full bg-d-accent px-3 py-1 text-[14.5px] leading-[18px] font-semibold text-white'
          >
            开启提醒
          </button>
        </span>
      </div>
    </div>
  )
}
