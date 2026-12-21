// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { validateDraftFields, mergeDraftPayload } from '@/components/mobile/BillDraftEditForm'
import type { BillImportDraftOmnibus } from '@/components/mobile/omnibusApi'

describe('BillDraftEditForm 截图五要素校验 (HUBO-66)', () => {
  it('截图草稿仅有账单金额与账单日（无还款日、无月份）时校验通过且自动补全月份', () => {
    const errors = validateDraftFields(
      {
        bill_amount: '3250.5',
        min_payment: '',
        bill_month: '',
        due_date: '',
        statement_date: '2026-12-15',
        currency: 'CNY',
      },
      { isScreenshot: true },
    )
    expect(errors).toEqual({})

    const mockDraft = {
      id: 'd-img-1',
      created_by: 'u1',
      card_id: 'c1',
      source_type: 'image',
      raw_text: null,
      file_ref: 'att-1',
      parsed_payload: {
        bank_name: '招商银行',
        card_last4: '8848',
        holder_hint: '张三',
      },
      status: 'draft',
      confidence: 0.9,
      created_at: '2026-12-21T00:00:00Z',
      confirmed_at: null,
    } as unknown as BillImportDraftOmnibus

    const merged = mergeDraftPayload(mockDraft, {
      bill_amount: '3250.5',
      min_payment: '',
      bill_month: '',
      due_date: '',
      statement_date: '2026-12-15',
      currency: 'CNY',
    })
    expect(merged.bill_month).toBe('2026-12')
    expect(merged.statement_date).toBe('2026-12-15')
    expect(merged.bill_amount).toBe(3250.5)
  })

  it('非截图草稿正数账单缺还款日仍报必填错误', () => {
    const errors = validateDraftFields(
      {
        bill_amount: '3250.5',
        min_payment: '',
        bill_month: '2026-12',
        due_date: '',
        statement_date: '2026-12-15',
        currency: 'CNY',
      },
      { isScreenshot: false },
    )
    expect(errors.due_date).toBeTruthy()
  })
})
