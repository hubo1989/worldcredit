'use client'

import { useEffect, useState, useCallback, useRef, use } from 'react'
import { useRouter } from 'next/navigation'
import { format } from 'date-fns'
import { updateBillStatus, getBillDetail, getPaymentTotal } from '@/lib/api/bills'
import { PaymentForm } from '@/components/mobile/PaymentForm'
import { BillEditForm } from '@/components/mobile/BillEditForm'
import { BillPaymentsManage } from '@/components/mobile/BillPaymentsManage'
import { BillItemsSection } from '@/components/mobile/BillItemsSection'
import { BillRepaymentHealthCard } from '@/components/mobile/BillRepaymentHealthCard'
import { CardDefinitionModal } from '@/components/mobile/CardDefinitionModal'
import { CardAccountModal } from '@/components/mobile/CardAccountModal'
import type { CreditCardWithProduct } from '@/lib/api/cards'
import { useAuth } from '@/lib/auth'
import { useUserPreferences } from '@/lib/hooks/useUserPreferences'
import { resolveDisplayCurrency } from '@/lib/api/preferences.shared'
import { currencySymbol, fetchRates, type FxRates } from '@/lib/fx'
import { getBillItems, submitBillPayment } from '@/lib/direction3/rpc'
import type { BillItem, PaymentFxLockFields, PaymentWithFx } from '@/lib/direction3/types'
import {
  computePaymentDrivenStatus,
  getEffectiveCreditLimit,
  getEffectiveBillingDay,
  formatCardTail,
  getEffectiveCardName,
  isBillUnissued,
  calculateCardGracePeriod,
} from '@/lib/utils'
import { ChevronLeftIcon, ChevronRightIcon, ClockIcon } from '@/components/icons/WcIcon'
import type { Bill, CardHolder } from '@/lib/types'

type BillDetail = Bill & {
  account?: { currency?: string }
  member_cards?: Array<{ id: string; card_number_last4?: string; name_override?: string }>
  card?: CreditCardWithProduct & {
    card_holders?: CardHolder
  }
  payments: PaymentWithFx[]
}

/** 计算已还 / 剩余 / 状态 / 是否未出账 */
function computeBillProgress(bill: BillDetail) {
  const paid = (bill.payments || []).reduce((s, p) => s + Number(p.amount || 0), 0)
  const amount = Number(bill.bill_amount) || 0
  const remaining = Math.max(0, amount - paid)
  // 与服务端落库、还款重算共用同一个状态函数，避免 0 / 0.01 边界两套口径
  let status = computePaymentDrivenStatus(bill, paid)
  const unissued = isBillUnissued(bill)
  if (status === 'overdue' && unissued) {
    // 待出账保护：未到出账日绝无逾期
    status = 'unpaid'
  }
  return { paid, remaining, status, isUnissued: unissued }
}

/** 状态徽章（暗色）：淡底 + ink，与 bills 暗色视图同一口径 */
function StatusBadgeDark({ status }: { status: string }) {
  const map: Record<string, { cls: string; label: string }> = {
    paid: { cls: 'bg-d-success-soft text-d-success-ink', label: '已还' },
    partial: { cls: 'bg-d-gold-soft text-d-warn-ink', label: '部分' },
    overdue: { cls: 'bg-d-danger-soft text-d-danger-ink', label: '逾期' },
    unpaid: { cls: 'bg-d-subtle text-d-accent-light', label: '待还' },
  }
  const cfg = map[status] ?? map.unpaid
  return (
    <span className={'shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[12px] font-semibold ' + cfg.cls}>
      {cfg.label}
    </span>
  )
}

/** 来源徽章（暗色） */
function SourceBadgeDark({ source }: { source: string }) {
  const map: Record<string, { cls: string; label: string }> = {
    email: { cls: 'bg-d-subtle text-d-accent-light', label: '邮件' },
    ai: { cls: 'bg-d-gold-soft text-d-warn-ink', label: 'AI' },
    manual: { cls: 'bg-d-subtle text-d-muted', label: '手动' },
  }
  const cfg = map[source] ?? map.manual
  return (
    <span className={'inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-[12px] font-semibold ' + cfg.cls}>
      {cfg.label}
    </span>
  )
}

