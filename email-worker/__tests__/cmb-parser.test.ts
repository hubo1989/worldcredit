import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { isCmbStatement, parseCmbStatement } from '../../lib/email-core/cmb'
import { parseRawMessage } from '../../lib/email-core/mime'
import {
  CMB_SINGLE_CARD_SYNTHETIC,
  CMB_MULTI_CARD_SYNTHETIC,
  CMB_MULTI_CARD_ALL_SECTIONS_SYNTHETIC,
  CMB_YEAR_ROLLOVER_SYNTHETIC,
} from './fixtures/cmb-synthetic'

describe('招商银行账单识别与专用解析器 (Phase 3)', () => {
  it('preserves the difference between a missing balance and an explicit zero', () => {
    const balance = '本期应还金额 New Balance\n¥ 18,888.88'
    const missing = parseCmbStatement(CMB_SINGLE_CARD_SYNTHETIC.replaceAll('本期应还金额', '本期余额'))
    expect(missing).toMatchObject({ is_bill: true, card_last4: '6688', card_subtotals: [] })
    expect(missing.bill_amount).toBeUndefined()
    const zero = parseCmbStatement(CMB_SINGLE_CARD_SYNTHETIC.replace(balance, '本期应还金额 New Balance\n¥ 0.00'))
    expect(zero.bill_amount).toBe(0)
  })

  describe('isCmbStatement (识别规则)', () => {
    it('命中发件域 cmbchina.com + 账单主题关键词', () => {
      expect(
        isCmbStatement({
          fromEmail: 'bill@cmbchina.com',
          subject: '尊敬的客户，您的个人消费卡账户08月账单已出',
          text: '正文内容',
        })
      ).toBe(true)

      expect(
        isCmbStatement({
          fromEmail: 'noreply@cmbchina.com',
          subject: '您2026年08月信用卡账单已出',
          text: '正文内容',
        })
      ).toBe(true)

      expect(
        isCmbStatement({
          fromEmail: 'service@cmbchina.com',
          subject: '招商银行信用卡最后还款日提醒',
          text: '正文内容',
        })
      ).toBe(true)
    })

    it('正文中包含招商银行与个人消费卡账户关键词时也能识别（如转发或内联邮件）', () => {
      expect(
        isCmbStatement({
          fromEmail: null,
          subject: 'Fwd: 信用卡账单',
          text: '《招商银行信用卡章程》... 个人消费卡账户08月账单 ... 最后还款日(Payment Due Date)09月13日',
        })
      ).toBe(true)
    })

    it('非招行或营销邮件不命中', () => {
      expect(
        isCmbStatement({
          fromEmail: 'notice@icbc.com.cn',
          subject: '中国工商银行电子对账单',
          text: '工商银行账单内容',
        })
      ).toBe(false)

      expect(
        isCmbStatement({
          fromEmail: 'promo@cmbchina.com',
          subject: '招商银行掌上生活邀您参与天天抽奖',
          text: '抽奖活动详情',
        })
      ).toBe(false)
    })
  })

  describe('parseCmbStatement 单卡合成样本字段提取', () => {
    it('精确提取账户级字段、公式分解与单卡小计', () => {
      const res = parseCmbStatement(CMB_SINGLE_CARD_SYNTHETIC)

      expect(res.is_bill).toBe(true)
      expect(res.email_kind).toBe('statement')
      expect(res.bank_name).toBe('招商银行')
      expect(res.statement_scope).toBe('account_merged')
      expect(res.currency).toBe('CNY')

      // 账户级核心字段
      expect(res.bill_month).toBe('2026-08')
      expect(res.due_date).toBe('2026-09-15')
      expect(res.due_date_status).toBe('exact')
      expect(res.credit_limit).toBe(80000)
      expect(res.bill_amount).toBe(18888.88)
      expect(res.min_payment).toBe(1888.88)

      // 公式分解
      expect(res.formula_breakdown).toEqual({
        previous_balance: 2000,
        previous_payment: 2000,
        new_charges: 18888.88,
        adjustment: 0,
        interest: 0,
      })

      // 单卡分卡小计：单卡小计 = 账户总额
      expect(res.card_last4).toBe('6688')
      expect(res.card_subtotals).toHaveLength(1)
      expect(res.card_subtotals?.[0]).toEqual({
        card_last4: '6688',
        amount: 18888.88,
        currency: 'CNY',
      })
    })
  })

  describe('parseCmbStatement 多卡合成样本分卡小计聚合', () => {
    it('按各卡尾号聚合消费，不反向覆写总额（保留未归卡差额）', () => {
      const res = parseCmbStatement(CMB_MULTI_CARD_SYNTHETIC)

      expect(res.bill_amount).toBe(25000.0)
      expect(res.card_subtotals).toHaveLength(2)

      const card6688 = res.card_subtotals?.find((s) => s.card_last4 === '6688')
      const card7799 = res.card_subtotals?.find((s) => s.card_last4 === '7799')

      expect(card6688?.amount).toBe(15000.0)
      expect(card7799?.amount).toBe(9500.0)

      // 多卡各尾号总和 24,500 与总额 25,000 的差额为 500，总额依然以 bill_amount 为权威真源
      const subtotalsSum = (card6688?.amount ?? 0) + (card7799?.amount ?? 0)
      expect(subtotalsSum).toBe(24500.0)
      expect(res.bill_amount).toBe(25000.0)
    })

    it('多卡含还款/分期/消费全部分段时按尾号代数聚合求和', () => {
      const res = parseCmbStatement(CMB_MULTI_CARD_ALL_SECTIONS_SYNTHETIC)

      expect(res.bill_amount).toBe(20000.0)
      expect(res.card_subtotals).toHaveLength(2)

      const card6688 = res.card_subtotals?.find((s) => s.card_last4 === '6688')
      const card7799 = res.card_subtotals?.find((s) => s.card_last4 === '7799')

      // 6688: 还款 -1,000 + 分期 2,000 + 消费 10,000 = 11,000
      expect(card6688?.amount).toBe(11000.0)
      // 7799: 分期 3,000 + 消费 5,000 = 8,000
      expect(card7799?.amount).toBe(8000.0)

      // 总和 19,000，与总额 20,000 差额 1,000，总额不反向覆写
      const sum = (card6688?.amount ?? 0) + (card7799?.amount ?? 0)
      expect(sum).toBe(19000.0)
      expect(res.bill_amount).toBe(20000.0)
    })
  })

  describe('parseCmbStatement 跨年还款日推导', () => {
    it('12月账单对应次年1月还款，年份顺延 +1', () => {
      const res = parseCmbStatement(CMB_YEAR_ROLLOVER_SYNTHETIC)
      expect(res.bill_month).toBe('2026-12')
      expect(res.due_date).toBe('2027-01-10')
      expect(res.due_date_status).toBe('exact')
    })
  })

  describe('本地真实招行样本开发验证（若存在于 /tmp）', () => {
    const realSamplePath = '/tmp/wc-cmb-sample/cmb-statement-2026-08.txt'
    const hasRealSample = fs.existsSync(realSamplePath)

    it.runIf(hasRealSample)('真实样本字段提取结构验证（不硬编码个人数值）', () => {
      const content = fs.readFileSync(realSamplePath, 'utf8')
      const res = parseCmbStatement(content)

      expect(res.is_bill).toBe(true)
      expect(res.email_kind).toBe('statement')
      expect(res.bank_name).toBe('招商银行')
      expect(res.statement_scope).toBe('account_merged')
      expect(res.currency).toBe('CNY')

      // 结构断言：真实金额/尾号只留在 /tmp 样本，不进仓库
      expect(res.bill_month).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/)
      expect(res.due_date_status).toBe('exact')
      expect(res.due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(res.credit_limit ?? 0).toBeGreaterThan(0)
      expect(res.bill_amount ?? 0).toBeGreaterThan(0)
      expect(res.min_payment ?? 0).toBeGreaterThan(0)
      expect((res.min_payment ?? 0) <= (res.bill_amount ?? 0)).toBe(true)

      const fb = res.formula_breakdown
      if (fb) {
        expect(fb.new_charges).toBeGreaterThan(0)
        expect(fb.adjustment).toBeGreaterThanOrEqual(0)
        expect(fb.interest).toBeGreaterThanOrEqual(0)
      }

      // 分卡小计：尾号恒为 4 位；小计合计为正且不超过账户总额
      expect(res.card_last4).toMatch(/^\d{4}$/)
      const subtotals = res.card_subtotals ?? []
      expect(subtotals.length).toBeGreaterThanOrEqual(1)
      const sum = subtotals.reduce((s, x) => s + x.amount, 0)
      expect(sum).toBeGreaterThan(0)
      expect(sum <= (res.bill_amount ?? 0)).toBe(true)
      expect(subtotals.every((x) => /^\d{4}$/.test(x.card_last4) && x.currency === 'CNY')).toBe(true)
    })
  })

  describe('HTML 表格转 Markdown 后兼容招行解析器', () => {
    it('HTML 表格经过 parseRawMessage 转为 | 分隔后仍可正确提取金额与分卡小计', () => {
      const html = [
        '<p>尊敬的王小明先生，您好！以下是您的个人消费卡账户08月账单</p>',
        '<table>',
        '<tr><td>您2026年08月信用卡账单已出，最后还款日(Payment Due Date)</td><td>09月15日</td></tr>',
        '<tr><td>信用额度 Credit Limit</td><td>&yen; 80,000.00</td></tr>',
        '<tr><td>本期应还金额 New Balance</td><td>&yen; 18,888.88</td></tr>',
        '<tr><td>最低还款额 Min. Payment</td><td>&yen; 1,888.88</td></tr>',
        '</table>',
        '<table>',
        '<tr><th>交易日</th><th>记账日</th><th>交易摘要</th><th>人民币金额</th><th>卡号末四位</th></tr>',
        '<tr><td colspan="5">消费</td></tr>',
        '<tr><td>0720</td><td>0721</td><td>阳光生活超市</td><td>&yen; 15,000.00</td><td>6688</td></tr>',
        '<tr><td>0722</td><td>0723</td><td>餐饮消费</td><td>&yen; 3,888.88</td><td>6688</td></tr>',
        '</table>',
        '<p>上述交易摘要中的商户名称仅供您参考</p>',
      ].join('')

      const rawMsg = new TextEncoder().encode([
        'From: bill@cmbchina.com',
        'Subject: 个人消费卡账户08月账单',
        'Content-Type: text/html; charset="utf-8"',
        '',
        html,
      ].join('\r\n'))

      const parsedRaw = parseRawMessage(rawMsg)
      expect(parsedRaw.text).toContain('信用额度 Credit Limit | ¥ 80,000.00')
      const res = parseCmbStatement(parsedRaw.text)
      expect(res.bill_month).toBe('2026-08')
      expect(res.due_date).toBe('2026-09-15')
      expect(res.due_date_status).toBe('exact')
      expect(res.credit_limit).toBe(80000)
      expect(res.bill_amount).toBe(18888.88)
      expect(res.min_payment).toBe(1888.88)
      expect(res.card_last4).toBe('6688')
      expect(res.card_subtotals).toEqual([{ card_last4: '6688', amount: 18888.88, currency: 'CNY' }])
    })

    it('formulaSectionMatch 不会因字符类 .- | 区间越界吞掉 Interest 后的英文标签与金额', () => {
      const sample = [
        '尊敬的王小明先生，您好！以下是您的个人消费卡账户08月账单',
        '您2026年08月信用卡账单已出，最后还款日(Payment Due Date)09月15日',
        'Balance B/F | Payment | New Charges | Adjustment | Interest',
        '¥ 100.00 | ¥ 50.00',
        'New Balance ¥ 1,000.00 | Min. Payment ¥ 100.00 | Credit Limit ¥ 50,000.00 | Extra ¥ 200.00',
      ].join('\n')

      const res = parseCmbStatement(sample)
      expect(res.formula_breakdown).toBeNull()
    })
  })
})
