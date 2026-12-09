// lib/email-core/bank-aliases.ts — 发件人域名推断、银行中英文/缩写别名归一化与跨司法辖区隔离匹配

export interface BankDomainMatch {
  canonicalKey: string
  bankName: string
  domain: string
}

interface BankAliasGroup {
  canonicalKey: string
  /** 标准展示/查询名 */
  canonicalName: string
  /** 发件人域名（含根域名，支持子域后缀匹配） */
  domains: string[]
  /** 已知别名（中/英文、缩写、全称等） */
  aliases: string[]
  /** 若为特定司法辖区分支，记录其通用父族 key，用于发件域名细化通用银行名 */
  genericParentKey?: string
}

const BANK_ALIAS_GROUPS: BankAliasGroup[] = [
  // ---- 中国内地主流银行 ----
  {
    canonicalKey: 'cmb',
    canonicalName: '招商银行',
    domains: ['cmbchina.com'],
    aliases: ['招商银行', '招行', '招商', 'cmb', 'chinamerchantsbank', 'china merchants bank'],
  },
  {
    canonicalKey: 'icbc',
    canonicalName: '工商银行',
    domains: ['icbc.com.cn'],
    aliases: ['中国工商银行', '工商银行', '工行', 'icbc', 'industrial and commercial bank of china'],
  },
  {
    canonicalKey: 'abc',
    canonicalName: '农业银行',
    domains: ['abchina.com'],
    aliases: ['中国农业银行', '农业银行', '农行', 'abc', 'agricultural bank of china'],
  },
  {
    canonicalKey: 'boc',
    canonicalName: '中国银行',
    domains: ['boc.cn', 'bankofchina.com'],
    aliases: ['中国银行', '中行', 'boc', 'bank of china'],
  },
  {
    canonicalKey: 'ccb',
    canonicalName: '建设银行',
    domains: ['ccb.com'],
    aliases: ['中国建设银行', '建设银行', '建行', 'ccb', 'china construction bank'],
  },
  {
    canonicalKey: 'bocom',
    canonicalName: '交通银行',
    domains: ['bankcomm.com', '95559.com.cn'],
    aliases: ['交通银行', '交行', 'bocom', 'bankcomm', 'bank of communications'],
  },
  {
    canonicalKey: 'psbc',
    canonicalName: '邮储银行',
    domains: ['psbc.com'],
    aliases: ['中国邮政储蓄银行', '邮政储蓄银行', '邮储银行', '邮储', 'psbc', 'postal savings bank of china'],
  },
  {
    canonicalKey: 'cmbc',
    canonicalName: '民生银行',
    domains: ['cmbc.com.cn'],
    aliases: ['中国民生银行', '民生银行', '民生', 'cmbc', 'china minsheng bank'],
  },
  {
    canonicalKey: 'cib',
    canonicalName: '兴业银行',
    domains: ['cib.com.cn'],
    aliases: ['兴业银行', '兴业', 'cib', 'industrial bank'],
  },
  {
    canonicalKey: 'citic',
    canonicalName: '中信银行',
    domains: ['ecitic.com', 'citicbank.com'],
    aliases: ['中信银行', '中信', 'citic', 'citic bank', 'china citic bank'],
  },
  {
    canonicalKey: 'ceb',
    canonicalName: '光大银行',
    domains: ['cebbank.com'],
    aliases: ['中国光大银行', '光大银行', '光大', 'ceb', 'cebbank', 'china everbright bank'],
  },
  {
    canonicalKey: 'pingan',
    canonicalName: '平安银行',
    domains: ['pingan.com', 'pingan.com.cn'],
    aliases: ['平安银行', '平安', 'pingan', 'ping an bank', 'pingan bank'],
  },
  {
    canonicalKey: 'spdb',
    canonicalName: '浦发银行',
    domains: ['spdb.com.cn', 'spdbccc.com.cn'],
    aliases: ['浦发银行', '上海浦东发展银行', '浦发', 'spdb', 'shanghai pudong development bank'],
  },
  {
    canonicalKey: 'cgb',
    canonicalName: '广发银行',
    domains: ['cgbchina.com.cn'],
    aliases: ['广发银行', '广东发展银行', '广发', 'cgb', 'gdb', 'china guangfa bank'],
  },
  {
    canonicalKey: 'hxb',
    canonicalName: '华夏银行',
    domains: ['hxb.com.cn'],
    aliases: ['华夏银行', '华夏', 'hxb', 'huaxia bank'],
  },
  {
    canonicalKey: 'bos',
    canonicalName: '上海银行',
    domains: ['bankofshanghai.com', 'bosc.cn'],
    aliases: ['上海银行', 'bosc', 'bank of shanghai'],
  },
  {
    canonicalKey: 'bob',
    canonicalName: '北京银行',
    domains: ['bankofbeijing.com.cn'],
    aliases: ['北京银行', 'bob', 'bank of beijing'],
  },

  // ---- 香港 / 跨区隔离银行 ----
  {
    canonicalKey: 'bochk',
    canonicalName: '中银香港',
    domains: ['bochk.com'],
    aliases: ['中银香港', '中国银行香港', '中国银行(香港)', 'bochk', 'bank of china hong kong', 'bank of china (hong kong)'],
    genericParentKey: 'boc',
  },
  {
    canonicalKey: 'hsbc_hk',
    canonicalName: '汇丰香港',
    domains: ['hsbc.com.hk'],
    aliases: ['汇丰香港', '汇丰银行香港', '汇丰(香港)', '香港汇丰', 'hsbc hk', 'hsbchk', 'hsbc hong kong'],
    genericParentKey: 'hsbc',
  },
  {
    canonicalKey: 'hsbc_cn',
    canonicalName: '汇丰中国',
    domains: ['hsbc.com.cn'],
    aliases: ['汇丰中国', '汇丰银行中国', '汇丰银行(中国)', 'hsbc cn', 'hsbccn', 'hsbc china'],
    genericParentKey: 'hsbc',
  },
  {
    canonicalKey: 'hsbc',
    canonicalName: 'HSBC',
    domains: ['hsbc.com', 'hsbc.co.uk'],
    aliases: ['hsbc', '汇丰', '汇丰银行'],
  },
  {
    canonicalKey: 'hangseng',
    canonicalName: '恒生银行',
    domains: ['hangseng.com'],
    aliases: ['恒生银行', '恒生', 'hang seng', 'hang seng bank', 'hangseng'],
  },
  {
    canonicalKey: 'citi_hk',
    canonicalName: 'Citibank HK',
    domains: ['citibank.com.hk'],
    aliases: ['citibank hk', 'citi hk', 'citibank hong kong', '花旗香港', '花旗银行香港'],
    genericParentKey: 'citi',
  },
  {
    canonicalKey: 'citi_cn',
    canonicalName: '花旗中国',
    domains: ['citibank.com.cn'],
    aliases: ['citibank cn', 'citi cn', 'citibank china', '花旗中国', '花旗银行中国'],
    genericParentKey: 'citi',
  },
  {
    canonicalKey: 'citi',
    canonicalName: 'Citibank',
    domains: ['citi.com', 'citibank.com', 'citicards.com'],
    aliases: ['citibank', 'citi', 'citicards', '花旗', '花旗银行'],
  },
  {
    canonicalKey: 'bea',
    canonicalName: '东亚银行',
    domains: ['hkbea.com'],
    aliases: ['东亚银行', '东亚', 'bea', 'bank of east asia', 'the bank of east asia'],
  },
  {
    canonicalKey: 'sc_hk',
    canonicalName: '渣打银行香港',
    domains: ['standardchartered.com.hk'],
    aliases: ['渣打香港', '渣打银行香港', '渣打银行(香港)', 'standard chartered hk', 'standard chartered hong kong'],
    genericParentKey: 'sc',
  },
  {
    canonicalKey: 'sc_cn',
    canonicalName: '渣打银行中国',
    domains: ['standardchartered.com.cn'],
    aliases: ['渣打中国', '渣打银行中国', '渣打银行(中国)', 'standard chartered cn', 'standard chartered china'],
    genericParentKey: 'sc',
  },
  {
    canonicalKey: 'sc',
    canonicalName: '渣打银行',
    domains: ['sc.com', 'standardchartered.com'],
    aliases: ['渣打银行', '渣打', 'standard chartered', 'scb'],
  },
  {
    canonicalKey: 'dbs_hk',
    canonicalName: 'DBS HK',
    domains: ['dbs.com.hk'],
    aliases: ['dbs hk', 'dbs hong kong', '星展香港', '星展银行香港'],
    genericParentKey: 'dbs',
  },
  {
    canonicalKey: 'dbs',
    canonicalName: 'DBS',
    domains: ['dbs.com', 'dbs.com.sg'],
    aliases: ['dbs', 'dbs bank', '星展', '星展银行'],
  },
  {
    canonicalKey: 'za_hk',
    canonicalName: 'ZA Bank',
    domains: ['za.group'],
    aliases: ['za bank', 'zabank', '众安银行'],
  },
  {
    canonicalKey: 'mox_hk',
    canonicalName: 'Mox Bank',
    domains: ['mox.com'],
    aliases: ['mox', 'mox bank', 'moxbank'],
  },

  // ---- 美国主流银行 ----
  {
    canonicalKey: 'chase',
    canonicalName: 'Chase',
    domains: ['chase.com', 'jpmorgan.com'],
    aliases: ['chase', 'jpmorgan chase', 'jp morgan chase', 'jpmorgan', '大通银行', '摩根大通'],
  },
  {
    canonicalKey: 'amex',
    canonicalName: 'American Express',
    domains: ['aexp.com', 'americanexpress.com'],
    aliases: ['amex', 'american express', 'americanexpress', '美国运通', '运通'],
  },
  {
    canonicalKey: 'bofa',
    canonicalName: 'Bank of America',
    domains: ['bankofamerica.com', 'bofa.com'],
    aliases: ['bank of america', 'bofa', 'boa', '美国银行'],
  },
  {
    canonicalKey: 'capone',
    canonicalName: 'Capital One',
    domains: ['capitalone.com'],
    aliases: ['capital one', 'capitalone', '第一资本'],
  },
  {
    canonicalKey: 'wellsfargo',
    canonicalName: 'Wells Fargo',
    domains: ['wellsfargo.com'],
    aliases: ['wells fargo', 'wellsfargo', '富国银行'],
  },
  {
    canonicalKey: 'discover',
    canonicalName: 'Discover',
    domains: ['discover.com', 'discovercard.com'],
    aliases: ['discover', 'discover card', 'discover it', '发现卡'],
  },
  {
    canonicalKey: 'usbank',
    canonicalName: 'U.S. Bank',
    domains: ['usbank.com'],
    aliases: ['us bank', 'u.s. bank', 'usbank', '美国合众银行'],
  },
  {
    canonicalKey: 'barclays',
    canonicalName: 'Barclays',
    domains: ['barclays.com', 'barclaycardus.com'],
    aliases: ['barclays', 'barclaycard', 'barclaycard us', '巴克莱'],
  },
]

