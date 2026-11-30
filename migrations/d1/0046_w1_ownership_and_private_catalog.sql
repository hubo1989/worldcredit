-- 0046_w1_ownership_and_private_catalog.sql
-- W1 数据归属隔离、显式持卡人共享授权、用户私有银行/卡产品目录、
-- 受控级联清理门闩 (_cascade_purge_locks) 与全量 sync_holder_owners 同步扇出触发器。
-- 对应架构方案：docs/plans/2026-11-29-ios-launch-architecture.md §2.1, §2.5, §3.1

-- ============================================================
-- 1. 显式持卡人共享授权表（替代 card_holders.auth_user_id 隐式邮箱绑定）
-- ============================================================

CREATE TABLE IF NOT EXISTS holder_shares (
  id TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL REFERENCES card_holders(id) ON DELETE CASCADE,
  grantee_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL DEFAULT 'write' CHECK (permission IN ('read', 'write')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'revoked')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  UNIQUE(holder_id, grantee_user_id)
);

CREATE INDEX IF NOT EXISTS idx_holder_shares_grantee
  ON holder_shares(grantee_user_id, status);
CREATE INDEX IF NOT EXISTS idx_holder_shares_holder
  ON holder_shares(holder_id, status);

-- ============================================================
-- 2. 用户私有银行与私有卡产品归属列（支撑 T4-2 目录外“其他银行”）
-- ============================================================
-- 公共目录行 owner_user_id IS NULL；用户私有银行 owner_user_id = user.id，
-- banks.name 写入 'priv:' || user_id || ':' || normalized_name 以满足既有全局 UNIQUE(name)，
-- 真实展示名存 display_name，读取与 sync/pull 投影 COALESCE(display_name, name) AS name。

ALTER TABLE banks ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE banks ADD COLUMN display_name TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_banks_owner
  ON banks(owner_user_id, is_active);
CREATE UNIQUE INDEX IF NOT EXISTS idx_banks_private_owner_display
  ON banks(owner_user_id, lower(display_name))
  WHERE owner_user_id IS NOT NULL AND display_name IS NOT NULL;

ALTER TABLE card_products ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_card_products_owner
  ON card_products(owner_user_id, is_active);

-- ============================================================
-- 3. 受控级联清理门闩表与 0013 不可变事件/版本触发器受控放行
-- ============================================================
-- 日常业务维持 0013 不可变账本与规则版本保护；仅当服务端销户(T2-6) / 删持卡人(T1-4) /
-- 删卡(T1-4) 原子事务显式持有匹配作用域锁行时放行 DELETE，共享规则版本永远不可删除。

CREATE TABLE IF NOT EXISTS _cascade_purge_locks (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'holder', 'card')),
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (scope_type, scope_id)
);

