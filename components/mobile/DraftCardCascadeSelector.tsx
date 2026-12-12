'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { formatCardTail } from '@/lib/utils'

export const UNASSIGNED_HOLDER_ID = '__unassigned__'
export const UNKNOWN_BANK_NAME = '其他银行'
const UNASSIGNED_HOLDER_LABEL = '未指定持卡人'

export interface CascadeCardOption {
  id: string
  label: string
  holderId?: string | null
  holderName?: string | null
  bankName?: string | null
  cardName?: string | null
  last4?: string | null
  currency?: string
}

export interface HolderGroupOption {
  id: string
  name: string
  hasCandidate: boolean
  count: number
}

export interface BankGroupOption {
  name: string
  hasCandidate: boolean
  count: number
}

export function resolveCardHolderId(card: CascadeCardOption): string {
  const raw = card.holderId?.trim()
  return raw ? raw : UNASSIGNED_HOLDER_ID
}

export function resolveCardHolderName(card: CascadeCardOption): string {
  const raw = card.holderName?.trim()
  return raw ? raw : UNASSIGNED_HOLDER_LABEL
}

export function resolveCardBankName(card: CascadeCardOption): string {
  const raw = card.bankName?.trim()
  return raw ? raw : UNKNOWN_BANK_NAME
}

/**
 * 构建一级「持卡人」选项（含候选卡片的持卡人置顶）。
 */
