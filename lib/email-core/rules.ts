// lib/email-core/rules.ts — 用户级邮件识别规则匹配与查询（HUBO-39）。
//
// 纯 D1Database 依赖，可在 Cloudflare Worker（email-worker）与主 Worker 共用。

export type EmailRuleType = "ignore_sender" | "sender_card_mapping" | "bank_alias_mapping";

export interface UserEmailRuleRow {
  id: string;
  user_id: string;
  rule_type: EmailRuleType;
  sender_email: string | null;
  subject_keyword: string | null;
  bank_alias: string | null;
  target_bank_id: string | null;
  target_card_id: string | null;
  source_draft_id: string | null;
  hit_count: number;
  last_hit_at: string | null;
  created_at: string;
  updated_at: string;
}

const EMAIL_ADDR_RE = /[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[a-z0-9-]+/i;

/** 从 From 头或纯邮箱字符串中提取小写邮箱地址。 */
export function extractSenderEmail(from: string | null | undefined): string | null {
  if (!from) return null;
  const match = from.trim().match(EMAIL_ADDR_RE);
  return match ? match[0].toLowerCase() : null;
}

/** 规范化规则匹配文本（去首尾空白并转小写）。 */
export function normalizeRuleText(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** 读取指定用户的全部邮件识别规则；在未应用 0047 迁移的轻量测试库中安全降级为 []。 */
export async function loadUserEmailRules(
  db: D1Database,
  userId: string,
): Promise<UserEmailRuleRow[]> {
  if (!userId) return [];
  try {
    const res = await db
      .prepare(
        `SELECT id, user_id, rule_type, sender_email, subject_keyword, bank_alias,
                target_bank_id, target_card_id, source_draft_id, hit_count, last_hit_at,
                created_at, updated_at
         FROM user_email_rules
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(userId)
      .all<UserEmailRuleRow>();
    return res.results ?? [];
  } catch {
    return [];
  }
}

/** 匹配 ignore_sender 规则；命中时返回对应规则行。 */
export function matchIgnoreRule(
  rules: UserEmailRuleRow[],
  from: string | null | undefined,
  subject?: string | null,
): UserEmailRuleRow | null {
  const sender = extractSenderEmail(from);
  if (!sender) return null;
  const subjectLower = (subject ?? "").toLowerCase();
  for (const rule of rules) {
    if (rule.rule_type !== "ignore_sender") continue;
    if (normalizeRuleText(rule.sender_email) !== sender) continue;
    const keyword = normalizeRuleText(rule.subject_keyword);
    if (!keyword || subjectLower.includes(keyword)) {
      return rule;
    }
  }
  return null;
}

/** 匹配发件人/银行别名归属规则；优先 sender_card_mapping，其次 bank_alias_mapping。 */
export function matchMappingRule(
  rules: UserEmailRuleRow[],
  opts: { fromEmail?: string | null; bankName?: string | null },
): UserEmailRuleRow | null {
  const sender = extractSenderEmail(opts.fromEmail);
  const bankAlias = normalizeRuleText(opts.bankName);

  if (sender) {
    for (const rule of rules) {
      if (rule.rule_type !== "sender_card_mapping") continue;
      if (normalizeRuleText(rule.sender_email) !== sender) continue;
      const ruleBank = normalizeRuleText(rule.bank_alias);
      if (!ruleBank || (bankAlias && ruleBank === bankAlias)) {
        return rule;
      }
    }
  }

  if (bankAlias) {
    for (const rule of rules) {
      if (rule.rule_type !== "bank_alias_mapping") continue;
      if (normalizeRuleText(rule.bank_alias) === bankAlias) {
        return rule;
      }
    }
  }

  return null;
}

/** 最佳努力记录规则命中次数与时间，不阻断主流程。 */
export async function recordRuleHit(db: D1Database, userId: string, ruleId: string): Promise<void> {
  try {
    await db
      .prepare(
        `UPDATE user_email_rules
         SET hit_count = hit_count + 1, last_hit_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ? AND user_id = ?`,
      )
      .bind(ruleId, userId)
      .run();
  } catch {
    // 命中统计失败不阻断邮件入库
  }
}