const GROUP_BY_KEY = new Map<string, BankAliasGroup>()
const ALIAS_TO_KEY = new Map<string, string>()
const DOMAIN_ENTRIES: Array<{ domain: string; group: BankAliasGroup }> = []

/** 归一化银行名：去空白与常见标点符号并转小写 */
export function compactBankToken(value: string | null | undefined): string {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000()（）[\]【】.,·\-_'’]+/g, '')
}

/**
 * 剥离银行名中的常见业务后缀（保留司法辖区/国家关键词与核心银行名）。
 * 注意：不剥离裸「银行」，避免将「中国银行」误缩为「中国」。
 */
export function stripBankNoiseSuffixes(value: string | null | undefined): string {
  let s = (value ?? '').trim()
  if (!s) return ''
  const patterns = [
    /(?:信用卡中心|信用卡部|信用卡|个人消费卡账户)$/i,
    /(?:股份有限公司|有限责任公司|有限公司)$/i,
    /(?:\s+(?:credit\s+card\s+services|card\s+services|credit\s+cards?|cards?|n\.a\.|na|inc\.?|ltd\.?|limited|corp\.?|plc))$/i,
  ]
  let changed = true
  while (changed) {
    changed = false
    for (const pattern of patterns) {
      const next = s.replace(pattern, '').trim()
      if (next && next !== s) {
        s = next
        changed = true
      }
    }
  }
  return s
}