DROP TRIGGER IF EXISTS opportunity_events_no_delete;
CREATE TRIGGER opportunity_events_no_delete BEFORE DELETE ON opportunity_events
WHEN NOT EXISTS (
  SELECT 1 FROM _cascade_purge_locks l
  WHERE (
    l.scope_type = 'user' AND (
      l.scope_id = (SELECT actor_user_id FROM opportunity_commands WHERE id = OLD.command_id)
      OR OLD.account_id IN (
        SELECT oa.id FROM opportunity_accounts oa
        JOIN card_holders ch ON ch.id = oa.holder_id
        WHERE ch.managed_by = l.scope_id
      )
    )
  )
  OR (
    l.scope_type = 'holder'
    AND OLD.account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = l.scope_id)
  )
  OR (
    l.scope_type = 'card'
    AND OLD.account_id IN (SELECT account_id FROM opportunity_account_cards WHERE card_id = l.scope_id)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_EVENT');
END;

DROP TRIGGER IF EXISTS opportunity_versions_no_delete;
CREATE TRIGGER opportunity_versions_no_delete BEFORE DELETE ON opportunity_rule_versions
WHEN EXISTS (
  SELECT 1 FROM opportunity_definitions d
  WHERE d.id = OLD.definition_id AND d.visibility = 'shared'
) OR NOT EXISTS (
  SELECT 1 FROM _cascade_purge_locks l
  JOIN opportunity_definitions d ON d.id = OLD.definition_id
  WHERE d.visibility = 'private'
    AND (
      (l.scope_type = 'user' AND (
        l.scope_id = d.created_by
        OR d.private_holder_id IN (SELECT id FROM card_holders WHERE managed_by = l.scope_id)
      ))
      OR (l.scope_type = 'holder' AND l.scope_id = d.private_holder_id)
    )
)
BEGIN
  SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_VERSION');
END;

-- ============================================================
-- 4. 统一同步归属视图（managed_by ∪ active holder_shares）
-- ============================================================

DROP VIEW IF EXISTS sync_holder_owners;
CREATE VIEW sync_holder_owners AS
  SELECT id AS holder_id, managed_by AS owner_id
  FROM card_holders
  WHERE managed_by IS NOT NULL
  UNION
  SELECT holder_id, grantee_user_id AS owner_id
  FROM holder_shares
  WHERE status = 'active';

DROP VIEW IF EXISTS phase2_sync_holder_owners;
CREATE VIEW phase2_sync_holder_owners AS
  SELECT id AS holder_id, managed_by AS owner_id
  FROM card_holders
  WHERE managed_by IS NOT NULL
  UNION
  SELECT holder_id, grantee_user_id AS owner_id
  FROM holder_shares
  WHERE status = 'active';

-- ============================================================
-- 5. 目录表触发器：公共目录 owner_id = NULL，私有目录 owner_id = owner_user_id
-- ============================================================

DROP TRIGGER IF EXISTS trg_banks_insert;
DROP TRIGGER IF EXISTS trg_banks_update;
DROP TRIGGER IF EXISTS trg_banks_delete;

CREATE TRIGGER trg_banks_insert AFTER INSERT ON banks BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (NEW.owner_user_id, 'banks', NEW.id, 'upsert');
END;

CREATE TRIGGER trg_banks_update AFTER UPDATE ON banks BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.owner_user_id, 'banks', OLD.id, 'delete'
  WHERE OLD.owner_user_id IS NOT NEW.owner_user_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (NEW.owner_user_id, 'banks', NEW.id, 'upsert');
END;

CREATE TRIGGER trg_banks_delete AFTER DELETE ON banks BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (OLD.owner_user_id, 'banks', OLD.id, 'delete');
END;

DROP TRIGGER IF EXISTS trg_card_products_insert;
DROP TRIGGER IF EXISTS trg_card_products_update;
DROP TRIGGER IF EXISTS trg_card_products_delete;

CREATE TRIGGER trg_card_products_insert AFTER INSERT ON card_products BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (NEW.owner_user_id, 'card_products', NEW.id, 'upsert');
END;

CREATE TRIGGER trg_card_products_update AFTER UPDATE ON card_products BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.owner_user_id, 'card_products', OLD.id, 'delete'
  WHERE OLD.owner_user_id IS NOT NEW.owner_user_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (NEW.owner_user_id, 'card_products', NEW.id, 'upsert');
END;

CREATE TRIGGER trg_card_products_delete AFTER DELETE ON card_products BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (OLD.owner_user_id, 'card_products', OLD.id, 'delete');
END;

-- ============================================================
-- 6. 持卡人作用域全表同步触发器统一扇出至 sync_holder_owners
--    并补齐 0032 缺失的 bill_card_subtotals / credit_accounts 级联删除捕获
-- ============================================================

-- card_holders
DROP TRIGGER IF EXISTS trg_card_holders_update;
CREATE TRIGGER trg_card_holders_update AFTER UPDATE ON card_holders BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'card_holders', NEW.id, 'upsert'
  FROM sync_holder_owners o
  WHERE o.holder_id = NEW.id;
END;

-- credit_accounts
DROP TRIGGER IF EXISTS trg_credit_accounts_insert;
DROP TRIGGER IF EXISTS trg_credit_accounts_update;
DROP TRIGGER IF EXISTS trg_credit_accounts_delete;

CREATE TRIGGER trg_credit_accounts_insert AFTER INSERT ON credit_accounts BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_accounts', NEW.id, 'upsert'
  FROM sync_holder_owners o
  WHERE o.holder_id = NEW.holder_id;
END;

CREATE TRIGGER trg_credit_accounts_update AFTER UPDATE ON credit_accounts BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_accounts', NEW.id, 'upsert'
  FROM sync_holder_owners o
  WHERE o.holder_id = NEW.holder_id;
END;

CREATE TRIGGER trg_credit_accounts_delete AFTER DELETE ON credit_accounts BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_accounts', OLD.id, 'delete'
  FROM sync_holder_owners o
  WHERE o.holder_id = OLD.holder_id;
END;

-- credit_cards
DROP TRIGGER IF EXISTS trg_credit_cards_insert;
DROP TRIGGER IF EXISTS trg_credit_cards_update;
DROP TRIGGER IF EXISTS trg_credit_cards_delete;

CREATE TRIGGER trg_credit_cards_insert AFTER INSERT ON credit_cards BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_cards', NEW.id, 'upsert'
  FROM sync_holder_owners o
  WHERE o.holder_id = NEW.holder_id;
END;

CREATE TRIGGER trg_credit_cards_update AFTER UPDATE ON credit_cards BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_cards', NEW.id, 'upsert'
  FROM sync_holder_owners o
  WHERE o.holder_id = NEW.holder_id;
END;

CREATE TRIGGER trg_credit_cards_delete AFTER DELETE ON credit_cards BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_cards', OLD.id, 'delete'
  FROM sync_holder_owners o
  WHERE o.holder_id = OLD.holder_id;
END;

-- bills
DROP TRIGGER IF EXISTS trg_bills_insert;
DROP TRIGGER IF EXISTS trg_bills_update;
DROP TRIGGER IF EXISTS trg_bills_delete;

CREATE TRIGGER trg_bills_insert AFTER INSERT ON bills BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bills', NEW.id, 'upsert'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE cc.id = NEW.card_id;
END;

CREATE TRIGGER trg_bills_update AFTER UPDATE ON bills BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bills', NEW.id, 'upsert'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE cc.id = NEW.card_id;
END;

CREATE TRIGGER trg_bills_delete AFTER DELETE ON bills BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bills', OLD.id, 'delete'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE cc.id = OLD.card_id;
END;

-- bill_card_subtotals
DROP TRIGGER IF EXISTS trg_bill_card_subtotals_insert;
DROP TRIGGER IF EXISTS trg_bill_card_subtotals_update;
DROP TRIGGER IF EXISTS trg_bill_card_subtotals_delete;

CREATE TRIGGER trg_bill_card_subtotals_insert AFTER INSERT ON bill_card_subtotals BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_card_subtotals', NEW.id, 'upsert'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = NEW.bill_id;
END;

CREATE TRIGGER trg_bill_card_subtotals_update AFTER UPDATE ON bill_card_subtotals BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_card_subtotals', NEW.id, 'upsert'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = NEW.bill_id;
END;

CREATE TRIGGER trg_bill_card_subtotals_delete AFTER DELETE ON bill_card_subtotals BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_card_subtotals', OLD.id, 'delete'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = OLD.bill_id;
END;

-- payments
DROP TRIGGER IF EXISTS trg_payments_insert;
DROP TRIGGER IF EXISTS trg_payments_update;
DROP TRIGGER IF EXISTS trg_payments_delete;

CREATE TRIGGER trg_payments_insert AFTER INSERT ON payments BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'payments', NEW.id, 'upsert'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = NEW.bill_id;
END;

CREATE TRIGGER trg_payments_update AFTER UPDATE ON payments BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'payments', NEW.id, 'upsert'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = NEW.bill_id;
END;

CREATE TRIGGER trg_payments_delete AFTER DELETE ON payments BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'payments', OLD.id, 'delete'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = OLD.bill_id;
END;

-- bill_items
DROP TRIGGER IF EXISTS trg_bill_items_insert;
DROP TRIGGER IF EXISTS trg_bill_items_update;
DROP TRIGGER IF EXISTS trg_bill_items_delete;

CREATE TRIGGER trg_bill_items_insert AFTER INSERT ON bill_items BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_items', NEW.id, 'upsert'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = NEW.bill_id;
END;

CREATE TRIGGER trg_bill_items_update AFTER UPDATE ON bill_items BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_items', NEW.id, 'upsert'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = NEW.bill_id;
END;

CREATE TRIGGER trg_bill_items_delete AFTER DELETE ON bill_items BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_items', OLD.id, 'delete'
  FROM bills b
  JOIN credit_cards cc ON cc.id = b.card_id
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE b.id = OLD.bill_id;
END;

-- installment_plans
DROP TRIGGER IF EXISTS trg_installment_plans_insert;
DROP TRIGGER IF EXISTS trg_installment_plans_update;
DROP TRIGGER IF EXISTS trg_installment_plans_delete;

CREATE TRIGGER trg_installment_plans_insert AFTER INSERT ON installment_plans BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'installment_plans', NEW.id, 'upsert'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE cc.id = NEW.card_id;
END;

CREATE TRIGGER trg_installment_plans_update AFTER UPDATE ON installment_plans BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'installment_plans', NEW.id, 'upsert'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE cc.id = NEW.card_id;
END;

CREATE TRIGGER trg_installment_plans_delete AFTER DELETE ON installment_plans BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'installment_plans', OLD.id, 'delete'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  WHERE cc.id = OLD.card_id;
END;

-- 级联删除前置捕获触发器（BEFORE DELETE 捕获仍存在的子行与共享成员）
DROP TRIGGER IF EXISTS trg_bills_cascade_sync;
CREATE TRIGGER trg_bills_cascade_sync
BEFORE DELETE ON bills
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'payments', p.id, 'delete'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  JOIN payments p ON p.bill_id = OLD.id
  WHERE cc.id = OLD.card_id;
END;

DROP TRIGGER IF EXISTS trg_bills_cascade_sync_d3;
CREATE TRIGGER trg_bills_cascade_sync_d3
BEFORE DELETE ON bills
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_items', bi.id, 'delete'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  JOIN bill_items bi ON bi.bill_id = OLD.id
  WHERE cc.id = OLD.card_id;
END;

DROP TRIGGER IF EXISTS trg_bills_cascade_sync_subtotals;
CREATE TRIGGER trg_bills_cascade_sync_subtotals
BEFORE DELETE ON bills
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_card_subtotals', bcs.id, 'delete'
  FROM credit_cards cc
  JOIN sync_holder_owners o ON o.holder_id = cc.holder_id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = OLD.id
  WHERE cc.id = OLD.card_id;
END;

DROP TRIGGER IF EXISTS trg_credit_cards_cascade_sync;
CREATE TRIGGER trg_credit_cards_cascade_sync
BEFORE DELETE ON credit_cards
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'payments', p.id, 'delete'
  FROM sync_holder_owners o
  JOIN bills b ON b.card_id = OLD.id
  JOIN payments p ON p.bill_id = b.id
  WHERE o.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bills', b.id, 'delete'
  FROM sync_holder_owners o
  JOIN bills b ON b.card_id = OLD.id
  WHERE o.holder_id = OLD.holder_id;
END;

DROP TRIGGER IF EXISTS trg_credit_cards_cascade_sync_d3;
CREATE TRIGGER trg_credit_cards_cascade_sync_d3
BEFORE DELETE ON credit_cards
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_items', bi.id, 'delete'
  FROM sync_holder_owners o
  JOIN bills b ON b.card_id = OLD.id
  JOIN bill_items bi ON bi.bill_id = b.id
  WHERE o.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'installment_plans', ip.id, 'delete'
  FROM sync_holder_owners o
  JOIN installment_plans ip ON ip.card_id = OLD.id
  WHERE o.holder_id = OLD.holder_id;
END;

DROP TRIGGER IF EXISTS trg_credit_cards_cascade_sync_subtotals;
CREATE TRIGGER trg_credit_cards_cascade_sync_subtotals
BEFORE DELETE ON credit_cards
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_card_subtotals', bcs.id, 'delete'
  FROM sync_holder_owners o
  JOIN bills b ON b.card_id = OLD.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE o.holder_id = OLD.holder_id;
END;

DROP TRIGGER IF EXISTS trg_card_holders_cascade_sync;
CREATE TRIGGER trg_card_holders_cascade_sync
BEFORE DELETE ON card_holders
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'payments', p.id, 'delete'
  FROM sync_holder_owners o
  JOIN credit_cards cc ON cc.holder_id = OLD.id
  JOIN bills b ON b.card_id = cc.id
  JOIN payments p ON p.bill_id = b.id
  WHERE o.holder_id = OLD.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bills', b.id, 'delete'
  FROM sync_holder_owners o
  JOIN credit_cards cc ON cc.holder_id = OLD.id
  JOIN bills b ON b.card_id = cc.id
  WHERE o.holder_id = OLD.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_cards', cc.id, 'delete'
  FROM sync_holder_owners o
  JOIN credit_cards cc ON cc.holder_id = OLD.id
  WHERE o.holder_id = OLD.id;

  -- holder_shares 行将在 ON DELETE CASCADE 中移除，需在 BEFORE DELETE 提前向共享成员发 card_holders 删除墓碑；
  -- 主属主 OLD.managed_by 由 AFTER DELETE trg_card_holders_delete 写入，避免重复。
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT hs.grantee_user_id, 'card_holders', OLD.id, 'delete'
  FROM holder_shares hs
  WHERE hs.holder_id = OLD.id
    AND hs.status = 'active'
    AND hs.grantee_user_id IS NOT OLD.managed_by;
END;

DROP TRIGGER IF EXISTS trg_card_holders_cascade_sync_d3;
CREATE TRIGGER trg_card_holders_cascade_sync_d3
BEFORE DELETE ON card_holders
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_items', bi.id, 'delete'
  FROM sync_holder_owners o
  JOIN credit_cards cc ON cc.holder_id = OLD.id
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_items bi ON bi.bill_id = b.id
  WHERE o.holder_id = OLD.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'installment_plans', ip.id, 'delete'
  FROM sync_holder_owners o
  JOIN credit_cards cc ON cc.holder_id = OLD.id
  JOIN installment_plans ip ON ip.card_id = cc.id
  WHERE o.holder_id = OLD.id;
END;

DROP TRIGGER IF EXISTS trg_card_holders_cascade_sync_accounts_subtotals;
CREATE TRIGGER trg_card_holders_cascade_sync_accounts_subtotals
BEFORE DELETE ON card_holders
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'bill_card_subtotals', bcs.id, 'delete'
  FROM sync_holder_owners o
  JOIN credit_cards cc ON cc.holder_id = OLD.id
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE o.holder_id = OLD.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o.owner_id, 'credit_accounts', ca.id, 'delete'
  FROM sync_holder_owners o
  JOIN credit_accounts ca ON ca.holder_id = OLD.id
  WHERE o.holder_id = OLD.id;
END;

-- 归属转移触发器（遵循 managed_by ∪ active holder_shares，废弃 auth_user_id 隐式联动）
DROP TRIGGER IF EXISTS trg_card_holders_transfer_sync;
CREATE TRIGGER trg_card_holders_transfer_sync
AFTER UPDATE OF managed_by ON card_holders
WHEN OLD.managed_by IS NOT NEW.managed_by
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'payments', p.id, 'delete'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN payments p ON p.bill_id = b.id
  WHERE cc.holder_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'bill_card_subtotals', bcs.id, 'delete'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE cc.holder_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'bills', b.id, 'delete'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  WHERE cc.holder_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'credit_cards', cc.id, 'delete'
  FROM credit_cards cc
  WHERE cc.holder_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'credit_accounts', ca.id, 'delete'
  FROM credit_accounts ca
  WHERE ca.holder_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'card_holders', OLD.id, 'delete'
  WHERE NOT EXISTS (
    SELECT 1 FROM holder_shares hs
    WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
  );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, 'credit_accounts', ca.id, 'upsert'
  FROM credit_accounts ca
  WHERE ca.holder_id = NEW.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, 'credit_cards', cc.id, 'upsert'
  FROM credit_cards cc
  WHERE cc.holder_id = NEW.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, 'bills', b.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  WHERE cc.holder_id = NEW.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, 'bill_card_subtotals', bcs.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE cc.holder_id = NEW.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, 'payments', p.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN payments p ON p.bill_id = b.id
  WHERE cc.holder_id = NEW.id;
END;

DROP TRIGGER IF EXISTS trg_card_holders_transfer_sync_d3;
CREATE TRIGGER trg_card_holders_transfer_sync_d3
AFTER UPDATE OF managed_by ON card_holders
WHEN OLD.managed_by IS NOT NEW.managed_by
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'bill_items', bi.id, 'delete'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_items bi ON bi.bill_id = b.id
  WHERE cc.holder_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'installment_plans', ip.id, 'delete'
  FROM credit_cards cc
  JOIN installment_plans ip ON ip.card_id = cc.id
  WHERE cc.holder_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, 'bill_items', bi.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_items bi ON bi.bill_id = b.id
  WHERE cc.holder_id = NEW.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, 'installment_plans', ip.id, 'upsert'
  FROM credit_cards cc
  JOIN installment_plans ip ON ip.card_id = cc.id
  WHERE cc.holder_id = NEW.id;
END;

DROP TRIGGER IF EXISTS trg_phase2_holder_transfer;
CREATE TRIGGER trg_phase2_holder_transfer
AFTER UPDATE OF managed_by ON card_holders
WHEN OLD.managed_by IS NOT NEW.managed_by
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, r.tbl, r.row_id, 'delete'
  FROM phase2_sync_holder_activity_rows r
  WHERE r.holder_id = NEW.id
    AND (r.row_user_id IS NULL OR r.row_user_id = OLD.managed_by)
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    )
  ORDER BY CASE r.tbl
    WHEN 'opportunity_tasks' THEN 1
    WHEN 'opportunity_task_cycles' THEN 2
    WHEN 'opportunity_fulfillments' THEN 4
    ELSE 3 END DESC;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, r.tbl, r.row_id, 'delete'
  FROM phase2_sync_holder_account_rows r
  WHERE r.holder_id = NEW.id
    AND (r.row_user_id IS NULL OR r.row_user_id = OLD.managed_by)
    AND NOT EXISTS (
      SELECT 1 FROM holder_shares hs
      WHERE hs.holder_id = NEW.id AND hs.grantee_user_id = OLD.managed_by AND hs.status = 'active'
    )
  ORDER BY CASE r.tbl
    WHEN 'opportunity_definitions' THEN 1
    WHEN 'opportunity_rule_versions' THEN 2
    WHEN 'opportunity_accounts' THEN 3
    WHEN 'opportunity_account_cards' THEN 4
    ELSE 5 END DESC;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, r.tbl, r.row_id, 'upsert'
  FROM phase2_sync_holder_account_rows r
  WHERE r.holder_id = NEW.id
    AND (r.row_user_id IS NULL OR r.row_user_id = NEW.managed_by)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_definitions' THEN 1
    WHEN 'opportunity_rule_versions' THEN 2
    WHEN 'opportunity_accounts' THEN 3
    WHEN 'opportunity_account_cards' THEN 4
    ELSE 5 END;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.managed_by, r.tbl, r.row_id, 'upsert'
  FROM phase2_sync_holder_activity_rows r
  WHERE r.holder_id = NEW.id
    AND (r.row_user_id IS NULL OR r.row_user_id = NEW.managed_by)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_tasks' THEN 1
    WHEN 'opportunity_task_cycles' THEN 2
    WHEN 'opportunity_fulfillments' THEN 4
    ELSE 3 END;
