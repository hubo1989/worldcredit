'use client'

import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { AlertCircleIcon, AlertIcon, CheckIcon, CloseIcon } from '@/components/icons/WcIcon'
import { usePresence } from './presence'

// ── 浮层基础设施 ──────────────────────────────────────────────────────────
// 进出场是挂载式关键帧（globals.css 的 wc-anim-*）；关闭时先播退场再卸载（usePresence）。

const MODAL_EXIT_MS = 170
const SHEET_EXIT_MS = 240

/**
 * 退场期间沿用打开时最后一帧的内容：调用方常在关闭时同步清空数据
 *（如 `{target && <Form />}`），不冻结的话面板会在淡出的 170ms 里先塌成空壳。
 */
function useExitSnapshot<T>(open: boolean, content: T): T {
  const snapshot = useRef(content)
  if (open) snapshot.current = content
  return open ? content : snapshot.current
}

// 叠放的浮层只让最上层响应 Esc；滚动锁按引用计数，嵌套浮层乱序关闭也能还原。
const overlayStack: string[] = []
let scrollLockCount = 0
let savedBodyOverflow = ''

function useOverlayLayer(active: boolean, onEscape: () => void, escapeEnabled: boolean) {
  const id = useId()
  const handlerRef = useRef({ onEscape, escapeEnabled })
  useEffect(() => {
    handlerRef.current = { onEscape, escapeEnabled }
  })

  useEffect(() => {
    if (!active) return
    overlayStack.push(id)
    if (scrollLockCount++ === 0) {
      savedBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || overlayStack[overlayStack.length - 1] !== id) return
      if (!handlerRef.current.escapeEnabled) return
      e.stopPropagation()
      handlerRef.current.onEscape()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      const idx = overlayStack.lastIndexOf(id)
      if (idx >= 0) overlayStack.splice(idx, 1)
      if (--scrollLockCount === 0) document.body.style.overflow = savedBodyOverflow
    }
  }, [active, id])
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** 打开时把焦点移进面板（不抢 autoFocus），Tab 在面板内循环，关闭后焦点回到触发处。 */
function useFocusTrap(active: boolean, panelRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!active) return
    const panel = panelRef.current
    if (!panel) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true })

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        el => el.getAttribute('aria-hidden') !== 'true',
      )
      if (items.length === 0) {
        e.preventDefault()
        panel.focus({ preventScroll: true })
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const current = document.activeElement
      if (e.shiftKey && (current === first || current === panel)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && current === last) {
        e.preventDefault()
        first.focus()
      }
    }
    panel.addEventListener('keydown', onKey)
    return () => {
      panel.removeEventListener('keydown', onKey)
      if (previous && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [active, panelRef])
}

function OverlayTitle({ id, title, dismissible, onClose }: {
  id: string
  title: ReactNode
  dismissible: boolean
  onClose: () => void
}) {
  return (
    <>
      <p id={id} className='text-[17px] font-semibold leading-6'>{title}</p>
      {dismissible ? (
        <button
          type='button'
          aria-label='关闭'
          onClick={onClose}
          className='wc-press -my-2 -mr-2.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-d-muted hover:bg-d-subtle hover:text-d-text'
        >
          <CloseIcon size={18} />
        </button>
      ) : null}
    </>
  )
}

/** 通用模态弹窗（对应 MUI Dialog）：居中卡片 + 标题 + 内容 + 底部操作区。 */
export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  dismissible = true,
  maxWidth = 'sm',
}: {
  open: boolean
  title?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  /** 确认中置 false 可禁止 Esc/遮罩关闭 */
  dismissible?: boolean
  maxWidth?: 'sm' | 'md'
}) {
  const { present, closing } = usePresence(open, MODAL_EXIT_MS)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const view = useExitSnapshot(open, { title, children, footer })
  useOverlayLayer(open, onClose, dismissible)
  useFocusTrap(open && present, panelRef)
  if (!present) return null

  return (
    <div className={'fixed inset-0 z-[1300] flex items-center justify-center p-4' + (closing ? ' pointer-events-none' : '')}>
      <button
        type='button'
        aria-label='关闭'
        tabIndex={-1}
        onClick={() => dismissible && onClose()}
        className={'absolute inset-0 cursor-default bg-[var(--scrim)] ' + (closing ? 'wc-anim-backdrop-out' : 'wc-anim-backdrop-in')}
      />
      <div
        ref={panelRef}
        role='dialog'
        aria-modal='true'
        aria-labelledby={view.title ? titleId : undefined}
        tabIndex={-1}
        className={
          'relative flex max-h-[85dvh] w-full flex-col rounded-2xl border border-d-border bg-d-surface text-d-text shadow-2xl outline-none ' +
          (maxWidth === 'md' ? 'max-w-md ' : 'max-w-sm ') +
          (closing ? 'wc-anim-pop-out' : 'wc-anim-pop-in')
        }
      >
        {view.title ? (
          <div className='flex items-center justify-between gap-3 px-5 pt-5'>
            <OverlayTitle id={titleId} title={view.title} dismissible={dismissible} onClose={onClose} />
          </div>
        ) : null}
        <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4'>{view.children}</div>
        {view.footer ? <div className='flex justify-end gap-2 px-5 pb-5'>{view.footer}</div> : null}
      </div>
    </div>
  )
}

