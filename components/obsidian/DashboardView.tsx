'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import type { BillDashboardItem } from '@/lib/api/bills'
import { categoryLabel, type PayableWithStatus } from '@/lib/api/payables'
import type { MissingStatementSummary } from '@/components/mobile/supplementBillApi'
import { AlertCircleIcon, BellIcon, ChevronRightIcon, PromoIcon } from '@/components/icons/WcIcon'
import { MoneyFlow } from './MoneyFlow'
import {
  billCurrency,
  computeMetrics,
  formatMoney,
  FUTURE_RANGES,
  payableRemaining,
  type FutureRange,
  type HolderFilter,
} from '@/lib/dashboard-metrics'
import { getEffectiveCardName } from '@/lib/utils'

export type DashboardMetrics = ReturnType<typeof computeMetrics>

export interface DashboardViewProps {
  metrics: DashboardMetrics
  holderPills: Array<{ value: HolderFilter; label: string; fullName?: string }>
  holderFilter: HolderFilter
  onHolderFilter: (v: HolderFilter) => void
  futureRange: FutureRange
  onFutureRange: (r: FutureRange) => void
  debtExpanded: boolean
  onDebtExpanded: () => void
  privacyOn: boolean
  privacyIcon: ReactNode
  onTogglePrivacy: () => void
  amountClass: string
  displayCurrency: string
  onPaySingle: (e: React.MouseEvent, bill: BillDashboardItem) => void
  onPayPayable?: (e: React.MouseEvent, payable: PayableWithStatus) => void
  payingPayableId?: string | null
  onPayAllOpen: () => void
  onNavBills: () => void
  onNavPromos: () => void
  onNavCashflowForecast?: () => void
  onNavNotifications?: () => void
  debtBreakdown?: {
    totalDebt: number
    installmentOwed: number
    loanOwed: number
    plainOwed: number
    unconvertedCurrencies?: string[]
  }
  unreadNotificationCount?: number
  totalCardCount: number
  holders: Array<{ id: string; name: string }>
  cardsByHolder: Record<string, number>
  quickActions: Array<{ key: string; label: string; icon: ReactNode; onClick: () => void }>
  promoCount: number | null
  /** 最紧急的权益待办（≤3 条，Task 16）；账单风险排序不受影响。 */
  urgentReminders: Array<{ event: { event_key: string; kind: string; title: string; local_date_on: string; action_hint: string } }>
  /** 已登录用户展示口径：姓名缺失时回落到邮箱前缀，避免把所有人显示成同一个人。 */
  userName: string | null
  userEmail: string | null
  missingStatements?: MissingStatementSummary[]
  onSupplementMissing?: (item: MissingStatementSummary) => void
  onNavMissingBills?: () => void
}