END;

DROP TRIGGER IF EXISTS trg_credit_cards_transfer_sync;
CREATE TRIGGER trg_credit_cards_transfer_sync
AFTER UPDATE OF holder_id ON credit_cards
WHEN OLD.holder_id IS NOT NEW.holder_id
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'payments', p.id, 'delete'
  FROM sync_holder_owners o_old
  JOIN bills b ON b.card_id = NEW.id
  JOIN payments p ON p.bill_id = b.id
  WHERE o_old.holder_id = OLD.holder_id
    AND o_old.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = NEW.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'bill_card_subtotals', bcs.id, 'delete'
  FROM sync_holder_owners o_old
  JOIN bills b ON b.card_id = NEW.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE o_old.holder_id = OLD.holder_id
    AND o_old.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = NEW.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'bills', b.id, 'delete'
  FROM sync_holder_owners o_old
  JOIN bills b ON b.card_id = NEW.id
  WHERE o_old.holder_id = OLD.holder_id
    AND o_old.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = NEW.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'credit_cards', OLD.id, 'delete'
  FROM sync_holder_owners o_old
  WHERE o_old.holder_id = OLD.holder_id
    AND o_old.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = NEW.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_new.owner_id, 'bills', b.id, 'upsert'
  FROM sync_holder_owners o_new
  JOIN bills b ON b.card_id = NEW.id
  WHERE o_new.holder_id = NEW.holder_id
    AND o_new.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = OLD.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_new.owner_id, 'bill_card_subtotals', bcs.id, 'upsert'
  FROM sync_holder_owners o_new
  JOIN bills b ON b.card_id = NEW.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE o_new.holder_id = NEW.holder_id
    AND o_new.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = OLD.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_new.owner_id, 'payments', p.id, 'upsert'
  FROM sync_holder_owners o_new
  JOIN bills b ON b.card_id = NEW.id
  JOIN payments p ON p.bill_id = b.id
  WHERE o_new.holder_id = NEW.holder_id
    AND o_new.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = OLD.holder_id);
