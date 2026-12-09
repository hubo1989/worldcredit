// evals/email-bills/golden-dataset.ts
// 脱敏黄金评测集（Golden Eval Set）：100% 合成数据，严禁包含任何真实个人敏感信息。

export type EvalSampleFormat = 'raw_mime_html' | 'plain_text' | 'html_table'

export interface EvalExpectedBill {
  bankName: string
  currency: string
  billAmount: number
  billMonth: string
  dueDate: string | null
  cardLast4: string | null
  /** 期望匹配的卡片 ID（用于卡片匹配准确率），若为多币种则对应各币种卡片 */
  expectedCardId: string
  /** 是否期望自动入账（而非进草稿箱） */
  expectAutoCommit: boolean
}

export interface EvalSample {
  id: string
  bankKey: string
  format: EvalSampleFormat
  /** 样本类别：formal_statement / zero_bill / dual_currency / template_drift / autopay_scheduled / payment_reminder / noise */
  category:
    | 'formal_statement'
    | 'zero_bill'
    | 'dual_currency'
    | 'template_drift'
    | 'autopay_scheduled'
    | 'payment_reminder'
    | 'noise'
  /** 期望是否命中确定性解析器（template_drift / non-bill 应为 false 或触发回退） */
  expectDeterministicHit: boolean
  /** 期望是否触发回退 LLM */
  expectFallbackToLlm: boolean
  from: string
  to: string
  subject: string
  date: string
  /** 若提供 rawMime，则走 parseRawMessage；否则直接使用 text */
  rawMime?: string
  text?: string
  /** 若该样本需要回退 LLM（或非确定性噪声判别），离线评测时提供的 mock LLM JSON 响应 */
  offlineLlmResponse?: Record<string, unknown>
  /** 期望账单列表；空数组表示期望判别为非账单（is_bill=false） */
  expectedBills: EvalExpectedBill[]
}

function wrapHtmlMime(opts: {
  from: string
  to: string
  subject: string
  date: string
  plainPlaceholder?: string
  htmlBody: string
}): string {
  const boundary = '----=_EvalBoundary_001'
  return [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Date: ${opts.date}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    opts.plainPlaceholder ?? '请使用支持 HTML 的邮件客户端查看您的电子账单。',
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    opts.htmlBody,
    '',
    `--${boundary}--`,
  ].join('\r\n')
}

