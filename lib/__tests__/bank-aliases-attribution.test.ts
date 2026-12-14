import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createOpportunityDb, type SqliteD1, autoVerifyTestUsers } from './helpers/sqlite-d1'
import {
  extractSenderDomain,
  inferBankFromSenderEmail,
  matchesBankNames,
  resolveEffectiveBankNames,
} from '../email-core/bank-aliases'
import { resolveBillAttribution } from '../email-core/bills'
import { ingestStatementEmail } from '../email-core/ingest'
import { parseRawMessage } from '../email-core/mime'
import type { BillParseResult } from '../email-core/types'

const USER_ID = '11111111-1111-1111-1111-111111111111'

const baseBill = (overrides: Partial<BillParseResult> = {}): BillParseResult => ({
  is_bill: true,
  email_kind: 'statement',
  confidence: 0.96,
  bill_month: '2026-11',
  bill_amount: 3200,
  min_payment: 320,
  due_date: '2026-12-05',
  due_date_status: 'exact',
  statement_date: '2026-11-15',
  currency: 'CNY',
  ...overrides,
})

describe('bank-aliases & sender domain mapping', () => {
  it('提取发件人域名并支持子域名匹配与长域名优先', () => {
    expect(extractSenderDomain('招商银行信用卡 <ccsvc@message.cmbchina.com>')).toBe('message.cmbchina.com')
    expect(inferBankFromSenderEmail('招商银行信用卡 <ccsvc@message.cmbchina.com>')).toMatchObject({
      canonicalKey: 'cmb',
      bankName: '招商银行',
      domain: 'cmbchina.com',
    })
    expect(inferBankFromSenderEmail('alerts@citibank.com.hk')).toMatchObject({
      canonicalKey: 'citi_hk',
      bankName: 'Citibank HK',
      domain: 'citibank.com.hk',
    })
    expect(inferBankFromSenderEmail('alerts@hsbc.com.hk')).toMatchObject({
      canonicalKey: 'hsbc_hk',
      bankName: '汇丰香港',
      domain: 'hsbc.com.hk',
    })
    expect(inferBankFromSenderEmail('statement@aexp.com')).toMatchObject({
      canonicalKey: 'amex',
      bankName: 'American Express',
    })
    expect(inferBankFromSenderEmail('no-reply@bochk.com')).toMatchObject({
      canonicalKey: 'bochk',
      bankName: '中银香港',
    })
  })

  it('支持中英文别名、缩写与常见后缀归一化匹配', () => {
    expect(matchesBankNames(['招商银行'], '招行')).toBe(true)
    expect(matchesBankNames(['招商银行'], '招商银行信用卡中心')).toBe(true)
    expect(matchesBankNames(['招商银行'], 'CMB')).toBe(true)
    expect(matchesBankNames(['American Express'], 'Amex')).toBe(true)
    expect(matchesBankNames(['中银香港'], 'BOCHK')).toBe(true)
    expect(matchesBankNames(['Chase'], 'Chase Bank')).toBe(true)
    expect(matchesBankNames(['中国工商银行股份有限公司'], '工行')).toBe(true)
  })

  it('严格保持跨司法辖区银行隔离（CN vs HK vs US）', () => {
    expect(matchesBankNames(['Citibank'], 'Citibank HK')).toBe(false)
    expect(matchesBankNames(['Citibank HK'], 'Citibank')).toBe(false)
    expect(matchesBankNames(['汇丰中国'], '汇丰香港')).toBe(false)
    expect(matchesBankNames(['汇丰香港'], '汇丰中国')).toBe(false)
    expect(matchesBankNames(['中国银行'], '中银香港')).toBe(false)

    // 模型给出通用父名 "HSBC" 时，发件域名 @hsbc.com.hk 细化为汇丰香港
    expect(resolveEffectiveBankNames('HSBC', 'statement@hsbc.com.hk')).toEqual(['汇丰香港'])
    expect(resolveEffectiveBankNames(null, 'statement@chase.com')).toEqual(['Chase'])
  })
})