END;

DROP TRIGGER IF EXISTS trg_credit_cards_transfer_sync_d3;
CREATE TRIGGER trg_credit_cards_transfer_sync_d3
AFTER UPDATE OF holder_id ON credit_cards
WHEN OLD.holder_id IS NOT NEW.holder_id
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'bill_items', bi.id, 'delete'
  FROM sync_holder_owners o_old
  JOIN bills b ON b.card_id = NEW.id
  JOIN bill_items bi ON bi.bill_id = b.id
  WHERE o_old.holder_id = OLD.holder_id
    AND o_old.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = NEW.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'installment_plans', ip.id, 'delete'
  FROM sync_holder_owners o_old
  JOIN installment_plans ip ON ip.card_id = NEW.id
  WHERE o_old.holder_id = OLD.holder_id
    AND o_old.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = NEW.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_new.owner_id, 'bill_items', bi.id, 'upsert'
  FROM sync_holder_owners o_new
  JOIN bills b ON b.card_id = NEW.id
  JOIN bill_items bi ON bi.bill_id = b.id
  WHERE o_new.holder_id = NEW.holder_id
    AND o_new.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = OLD.holder_id);

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_new.owner_id, 'installment_plans', ip.id, 'upsert'
  FROM sync_holder_owners o_new
  JOIN installment_plans ip ON ip.card_id = NEW.id
  WHERE o_new.holder_id = NEW.holder_id
    AND o_new.owner_id NOT IN (SELECT owner_id FROM sync_holder_owners WHERE holder_id = OLD.holder_id);
END;

DROP TRIGGER IF EXISTS trg_bill_items_transfer_sync_d3;
CREATE TRIGGER trg_bill_items_transfer_sync_d3
AFTER UPDATE OF bill_id ON bill_items
WHEN OLD.bill_id IS NOT NEW.bill_id
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'bill_items', OLD.id, 'delete'
  FROM bills b_old
  JOIN credit_cards cc_old ON cc_old.id = b_old.card_id
  JOIN sync_holder_owners o_old ON o_old.holder_id = cc_old.holder_id
  WHERE b_old.id = OLD.bill_id
    AND o_old.owner_id NOT IN (
      SELECT o_new.owner_id
      FROM bills b_new
      JOIN credit_cards cc_new ON cc_new.id = b_new.card_id
      JOIN sync_holder_owners o_new ON o_new.holder_id = cc_new.holder_id
      WHERE b_new.id = NEW.bill_id
    );
END;

DROP TRIGGER IF EXISTS trg_installment_plans_transfer_sync_d3;
CREATE TRIGGER trg_installment_plans_transfer_sync_d3
AFTER UPDATE OF card_id ON installment_plans
WHEN OLD.card_id IS NOT NEW.card_id
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'installment_plans', OLD.id, 'delete'
  FROM credit_cards cc_old
  JOIN sync_holder_owners o_old ON o_old.holder_id = cc_old.holder_id
  WHERE cc_old.id = OLD.card_id
    AND o_old.owner_id NOT IN (
      SELECT o_new.owner_id
      FROM credit_cards cc_new
      JOIN sync_holder_owners o_new ON o_new.holder_id = cc_new.holder_id
      WHERE cc_new.id = NEW.card_id
    );
END;

DROP TRIGGER IF EXISTS trg_bills_transfer_sync_d3;
CREATE TRIGGER trg_bills_transfer_sync_d3
AFTER UPDATE OF card_id ON bills
WHEN OLD.card_id IS NOT NEW.card_id
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_old.owner_id, 'bill_items', bi.id, 'delete'
  FROM bill_items bi
  JOIN credit_cards old_card ON old_card.id = OLD.card_id
  JOIN sync_holder_owners o_old ON o_old.holder_id = old_card.holder_id
  WHERE bi.bill_id = NEW.id
    AND o_old.owner_id NOT IN (
      SELECT o_new.owner_id
      FROM credit_cards new_card
      JOIN sync_holder_owners o_new ON o_new.holder_id = new_card.holder_id
      WHERE new_card.id = NEW.card_id
    );

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT o_new.owner_id, 'bill_items', bi.id, 'upsert'
  FROM bill_items bi
  JOIN credit_cards new_card ON new_card.id = NEW.card_id
  JOIN sync_holder_owners o_new ON o_new.holder_id = new_card.holder_id
  WHERE bi.bill_id = NEW.id
    AND o_new.owner_id NOT IN (
      SELECT o_old.owner_id
      FROM credit_cards old_card
      JOIN sync_holder_owners o_old ON o_old.holder_id = old_card.holder_id
      WHERE old_card.id = OLD.card_id
    );
