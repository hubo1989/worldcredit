-- 0047: 用户级邮件识别规则表（HUBO-39）。
--
-- 支持草稿箱纠错沉淀以下规则：
--   - ignore_sender: 忽略指定发件人（可选附带主题特征），邮件同步/入库前直接跳过，不调用 LLM、不建草稿；
--   - sender_card_mapping: 将指定发件人（可选匹配银行名）映射到指定 target_card_id / target_bank_id；
--   - bank_alias_mapping: 将指定银行别名映射到指定 target_bank_id / target_card_id。
-- 严格按 user_id 隔离。

CREATE TABLE IF NOT EXISTS user_email_rules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('ignore_sender', 'sender_card_mapping', 'bank_alias_mapping')),
  sender_email TEXT,
  subject_keyword TEXT,
  bank_alias TEXT,
  target_bank_id TEXT,
  target_card_id TEXT,
  source_draft_id TEXT,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_user_email_rules_user
  ON user_email_rules (user_id, rule_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_email_rules_sender
  ON user_email_rules (user_id, sender_email);
