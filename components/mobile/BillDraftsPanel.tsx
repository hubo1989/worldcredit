'use client'
// components/mobile/BillDraftsPanel.tsx — 统一账单草稿箱。
// 覆盖：待解锁加密 PDF、解析失败重试、缺字段/冲突核对、快捷建卡与重复账单对比确认。
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  getBillImportDrafts,
  confirmBillImportDraft,
  discardBillImportDraft,
  updateBillImportDraft,
  type BillImportDraft,
} from '@/lib/api/billDrafts'
import { isPresent } from './bill-editing-shared'
import { isExactCalendarDate, isScreenshotDraftSource } from '@/lib/api/screenshot-bill'
import { getCardsWithBillsSummary } from '@/lib/api/bills'
import { getHolders } from '@/lib/api/holders'
import { formatCardTail, getEffectiveCardName } from '@/lib/utils'
import { ConfirmDialog, Modal } from '@/components/obsidian/overlays'
import { Button, CheckRow } from '@/components/obsidian/controls'
import { TextField } from '@/components/obsidian/fields'
import { BillDraftEditForm, mergeDraftPayload, type BillDraftFieldValues } from './BillDraftEditForm'
import { DraftCardCascadeSelector, type CascadeCardOption } from './DraftCardCascadeSelector'
import {
  batchDiscardBillDrafts,
  batchRetryParseDrafts,
  confirmBillImportDraftWithOptions,
  extractDuplicateBillDetails,
  forceClearBillDrafts,
  formatAttributionLabel,
  formatDraftAmount,
  getDraftAttachmentPreviewUrl,
  retryParseDraft,
  suggestBankPasswordHint,
  unlockEncryptedDraft,
  type BillDraftPayload,
  type BillImportDraftOmnibus,
  type DuplicateBillDetails,
  type ForceClearDraftsScope,
} from './omnibusApi'

type DraftItem = BillImportDraftOmnibus
type DraftFilterTab = 'all' | 'ready' | 'parse_failed' | 'needs_password'

const FORCE_CLEAR_SCOPE_LABELS: Record<ForceClearDraftsScope, string> = {
  all: '清空全部待处理草稿',
  ready: '仅清除「待确认」草稿',
  parse_failed: '仅清除「解析失败」草稿',
  needs_password: '仅清除「待输入密码」草稿',
  legacy_ledger: '仅清除「历史账本迁入」草稿',
}

type CardSelectOption = CascadeCardOption

function isCompleteDraft(
  p: BillDraftPayload,
  parseStatus?: string,
  sourceType?: string | null,
  sourceLabel?: string | null,
) {
  if (parseStatus && parseStatus !== 'ready') return false
  if (!isPresent(p.bill_amount)) return false
  const isScreenshot = isScreenshotDraftSource(sourceType, sourceLabel)
  const hasPeriod = Boolean(
    p.bill_month ||
      (isScreenshot &&
        ((p.statement_date && isExactCalendarDate(p.statement_date)) ||
          (typeof p.statement_day === 'number' && Number.isInteger(p.statement_day) && p.statement_day >= 1 && p.statement_day <= 31)))
  )
  if (!hasPeriod) return false
  if (!isScreenshot && Number(p.bill_amount) > 0 && !p.due_date) return false
  return true
}

function sourceLabelOf(draft: DraftItem): string {
  if (draft.source_label) return draft.source_label
  switch (draft.source_type) {
    case 'pdf':
      return 'PDF 上传'
    case 'image':
      return '截图识别'
    case 'text':
      return '文本导入'
    case 'share_ios':
      return 'iOS 分享'
    case 'legacy_ledger':
      return '历史账本迁入'
    case 'email':
    default:
      return '邮件同步'
  }
}

function parseUrgencyWeight(draft: DraftItem): number {
  const st = draft.parse_status ?? 'ready'
  if (st === 'needs_password') return 0
  if (st === 'parse_failed') return 1
  if (!isCompleteDraft(draft.parsed_payload, st, draft.source_type, draft.source_label) || !draft.card_id) return 2
  return 3
}

function sourceExcerptOf(draft: DraftItem): string | null {
  const raw = (draft.raw_text || draft.parsed_payload.raw_text || '').replace(/\s+/g, ' ').trim()
  if (!raw) return null
  return raw.length > 84 ? `${raw.slice(0, 84)}…` : raw
}

export interface QuickCreateCardPrefill {
  draftId: string
  bankId?: string | null
  productId?: string | null
  bankName?: string | null
  currency?: string | null
  holderId?: string | null
  last4?: string | null
  billingDay?: number | null
  creditLimit?: number | null
}

function missingCardFieldLabel(field: 'bank' | 'holder' | 'billing_day'): string {
  switch (field) {
    case 'bank':
      return '发卡银行'
    case 'holder':
      return '持卡人'
    case 'billing_day':
      return '账单日'
  }
}