END;

-- ============================================================
-- 7. holder_shares 授权生效 / 撤回同步扇出触发器
-- ============================================================

DROP TRIGGER IF EXISTS trg_holder_shares_sync_insert;
CREATE TRIGGER trg_holder_shares_sync_insert
AFTER INSERT ON holder_shares
WHEN NEW.status = 'active'
  AND EXISTS (
    SELECT 1 FROM card_holders ch
    WHERE ch.id = NEW.holder_id AND ch.managed_by IS NOT NEW.grantee_user_id
  )
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (NEW.grantee_user_id, 'card_holders', NEW.holder_id, 'upsert');

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'credit_accounts', ca.id, 'upsert'
  FROM credit_accounts ca WHERE ca.holder_id = NEW.holder_id ORDER BY ca.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'credit_cards', cc.id, 'upsert'
  FROM credit_cards cc WHERE cc.holder_id = NEW.holder_id ORDER BY cc.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'bills', b.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY b.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'bill_card_subtotals', bcs.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY bcs.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'payments', p.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN payments p ON p.bill_id = b.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY p.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'bill_items', bi.id, 'upsert'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_items bi ON bi.bill_id = b.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY bi.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'installment_plans', ip.id, 'upsert'
  FROM credit_cards cc
  JOIN installment_plans ip ON ip.card_id = cc.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY ip.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, r.tbl, r.row_id, 'upsert'
  FROM phase2_sync_holder_account_rows r
  WHERE r.holder_id = NEW.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = NEW.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_definitions' THEN 1
    WHEN 'opportunity_rule_versions' THEN 2
    WHEN 'opportunity_accounts' THEN 3
    WHEN 'opportunity_account_cards' THEN 4
    ELSE 5 END;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, r.tbl, r.row_id, 'upsert'
  FROM phase2_sync_holder_activity_rows r
  WHERE r.holder_id = NEW.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = NEW.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_tasks' THEN 1
    WHEN 'opportunity_task_cycles' THEN 2
    WHEN 'opportunity_fulfillments' THEN 4
    ELSE 3 END;
END;

DROP TRIGGER IF EXISTS trg_holder_shares_sync_before_update;
CREATE TRIGGER trg_holder_shares_sync_before_update
BEFORE UPDATE OF holder_id, grantee_user_id, status ON holder_shares
WHEN OLD.status = 'active'
  AND (
    NEW.status != 'active'
    OR NEW.holder_id IS NOT OLD.holder_id
    OR NEW.grantee_user_id IS NOT OLD.grantee_user_id
  )
  AND EXISTS (
    SELECT 1 FROM card_holders ch
    WHERE ch.id = OLD.holder_id AND ch.managed_by IS NOT OLD.grantee_user_id
  )
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, r.tbl, r.row_id, 'delete'
  FROM phase2_sync_holder_activity_rows r
  WHERE r.holder_id = OLD.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = OLD.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_tasks' THEN 1
    WHEN 'opportunity_task_cycles' THEN 2
    WHEN 'opportunity_fulfillments' THEN 4
    ELSE 3 END DESC;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, r.tbl, r.row_id, 'delete'
  FROM phase2_sync_holder_account_rows r
  WHERE r.holder_id = OLD.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = OLD.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_definitions' THEN 1
    WHEN 'opportunity_rule_versions' THEN 2
    WHEN 'opportunity_accounts' THEN 3
    WHEN 'opportunity_account_cards' THEN 4
    ELSE 5 END DESC;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'payments', p.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN payments p ON p.bill_id = b.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'bill_items', bi.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_items bi ON bi.bill_id = b.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'bill_card_subtotals', bcs.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'bills', b.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'installment_plans', ip.id, 'delete'
  FROM credit_cards cc JOIN installment_plans ip ON ip.card_id = cc.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'credit_cards', cc.id, 'delete'
  FROM credit_cards cc WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'credit_accounts', ca.id, 'delete'
  FROM credit_accounts ca WHERE ca.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (OLD.grantee_user_id, 'card_holders', OLD.holder_id, 'delete');
END;

DROP TRIGGER IF EXISTS trg_holder_shares_sync_after_update;
CREATE TRIGGER trg_holder_shares_sync_after_update
AFTER UPDATE OF holder_id, grantee_user_id, status ON holder_shares
WHEN NEW.status = 'active'
  AND (
    OLD.status != 'active'
    OR NEW.holder_id IS NOT OLD.holder_id
    OR NEW.grantee_user_id IS NOT OLD.grantee_user_id
  )
  AND EXISTS (
    SELECT 1 FROM card_holders ch
    WHERE ch.id = NEW.holder_id AND ch.managed_by IS NOT NEW.grantee_user_id
  )
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (NEW.grantee_user_id, 'card_holders', NEW.holder_id, 'upsert');

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'credit_accounts', ca.id, 'upsert'
  FROM credit_accounts ca WHERE ca.holder_id = NEW.holder_id ORDER BY ca.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'credit_cards', cc.id, 'upsert'
  FROM credit_cards cc WHERE cc.holder_id = NEW.holder_id ORDER BY cc.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'bills', b.id, 'upsert'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY b.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'bill_card_subtotals', bcs.id, 'upsert'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY bcs.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'payments', p.id, 'upsert'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN payments p ON p.bill_id = b.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY p.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'bill_items', bi.id, 'upsert'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_items bi ON bi.bill_id = b.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY bi.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, 'installment_plans', ip.id, 'upsert'
  FROM credit_cards cc JOIN installment_plans ip ON ip.card_id = cc.id
  WHERE cc.holder_id = NEW.holder_id ORDER BY ip.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, r.tbl, r.row_id, 'upsert'
  FROM phase2_sync_holder_account_rows r
  WHERE r.holder_id = NEW.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = NEW.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_definitions' THEN 1
    WHEN 'opportunity_rule_versions' THEN 2
    WHEN 'opportunity_accounts' THEN 3
    WHEN 'opportunity_account_cards' THEN 4
    ELSE 5 END;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT NEW.grantee_user_id, r.tbl, r.row_id, 'upsert'
  FROM phase2_sync_holder_activity_rows r
  WHERE r.holder_id = NEW.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = NEW.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_tasks' THEN 1
    WHEN 'opportunity_task_cycles' THEN 2
    WHEN 'opportunity_fulfillments' THEN 4
    ELSE 3 END;
END;