/** 底部抽屉（对应 MUI Drawer bottom / SwipeableDrawer）。把手与标题区可下拉关闭。 */
export function BottomSheet({
  open,
  title,
  onClose,
  children,
  footer,
  dismissible = true,
}: {
  open: boolean
  title?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  dismissible?: boolean
}) {
  const { present, closing } = usePresence(open, SHEET_EXIT_MS)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const view = useExitSnapshot(open, { title, children, footer })
  const openRef = useRef(open)
  const drag = useRef<{ startY: number; startT: number; dy: number; pointerId: number } | null>(null)
  useEffect(() => {
    openRef.current = open
  })
  useOverlayLayer(open, onClose, dismissible)
  useFocusTrap(open && present, panelRef)

  const settleBack = () => {
    const panel = panelRef.current
    if (!panel) return
    panel.style.transition = 'transform 320ms var(--ease-drawer)'
    panel.style.transform = ''
    window.setTimeout(() => {
      if (panelRef.current === panel) panel.style.transition = ''
    }, 340)
  }

  const onDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dismissible || closing || e.button !== 0) return
    if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) return
    drag.current = { startY: e.clientY, startT: performance.now(), dy: 0, pointerId: e.pointerId }
    e.currentTarget.setPointerCapture(e.pointerId)
    if (panelRef.current) panelRef.current.style.transition = 'none'
  }

  const onDragMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    const panel = panelRef.current
    if (!d || !panel || e.pointerId !== d.pointerId) return
    const raw = e.clientY - d.startY
    // 向上拖只给一点橡皮筋阻尼，向下 1:1 跟手
    d.dy = raw >= 0 ? raw : -Math.min(12, Math.sqrt(-raw) * 1.6)
    panel.style.transform = `translateY(${d.dy}px)`
  }

  const onDragEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    drag.current = null
    const panel = panelRef.current
    if (!d || !panel || e.pointerId !== d.pointerId) return
    const velocity = d.dy / Math.max(1, performance.now() - d.startT)
    if (d.dy > panel.offsetHeight * 0.3 || (d.dy > 24 && velocity > 0.11)) {
      onClose()
      // 父级拒绝关闭（如提交中）时回弹，避免面板停在半空
      requestAnimationFrame(() => {
        if (openRef.current) settleBack()
      })
      return
    }
    settleBack()
  }

  if (!present) return null

  return (
    <div className={'fixed inset-0 z-[1300] flex items-end justify-center' + (closing ? ' pointer-events-none' : '')}>
      <button
        type='button'
        aria-label='关闭'
        tabIndex={-1}
        onClick={() => dismissible && onClose()}
        className={'absolute inset-0 cursor-default bg-[var(--scrim)] ' + (closing ? 'wc-anim-backdrop-out' : 'wc-anim-backdrop-in')}
      />
      <div
        ref={panelRef}
        role='dialog'
        aria-modal='true'
        aria-labelledby={view.title ? titleId : undefined}
        tabIndex={-1}
        className={
          'relative flex max-h-[85dvh] w-full max-w-[600px] flex-col rounded-t-[20px] border-t border-d-border bg-d-surface text-d-text shadow-2xl outline-none ' +
          (closing ? 'wc-anim-sheet-out' : 'wc-anim-sheet-in')
        }
      >
        <div
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragEnd}
          className={'shrink-0 select-none pb-1' + (dismissible ? ' cursor-grab touch-none active:cursor-grabbing' : '')}
        >
          <span aria-hidden='true' className='mx-auto mt-2.5 block h-1 w-10 rounded-full bg-d-border' />
          {view.title ? (
            <div className='flex items-center justify-between gap-3 px-5 pt-3'>
              <OverlayTitle id={titleId} title={view.title} dismissible={dismissible} onClose={onClose} />
            </div>
          ) : null}
        </div>
        <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4'>{view.children}</div>
        {view.footer ? (
          <div className='flex justify-end gap-2 border-t border-d-border px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]'>
            {view.footer}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** 暗色确认框。Esc / 点遮罩关闭；确认中由调用方传入空 onClose 屏蔽关闭。 */
export function ConfirmDialog({
  open, title, onClose, children, actions,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
  actions: ReactNode
}) {
  const { present, closing } = usePresence(open, MODAL_EXIT_MS)
  const panelRef = useRef<HTMLDivElement>(null)
  const view = useExitSnapshot(open, { title, children, actions })
  useOverlayLayer(open, onClose, true)
  useFocusTrap(open && present, panelRef)
  if (!present) return null

  return (
    <div className={'fixed inset-0 z-[1300] flex items-end justify-center px-4 pb-[max(2rem,env(safe-area-inset-bottom))] sm:items-center sm:pb-0' + (closing ? ' pointer-events-none' : '')}>
      <button
        type='button'
        aria-label='关闭'
        tabIndex={-1}
        onClick={onClose}
        className={'absolute inset-0 cursor-default bg-[var(--scrim)] ' + (closing ? 'wc-anim-backdrop-out' : 'wc-anim-backdrop-in')}
      />
      <div
        ref={panelRef}
        role='dialog'
        aria-modal='true'
        aria-label={view.title}
        tabIndex={-1}
        className={
          'relative w-full max-w-sm rounded-2xl border border-d-border bg-d-surface p-5 text-d-text shadow-2xl outline-none ' +
          (closing ? 'wc-anim-pop-out' : 'wc-anim-pop-in')
        }
      >
        <p className='text-[17px] font-semibold leading-6'>{view.title}</p>
        <div className='mt-3'>{view.children}</div>
        <div className='mt-4 flex justify-end gap-2'>{view.actions}</div>
      </div>
    </div>
  )
}

const TOAST_TONE: Record<string, { box: string; icon: ReactNode }> = {
  success: { box: 'border-d-success-ink/40 bg-d-success-soft text-d-success-ink', icon: <CheckIcon size={18} /> },
  info: { box: 'border-d-accent/40 bg-d-subtle text-d-accent-light', icon: <AlertIcon size={18} /> },
  error: { box: 'border-d-danger/40 bg-d-danger-soft text-d-danger-ink', icon: <AlertCircleIcon size={18} /> },
}

/** 底部短时提示。autoHideMs 为 0 时不自动关闭；点按提示可提前关闭。 */
export function Toast({
  open, message, severity = 'success', onClose, autoHideMs = 3500,
}: {
  open: boolean
  message: string
  severity?: 'success' | 'info' | 'error'
  onClose: () => void
  autoHideMs?: number
}) {
  const visible = open && !!message
  const { present, closing } = usePresence(visible, MODAL_EXIT_MS)
  const onCloseRef = useRef(onClose)
  // 退场期间调用方可能已清空 message，保留最后一条用于退场动画
  const [shown, setShown] = useState({ message, severity })
  useEffect(() => {
    onCloseRef.current = onClose
  })
  useEffect(() => {
    if (visible) setShown({ message, severity })
  }, [visible, message, severity])
  // 计时只跟随「这条提示」本身；调用方每次渲染传入的新 onClose 不再重置计时
  useEffect(() => {
    if (!visible || autoHideMs <= 0) return
    const timer = window.setTimeout(() => onCloseRef.current(), autoHideMs)
    return () => window.clearTimeout(timer)
  }, [visible, message, autoHideMs])

  if (!present) return null
  const current = visible ? { message, severity } : shown
  const tone = TOAST_TONE[current.severity] ?? TOAST_TONE.success

  return (
    <div className='pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)_+_5.5rem)] z-[1400] flex justify-center px-4'>
      <div
        role={current.severity === 'error' ? 'alert' : 'status'}
        aria-live={current.severity === 'error' ? 'assertive' : 'polite'}
        onClick={() => onCloseRef.current()}
        className={
          'flex max-w-sm items-start gap-2.5 rounded-2xl border px-4 py-3 text-[13px] font-semibold leading-5 shadow-2xl ' +
          tone.box +
          (closing ? ' wc-anim-toast-out' : ' pointer-events-auto wc-anim-toast-in')
        }
      >
        <span className='mt-px shrink-0'>{tone.icon}</span>
        <span className='min-w-0'>{current.message}</span>
      </div>
    </div>
  )
}
