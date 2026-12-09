// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { BillsView, type BillsViewProps } from '@/components/obsidian/BillsView'
import type { BillDashboardItem, CardWithBillsSummary } from '@/lib/api/bills'
import type { CardProduct, CreditCard } from '@/lib/types'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

function makeSummary(autoMatched: boolean): CardWithBillsSummary {
  const product: CardProduct = {
    id: 'prod-1',
    country: 'CN',
    bank_name: '招商银行',
    card_name: '经典白金卡',
    currency: 'CNY',
    payment_due_type: 'after_billing',
    payment_due_value: 20,
    is_active: true,
    created_at: '2026-01-01T00:00:00Z',
  }
  const card: CreditCard & { card_product: CardProduct } = {
    id: 'card-1',
    holder_id: 'holder-1',
    card_product_id: 'prod-1',
    card_number_last4: '1111',
    credit_limit: 50000,
    billing_day: 5,
    status: 'active',
    card_type: 'credit',
    created_at: '2026-01-01T00:00:00Z',
    card_product: product,
  }
  const bill: BillDashboardItem = {
    id: 'bill-1',
    card_id: 'card-1',
    bill_month: '2026-11',
    bill_amount: 3200,
    due_date: '2099-12-05',
    status: 'unpaid',
    created_at: '2026-11-15T00:00:00Z',
    auto_matched_without_last4: autoMatched || undefined,
    card,
    payments: [],
    paid_amount: 0,
    remaining_amount: 3200,
    days_until_due: 20,
    interest_free_days_left: 20,
    computed_status: 'unpaid',
  }
  return {
    card,
    holder_id: 'holder-1',
    activeBill: bill,
    historyBills: [bill],
    unpaidAmount: 3200,
    billingDay: 5,
    nextBillingDate: new Date('2099-11-05T00:00:00Z'),
    nextDueDate: new Date('2099-12-05T00:00:00Z'),
    graceDays: 35,
    status: 'unpaid',
  }
}

function makeProps(summary: CardWithBillsSummary): BillsViewProps {
  return {
    syncing: false,
    onSync: vi.fn(),
    overdueCount: 0,
    overdueTotal: 0,
    overdueUnconverted: [],
    displayCurrency: 'CNY',
    onPayAllOpen: vi.fn(),
    filtersOpen: false,
    onFiltersToggle: vi.fn(),
    filterSummary: '全部',
    activeFilterCount: 0,
    hasActiveFilter: false,
    onResetFilters: vi.fn(),
    entityType: 'all',
    onEntityType: vi.fn(),
    statusKeys: [],
    onToggleStatus: vi.fn(),
    onClearStatuses: vi.fn(),
    statusCounts: {},
    entityCounts: { cards: 1, payables: 0 },
    tagCounts: { holders: { 'holder-1': 1 }, banks: { '招商银行': 1 }, noBank: 0 },
    sortMode: 'max_interest_free',
    onSortMode: vi.fn(),
    dimension: 'holder',
    onDimension: vi.fn(),
    selectedTag: 'all',
    onSelectedTag: vi.fn(),
    holderTags: [{ id: 'holder-1', name: '张三' }],
    bankTags: ['招商银行'],
    loading: false,
    loadError: null,
    onRetry: vi.fn(),
    onEmptySync: vi.fn(),
    payables: [],
    payablePayments: {},
    payableHistoryErrors: {},
    payableHistoryLoading: new Set<string>(),
    expandedPayableIds: new Set<string>(),
    onTogglePayableHistory: vi.fn(),
    onEditPayable: vi.fn(),
    onPayPayable: vi.fn(),
    cards: [summary],
    allCards: [summary],
    holderMap: { 'holder-1': '张三' },
    bankGroups: [],
    onOpenPayment: vi.fn(),
    onManualAmount: vi.fn(),
    onAddBill: vi.fn(),
  }
}

describe('BillsView auto_matched_without_last4 badge', () => {
  it('renders 无尾号自动匹配 badge when auto_matched_without_last4 is true', () => {
    render(<BillsView {...makeProps(makeSummary(true))} />)
    expect(screen.getByText('无尾号自动匹配')).toBeInTheDocument()
  })

  it('does not render 无尾号自动匹配 badge when auto_matched_without_last4 is false', () => {
    render(<BillsView {...makeProps(makeSummary(false))} />)
    expect(screen.queryByText('无尾号自动匹配')).not.toBeInTheDocument()
  })
})