DROP TRIGGER IF EXISTS trg_holder_shares_sync_delete;
CREATE TRIGGER trg_holder_shares_sync_delete
AFTER DELETE ON holder_shares
WHEN OLD.status = 'active'
  AND EXISTS (
    SELECT 1 FROM card_holders ch
    WHERE ch.id = OLD.holder_id AND ch.managed_by IS NOT OLD.grantee_user_id
  )
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, r.tbl, r.row_id, 'delete'
  FROM phase2_sync_holder_activity_rows r
  WHERE r.holder_id = OLD.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = OLD.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_tasks' THEN 1
    WHEN 'opportunity_task_cycles' THEN 2
    WHEN 'opportunity_fulfillments' THEN 4
    ELSE 3 END DESC;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, r.tbl, r.row_id, 'delete'
  FROM phase2_sync_holder_account_rows r
  WHERE r.holder_id = OLD.holder_id
    AND (r.row_user_id IS NULL OR r.row_user_id = OLD.grantee_user_id)
  ORDER BY CASE r.tbl
    WHEN 'opportunity_definitions' THEN 1
    WHEN 'opportunity_rule_versions' THEN 2
    WHEN 'opportunity_accounts' THEN 3
    WHEN 'opportunity_account_cards' THEN 4
    ELSE 5 END DESC;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'payments', p.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN payments p ON p.bill_id = b.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'bill_items', bi.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_items bi ON bi.bill_id = b.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'bill_card_subtotals', bcs.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'bills', b.id, 'delete'
  FROM credit_cards cc JOIN bills b ON b.card_id = cc.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'installment_plans', ip.id, 'delete'
  FROM credit_cards cc JOIN installment_plans ip ON ip.card_id = cc.id
  WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'credit_cards', cc.id, 'delete'
  FROM credit_cards cc WHERE cc.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.grantee_user_id, 'credit_accounts', ca.id, 'delete'
  FROM credit_accounts ca WHERE ca.holder_id = OLD.holder_id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  VALUES (OLD.grantee_user_id, 'card_holders', OLD.holder_id, 'delete');
END;