/** 用于无别名命中时的常规比较（额外允许剥离英文尾部 `bank`） */
export function normalizeBankForCompare(value: string | null | undefined): string {
  const stripped = stripBankNoiseSuffixes(value)
  const compact = compactBankToken(stripped)
  if (!compact) return ''
  const withoutTrailingBank = compact.replace(/bank$/, '')
  return withoutTrailingBank.length >= 2 ? withoutTrailingBank : compact
}

for (const group of BANK_ALIAS_GROUPS) {
  GROUP_BY_KEY.set(group.canonicalKey, group)
  for (const alias of [group.canonicalName, ...group.aliases]) {
    const token = compactBankToken(alias)
    if (token) ALIAS_TO_KEY.set(token, group.canonicalKey)
    const strippedToken = compactBankToken(stripBankNoiseSuffixes(alias))
    if (strippedToken) ALIAS_TO_KEY.set(strippedToken, group.canonicalKey)
  }
  for (const domain of group.domains) {
    DOMAIN_ENTRIES.push({ domain: domain.toLowerCase(), group })
  }
}

// 长域名优先，确保 citibank.com.hk / hsbc.com.hk 先于 citibank.com / hsbc.com 匹配
DOMAIN_ENTRIES.sort((a, b) => b.domain.length - a.domain.length)

