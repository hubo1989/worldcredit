// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import {
  DraftCardCascadeSelector,
  buildBankOptions,
  buildHolderOptions,
  filterAndSortCascadeCards,
  UNKNOWN_BANK_NAME,
  UNASSIGNED_HOLDER_ID,
  type CascadeCardOption,
} from '@/components/mobile/DraftCardCascadeSelector'

const fixtureCards: CascadeCardOption[] = [
  {
    id: 'c-z-cmb-1',
    label: '招商银行 经典白 (1111)',
    holderId: 'h-zhang',
    holderName: '张三',
    bankName: '招商银行',
    cardName: '经典白',
    last4: '1111',
    currency: 'CNY',
  },
  {
    id: 'c-z-cmb-2',
    label: '招商银行 自由人生 (2222)',
    holderId: 'h-zhang',
    holderName: '张三',
    bankName: '招商银行',
    cardName: '自由人生',
    last4: '2222',
    currency: 'CNY',
  },
  {
    id: 'c-z-icbc-1',
    label: '工商银行 环球旅行 (3333)',
    holderId: 'h-zhang',
    holderName: '张三',
    bankName: '工商银行',
    cardName: '环球旅行',
    last4: '3333',
    currency: 'USD',
  },
  {
    id: 'c-l-hsbc-1',
    label: '汇丰银行 Red (4444)',
    holderId: 'h-li',
    holderName: '李四',
    bankName: '汇丰银行',
    cardName: 'Red',
    last4: '4444',
    currency: 'HKD',
  },
]

afterEach(() => {
  cleanup()
})

describe('DraftCardCascadeSelector 纯逻辑', () => {
  it('按持卡人、银行、卡片三级归类并置顶候选卡片', () => {
    const candidates = new Set(['c-l-hsbc-1'])
    const holders = buildHolderOptions(fixtureCards, candidates)
    expect(holders.map(h => h.id)).toEqual(['h-li', 'h-zhang'])
    expect(holders[0].hasCandidate).toBe(true)
    expect(holders[1].count).toBe(3)

    const zhangBanks = buildBankOptions(fixtureCards, 'h-zhang', candidates)
    expect(zhangBanks.map(b => b.name)).toEqual(['工商银行', '招商银行'])

    const filtered = filterAndSortCascadeCards(fixtureCards, 'h-zhang', '招商银行', candidates)
    expect(filtered.map(c => c.id)).toEqual(['c-z-cmb-1', 'c-z-cmb-2'])
  })

  it('缺少持卡人或银行时归入兜底分组并排在末尾', () => {
    const cards: CascadeCardOption[] = [
      ...fixtureCards,
      { id: 'c-misc', label: '杂项卡 (9999)' },
    ]
    const holders = buildHolderOptions(cards, new Set())
    expect(holders[holders.length - 1].id).toBe(UNASSIGNED_HOLDER_ID)

    const banks = buildBankOptions(cards, UNASSIGNED_HOLDER_ID, new Set())
    expect(banks.map(b => b.name)).toEqual([UNKNOWN_BANK_NAME])
  })
})

describe('DraftCardCascadeSelector 交互', () => {
  it('支持按持卡人 → 银行 → 卡片三级联动筛选并触发 onChange', () => {
    const onChange = vi.fn()
    render(
      <DraftCardCascadeSelector
        cards={fixtureCards}
        value=''
        onChange={onChange}
      />,
    )

    const holderSelect = screen.getByRole('combobox', { name: '持卡人' })
    const bankSelect = screen.getByRole('combobox', { name: '银行' })
    const cardSelect = screen.getByRole('combobox', { name: '卡片' })

    // 初始：全部持卡人、全部银行、全部 4 张卡
    expect(within(cardSelect).getAllByRole('option')).toHaveLength(5) // placeholder + 4

    // 一级选「张三」：二级只剩张三的 2 家银行，三级只剩张三的 3 张卡
    fireEvent.change(holderSelect, { target: { value: 'h-zhang' } })
    expect(within(bankSelect).getAllByRole('option')).toHaveLength(3) // 全部银行 + 2
    expect(within(cardSelect).getAllByRole('option')).toHaveLength(4) // placeholder + 3
    expect(onChange).not.toHaveBeenCalled()

    // 二级选「招商银行」：三级只剩招行的 2 张卡
    fireEvent.change(bankSelect, { target: { value: '招商银行' } })
    expect(within(cardSelect).getAllByRole('option')).toHaveLength(3) // placeholder + 2
    expect(onChange).not.toHaveBeenCalled()

    // 三级选「自由人生 (2222)」：触发 onChange
    fireEvent.change(cardSelect, { target: { value: 'c-z-cmb-2' } })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('c-z-cmb-2')
  })

  it('持卡人名下仅有一家银行时自动锁定该银行且不误触发 onChange', () => {
    const onChange = vi.fn()
    render(
      <DraftCardCascadeSelector
        cards={fixtureCards}
        value=''
        onChange={onChange}
      />,
    )

    const holderSelect = screen.getByRole('combobox', { name: '持卡人' })
    const bankSelect = screen.getByRole('combobox', { name: '银行' })
    const cardSelect = screen.getByRole('combobox', { name: '卡片' })

    fireEvent.change(holderSelect, { target: { value: 'h-li' } })
    expect(bankSelect).toHaveValue('汇丰银行')
    expect(within(cardSelect).getAllByRole('option')).toHaveLength(2) // placeholder + 1
    expect(onChange).not.toHaveBeenCalled()
  })

  it('已绑定卡片时自动回显持卡人与银行；切换持卡人不提前清空已保存绑定', () => {
    const onChange = vi.fn()
    render(
      <DraftCardCascadeSelector
        cards={fixtureCards}
        value='c-z-cmb-1'
        onChange={onChange}
      />,
    )

    const holderSelect = screen.getByRole('combobox', { name: '持卡人' })
    const bankSelect = screen.getByRole('combobox', { name: '银行' })
    const cardSelect = screen.getByRole('combobox', { name: '卡片' })

    expect(holderSelect).toHaveValue('h-zhang')
    expect(bankSelect).toHaveValue('招商银行')
    expect(cardSelect).toHaveValue('c-z-cmb-1')

    // 切到李四：本地三级重置为未选以便选新卡，但不提前发 onChange('')
    fireEvent.change(holderSelect, { target: { value: 'h-li' } })
    expect(bankSelect).toHaveValue('汇丰银行')
    expect(cardSelect).toHaveValue('')
    expect(onChange).not.toHaveBeenCalled()

    // 选定新卡后才触发 onChange
    fireEvent.change(cardSelect, { target: { value: 'c-l-hsbc-1' } })
    expect(onChange).toHaveBeenCalledWith('c-l-hsbc-1')
  })

  it('直接选三级卡片时自动反推并回显对应持卡人与银行', () => {
    const onChange = vi.fn()
    render(
      <DraftCardCascadeSelector
        cards={fixtureCards}
        value=''
        onChange={onChange}
      />,
    )

    const holderSelect = screen.getByRole('combobox', { name: '持卡人' })
    const bankSelect = screen.getByRole('combobox', { name: '银行' })
    const cardSelect = screen.getByRole('combobox', { name: '卡片' })

    fireEvent.change(cardSelect, { target: { value: 'c-z-icbc-1' } })
    expect(onChange).toHaveBeenCalledWith('c-z-icbc-1')
    expect(holderSelect).toHaveValue('h-zhang')
    expect(bankSelect).toHaveValue('工商银行')
  })
})
