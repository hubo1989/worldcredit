'use client'

// app/(mobile)/benefits/page.tsx — 我的权益台账（P1，Task 12）。数据走统一
// getBenefitLedger RPC；余额/状态/文案由 availability + view-model 计算，
// 页面不再自行判断。目录维护入口保留 admin-only。

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { AiSparkleIcon, PlusIcon } from '@/components/icons/WcIcon'
import { ConfirmDialog, Modal, Toast } from '@/components/obsidian/overlays'
import { Button } from '@/components/obsidian/controls'
import {
  getAllMyBenefits,
  autoEnrichCardBenefits,
  createBenefit,
  updateBenefit,
  deleteBenefit,
} from '@/lib/api/benefits'
import { getBenefitLedger, setOpportunityFollowed } from '@/lib/api/opportunities'
import { BenefitLedgerView, type CatalogBenefitCard } from '@/components/opportunities/BenefitLedgerView'
import { BenefitEditDialog, type BenefitProductOption } from '@/components/mobile/BenefitEditDialog'
import { getAllCardsWithProduct } from '@/lib/api/cards'
import { useAuth } from '@/lib/auth'
import type { LedgerRow, OpportunityDto } from '@/lib/opportunities/queries.server'
import type { Benefit } from '@/lib/types'

export default function BenefitsPage() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'

  const [rows, setRows] = useState<LedgerRow[]>([])
  const [catalogBenefits, setCatalogBenefits] = useState<CatalogBenefitCard[]>([])
  const [products, setProducts] = useState<BenefitProductOption[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [collectingAi, setCollectingAi] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editingBenefit, setEditingBenefit] = useState<(Benefit & { definition_id?: string | null }) | null>(null)
  const [toast, setToast] = useState<{ open: boolean; message: string; severity: 'success' | 'info' | 'error' }>({
    open: false,
    message: '',
    severity: 'info',
  })
  const [aiCandidates, setAiCandidates] = useState<string[] | null>(null)
  const [archiveTargetId, setArchiveTargetId] = useState<string | null>(null)
  const [archiving, setArchiving] = useState(false)
  const notify = (message: string, severity: 'success' | 'info' | 'error' = 'info') =>
    setToast({ open: true, message, severity })

  const loadData = useCallback(async () => {
    if (!user) return
    try {
      setLoading(true)
      setLoadError(null)
      // 台账与目录并行；目录行提供账户初始化入口与定义 id
      const [ledger, catalog, cards] = await Promise.all([
        getBenefitLedger({ limit: 100 }),
        getAllMyBenefits(user.id),
        getAllCardsWithProduct(),
      ])
      setRows(ledger.items)
      const accountBenefitIds = new Set(
        (catalog ?? []).flatMap((b) => (b.accounts ?? []).length > 0 ? [b.id] : []),
      )
      setCatalogBenefits(
        (catalog ?? []).map((b) => ({
          id: b.id,
          definition_id: b.definition_id ?? null,
          name: b.name,
          bank_name: b.card_product?.bank_name ?? null,
          card_name: b.card_product?.card_name ?? null,
          hasAccount: accountBenefitIds.has(b.id),
        })),
      )
      const seen = new Set<string>()
      const productOptions: BenefitProductOption[] = []
      for (const card of cards || []) {
        const p = card.card_product
        if (!p || seen.has(p.id)) continue
        seen.add(p.id)
        productOptions.push({ id: p.id, bank_name: p.bank_name, card_name: p.card_name })
      }
      setProducts(productOptions)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [user])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const handleFollowToggle = useCallback(
    async (dto: OpportunityDto) => {
      try {
        await setOpportunityFollowed({
          account_id: dto.account_id,
          followed: !dto.followed,
          expected_revision: null,
        })
        await loadData()
      } catch (err) {
        setToast({ open: true, message: err instanceof Error ? err.message : String(err), severity: 'error' })
      }
    },
    [loadData],
  )

  const handleOpenEntry = useCallback((dto: OpportunityDto) => {
    // 打开银行入口只提示“已打开入口”，不改变关注/领取/使用状态
    if (dto.entry.website_url) {
      window.open(dto.entry.website_url, '_blank', 'noopener')
    }
  }, [])

  const handleAutoCollectAi = async () => {
    if (catalogBenefits.length === 0 && products.length === 0) {
      notify('请先添加至少一张信用卡后再尝试 AI 自动搜集权益。')
      return
    }
    const sample = products[0]
    if (!sample) {
      notify('未检测到关联卡片产品')
      return
    }
    setCollectingAi(true)
    try {
      // Task 13：AI 只产出候选，不写目录；人工复核 + 来源落库后经
      // publishOpportunityVersion 正式发布。
      const preview = await autoEnrichCardBenefits(sample.id, sample.bank_name, sample.card_name)
      if (preview.candidates.length > 0) {
        setAiCandidates(preview.candidates.map((c) => c.name))
      } else {
        notify('未检索到候选。')
      }
    } catch (err) {
      notify('AI 搜集失败: ' + (err instanceof Error ? err.message : String(err)), 'error')
    } finally {
      setCollectingAi(false)
    }
  }

  const handleDeleteBenefit = (id: string) => setArchiveTargetId(id)

  const confirmArchive = async () => {
    if (!archiveTargetId) return
    setArchiving(true)
    try {
      await deleteBenefit(archiveTargetId)
      setArchiveTargetId(null)
      setEditingBenefit(null)
      notify('已归档，历史使用记录已保留', 'success')
      await loadData()
    } catch (err) {
      notify('归档失败: ' + (err instanceof Error ? err.message : String(err)), 'error')
    } finally {
      setArchiving(false)
    }
  }

  return (
    <div className='obsidian-dashboard min-h-dvh bg-d-bg px-5 pb-24 pt-4 text-d-text'>
      {/* 标题块给 12rem 基准宽：放不下时操作胶囊整组换行，而不是把标题挤成一列 */}
      <div className='mb-4 flex flex-wrap items-start justify-between gap-x-2.5 gap-y-3'>
        <div className='min-w-0 flex-[1_1_12rem]'>
          <p className='whitespace-nowrap text-[20px] font-bold leading-7 tracking-[-0.01em] text-d-text'>我的权益</p>
          <p className='mt-0.5 text-[12px] leading-4 text-d-muted'>
            个人台账：余额、使用历史与核对状态
          </p>
        </div>
        <div className='flex shrink-0 flex-wrap gap-2'>
          <Link
            href='/recommend'
            className='wc-press flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-d-gold/50 bg-d-gold-soft px-3.5 text-[12px] font-semibold text-d-gold'
          >
            消费前选卡
          </Link>
          <Link
            href='/benefits/calendar'
            className='wc-press flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-d-border px-3.5 text-[12px] font-semibold text-d-muted hover:text-d-text'
          >
            日历 / 提醒
          </Link>
          <Link
            href='/benefits/tasks'
            className='wc-press flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-d-border px-3.5 text-[12px] font-semibold text-d-muted hover:text-d-text'
          >
            任务 / 到账
          </Link>
        </div>
        {isAdmin && (
          <div className='flex shrink-0 gap-2'>
            <button
              type='button'
              disabled={collectingAi}
              onClick={handleAutoCollectAi}
              className='wc-press flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full bg-d-accent px-3.5 text-[12px] font-semibold text-white disabled:opacity-60'
            >
              <AiSparkleIcon size={14} />
              {collectingAi ? 'AI 搜集中...' : 'AI 搜集权益'}
            </button>
            <button
              type='button'
              onClick={() => {
                setEditingBenefit(null)
                setEditOpen(true)
              }}
              className='wc-press flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-d-accent px-3.5 text-[12px] font-semibold text-d-accent-light'
            >
              <PlusIcon size={14} />
              手动添加
            </button>
          </div>
        )}
      </div>

      {isAdmin && editingBenefit && (
        <div className='mb-3 flex gap-2 text-[12px] font-semibold'>
          <button type='button' onClick={() => setEditOpen(true)} className='text-d-accent-light'>
            编辑「{editingBenefit.name}」
          </button>
          <button
            type='button'
            onClick={() => void handleDeleteBenefit(editingBenefit.id)}
            className='text-d-danger-ink'
          >
            归档
          </button>
        </div>
      )}

      <BenefitLedgerView
        rows={rows}
        catalogBenefits={catalogBenefits}
        loading={loading}
        error={loadError}
        onReload={() => void loadData()}
        onFollowToggle={(dto) => void handleFollowToggle(dto)}
        onOpenEntry={handleOpenEntry}
      />

      {isAdmin && (
        <BenefitEditDialog
          open={editOpen}
          cardProductId={editingBenefit?.card_product_id || ''}
          products={products}
          benefit={editingBenefit}
          onClose={() => setEditOpen(false)}
          onSaved={() => void loadData()}
          onSave={async (data) => {
            if (editingBenefit) {
              await updateBenefit(editingBenefit.id, data)
            } else {
              await createBenefit(data)
            }
          }}
        />
      )}

      <Modal
        open={aiCandidates !== null}
        onClose={() => setAiCandidates(null)}
        title={`已检索到 ${aiCandidates?.length ?? 0} 项候选`}
        footer={<Button onClick={() => setAiCandidates(null)}>知道了</Button>}
      >
        <p className='text-[13px] leading-5 text-d-muted'>候选尚未写入目录，请在管理端逐项复核来源后发布。</p>
        <ul className='mt-3 flex flex-col gap-1.5'>
          {(aiCandidates ?? []).map((name, i) => (
            <li key={`${name}-${i}`} className='rounded-xl bg-d-subtle px-3 py-2 text-[13px] font-semibold leading-5'>
              {name}
            </li>
          ))}
        </ul>
      </Modal>

      <ConfirmDialog
        open={archiveTargetId !== null}
        title='归档这项权益？'
        onClose={archiving ? () => {} : () => setArchiveTargetId(null)}
        actions={
          <>
            <Button variant='ghost' disabled={archiving} onClick={() => setArchiveTargetId(null)}>取消</Button>
            <Button variant='danger' loading={archiving} onClick={() => void confirmArchive()}>归档</Button>
          </>
        }
      >
        <p className='text-[13px] leading-5 text-d-muted'>归档后不再出现在台账中，历史使用记录会保留。</p>
      </ConfirmDialog>

      <Toast
        open={toast.open}
        message={toast.message}
        severity={toast.severity}
        onClose={() => setToast((t) => ({ ...t, open: false }))}
      />
    </div>
  )
}