describe('resolveBillAttribution & no-last4 auto-commit', () => {
  let sqlite: SqliteD1
  let db: D1Database

  beforeEach(() => {
    sqlite = createOpportunityDb()
    autoVerifyTestUsers(sqlite);
    db = sqlite as unknown as D1Database
    sqlite.exec(`
      INSERT INTO users (id, email, name, role, password_hash) VALUES ('${USER_ID}', 'owner@example.com', 'Owner', 'admin', 'hash');
      INSERT INTO card_holders (id, name, created_by, auth_user_id, managed_by) VALUES
        ('h1', '张三', '${USER_ID}', '${USER_ID}', '${USER_ID}'),
        ('h2', '李四', '${USER_ID}', NULL, '${USER_ID}');
      INSERT INTO banks (id, name, short_name) VALUES
        ('bank-cmb', '招商银行', '招行'),
        ('bank-hsbc-hk', '汇丰香港', 'HSBC HK'),
        ('bank-hsbc-cn', '汇丰中国', 'HSBC CN'),
        ('bank-citi-us', 'Citibank', 'Citi'),
        ('bank-citi-hk', 'Citibank HK', 'Citi HK');
      INSERT INTO card_products (id, country, bank_id, bank_name, card_name, currency) VALUES
        ('p-cmb', 'CN', 'bank-cmb', '招商银行', '招行经典白', 'CNY'),
        ('p-hsbc-hk', 'HK', 'bank-hsbc-hk', '汇丰香港', 'HSBC HK Pulse', 'HKD'),
        ('p-hsbc-cn', 'CN', 'bank-hsbc-cn', '汇丰中国', '汇丰中国信用卡', 'CNY'),
        ('p-citi-us', 'US', 'bank-citi-us', 'Citibank', 'Citi Custom Cash', 'USD'),
        ('p-citi-hk', 'HK', 'bank-citi-hk', 'Citibank HK', 'Citi Cash Back HK', 'HKD');
      INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, billing_day, status, card_type) VALUES
        ('c-cmb-1', 'h1', 'p-cmb', '1111', 5, 'active', 'credit'),
        ('c-hsbc-hk', 'h1', 'p-hsbc-hk', '2222', 10, 'active', 'credit'),
        ('c-hsbc-cn', 'h1', 'p-hsbc-cn', '2222', 10, 'active', 'credit'),
        ('c-citi-us', 'h1', 'p-citi-us', '3333', 15, 'active', 'credit'),
        ('c-citi-hk', 'h1', 'p-citi-hk', '3333', 15, 'active', 'credit');
    `)
  })

  afterEach(() => {
    sqlite.close()
  })

  it('通过银行别名（CMB / 招行）与 banks.short_name 匹配已有卡', async () => {
    const res = await resolveBillAttribution(db, {
      userId: USER_ID,
      statement: baseBill({ bank_name: 'CMB', card_last4: '1111', currency: 'CNY' }),
      headerName: '张三',
    })
    expect(res).toMatchObject({
      cardId: 'c-cmb-1',
      holderId: 'h1',
      trusted: true,
    })
    expect(res.matchedWithoutLast4).toBeUndefined()
  })

  it('模型未给出银行名时通过 fromEmail 域名推断银行并隔离跨区同名银行', async () => {
    const hkRes = await resolveBillAttribution(db, {
      userId: USER_ID,
      statement: baseBill({ bank_name: 'HSBC', card_last4: '2222', currency: 'HKD' }),
      fromEmail: 'eStatement <alerts@hsbc.com.hk>',
      headerName: '张三',
    })
    expect(hkRes.cardId).toBe('c-hsbc-hk')

    // 即使尾号相同，汇丰中国与汇丰香港不得跨区误匹配
    const cnRes = await resolveBillAttribution(db, {
      userId: USER_ID,
      statement: baseBill({ bank_name: undefined, card_last4: '2222', currency: 'CNY' }),
      fromEmail: 'eStatement <alerts@hsbc.com.cn>',
      headerName: '张三',
    })
    expect(cnRes.cardId).toBe('c-hsbc-cn')

    // Citibank vs Citibank HK 同尾号不跨区串卡
    const citiHk = await resolveBillAttribution(db, {
      userId: USER_ID,
      statement: baseBill({ bank_name: 'Citibank', card_last4: '3333', currency: 'HKD' }),
      fromEmail: 'alerts@citibank.com.hk',
      headerName: '张三',
    })
    expect(citiHk.cardId).toBe('c-citi-hk')
  })

  it('无卡尾号但「银行+持卡人+币种」唯一活跃卡且高置信度时允许自动入账并落标', async () => {
    const raw = new TextEncoder().encode([
      'From: ccsvc@message.cmbchina.com',
      'To: 张三 <zhangsan@example.com>',
      'Subject: 招商银行信用卡2026年11月账单',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      '尊敬的张三先生：本期应还 3200.00，还款日 2026-12-05',
    ].join('\r\n'))

    const result = await ingestStatementEmail({
      db,
      userId: USER_ID,
      deliveryId: 'deliv-nolast4-unique',
      top: parseRawMessage(raw),
      parseText: async () => ({
        is_bill: true,
        email_kind: 'statement',
        statements: [baseBill({ bank_name: '招商银行信用卡中心', card_last4: null, currency: 'CNY' })],
      }),
    })

    expect(result.billIds).toHaveLength(1)
    expect(result.draftIds).toEqual([])
    const row = sqlite.raw
      .prepare('SELECT card_id, bill_amount, auto_matched_without_last4 FROM bills WHERE id = ?')
      .get(result.billIds[0]) as { card_id: string; bill_amount: number; auto_matched_without_last4: number }
    expect(row).toEqual({
      card_id: 'c-cmb-1',
      bill_amount: 3200,
      auto_matched_without_last4: 1,
    })
  })

  it('无卡尾号且同一银行+持卡人+币种存在多张活跃卡时严禁自动入账，仍落草稿箱', async () => {
    sqlite.exec(`
      INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, billing_day, status, card_type)
      VALUES ('c-cmb-2', 'h1', 'p-cmb', '9999', 8, 'active', 'credit');
    `)

    const raw = new TextEncoder().encode([
      'From: ccsvc@message.cmbchina.com',
      'To: 张三 <zhangsan@example.com>',
      'Subject: 招商银行信用卡账单',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      '本期应还 3200.00',
    ].join('\r\n'))

    const result = await ingestStatementEmail({
      db,
      userId: USER_ID,
      deliveryId: 'deliv-nolast4-multi',
      top: parseRawMessage(raw),
      parseText: async () => ({
        is_bill: true,
        email_kind: 'statement',
        statements: [baseBill({ bank_name: '招行', card_last4: null, currency: 'CNY' })],
      }),
    })

    expect(result.billIds).toEqual([])
    expect(result.draftIds).toHaveLength(1)
  })

  it('无卡尾号且无持卡人证据但多名持卡人各有同银行同币种卡时判冲突并落草稿箱', async () => {
    sqlite.exec(`
      INSERT INTO credit_cards (id, holder_id, card_product_id, card_number_last4, billing_day, status, card_type)
      VALUES ('c-cmb-h2', 'h2', 'p-cmb', '8888', 5, 'active', 'credit');
    `)

    const res = await resolveBillAttribution(db, {
      userId: USER_ID,
      statement: baseBill({ bank_name: '招行', card_last4: null, currency: 'CNY' }),
      fromEmail: 'ccsvc@message.cmbchina.com',
      defaultHolderId: 'h1',
    })
    expect(res.source).toBe('conflict')
    expect(res.cardId).toBeNull()
    expect(res.trusted).toBe(false)
  })

  it('无卡尾号但为合并账户（唯一账户含多张成员卡）时折叠为唯一目标并自动入账', async () => {
    sqlite.exec(`
      INSERT INTO credit_accounts (id, holder_id, bank_id, bank_name, currency, statement_mode, primary_card_id, status)
      VALUES ('acc-cmb', 'h1', 'bank-cmb', '招商银行', 'CNY', 'merged', 'c-cmb-1', 'active');
      UPDATE credit_cards SET account_id = 'acc-cmb' WHERE id = 'c-cmb-1';
      INSERT INTO credit_cards (id, holder_id, account_id, card_product_id, card_number_last4, billing_day, status, card_type)
      VALUES ('c-cmb-sub', 'h1', 'acc-cmb', 'p-cmb', '7777', 5, 'active', 'credit');
    `)

    const res = await resolveBillAttribution(db, {
      userId: USER_ID,
      statement: baseBill({ bank_name: 'CMB', card_last4: null, currency: 'CNY' }),
      fromEmail: 'ccsvc@cmbchina.com',
      headerName: '张三',
    })
    expect(res).toMatchObject({
      cardId: 'c-cmb-1',
      accountId: 'acc-cmb',
      trusted: true,
      matchedWithoutLast4: true,
    })
  })
})
