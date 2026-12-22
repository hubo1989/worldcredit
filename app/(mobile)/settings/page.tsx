'use client'

import { useState, useEffect, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { BottomSheet, ConfirmDialog, Toast } from '@/components/obsidian/overlays'
import { Alert, Spinner } from '@/components/obsidian/feedback'
import { useAuth } from '@/lib/auth'
import { useUserPreferences } from '@/lib/hooks/useUserPreferences'
import { useTheme, type ThemeMode } from '@/lib/hooks/useTheme'
import { DisplayPreferencesCard } from '@/components/settings/DisplayPreferencesCard'
import { ReminderPreferencesCard } from '@/components/settings/ReminderPreferencesCard'
import { GmailConnectPanel } from '@/components/mobile/GmailConnectPanel'
import { StatementPasswordVaultPanel } from '@/components/mobile/StatementPasswordVaultPanel'
import { EmailRecognitionRulesPanel } from '@/components/mobile/EmailRecognitionRulesPanel'
import { AiConsentPanel, AI_CONSENT_COPY } from '@/components/settings/AiConsent'
import { getAiConsentState } from '@/lib/api/aiConsent'
import { getGmailConnections } from '@/components/mobile/omnibusApi'
import { getGmailConnection, type GmailConnectionStatus } from '@/lib/api/gmail'
import { getBillImportDrafts } from '@/lib/api/billDrafts'
import { listEmailRecognitionRules } from '@/lib/api/emailRules'
import { getUnreadNotificationCount } from '@/lib/api/notifications'
import { countEnabledNotificationItems } from '@/lib/notifications.shared'
import { UserIcon, PromoIcon, BenefitIcon, ImportIcon, BellIcon, SettingsIcon, ChevronRightIcon, LockIcon, MoonIcon, SunIcon, MonitorIcon, AiSparkleIcon } from '@/components/icons/WcIcon'

const DOMAIN = '20160325.xyz'

/** 我的页列表项（暗色/亮色自适应）。整行点击热区 ≥ 48px */
function SettingsMenuRow({
  icon,
  title,
  subtitle,
  onClick,
  badge,
}: {
  icon: React.ReactNode
  title: string
  subtitle: string
  onClick: () => void
  badge?: React.ReactNode
}) {
  return (
    <button
      type='button'
      onClick={onClick}
      className='flex min-h-[52px] w-full items-center gap-3.5 px-4 py-3 text-left transition-colors active:bg-d-subtle'
    >
      <span className='flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-d-subtle text-d-accent-light'>
        {icon}
      </span>
      <span className='min-w-0 flex-1'>
        <span className='block truncate text-[15px] font-semibold leading-5 text-d-text'>{title}</span>
        <span className='mt-0.5 block truncate text-[12px] leading-4 text-d-muted'>{subtitle}</span>
      </span>
      {badge}
      <span className='shrink-0 text-d-muted opacity-60'>
        <ChevronRightIcon size={18} />
      </span>
    </button>
  )
}

const THEME_LABELS: Record<ThemeMode, string> = {
  dark: '暗色',
  light: '亮色',
  system: '跟随系统',
}

const THEME_ICONS: Record<ThemeMode, React.ReactNode> = {
  dark: <MoonIcon size={15} />,
  light: <SunIcon size={15} />,
  system: <MonitorIcon size={15} />,
}

function formatGmailSummary(
  status: GmailConnectionStatus | null,
  loading = false,
  error = false
): string {
  if (loading) return '加载中…'
  if (error) return '加载失败'
  if (status?.connected) return '已连接'
  if (status?.last_error) return '需重连'
  return '未连接'
}

export default function SettingsPage() {
  const { user, signOut } = useAuth()
  const router = useRouter()
  const { theme, cycleTheme } = useTheme()
  const {
    displayConfig,
    reminderConfig,
    updateDisplay,
    updateReminder,
    loading: loadingPrefs,
    loadError,
    refreshPreferences,
  } = useUserPreferences()

  const [gmailStatus, setGmailStatus] = useState<GmailConnectionStatus | null>(null)
  const [gmailCount, setGmailCount] = useState<number>(0)
  const [gmailLoading, setGmailLoading] = useState(true)
  const [gmailError, setGmailError] = useState(false)
  const [draftCount, setDraftCount] = useState<number>(0)
  const [showGmailSheet, setShowGmailSheet] = useState(false)
  const [showPasswordVaultSheet, setShowPasswordVaultSheet] = useState(false)
  const [showEmailRulesSheet, setShowEmailRulesSheet] = useState(false)
  const [showAiConsentSheet, setShowAiConsentSheet] = useState(false)
  const [aiConsentGranted, setAiConsentGranted] = useState<boolean | null>(null)
  const [emailRuleCount, setEmailRuleCount] = useState<number>(0)
  const [showReminderSheet, setShowReminderSheet] = useState(false)
  const [showDisplaySheet, setShowDisplaySheet] = useState(false)
  const [showLogoutDialog, setShowLogoutDialog] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [unreadNotifications, setUnreadNotifications] = useState<number | null>(null)

  const [notice, setNotice] = useState<{ open: boolean; message: string; severity: 'success' | 'error' | 'info' }>({
    open: false,
    message: '',
    severity: 'success',
  })

  const loadGmail = useCallback(async () => {
    setGmailLoading(true)
    setGmailError(false)
    try {
      const [drafts, multi, rules] = await Promise.all([
        getBillImportDrafts().catch(() => []),
        getGmailConnections().catch(() => null),
        listEmailRecognitionRules().catch(() => []),
      ])
      setDraftCount(drafts.length)
      setEmailRuleCount(rules.length)
      if (multi) {
        const activeCount = multi.filter(c => c.status === 'active').length
        const errItem = multi.find(c => c.last_error)
        setGmailCount(multi.length)
        setGmailStatus({
          connected: activeCount > 0,
          email: multi[0]?.email ?? null,
          status: activeCount > 0 ? 'active' : multi[0]?.status ?? null,
          last_sync_at: multi[0]?.last_sync_at ?? null,
          last_sync_summary: multi[0]?.last_sync_summary ?? null,
          last_error: errItem?.last_error ?? null,
        })
      } else {
        const res = await getGmailConnection()
        setGmailCount(res.connected ? 1 : 0)
        setGmailStatus(res)
      }
    } catch {
      setGmailError(true)
      setGmailCount(0)
      setGmailStatus(null)
    } finally {
      setGmailLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadGmail()
  }, [loadGmail])

  // AI 解析授权状态只用于入口胶囊；失败不打扰用户（面板内会给出明确错误与重试）。
  useEffect(() => {
    let cancelled = false
    getAiConsentState()
      .then(state => {
        if (!cancelled) setAiConsentGranted(state.granted)
      })
      .catch(err => {
        console.warn('[settings] failed to fetch AI consent state:', err)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const refreshUnreadCount = useCallback(async () => {
    try {
      const count = await getUnreadNotificationCount(false)
      setUnreadNotifications(count)
    } catch (err) {
      console.warn('[settings] failed to fetch unread notification count:', err)
      setUnreadNotifications(null)
    }
  }, [])

  useEffect(() => {
    void refreshUnreadCount()
    if (typeof window === 'undefined') return
    const onFocus = () => {
      void refreshUnreadCount()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshUnreadCount()
      }
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refreshUnreadCount])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    if (params.get('open') === 'reminders') {
      setShowReminderSheet(true)
      params.delete('open')
      const qs = params.toString()
      const cleanUrl = window.location.pathname + (qs ? `?${qs}` : '')
      window.history.replaceState(null, '', cleanUrl)
    }
  }, [])

  const isAdmin = user?.role === 'admin'
  const forwardAddress = user ? 'bills+' + user.id + '@' + DOMAIN : null

  const handleSignOut = async () => {
    setLoggingOut(true)
    try {
      await signOut()
      setShowLogoutDialog(false)
      router.push('/login')
    } catch (err) {
      setNotice({ open: true, message: err instanceof Error ? err.message : '退出登录失败', severity: 'error' })
    } finally {
      setLoggingOut(false)
    }
  }

  const copyText = async (text: string, label = '已复制') => {
    try {
      await navigator.clipboard.writeText(text)
      setNotice({ open: true, message: label, severity: 'success' })
    } catch {
      const el = document.createElement('textarea')
      el.value = text
      document.body.appendChild(el)
      el.select()
      document.execCommand('copy')
      document.body.removeChild(el)
      setNotice({ open: true, message: label, severity: 'success' })
    }
  }

  const themeLabel = THEME_LABELS[theme] ?? '跟随系统'

  // 计算偏好摘要胶囊文案（映射表/函数化，去嵌套三元；完整展示已选节点）
  const gmailSummary =
    gmailCount > 1
      ? `已连 ${gmailCount} 邮箱`
      : formatGmailSummary(gmailStatus, gmailLoading, gmailError)
  const billDays = reminderConfig?.remind_days_before ?? [3, 1, 0]
  const switchCounts = countEnabledNotificationItems(reminderConfig)
  const billDaysLabel = billDays.length > 0 ? `提前${billDays.join('/')}天` : '未设提醒'
  const reminderSummary = `${billDaysLabel} · ${switchCounts.enabled}/${switchCounts.total}项开`
  const displaySummary = `${displayConfig?.default_currency || 'CNY'} · ${displayConfig?.privacy_mode ? '隐私开启' : '隐私关闭'}`

  return (
    <div className='obsidian-dashboard min-h-dvh bg-d-bg px-4 sm:px-5 pb-24 pt-4 text-d-text'>
      {/* 顶部标题栏 + 主题切换 */}
      <div className='mb-3 flex items-center justify-between'>
        <h1 className='text-[22px] font-bold tracking-tight text-d-text'>我的</h1>
        <button
          type='button'
          onClick={cycleTheme}
          aria-label='切换外观主题'
          className='wc-press inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-d-border bg-d-surface px-3 py-1 text-[12px] font-semibold text-d-muted active:bg-d-subtle hover:text-d-text'
        >
          {THEME_ICONS[theme] ?? THEME_ICONS.system}
          {themeLabel}
        </button>
      </div>

      {/* 首屏加载失败防护条 */}
      {loadError && (
        <div className='mb-3'>
          <Alert severity='error'>
            <div className='flex items-center justify-between gap-3'>
              <span className='text-[12px]'>偏好设置加载失败，已展示默认或本地缓存项</span>
              <button
                type='button'
                onClick={() => refreshPreferences()}
                className='shrink-0 rounded-lg border border-d-border bg-d-subtle px-2.5 py-1 text-[11px] font-semibold text-d-accent-light'
              >
                重试
              </button>
            </div>
          </Alert>
        </div>
      )}

      {/* 账号头卡（消除硬编码渐变，角色胶囊与进入后台按钮平顺统一） */}
      <div className='mb-4 flex items-center gap-3.5 rounded-2xl border border-d-border bg-d-surface p-4'>
        <div className='flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-d-accent/40 bg-d-subtle text-[18px] font-bold text-d-accent-light'>
          {(user?.email?.[0] || 'U').toUpperCase()}
        </div>
        <div className='min-w-0 flex-1'>
          <p className='truncate text-[15px] font-bold leading-5 text-d-text'>
            {user?.email || '已登录用户'}
          </p>
          <div className='mt-1 flex items-center gap-2 flex-wrap'>
            {isAdmin ? (
              <>
                <span className='inline-flex items-center gap-1 rounded-full border border-d-gold-deep/60 bg-d-gold-soft px-2.5 py-0.5 text-[11px] font-semibold text-d-gold'>
                  ◆ 管理员
                </span>
                <button
                  type='button'
                  onClick={() => router.push('/admin/settings')}
                  className='inline-flex items-center text-[12px] font-semibold text-d-accent-light hover:underline active:opacity-80'
                >
                  进入后台 →
                </button>
              </>
            ) : (
              <span className='inline-flex items-center rounded-full border border-d-border bg-d-subtle px-2.5 py-0.5 text-[11px] font-medium text-d-muted'>
                普通用户
              </span>
            )}
          </div>
        </div>
      </div>

      {loadingPrefs && !displayConfig ? (
        <div className='flex justify-center py-12'>
          <Spinner size={24} />
        </div>
      ) : (
        <div className='flex flex-col gap-3'>
          {/* 分组一：卡包与权益管理（路由跳转组） */}
          <div>
            <p className='mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-d-muted'>
              卡包与权益管理
            </p>
            <div className='overflow-hidden rounded-2xl border border-d-border bg-d-surface divide-y divide-d-border/60'>
              <SettingsMenuRow
                icon={<UserIcon size={20} />}
                title='家庭管理'
                subtitle='持卡人与卡片管理'
                onClick={() => router.push('/holders')}
              />
              <SettingsMenuRow
                icon={<PromoIcon size={20} />}
                title='优惠活动'
                subtitle='可用优惠'
                onClick={() => router.push('/promos')}
              />
              <SettingsMenuRow
                icon={<BenefitIcon size={20} />}
                title='我的权益'
                subtitle='权益使用进度'
                onClick={() => router.push('/benefits')}
              />
            </div>
          </div>

          {/* 分组二：数据同步与偏好设置（BottomSheet 二级抽屉组） */}
          <div>
            <p className='mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-d-muted'>
              数据同步与偏好设置
            </p>
            <div className='overflow-hidden rounded-2xl border border-d-border bg-d-surface divide-y divide-d-border/60'>
              {/* 通知中心 */}
              <SettingsMenuRow
                icon={<BellIcon size={20} />}
                title='通知中心'
                subtitle='查看全部通知、标记已读与清理记录'
                onClick={() => router.push('/notifications')}
                badge={(() => {
                  if (unreadNotifications === null) return null
                  if (unreadNotifications > 0) {
                    return (
                      <span className='mr-0.5 shrink-0 rounded-full border border-d-danger/40 bg-d-danger-soft px-2.5 py-0.5 text-[11px] font-semibold text-d-danger-ink'>
                        {unreadNotifications > 99 ? '99+' : `${unreadNotifications} 未读`}
                      </span>
                    )
                  }
                  return (
                    <span className='mr-0.5 shrink-0 rounded-full border border-d-border bg-d-subtle px-2.5 py-0.5 text-[11px] font-semibold text-d-muted'>
                      全部已读
                    </span>
                  )
                })()}
              />

              {/* 邮箱账单导入 */}
              <SettingsMenuRow
                icon={<ImportIcon size={20} />}
                title='邮箱账单导入'
                subtitle='多 Gmail 直连聚合与 .eml 补录'
                onClick={() => setShowGmailSheet(true)}
                badge={
                  gmailLoading ? (
                    <span className='mr-0.5 shrink-0 rounded-full border border-d-border bg-d-subtle px-2.5 py-0.5 text-[11px] font-semibold text-d-muted'>
                      加载中…
                    </span>
                  ) : gmailError ? (
                    <div className='mr-0.5 flex items-center gap-1.5'>
                      <span className='rounded-full border border-d-danger-ink/30 bg-d-danger-soft px-2.5 py-0.5 text-[11px] font-semibold text-d-danger-ink'>
                        加载失败
                      </span>
                      <span
                        role='button'
                        tabIndex={0}
                        aria-label='重试'
                        onClick={(e) => {
                          e.stopPropagation()
                          void loadGmail()
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.stopPropagation()
                            void loadGmail()
                          }
                        }}
                        className='cursor-pointer rounded-md border border-d-border bg-d-subtle px-1.5 py-0.5 text-[11px] font-medium text-d-accent-light active:bg-d-surface hover:border-d-accent/40'
                      >
                        重试
                      </span>
                    </div>
                  ) : (
                    <span
                      className={
                        'mr-0.5 shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ' +
                        (gmailStatus?.connected
                          ? 'border border-d-success-ink/30 bg-d-success-soft text-d-success-ink'
                          : gmailStatus?.last_error
                          ? 'border border-d-gold-deep/50 bg-d-gold-soft text-d-gold'
                          : 'border border-d-border bg-d-subtle text-d-muted')
                      }
                    >
                      {gmailSummary}
                    </span>
                  )
                }
              />

              {/* AI 智能解析授权（T2-13）：未开启时 Gmail 同步 / 智能导入会被服务端 403 拦截 */}
              <SettingsMenuRow
                icon={<AiSparkleIcon size={20} />}
                title={AI_CONSENT_COPY.entryLabel}
                subtitle='账单智能导入与邮箱自动解析的单独同意，可随时撤回'
                onClick={() => setShowAiConsentSheet(true)}
                badge={
                  <span
                    className={
                      'mr-0.5 shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ' +
                      (aiConsentGranted === true
                        ? 'border border-d-success-ink/30 bg-d-success-soft text-d-success-ink'
                        : aiConsentGranted === false
                        ? 'border border-d-gold-deep/50 bg-d-gold-soft text-d-gold'
                        : 'border border-d-border bg-d-subtle text-d-muted')
                    }
                  >
                    {aiConsentGranted === true ? '已开启' : aiConsentGranted === false ? '未开启' : '…'}
                  </span>
                }
              />

              {/* 月结单密码本 */}
              <SettingsMenuRow
                icon={<LockIcon size={20} />}
                title='月结单密码本'
                subtitle='加密 PDF 自动解密规则与密码提示'
                onClick={() => setShowPasswordVaultSheet(true)}
                badge={
                  <span className='mr-0.5 shrink-0 rounded-full border border-d-gold-deep/40 bg-d-gold-soft px-2.5 py-0.5 text-[11px] font-semibold text-d-gold'>
                    AES-GCM
                  </span>
                }
              />

              {/* 邮件识别规则 */}
              <SettingsMenuRow
                icon={<SettingsIcon size={20} />}
                title='邮件识别规则'
                subtitle='已记住的忽略发件人与银行/卡片归属'
                onClick={() => setShowEmailRulesSheet(true)}
                badge={
                  <span className='mr-0.5 shrink-0 rounded-full border border-d-border bg-d-subtle px-2.5 py-0.5 text-[11px] font-semibold text-d-muted'>
                    {emailRuleCount} 条
                  </span>
                }
              />

              {/* 提醒偏好 */}
              <SettingsMenuRow
                icon={<BellIcon size={20} />}
                title='提醒偏好'
                subtitle='还款节点、权益到期与免打扰时段'
                onClick={() => setShowReminderSheet(true)}
                badge={
                  <span className='mr-0.5 shrink-0 rounded-full border border-d-accent/30 bg-d-subtle px-2.5 py-0.5 text-[11px] font-semibold text-d-accent-light'>
                    {reminderSummary}
                  </span>
                }
              />

              {/* 显示与币种 */}
              <SettingsMenuRow
                icon={<SettingsIcon size={20} />}
                title='显示与币种'
                subtitle='折算目标币种、卡面字段与隐私遮罩'
                onClick={() => setShowDisplaySheet(true)}
                badge={
                  <span className='mr-0.5 shrink-0 rounded-full border border-d-gold-deep/40 bg-d-gold-soft px-2.5 py-0.5 text-[11px] font-semibold text-d-gold'>
                    {displaySummary}
                  </span>
                }
              />
            </div>
          </div>

          {/* 分组三：账号退出 */}
          <div className='mt-1 overflow-hidden rounded-2xl border border-d-border bg-d-surface'>
            <button
              type='button'
              onClick={() => setShowLogoutDialog(true)}
              className='flex min-h-[48px] w-full items-center justify-center gap-2 text-[14px] font-bold text-d-danger-ink transition-colors active:bg-d-danger-soft'
            >
              ⎋ 退出登录
            </button>
          </div>
        </div>
      )}

      {/* BottomSheet 1: 邮箱账单导入 */}
      <BottomSheet
        open={showGmailSheet}
        title='邮箱账单导入'
        onClose={() => {
          setShowGmailSheet(false)
          void loadGmail()
        }}
      >
        <div className='flex flex-col gap-3.5 pb-6 text-d-text'>
          {/* Gmail 直连面板 */}
          <GmailConnectPanel />

          {/* 前往统一账单草稿箱入口 */}
          <button
            type='button'
            onClick={() => {
              setShowGmailSheet(false)
              router.push('/bills?drafts=1')
            }}
            className='flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-d-accent/40 bg-d-surface px-4 text-[13px] font-semibold text-d-accent-light transition-colors active:bg-d-subtle'
          >
            <ImportIcon size={16} />
            前往账单草稿箱{draftCount > 0 ? `（${draftCount} 条待办）` : ''} →
          </button>

          <button
            type='button'
            onClick={() => {
              setShowGmailSheet(false)
              router.push('/gmail-ledger')
            }}
            className='text-center text-[12px] font-medium text-d-muted underline underline-offset-2'
          >
            查看历史邮箱账单只读存档
          </button>

          {/* 专属 .eml 补录卡片 */}
          <div className='rounded-2xl border border-d-border bg-d-surface p-4'>
            <p className='text-[14px] font-semibold text-d-text'>收账单邮箱（补录通道）</p>
            <p className='mt-1 text-[12px] leading-4 text-d-muted'>
              把账单邮件作为附件（.eml）转发到此专属地址补录。银行自动转发会被 DMARC 拒收，日常导入建议使用 Gmail 直连。
            </p>

            {forwardAddress && (
              <div className='mt-3 flex items-center gap-2.5 rounded-xl bg-d-bg p-3 border border-d-border/80'>
                <div className='min-w-0 flex-1'>
                  <p className='text-[11px] font-medium text-d-muted'>专属地址</p>
                  <p className='mt-0.5 break-all font-mono text-[12px] font-semibold text-d-gold'>
                    {forwardAddress}
                  </p>
                </div>
                <button
                  type='button'
                  aria-label='复制专属地址'
                  onClick={() => copyText(forwardAddress, '专属地址已复制')}
                  className='min-h-[40px] shrink-0 rounded-lg border border-d-border bg-d-subtle px-3 text-[12px] font-semibold text-d-accent-light active:bg-d-surface'
                >
                  复制
                </button>
              </div>
            )}
          </div>
        </div>
      </BottomSheet>

      {/* BottomSheet 1b: 月结单密码本 */}
      <BottomSheet
        open={showPasswordVaultSheet}
        title='月结单密码本'
        onClose={() => setShowPasswordVaultSheet(false)}
      >
        <div className='pb-6'>
          <StatementPasswordVaultPanel />
        </div>
      </BottomSheet>

      {/* BottomSheet 1c: 邮件识别规则 */}
      <BottomSheet
        open={showEmailRulesSheet}
        title='邮件识别规则'
        onClose={() => setShowEmailRulesSheet(false)}
      >
        <div className='pb-6'>
          <EmailRecognitionRulesPanel onChanged={() => void loadGmail()} />
        </div>
      </BottomSheet>

      {/* BottomSheet 2: 提醒偏好配置 */}
      <BottomSheet
        open={showReminderSheet}
        title='提醒偏好配置'
        onClose={() => setShowReminderSheet(false)}
      >
        <div className='pb-6'>
          <ReminderPreferencesCard
            config={reminderConfig}
            onChange={async (updates) => {
              try {
                await updateReminder(updates)
                setNotice({ open: true, message: '提醒规则已保存', severity: 'success' })
              } catch (err) {
                setNotice({
                  open: true,
                  message: err instanceof Error ? err.message : '保存失败，已自动回滚',
                  severity: 'error',
                })
              }
            }}
            disabled={loadingPrefs}
          />
        </div>
      </BottomSheet>

      {/* BottomSheet: AI 智能解析授权 */}
      <BottomSheet
        open={showAiConsentSheet}
        title={AI_CONSENT_COPY.entryLabel}
        onClose={() => setShowAiConsentSheet(false)}
      >
        <div className='pb-6'>
          <AiConsentPanel onChanged={state => setAiConsentGranted(state.granted)} />
        </div>
      </BottomSheet>

      {/* BottomSheet 3: 显示与币种偏好 */}
      <BottomSheet
        open={showDisplaySheet}
        title='显示与币种偏好'
        onClose={() => setShowDisplaySheet(false)}
      >
        <div className='pb-6'>
          <DisplayPreferencesCard
            config={displayConfig}
            onChange={async (updates) => {
              try {
                await updateDisplay(updates)
                setNotice({ open: true, message: '显示偏好已保存', severity: 'success' })
              } catch (err) {
                setNotice({
                  open: true,
                  message: err instanceof Error ? err.message : '保存失败，已自动回滚',
                  severity: 'error',
                })
              }
            }}
            disabled={loadingPrefs}
          />
        </div>
      </BottomSheet>

      {/* 退出登录二次确认弹窗 */}
      <ConfirmDialog
        open={showLogoutDialog}
        title='退出登录'
        onClose={() => !loggingOut && setShowLogoutDialog(false)}
        actions={
          <>
            <button
              type='button'
              disabled={loggingOut}
              onClick={() => setShowLogoutDialog(false)}
              className='min-h-[40px] rounded-xl border border-d-border bg-d-subtle px-4 text-[13px] font-semibold text-d-muted transition-colors active:bg-d-surface'
            >
              取消
            </button>
            <button
              type='button'
              disabled={loggingOut}
              onClick={handleSignOut}
              className='min-h-[40px] rounded-xl bg-d-danger px-4 text-[13px] font-semibold text-white transition-opacity active:opacity-85 disabled:opacity-50'
            >
              {loggingOut ? '退出中…' : '确认退出'}
            </button>
          </>
        }
      >
        <p className='text-[13px] leading-5 text-d-muted'>
          确定要退出当前账号吗？本地缓存与偏好配置将安全保留。
        </p>
      </ConfirmDialog>

      {/* 操作提示 Toast */}
      <Toast
        open={notice.open}
        message={notice.message}
        severity={notice.severity}
        autoHideMs={2500}
        onClose={() => setNotice((prev) => ({ ...prev, open: false }))}
      />
    </div>
  )
}