export function buildHolderOptions(
  cards: CascadeCardOption[],
  candidateIds: ReadonlySet<string>,
): HolderGroupOption[] {
  const map = new Map<string, HolderGroupOption>()
  for (const card of cards) {
    const id = resolveCardHolderId(card)
    const name = resolveCardHolderName(card)
    const isCandidate = candidateIds.has(card.id)
    const existing = map.get(id)
    if (existing) {
      existing.count += 1
      if (isCandidate) existing.hasCandidate = true
      if (existing.name === UNASSIGNED_HOLDER_LABEL && name !== UNASSIGNED_HOLDER_LABEL) {
        existing.name = name
      }
    } else {
      map.set(id, { id, name, hasCandidate: isCandidate, count: 1 })
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.hasCandidate !== b.hasCandidate) return a.hasCandidate ? -1 : 1
    if (a.id === UNASSIGNED_HOLDER_ID && b.id !== UNASSIGNED_HOLDER_ID) return 1
    if (b.id === UNASSIGNED_HOLDER_ID && a.id !== UNASSIGNED_HOLDER_ID) return -1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
}

/**
 * 构建二级「银行」选项（受选中的持卡人筛选，含候选卡片的银行置顶）。
 */
export function buildBankOptions(
  cards: CascadeCardOption[],
  selectedHolderId: string,
  candidateIds: ReadonlySet<string>,
): BankGroupOption[] {
  const map = new Map<string, BankGroupOption>()
  for (const card of cards) {
    if (selectedHolderId && resolveCardHolderId(card) !== selectedHolderId) continue
    const name = resolveCardBankName(card)
    const isCandidate = candidateIds.has(card.id)
    const existing = map.get(name)
    if (existing) {
      existing.count += 1
      if (isCandidate) existing.hasCandidate = true
    } else {
      map.set(name, { name, hasCandidate: isCandidate, count: 1 })
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.hasCandidate !== b.hasCandidate) return a.hasCandidate ? -1 : 1
    if (a.name === UNKNOWN_BANK_NAME && b.name !== UNKNOWN_BANK_NAME) return 1
    if (b.name === UNKNOWN_BANK_NAME && a.name !== UNKNOWN_BANK_NAME) return -1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
}

/**
 * 构建三级「卡片」选项（受持卡人 + 银行筛选，候选卡片置顶）。
 */
export function filterAndSortCascadeCards(
  cards: CascadeCardOption[],
  selectedHolderId: string,
  selectedBank: string,
  candidateIds: ReadonlySet<string>,
): CascadeCardOption[] {
  const filtered = cards.filter(card => {
    if (selectedHolderId && resolveCardHolderId(card) !== selectedHolderId) return false
    if (selectedBank && resolveCardBankName(card) !== selectedBank) return false
    return true
  })
  if (candidateIds.size === 0) return filtered
  return [
    ...filtered.filter(c => candidateIds.has(c.id)),
    ...filtered.filter(c => !candidateIds.has(c.id)),
  ]
}

export function formatCascadeCardLabel(
  card: CascadeCardOption,
  opts: {
    isCandidate: boolean
    holderSelected: boolean
    bankSelected: boolean
    candidatePrefix?: string
  },
): string {
  const prefix = opts.isCandidate ? (opts.candidatePrefix ?? '★ ') : ''
  const tail = card.last4 ? formatCardTail(card.last4) : ''
  const baseName = card.cardName?.trim()

  // 当已锁定持卡人和银行时，三级卡片列表优先展示简洁卡名+尾号；否则补充银行/持卡人上下文便于区分
  let core: string
  if (baseName) {
    const bankPart = !opts.bankSelected && card.bankName?.trim() ? `${card.bankName.trim()} ` : ''
    const tailPart = tail ? ` ${tail}` : ''
    const holderPart =
      !opts.holderSelected && card.holderName?.trim() ? ` · ${card.holderName.trim()}` : ''
    core = `${bankPart}${baseName}${tailPart}${holderPart}`.trim()
  } else {
    const holderPart =
      !opts.holderSelected && card.holderName?.trim() && !card.label.includes(card.holderName.trim())
        ? ` · ${card.holderName.trim()}`
        : ''
    core = `${card.label}${holderPart}`.trim()
  }

  return `${prefix}${core}`
}

export interface DraftCardCascadeSelectorProps {
  cards: CascadeCardOption[]
  value: string
  onChange: (cardId: string) => void
  candidateCardIds?: string[]
  disabled?: boolean
  cardPlaceholder?: string
  candidatePrefix?: string
  label?: string
  required?: boolean
  helperText?: string
  /** 渲染在三级卡片选择器右侧的附加操作（如「+ 新建卡片」） */
  trailingAction?: ReactNode
  compact?: boolean
}

export function DraftCardCascadeSelector({
  cards,
  value,
  onChange,
  candidateCardIds,
  disabled = false,
  cardPlaceholder = '选择卡片（必选）',
  candidatePrefix = '★ ',
  label,
  required = false,
  helperText,
  trailingAction,
  compact = false,
}: DraftCardCascadeSelectorProps) {
  const candidateIds = useMemo(() => new Set(candidateCardIds ?? []), [candidateCardIds])
  const selectedCard = useMemo(
    () => (value ? cards.find(c => c.id === value) ?? null : null),
    [cards, value],
  )

  const [selectedHolderId, setSelectedHolderId] = useState<string>(() =>
    selectedCard ? resolveCardHolderId(selectedCard) : '',
  )
  const [selectedBank, setSelectedBank] = useState<string>(() =>
    selectedCard ? resolveCardBankName(selectedCard) : '',
  )

  // 当外部 value 变化（如加载草稿、快捷建卡回选、切换多币种草稿）时同步一二级定位
  useEffect(() => {
    if (selectedCard) {
      setSelectedHolderId(resolveCardHolderId(selectedCard))
      setSelectedBank(resolveCardBankName(selectedCard))
    } else if (!value) {
      setSelectedHolderId('')
      setSelectedBank('')
    }
  }, [selectedCard, value])

  const holderOptions = useMemo(
    () => buildHolderOptions(cards, candidateIds),
    [cards, candidateIds],
  )

  const bankOptions = useMemo(
    () => buildBankOptions(cards, selectedHolderId, candidateIds),
    [cards, selectedHolderId, candidateIds],
  )

  const filteredCards = useMemo(
    () => filterAndSortCascadeCards(cards, selectedHolderId, selectedBank, candidateIds),
    [cards, selectedHolderId, selectedBank, candidateIds],
  )

  const displayedCardId = useMemo(() => {
    if (!value) return ''
    return filteredCards.some(c => c.id === value) ? value : ''
  }, [value, filteredCards])

  const handleHolderChange = (nextHolderId: string) => {
    setSelectedHolderId(nextHolderId)
    if (!nextHolderId) {
      setSelectedBank('')
      return
    }
    const nextBanks = buildBankOptions(cards, nextHolderId, candidateIds)
    if (nextBanks.length === 1) {
      setSelectedBank(nextBanks[0].name)
    } else if (!nextBanks.some(b => b.name === selectedBank)) {
      setSelectedBank('')
    }
  }

  const handleBankChange = (nextBank: string) => {
    setSelectedBank(nextBank)
  }

  const handleCardChange = (nextCardId: string) => {
    if (nextCardId) {
      const picked = cards.find(c => c.id === nextCardId)
      if (picked) {
        setSelectedHolderId(resolveCardHolderId(picked))
        setSelectedBank(resolveCardBankName(picked))
      }
    }
    onChange(nextCardId)
  }

  const selectClass = compact
    ? 'h-8 min-w-0 w-full rounded-lg border border-d-border bg-transparent px-2 text-[12px] text-d-text disabled:opacity-50'
    : 'h-10 min-w-0 w-full rounded-xl border border-d-border bg-d-surface px-2.5 text-[13px] text-d-text disabled:opacity-50'

  const cardSelectClass = compact
    ? 'h-9 min-w-0 flex-1 rounded-lg border border-d-border bg-transparent px-2 text-[12px] text-d-text disabled:opacity-50'
    : 'h-10 min-w-0 flex-1 rounded-xl border border-d-border bg-d-surface px-2.5 text-[13px] text-d-text disabled:opacity-50'

  return (
    <div className='flex flex-col gap-1.5'>
      {label && (
        <span className='text-[13px] font-semibold leading-5 text-d-muted'>
          {label}
          {required && <span className='ml-0.5 text-d-danger-ink'>*</span>}
        </span>
      )}

      {/* 一级：持卡人 + 二级：银行 */}
      <div className='grid grid-cols-2 gap-1.5'>
        <select
          aria-label='持卡人'
          className={selectClass}
          value={selectedHolderId}
          disabled={disabled}
          onChange={e => handleHolderChange(e.target.value)}
        >
          <option value=''>全部持卡人 ({holderOptions.length})</option>
          {holderOptions.map(h => (
            <option key={h.id} value={h.id}>
              {h.hasCandidate ? `★ ${h.name}` : h.name} ({h.count})
            </option>
          ))}
        </select>

        <select
          aria-label='银行'
          className={selectClass}
          value={selectedBank}
          disabled={disabled}
          onChange={e => handleBankChange(e.target.value)}
        >
          <option value=''>全部银行 ({bankOptions.length})</option>
          {bankOptions.map(b => (
            <option key={b.name} value={b.name}>
              {b.hasCandidate ? `★ ${b.name}` : b.name} ({b.count})
            </option>
          ))}
        </select>
      </div>

      {/* 三级：卡片 */}
      <div className='flex items-center gap-2'>
        <select
          aria-label='卡片'
          className={cardSelectClass}
          value={displayedCardId}
          disabled={disabled}
          onChange={e => handleCardChange(e.target.value)}
        >
          <option value=''>{cardPlaceholder}</option>
          {filteredCards.map(c => (
            <option key={c.id} value={c.id}>
              {formatCascadeCardLabel(c, {
                isCandidate: candidateIds.has(c.id),
                holderSelected: Boolean(selectedHolderId),
                bankSelected: Boolean(selectedBank),
                candidatePrefix,
              })}
            </option>
          ))}
        </select>
        {trailingAction}
      </div>

      {helperText && <p className='text-[11px] leading-4 text-d-muted'>{helperText}</p>}
    </div>
  )
}