/** 解析标准银行 key（未收录返回 null） */
export function resolveCanonicalBankKey(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim()
  if (!raw) return null
  const direct = compactBankToken(raw)
  if (direct && ALIAS_TO_KEY.has(direct)) return ALIAS_TO_KEY.get(direct)!

  const stripped = stripBankNoiseSuffixes(raw)
  const strippedToken = compactBankToken(stripped)
  if (strippedToken && ALIAS_TO_KEY.has(strippedToken)) return ALIAS_TO_KEY.get(strippedToken)!

  // 允许去掉英文尾部 bank 后再查一次（如 "Chase Bank" -> "chase"）
  if (strippedToken.endsWith('bank') && strippedToken.length > 4) {
    const noBank = strippedToken.slice(0, -4)
    if (ALIAS_TO_KEY.has(noBank)) return ALIAS_TO_KEY.get(noBank)!
  }
  return null
}

/** 从 From 头提取发件人邮箱域名（小写） */
export function extractSenderDomain(fromEmail: string | null | undefined): string | null {
  const raw = (fromEmail ?? '').trim().toLowerCase()
  if (!raw) return null
  const angleMatch = raw.match(/<[^<>]*@([a-z0-9.-]+\.[a-z]{2,})>/)
  if (angleMatch?.[1]) return angleMatch[1]
  const plainMatch = raw.match(/[\w.!#$%&'*+/=?^`{|}~-]+@([a-z0-9.-]+\.[a-z]{2,})/)
  return plainMatch?.[1] ?? null
}

/** 根据发件人邮箱域名推断银行 */
export function inferBankFromSenderEmail(fromEmail: string | null | undefined): BankDomainMatch | null {
  const domain = extractSenderDomain(fromEmail)
  if (!domain) return null
  for (const entry of DOMAIN_ENTRIES) {
    if (domain === entry.domain || domain.endsWith(`.${entry.domain}`)) {
      return {
        canonicalKey: entry.group.canonicalKey,
        bankName: entry.group.canonicalName,
        domain: entry.domain,
      }
    }
  }
  return null
}

/**
 * 结合模型提取的银行名与发件人域名，得出用于归属匹配的有效银行查询名。
 * - 模型未给出银行名时，直接用发件域名推断；
 * - 模型给出通用父名（如 "HSBC"、"Citibank"、"中国银行"），而发件域名指向特定区（如 hsbc.com.hk、citibank.com.hk、bochk.com）时，以发件域名为准；
 * - 模型给出未收录名称时，保留该名称并允许上层同时尝试发件域名。
 */
export function resolveEffectiveBankNames(
  parsedBankName: string | null | undefined,
  fromEmail: string | null | undefined,
): string[] {
  const parsed = (parsedBankName ?? '').trim()
  const domainMatch = inferBankFromSenderEmail(fromEmail)

  if (!parsed) {
    return domainMatch ? [domainMatch.bankName] : []
  }

  const parsedKey = resolveCanonicalBankKey(parsed)
  if (domainMatch) {
    const domainGroup = GROUP_BY_KEY.get(domainMatch.canonicalKey)
    // 若模型给了通用父族（如 HSBC / Citibank / 中国银行），域名指向明确辖区（如 hsbc.com.hk），优先域名辖区
    if (parsedKey && domainGroup?.genericParentKey === parsedKey) {
      return [domainMatch.bankName]
    }
    // 若模型名无法识别（例如 "Unknown" 或生僻英文全称），补充域名推断结果作为备选
    if (!parsedKey) {
      return [parsed, domainMatch.bankName]
    }
  }

  return [parsed]
}

/**
 * 判断候选银行名集合（card_products.bank_name / banks.name / banks.short_name / credit_accounts.bank_name）
 * 是否与查询银行名匹配，同时保持跨司法辖区隔离。
 */
export function matchesBankNames(
  candidateNames: Array<string | null | undefined>,
  queryBankNames: string | string[] | null | undefined,
): boolean {
  const queries = Array.isArray(queryBankNames)
    ? queryBankNames
    : queryBankNames
      ? [queryBankNames]
      : []
  const validQueries = queries.map(q => q.trim()).filter(Boolean)
  if (!validQueries.length) return false

  for (const query of validQueries) {
    const queryKey = resolveCanonicalBankKey(query)
    const queryNorm = normalizeBankForCompare(query)

    for (const candidate of candidateNames) {
      const candStr = (candidate ?? '').trim()
      if (!candStr) continue
      const candKey = resolveCanonicalBankKey(candStr)
      if (queryKey && candKey) {
        if (queryKey === candKey) return true
        continue
      }
      const candNorm = normalizeBankForCompare(candStr)
      if (candNorm && queryNorm && candNorm === queryNorm) return true
    }
  }
  return false
}