export const GOLDEN_EVAL_DATASET: EvalSample[] = [
  // 1. 招商银行 - HTML 表格 MIME（text/plain 为占位提示）
  {
    id: 'cmb-html-single-01',
    bankKey: 'cmb',
    format: 'raw_mime_html',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: '招商银行信用卡 <ccsvc@message.cmbchina.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '招商银行信用卡2026年08月账单已出',
    date: 'Tue, 18 Aug 2026 08:00:00 +0800',
    rawMime: wrapHtmlMime({
      from: '招商银行信用卡 <ccsvc@message.cmbchina.com>',
      to: '王小明 <wangxiaoming@example.test>',
      subject: '招商银行信用卡2026年08月账单已出',
      date: 'Tue, 18 Aug 2026 08:00:00 +0800',
      htmlBody: `<html><body>
        <p>尊敬的王小明先生，您好！以下是您的个人消费卡账户08月账单</p>
        <p>您2026年08月信用卡账单已出，最后还款日(Payment Due Date)09月15日</p>
        <table>
          <tr><th>信用额度 Credit Limit</th><td>¥ 80,000.00</td></tr>
          <tr><th>本期应还金额 New Balance</th><td>¥ 12,345.67</td></tr>
          <tr><th>最低还款额 Min. Payment</th><td>¥ 1,234.57</td></tr>
        </table>
        <table>
          <tr><th>交易日</th><th>记账日</th><th>交易摘要</th><th>人民币金额</th><th>卡号末四位</th></tr>
          <tr><td>0810</td><td>0811</td><td>阳光百货</td><td>¥ 12,345.67</td><td>6688</td></tr>
        </table>
        <p>上述交易摘要中的商户名称仅供您参考</p>
      </body></html>`,
    }),
    expectedBills: [
      {
        bankName: '招商银行',
        currency: 'CNY',
        billAmount: 12345.67,
        billMonth: '2026-08',
        dueDate: '2026-09-15',
        cardLast4: '6688',
        expectedCardId: 'card_cmb_6688',
        expectAutoCommit: true,
      },
    ],
  },

  // 2. 工商银行 - HTML 表格双币种（CNY + USD，多币种进草稿箱核对）
  {
    id: 'icbc-html-dual-02',
    bankKey: 'icbc',
    format: 'raw_mime_html',
    category: 'dual_currency',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: '中国工商银行 <webmaster@icbc.com.cn>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '中国工商银行牡丹信用卡电子对账单（2026年08月）',
    date: 'Wed, 02 Sep 2026 09:00:00 +0800',
    rawMime: wrapHtmlMime({
      from: '中国工商银行 <webmaster@icbc.com.cn>',
      to: '王小明 <wangxiaoming@example.test>',
      subject: '中国工商银行牡丹信用卡电子对账单（2026年08月）',
      date: 'Wed, 02 Sep 2026 09:00:00 +0800',
      htmlBody: `<html><body>
        <p>尊敬的王小明先生，您好！中国工商银行2026年08月信用卡对账单已生成。</p>
        <p>卡号尾号：1001 账单日：2026年08月31日 到期还款日：2026年09月25日 信用额度：50,000.00</p>
        <table>
          <tr><th>币种</th><th>本期应还款额</th><th>最低还款额</th></tr>
          <tr><td>人民币(RMB)</td><td>¥ 6,800.50</td><td>¥ 680.05</td></tr>
          <tr><td>美元(USD)</td><td>$ 210.00</td><td>$ 21.00</td></tr>
        </table>
      </body></html>`,
    }),
    expectedBills: [
      {
        bankName: '工商银行',
        currency: 'CNY',
        billAmount: 6800.5,
        billMonth: '2026-08',
        dueDate: '2026-09-25',
        cardLast4: '1001',
        expectedCardId: 'card_icbc_cny_1001',
        expectAutoCommit: false,
      },
      {
        bankName: '工商银行',
        currency: 'USD',
        billAmount: 210.0,
        billMonth: '2026-08',
        dueDate: '2026-09-25',
        cardLast4: '1001',
        expectedCardId: 'card_icbc_usd_1001',
        expectAutoCommit: false,
      },
    ],
  },

  // 3. 农业银行 - 纯文本账单
  {
    id: 'abc-plain-03',
    bankKey: 'abc',
    format: 'plain_text',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: '中国农业银行 <e-statement@abchina.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '中国农业银行金穗信用卡2026年08月电子账单',
    date: 'Mon, 24 Aug 2026 10:00:00 +0800',
    text: `尊敬的王小明先生：
您的中国农业银行金穗信用卡2026年08月电子对账单如下：
卡号尾号：2002
账单日：2026-08-22
到期还款日：2026-09-16
信用额度：RMB 60,000.00
本期应还款额：RMB 4,520.30
最低还款额：RMB 452.03`,
    expectedBills: [
      {
        bankName: '农业银行',
        currency: 'CNY',
        billAmount: 4520.3,
        billMonth: '2026-08',
        dueDate: '2026-09-16',
        cardLast4: '2002',
        expectedCardId: 'card_abc_2002',
        expectAutoCommit: true,
      },
    ],
  },

  // 4. 中国银行 - HTML 表格账单
  {
    id: 'boc-html-04',
    bankKey: 'boc',
    format: 'raw_mime_html',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: '中国银行信用卡 <statement@boc.cn>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '中国银行信用卡电子账单 2026年08月',
    date: 'Tue, 25 Aug 2026 09:30:00 +0800',
    rawMime: wrapHtmlMime({
      from: '中国银行信用卡 <statement@boc.cn>',
      to: '王小明 <wangxiaoming@example.test>',
      subject: '中国银行信用卡电子账单 2026年08月',
      date: 'Tue, 25 Aug 2026 09:30:00 +0800',
      htmlBody: `<html><body>
        <p>尊敬的王小明先生，中国银行长城信用卡2026年08月电子对账单已出：</p>
        <table>
          <tr><th>卡号末四位</th><td>3003</td></tr>
          <tr><th>账单日</th><td>2026/08/24</td></tr>
          <tr><th>到期还款日</th><td>2026/09/14</td></tr>
          <tr><th>信用额度</th><td>¥ 40,000.00</td></tr>
          <tr><th>本期应还款额</th><td>¥ 3,180.00</td></tr>
          <tr><th>最低还款额</th><td>¥ 318.00</td></tr>
        </table>
      </body></html>`,
    }),
    expectedBills: [
      {
        bankName: '中国银行',
        currency: 'CNY',
        billAmount: 3180,
        billMonth: '2026-08',
        dueDate: '2026-09-14',
        cardLast4: '3003',
        expectedCardId: 'card_boc_3003',
        expectAutoCommit: true,
      },
    ],
  },

  // 5. 建设银行 - 零账单（bill_amount = 0）
  {
    id: 'ccb-zero-05',
    bankKey: 'ccb',
    format: 'plain_text',
    category: 'zero_bill',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: '中国建设银行 <service@ccb.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '中国建设银行龙卡信用卡2026年08月电子账单',
    date: 'Wed, 19 Aug 2026 08:30:00 +0800',
    text: `尊敬的王小明先生：
您2026年08月龙卡信用卡电子账单已生成：
卡号尾号：4004
账单日：2026-08-18
到期还款日：2026-09-07
信用额度：50,000.00
本期应还款额：¥ 0.00
最低还款额：¥ 0.00`,
    expectedBills: [
      {
        bankName: '建设银行',
        currency: 'CNY',
        billAmount: 0,
        billMonth: '2026-08',
        dueDate: '2026-09-07',
        cardLast4: '4004',
        expectedCardId: 'card_ccb_4004',
        expectAutoCommit: true,
      },
    ],
  },

  // 6. 交通银行 - HTML 表格账单
  {
    id: 'bocom-html-06',
    bankKey: 'bocom',
    format: 'raw_mime_html',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: '交通银行信用卡 <creditcard@bankcomm.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '交通银行太平洋信用卡2026年08月电子账单',
    date: 'Thu, 20 Aug 2026 09:00:00 +0800',
    rawMime: wrapHtmlMime({
      from: '交通银行信用卡 <creditcard@bankcomm.com>',
      to: '王小明 <wangxiaoming@example.test>',
      subject: '交通银行太平洋信用卡2026年08月电子账单',
      date: 'Thu, 20 Aug 2026 09:00:00 +0800',
      htmlBody: `<html><body>
        <p>尊敬的王小明先生：交通银行太平洋信用卡2026年08月电子账单</p>
        <table>
          <tr><th>卡号尾号</th><td>5005</td></tr>
          <tr><th>账单日</th><td>2026-08-20</td></tr>
          <tr><th>到期还款日</th><td>2026-09-14</td></tr>
          <tr><th>信用额度</th><td>¥ 35,000.00</td></tr>
          <tr><th>本期应还款额</th><td>¥ 2,460.80</td></tr>
          <tr><th>最低还款额</th><td>¥ 246.08</td></tr>
        </table>
      </body></html>`,
    }),
    expectedBills: [
      {
        bankName: '交通银行',
        currency: 'CNY',
        billAmount: 2460.8,
        billMonth: '2026-08',
        dueDate: '2026-09-14',
        cardLast4: '5005',
        expectedCardId: 'card_bocom_5005',
        expectAutoCommit: true,
      },
    ],
  },

  // 7. 邮储银行 - 纯文本账单（含明确账单日）
  {
    id: 'psbc-plain-07',
    bankKey: 'psbc',
    format: 'plain_text',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: '中国邮政储蓄银行 <creditcard@psbc.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '中国邮政储蓄银行信用卡2026年08月电子账单',
    date: 'Fri, 21 Aug 2026 09:00:00 +0800',
    text: `尊敬的王小明先生：
中国邮政储蓄银行2026年08月信用卡电子账单如下：
信用卡尾号：6006
账单日：2026年08月21日
最后还款日：2026年09月10日
信用额度：RMB 30,000.00
本期应还款额：RMB 1,980.00
最低还款额：RMB 198.00`,
    expectedBills: [
      {
        bankName: '邮储银行',
        currency: 'CNY',
        billAmount: 1980,
        billMonth: '2026-08',
        dueDate: '2026-09-10',
        cardLast4: '6006',
        expectedCardId: 'card_psbc_6006',
        expectAutoCommit: true,
      },
    ],
  },

  // 8. Chase - 英文月结单（USD）
  {
    id: 'chase-us-08',
    bankKey: 'chase',
    format: 'plain_text',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: 'Chase <no.reply.alerts@chase.com>',
    to: 'Alex Chen <alex.chen@example.test>',
    subject: 'Your Chase credit card statement is ready',
    date: 'Thu, 20 Aug 2026 07:00:00 -0400',
    text: `Your Sapphire Preferred statement is ready.
Account ending in: 7007
Statement date: 08/19/2026
Payment due date: 09/16/2026
New balance: $1,245.50
Minimum payment due: $40.00
Credit access line: $15,000.00`,
    expectedBills: [
      {
        bankName: 'Chase',
        currency: 'USD',
        billAmount: 1245.5,
        billMonth: '2026-08',
        dueDate: '2026-09-16',
        cardLast4: '7007',
        expectedCardId: 'card_chase_7007',
        expectAutoCommit: true,
      },
    ],
  },

  // 9. American Express - 5 位尾号（81005）英文月结单
  {
    id: 'amex-us-09',
    bankKey: 'amex',
    format: 'plain_text',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: 'American Express <AmericanExpress@welcome.aexp.com>',
    to: 'Alex Chen <alex.chen@example.test>',
    subject: 'Your American Express Statement is Ready',
    date: 'Fri, 21 Aug 2026 08:00:00 -0400',
    text: `Dear Alex Chen,
Your American Express Gold Card monthly statement is ready.
Account Ending: 81005
Closing Date: Aug 20, 2026
Payment Due Date: Sep 14, 2026
New Balance: $860.25
Minimum Payment Due: $35.00`,
    expectedBills: [
      {
        bankName: 'American Express',
        currency: 'USD',
        billAmount: 860.25,
        billMonth: '2026-08',
        dueDate: '2026-09-14',
        cardLast4: '81005',
        expectedCardId: 'card_amex_81005',
        expectAutoCommit: true,
      },
    ],
  },

  // 10. HSBC HK - 港式电子月结单（HKD）
  {
    id: 'hsbc-hk-10',
    bankKey: 'hsbc_hk',
    format: 'plain_text',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: 'HSBC Hong Kong <estatements@hsbc.com.hk>',
    to: 'Alex Chen <alex.chen@example.test>',
    subject: 'Your HSBC Credit Card eStatement is ready',
    date: 'Sat, 22 Aug 2026 09:00:00 +0800',
    text: `HSBC Hong Kong Credit Card eStatement
Card Number ending in 8008
Statement Date: 21 Aug 2026
Payment Due Date: 15 Sep 2026
Statement Balance: HK$ 7,650.00
Minimum Payment Due: HK$ 382.50
Credit Limit: HK$ 100,000.00`,
    expectedBills: [
      {
        bankName: '汇丰香港',
        currency: 'HKD',
        billAmount: 7650,
        billMonth: '2026-08',
        dueDate: '2026-09-15',
        cardLast4: '8008',
        expectedCardId: 'card_hsbchk_8008',
        expectAutoCommit: true,
      },
    ],
  },

  // 11. Citibank HK - 港式电子月结单（HKD）
  {
    id: 'citi-hk-11',
    bankKey: 'citi_hk',
    format: 'plain_text',
    category: 'formal_statement',
    expectDeterministicHit: true,
    expectFallbackToLlm: false,
    from: 'Citibank Hong Kong <estatement@citibank.com.hk>',
    to: 'Alex Chen <alex.chen@example.test>',
    subject: 'Your Citibank Credit Card Monthly Statement',
    date: 'Sun, 23 Aug 2026 09:00:00 +0800',
    text: `Citibank HK Credit Card e-Statement
Card ending in 9009
Statement Date: 22/08/2026
Payment Due Date: 18/09/2026
New Balance: HK$ 4,320.40
Minimum Payment: HK$ 216.00
Credit Limit: HK$ 80,000.00`,
    expectedBills: [
      {
        bankName: 'Citibank HK',
        currency: 'HKD',
        billAmount: 4320.4,
        billMonth: '2026-08',
        dueDate: '2026-09-18',
        cardLast4: '9009',
        expectedCardId: 'card_citihk_9009',
        expectAutoCommit: true,
      },
    ],
  },

  // 12. 模板变动回退 LLM 样本（招行某期模板改版：缺失最后还款日，确定性解析器触发回退 LLM）
  {
    id: 'cmb-template-drift-fallback-12',
    bankKey: 'cmb',
    format: 'plain_text',
    category: 'template_drift',
    expectDeterministicHit: true,
    expectFallbackToLlm: true,
    from: '招商银行信用卡 <ccsvc@message.cmbchina.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '您2026年08月信用卡账单已出',
    date: 'Tue, 18 Aug 2026 08:00:00 +0800',
    text: `尊敬的王小明先生，您的个人消费卡账户08月账单已出
2026年08月账单详情：
本期应还金额 New Balance ¥ 5,200.00
最低还款额 Min. Payment ¥ 520.00
还款日已调整至下月 15 日（9月15日截止）
卡号末四位 6688`,
    offlineLlmResponse: {
      is_bill: true,
      email_kind: 'statement',
      statements: [
        {
          is_bill: true,
          email_kind: 'statement',
          bank_name: '招商银行',
          card_last4: '6688',
          bill_month: '2026-08',
          due_date: '2026-09-15',
          due_date_status: 'exact',
          bill_amount: 5200,
          min_payment: 520,
          currency: 'CNY',
          confidence: 0.94,
        },
      ],
    },
    expectedBills: [
      {
        bankName: '招商银行',
        currency: 'CNY',
        billAmount: 5200,
        billMonth: '2026-08',
        dueDate: '2026-09-15',
        cardLast4: '6688',
        expectedCardId: 'card_cmb_6688',
        expectAutoCommit: true,
      },
    ],
  },

  // 13. Chase 自动扣款计划通知（非账单：autopay_scheduled）
  {
    id: 'chase-autopay-nonbill-13',
    bankKey: 'chase',
    format: 'plain_text',
    category: 'autopay_scheduled',
    expectDeterministicHit: false,
    expectFallbackToLlm: true,
    from: 'Chase <no.reply.alerts@chase.com>',
    to: 'Alex Chen <alex.chen@example.test>',
    subject: 'Automatic payment scheduled for your Chase card',
    date: 'Mon, 14 Sep 2026 08:00:00 -0400',
    text: `Your automatic payment is scheduled for Sep 16, 2026.
Account ending in 7007
Payment amount: $1,245.50`,
    offlineLlmResponse: {
      is_bill: false,
      email_kind: 'autopay_scheduled',
      non_bill_reason: '自动扣款计划通知，非月结单',
      statements: [],
    },
    expectedBills: [],
  },

  // 14. 招行还款提醒（非账单：payment_reminder）
  {
    id: 'cmb-reminder-nonbill-14',
    bankKey: 'cmb',
    format: 'plain_text',
    category: 'payment_reminder',
    expectDeterministicHit: false,
    expectFallbackToLlm: true,
    from: '招商银行信用卡 <service@cmbchina.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '招商银行信用卡最后还款日提醒',
    date: 'Sat, 12 Sep 2026 09:00:00 +0800',
    text: `尊敬的王小明先生，温馨提示：您招商银行信用卡最后还款日即将到来，请及时还款。`,
    offlineLlmResponse: {
      is_bill: false,
      email_kind: 'payment_reminder',
      non_bill_reason: '还款提醒邮件，非月结单',
      statements: [],
    },
    expectedBills: [],
  },

  // 15. 前置噪声：GitHub 验证码通知（由 detectPreLlmNoise 直接拦截，零 LLM）
  {
    id: 'noise-github-otp-15',
    bankKey: 'noise',
    format: 'plain_text',
    category: 'noise',
    expectDeterministicHit: false,
    expectFallbackToLlm: false,
    from: 'GitHub <noreply@github.com>',
    to: 'Alex Chen <alex.chen@example.test>',
    subject: '[GitHub] Your verification code is 123456',
    date: 'Mon, 24 Aug 2026 12:00:00 +0000',
    text: 'Please use verification code 123456 to complete sign-in.',
    expectedBills: [],
  },

  // 16. 银行营销噪声：招行掌上生活抽奖（非账单）
  {
    id: 'noise-cmb-promo-16',
    bankKey: 'cmb',
    format: 'plain_text',
    category: 'noise',
    expectDeterministicHit: false,
    expectFallbackToLlm: true,
    from: '招商银行信用卡 <promo@cmbchina.com>',
    to: '王小明 <wangxiaoming@example.test>',
    subject: '招商银行掌上生活邀您参与天天抽奖',
    date: 'Tue, 25 Aug 2026 11:00:00 +0800',
    text: '点击参与掌上生活天天抽奖赢取积分好礼！',
    offlineLlmResponse: {
      is_bill: false,
      email_kind: 'other',
      non_bill_reason: '银行营销抽奖活动邮件',
      statements: [],
    },
    expectedBills: [],
  },
]
