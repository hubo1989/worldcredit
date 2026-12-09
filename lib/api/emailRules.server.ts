// lib/api/emailRules.server.ts — 用户级邮件识别规则 CRUD（HUBO-39）。
//
// 严格按 user_id 隔离：所有查询、创建、删除必须绑定服务端 session userId。

import { execute, now, query, queryOne, uuid } from "../db";
import { extractSenderEmail, normalizeRuleText, type EmailRuleType } from "../email-core/rules";
import { RpcDomainError } from "./errors";
import { MemberScopeError } from "./member-scope";

export type { EmailRuleType };

export interface EmailRecognitionRuleDto {
  id: string;
  rule_type: EmailRuleType;
  sender_email: string | null;
  subject_keyword: string | null;
  bank_alias: string | null;
  target_bank_id: string | null;
  target_bank_name: string | null;
  target_card_id: string | null;
  target_card_label: string | null;
  source_draft_id: string | null;
  hit_count: number;
  last_hit_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateEmailRuleInput {
  rule_type: EmailRuleType;
  sender_email?: string | null;
  subject_keyword?: string | null;
  bank_alias?: string | null;
  target_bank_id?: string | null;
  target_card_id?: string | null;
  source_draft_id?: string | null;
}

interface RawRuleRow {
  id: string;
  rule_type: EmailRuleType;
  sender_email: string | null;
  subject_keyword: string | null;
  bank_alias: string | null;
  target_bank_id: string | null;
  target_bank_name: string | null;
  target_card_id: string | null;
  card_last4: string | null;
  card_product_bank_name: string | null;
  card_bank_name: string | null;
  source_draft_id: string | null;
  hit_count: number;
  last_hit_at: string | null;
  created_at: string;
  updated_at: string;
}

function requireUserId(userId?: string): string {
  if (!userId) throw new MemberScopeError("未登录或缺少用户身份");
  return userId;
}

function toDto(row: RawRuleRow): EmailRecognitionRuleDto {
  const bankName = row.target_bank_name ?? row.card_bank_name ?? row.card_product_bank_name ?? null;
  const cardLabel =
    row.target_card_id && row.card_last4
      ? `${row.card_bank_name || row.card_product_bank_name || "信用卡"} •••• ${row.card_last4}`
      : row.target_card_id
        ? "已绑定卡片"
        : null;
  return {
    id: row.id,
    rule_type: row.rule_type,
    sender_email: row.sender_email,
    subject_keyword: row.subject_keyword,
    bank_alias: row.bank_alias,
    target_bank_id: row.target_bank_id,
    target_bank_name: bankName,
    target_card_id: row.target_card_id,
    target_card_label: cardLabel,
    source_draft_id: row.source_draft_id,
    hit_count: Number(row.hit_count ?? 0),
    last_hit_at: row.last_hit_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const RULE_SELECT_SQL = `
  SELECT r.id, r.rule_type, r.sender_email, r.subject_keyword, r.bank_alias,
         r.target_bank_id, b.name AS target_bank_name,
         r.target_card_id, c.card_number_last4 AS card_last4,
         p.bank_name AS card_product_bank_name, cb.name AS card_bank_name,
         r.source_draft_id, r.hit_count, r.last_hit_at, r.created_at, r.updated_at
  FROM user_email_rules r
  LEFT JOIN banks b ON b.id = r.target_bank_id
  LEFT JOIN credit_cards c ON c.id = r.target_card_id
  LEFT JOIN card_products p ON p.id = c.card_product_id
  LEFT JOIN banks cb ON cb.id = p.bank_id
`;

export async function listEmailRecognitionRules(
  userId?: string,
): Promise<EmailRecognitionRuleDto[]> {
  const uid = requireUserId(userId);
  const { data, error } = await query<RawRuleRow>(
    `${RULE_SELECT_SQL}
     WHERE r.user_id = ?
     ORDER BY r.created_at DESC, r.id DESC`,
    [uid],
  );
  if (error) throw new Error(error.message);
  return (data ?? []).map(toDto);
}

export async function getEmailRecognitionRuleById(
  ruleId: string,
  userId?: string,
): Promise<EmailRecognitionRuleDto> {
  const uid = requireUserId(userId);
  const { data, error } = await queryOne<RawRuleRow>(
    `${RULE_SELECT_SQL}
     WHERE r.id = ? AND r.user_id = ?`,
    [ruleId, uid],
  );
  if (error) throw new Error(error.message);
  if (!data) throw new RpcDomainError("NOT_FOUND", "规则不存在或无权访问");
  return toDto(data);
}

export async function createEmailRecognitionRule(
  input: CreateEmailRuleInput,
  userId?: string,
): Promise<EmailRecognitionRuleDto> {
  const uid = requireUserId(userId);
  const ruleType = input?.rule_type;
  if (
    ruleType !== "ignore_sender" &&
    ruleType !== "sender_card_mapping" &&
    ruleType !== "bank_alias_mapping"
  ) {
    throw new RpcDomainError("VALIDATION_FAILED", "不支持的邮件规则类型");
  }

  const senderEmail = extractSenderEmail(input.sender_email);
  const subjectKeyword = normalizeRuleText(input.subject_keyword);
  const bankAlias = normalizeRuleText(input.bank_alias);
  let targetBankId = input.target_bank_id?.trim() || null;
  const targetCardId = input.target_card_id?.trim() || null;
  const sourceDraftId = input.source_draft_id?.trim() || null;

  if (ruleType === "ignore_sender") {
    if (!senderEmail) {
      throw new RpcDomainError("VALIDATION_FAILED", "忽略规则缺少有效的发件人邮箱地址");
    }
  } else if (ruleType === "sender_card_mapping") {
    if (!senderEmail) {
      throw new RpcDomainError("VALIDATION_FAILED", "发件人映射规则缺少有效的发件人邮箱地址");
    }
    if (!targetCardId && !targetBankId) {
      throw new RpcDomainError("VALIDATION_FAILED", "发件人映射规则至少需要指定目标银行或卡片");
    }
  } else if (ruleType === "bank_alias_mapping") {
    if (!bankAlias) {
      throw new RpcDomainError("VALIDATION_FAILED", "银行别名映射规则缺少银行别名");
    }
    if (!targetCardId && !targetBankId) {
      throw new RpcDomainError("VALIDATION_FAILED", "银行别名映射规则至少需要指定目标银行或卡片");
    }
  }

  if (targetCardId) {
    const { data: cardRow } = await queryOne<{ id: string; bank_id: string | null }>(
      `SELECT c.id, p.bank_id
       FROM credit_cards c
       LEFT JOIN card_products p ON p.id = c.card_product_id
       WHERE c.id = ?`,
      [targetCardId],
    );
    if (!cardRow) {
      throw new RpcDomainError("VALIDATION_FAILED", "目标信用卡不存在");
    }
    if (!targetBankId && cardRow.bank_id) {
      targetBankId = cardRow.bank_id;
    }
  }

  if (targetBankId) {
    const { data: bankRow } = await queryOne<{ id: string }>("SELECT id FROM banks WHERE id = ?", [
      targetBankId,
    ]);
    if (!bankRow) {
      throw new RpcDomainError("VALIDATION_FAILED", "目标银行不存在");
    }
  }

  // 同用户同匹配条件的规则去重覆盖，避免重复堆叠。
  let existing: { id: string } | null;
  if (ruleType === "ignore_sender") {
    const res = await queryOne<{ id: string }>(
      `SELECT id FROM user_email_rules
       WHERE user_id = ? AND rule_type = 'ignore_sender'
         AND sender_email = ? AND COALESCE(subject_keyword, '') = COALESCE(?, '')
       LIMIT 1`,
      [uid, senderEmail, subjectKeyword],
    );
    existing = res.data ?? null;
  } else if (ruleType === "sender_card_mapping") {
    const res = await queryOne<{ id: string }>(
      `SELECT id FROM user_email_rules
       WHERE user_id = ? AND rule_type = 'sender_card_mapping'
         AND sender_email = ? AND COALESCE(bank_alias, '') = COALESCE(?, '')
       LIMIT 1`,
      [uid, senderEmail, bankAlias],
    );
    existing = res.data ?? null;
  } else {
    const res = await queryOne<{ id: string }>(
      `SELECT id FROM user_email_rules
       WHERE user_id = ? AND rule_type = 'bank_alias_mapping'
         AND bank_alias = ?
       LIMIT 1`,
      [uid, bankAlias],
    );
    existing = res.data ?? null;
  }

  const ts = now();
  if (existing) {
    const { error } = await execute(
      `UPDATE user_email_rules
       SET target_bank_id = ?, target_card_id = ?, source_draft_id = COALESCE(?, source_draft_id), updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [
        ruleType === "ignore_sender" ? null : targetBankId,
        ruleType === "ignore_sender" ? null : targetCardId,
        sourceDraftId,
        ts,
        existing.id,
        uid,
      ],
    );
    if (error) throw new Error(error.message);
    return getEmailRecognitionRuleById(existing.id, uid);
  }

  const id = uuid();
  const { error } = await execute(
    `INSERT INTO user_email_rules (
       id, user_id, rule_type, sender_email, subject_keyword, bank_alias,
       target_bank_id, target_card_id, source_draft_id, hit_count, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      id,
      uid,
      ruleType,
      ruleType === "bank_alias_mapping" ? null : senderEmail,
      ruleType === "ignore_sender" ? subjectKeyword : null,
      ruleType === "ignore_sender" ? null : bankAlias,
      ruleType === "ignore_sender" ? null : targetBankId,
      ruleType === "ignore_sender" ? null : targetCardId,
      sourceDraftId,
      ts,
      ts,
    ],
  );
  if (error) throw new Error(error.message);
  return getEmailRecognitionRuleById(id, uid);
}

export async function deleteEmailRecognitionRule(
  ruleId: string,
  userId?: string,
): Promise<{ deleted: boolean }> {
  const uid = requireUserId(userId);
  if (!ruleId || !ruleId.trim()) {
    throw new RpcDomainError("VALIDATION_FAILED", "缺少规则 ID");
  }
  const { data: existing } = await queryOne<{ id: string }>(
    "SELECT id FROM user_email_rules WHERE id = ? AND user_id = ?",
    [ruleId, uid],
  );
  if (!existing) {
    throw new RpcDomainError("NOT_FOUND", "规则不存在或无权删除");
  }
  const { error } = await execute("DELETE FROM user_email_rules WHERE id = ? AND user_id = ?", [
    ruleId,
    uid,
  ]);
  if (error) throw new Error(error.message);
  return { deleted: true };
}