-- ============================================================
-- Rollback (execute in order after reverting Worker code)
-- ============================================================
-- rollback: DROP TRIGGER IF EXISTS trg_holder_shares_sync_delete;
-- rollback: DROP TRIGGER IF EXISTS trg_holder_shares_sync_after_update;
-- rollback: DROP TRIGGER IF EXISTS trg_holder_shares_sync_before_update;
-- rollback: DROP TRIGGER IF EXISTS trg_holder_shares_sync_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_card_holders_cascade_sync_accounts_subtotals;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_cascade_sync_subtotals;
-- rollback: DROP TRIGGER IF EXISTS trg_bills_cascade_sync_subtotals;
-- rollback: DROP TRIGGER IF EXISTS trg_banks_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_banks_update;
-- rollback: DROP TRIGGER IF EXISTS trg_banks_delete;
-- rollback: CREATE TRIGGER trg_banks_insert AFTER INSERT ON banks BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NULL, 'banks', NEW.id, 'upsert'); END;
-- rollback: CREATE TRIGGER trg_banks_update AFTER UPDATE ON banks BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NULL, 'banks', NEW.id, 'upsert'); END;
-- rollback: CREATE TRIGGER trg_banks_delete AFTER DELETE ON banks BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NULL, 'banks', OLD.id, 'delete'); END;
-- rollback: DROP TRIGGER IF EXISTS trg_card_products_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_card_products_update;
-- rollback: DROP TRIGGER IF EXISTS trg_card_products_delete;
-- rollback: CREATE TRIGGER trg_card_products_insert AFTER INSERT ON card_products BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NULL, 'card_products', NEW.id, 'upsert'); END;
-- rollback: CREATE TRIGGER trg_card_products_update AFTER UPDATE ON card_products BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NULL, 'card_products', NEW.id, 'upsert'); END;
-- rollback: CREATE TRIGGER trg_card_products_delete AFTER DELETE ON card_products BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NULL, 'card_products', OLD.id, 'delete'); END;
-- rollback: DROP TRIGGER IF EXISTS trg_card_holders_update;
-- rollback: CREATE TRIGGER trg_card_holders_update AFTER UPDATE ON card_holders BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.managed_by, 'card_holders', NEW.id, 'upsert'); END;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_accounts_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_accounts_update;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_accounts_delete;
-- rollback: CREATE TRIGGER trg_credit_accounts_insert AFTER INSERT ON credit_accounts BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'credit_accounts', NEW.id, 'upsert' FROM card_holders ch WHERE ch.id = NEW.holder_id; END;
-- rollback: CREATE TRIGGER trg_credit_accounts_update AFTER UPDATE ON credit_accounts BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'credit_accounts', NEW.id, 'upsert' FROM card_holders ch WHERE ch.id = NEW.holder_id; END;
-- rollback: CREATE TRIGGER trg_credit_accounts_delete AFTER DELETE ON credit_accounts BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'credit_accounts', OLD.id, 'delete' FROM card_holders ch WHERE ch.id = OLD.holder_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_update;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_delete;
-- rollback: CREATE TRIGGER trg_credit_cards_insert AFTER INSERT ON credit_cards BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'credit_cards', NEW.id, 'upsert' FROM card_holders ch WHERE ch.id = NEW.holder_id; END;
-- rollback: CREATE TRIGGER trg_credit_cards_update AFTER UPDATE ON credit_cards BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'credit_cards', NEW.id, 'upsert' FROM card_holders ch WHERE ch.id = NEW.holder_id; END;
-- rollback: CREATE TRIGGER trg_credit_cards_delete AFTER DELETE ON credit_cards BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'credit_cards', OLD.id, 'delete' FROM card_holders ch WHERE ch.id = OLD.holder_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_bills_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_bills_update;
-- rollback: DROP TRIGGER IF EXISTS trg_bills_delete;
-- rollback: CREATE TRIGGER trg_bills_insert AFTER INSERT ON bills BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bills', NEW.id, 'upsert' FROM credit_cards cc JOIN card_holders ch ON cc.holder_id = ch.id WHERE cc.id = NEW.card_id; END;
-- rollback: CREATE TRIGGER trg_bills_update AFTER UPDATE ON bills BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bills', NEW.id, 'upsert' FROM credit_cards cc JOIN card_holders ch ON cc.holder_id = ch.id WHERE cc.id = NEW.card_id; END;
-- rollback: CREATE TRIGGER trg_bills_delete AFTER DELETE ON bills BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bills', OLD.id, 'delete' FROM credit_cards cc JOIN card_holders ch ON cc.holder_id = ch.id WHERE cc.id = OLD.card_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_bill_card_subtotals_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_bill_card_subtotals_update;
-- rollback: DROP TRIGGER IF EXISTS trg_bill_card_subtotals_delete;
-- rollback: CREATE TRIGGER trg_bill_card_subtotals_insert AFTER INSERT ON bill_card_subtotals BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_card_subtotals', NEW.id, 'upsert' FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = NEW.bill_id; END;
-- rollback: CREATE TRIGGER trg_bill_card_subtotals_update AFTER UPDATE ON bill_card_subtotals BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_card_subtotals', NEW.id, 'upsert' FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = NEW.bill_id; END;
-- rollback: CREATE TRIGGER trg_bill_card_subtotals_delete AFTER DELETE ON bill_card_subtotals BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_card_subtotals', OLD.id, 'delete' FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = OLD.bill_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_payments_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_payments_update;
-- rollback: DROP TRIGGER IF EXISTS trg_payments_delete;
-- rollback: CREATE TRIGGER trg_payments_insert AFTER INSERT ON payments BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'payments', NEW.id, 'upsert' FROM bills b JOIN credit_cards cc ON b.card_id = cc.id JOIN card_holders ch ON cc.holder_id = ch.id WHERE b.id = NEW.bill_id; END;
-- rollback: CREATE TRIGGER trg_payments_update AFTER UPDATE ON payments BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'payments', NEW.id, 'upsert' FROM bills b JOIN credit_cards cc ON b.card_id = cc.id JOIN card_holders ch ON cc.holder_id = ch.id WHERE b.id = NEW.bill_id; END;
-- rollback: CREATE TRIGGER trg_payments_delete AFTER DELETE ON payments BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'payments', OLD.id, 'delete' FROM bills b JOIN credit_cards cc ON b.card_id = cc.id JOIN card_holders ch ON cc.holder_id = ch.id WHERE b.id = OLD.bill_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_bill_items_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_bill_items_update;
-- rollback: DROP TRIGGER IF EXISTS trg_bill_items_delete;
-- rollback: CREATE TRIGGER trg_bill_items_insert AFTER INSERT ON bill_items BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_items', NEW.id, 'upsert' FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = NEW.bill_id; END;
-- rollback: CREATE TRIGGER trg_bill_items_update AFTER UPDATE ON bill_items BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_items', NEW.id, 'upsert' FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = NEW.bill_id; END;
-- rollback: CREATE TRIGGER trg_bill_items_delete AFTER DELETE ON bill_items BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_items', OLD.id, 'delete' FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = OLD.bill_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_installment_plans_insert;
-- rollback: DROP TRIGGER IF EXISTS trg_installment_plans_update;
-- rollback: DROP TRIGGER IF EXISTS trg_installment_plans_delete;
-- rollback: CREATE TRIGGER trg_installment_plans_insert AFTER INSERT ON installment_plans BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'installment_plans', NEW.id, 'upsert' FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE cc.id = NEW.card_id; END;
-- rollback: CREATE TRIGGER trg_installment_plans_update AFTER UPDATE ON installment_plans BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'installment_plans', NEW.id, 'upsert' FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE cc.id = NEW.card_id; END;
-- rollback: CREATE TRIGGER trg_installment_plans_delete AFTER DELETE ON installment_plans BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'installment_plans', OLD.id, 'delete' FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE cc.id = OLD.card_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_bills_cascade_sync;
-- rollback: CREATE TRIGGER trg_bills_cascade_sync BEFORE DELETE ON bills BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'payments', p.id, 'delete' FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id JOIN payments p ON p.bill_id = OLD.id WHERE cc.id = OLD.card_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_bills_cascade_sync_d3;
-- rollback: CREATE TRIGGER trg_bills_cascade_sync_d3 BEFORE DELETE ON bills BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_items', bi.id, 'delete' FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id JOIN bill_items bi ON bi.bill_id = OLD.id WHERE cc.id = OLD.card_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_cascade_sync;
-- rollback: CREATE TRIGGER trg_credit_cards_cascade_sync BEFORE DELETE ON credit_cards BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'payments', p.id, 'delete' FROM card_holders ch JOIN bills b ON b.card_id = OLD.id JOIN payments p ON p.bill_id = b.id WHERE ch.id = OLD.holder_id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bills', b.id, 'delete' FROM card_holders ch JOIN bills b ON b.card_id = OLD.id WHERE ch.id = OLD.holder_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_cascade_sync_d3;
-- rollback: CREATE TRIGGER trg_credit_cards_cascade_sync_d3 BEFORE DELETE ON credit_cards BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_items', bi.id, 'delete' FROM card_holders ch JOIN bills b ON b.card_id = OLD.id JOIN bill_items bi ON bi.bill_id = b.id WHERE ch.id = OLD.holder_id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'installment_plans', ip.id, 'delete' FROM card_holders ch JOIN installment_plans ip ON ip.card_id = OLD.id WHERE ch.id = OLD.holder_id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_card_holders_cascade_sync;
-- rollback: CREATE TRIGGER trg_card_holders_cascade_sync BEFORE DELETE ON card_holders BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'payments', p.id, 'delete' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN payments p ON p.bill_id = b.id WHERE cc.holder_id = OLD.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'bills', b.id, 'delete' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id WHERE cc.holder_id = OLD.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'credit_cards', cc.id, 'delete' FROM credit_cards cc WHERE cc.holder_id = OLD.id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_card_holders_cascade_sync_d3;
-- rollback: CREATE TRIGGER trg_card_holders_cascade_sync_d3 BEFORE DELETE ON card_holders BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'bill_items', bi.id, 'delete' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_items bi ON bi.bill_id = b.id WHERE cc.holder_id = OLD.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'installment_plans', ip.id, 'delete' FROM credit_cards cc JOIN installment_plans ip ON ip.card_id = cc.id WHERE cc.holder_id = OLD.id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_card_holders_transfer_sync;
-- rollback: CREATE TRIGGER trg_card_holders_transfer_sync AFTER UPDATE OF managed_by ON card_holders WHEN OLD.managed_by IS NOT NEW.managed_by BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'payments', p.id, 'delete' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN payments p ON p.bill_id = b.id WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'bills', b.id, 'delete' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'credit_cards', cc.id, 'delete' FROM credit_cards cc WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (OLD.managed_by, 'card_holders', OLD.id, 'delete'); INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT NEW.managed_by, 'credit_cards', cc.id, 'upsert' FROM credit_cards cc WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT NEW.managed_by, 'bills', b.id, 'upsert' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT NEW.managed_by, 'payments', p.id, 'upsert' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN payments p ON p.bill_id = b.id WHERE cc.holder_id = NEW.id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_card_holders_transfer_sync_d3;
-- rollback: CREATE TRIGGER trg_card_holders_transfer_sync_d3 AFTER UPDATE OF managed_by ON card_holders WHEN OLD.managed_by IS NOT NEW.managed_by BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'bill_items', bi.id, 'delete' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_items bi ON bi.bill_id = b.id WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT OLD.managed_by, 'installment_plans', ip.id, 'delete' FROM credit_cards cc JOIN installment_plans ip ON ip.card_id = cc.id WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT NEW.managed_by, 'bill_items', bi.id, 'upsert' FROM credit_cards cc JOIN bills b ON b.card_id = cc.id JOIN bill_items bi ON bi.bill_id = b.id WHERE cc.holder_id = NEW.id; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT NEW.managed_by, 'installment_plans', ip.id, 'upsert' FROM credit_cards cc JOIN installment_plans ip ON ip.card_id = cc.id WHERE cc.holder_id = NEW.id; END;
-- rollback: DROP TRIGGER IF EXISTS trg_phase2_holder_transfer;
-- rollback: CREATE TRIGGER trg_phase2_holder_transfer AFTER UPDATE OF created_by, managed_by, auth_user_id ON card_holders WHEN OLD.created_by IS NOT NEW.created_by OR OLD.managed_by IS NOT NEW.managed_by OR OLD.auth_user_id IS NOT NEW.auth_user_id BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT u.id, r.tbl, r.row_id, 'delete' FROM users u CROSS JOIN phase2_sync_holder_activity_rows r WHERE u.id IN (OLD.created_by, OLD.managed_by, OLD.auth_user_id) AND u.id IS NOT NEW.created_by AND u.id IS NOT NEW.managed_by AND u.id IS NOT NEW.auth_user_id AND r.holder_id = NEW.id AND (r.row_user_id IS NULL OR r.row_user_id = u.id); INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT u.id, r.tbl, r.row_id, 'delete' FROM users u CROSS JOIN phase2_sync_holder_account_rows r WHERE u.id IN (OLD.created_by, OLD.managed_by, OLD.auth_user_id) AND u.id IS NOT NEW.created_by AND u.id IS NOT NEW.managed_by AND u.id IS NOT NEW.auth_user_id AND r.holder_id = NEW.id AND (r.row_user_id IS NULL OR r.row_user_id = u.id); INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT u.id, r.tbl, r.row_id, 'upsert' FROM users u CROSS JOIN phase2_sync_holder_account_rows r WHERE u.id IN (NEW.created_by, NEW.managed_by, NEW.auth_user_id) AND ((u.id IS OLD.created_by OR u.id IS OLD.managed_by) IS NOT (u.id IS NEW.created_by OR u.id IS NEW.managed_by) OR (u.id IS OLD.auth_user_id) IS NOT (u.id IS NEW.auth_user_id)) AND r.holder_id = NEW.id AND (r.row_user_id IS NULL OR r.row_user_id = u.id); INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT u.id, r.tbl, r.row_id, 'upsert' FROM users u CROSS JOIN phase2_sync_holder_activity_rows r WHERE u.id IN (NEW.created_by, NEW.managed_by, NEW.auth_user_id) AND ((u.id IS OLD.created_by OR u.id IS OLD.managed_by) IS NOT (u.id IS NEW.created_by OR u.id IS NEW.managed_by) OR (u.id IS OLD.auth_user_id) IS NOT (u.id IS NEW.auth_user_id)) AND r.holder_id = NEW.id AND (r.row_user_id IS NULL OR r.row_user_id = u.id); END;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_transfer_sync;
-- rollback: CREATE TRIGGER trg_credit_cards_transfer_sync AFTER UPDATE OF holder_id ON credit_cards WHEN OLD.holder_id IS NOT NEW.holder_id BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT old_ch.managed_by, 'payments', p.id, 'delete' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN bills b ON b.card_id = NEW.id JOIN payments p ON p.bill_id = b.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT old_ch.managed_by, 'bills', b.id, 'delete' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN bills b ON b.card_id = NEW.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT old_ch.managed_by, 'credit_cards', OLD.id, 'delete' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT new_ch.managed_by, 'bills', b.id, 'upsert' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN bills b ON b.card_id = NEW.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT new_ch.managed_by, 'payments', p.id, 'upsert' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN bills b ON b.card_id = NEW.id JOIN payments p ON p.bill_id = b.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; END;
-- rollback: DROP TRIGGER IF EXISTS trg_credit_cards_transfer_sync_d3;
-- rollback: CREATE TRIGGER trg_credit_cards_transfer_sync_d3 AFTER UPDATE OF holder_id ON credit_cards WHEN OLD.holder_id IS NOT NEW.holder_id BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT old_ch.managed_by, 'bill_items', bi.id, 'delete' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN bills b ON b.card_id = NEW.id JOIN bill_items bi ON bi.bill_id = b.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT old_ch.managed_by, 'installment_plans', ip.id, 'delete' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN installment_plans ip ON ip.card_id = NEW.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT new_ch.managed_by, 'bill_items', bi.id, 'upsert' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN bills b ON b.card_id = NEW.id JOIN bill_items bi ON bi.bill_id = b.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT new_ch.managed_by, 'installment_plans', ip.id, 'upsert' FROM card_holders old_ch JOIN card_holders new_ch ON new_ch.id = NEW.holder_id JOIN installment_plans ip ON ip.card_id = NEW.id WHERE old_ch.id = OLD.holder_id AND old_ch.managed_by IS NOT new_ch.managed_by; END;
-- rollback: DROP TRIGGER IF EXISTS trg_bill_items_transfer_sync_d3;
-- rollback: CREATE TRIGGER trg_bill_items_transfer_sync_d3 AFTER UPDATE OF bill_id ON bill_items WHEN OLD.bill_id IS NOT NEW.bill_id BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'bill_items', OLD.id, 'delete' FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = OLD.bill_id AND ch.managed_by IS NOT (SELECT ch.managed_by FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE b.id = NEW.bill_id); END;
-- rollback: DROP TRIGGER IF EXISTS trg_installment_plans_transfer_sync_d3;
-- rollback: CREATE TRIGGER trg_installment_plans_transfer_sync_d3 AFTER UPDATE OF card_id ON installment_plans WHEN OLD.card_id IS NOT NEW.card_id BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT ch.managed_by, 'installment_plans', OLD.id, 'delete' FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE cc.id = OLD.card_id AND ch.managed_by IS NOT (SELECT ch.managed_by FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE cc.id = NEW.card_id); END;
-- rollback: DROP TRIGGER IF EXISTS trg_bills_transfer_sync_d3;
-- rollback: CREATE TRIGGER trg_bills_transfer_sync_d3 AFTER UPDATE OF card_id ON bills WHEN OLD.card_id IS NOT NEW.card_id BEGIN INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT old_ch.managed_by, 'bill_items', bi.id, 'delete' FROM bill_items bi JOIN credit_cards old_card ON old_card.id = OLD.card_id JOIN card_holders old_ch ON old_ch.id = old_card.holder_id JOIN credit_cards new_card ON new_card.id = NEW.card_id JOIN card_holders new_ch ON new_ch.id = new_card.holder_id WHERE bi.bill_id = NEW.id AND old_ch.managed_by IS NOT new_ch.managed_by; INSERT INTO sync_changes (owner_id, tbl, row_id, op) SELECT new_ch.managed_by, 'bill_items', bi.id, 'upsert' FROM bill_items bi JOIN credit_cards old_card ON old_card.id = OLD.card_id JOIN card_holders old_ch ON old_ch.id = old_card.holder_id JOIN credit_cards new_card ON new_card.id = NEW.card_id JOIN card_holders new_ch ON new_ch.id = new_card.holder_id WHERE bi.bill_id = NEW.id AND old_ch.managed_by IS NOT new_ch.managed_by; END;
-- rollback: DROP TRIGGER IF EXISTS opportunity_versions_no_delete;
-- rollback: CREATE TRIGGER opportunity_versions_no_delete BEFORE DELETE ON opportunity_rule_versions BEGIN SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_VERSION'); END;
-- rollback: DROP TRIGGER IF EXISTS opportunity_events_no_delete;
-- rollback: CREATE TRIGGER opportunity_events_no_delete BEFORE DELETE ON opportunity_events BEGIN SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_EVENT'); END;
-- rollback: DROP TABLE IF EXISTS _cascade_purge_locks;
-- rollback: DROP VIEW IF EXISTS phase2_sync_holder_owners;
-- rollback: CREATE VIEW phase2_sync_holder_owners AS SELECT id AS holder_id, created_by AS owner_id FROM card_holders WHERE created_by IS NOT NULL UNION ALL SELECT id, managed_by FROM card_holders WHERE managed_by IS NOT NULL AND managed_by IS NOT created_by UNION ALL SELECT id, auth_user_id FROM card_holders WHERE auth_user_id IS NOT NULL AND auth_user_id IS NOT created_by AND auth_user_id IS NOT managed_by;
-- rollback: DROP VIEW IF EXISTS sync_holder_owners;
-- rollback: DROP INDEX IF EXISTS idx_card_products_owner;
-- rollback: ALTER TABLE card_products DROP COLUMN owner_user_id;
-- rollback: DROP INDEX IF EXISTS idx_banks_private_owner_display;
-- rollback: DROP INDEX IF EXISTS idx_banks_owner;
-- rollback: ALTER TABLE banks DROP COLUMN display_name;
-- rollback: ALTER TABLE banks DROP COLUMN owner_user_id;
-- rollback: DROP INDEX IF EXISTS idx_holder_shares_holder;
-- rollback: DROP INDEX IF EXISTS idx_holder_shares_grantee;
-- rollback: DROP TABLE IF EXISTS holder_shares;