export function BillDraftsPanel({
  onChanged,
  onQuickCreateCard,
  focusDraftId,
  refreshToken = 0,
}: {
  onChanged?: () => void
  onQuickCreateCard?: (prefill: QuickCreateCardPrefill) => void
  focusDraftId?: string | null
  refreshToken?: number
}) {
  const [drafts, setDrafts] = useState<DraftItem[]>([])
  const [cards, setCards] = useState<CardSelectOption[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [batchNotice, setBatchNotice] = useState<string | null>(null)
  const [filterTab, setFilterTab] = useState<DraftFilterTab>('all')
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [editingId, setEditingId] = useState<string | null>(null)
  const [unlockTarget, setUnlockTarget] = useState<DraftItem | null>(null)
  const [unlockPw, setUnlockPw] = useState('')
  const [unlockSaveVault, setUnlockSaveVault] = useState(true)
  const [unlockHint, setUnlockHint] = useState('')
  const [previewDraft, setPreviewDraft] = useState<DraftItem | null>(null)
  const [duplicateState, setDuplicateState] = useState<{
    draft: DraftItem
    details: DuplicateBillDetails
  } | null>(null)
  const [confirmBatchDiscardIds, setConfirmBatchDiscardIds] = useState<string[] | null>(null)
  const [confirmAutoCreateDraft, setConfirmAutoCreateDraft] = useState<DraftItem | null>(null)
  const [forceClearScope, setForceClearScope] = useState<ForceClearDraftsScope | null>(null)
  const [ignoreSenderById, setIgnoreSenderById] = useState<Record<string, boolean>>({})
  const [rememberMappingById, setRememberMappingById] = useState<Record<string, boolean>>({})

  const reload = useCallback(async () => {
    try {
      const nextDrafts = (await getBillImportDrafts()) as unknown as DraftItem[]
      setDrafts(nextDrafts)
      const validIds = new Set(nextDrafts.map(d => d.id))
      setEditingId(id => (id !== null && !validIds.has(id) ? null : id))
      setSelectedIds(prev => {
        if (prev.size === 0) return prev
        const next = new Set(Array.from(prev).filter(id => validIds.has(id)))
        return next.size === prev.size ? prev : next
      })
    } catch {
      // 取不到草稿不阻塞账单页
      setDrafts([])
    }
  }, [])

  useEffect(() => {
    void reload()
    void Promise.all([
      getCardsWithBillsSummary(),
      Promise.resolve()
        .then(() => getHolders())
        .catch(() => []),
    ])
      .then(([list, holders]) => {
        const holderMap: Record<string, string> = {}
        for (const h of holders || []) {
          holderMap[h.id] = h.name
        }
        setCards(
          list.map(c => {
            const bankName = c.card.card_product?.bank_name ?? ''
            const cardName = getEffectiveCardName(c.card, c.card.card_product)
            const holderId = c.holder_id || c.card.holder_id
            return {
              id: c.card.id,
              currency: c.card.card_product?.currency,
              holderId,
              holderName: holderMap[holderId] ?? '',
              bankName,
              cardName,
              last4: c.card.card_number_last4 ?? '',
              label: `${bankName} ${cardName} ${formatCardTail(c.card.card_number_last4)}`.trim(),
            }
          })
        )
      })
      .catch(() => {})
  }, [reload, refreshToken])

  const sortedDrafts = useMemo(() => {
    return [...drafts].sort((a, b) => {
      if (focusDraftId) {
        if (a.id === focusDraftId && b.id !== focusDraftId) return -1
        if (b.id === focusDraftId && a.id !== focusDraftId) return 1
      }
      const wa = parseUrgencyWeight(a)
      const wb = parseUrgencyWeight(b)
      if (wa !== wb) return wa - wb
      return b.created_at.localeCompare(a.created_at)
    })
  }, [drafts, focusDraftId])

  const cleanableDraftIds = useMemo(
    () =>
      drafts
        .filter(d => d.parse_status === 'parse_failed' || d.parsed_payload.is_bill === false)
        .map(d => d.id),
    [drafts]
  )

  const tabCounts = useMemo(() => {
    let ready = 0
    let failed = 0
    let locked = 0
    for (const d of drafts) {
      const st = d.parse_status ?? 'ready'
      if (st === 'needs_password') locked++
      else if (st === 'parse_failed') failed++
      else ready++
    }
    return { all: drafts.length, ready, parse_failed: failed, needs_password: locked }
  }, [drafts])

  const filteredDrafts = useMemo(() => {
    if (filterTab === 'all') return sortedDrafts
    return sortedDrafts.filter(d => (d.parse_status ?? 'ready') === filterTab)
  }, [sortedDrafts, filterTab])

  const selectedList = useMemo(
    () => drafts.filter(d => selectedIds.has(d.id)),
    [drafts, selectedIds]
  )

  const selectedRetryIds = useMemo(
    () => selectedList.filter(d => d.parse_status === 'parse_failed').map(d => d.id),
    [selectedList]
  )

  const legacyLedgerCount = useMemo(
    () => drafts.filter(d => d.source_type === 'legacy_ledger').length,
    [drafts]
  )

  const forceClearTargets = useMemo(() => {
    if (!forceClearScope) return []
    switch (forceClearScope) {
      case 'all':
        return drafts
      case 'legacy_ledger':
        return drafts.filter(d => d.source_type === 'legacy_ledger')
      case 'ready':
      case 'parse_failed':
      case 'needs_password':
        return drafts.filter(d => (d.parse_status ?? 'ready') === forceClearScope)
    }
  }, [drafts, forceClearScope])

  const forceClearBreakdown = useMemo(() => {
    let ready = 0
    let needsPassword = 0
    let parseFailed = 0
    let legacyLedger = 0
    for (const d of forceClearTargets) {
      const st = d.parse_status ?? 'ready'
      if (st === 'needs_password') needsPassword++
      else if (st === 'parse_failed') parseFailed++
      else ready++
      if (d.source_type === 'legacy_ledger') legacyLedger++
    }
    return {
      total: forceClearTargets.length,
      ready,
      needs_password: needsPassword,
      parse_failed: parseFailed,
      legacy_ledger: legacyLedger,
    }
  }, [forceClearTargets])

  if (!sortedDrafts.length && !batchNotice) return null

  const patchCard = async (draft: DraftItem, cardId: string) => {
    setBusy(true)
    setError(null)
    try {
      await updateBillImportDraft(draft.id, { card_id: cardId || undefined })
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const saveDraftFields = async (draftId: string, values: BillDraftFieldValues) => {
    const draft = drafts.find(d => d.id === draftId)
    if (!draft) throw new Error('草稿不存在或已被处理')
    await updateBillImportDraft(draft.id, {
      parsed_payload: mergeDraftPayload(
        draft as unknown as BillImportDraft,
        values
      ) as BillImportDraft['parsed_payload'],
    })
  }

  const confirm = async (draft: DraftItem, forceMerge = false) => {
    setBusy(true)
    setError(null)
    const rememberMapping = Boolean(rememberMappingById[draft.id])
    try {
      if (forceMerge || rememberMapping) {
        await confirmBillImportDraftWithOptions(draft.id, {
          ...(forceMerge ? { conflict_resolution: 'merge_update' } : {}),
          ...(rememberMapping
            ? { remember_sender_mapping: true, remember_bank_alias: true }
            : {}),
        })
      } else {
        await confirmBillImportDraft(draft.id)
      }
      setDuplicateState(null)
      await reload()
      onChanged?.()
    } catch (err) {
      const dup = extractDuplicateBillDetails(err)
      if (dup) {
        setDuplicateState({ draft, details: dup })
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setBusy(false)
    }
  }

  const confirmWithAutoCreateCard = async (draft: DraftItem) => {
    const suggested = draft.suggested_new_card
    if (!suggested || !suggested.ready_to_create || !suggested.holder_id || !suggested.billing_day) {
      return
    }
    setBusy(true)
    setError(null)
    const rememberMapping = Boolean(rememberMappingById[draft.id])
    try {
      await confirmBillImportDraftWithOptions(draft.id, {
        quick_create_card: {
          holder_id: suggested.holder_id,
          card_product_id: suggested.card_product_id,
          bank_id: suggested.bank_id,
          card_name: suggested.card_name,
          card_number_last4: suggested.card_number_last4,
          billing_day: suggested.billing_day,
          credit_limit: suggested.credit_limit,
        },
        ...(rememberMapping
          ? { remember_sender_mapping: true, remember_bank_alias: true }
          : {}),
      })
      setConfirmAutoCreateDraft(null)
      setDuplicateState(null)
      await reload()
      onChanged?.()
    } catch (err) {
      const dup = extractDuplicateBillDetails(err)
      if (dup) {
        setConfirmAutoCreateDraft(null)
        setDuplicateState({ draft, details: dup })
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setBusy(false)
    }
  }

  const discard = async (draft: DraftItem) => {
    setBusy(true)
    setError(null)
    const ignoreSender = Boolean(ignoreSenderById[draft.id])
    try {
      if (ignoreSender) {
        await discardBillImportDraft(draft.id, { ignore_sender: true })
      } else {
        await discardBillImportDraft(draft.id)
      }
      setDuplicateState(null)
      await reload()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleBatchDiscard = async (targetIds: string[]) => {
    if (targetIds.length === 0) {
      setConfirmBatchDiscardIds(null)
      setError('没有可批量清理的草稿，请先勾选或逐条处理')
      return
    }
    setConfirmBatchDiscardIds(null)
    setBusy(true)
    setError(null)
    setBatchNotice(null)
    try {
      const res = await batchDiscardBillDrafts(targetIds)
      const discarded = res?.discarded_count ?? targetIds.length
      const skipped = res?.skipped_count ?? 0
      setBatchNotice(
        skipped > 0
          ? `已清理 ${discarded} 条，跳过 ${skipped} 条已处理草稿`
          : `已清理 ${discarded} 条草稿`
      )
      setSelectedIds(new Set())
      setSelectionMode(false)
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      await reload()
      setBusy(false)
    }
  }

  const handleForceClear = async (scope: ForceClearDraftsScope) => {
    setForceClearScope(null)
    setBusy(true)
    setError(null)
    setBatchNotice(null)
    try {
      const res = await forceClearBillDrafts({ scope })
      const cleared = res?.cleared_count ?? 0
      setBatchNotice(
        cleared > 0
          ? `已强制清除 ${cleared} 条草稿`
          : '没有需要强制清除的草稿'
      )
      setSelectedIds(new Set())
      setSelectionMode(false)
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      await reload()
      setBusy(false)
    }
  }

  const handleBatchRetry = async (targetIds: string[]) => {
    if (targetIds.length === 0) return
    setBusy(true)
    setError(null)
    setBatchNotice(null)
    let succeeded = 0
    let failedCount = 0
    try {
      for (let i = 0; i < targetIds.length; i += 20) {
        const chunk = targetIds.slice(i, i + 20)
        const res = await batchRetryParseDrafts(chunk)
        succeeded += res.succeeded_ids.length
        failedCount += res.failed.length
      }
      setBatchNotice(
        failedCount > 0
          ? `批量重试完成：成功 ${succeeded} 条，失败 ${failedCount} 条`
          : `批量重试完成：成功 ${succeeded} 条`
      )
      setSelectedIds(new Set())
      setSelectionMode(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      await reload()
      setBusy(false)
    }
  }

  const toggleSelect = (draftId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(draftId)) next.delete(draftId)
      else next.add(draftId)
      return next
    })
  }

  const toggleSelectAllFiltered = () => {
    const filteredIds = filteredDrafts.map(d => d.id)
    const allSelected = filteredIds.length > 0 && filteredIds.every(id => selectedIds.has(id))
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (allSelected) {
        for (const id of filteredIds) next.delete(id)
      } else {
        for (const id of filteredIds) next.add(id)
      }
      return next
    })
  }

  const handleUnlockSubmit = async () => {
    if (!unlockTarget || !unlockPw) return
    setBusy(true)
    setError(null)
    try {
      await unlockEncryptedDraft(unlockTarget.id, {
        password: unlockPw,
        save_to_vault: unlockSaveVault,
        vault_label: `${unlockTarget.parsed_payload.bank_name || '月结单'}密码`,
        vault_holder_id: unlockTarget.holder_id ?? null,
        vault_bank_keyword: unlockTarget.parsed_payload.bank_name ?? null,
        vault_hint: unlockHint.trim() || null,
      })
      setUnlockTarget(null)
      setUnlockPw('')
      setUnlockHint('')
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRetry = async (draft: DraftItem, manualMode = false) => {
    setBusy(true)
    setError(null)
    try {
      await retryParseDraft(draft.id, manualMode ? { manual_mode: true } : undefined)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const needsPasswordCount = drafts.filter(d => d.parse_status === 'needs_password').length

  return (
    <div className='px-4 pt-4'>
      <div className='rounded-2xl border border-d-border bg-d-surface p-4'>
        <div className='flex items-start justify-between gap-2'>
          <div>
            <p className='text-[15px] font-semibold leading-5 text-d-text'>
              待确认导入草稿 {drafts.length}
            </p>
            <p className='mt-0.5 text-[12px] leading-4 text-d-muted'>
              {needsPasswordCount > 0
                ? `含 ${needsPasswordCount} 份待解锁加密 PDF，核对无误后确认入库`
                : '全渠道识别结果统一停泊草稿箱，确认后写入主账单'}
            </p>
          </div>
          <div className='flex shrink-0 items-center gap-1.5'>
            {cleanableDraftIds.length > 0 && (
              <button
                type='button'
                disabled={busy}
                onClick={() => setConfirmBatchDiscardIds(cleanableDraftIds)}
                className='rounded-lg border border-d-border bg-d-subtle px-2.5 py-1 text-[11px] font-semibold text-d-muted hover:text-d-text disabled:opacity-40'
              >
                批量清理 ({cleanableDraftIds.length})
              </button>
            )}
            {drafts.length > 0 && (
              <button
                type='button'
                disabled={busy}
                onClick={() => {
                  setSelectionMode(v => !v)
                  setSelectedIds(new Set())
                }}
                className='rounded-lg border border-d-border bg-d-subtle px-2.5 py-1 text-[11px] font-semibold text-d-text disabled:opacity-40'
              >
                {selectionMode ? '退出多选' : '多选'}
              </button>
            )}
          </div>
        </div>

        {/* 状态筛选标签 */}
        {drafts.length > 0 && (
          <div className='mt-3 flex flex-wrap items-center gap-1.5' role='tablist' aria-label='草稿状态筛选'>
            {(
              [
                ['all', '全部', tabCounts.all],
                ['ready', '待确认', tabCounts.ready],
                ['parse_failed', '解析失败', tabCounts.parse_failed],
                ['needs_password', '待输入密码', tabCounts.needs_password],
              ] as const
            ).map(([key, label, count]) => {
              const active = filterTab === key
              return (
                <button
                  key={key}
                  type='button'
                  role='tab'
                  aria-selected={active}
                  onClick={() => setFilterTab(key)}
                  className={
                    'rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors ' +
                    (active
                      ? 'border-d-accent bg-d-accent/20 text-d-accent-light'
                      : 'border-d-border bg-d-subtle text-d-muted hover:text-d-text')
                  }
                >
                  {label} ({count})
                </button>
              )
            })}
          </div>
        )}

        {/* 多选批量操作栏 */}
        {selectionMode && filteredDrafts.length > 0 && (
          <div className='mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-d-border bg-d-subtle/60 px-3 py-2 text-[12px]'>
            <div className='flex items-center gap-2'>
              <button
                type='button'
                disabled={busy}
                onClick={toggleSelectAllFiltered}
                className='font-semibold text-d-accent-light hover:underline disabled:opacity-40'
              >
                {filteredDrafts.every(d => selectedIds.has(d.id)) ? '取消全选' : '全选当前'}
              </button>
              <span className='text-d-muted'>已选 {selectedIds.size} 条</span>
            </div>
            <div className='flex items-center gap-2'>
              {selectedRetryIds.length > 0 && (
                <button
                  type='button'
                  disabled={busy}
                  onClick={() => void handleBatchRetry(selectedRetryIds)}
                  className='rounded-lg border border-d-accent px-2.5 py-1 text-[11px] font-semibold text-d-accent-light disabled:opacity-40'
                >
                  批量重试解析 ({selectedRetryIds.length})
                </button>
              )}
              {selectedIds.size > 0 && (
                <button
                  type='button'
                  disabled={busy}
                  onClick={() => setConfirmBatchDiscardIds(Array.from(selectedIds))}
                  className='rounded-lg border border-d-danger/50 bg-d-danger-soft px-2.5 py-1 text-[11px] font-semibold text-d-danger-ink disabled:opacity-40'
                >
                  清理所选 ({selectedIds.size})
                </button>
              )}
            </div>
          </div>
        )}

        {batchNotice && (
          <p className='mt-2 rounded-lg border border-d-border bg-d-subtle px-2.5 py-1.5 text-[12px] leading-4 text-d-success-ink'>
            {batchNotice}
          </p>
        )}
        {error && <p className='mt-2 text-[12px] leading-4 text-d-danger-ink'>{error}</p>}

        {drafts.length > 0 && filteredDrafts.length === 0 && (
          <p className='mt-3 border-t border-d-border pt-3 text-[12px] text-d-muted'>
            当前筛选下暂无草稿
          </p>
        )}

        {filteredDrafts.map(draft => {
          const p = draft.parsed_payload
          const parseStatus = draft.parse_status ?? 'ready'
          const matchedCard = cards.find(c => c.id === draft.card_id)
          const currency = p.currency || matchedCard?.currency || 'CNY'
          const completable = Boolean(
            isCompleteDraft(p, parseStatus, draft.source_type, draft.source_label) && draft.card_id
          )
          const attributionLabel = formatAttributionLabel(draft.attribution_source)

          return (
            <div
              key={draft.id}
              className={
                'mt-3 border-t border-d-border pt-3 text-[12px] text-d-muted ' +
                (focusDraftId === draft.id ? 'rounded-xl bg-d-subtle/40 px-2.5 pb-2.5' : '')
              }
            >
              {/* 标签行：多选框 / 来源 / 状态 / 置信度 / 归属依据 */}
              <div className='mb-1.5 flex flex-wrap items-center gap-1.5'>
                {selectionMode && (
                  <input
                    type='checkbox'
                    aria-label={`选择草稿 ${draft.id}`}
                    checked={selectedIds.has(draft.id)}
                    disabled={busy}
                    onChange={() => toggleSelect(draft.id)}
                    className='h-4 w-4 accent-d-accent'
                  />
                )}
                <span className='rounded-md border border-d-border bg-d-subtle px-1.5 py-0.5 text-[10px] font-semibold text-d-text'>
                  {sourceLabelOf(draft)}
                </span>
                {parseStatus === 'needs_password' && (
                  <span className='rounded-md border border-d-gold-deep/50 bg-d-gold-soft px-1.5 py-0.5 text-[10px] font-semibold text-d-gold'>
                    待输入 PDF 密码
                  </span>
                )}
                {parseStatus === 'parse_failed' && (
                  <span className='rounded-md border border-d-danger/40 bg-d-danger-soft px-1.5 py-0.5 text-[10px] font-semibold text-d-danger-ink'>
                    解析失败
                  </span>
                )}
                {draft.confidence != null && (
                  <span className='text-[11px] text-d-muted'>
                    置信度 {(draft.confidence * 100).toFixed(0)}%
                  </span>
                )}
                {attributionLabel && (
                  <span className='text-[11px] text-d-accent-light'>{attributionLabel}</span>
                )}
              </div>

              {/* 摘要行：动态币种符号，严禁硬编码 ¥ */}
              <p className='text-[13px] font-medium text-d-text'>
                {p.bank_name ? `${p.bank_name}${p.card_last4 ? ` (${p.card_last4})` : ''} · ` : ''}
                {p.bill_month ?? '未识别月份'}｜{formatDraftAmount(p.bill_amount, currency)}｜到期{' '}
                {p.due_date ?? '—'}
              </p>

              {/* 来源摘要与失败原因 */}
              {sourceExcerptOf(draft) && (
                <p className='mt-1 truncate text-[11px] leading-4 text-d-muted'>
                  来源摘要：{sourceExcerptOf(draft)}
                </p>
              )}

              {draft.error_message && (
                <p className='mt-1 text-[11px] leading-4 text-d-danger-ink'>
                  失败原因：{draft.error_message}
                </p>
              )}

              {/* 告警提示 */}
              {(p.warnings?.length ?? 0) > 0 && (
                <p className='mt-1 text-[11px] leading-4 text-d-warn-ink'>
                  提示：{p.warnings?.join('；')}
                </p>
              )}

              {draft.duplicate_bill_preview && (
                <p className='mt-1 text-[11px] leading-4 text-d-warn-ink'>
                  疑似重复账单：{draft.duplicate_bill_preview.bill_month} 已有{' '}
                  {formatDraftAmount(draft.duplicate_bill_preview.bill_amount, currency)}（
                  {draft.duplicate_bill_preview.status}）
                </p>
              )}

              {p.legacy_ledger && p.legacy_ledger.paid_amount > 0 && (
                <p className='mt-1 text-[11px] leading-4 text-d-success-ink'>
                  历史已还 {formatDraftAmount(p.legacy_ledger.paid_amount, currency)}，确认后自动继承还款记录
                </p>
              )}

              {parseStatus === 'ready' && (
                <div className='mt-2'>
                  <DraftCardCascadeSelector
                    compact
                    cards={cards}
                    value={draft.card_id ?? ''}
                    candidateCardIds={p.candidate_card_ids}
                    disabled={busy}
                    cardPlaceholder='选择卡片（必选）'
                    onChange={cardId => void patchCard(draft, cardId)}
                    trailingAction={
                      !draft.card_id &&
                      onQuickCreateCard &&
                      !draft.suggested_new_card &&
                      (p.bank_name || p.card_last4) ? (
                        <button
                          type='button'
                          disabled={busy}
                          onClick={() =>
                            onQuickCreateCard({
                              draftId: draft.id,
                              bankName: p.bank_name,
                              last4: p.card_last4,
                            })
                          }
                          className='h-9 shrink-0 rounded-lg border border-d-accent/50 bg-d-subtle px-2.5 text-[11px] font-semibold text-d-accent-light'
                        >
                          + 新建卡片
                        </button>
                      ) : undefined
                    }
                  />
                </div>
              )}

              {parseStatus === 'ready' && !draft.card_id && draft.suggested_new_card && (
                <div className='mt-2 rounded-xl border border-d-accent/40 bg-d-accent/5 p-2.5'>
                  <div className='flex items-center justify-between gap-2'>
                    <span className='text-[11px] font-semibold text-d-accent-light'>
                      未匹配到已有卡片 · 建议自动创建新卡
                    </span>
                    <span className='text-[10px] text-d-muted'>需你确认后创建</span>
                  </div>
                  <p className='mt-1 text-[11px] leading-4 text-d-text'>
                    {[
                      draft.suggested_new_card.bank_name || '未识别银行',
                      draft.suggested_new_card.card_name,
                      draft.suggested_new_card.card_number_last4
                        ? `尾号 ${draft.suggested_new_card.card_number_last4}`
                        : null,
                      draft.suggested_new_card.holder_name
                        ? `持卡人 ${draft.suggested_new_card.holder_name}`
                        : null,
                      draft.suggested_new_card.billing_day
                        ? `账单日 ${draft.suggested_new_card.billing_day} 日`
                        : null,
                      draft.suggested_new_card.credit_limit
                        ? `额度 ${formatDraftAmount(draft.suggested_new_card.credit_limit, draft.suggested_new_card.currency)}`
                        : null,
                      `币种 ${draft.suggested_new_card.currency}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  {!draft.suggested_new_card.ready_to_create && (
                    <p className='mt-1 text-[11px] leading-4 text-d-warning-ink'>
                      还需确认：
                      {draft.suggested_new_card.missing_fields
                        .map(missingCardFieldLabel)
                        .join('、')}
                    </p>
                  )}
                  <div className='mt-2 flex flex-wrap gap-2'>
                    {draft.suggested_new_card.ready_to_create && (
                      <button
                        type='button'
                        disabled={!isCompleteDraft(p, parseStatus, draft.source_type, draft.source_label) || busy}
                        onClick={() => setConfirmAutoCreateDraft(draft)}
                        className='h-8 rounded-full bg-d-accent px-3 text-[11px] font-semibold text-white disabled:opacity-40'
                      >
                        确认建卡并入账
                      </button>
                    )}
                    {onQuickCreateCard && (
                      <button
                        type='button'
                        disabled={busy}
                        onClick={() =>
                          onQuickCreateCard({
                            draftId: draft.id,
                            bankId: draft.suggested_new_card?.bank_id,
                            productId: draft.suggested_new_card?.card_product_id,
                            bankName: draft.suggested_new_card?.bank_name ?? p.bank_name,
                            currency: draft.suggested_new_card?.currency ?? p.currency,
                            holderId: draft.suggested_new_card?.holder_id ?? draft.holder_id,
                            last4: draft.suggested_new_card?.card_number_last4 ?? p.card_last4,
                            billingDay: draft.suggested_new_card?.billing_day,
                            creditLimit: draft.suggested_new_card?.credit_limit,
                          })
                        }
                        className='h-8 rounded-full border border-d-accent/50 bg-d-subtle px-3 text-[11px] font-semibold text-d-accent-light disabled:opacity-40'
                      >
                        {draft.suggested_new_card.ready_to_create ? '调整信息后建卡' : '补全信息并建卡'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!completable && parseStatus === 'ready' && (
                <p className='mt-1 text-[11px] leading-4 text-d-muted'>
                  {!draft.card_id
                    ? '选择卡片后可确认入库'
                    : '账单字段不全，确认前请补齐金额/月份/到期日'}
                </p>
              )}

              {(draft.parsed_payload?.from_email ||
                (parseStatus === 'ready' && draft.parsed_payload?.bank_name)) && (
                <div className='mt-2 flex flex-col gap-1.5 rounded-xl border border-d-border/70 bg-d-surface/60 px-2.5 py-2'>
                  {parseStatus === 'ready' &&
                    (draft.parsed_payload?.from_email || draft.parsed_payload?.bank_name) && (
                      <CheckRow
                        checked={Boolean(rememberMappingById[draft.id])}
                        onChange={checked =>
                          setRememberMappingById(prev => ({ ...prev, [draft.id]: checked }))
                        }
                      >
                        <span className='text-[11px] text-d-muted'>
                          {draft.parsed_payload?.from_email
                            ? `记住此发件人归属所选卡片（${draft.parsed_payload.from_email}）`
                            : '记住此银行别名归属所选卡片'}
                        </span>
                      </CheckRow>
                    )}
                  {draft.parsed_payload?.from_email && (
                    <CheckRow
                      checked={Boolean(ignoreSenderById[draft.id])}
                      onChange={checked =>
                        setIgnoreSenderById(prev => ({ ...prev, [draft.id]: checked }))
                      }
                    >
                      <span className='text-[11px] text-d-muted'>
                        丢弃时以后自动忽略此发件人（{draft.parsed_payload.from_email}）
                      </span>
                    </CheckRow>
                  )}
                </div>
              )}

              <div className='mt-2 flex flex-wrap gap-2'>
                {parseStatus === 'needs_password' && (
                  <button
                    type='button'
                    disabled={busy}
                    onClick={() => {
                      setUnlockTarget(draft)
                      setUnlockPw('')
                      setUnlockHint(
                        draft.password_hint ||
                          suggestBankPasswordHint(p.bank_name) ||
                          ''
                      )
                    }}
                    className='h-9 rounded-full bg-d-accent px-3.5 text-[12px] font-semibold text-white disabled:opacity-40'
                  >
                    输入密码解锁
                  </button>
                )}

                {parseStatus === 'parse_failed' && (
                  <>
                    <button
                      type='button'
                      disabled={busy}
                      onClick={() => void handleRetry(draft, false)}
                      className='h-9 rounded-full border border-d-accent px-3 text-[12px] font-semibold text-d-accent-light disabled:opacity-40'
                    >
                      重试解析
                    </button>
                    <button
                      type='button'
                      disabled={busy}
                      onClick={() => void handleRetry(draft, true)}
                      className='h-9 rounded-full border border-d-border px-3 text-[12px] font-semibold text-d-muted disabled:opacity-40'
                    >
                      转为手动填写
                    </button>
                  </>
                )}

                {parseStatus === 'ready' && (
                  <>
                    <button
                      type='button'
                      disabled={busy}
                      onClick={() => setEditingId(draft.id)}
                      className='h-9 rounded-full border border-d-border px-3 text-[12px] font-semibold text-d-muted disabled:opacity-40'
                    >
                      编辑字段
                    </button>
                    <button
                      type='button'
                      disabled={!completable || busy}
                      onClick={() => void confirm(draft, false)}
                      className='h-9 rounded-full border border-d-accent px-3 text-[12px] font-semibold text-d-accent-light disabled:opacity-40'
                    >
                      确认入库
                    </button>
                  </>
                )}

                {(draft.file_ref || draft.raw_text) && (
                  <button
                    type='button'
                    disabled={busy}
                    onClick={() => setPreviewDraft(draft)}
                    className='h-9 rounded-full border border-d-border px-3 text-[12px] font-semibold text-d-muted disabled:opacity-40'
                  >
                    查看原件
                  </button>
                )}

                <button
                  type='button'
                  disabled={busy}
                  onClick={() => void discard(draft)}
                  className='h-9 rounded-full border border-d-border px-3 text-[12px] font-semibold text-d-muted disabled:opacity-40'
                >
                  丢弃
                </button>
              </div>
            </div>
          )
        })}

        {/* 次级危险操作区：强制清除草稿（不限状态与 200 条上限） */}
        {drafts.length > 0 && (
          <div className='mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-d-border pt-3'>
            <span className='text-[11px] text-d-muted'>
              危险操作：强制清除积压或异常草稿（不影响正式账单）
            </span>
            <div className='flex flex-wrap items-center gap-1.5'>
              {filterTab !== 'all' && filteredDrafts.length > 0 && (
                <button
                  type='button'
                  disabled={busy}
                  onClick={() => setForceClearScope(filterTab)}
                  className='rounded-lg border border-d-danger/40 bg-d-danger-soft/60 px-2.5 py-1 text-[11px] font-semibold text-d-danger-ink hover:bg-d-danger-soft disabled:opacity-40'
                >
                  强制清除当前分类 ({filteredDrafts.length})
                </button>
              )}
              <button
                type='button'
                disabled={busy}
                onClick={() => setForceClearScope('all')}
                className='rounded-lg border border-d-danger/50 bg-d-danger-soft px-2.5 py-1 text-[11px] font-semibold text-d-danger-ink hover:opacity-90 disabled:opacity-40'
              >
                强制清除草稿 ({drafts.length})
              </button>
            </div>
          </div>
        )}
      </div>

      <BillDraftEditForm
        open={editingId != null}
        draft={(drafts.find(d => d.id === editingId) as unknown as BillImportDraft) ?? null}
        cards={cards}
        onClose={() => setEditingId(null)}
        onSaved={() => void reload()}
        onSubmit={saveDraftFields}
      />

      {/* 原位解锁加密 PDF 弹窗 */}
      <Modal
        open={unlockTarget !== null}
        title='输入 PDF 密码解锁'
        onClose={() => !busy && setUnlockTarget(null)}
        dismissible={!busy}
        footer={
          <>
            <Button variant='ghost' onClick={() => setUnlockTarget(null)} disabled={busy}>
              取消
            </Button>
            <Button onClick={() => void handleUnlockSubmit()} loading={busy} disabled={!unlockPw}>
              解锁并解析
            </Button>
          </>
        }
      >
        {unlockTarget && (
          <div className='flex flex-col gap-3'>
            {(unlockTarget.password_hint ||
              suggestBankPasswordHint(unlockTarget.parsed_payload.bank_name)) && (
              <p className='rounded-xl border border-d-border bg-d-subtle px-3 py-2 text-[12px] text-d-muted'>
                密码提示：
                {unlockTarget.password_hint ||
                  suggestBankPasswordHint(unlockTarget.parsed_payload.bank_name)}
              </p>
            )}
            <TextField
              label='PDF 密码'
              type='password'
              value={unlockPw}
              onChange={e => setUnlockPw(e.target.value)}
              placeholder='请输入 PDF 打开密码'
            />
            <CheckRow checked={unlockSaveVault} onChange={setUnlockSaveVault}>
              保存到月结单密码本（下次自动解密）
            </CheckRow>
            {unlockSaveVault && (
              <TextField
                label='备注提示词（选填）'
                value={unlockHint}
                onChange={e => setUnlockHint(e.target.value)}
                placeholder='例如：身份证后6位'
              />
            )}
          </div>
        )}
      </Modal>

      {/* 原件预览弹窗 */}
      <Modal
        open={previewDraft !== null}
        title='账单原件溯源'
        maxWidth='md'
        onClose={() => setPreviewDraft(null)}
        footer={<Button onClick={() => setPreviewDraft(null)}>关闭</Button>}
      >
        {previewDraft && (
          <div className='flex flex-col gap-3'>
            {previewDraft.file_ref && (
              <div className='flex items-center justify-between rounded-xl border border-d-border bg-d-bg p-3'>
                <span className='text-[13px] text-d-text'>
                  附件原件（{previewDraft.source_type === 'pdf' ? 'PDF' : '文件'}）
                </span>
                <a
                  href={getDraftAttachmentPreviewUrl(previewDraft.file_ref)}
                  target='_blank'
                  rel='noreferrer'
                  className='rounded-lg bg-d-accent px-3 py-1.5 text-[12px] font-semibold text-white'
                >
                  新窗口打开原件
                </a>
              </div>
            )}
            {previewDraft.raw_text && (
              <pre className='max-h-72 overflow-auto whitespace-pre-wrap rounded-xl border border-d-border bg-d-bg p-3 text-[12px] leading-5 text-d-muted'>
                {previewDraft.raw_text}
              </pre>
            )}
          </div>
        )}
      </Modal>

      {/* 409 同卡同月重复账单对比确认 */}
      <ConfirmDialog
        open={duplicateState !== null}
        title='检测到同卡同月重复账单'
        onClose={() => !busy && setDuplicateState(null)}
        actions={
          <>
            <Button
              variant='ghost'
              size='sm'
              disabled={busy}
              onClick={() => duplicateState && void discard(duplicateState.draft)}
            >
              丢弃草稿
            </Button>
            <Button
              size='sm'
              loading={busy}
              onClick={() => duplicateState && void confirm(duplicateState.draft, true)}
            >
              合并更新原账单
            </Button>
          </>
        }
      >
        {duplicateState && (
          <div className='flex flex-col gap-2 text-[13px]'>
            <p className='text-d-muted'>
              目标月份 {duplicateState.details.existing_bill.bill_month} 已存在正式账单：
            </p>
            <div className='grid grid-cols-2 gap-2 rounded-xl border border-d-border bg-d-bg p-3'>
              <div>
                <p className='text-[11px] text-d-muted'>现有账单</p>
                <p className='mt-0.5 font-bold text-d-text'>
                  {formatDraftAmount(
                    duplicateState.details.existing_bill.bill_amount,
                    duplicateState.details.draft_bill.currency
                  )}
                </p>
                <p className='text-[11px] text-d-muted'>
                  状态：{duplicateState.details.existing_bill.status}
                </p>
              </div>
              <div>
                <p className='text-[11px] text-d-muted'>草稿金额</p>
                <p className='mt-0.5 font-bold text-d-accent-light'>
                  {formatDraftAmount(
                    duplicateState.details.draft_bill.bill_amount,
                    duplicateState.details.draft_bill.currency
                  )}
                </p>
                <p className='text-[11px] text-d-muted'>
                  到期：{duplicateState.details.draft_bill.due_date || '—'}
                </p>
              </div>
            </div>
          </div>
        )}
      </ConfirmDialog>

      {/* 批量清理确认 */}
      <ConfirmDialog
        open={confirmAutoCreateDraft !== null}
        title='确认自动创建新卡并入账'
        onClose={() => !busy && setConfirmAutoCreateDraft(null)}
        actions={
          <>
            <Button
              variant='ghost'
              size='sm'
              disabled={busy}
              onClick={() => setConfirmAutoCreateDraft(null)}
            >
              取消
            </Button>
            <Button
              size='sm'
              loading={busy}
              onClick={() =>
                confirmAutoCreateDraft && void confirmWithAutoCreateCard(confirmAutoCreateDraft)
              }
            >
              确认创建并入账
            </Button>
          </>
        }
      >
        {confirmAutoCreateDraft?.suggested_new_card && (
          <div className='flex flex-col gap-2 text-[13px]'>
            <p className='text-d-muted'>
              当前账单未匹配到已有卡片。确认后将按以下信息自动创建新卡，并立即将本期账单入账：
            </p>
            <div className='rounded-xl border border-d-border bg-d-bg p-3 text-[12px] leading-6 text-d-text'>
              <p>发卡银行：{confirmAutoCreateDraft.suggested_new_card.bank_name || '—'}</p>
              <p>卡片名称：{confirmAutoCreateDraft.suggested_new_card.card_name || '标准信用卡'}</p>
              {confirmAutoCreateDraft.suggested_new_card.card_number_last4 && (
                <p>卡号尾号：{confirmAutoCreateDraft.suggested_new_card.card_number_last4}</p>
              )}
              <p>持卡人：{confirmAutoCreateDraft.suggested_new_card.holder_name || '—'}</p>
              <p>每月账单日：{confirmAutoCreateDraft.suggested_new_card.billing_day} 日</p>
              <p>币种：{confirmAutoCreateDraft.suggested_new_card.currency}</p>
              {confirmAutoCreateDraft.suggested_new_card.credit_limit ? (
                <p>
                  信用额度：
                  {formatDraftAmount(
                    confirmAutoCreateDraft.suggested_new_card.credit_limit,
                    confirmAutoCreateDraft.suggested_new_card.currency,
                  )}
                </p>
              ) : null}
            </div>
            <p className='text-[11px] text-d-muted'>
              入账账单：{confirmAutoCreateDraft.parsed_payload.bill_month} ·{' '}
              {formatDraftAmount(
                confirmAutoCreateDraft.parsed_payload.bill_amount,
                confirmAutoCreateDraft.parsed_payload.currency ??
                  confirmAutoCreateDraft.suggested_new_card.currency,
              )}
              {confirmAutoCreateDraft.parsed_payload.due_date
                ? ` · 还款日 ${confirmAutoCreateDraft.parsed_payload.due_date}`
                : ''}
            </p>
          </div>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmBatchDiscardIds !== null}
        title='批量清理草稿'
        onClose={() => setConfirmBatchDiscardIds(null)}
        actions={
          <>
            <Button variant='ghost' size='sm' onClick={() => setConfirmBatchDiscardIds(null)}>
              取消
            </Button>
            <Button
              variant='danger'
              size='sm'
              onClick={() => confirmBatchDiscardIds && void handleBatchDiscard(confirmBatchDiscardIds)}
            >
              确定清理
            </Button>
          </>
        }
      >
        <p className='text-[13px] leading-5 text-d-muted'>
          将清理 {confirmBatchDiscardIds?.length ?? 0} 份草稿，清理后无法恢复。确定继续？
        </p>
      </ConfirmDialog>

      {/* 强制清除草稿强二次确认 */}
      <ConfirmDialog
        open={forceClearScope !== null}
        title='强制清除草稿'
        onClose={() => !busy && setForceClearScope(null)}
        actions={
          <>
            <Button variant='ghost' size='sm' disabled={busy} onClick={() => setForceClearScope(null)}>
              取消
            </Button>
            <Button
              variant='danger'
              size='sm'
              disabled={busy || forceClearBreakdown.total === 0}
              onClick={() => forceClearScope && void handleForceClear(forceClearScope)}
            >
              确认强制清除 ({forceClearBreakdown.total})
            </Button>
          </>
        }
      >
        {forceClearScope && (
          <div className='flex flex-col gap-2.5 text-[13px] leading-5'>
            <div className='flex flex-wrap gap-1.5'>
              {(
                [
                  'all',
                  ...(filterTab !== 'all' ? [filterTab] : []),
                  ...(legacyLedgerCount > 0 ? (['legacy_ledger'] as const) : []),
                ] as ForceClearDraftsScope[]
              )
                .filter((scope, idx, arr) => arr.indexOf(scope) === idx)
                .map(scope => {
                  const active = forceClearScope === scope
                  return (
                    <button
                      key={scope}
                      type='button'
                      onClick={() => setForceClearScope(scope)}
                      className={
                        'rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors ' +
                        (active
                          ? 'border-d-danger bg-d-danger-soft text-d-danger-ink'
                          : 'border-d-border bg-d-subtle text-d-muted hover:text-d-text')
                      }
                    >
                      {FORCE_CLEAR_SCOPE_LABELS[scope]}
                    </button>
                  )
                })}
            </div>
            <p className='font-semibold text-d-text'>
              即将强制清除 {forceClearBreakdown.total} 条草稿：
            </p>
            <p className='rounded-xl border border-d-border bg-d-bg px-3 py-2 text-[12px] text-d-muted'>
              含 {forceClearBreakdown.ready} 条待确认、{forceClearBreakdown.needs_password} 条待解锁、
              {forceClearBreakdown.parse_failed} 条解析失败
              {forceClearBreakdown.legacy_ledger > 0
                ? `（其中 ${forceClearBreakdown.legacy_ledger} 条来自历史账本迁入）`
                : ''}
            </p>
            <p className='text-[12px] text-d-danger-ink'>
              不会删除已确认入账的正式账单（bills 表与已确认记录不受影响）。清理后无法恢复，确定继续？
            </p>
          </div>
        )}
      </ConfirmDialog>
    </div>
  )
}