export default function BillDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  const router = useRouter()

  const [bill, setBill] = useState<BillDetail | null>(null)
  const [billItems, setBillItems] = useState<BillItem[]>([])
  const [itemsLoading, setItemsLoading] = useState(false)
  const [fxRates, setFxRates] = useState<FxRates | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [paymentOpen, setPaymentOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [paymentsManageOpen, setPaymentsManageOpen] = useState(false)
  const [cardDefModalOpen, setCardDefModalOpen] = useState(false)
  const [cardAccountModalOpen, setCardAccountModalOpen] = useState(false)
  const { user } = useAuth()
  const { displayConfig } = useUserPreferences()
  const displayCurrency = resolveDisplayCurrency(displayConfig)
  // deleteBill 服务端 admin only；member 隐藏删除入口，权限以服务端为准
  const isAdmin = user?.role === 'admin'

  const itemsLoadSeqRef = useRef(0)
  const load = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true
    try {
      if (!silent) setLoading(true)
      setError(null)
      // 账单 + 卡 + 卡产品 + 持卡人 + 还款记录，一次 RPC 返回
      const detail = await getBillDetail(id)
      const rawCard = detail.bill.card
      const card: CreditCardWithProduct | undefined = rawCard && rawCard.card_product
        ? ({
            ...rawCard,
            card_product: rawCard.card_product,
            card_holders: rawCard.card_holder,
          } as CreditCardWithProduct)
        : undefined
      setBill({ ...(detail.bill as Bill), card, payments: detail.payments as PaymentWithFx[] })
      const embeddedItems = (detail as { items?: BillItem[] }).items
      if (Array.isArray(embeddedItems)) {
        itemsLoadSeqRef.current += 1
        setBillItems(embeddedItems)
      } else {
        const seq = ++itemsLoadSeqRef.current
        setItemsLoading(true)
        getBillItems(id)
          .then((rows) => {
            if (seq === itemsLoadSeqRef.current) {
              setBillItems(Array.isArray(rows) ? rows : [])
            }
          })
          .catch(() => {
            // 瞬时失败保留当前已展示明细，避免闪烁清空
          })
          .finally(() => {
            if (seq === itemsLoadSeqRef.current) setItemsLoading(false)
          })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载账单失败')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [id])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    let cancelled = false
    fetchRates()
      .then((rates) => {
        if (!cancelled) setFxRates(rates)
      })
      .catch(() => {
        if (!cancelled) setFxRates(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handlePayment = async (
    data: { amount: number; paid_at: string; note?: string } & PaymentFxLockFields,
  ) => {
    if (!bill) return
    await submitBillPayment({
      bill_id: bill.id,
      amount: data.amount,
      paid_at: data.paid_at,
      channel: '手动还款',
      note: data.note,
      billCurrency: card?.card_product?.currency ?? bill.account?.currency,
      settled_currency: data.settled_currency,
      settled_amount: data.settled_amount,
      locked_fx_rate: data.locked_fx_rate,
    })
    // 重算状态
    const totalPaid = await getPaymentTotal(bill.id)
    const amount = Number(bill.bill_amount)
    let status: Bill['status'] = 'unpaid'
    if (amount <= 0 || totalPaid >= amount) status = 'paid'
    else if (totalPaid > 0) status = 'partial'
    await updateBillStatus(bill.id, status)
    await load()
  }

  if (loading) {
    return (
      <div className='obsidian-dashboard min-h-dvh bg-d-bg px-5 pb-24 pt-3 text-d-text'>
        <HeaderBack title='账单详情' onBack={() => router.back()} />
        <div className='wc-skeleton mb-3 h-[120px] w-full rounded-2xl' />
        <div className='wc-skeleton mb-3 h-20 w-full rounded-2xl' />
        <div className='wc-skeleton h-20 w-full rounded-2xl' />
      </div>
    )
  }

  if (error || !bill) {
    return (
      <div className='obsidian-dashboard min-h-dvh bg-d-bg px-5 pb-24 pt-3 text-d-text'>
        <HeaderBack title='账单详情' onBack={() => router.back()} />
        <div className='rounded-2xl bg-d-danger-soft p-4 text-center'>
          <p className='text-[12px] font-semibold text-d-danger-ink'>{error || '账单不存在或已被删除'}</p>
          <button
            type='button'
            onClick={() => load()}
            className='mt-2 h-10 rounded-xl bg-d-danger px-4 text-xs font-semibold text-white'
          >
            重试
          </button>
        </div>
      </div>
    )
  }

  const card = bill.card
  const product = card?.card_product
  const holder = card?.card_holders
  const bankName = product?.bank_name || '未知银行'
  // 修改内容优先：卡级别名称覆盖 > 卡产品默认名称
  const cardName = card ? getEffectiveCardName(card, product) : '信用卡'
  const holderName = holder?.name
  const last4 = formatCardTail(card?.card_number_last4)
  const billCurrency = product?.currency || bill.account?.currency || 'CNY'
  const sym = currencySymbol(billCurrency)

  const { paid, remaining, status, isUnissued } = computeBillProgress(bill)
  const minPayment = bill.min_payment != null ? Number(bill.min_payment) : null
  const billAmount = Number(bill.bill_amount) || 0
  const effLimit = card ? getEffectiveCreditLimit(card) : null
  const effBillingDay = card ? getEffectiveBillingDay(card) : null
  const todayGraceDays =
    card && card.card_product
      ? calculateCardGracePeriod({ ...card, card_product: card.card_product }).graceDays
      : 0

  // 免息还款期长度：这一期「出账日 → 还款日」的窗口，是卡产品属性，
  // 与今天无关；剩余免息：今天距还款日还有几天（负数 = 已逾期）。
  const graceWindow = (() => {
    const start = bill.statement_date || bill.statement_end
    const end = bill.due_date
    if (!start || !end) return 0
    return Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86400000))
  })()
  const isSettled = status === 'paid'
  const graceRemaining = bill.due_date
    ? Math.round((new Date(bill.due_date).getTime() - Date.now()) / 86400000)
    : null

  const renderGraceRemainingNotice = () => {
    if (isSettled || graceRemaining === null) return null
    if (graceRemaining >= 0) {
      return (
        <p className='mt-0.5 inline-flex items-center gap-1 text-[12px] font-semibold leading-4 text-d-gold'>
          <ClockIcon size={12} />
          剩 {graceRemaining} 天免息（逾期未还将计息）
        </p>
      )
    }
    if (!isUnissued) {
      return (
        <p className='mt-0.5 inline-flex items-center gap-1 text-[12px] font-semibold leading-4 text-d-danger-ink'>
          <ClockIcon size={12} />
          已逾期 {-graceRemaining} 天
        </p>
      )
    }
    return null
  }

  const periodStart = bill.statement_start ? format(new Date(bill.statement_start), 'M/d') : ''
  const periodEnd = bill.statement_end ? format(new Date(bill.statement_end), 'M/d') : ''

  return (
    <div className='obsidian-dashboard min-h-dvh bg-d-bg px-5 pb-24 pt-3 text-d-text'>
      <HeaderBack title='账单详情' onBack={() => router.back()} />

      {/* 头部：金额 + 状态徽章 + 编辑金额与日期 */}
      <div className='mb-2.5 rounded-2xl border border-d-border bg-d-surface p-4'>
        <div className='mb-1 flex items-start justify-between gap-2.5'>
          <p className='text-[13px] font-semibold text-d-muted'>账单应还</p>
          <div className='flex flex-wrap items-center justify-end gap-1.5'>
            {bill.auto_matched_without_last4 && (
              <span className='shrink-0 whitespace-nowrap rounded-full border border-d-gold-deep/40 bg-d-gold-soft px-2.5 py-0.5 text-[11px] font-semibold text-d-warn-ink'>
                无尾号自动匹配
              </span>
            )}
            {billAmount < 0 && (
              <span className='shrink-0 whitespace-nowrap rounded-full border border-d-success-ink/30 bg-d-success-soft px-2.5 py-0.5 text-[11px] font-semibold text-d-success-ink'>
                溢缴款
              </span>
            )}
            <StatusBadgeDark status={status} />
          </div>
        </div>
        <p className='num-tabular mt-2 text-[28px] font-bold leading-none text-d-text'>
          {billAmount < 0 ? `-${sym}${Math.abs(billAmount).toLocaleString()}` : `${sym}${billAmount.toLocaleString()}`}
        </p>
        <button
          type='button'
          onClick={() => setEditOpen(true)}
          className='mt-2.5 text-[13px] font-semibold text-d-accent-light underline underline-offset-2'
        >
          编辑金额与日期
        </button>
      </div>

      {/* 金额四格 */}
      <Grid4
        currencySym={sym}
        items={[
          { label: '应还', value: billAmount, cls: 'text-d-text' },
          { label: '最低', value: minPayment, cls: 'text-d-text' },
          { label: '已还', value: paid, cls: 'text-d-success-ink' },
          { label: '剩余', value: remaining, cls: 'text-d-danger-ink' },
        ]}
      />

      {/* 还款健康与滚动利息预估 */}
      <BillRepaymentHealthCard
        bill={bill}
        cardType={card?.card_type}
        currency={billCurrency}
        items={billItems}
        payments={bill.payments}
      />

      {/* 交易明细（轻量可选层） */}
      <BillItemsSection
        billId={bill.id}
        billMonth={bill.bill_month}
        billCurrency={billCurrency}
        effectiveAmount={billAmount}
        items={billItems}
        loading={itemsLoading}
        onChanged={() => load({ silent: true })}
        memberCards={bill.member_cards}
      />

      {/* 区块 2：关联卡片（不含持卡人/尾号/账单日） */}
      <Section
        title='关联卡片'
        action={
          card && (
            <button
              type='button'
              onClick={() => setCardDefModalOpen(true)}
              className='text-[13px] font-semibold text-d-accent-light'
            >
              修改卡片信息
            </button>
          )
        }
      >
        <div className='flex flex-col gap-1.5'>
          <Row label='卡片名称' value={cardName} />
          <Row label='所属银行' value={bankName} />
          <Row
            label='今日刷卡免息'
            value={
              todayGraceDays > 0
                ? `${todayGraceDays} 天`
                : '—'
            }
          />
        </div>
      </Section>

      {/* 区块 3：账单信息（人+卡）（不含银行/卡片） */}
      <Section
        title='账单信息（人+卡）'
        action={
          card && (
            <button
              type='button'
              onClick={() => setCardAccountModalOpen(true)}
              className='text-[13px] font-semibold text-d-accent-light'
            >
              修改
            </button>
          )
        }
      >
        <div className='flex flex-col gap-1.5'>
          <Row label='持卡人' value={holderName || '—'} />
          <Row label='卡片尾号' value={last4 || '—'} />
          <Row
            label='信用额度'
            value={
              effLimit !== null && effLimit !== undefined
                ? `${sym}${Number(effLimit).toLocaleString()}`
                : '—'
            }
          />
          <Row
            label='每月账单日'
            value={
              effBillingDay !== null && effBillingDay !== undefined && effBillingDay > 0
                ? `每月 ${effBillingDay} 日`
                : '—'
            }
          />

          <div className='my-1 h-px bg-d-border/60' />

          <Row label='账单周期' value={periodStart && periodEnd ? `${periodStart} – ${periodEnd}` : (bill.bill_month || '—')} />
          <Row label='出账日' value={bill.statement_date ? format(new Date(bill.statement_date), 'yyyy-MM-dd') : '—'} />
          <Row label='还款日' value={bill.due_date ? format(new Date(bill.due_date), 'yyyy-MM-dd') : '—'} />
          <Row
            label='免息还款期'
            value={
              graceWindow > 0
                ? `${graceWindow} 天（出账日 → 还款日）`
                : '—'
            }
          />
          {renderGraceRemainingNotice()}
        </div>
      </Section>

      {/* 来源徽章 */}
      <Section title='数据来源'>
        <SourceBadgeDark source={(bill as { source?: string }).source || 'manual'} />
        {bill.auto_matched_without_last4 && (
          <p className='mt-2 text-[12px] leading-4 text-d-warn-ink'>
            邮件未印卡尾号，已按发件银行、持卡人与币种唯一匹配自动入账，请按需核对。
          </p>
        )}
      </Section>

      {/* 还款记录 */}
      <Section title='还款记录'>
        <button
          type='button'
          onClick={() => setPaymentsManageOpen(true)}
          className='mb-1 text-[12px] font-semibold text-d-accent-light underline underline-offset-2'
        >
          管理还款记录
        </button>
        {bill.payments.length === 0 ? (
          <div className='py-3 text-center'>
            <p className='text-[13px] font-semibold text-d-text'>尚未还款</p>
            <p className='mt-1 text-[12px] text-d-muted'>点击下方「去还款」登记第一笔还款</p>
          </div>
        ) : (
          <div className='flex flex-col'>
            {bill.payments.map((p, i) => (
              <div
                key={p.id}
                className={'flex items-center justify-between py-2' + (i > 0 ? ' border-t border-d-border' : '')}
              >
                <div className='min-w-0 flex-1'>
                  <p className='num-tabular text-[15px] font-bold text-d-success-ink'>
                    +{sym}{Number(p.amount).toLocaleString()}
                  </p>
                  <p className='mt-0.5 text-[12px] leading-4 text-d-muted'>
                    {format(new Date(p.paid_at), 'yyyy-MM-dd')}
                    {p.channel ? ' · ' + p.channel : ''}
                  </p>
                  {p.settled_currency != null && p.settled_amount != null && p.locked_fx_rate != null && (
                    <p className='mt-0.5 inline-flex rounded bg-d-success-soft px-1.5 py-0.5 text-[10px] font-semibold text-d-success-ink'>
                      已锁汇率 1 {billCurrency} = {Number(p.locked_fx_rate).toFixed(4)} {p.settled_currency} · 实付 {currencySymbol(p.settled_currency)}{Number(p.settled_amount).toLocaleString()}
                    </p>
                  )}
                  {!(p.settled_currency != null && p.settled_amount != null && p.locked_fx_rate != null) && billCurrency !== displayCurrency && (
                    <p className='mt-0.5 text-[10px] text-d-muted'>
                      参考汇率折算 · 点击编辑可锁定实际汇率
                    </p>
                  )}
                </div>
                {p.note && (
                  <p className='max-w-[140px] truncate text-right text-[12px] leading-4 text-d-muted'>
                    {p.note}
                  </p>
                )}
                <button
                  type='button'
                  onClick={() => setPaymentsManageOpen(true)}
                  className='ml-2 shrink-0 text-[12px] font-semibold text-d-accent-light underline underline-offset-2'
                >
                  管理
                </button>
              </div>
            ))}
          </div>
        )}
      </Section>

      {/* 操作按钮 */}
      <div className='mt-4 flex flex-col gap-2.5'>
        <button
          type='button'
          onClick={() => setPaymentOpen(true)}
          className='h-12 w-full rounded-full bg-d-accent text-[14px] font-semibold text-white'
        >
          去还款
        </button>
        <button
          type='button'
          onClick={() => card && router.push('/cards/' + card.id)}
          className='flex h-12 w-full items-center justify-center gap-1.5 rounded-full border border-d-accent text-[14px] font-semibold text-d-accent-light'
        >
          查看卡片详情
          <ChevronRightIcon size={16} />
        </button>
      </div>

      <PaymentForm
        open={paymentOpen}
        onClose={() => setPaymentOpen(false)}
        onSubmit={handlePayment}
        totalAmount={remaining || billAmount}
        billMonth={bill.bill_month}
        billId={bill.id}
        billCurrency={billCurrency}
        displayCurrency={displayCurrency}
        fxRates={fxRates}
      />

      {/* spec 13 编辑表单：金额/日期走 override，状态重算，admin 可删除 */}
      <BillEditForm
        open={editOpen}
        bill={bill}
        identityLabel={`${bankName} ${cardName}${last4 ? ` · 尾号 ${last4}` : ''} · ${bill.bill_month} 期`}
        totalPaid={paid}
        currency={sym}
        canDelete={isAdmin}
        onClose={() => setEditOpen(false)}
        onSaved={() => load({ silent: true })}
        onDeleted={() => {
          router.replace('/bills')
        }}
      />

      {/* 还款记录管理：单笔改/删，改后服务端重算状态 */}
      <BillPaymentsManage
        open={paymentsManageOpen}
        payments={bill.payments}
        effectiveAmount={billAmount}
        currency={sym}
        billCurrency={billCurrency}
        displayCurrency={displayCurrency}
        fxRates={fxRates}
        onClose={() => setPaymentsManageOpen(false)}
        onChanged={load}
      />

      {/* 修改卡片信息弹窗（所属银行、卡片名称、还款规则） */}
      {card && (
        <CardDefinitionModal
          open={cardDefModalOpen}
          onClose={() => setCardDefModalOpen(false)}
          card={card}
          onSaved={() => load({ silent: true })}
        />
      )}

      {/* 修改账单信息（人+卡）弹窗（持卡人、卡片尾号、信用额度、每月账单日） */}
      {card && (
        <CardAccountModal
          open={cardAccountModalOpen}
          onClose={() => setCardAccountModalOpen(false)}
          card={card}
          onSaved={() => load({ silent: true })}
        />
      )}
    </div>
  )
}

function HeaderBack({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className='mb-2.5 flex items-center gap-2.5'>
      <button
        type='button'
        onClick={onBack}
        aria-label='返回'
        className='flex h-11 w-11 items-center justify-center rounded-xl border border-d-border bg-d-surface text-d-text'
      >
        <ChevronLeftIcon size={20} />
      </button>
      <p className='text-[15px] font-semibold leading-5 text-d-text'>{title}</p>
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className='flex items-center justify-between gap-2 text-[13px] leading-5'>
      <span className='shrink-0 text-d-muted'>{label}</span>
      <span className='num-tabular min-w-0 text-right font-semibold text-d-text'>{value}</span>
    </div>
  )
}

function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className='mb-2.5'>
      <div className='mb-1.5 flex items-center justify-between'>
        <p className='text-[15px] font-semibold leading-5 text-d-text'>{title}</p>
        {action}
      </div>
      <div className='rounded-2xl border border-d-border bg-d-surface p-3.5'>{children}</div>
    </div>
  )
}

function Grid4({ currencySym, items }: { currencySym: string; items: { label: string; value: number | null; cls: string }[] }) {
  return (
    <div className='mb-2.5 grid grid-cols-4 gap-0.5 rounded-2xl border border-d-border bg-d-surface p-2'>
      {items.map(it => (
        <div key={it.label} className='text-center'>
          <p className='mb-0.5 text-[12px] leading-4 text-d-muted'>{it.label}</p>
          <p className={'num-tabular text-[15px] font-bold ' + it.cls}>
            {it.value != null
              ? Number(it.value) < 0
                ? `-${currencySym}${Math.abs(Number(it.value)).toLocaleString()}`
                : currencySym + Number(it.value).toLocaleString()
              : '—'}
          </p>
        </div>
      ))}
    </div>
  )
}