export function DashboardView(vm: DashboardViewProps) {
  const {
    metrics, holderPills, holderFilter, onHolderFilter, futureRange, onFutureRange,
    debtExpanded, onDebtExpanded, privacyOn, privacyIcon, onTogglePrivacy,
    amountClass, displayCurrency, onPaySingle, onPayPayable, payingPayableId, onPayAllOpen,
    onNavBills, onNavPromos, onNavCashflowForecast, onNavNotifications, unreadNotificationCount = 0,
    totalCardCount, holders, cardsByHolder,
    quickActions, promoCount, userName, userEmail, urgentReminders, debtBreakdown,
    missingStatements = [], onSupplementMissing, onNavMissingBills,
  } = vm

  const extMetrics = metrics as DashboardMetrics & {
    totalDebt?: number
    installmentOwed?: number
    loanOwed?: number
  }
  const plainOwedValue = debtBreakdown?.plainOwed ?? metrics.plainOwed
  const installmentOwedValue = debtBreakdown?.installmentOwed ?? extMetrics.installmentOwed ?? 0
  const loanOwedValue = debtBreakdown?.loanOwed ?? extMetrics.loanOwed ?? 0
  const totalDebtValue =
    debtBreakdown?.totalDebt ?? extMetrics.totalDebt ?? plainOwedValue + installmentOwedValue + loanOwedValue

  // 头像/称呼都来自当前登录用户；邮箱前缀只是兜底，不能再写死成某一个人的名字。
  const emailPrefix = (userEmail || '').split('@')[0]
  const displayName = (userName || '').trim() || emailPrefix || '我'
  const avatarInitial = (displayName.trim().charAt(0) || '我').toUpperCase()

  return (
    <div className="obsidian-dashboard wc-anim-rise-in min-h-dvh bg-d-bg pb-16 text-d-text">
      {/* 页头：问候 + 通知中心 + 隐私开关 */}
      <div className="flex items-center gap-3 px-5 pt-5">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-d-accent text-sm font-bold text-white">{avatarInitial}</div>
        <div className="flex-1">
          <p className="text-[11px] leading-4 text-d-muted">概览</p>
          <p className="text-[15px] font-bold leading-5">{displayName}</p>
        </div>
        {onNavNotifications && (
          <button
            type="button"
            onClick={onNavNotifications}
            aria-label="通知中心"
            className="wc-press relative flex h-11 w-11 items-center justify-center rounded-full border border-d-border bg-d-surface text-d-text"
          >
            <BellIcon size={20} />
            {unreadNotificationCount > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-d-danger px-1 text-[10px] font-bold text-white">
                {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
              </span>
            )}
          </button>
        )}
        <button
          type="button"
          onClick={onTogglePrivacy}
          aria-label={privacyOn ? '显示金额' : '隐匿金额'}
          aria-pressed={privacyOn}
          className="wc-press flex h-11 w-11 items-center justify-center rounded-full border border-d-border bg-d-surface"
        >
          {privacyIcon}
        </button>
      </div>

      {/* 居中大余额 */}
      <div className="mt-4 flex flex-col items-center gap-2 px-5">
        <p className="text-xs text-d-muted">总待还款</p>
        <p className={amountClass + ' text-[34px] font-bold leading-none tracking-[-0.02em]'}>
          <MoneyFlow value={metrics.totalPending} currency={displayCurrency} />
        </p>
        <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-1.5">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-d-muted">含逾期</span>
            <span className={amountClass + ' text-[13px] font-semibold text-d-danger-ink'}>
              {formatMoney(metrics.overdueAmount, displayCurrency)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-d-muted">当日待还</span>
            <span
              className={
                amountClass +
                ' text-[13px] font-semibold ' +
                (metrics.dueTodayAmount > 0 ? 'text-d-gold' : 'text-d-success-ink')
              }
            >
              {formatMoney(metrics.dueTodayAmount, displayCurrency)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-d-muted">未来 {futureRange} 天</span>
            <span className={amountClass + ' text-[13px] font-semibold text-d-warn-ink'}>
              {formatMoney(metrics.futureAmount, displayCurrency)}
            </span>
          </div>
        </div>
        {metrics.unconvertedCurrencies.length > 0 && (
          <p className="text-[11px] text-d-muted">
            未含汇率：{metrics.unconvertedCurrencies.join('、')} 未计入合计
          </p>
        )}
      </div>

      {/* 逾期风险条 */}
      {metrics.overdueBills.length > 0 && (
        <div className="mx-5 mt-4 flex items-center gap-3 rounded-xl bg-d-danger-soft p-3">
          <AlertCircleIcon size={20} className="shrink-0 text-d-danger-ink" />
          <div className="flex-1">
            <p className="text-xs font-bold text-d-danger-ink">{metrics.overdueBills.length} 笔账单已逾期</p>
            <p className="text-[11px] text-d-danger-ink">建议今日处理，避免逾期费用</p>
          </div>
          <button
            type="button"
            onClick={() => onPayAllOpen()}
            className="wc-press h-11 shrink-0 rounded-xl bg-d-danger px-4 text-xs font-semibold text-white"
          >
            一键全部还款
          </button>
        </div>
      )}

      {/* 超期未获得账单提醒横幅（随持卡人筛选联动，位于逾期条下方） */}
      {missingStatements.length > 0 && (
        <div className="mx-5 mt-3 flex items-center gap-3 rounded-xl border border-d-gold-deep/40 bg-d-gold-soft p-3">
          <div className="min-w-0 flex-1">
            {missingStatements.length === 1 ? (
              <>
                <p className="truncate text-xs font-bold text-d-warn-ink">
                  {missingStatements[0].subject} {missingStatements[0].missingBillMonth} 期账单超期 {missingStatements[0].daysPast} 天未收到
                </p>
                <p className="mt-0.5 truncate text-[11px] text-d-muted">
                  点击手动补充金额或确认本期 0 元无消费
                </p>
              </>
            ) : (
              <>
                <p className="truncate text-xs font-bold text-d-warn-ink">
                  {missingStatements.length} 张卡超期未获得账单
                </p>
                <p className="mt-0.5 truncate text-[11px] text-d-muted">
                  {missingStatements
                    .slice(0, 2)
                    .map(h => `${h.subject}（${h.missingBillMonth}）`)
                    .join('、')}
                  {missingStatements.length > 2 ? ' 等' : ''}
                </p>
              </>
            )}
          </div>
          {missingStatements.length === 1 && onSupplementMissing ? (
            <button
              type="button"
              onClick={() => onSupplementMissing(missingStatements[0])}
              className="h-11 shrink-0 whitespace-nowrap rounded-xl bg-d-gold px-4 text-xs font-semibold text-d-bg"
            >
              去补录
            </button>
          ) : (
            <button
              type="button"
              onClick={() => (onNavMissingBills ? onNavMissingBills() : onNavBills())}
              className="h-11 shrink-0 whitespace-nowrap rounded-xl bg-d-gold px-4 text-xs font-semibold text-d-bg"
            >
              去处理
            </button>
          )}
        </div>
      )}

      {/* 持卡人筛选 */}
      <div className="mt-4 flex gap-2 overflow-x-auto px-5">
        {holderPills.map(p => {
          const active = holderFilter === p.value
          return (
            <button
              key={p.value}
              type="button"
              onClick={() => onHolderFilter(p.value)}
              title={p.fullName || p.label}
              aria-pressed={active}
              className={
                'wc-press shrink-0 rounded-full px-4 py-2 text-[13px] font-semibold ' +
                (active ? 'bg-d-accent text-white' : 'border border-d-border bg-d-surface text-d-muted hover:text-d-text')
              }
            >
              {p.label}
            </button>
          )
        })}
      </div>

      {/* 指标 2×2 */}
      <div className="mt-4 grid grid-cols-2 gap-3 px-5">
        <button type="button" onClick={() => onNavBills()} className="wc-press-soft rounded-2xl border border-d-border bg-d-surface p-3.5 text-left">
          <p className="text-xs text-d-muted">已逾期</p>
          <p className={amountClass + ' mt-1 text-[22px] font-bold ' + (metrics.overdueAmount > 0 ? 'text-d-danger-ink' : 'text-d-success-ink')}>
            <MoneyFlow value={metrics.overdueAmount} currency={displayCurrency} />
          </p>
          <p className="mt-1 text-[11px] text-d-muted">
            {metrics.overdueAmount > 0 ? metrics.overdueBills.length + ' 笔待处理' : '暂无逾期'}
          </p>
        </button>
        <div className="rounded-2xl border border-d-border bg-d-surface p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <p className="whitespace-nowrap text-xs text-d-muted">未来待还</p>
            <div className="flex gap-1">
              {FUTURE_RANGES.map(r => {
                const active = futureRange === r
                return (
                  <button
                    key={r}
                    type="button"
                    onClick={() => onFutureRange(r)}
                    aria-pressed={active}
                    className={
                      'wc-press whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold transition-colors ' +
                      (active ? 'bg-d-gold-soft text-d-gold' : 'text-d-muted hover:text-d-text')
                    }
                  >
                    {r}天
                  </button>
                )
              })}
            </div>
          </div>
          <p className={amountClass + ' mt-1 text-[22px] font-bold'}>
            <MoneyFlow value={metrics.futureAmount} currency={displayCurrency} />
          </p>
          <p className="mt-1 text-[11px] text-d-muted">{futureRange} 天内到期合计</p>
          {onNavCashflowForecast && (
            <button
              type="button"
              onClick={onNavCashflowForecast}
              className="mt-1.5 inline-flex min-h-[28px] items-center text-[11px] font-semibold text-d-accent-light"
            >
              查看 30/60/90 天预测 ›
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => onDebtExpanded()}
          aria-expanded={debtExpanded}
          className="wc-press-soft rounded-2xl border border-d-border bg-d-surface p-3.5 text-left"
        >
          <div className="flex items-center justify-between">
            <p className="text-xs text-d-muted">总欠款</p>
            <span className="text-xs text-d-muted">{debtExpanded ? '收起' : '展开'}</span>
          </div>
          <p className={amountClass + ' mt-1 text-[22px] font-bold'}>
            <MoneyFlow value={totalDebtValue} currency={displayCurrency} />
          </p>
          {debtExpanded && (
            <div className="wc-anim-rise-in mt-2 space-y-1 border-t border-d-border pt-2 text-[11px] text-d-muted">
              <div className="flex justify-between">
                <span>分期剩余本金</span>
                <span className={amountClass + ' font-semibold'}>{formatMoney(installmentOwedValue, displayCurrency)}</span>
              </div>
              <div className="flex justify-between">
                <span>贷款剩余本息</span>
                <span className={amountClass + ' font-semibold'}>{formatMoney(loanOwedValue, displayCurrency)}</span>
              </div>
              <div className="flex justify-between"><span>普通未还</span>
                <span className={amountClass + ' font-semibold'}>{formatMoney(plainOwedValue, displayCurrency)}</span>
              </div>
              {debtBreakdown?.unconvertedCurrencies && debtBreakdown.unconvertedCurrencies.length > 0 && (
                <p className="pt-0.5 text-[10px] text-d-muted">
                  未含汇率：{debtBreakdown.unconvertedCurrencies.join('、')} 未计入合计
                </p>
              )}
            </div>
          )}
        </button>
        <div className="rounded-2xl border border-d-border bg-d-surface p-3.5">
          <p className="text-xs text-d-muted">未出账单</p>
          <p className="mt-1 text-[22px] font-bold text-d-muted">暂无数据</p>
          <p className="mt-1 text-[11px] text-d-muted">邮件解析待接入</p>
        </div>
      </div>

      {/* 当天需还款（含当日到期信用卡账单 + 固定支出） */}
      {metrics.dueTodayCount > 0 && (
        <div className="mx-5 mt-4 rounded-2xl border border-d-gold-deep bg-d-surface p-3.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[13px] font-bold">今天需还款</p>
            <p className="text-[11px] font-semibold text-d-gold">
              当日待还 <span className={amountClass}>{formatMoney(metrics.dueTodayAmount, displayCurrency)}</span> · {metrics.dueTodayCount} 笔
            </p>
          </div>
          {metrics.dueTodayBills.map(b => (
            <div key={b.id} className="mt-2.5 flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13px] font-semibold">
                  {b.card?.card_product?.bank_name || '信用卡'} · 尾号 {b.card?.card_number_last4 || '----'}
                </p>
                <p className="text-[11px] text-d-gold">
                  今日到期 · <span className={amountClass}>{formatMoney(b.remaining_amount, billCurrency(b, displayCurrency))}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={e => onPaySingle(e, b)}
                className="wc-press h-11 shrink-0 rounded-xl bg-d-gold px-4 text-xs font-semibold text-d-bg"
              >
                立即还款
              </button>
            </div>
          ))}
          {metrics.dueTodayPayables.map(p => {
            const remaining = payableRemaining(p)
            const isPaying = payingPayableId === p.id
            return (
              <div key={`payable-${p.id}`} className="mt-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="truncate text-[13px] font-semibold">{p.name}</p>
                    <span className="shrink-0 rounded-md bg-d-subtle px-1.5 py-0.5 text-[10px] font-medium text-d-muted">
                      {categoryLabel(p.category, p.custom_category)}
                    </span>
                  </div>
                  <p className="text-[11px] text-d-gold">
                    今日应付 · <span className={amountClass}>{formatMoney(remaining, p.currency || displayCurrency)}</span>
                  </p>
                </div>
                {onPayPayable ? (
                  <button
                    type="button"
                    disabled={isPaying}
                    onClick={e => onPayPayable(e, p)}
                    className="wc-press h-11 shrink-0 rounded-xl border border-d-gold-deep bg-d-gold-soft px-4 text-xs font-semibold text-d-gold disabled:opacity-50"
                  >
                    {isPaying ? '处理中…' : '标记已付'}
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      )}

      {/* 优惠活动入口（P0 修订）：数量需待统一查询（Task 11）能证明持卡资格后再恢复 */}
      <button
        type="button"
        onClick={() => onNavPromos()}
        className="wc-press-soft mx-5 mt-4 flex w-[calc(100%-40px)] items-center gap-3 rounded-2xl border border-d-border bg-d-surface p-3.5 text-left"
      >
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-d-subtle text-d-gold">
          <PromoIcon size={20} />
        </div>
        <div className="flex-1">
          <p className="text-[13px] font-bold">优惠活动</p>
          <p className="text-[11px] text-d-muted">
            {promoCount !== null ? '今天可用 ' + promoCount + ' 项' : '查看可用机会（暂无法获取数量）'}
          </p>
        </div>
        <ChevronRightIcon size={18} className="shrink-0 text-d-muted" />
      </button>

      {/* 最紧急权益待办（≤3）：完整内容进入日历/提醒列表 */}
      {urgentReminders.length > 0 && (
        <div className='mt-3 px-5'>
          <div className='rounded-2xl border border-d-border bg-d-surface p-4'>
            <div className='flex items-center justify-between'>
              <p className='text-[13px] font-bold'>权益待办</p>
              <Link href='/benefits/calendar' className='text-[12px] font-semibold text-d-accent-light'>
                全部 ›
              </Link>
            </div>
            <div className='mt-2 flex flex-col gap-1.5'>
              {urgentReminders.map((r) => (
                <Link
                  key={r.event.event_key}
                  href='/benefits/calendar'
                  className='wc-press-soft flex items-center justify-between gap-2 rounded-xl bg-d-subtle px-3 py-2'
                >
                  <span className='min-w-0 flex-1'>
                    <span className='block truncate text-[13px] font-semibold'>{r.event.title}</span>
                    <span className='block truncate text-[11px] text-d-muted'>
                      {r.event.local_date_on} · {r.event.action_hint}
                    </span>
                  </span>
                  <ChevronRightIcon size={16} className='shrink-0 text-d-muted' />
                </Link>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 账户 chips */}
      <div className="mt-5 px-5">
        <p className="text-[15px] font-semibold">账户</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            onClick={() => onHolderFilter('all')}
            className={
              'rounded-full px-3 py-1 text-xs font-semibold ' +
              (holderFilter === 'all' ? 'bg-d-accent text-white' : 'border border-d-border bg-d-surface text-d-text')
            }
          >
            全部 {totalCardCount} 张
          </button>
          {holders.map(h => (
            <button
              key={h.id}
              onClick={() => onHolderFilter(h.id)}
              className={
                'rounded-full px-3 py-1 text-xs font-semibold ' +
                (holderFilter === h.id ? 'bg-d-accent text-white' : 'border border-d-border bg-d-surface text-d-text')
              }
            >
              {h.name} {cardsByHolder[h.id] || 0} 张
            </button>
          ))}
        </div>
      </div>

      {/* 金刚区 */}
      <div className="mx-5 mt-4 grid grid-cols-4 gap-2">
        {quickActions.map(a => (
          <button
            key={a.key}
            type="button"
            onClick={a.onClick}
            className="wc-press flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-d-border bg-d-surface py-3"
          >
            {a.icon}
            <span className="text-xs font-semibold">{a.label}</span>
          </button>
        ))}
      </div>

      {/* 逾期明细 */}
      <div className="mx-5 mt-5 flex items-center justify-between">
        <p className="text-[15px] font-semibold">逾期明细</p>
        {metrics.overdueBills.length > 0 && (
          <button onClick={() => onNavBills()} className="text-xs font-semibold text-d-accent-light">
            查看全部
          </button>
        )}
      </div>
      {metrics.overdueBills.map(b => (
        <div
          key={b.id}
          className="mx-5 mt-3 rounded-2xl border border-d-border bg-d-surface p-3.5"
        >
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold">{b.card?.card_product?.bank_name || '信用卡'}</p>
            <span className="rounded-md bg-d-danger-soft px-2 py-0.5 text-[11px] font-bold text-d-danger-ink">逾期</span>
          </div>
          <p className="mt-1 text-[11px] text-d-muted">
            {getEffectiveCardName(b.card, b.card?.card_product)} · 尾号 {b.card?.card_number_last4 || '----'}
          </p>
          <div className="mt-2 flex items-center justify-between">
            <div>
              <p className="text-[10px] text-d-muted">待还金额</p>
              <p className={amountClass + ' text-[17px] font-bold text-d-danger-ink'}>
                {formatMoney(b.remaining_amount, billCurrency(b, displayCurrency))}
              </p>
            </div>
            <button
              type="button"
              onClick={e => onPaySingle(e, b)}
              className="wc-press h-11 rounded-xl bg-d-accent px-4 text-xs font-semibold text-white"
            >
              全额结清
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}
