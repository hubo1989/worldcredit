import { extractSenderDomain, inferBankFromSenderEmail } from './bank-aliases'

export interface PreLlmNoiseInput {
  from?: string | null
  subject?: string | null
  text?: string | null
  attachmentNames?: string[]
}

export interface PreLlmNoiseResult {
  isNoise: boolean
  reason: string | null
  matchedRule?: 'sender_domain' | 'subject_pattern'
  matchedValue?: string
}

/**
 * 高确定性非银行平台发件域（SaaS / 云服务 / 开发平台 / 电商 / 物流 / 流媒体）。
 * 仅拦截绝不会发行信用卡账单的平台；宁可漏放给 LLM，绝不误杀真实银行或发卡组织。
 */
const NON_BANK_NOISE_DOMAINS = [
  // Dev / Cloud / SaaS
  'github.com',
  'gitlab.com',
  'bitbucket.org',
  'vercel.com',
  'netlify.com',
  'cloudflare.com',
  'heroku.com',
  'render.com',
  'fly.io',
  'railway.app',
  'supabase.com',
  'supabase.io',
  'amazonaws.com',
  'aws.amazon.com',
  'azure.com',
  'cloud.google.com',
  'digitalocean.com',
  'linode.com',
  'vultr.com',
  'hetzner.com',
  'datadoghq.com',
  'sentry.io',
  'linear.app',
  'notion.so',
  'makenotion.com',
  'figma.com',
  'slack.com',
  'zoom.us',
  'atlassian.com',
  'jira.com',
  'openai.com',
  'anthropic.com',
  'cursor.com',
  'cursor.sh',
  'raycast.com',
  '1password.com',
  'dropbox.com',
  'adobe.com',
  'shopify.com',
  'godaddy.com',
  'namecheap.com',
  'porkbun.com',
  // E-commerce / Logistics / Entertainment
  'amazon.com',
  'amazon.co.jp',
  'amazon.cn',
  'taobao.com',
  'tmall.com',
  'jd.com',
  'pinduoduo.com',
  'meituan.com',
  'ele.me',
  'sf-express.com',
  'cainiao.com',
  'dhl.com',
  'fedex.com',
  'ups.com',
  'usps.com',
  'uber.com',
  'lyft.com',
  'doordash.com',
  'grab.com',
  'steampowered.com',
  'epicgames.com',
  'netflix.com',
  'spotify.com',
] as const

const EXPLICIT_CREDIT_CARD_STATEMENT_SUBJECT =
  /信用卡|credit\s*card\s*statement|card\s*statement|月[结結][单單]|電子結單|电子对账单/i

const STATEMENT_KEYWORD_IN_SUBJECT =
  /账单|對賬單|对账单|结单|結單|statement|e-statement|payment\s+due|minimum\s+payment|应还|應還/i

const NON_BILL_SUBJECT_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  {
    label: '验证码/登录安全通知',
    pattern:
      /(?:\bverification code\b|\bverify your email\b|\bone-time password\b|\botp\b|\btwo-factor\b|\b2fa\b|\bsecurity alert\b|\bsign[- ]?in attempt\b|\bpassword reset\b|\breset your password\b|\bconfirm your email\b|验证码|動態碼|动态码|登录提醒|登入提醒|安全提醒|重置密码|重設密碼|邮箱验证|郵箱驗證|激活账号)/i,
  },
  {
    label: '物流/订单通知',
    pattern:
      /(?:\border confirmed\b|\border shipped\b|\bout for delivery\b|\bpackage delivered\b|\btracking number\b|\bshipping confirmation\b|\bdelivery notification\b|订单确认|訂單確認|已发货|已發貨|快递单号|快遞單號|物流通知|派送中|已签收|已簽收|确认收货)/i,
  },
  {
    label: '研发/协作/日程通知',
    pattern:
      /(?:\bpull request\b|\bmerged into\b|\bbuild failed\b|\bbuild succeeded\b|\bdeployment failed\b|\bdeployment succeeded\b|\bworkflow run\b|\bcalendar invitation\b|\binvited you to\b)/i,
  },
  {
    label: '营销/订阅推送',
    pattern: /(?:\bweekly digest\b|\bnewsletter\b|\bflash sale\b|黑五|双十一|雙十一|优惠券|優惠券)/i,
  },
]

function matchesNoiseDomain(domain: string): string | null {
  for (const noiseDomain of NON_BANK_NOISE_DOMAINS) {
    if (domain === noiseDomain || domain.endsWith(`.${noiseDomain}`)) {
      return noiseDomain
    }
  }
  return null
}

/**
 * 调用 LLM 前的轻量纯规则噪声过滤：
 * 1. 若发件人命中已知银行域名，直接放行；
 * 2. 若发件人命中高确定性非银行平台域（且主题未显式出现信用卡账单字样），直接拦截为 skipped；
 * 3. 若主题不含账单关键词且命中高确定性非账单通知模式（验证码/物流/CI/营销），直接拦截为 skipped。
 */
export function detectPreLlmNoise(input: PreLlmNoiseInput): PreLlmNoiseResult {
  const from = input.from?.trim() ?? ''
  const subject = input.subject?.trim() ?? ''

  if (from && inferBankFromSenderEmail(from)) {
    return { isNoise: false, reason: null }
  }

  if (EXPLICIT_CREDIT_CARD_STATEMENT_SUBJECT.test(subject)) {
    return { isNoise: false, reason: null }
  }

  const domain = extractSenderDomain(from)
  if (domain) {
    const matchedDomain = matchesNoiseDomain(domain)
    if (matchedDomain) {
      return {
        isNoise: true,
        reason: `前置噪声过滤: 命中非银行发件域 (${matchedDomain})`,
        matchedRule: 'sender_domain',
        matchedValue: matchedDomain,
      }
    }
  }

  if (subject && !STATEMENT_KEYWORD_IN_SUBJECT.test(subject)) {
    for (const rule of NON_BILL_SUBJECT_PATTERNS) {
      if (rule.pattern.test(subject)) {
        return {
          isNoise: true,
          reason: `前置噪声过滤: 非账单主题模式 (${rule.label})`,
          matchedRule: 'subject_pattern',
          matchedValue: rule.label,
        }
      }
    }
  }

  return { isNoise: false, reason: null }
}
