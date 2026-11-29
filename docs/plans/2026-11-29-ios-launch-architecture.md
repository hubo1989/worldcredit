# WorldCredit iOS 1.0 上架架构设计方案（W1 / W2-S / W5）

- **日期**：2026-11-29
- **关联任务**：父任务 `HUB-473`，当前任务 `HUB-480`（下游输入：`HUB-481` Backend-Data、`HUB-482` Backend-API、`HUB-485` / `HUB-486` Frontend）
- **代码基线**：`origin/main` @ `55e8ff1`（D1 最新迁移 `0045_seed_mainstream_card_rules.sql`，iOS GRDB 最新迁移 `v5_direction4_card_rules_and_roi`）
- **核心目标**：在不破坏既有家庭账单语义与 API 向后兼容性的前提下，补齐多租户严格数据隔离（`W1`）、账号验证 / Sign in with Apple / 全量级联销户合规链路（`W2-S`），并从根源消除 iOS 静默推送后台唤醒的 `0xdead10cc` 数据库锁崩溃风险（`T5-6`）。

---

## 1. 架构总览与关键发现校正

基于对全量服务端代码、45 个 D1 迁移脚本及 iOS 4 个工程 Target 的逐行审计，下游实现必须遵循以下 **6 项关键工程事实**：

1. **消除 `admin` 跨租户旁路（`T1-3`）**：当前 `lib/api/rpc-dispatch.ts` 仅在 `session.role === 'member'` 时运行 `memberGuard` 与 `memberFilter`，导致管理员账号调用用户态接口会读取全库用户数据。改造后，**所有未标记 `admin: true` 的用户态接口对 `admin` 与 `member` 执行完全一致的归属守卫与 SQL 过滤**。
2. **修复 `registry.ts` 现存 12 处越权/签名隐患（`T1-1` / `T1-3`）**：包含 `attachments.deleteRecordAttachment` 信任客户端传入 `record_id`/`storage_path` 导致的任意 R2 对象删除漏洞、`opportunities.getLegacyBenefitUsages` / `getLegacyPromoUsages` 误配 `prependActor: true` 且缺 `memberGuard`、`ai.aiComplete` 裸露无守卫、`bills.getUnpaidBills` 空持卡人退化全表查询等（详见 §2.4 全量审计表）。
3. **修复 `cardsServer.deleteCard` 外键约束反转缺陷（`T1-4`）**：`0032_unified_credit_accounts.sql` 定义了 `bills.account_id REFERENCES credit_accounts(id) ON DELETE RESTRICT`。现有 `deleteCard` 在删除账户最后一张卡时先删 `credit_accounts` 再删 `credit_cards`，若存在历史账单必报外键冲突；必须改为**先删 `bills`/`credit_cards`，再删 `credit_accounts`**。
4. **受控放行 `0013` 不可变事件触发器以打通销户与删持卡人（`T1-4` / `T2-6`）**：`0013_opportunity_accounts_ledger.sql` 全部采用 `ON DELETE RESTRICT`，且 `opportunity_events_no_delete` / `opportunity_versions_no_delete` 触发器无条件拦截 `DELETE`。D1 迁移必须引入事务级 `_cascade_purge_locks` 受控门闩，在不削弱日常账本不可变约束的前提下，允许销户/删持卡人/删卡事务按拓扑逆序清零。
5. **保持 `sync_cursor` 单调契约（`T1-7`）**：iOS `SyncEngine.swift` 强校验 `response.cursor >= cursor`。`T1-7` 迁移通过**在 `sync_changes` 尾部追加新 `seq` 的 `upsert`/`delete` 变更流**让未升级客户端无缝收敛，同时在 iOS `v6` 迁移与 `sync/pull` 协议中补充 `reset_required` / `sync_epoch` 全量重拉机制。
6. **物理消除 `0xdead10cc`（`T5-6`）**：经核查，`WorldCreditWidgets`、`WorldCreditShareExtension`、`WorldCreditWatch` 均**零 SQLite 访问**（仅读 JSON 快照与 Keychain）。拍板选择**方案 A：将 `worldcredit.sqlite` 从 App Group 迁回主 App 私有目录 `Application Support/Database/`**。

```mermaid
flowchart TD
  subgraph Client["iOS Client (WorldCredit 1.0)"]
    MainApp["主 App (WorldCredit)\n私有目录: Application Support/Database/worldcredit.sqlite"]
    AppGroup["App Group (group.com.chunfenshijie.worldcredit)\n仅存 JSON 快照: watch_snapshot.json / cards_lite.json"]
    Ext["Widgets & ShareExtension\n只读 JSON 快照 + Keychain"]
    MainApp -->|"原子写入快照"| AppGroup
    AppGroup -->|"零锁读取"| Ext
  end

  subgraph Edge["Cloudflare Worker & D1 / R2"]
    Gate["统一入口守卫\n1. Session HMAC + session_epoch\n2. 维护模式 / 最低客户端版本\n3. email_verified_at 校验"]
    Dispatch["dispatchRpc / sync / attachments\n非 admin:true 接口全角色强制执行 UserScope"]
    D1[("Cloudflare D1\nmanaged_by ∪ holder_shares\n+ _cascade_purge_locks")]
    R2[("Cloudflare R2\ndraft-files/{uid}/*\ngmail-raw/{uid}/*")]
    Apple["Apple OAuth2\n/auth/keys · /auth/token · /auth/revoke"]
    Google["Google OAuth2\n/token · /revoke"]
  end

  MainApp -->|"Bearer + X-Client-Version"| Gate
  Gate --> Dispatch
  Dispatch --> D1
  Dispatch --> R2
  Dispatch --> Apple
  Dispatch --> Google
```

---

## 2. W1 数据归属隔离与 Registry 全量审计（`T1-1`～`T1-7`）

### 2.1 三层数据归属规则（`T1-1`）

| 数据层级 | 涵盖表 | 权威归属字段与可见性规则 | 写权限边界 |
|---|---|---|---|
| **L1 平台公共目录** | `banks` (`owner_user_id IS NULL`)、`card_products` (`owner_user_id IS NULL`)、`benefits`、`promos`、`opportunity_definitions` (`visibility='shared'`)、`opportunity_rule_versions` (shared)、`system_settings` | 所有已登录且邮箱已验证用户只读可见；`sync_changes.owner_id IS NULL` | 仅 `role === 'admin'` 且经 `admin: true` 接口可写 |
| **L1-P 用户私有目录**（支撑 `T4-2` 其他银行） | `banks` (`owner_user_id = uid`)、`card_products` (`owner_user_id = uid`) | **仅创建者本人 `owner_user_id = session.id` 可见**；其他普通用户及 `admin` 目录后台均不可见；`sync_changes.owner_id = owner_user_id` | 仅 `owner_user_id = session.id` 可创建/启停/随销户级联清理 |
| **L2 持卡人作用域数据** | `card_holders` 及下属 `credit_accounts`、`credit_cards`、`bills`、`bill_card_subtotals`、`payments`、`bill_items`、`installment_plans`、`reminder_logs`、`promo_usages`、`opportunity_accounts`、`opportunity_account_cards`、`opportunity_cycles`、`opportunity_usages`、`opportunity_tasks`、`opportunity_task_cycles`、`opportunity_fulfillments`、`opportunity_definitions` (`visibility='private'`)、`record_attachments` (`bill`/`card`/`holder`) | **可访问持卡人集合** `AccessibleHolders(uid)` = `{ h.id \| h.managed_by = uid } ∪ { s.holder_id \| s.grantee_user_id = uid AND s.status = 'active' }`。**废弃 `card_holders.auth_user_id` 隐式邮箱绑定**：填写 `card_holders.email` 不再触发自动关联账号 | 常规增删改查须满足目标记录所属 `holder_id ∈ AccessibleHolders(uid)`（且共享权限不为只读）；**`deleteHolder`、`mergeHolders` 与共享管理仅允许主属主 `managed_by = uid` 操作** |
| **L3 账号直属私有数据** | `user_preferences`、`notification_preferences`、`notification_history`、`recurring_payables`、`recurring_payable_payments`、`payable_custom_categories`、`merchant_category_rules`、`statement_password_vault`、`bill_import_drafts`、`record_attachments` (`draft`)、`gmail_connections`、`gmail_sync_messages`、`gmail_ledger_entries`、`email_parse_logs`、`device_tokens`、`push_subscriptions`、`session_refresh_tokens`、`session_refresh_tombstones`、`sync_mutations`、`opportunity_commands`、`opportunity_user_states`、`opportunity_reminder_states`、`opportunity_notification_jobs` | 严格绑定 `user_id = session.id`（或 `created_by = session.id` / `actor_user_id = session.id`）；跨账号与 `admin` 用户态调用均不可见 | 仅本人 `session.id` 可读写 |

### 2.2 `member-scope.ts`、`rpc-dispatch.ts` 与 `admin` 收敛方案（`T1-2` / `T1-3`）

1. **`MemberContext` 升级为全角色通用用户作用域上下文**：
   ```ts
   export interface MemberContext {
     userId: string
     role: 'admin' | 'member'
     /** managed_by = userId ∪ active holder_shares(grantee_user_id = userId) */
     holderIds: string[]
     /** 仅 managed_by = userId，供 deleteHolder / mergeHolders 属主专享校验 */
     ownedHolderIds: string[]
     /** write 权限持卡人集合：managed_by = userId ∪ active write shares */
     writableHolderIds: string[]
   }
   ```
   - `buildMemberContext(user)` **删除 `if (user.role === 'admin') return { ... holderIds: [] }` 特判**，对 `admin` 与 `member` 执行同一条查询：
     ```sql
     SELECT id, 1 AS is_owner, 'write' AS permission
     FROM card_holders WHERE managed_by = ?
     UNION ALL
     SELECT hs.holder_id AS id, 0 AS is_owner, hs.permission
     FROM holder_shares hs
     JOIN card_holders ch ON ch.id = hs.holder_id
     WHERE hs.grantee_user_id = ? AND hs.status = 'active' AND ch.managed_by != ?
     ```
   - 新增 `assertOwnedHolderAccess(holderId, ctx)`：断言 `ctx.ownedHolderIds.includes(holderId)`，失败抛 `MemberScopeError('仅持卡人创建者本人可执行该操作')`。
2. **`lib/api/rpc-dispatch.ts` 全角色执行守卫**：
   - 将原 `if (session.role === 'member')` 改为 **`if (!entry.admin)`**：凡非平台管理专属接口，`admin` 登录态调用时同样构造 `memberCtx`、执行 `entry.memberGuard(finalArgs, memberCtx)` 与 `entry.memberFilter(data, memberCtx)`。
3. **统一 SQL 归属谓词辅助函数（消灭散落手写 SQL 与全表读取）**：
   - 在 `lib/api/member-scope.ts` 导出共享 SQL 片段生成器：
     ```ts
     export function holderScopeSql(alias = 'ch', userId: string): { sql: string; params: [string, string] } {
       return {
         sql: `(${alias}.managed_by = ? OR EXISTS (SELECT 1 FROM holder_shares hs WHERE hs.holder_id = ${alias}.id AND hs.grantee_user_id = ? AND hs.status = 'active'))`,
         params: [userId, userId],
       }
     }
     ```
   - 统一替换以下 11 处散落旧谓词或全表扫描：
     1. `lib/opportunities/scope.server.ts`：`resolveOpportunityScope` 与 `holderScopePredicate` 改为不分角色统一使用 `holderScopeSql('h', actor.user_id)`。
     2. `lib/api/cards.server.ts`：`getCardHolders(userId)` 增加 `WHERE` 归属过滤；`getAllCardsWithProduct(userId)` 增加 `JOIN card_holders ch ... WHERE` 归属过滤；`getCardProducts(userId)` 过滤 `is_active = 1 AND (owner_user_id IS NULL OR owner_user_id = ?)`；`updateCardHolder` 与 `getDueDateReasonReport` 改用 `holderScopeSql`（且当 `userId` 为空时直接抛 `MemberScopeError`，删除 `else` 全表扫描分支）。
     3. `lib/api/banks.server.ts`：`getBankNames(userId)` 与 `getBanks(userId)` 过滤 `is_active = 1 AND (owner_user_id IS NULL OR owner_user_id = ?)`，并以 `COALESCE(display_name, name) AS name` 输出。
     4. `lib/api/holders.server.ts`：`getHolders(userId)` 强制要求 `userId` 非空并用 `holderScopeSql`；`createHolder` 与 `updateHolder` **彻底删除 `syncHolderAuthUser` 调用**。
     5. `lib/api/bills.server.ts`：`getBillDashboardItems`、`getCardsWithBillsSummary` 改用 `holderScopeSql`；`getUnpaidBills(limit, holderIds)` 改为若 `!Array.isArray(holderIds) || holderIds.length === 0` 直接返回 `[]`（删除全表 `SELECT ... FROM bills WHERE status != 'paid'` 分支）。
     6. `lib/api/accounts.server.ts`：`getCreditAccounts(userId)` 强制 `userId` 非空并用 `holderScopeSql`。
     7. `lib/api/benefits.server.ts` & `lib/api/promos.server.ts` & `lib/api/reminders.server.ts`：`getAllMyBenefits`、`recordBenefitUsage`、`getPromosWithBanks`、`getDueBillsForReminders`、`getActiveLoanCards(userId)` 全部改用 `holderScopeSql`。
     8. `lib/api/analytics.server.ts` & `lib/api/exports.server.ts`：
        - 允许用户对**本人名下多个家庭持卡人**执行汇总分析与导出（`scope: 'family'` 的语义收敛为“当前登录账号可访问的全部持卡人 `ctx.holderIds`”，而非全库 `null`）。
        - `applyAnalyticsScope(filters, ctx)`：当未传 `card_id` 且未传 `holder_id`（或 `holder_id === 'all'`）时，自动写入 `filters.holder_ids = ctx.holderIds`；`getFilteredCardIds` 在 `holder_ids` 为空数组时直接返回 `[]`，彻底移除无 `WHERE` 全库查卡逻辑。
        - `guardFamilyExport(req, ctx)`：当 `req.scope === 'family'` 或未传 `holder_id` 时，自动写入 `req.holder_ids = ctx.holderIds`；`collectReport` / `loadUsageRows` 严禁 `holderIds = null` 全表扫描，且 `loadPayables` 严格按 `created_by = userId` 过滤。
     9. `lib/api/attachments.server.ts` & `app/api/attachments/[id]/route.ts` & `app/api/attachments/upload/route.ts`：
        - **修复高危越权（IDOR）**：`attachments.deleteRecordAttachment(input, userId)` 不再信任客户端传入的 `record_type` / `record_id` / `storage_path`，改为先按 `input.id` 从 `record_attachments` 查出权威数据库行 `dbRow`，对 `dbRow.record_type === 'draft'` 执行 `assertDraftAttachmentAccess(dbRow.id, ctx.userId)`，对其余类型执行 `assertRecordAccess(dbRow.record_type, dbRow.record_id, ctx)`，通过后才删除 `dbRow.storage_path` 对应的 R2 对象与数据库行。
        - HTTP 路由 `/api/attachments/[id]` 与 `/api/attachments/upload` 删除 `if (session.role === 'member')` 判断，所有角色统一执行 `assertRecordAccess`。

### 2.3 属主写权限开放与级联策略（`T1-4`）

复用现有 `.server.ts` 实现，不重复造轮子，仅修正外键删除顺序与依赖清理：

1. **`holders.updateHolder(holderId, updates)`**：
   - Registry：由 `admin: true` 改为 `{ impl: holdersServer.updateHolder, memberGuard: guardHolder(0) }`。
   - 字段白名单：仅允许更新 `name`、`phone`、`email`、`avatar_color`、`aliases`（严禁更新 `id`、`created_by`、`managed_by`、`auth_user_id`）；移除 `syncHolderAuthUser`。
2. **`bills.deleteBill(billId)`**：
   - Registry：由 `admin: true` 改为 `{ impl: billsServer.deleteBill, memberGuard: guardBill(0) }`。
   - 级联策略：
     1. 先查询 `SELECT id, storage_path FROM record_attachments WHERE record_type = 'bill' AND record_id = ?`，从 `env.ATTACHMENTS` 删除对应 R2 文件（对象不存在视为幂等成功），再删除 `record_attachments` 行。
     2. 执行 `DELETE FROM bills WHERE id = ?`：由数据库外键自动级联删除 `payments`、`bill_items`、`bill_card_subtotals`、`reminder_logs`；自动将 `installment_plans.source_bill_id`、`email_parse_logs.bill_id`、`gmail_ledger_entries.matched_bill_id`、`bill_import_drafts.confirmed_bill_id` 置为 `NULL`。
     3. 同步触发器（`0019` + `0022` + `0042` + 新增 `0046` 的 `trg_bills_cascade_sync_subtotals`）自动向 `sync_changes` 写入子表与账单的 `delete` 事件。
3. **`cards.deleteCard(cardId)`**（新增注册至 `registry.ts`）：
   - Registry：`deleteCard: { impl: cardsServer.deleteCard, memberGuard: guardCard(0) }`。
   - 级联与锚点平移策略（修复现有 `0032` 与 `0013` `ON DELETE RESTRICT` 冲突）：
     1. **合并账户存在其他同账户卡片（`siblings.length > 0`）**：
        - 若当前卡为 `credit_accounts.primary_card_id` 锚点卡，将 `primary_card_id` 与该合并账户下 `bills.card_id` 平移至 `siblings[0].id`；`bill_items.card_id` / `bill_card_subtotals.card_id` 经 `ON DELETE SET NULL` 保留卡号末四位快照。
        - 清理绑定在该卡上的单卡权益关联（通过受控锁 `_cascade_purge_locks('card', cardId)` 清理仅绑定该卡的 `opportunity_*` 子树，或从多卡共享账户移除 `opportunity_account_cards`）、清理 `promo_usages WHERE card_id = ?`、清理 `record_attachments(record_type='card', record_id=cardId)` 及 R2 对象，最后 `DELETE FROM credit_cards WHERE id = ?`。
     2. **独立账户或合并账户内最后一张卡（`siblings.length === 0`）**：
        - 先清理该卡与下属账单的 R2 附件及 `record_attachments` 行。
        - 在 `db.batch` 单事务中按严格逆序执行：写入 `_cascade_purge_locks('card', cardId)` → 清理关联 `opportunity_*` 行与 `promo_usages` → **先执行 `DELETE FROM credit_cards WHERE id = ?`（自动级联删除全部 `bills`、`payments`、`bill_items`、`bill_card_subtotals`、`installment_plans`、`reminder_logs`）→ 再执行 `DELETE FROM credit_accounts WHERE id = ?`**（彻底规避 `bills.account_id ON DELETE RESTRICT` 报错）→ 移除 `_cascade_purge_locks`。
4. **`holders.deleteHolder(holderId, opts?: { cascade?: boolean })`**（新增注册至 `registry.ts`）：
   - Registry：`deleteHolder: { impl: holdersServer.deleteHolder, memberGuard: guardOwnedHolder(0) }`（仅 `managed_by = session.id` 可删）。
   - 保护与级联策略：
     - 查询该持卡人下 `credit_cards` 数量 `cardCount` 与 `bills` 数量 `billCount`。
     - 若 `cardCount > 0 && opts?.cascade !== true`：抛出 `RpcDomainError('CONFLICT', '该持卡人名下仍有卡片与账单，确认后将一并删除', { card_count: cardCount, bill_count: billCount })`，供前端（`T4-3`）弹出明确二次确认。
     - 若 `cardCount === 0 || opts?.cascade === true`：
       1. 逐张清理名下卡片与账单的 R2 附件及持卡人自身 R2 附件。
       2. 在 `db.batch` 事务中写入 `_cascade_purge_locks('holder', holderId)`，按 §3.4 拓扑逆序清理该 `holder_id` 关联的全部 `opportunity_*` 行、`promo_usages`、`bills`、`credit_cards`、`credit_accounts`，将 `recurring_payables.holder_id` 置 `NULL`，最后 `DELETE FROM card_holders WHERE id = ?`（自动级联清理 `statement_password_vault`、`holder_shares`，并将 `gmail_connections.default_holder_id`、`bill_import_drafts.holder_id` 置 `NULL`），移除 `_cascade_purge_locks`。
5. **卡片状态修改（`T4-3`）**：直接复用现有 `cards.updateCard(cardId, { status: 'active' | 'frozen' | 'cancelled' })`，补充当 `patch.holder_id` 存在时在 `memberGuard` 内双校验 `assertHolderAccess(patch.holder_id, ctx)`。

### 2.4 `lib/api/registry.ts` 全量条目审计表（30 模块 / 209 存量 + 3 新增，零遗漏）

> **图例**：
> - **分类**：`Admin` = 平台目录/运维专属（`admin: true`）；`Holder` = 持卡人作用域；`User` = 账号直属私有；`Catalog+Priv` = 公共目录 + 本人私有目录。
> - **状态**：`保持` = 现有配置在全角色执行守卫后已完备；`加固` = 需修改 `registry.ts` 绑定/守卫或底层 SQL；`放开` = `T1-4` 从 `admin: true` 开放给属主；`新增` = 本次新增注册条目。

#### (A) `admin` 模块（23 条）与 `dashboard` 管理端（5 条）与 `emailBills`（1 条）

| 模块.方法 | 分类 | 现状配置 | 目标 `registry.ts` 与 SQL 判定规则 | 状态 |
|---|---|---|---|---|
| `admin.getAdminBanks` | Admin | `admin: true` | `admin: true`；SQL 增加 `WHERE owner_user_id IS NULL`（不读取用户私有银行） | 加固 |
| `admin.createBank` | Admin | `admin: true` | `admin: true`（写公共目录 `owner_user_id = NULL`） | 保持 |
| `admin.updateBank` | Admin | `admin: true` | `admin: true`；SQL 限定 `WHERE id = ? AND owner_user_id IS NULL` | 加固 |
| `admin.deleteBank` | Admin | `admin: true` | `admin: true`；SQL 限定 `WHERE id = ? AND owner_user_id IS NULL` | 加固 |
| `admin.getAdminCardProducts` | Admin | `admin: true` | `admin: true`；SQL 增加 `WHERE cp.owner_user_id IS NULL` | 加固 |
| `admin.createCardProduct` | Admin | `admin: true` | `admin: true`（`owner_user_id = NULL`） | 保持 |
| `admin.updateCardProduct` | Admin | `admin: true` | `admin: true`；SQL 限定 `WHERE id = ? AND owner_user_id IS NULL` | 加固 |
| `admin.deleteCardProduct` | Admin | `admin: true` | `admin: true`；SQL 限定 `WHERE id = ? AND owner_user_id IS NULL` | 加固 |
| `admin.getAdminPromos` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.createPromo` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.updatePromo` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.deletePromo` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.getAdminBenefits` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.createBenefit` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.updateBenefit` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.deleteBenefit` | Admin | `admin: true` | `admin: true` | 保持 |
| `admin.getSystemSettings` | Admin | `admin: true` | `admin: true`（服务端剥离 `ai_api_key` 明文） | 保持 |
| `admin.updateSystemSettings` | Admin | `admin: true` | `admin: true`（支持 `allow_registration` / `maintenance_mode` / `min_client_version`） | 加固 |
| `admin.getEmailParseLogs` | Admin | `admin: true` | `admin: true` + `bindUser: 1`；默认按 `user_id = session.id` 过滤（运维全局排障统计不返回他人 `raw_ai_response` 账单金额原文） | 加固 |
| `admin.getEmailParseLogHolders` | Admin | `admin: true` | `admin: true` + `bindUser: 1`；仅允许操作 `log.user_id === session.id` 的日志 | 加固 |
| `admin.discardEmailParseLog` | Admin | `admin: true` | `admin: true` + `bindUser: 1`；仅允许操作 `log.user_id === session.id` 的日志 | 加固 |
| `admin.createCardFromEmailParseLog` | Admin | `admin: true` | `admin: true` + `bindUser: 1`；仅允许操作 `log.user_id === session.id` 的日志 | 加固 |
| `admin.previewCardProductRules` | Admin | `admin: true` | `admin: true`（纯目录规则预览） | 保持 |
| `dashboard.getDashboardStats` | Admin | `admin: true` | `admin: true`（仅返回匿名聚合 `COUNT(*)`，不含用户明细） | 保持 |
| `dashboard.getUserActivity` | Admin | `admin: true` | `admin: true`（仅返回匿名聚合 `COUNT(*)`） | 保持 |
| `dashboard.getCardProductStats` | Admin | `admin: true` | `admin: true`；SQL 增加 `WHERE cp.owner_user_id IS NULL` | 加固 |
| `dashboard.getPromoList` | Admin | `admin: true` | `admin: true`（公共活动聚合统计） | 保持 |
| `dashboard.getBenefitStats` | Admin | `admin: true` | `admin: true`（公共权益聚合统计） | 保持 |
| `emailBills.syncEmailBillToAccount` | Admin | `admin: true` | `admin: true` + `bindUser: 1`；校验目标卡属于当前用户作用域 | 加固 |

#### (B) `ai`、`banks`、`cards`、`holders`、`accounts` 模块（31 条 = 28 存量 + 3 新增）

| 模块.方法 | 分类 | 现状配置 | 目标 `registry.ts` 与 SQL 判定规则 | 状态 |
|---|---|---|---|---|
| `ai.aiComplete` | User / Admin | **无守卫** | `bindUser: 1` + `memberGuard`：`type in ('bank','card_product')` 仅限 `admin`；`type in ('bill_text','card_text')` 强制校验当前用户 `T2-13` AI 单独同意有效且未撤回 | **加固** |
| `ai.enrichBankFromWeb` | Admin | `admin: true` | `admin: true` | 保持 |
| `ai.suggestPromosFromWeb` | Admin | `admin: true` | `admin: true` | 保持 |
| `banks.getBankNames` | Catalog+Priv | 无绑定 | `bindUser: 0`；SQL：`WHERE is_active = 1 AND (owner_user_id IS NULL OR owner_user_id = ?)`，投影 `COALESCE(display_name, name) AS name` | **加固** |
| `banks.getBanks` | Catalog+Priv | 无绑定 | `bindUser: 0`；SQL 同上，隔离他人私有银行 | **加固** |
| `banks.createPrivateBank` | User | *未注册* | `bindUser: 1`；创建 `owner_user_id = session.id` 的私有银行及默认私有 `card_product`（支撑 `T4-2`） | **新增** |
| `cards.getCardsByHolder` | Holder | `memberGuard: guardHolder(0)` | 全角色执行 `guardHolder(0)` | 保持 |
| `cards.getCardHolders` | Holder | 仅 `memberFilter` | `bindUser: 0` + `memberFilter: filterHolders`；SQL 直接按 `holderScopeSql` 过滤，消灭 `SELECT *` 全表扫描 | **加固** |
| `cards.getCardProducts` | Catalog+Priv | 无绑定 | `bindUser: 0`；SQL：`WHERE is_active = 1 AND (owner_user_id IS NULL OR owner_user_id = ?)` | **加固** |
| `cards.getAllCardsWithProduct` | Holder | 仅 `memberFilter` | `bindUser: 0` + `memberFilter: filterCardsByHolder`；SQL 直接 `JOIN card_holders` 按 `holderScopeSql` 过滤 | **加固** |
| `cards.getCardsBasicByHolders` | Holder | `assertHolderIdsAccess(args[0])` | 全角色执行 `assertHolderIdsAccess(args[0], ctx)` | 保持 |
| `cards.getCardDetail` | Holder | `prependActor: true, guardCard(0)` | 全角色执行 `guardCard(0)` + 统一 `scope.server.ts` | 保持 |
| `cards.createCard` | Holder | `guardObjField(0, 'holder_id', assertHolderAccess)` | 全角色执行 `memberGuard`，并校验所选 `bank_id`/`card_product_id` 为公共目录或本人私有目录 | **加固** |
| `cards.updateCard` | Holder | `guardCard(0)` | 全角色执行 `guardCard(0)`，若 `args[1]?.holder_id` 存在，追加 `assertHolderAccess(args[1].holder_id, ctx)`，并校验目标 `bank_id`/`card_product_id` 归属 | **加固** |
| `cards.updateCardHolder` | Holder | `bindUser: 0` | `bindUser: 0`；`impl` 内改用 `holderScopeSql` 校验新旧持卡人均属当前用户 | **加固** |
| `cards.getDueDateReasonReport` | Holder/User | `bindUser: 0` | `bindUser: 0`；改用 `holderScopeSql`，删除 `!userId` 全表读取 `email_parse_logs`/`gmail_sync_messages`/`bill_import_drafts` 分支 | **加固** |
| `cards.deleteCard` | Holder | *未暴露在 registry* | `{ impl: cardsServer.deleteCard, memberGuard: guardCard(0) }`；修正先删卡/账单后删 `credit_accounts` 及清理 R2/权益关联 | **新增** |
| `holders.getHolders` | Holder | `bindUser: 0` | `bindUser: 0`；强制 `userId` 非空并用 `holderScopeSql` | **加固** |
| `holders.getHolder` | Holder | `guardHolder(0)` | 全角色执行 `guardHolder(0)` | 保持 |
| `holders.getHolderStatsPageData` | Holder | `guardHolder(0)` | 全角色执行 `guardHolder(0)` | 保持 |
| `holders.getHolderCardCounts` | Holder | `assertHolderIdsAccess(args[0])` | 全角色执行 `assertHolderIdsAccess(args[0], ctx)` | 保持 |
| `holders.createHolder` | Holder | `bindField: { arg: 0, field: 'created_by' }` | `bindField: { arg: 0, field: 'created_by' }`；写 `managed_by = created_by`，**移除 `syncHolderAuthUser`** | **加固** |
| `holders.updateHolder` | Holder | `admin: true` | **移除 `admin: true`**，改为 `memberGuard: guardHolder(0)`；白名单更新字段并**移除 `syncHolderAuthUser`** | **放开** |
| `holders.updateMyHolderAliases` | Holder | `bindUser: 2, guardHolder(0)` | 全角色执行 `guardHolder(0)`；`impl` 内改用 `holderScopeSql` | **加固** |
| `holders.mergeHolders` | Holder | `admin: true` | **移除 `admin: true`**，改为 `memberGuard` 对 `args[0]` 与 `args[1]` 全部校验 `assertOwnedHolderAccess` | **放开** |
| `holders.deleteHolder` | Holder | *未暴露在 registry* | `{ impl: holdersServer.deleteHolder, memberGuard: guardOwnedHolder(0) }`；有卡且未传 `{ cascade: true }` 时返 `409 CONFLICT` 提示确认 | **新增** |
| `accounts.getCreditAccounts` | Holder | `bindUser: 0` | `bindUser: 0`；强制 `userId` 非空并用 `holderScopeSql` | **加固** |
| `accounts.getCreditAccountDetail` | Holder | `assertAccountAccess(args[0])` | 全角色执行 `assertAccountAccess(args[0], ctx)` | 保持 |
| `accounts.mergeCardsIntoAccount` | Holder | `assertAccountAccess` + 条件遍历 | 修复非数组逃逸：`memberAssert(Array.isArray(args[1]) && args[1].length > 0)` 后逐卡 `assertCardAccess` | **加固** |
| `accounts.splitCardFromAccount` | Holder | `assertCardAccess(args[0])` | 全角色执行 `assertCardAccess(args[0], ctx)` | 保持 |
| `accounts.updateCreditAccount` | Holder | `assertAccountAccess(args[0])` | 全角色执行 `assertAccountAccess(args[0], ctx)` | 保持 |

#### (C) `bills`、`payments`、`billItems`、`installments`、`billDrafts`、`attachments` 模块（49 条）

| 模块.方法 | 分类 | 现状配置 | 目标 `registry.ts` 与 SQL 判定规则 | 状态 |
|---|---|---|---|---|
| `bills.getBillDashboardItems` | Holder | `bindUser: 1` | `bindUser: 1`；强制 `userId` 非空并用 `holderScopeSql` | **加固** |
| `bills.getCardsWithBillsSummary` | Holder | `bindUser: 0` | `bindUser: 0`；强制 `userId` 非空并用 `holderScopeSql` | **加固** |
| `bills.getBillDetail` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.getUnpaidBills` | Holder | `args[1] = ctx.holderIds` | 全角色执行 `memberGuard`；修复 `bills.server.ts`：空 `holderIds` 直接返回 `[]`，禁止退化全表查询 | **加固** |
| `bills.getPaymentTotal` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.getBillByCardMonth` | Holder | `guardCard(0)` | 全角色执行 `guardCard(0)` | 保持 |
| `bills.getBillsByHolder` | Holder | `guardHolder(0)` | 全角色执行 `guardHolder(0)` | 保持 |
| `bills.createBill` | Holder | `bindField(created_by), guardObjField(0,'card_id')` | 全角色执行 `memberGuard` | 保持 |
| `bills.updateBill` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)`；若 `args[1]?.card_id` 存在，追加 `assertCardAccess(args[1].card_id, ctx)` | **加固** |
| `bills.updateBillStatus` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.setBillAmountOverride` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.setCardManualBillAmount` | Holder | `guardCard(0)` | 全角色执行 `guardCard(0)` | 保持 |
| `bills.createPayment` | Holder | `guardObjField(0,'bill_id')` | 全角色执行 `memberGuard` | 保持 |
| `bills.recordPayment` | Holder | `guardObjField(0,'bill_id')` | 全角色执行 `memberGuard` | 保持 |
| `bills.markBillAsPaid` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.markAllOverdueBillsAsPaid` | Holder | `bindUser: 0, assertBillListAccess(args[1])` | 全角色执行 `assertBillListAccess(args[1], ctx)` | 保持 |
| `bills.updateBillFields` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.clearOverride` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.updateBillStatusChecked` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `bills.deleteBill` | Holder | `admin: true` | **移除 `admin: true`**，改为 `memberGuard: guardBill(0)`；删前同步清理 `record_attachments(bill)` 与 R2 对象 | **放开** |
| `bills.supplementMissingBill` | Holder | `bindField(user_id), guardObjField(0,'card_id')` | 全角色执行 `memberGuard` | 保持 |
| `payments.updatePayment` | Holder | `assertPaymentAccess(args[0])` | 全角色执行 `assertPaymentAccess(args[0], ctx)` | 保持 |
| `payments.deletePayment` | Holder | `assertPaymentAccess(args[0])` | 全角色执行 `assertPaymentAccess(args[0], ctx)` | 保持 |
| `billItems.getBillItems` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `billItems.createBillItem` | Holder | `bindField(user_id), guardObjField(0,'bill_id')` | 全角色执行 `memberGuard` | 保持 |
| `billItems.updateBillItem` | Holder | `bindField(1,'user_id'), assertBillItemAccess(0)` | 全角色执行 `assertBillItemAccess(args[0], ctx)` | 保持 |
| `billItems.deleteBillItem` | Holder | `assertBillItemAccess(0)` | 全角色执行 `assertBillItemAccess(args[0], ctx)` | 保持 |
| `billItems.batchImportBillItems` | Holder | `bindField(0,'user_id'), guardObjField(0,'bill_id')` | 全角色执行 `memberGuard` | 保持 |
| `billItems.clearBillItems` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `billItems.getMerchantCategoryRules` | User | `bindUser: 0` | `bindUser: 0`（按 `user_id = session.id`） | 保持 |
| `installments.getInstallmentPlans` | Holder | `applyAnalyticsScope(args[0])` | 全角色执行 `applyAnalyticsScope(args[0], ctx)`（未指定 `holder_id` 时注入 `ctx.holderIds`） | **加固** |
| `installments.createInstallmentPlan` | Holder | `guardObjField(0,'card_id')` | 全角色执行 `memberGuard` | 保持 |
| `installments.updateInstallmentPlan` | Holder | `assertInstallmentAccess(0)` | 全角色执行 `assertInstallmentAccess(args[0], ctx)` | 保持 |
| `installments.advanceInstallmentPeriod` | Holder | `assertInstallmentAccess(0)` | 全角色执行 `assertInstallmentAccess(args[0], ctx)` | 保持 |
| `installments.settleInstallmentEarly` | Holder | `assertInstallmentAccess(0)` | 全角色执行 `assertInstallmentAccess(args[0], ctx)` | 保持 |
| `installments.deleteInstallmentPlan` | Holder | `assertInstallmentAccess(0)` | 全角色执行 `assertInstallmentAccess(args[0], ctx)` | 保持 |
| `installments.getInstallmentSchedule` | Holder | `assertInstallmentAccess(0)` | 全角色执行 `assertInstallmentAccess(args[0], ctx)` | 保持 |
| `billDrafts.createBillImportDraft` | User/Holder | `bindField(0,'created_by')` + `card_id` 校验 | 全角色执行；若带 `holder_id` 追加 `assertHolderAccess` | **加固** |
| `billDrafts.importAndParseBill` | User/Holder | `bindField(0,'user_id')` + `card_id`/`holder_id` 校验 | 全角色执行；`impl` 内检查 `T2-13` AI 单独同意（未同意时附件与草稿仅入库标 `ai_consent_required`，不调外部 LLM） | **加固** |
| `billDrafts.unlockEncryptedDraft` | User/Holder | `bindUser: 2` + `assertDraftAccess(0)` | 全角色执行 `memberGuard`；解锁后触发解析前同样校验 `T2-13` AI 同意 | **加固** |
| `billDrafts.retryParseDraft` | User | `bindUser: 2, assertDraftAccess(0)` | 全角色执行 `assertDraftAccess` + `T2-13` AI 同意校验 | **加固** |
| `billDrafts.getBillImportDrafts` | User | `bindUser: 0` | `bindUser: 0`（`created_by = session.id`） | 保持 |
| `billDrafts.getBillImportDraftById` | User | `bindUser: 1, assertDraftAccess(0)` | 全角色执行 `assertDraftAccess(args[0], ctx)` | 保持 |
| `billDrafts.confirmBillImportDraft` | User/Holder | `bindUser: 2, assertDraftAccess(0)` + `quickHolder` | 全角色执行；若 `args[1]?.card_id` 存在，追加 `assertCardAccess(args[1].card_id, ctx)` | **加固** |
| `billDrafts.discardBillImportDraft` | User | `bindUser: 1, assertDraftAccess(0)` | 全角色执行 `assertDraftAccess`（同时清理孤立草稿 R2 文件） | 保持 |
| `billDrafts.batchDiscardBillDrafts` | User | `bindUser: 1` + 逐条 `assertDraftAccess` | 全角色执行 `memberGuard` | 保持 |
| `billDrafts.updateBillImportDraft` | User/Holder | `bindUser: 2, assertDraftAccess(0)` + `card_id`/`holder_id` | 全角色执行 `memberGuard` | 保持 |
| `attachments.getAttachments` | User/Holder | `assertRecordAccess(args[0], args[1])` | 全角色执行 `assertRecordAccess` | 保持 |
| `attachments.deleteRecordAttachment` | User/Holder | 仅校验入参对象 `record_type`/`record_id` | **高危修复**：按 `args[0].id` 从 DB 读取真实 `record_attachments` 行，基于 DB 行的 `record_type`/`record_id`/`uploaded_by` 做全角色权限校验后再删 R2 与 DB | **加固** |

#### (D) `analytics`、`exports`、`recommendations`、`benefits`、`promos`、`opportunities` 模块（58 条）

| 模块.方法 | 分类 | 现状配置 | 目标 `registry.ts` 与 SQL 判定规则 | 状态 |
|---|---|---|---|---|
| `analytics.getAnalyticsSummary` | Holder | `applyAnalyticsScope(args[0])` | 全角色执行：`args[0] ??= {}`，未传 `card_id`/`holder_id` 时注入 `holder_ids = ctx.holderIds` | **加固** |
| `analytics.getMonthlyDebtTrend` | Holder | `applyAnalyticsScope(args[0])` | 同上 | **加固** |
| `analytics.getCategoryBreakdown` | Holder | `applyAnalyticsScope(args[0])` | 同上 | **加固** |
| `analytics.getCategoryBreakdownReport` | Holder | `applyAnalyticsScope(args[0])` | 同上 | **加固** |
| `analytics.getCategoryDrilldownItems` | Holder | `applyAnalyticsScope(args[0])` | 同上 | **加固** |
| `analytics.getCashflowForecast` | Holder/User | `bindUser: 1, applyAnalyticsScope(0)` | 同上 + `bindUser: 1` 隔离本人 `recurring_payables` | **加固** |
| `analytics.getAnalyticsByHolder` | Holder | `guardHolder(0)` | 全角色执行 `guardHolder(0)` | 保持 |
| `exports.exportFamilyCsvRows` | Holder/User | `bindUser: 1, guardFamilyExport(0)` | 全角色执行 `guardFamilyExport`：锁定 `holder_ids = ctx.holderIds`，严禁 `holderIds = null` 全库导出 | **加固** |
| `exports.getStatementReport` | Holder/User | `bindUser: 1, guardFamilyExport(0)` | 同上 | **加固** |
| `recommendations.getCardRecommendations` | Holder | `prependActor: true, guardRecommendationScope` | 全角色执行 `guardRecommendationScope` + 统一 `scope.server.ts` | **加固** |
| `recommendations.getCardAnnualFeeRoi` | Holder | `prependActor: true, guardCard(0)` | 全角色执行 `guardCard(0)` | 保持 |
| `recommendations.getFamilyAnnualFeeRoi` | Holder | `prependActor: true, guardRecommendationScope` | 全角色执行 `guardRecommendationScope` + 统一 `scope.server.ts` | **加固** |
| `recommendations.getCardCycleSpendEstimate` | Holder | `prependActor: true, guardCard(0)` | 全角色执行 `guardCard(0)` | 保持 |
| `recommendations.updateOpportunityValuation` | Holder/Admin | `prependActor: true` | `target_kind='account'` 走统一 `scope.server.ts#assertAccountAccess`；`target_kind='definition'` 共享定义仅 `admin`，私有定义校验 `private_holder_id ∈ AccessibleHolders` | **加固** |
| `recommendations.upsertPromoUsageCashback` | Holder | `prependActor: true, guardObjField(0,'card_id')` | 全角色执行 `memberGuard` + `scope.server.ts#assertCardAccess` | 保持 |
| `dashboard.getOpportunityTodayCount` | Holder | `prependActor: true` | 统一 `scope.server.ts` 按当前用户持卡人计数 | **加固** |
| `benefits.getAllMyBenefits` | Holder | `bindUser: 0` | `bindUser: 0`；SQL 改用 `holderScopeSql`，强制 `userId` 非空 | **加固** |
| `benefits.recordBenefitUsage` | Holder | `prependActor: true, guardObjField(0,'benefit_id', assertBenefitAccess)` | 全角色执行 `assertBenefitAccess` + 统一 `scope.server.ts` | **加固** |
| `benefits.autoEnrichCardBenefits` | Admin | `admin: true` | `admin: true` | 保持 |
| `benefits.createBenefit` | Admin | `admin: true` | `admin: true` | 保持 |
| `benefits.updateBenefit` | Admin | `admin: true` | `admin: true` | 保持 |
| `benefits.deleteBenefit` | Admin | `admin: true` | `admin: true` | 保持 |
| `promos.getPromosWithBanks` | Holder | `bindUser: 0` | `bindUser: 0`；`userBanks` SQL 改用 `holderScopeSql` | **加固** |
| `promos.createUserPromo` | Admin | `admin: true` | `admin: true`（公共优惠池仅管理员创建） | 保持 |
| `opportunities.createOpportunityAccount` | Holder | `prependActor: true` | 统一 `lib/opportunities/scope.server.ts` 全角色归属校验 | **加固** |
| `opportunities.confirmOpportunityEligibility` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.confirmOpeningBalance` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.updateOpportunityCycleWorkflow` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.recordOpportunityUsage` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.correctOpportunityUsage` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.voidOpportunityUsage` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.getUsageHistory` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.getUnassignedLegacyUsages` | Admin | `prependActor: true, admin: true` | `admin: true` | 保持 |
| `opportunities.assignLegacyUsage` | Admin | `prependActor: true, admin: true` | `admin: true` | 保持 |
| `opportunities.getOpportunityPage` | Holder | `prependActor: true` | 统一 `scope.server.ts` | **加固** |
| `opportunities.getBenefitLedger` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.getCardOpportunities` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.getOpportunityDetail` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.setOpportunityFollowed` | Holder/User | `prependActor: true` | 同上 | **加固** |
| `opportunities.getTodayAvailableCount` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.previewOpportunityCandidates` | Admin | `prependActor: true, admin: true` | `admin: true` | 保持 |
| `opportunities.publishOpportunityVersion` | Holder/Admin | `prependActor: true` | `visibility='shared'` 强制 `actor.role === 'admin'`；`visibility='private'` 经统一 `scope.server.ts` 校验 `private_holder_id` | **加固** |
| `opportunities.archiveOpportunityDefinition` | Admin | `prependActor: true, admin: true` | `admin: true` | 保持 |
| `opportunities.exportOpportunityUsages` | Holder | `prependActor: true` | 统一 `scope.server.ts` | **加固** |
| `opportunities.getLegacyBenefitUsages` | Holder | **误设 `prependActor: true`，无 `memberGuard`** | **高危修复**：**移除 `prependActor: true`**（底层签名为 `(holderId: string)`），补齐 `memberGuard: guardHolder(0)` | **加固** |
| `opportunities.getLegacyPromoUsages` | Holder | **误设 `prependActor: true`，无 `memberGuard`** | **高危修复**：**移除 `prependActor: true`**（底层签名为 `(holderId: string)`），补齐 `memberGuard: guardHolder(0)` | **加固** |
| `opportunities.getOpportunityCalendar` | Holder | `prependActor: true` | 统一 `scope.server.ts` | **加固** |
| `opportunities.getOpportunityReminders` | Holder/User | `prependActor: true` | 同上 | **加固** |
| `opportunities.updateOpportunityReminderState` | User | `prependActor: true` | 按 `actor.user_id` 隔离 | 保持 |
| `opportunities.getOpportunityTasks` | Holder | `prependActor: true` | 统一 `scope.server.ts` | **加固** |
| `opportunities.saveOpportunityTask` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.updateManualTaskProgress` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.recordOpportunityClaim` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.recordTaskRewardReceived` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.voidOpportunityClaim` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.recordOpportunityBooking` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.completeOpportunityBooking` | Holder | `prependActor: true` | 同上 | **加固** |
| `opportunities.cancelOpportunityBooking` | Holder | `prependActor: true` | 同上 | **加固** |

#### (E) `passwordVault`、`gmail`、`gmail-ledger`、`sync-gmail`、`preferences`、`notifications`、`payables`、`devices`、`push`、`reminders` 模块（45 条）

| 模块.方法 | 分类 | 现状配置 | 目标 `registry.ts` 与 SQL 判定规则 | 状态 |
|---|---|---|---|---|
| `passwordVault.listPasswordRules` | User | `bindUser: 0` | `bindUser: 0`（`user_id = session.id`） | 保持 |
| `passwordVault.createPasswordRule` | User/Holder | `bindField(0,'user_id')` + `holder_id` 校验 | 全角色执行 `memberGuard` | 保持 |
| `passwordVault.updatePasswordRule` | User/Holder | `bindUser: 2` + `holder_id` 校验 | 全角色执行 `memberGuard` + `impl` 内 `getPasswordRuleOrThrow(ruleId, userId)` | 保持 |
| `passwordVault.deletePasswordRule` | User | `bindUser: 1` | `bindUser: 1` + `impl` 内 `getPasswordRuleOrThrow` | 保持 |
| `gmail.getGmailConnection` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `gmail.syncGmailNow` | User | `bindUser: 0` | `bindUser: 0`；内部同步前校验 `T2-13` AI 同意 | **加固** |
| `gmail.disconnectGmail` | User | `bindUser: 0` | `bindUser: 0`；补充调用 Google `/revoke` 吊销 | **加固** |
| `gmail.getGmailConnections` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `gmail.updateGmailConnection` | User/Holder | `bindUser: 2` + `default_holder_id` 校验 | 全角色执行 `memberGuard` + `loadOwnedConnection` | 保持 |
| `gmail.syncGmailConnection` | User | `bindUser: 1` | `bindUser: 1` + `loadOwnedConnection` + `T2-13` AI 同意校验 | **加固** |
| `gmail.disconnectGmailConnection` | User | `bindUser: 1` | `bindUser: 1` + `loadOwnedConnection` + Google `/revoke` | **加固** |
| `gmail-ledger.getGmailLedgerEntries` | User | `scopeLedgerOptions(0)` | 全角色执行 `scopeLedgerOptions(0)`（原 `admin` 跳过守卫会看全库账本，现强制 `createdBy: ctx.userId`） | **加固** |
| `gmail-ledger.getGmailLedgerSummary` | User | `scopeLedgerUserArg(0)` | 全角色执行 `scopeLedgerUserArg(0)` | **加固** |
| `gmail-ledger.markPayment` | User | `assertLedgerAccess(0)` | 全角色执行 `assertLedgerAccess(0)`（已封板返 409） | 保持 |
| `gmail-ledger.updateLedgerAmount` | User | `assertLedgerAccess(0)` | 全角色执行 `assertLedgerAccess(0)`（已封板返 409） | 保持 |
| `gmail-ledger.getGmailLedgerBanks` | User | `scopeLedgerUserArg(0)` | 全角色执行 `scopeLedgerUserArg(0)` | **加固** |
| `gmail-ledger.migrateLegacyLedgerToDrafts` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `sync-gmail.syncGmailLedgerToCardsAndBills` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `preferences.getUserPreferences` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `preferences.updateUserPreferences` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `preferences.getUserImportPreferences` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `preferences.updateUserImportPreferences` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `notifications.getNotifications` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `notifications.getUnreadNotificationCount` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `notifications.markNotificationRead` | User | `bindUser: 0` | `bindUser: 0`（SQL 含 `WHERE id = ? AND user_id = ?`） | 保持 |
| `notifications.markAllNotificationsRead` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `notifications.deleteNotification` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `notifications.deleteAllNotifications` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `payables.getRecurringPayables` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `payables.getPayableCustomCategories` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `payables.savePayableCustomCategory` | User | `bindUser: 0` | `bindUser: 0` | 保持 |
| `payables.createRecurringPayable` | User/Holder | `bindField(0,'created_by')` + `holder_id` 校验 | 全角色执行 `memberGuard` | 保持 |
| `payables.updateRecurringPayable` | User/Holder | `assertPayableAccess(0)` | 全角色执行 `assertPayableAccess(args[0], ctx)`；若 `args[1]?.holder_id` 非空，追加 `assertHolderAccess(args[1].holder_id, ctx)` | **加固** |
| `payables.deleteRecurringPayable` | User | `assertPayableAccess(0)` | 全角色执行 `assertPayableAccess(args[0], ctx)` | 保持 |
| `payables.payRecurringPayable` | User | `assertPayableAccess(0)` | 全角色执行 `assertPayableAccess(args[0], ctx)` | 保持 |
| `payables.getPayablePayments` | User | `assertPayableAccess(0)` | 全角色执行 `assertPayableAccess(args[0], ctx)` | 保持 |
| `devices.registerToken` | User | `bindUser: 1` | `bindUser: 1`；扩展接收 `apnsEnvironment`（`T5-3`） | **加固** |
| `devices.unregisterToken` | User | `bindUser: 1` | `bindUser: 1` | 保持 |
| `push.subscribePush` | User | `bindUser: 1` | `bindUser: 1` | 保持 |
| `reminders.getDueBillsForReminders` | Holder | `bindUser: 0` | `bindUser: 0`；SQL 改用 `holderScopeSql` | **加固** |
| `reminders.getSentReminderKeys` | Holder | 条件遍历 `assertBillAccess` | 修复非数组逃逸：`memberAssert(Array.isArray(args[0]))` 后逐笔校验 `assertBillAccess` | **加固** |
| `reminders.recordBillReminder` | Holder | `guardBill(0)` | 全角色执行 `guardBill(0)` | 保持 |
| `reminders.getActiveLoanCards` | Holder | 仅 `memberFilter` | `bindUser: 0` + `memberFilter`；SQL 直接 `JOIN card_holders` 按 `holderScopeSql` 过滤 | **加固** |
| `reminders.hasLoanReminderLog` | Holder | `guardCard(0)` | 全角色执行 `guardCard(0)` | 保持 |
| `reminders.recordLoanReminder` | Holder | `guardCard(0)` | 全角色执行 `guardCard(0)` | 保持 |

### 2.5 `sync/push`、`sync/pull` 统一与 `T1-7` 存量迁移后游标重置策略（`T1-5` / `T1-7`）

1. **`sync/push` 在线/离线边界（配合 `T4-5`）**：
   - `sync/push` 通过 `dispatchRpc` 自动复用全部 W1 守卫。
   - **保持在线专属（不进入 `OFFLINE_SYNC_MUTATIONS`）**：`holders.deleteHolder`、`cards.deleteCard`、`bills.deleteBill`、`payments.deletePayment`、`banks.createPrivateBank`、账单附件解析导入及账号安全接口（级联删除涉及 R2 对象与多表约束，断网时由客户端直接禁用并提示原因）。
   - **支持离线幂等重放（已在或加入 `OFFLINE_SYNC_MUTATIONS`）**：保持现有 28 项白名单不变，新增 `holders.createHolder`（要求客户端提供合法 UUID `id`，同 `cards.createCard` 重放幂等）与 `holders.updateHolder`（按主键幂等覆盖）。
2. **`sync/pull` 归属口径统一**：
   - 将 `app/api/sync/pull/route.ts` 的 `holderScope(session)` 统一改为无角色分支的 `holderScopeSql('ch', session.id)`，并同时应用于 Phase 1（`card_holders`、`credit_accounts`、`credit_cards`、`bills`、`bill_card_subtotals`、`payments`）、Direction 3（`bill_items`、`installment_plans`）与 Phase 2（`opportunity_*`）全部持卡人关联表。
   - `SYNCABLE_TABLES.banks` 与 `card_products` 的 `owner` 改为 `(session) => ({ sql: '(t.owner_user_id IS NULL OR t.owner_user_id = ?)', binds: [session.id] })`；读取 `banks` 时将 `COALESCE(t.display_name, t.name) AS name` 写回响应 `row.name`，保证客户端 `Bank` 模型零改动。
   - 补齐 `0032` 遗漏的级联删除同步触发器：`BEFORE DELETE ON bills` / `credit_cards` / `card_holders` 补写 `bill_card_subtotals` 的 `delete` 事件；`BEFORE DELETE ON card_holders` 补写 `credit_accounts` 的 `delete` 事件；所有持卡人表触发器通过统一视图 `sync_holder_owners`（`managed_by ∪ active holder_shares.grantee_user_id`）扇出写入 `sync_changes`。
3. **`T1-7` 存量迁移后的老用户 `sync/pull` 游标重置双保险策略**：
   - **约束事实**：iOS `SyncEngine.swift:227` 存在硬断言 `guard response.cursor >= cursor else { throw SyncError.invalidCursor }`。服务端**严禁**对携带高水位 `cursor` 的旧客户端直接返回 `cursor: 0`。
   - **第一重保障（服务端增量尾部重放，零客户端改动即生效）**：
     - `T1-7` 存量归属修正脚本在修正 `card_holders.managed_by` / 写入 `holder_shares` 后，按拓扑父子顺序（`card_holders` → `credit_accounts` → `credit_cards` → `bills` → `bill_card_subtotals` → `payments` → `bill_items` → `installment_plans` → `opportunity_*`）向 `sync_changes` **追加一批新 `seq` 的 `upsert` 记录**；对因移除 `auth_user_id` 隐式绑定而失去访问权的旧 `owner_id`，追加对应 `delete` 记录。
     - 存量客户端下次以原有 `cursor` 调用 `sync/pull` 时，`new_seq > cursor` 自然命中，既满足单调递增断言，又能完整补齐历史归属数据并剔除越权残留缓存。
   - **第二重保障（客户端 `v6` 迁移重置 + `sync_epoch` 协议兜底）**：
     - `users` 表新增 `sync_epoch INTEGER NOT NULL DEFAULT 1`；`POST /api/sync/pull` 响应新增兼容字段 `sync_epoch: number` 与 `reset_required: boolean`（当请求携带 `client_sync_epoch < user.sync_epoch` 时置 `true`，同时正常返回当前 `cursor` 不破坏旧版断言）。
     - iOS `DatabaseManager.swift` 新增 `v6_w1_ownership_resync` 迁移：升级至 1.0 时在本地无待推 `mutation_outbox` 的前提下清空缓存快照并将 `sync_meta['sync_cursor']` 置 `'0'`（沿用 `v2`/`v3`/`v5` 成熟惯例）；若存在未推 `mutation_outbox`，则由 `SyncEngine.sync()` 先完成 `push()` 清空 outbox，检测到服务端 `reset_required == true` 后清空本地同步表并从 `cursor = 0` 全量重拉，记录 `sync_meta['client_sync_epoch'] = String(response.syncEpoch)`。

---

## 3. W2-S 账号体系、Apple 登录吊销与删号级联架构（`T2-1`～`T2-8` / `T2-13` / `T5-3`）

### 3.1 D1 数据库迁移 DDL 清单（供 `HUB-481` 直接落地）

> **D1 / SQLite 语法红线**：
> 1. SQLite **不支持** `ALTER TABLE ... ADD COLUMN ... UNIQUE`（内联唯一约束会直接报错），必须拆分为 `ALTER TABLE ADD COLUMN` + `CREATE UNIQUE INDEX ... WHERE col IS NOT NULL`。
> 2. D1 在迁移中强制开启 `PRAGMA foreign_keys = ON`，禁止对已被外键引用的主表（如 `users`、`banks`、`card_products`）执行 `DROP TABLE` 重建；一律采用增量 `ALTER TABLE ADD COLUMN` + 条件唯一索引。
> 3. `T1-7` 数据修复脚本须输出迁移前后**记录行数**与**分币种账单/已还金额总额**对账单，确保幂等重跑零漂移。

#### 迁移文件 1：`migrations/d1/0046_w1_ownership_and_private_catalog.sql`

```sql
-- 1. 显式持卡人共享授权表（替代 card_holders.auth_user_id 隐式邮箱绑定）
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

-- 2. 用户私有银行与私有卡产品归属列（支撑 T4-2 目录外“其他银行”，无需 DROP TABLE banks）
-- 公共目录行 owner_user_id IS NULL；用户私有银行 owner_user_id = user.id，
-- banks.name 写入 'priv:' || user_id || ':' || normalized_name 以满足既有全局 UNIQUE(name)，
-- 真实展示名存 display_name，读取与 sync/pull 投影 COALESCE(display_name, name) AS name。
ALTER TABLE banks ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE banks ADD COLUMN display_name TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_banks_owner ON banks(owner_user_id, is_active);
CREATE UNIQUE INDEX IF NOT EXISTS idx_banks_private_owner_display
  ON banks(owner_user_id, lower(display_name))
  WHERE owner_user_id IS NOT NULL AND display_name IS NOT NULL;

ALTER TABLE card_products ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_card_products_owner ON card_products(owner_user_id, is_active);

-- 3. 受控级联清理门闩表：日常业务维持 0013 不可变事件/规则约束，
-- 仅在服务端销户(T2-6) / 删持卡人(T1-4) / 删卡(T1-4) 原子 batch 事务内放行清理。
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
  WHERE (l.scope_type = 'user' AND l.scope_id = (SELECT actor_user_id FROM opportunity_commands WHERE id = OLD.command_id))
     OR (l.scope_type = 'holder' AND OLD.account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id = l.scope_id))
     OR (l.scope_type = 'card' AND OLD.account_id IN (SELECT account_id FROM opportunity_account_cards WHERE card_id = l.scope_id))
)
BEGIN
  SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_EVENT');
END;

DROP TRIGGER IF EXISTS opportunity_versions_no_delete;
CREATE TRIGGER opportunity_versions_no_delete BEFORE DELETE ON opportunity_rule_versions
WHEN EXISTS (
  SELECT 1 FROM opportunity_definitions d WHERE d.id = OLD.definition_id AND d.visibility = 'shared'
) OR NOT EXISTS (
  SELECT 1 FROM _cascade_purge_locks l
  JOIN opportunity_definitions d ON d.id = OLD.definition_id
  WHERE d.visibility = 'private'
    AND (
      (l.scope_type = 'user' AND l.scope_id = d.created_by)
      OR (l.scope_type = 'holder' AND l.scope_id = d.private_holder_id)
    )
)
BEGIN
  SELECT RAISE(ABORT, 'OPPORTUNITY_IMMUTABLE_VERSION');
END;

-- 4. 统一同步归属视图（供 Phase 1/2 触发器扇出 sync_changes）与补齐 0032 缺失的级联删除触发器
DROP VIEW IF EXISTS phase2_sync_holder_owners;
CREATE VIEW phase2_sync_holder_owners AS
  SELECT id AS holder_id, managed_by AS owner_id FROM card_holders WHERE managed_by IS NOT NULL
  UNION
  SELECT holder_id, grantee_user_id AS owner_id FROM holder_shares WHERE status = 'active';

-- 更新目录触发器：公共目录 owner_id = NULL，私有目录 owner_id = owner_user_id
DROP TRIGGER IF EXISTS trg_banks_insert;
DROP TRIGGER IF EXISTS trg_banks_update;
DROP TRIGGER IF EXISTS trg_banks_delete;
CREATE TRIGGER trg_banks_insert AFTER INSERT ON banks BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'banks', NEW.id, 'upsert');
END;
CREATE TRIGGER trg_banks_update AFTER UPDATE ON banks BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'banks', NEW.id, 'upsert');
END;
CREATE TRIGGER trg_banks_delete AFTER DELETE ON banks BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (OLD.owner_user_id, 'banks', OLD.id, 'delete');
END;

DROP TRIGGER IF EXISTS trg_card_products_insert;
DROP TRIGGER IF EXISTS trg_card_products_update;
DROP TRIGGER IF EXISTS trg_card_products_delete;
CREATE TRIGGER trg_card_products_insert AFTER INSERT ON card_products BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'card_products', NEW.id, 'upsert');
END;
CREATE TRIGGER trg_card_products_update AFTER UPDATE ON card_products BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (NEW.owner_user_id, 'card_products', NEW.id, 'upsert');
END;
CREATE TRIGGER trg_card_products_delete AFTER DELETE ON card_products BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op) VALUES (OLD.owner_user_id, 'card_products', OLD.id, 'delete');
END;

-- 补齐 0032 级联删除时的 sync_changes 捕获（父行删除前捕获 bill_card_subtotals 与 credit_accounts）
CREATE TRIGGER IF NOT EXISTS trg_bills_cascade_sync_subtotals
BEFORE DELETE ON bills
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT ch.managed_by, 'bill_card_subtotals', bcs.id, 'delete'
  FROM credit_cards cc
  JOIN card_holders ch ON ch.id = cc.holder_id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = OLD.id
  WHERE cc.id = OLD.card_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_credit_cards_cascade_sync_subtotals
BEFORE DELETE ON credit_cards
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT ch.managed_by, 'bill_card_subtotals', bcs.id, 'delete'
  FROM card_holders ch
  JOIN bills b ON b.card_id = OLD.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE ch.id = OLD.holder_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_card_holders_cascade_sync_accounts_subtotals
BEFORE DELETE ON card_holders
BEGIN
  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'bill_card_subtotals', bcs.id, 'delete'
  FROM credit_cards cc
  JOIN bills b ON b.card_id = cc.id
  JOIN bill_card_subtotals bcs ON bcs.bill_id = b.id
  WHERE cc.holder_id = OLD.id;

  INSERT INTO sync_changes (owner_id, tbl, row_id, op)
  SELECT OLD.managed_by, 'credit_accounts', ca.id, 'delete'
  FROM credit_accounts ca
  WHERE ca.holder_id = OLD.id;
END;
```

#### 迁移文件 2：`migrations/d1/0047_w2_account_apple_and_deletion.sql`

```sql
-- 1. users 表扩展：邮箱验证、第三方身份绑定、Apple 加密刷新令牌、会话纪元、同步纪元、AI 单独同意
ALTER TABLE users ADD COLUMN email_verified_at TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN google_sub TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN apple_sub TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN apple_refresh_token_enc TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN apple_email_is_private INTEGER NOT NULL DEFAULT 0
  CHECK (apple_email_is_private IN (0, 1));
ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 1 CHECK (session_epoch >= 1);
ALTER TABLE users ADD COLUMN sync_epoch INTEGER NOT NULL DEFAULT 1 CHECK (sync_epoch >= 1);
ALTER TABLE users ADD COLUMN ai_consent_version TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN ai_consent_at TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN ai_consent_revoked_at TEXT DEFAULT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
  ON users(google_sub) WHERE google_sub IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_sub
  ON users(apple_sub) WHERE apple_sub IS NOT NULL;

-- 幂等回填历史 Google 登录账号的 google_sub 与存量账号的 email_verified_at（防上线锁死既有家庭用户）
UPDATE users
SET google_sub = substr(password_hash, 8)
WHERE password_hash LIKE 'google:%' AND google_sub IS NULL;

UPDATE users
SET email_verified_at = created_at
WHERE email_verified_at IS NULL;

-- 2. 一次性验证码表（注册邮箱验证 / OTP 登录 / 重置密码 / 销户确认）
CREATE TABLE IF NOT EXISTS auth_verification_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (
    purpose IN ('register_verify', 'login_otp', 'reset_password', 'delete_account')
  ),
  code_hash TEXT NOT NULL, -- HMAC-SHA256(SESSION_SECRET, purpose || ':' || lower(email) || ':' || code)
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  expires_at TEXT NOT NULL,
  consumed_at TEXT DEFAULT NULL,
  request_ip_hash TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_auth_codes_lookup
  ON auth_verification_codes(email, purpose, consumed_at, expires_at DESC);

-- 3. 邮件投递日志与退信抑制名单（支撑 T2-1 发信审计与硬退信/投诉熔断）
CREATE TABLE IF NOT EXISTS email_delivery_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  recipient_hash TEXT NOT NULL, -- SHA-256(lower(email))，销户后零明文邮箱残留
  template TEXT NOT NULL CHECK (
    template IN ('register_verify', 'login_otp', 'reset_password', 'delete_account_confirm', 'password_changed_notice')
  ),
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'sent', 'delivered', 'bounced', 'complained', 'failed')
  ),
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_email_delivery_provider_msg
  ON email_delivery_logs(provider, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_email_delivery_recipient
  ON email_delivery_logs(recipient_hash, status, created_at DESC);

CREATE TABLE IF NOT EXISTS email_suppressions (
  recipient_hash TEXT PRIMARY KEY, -- SHA-256(lower(email))
  reason TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'manual')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- 4. 推送设备表新增 APNs 环境列（支撑 T5-3 开发/生产双通道精准路由）
ALTER TABLE device_tokens
  ADD COLUMN apns_environment TEXT NOT NULL DEFAULT 'production'
  CHECK (apns_environment IN ('development', 'production'));
CREATE INDEX IF NOT EXISTS idx_device_tokens_user_env
  ON device_tokens(user_id, platform, apns_environment);

-- 5. 删号匿名审计日志表（支撑 T2-6 合规留痕，严禁包含邮箱/姓名/IP/卡号等任何个人信息）
CREATE TABLE IF NOT EXISTS account_deletion_audit_logs (
  id TEXT PRIMARY KEY,
  user_id_hash TEXT NOT NULL, -- HMAC-SHA256(SESSION_SECRET, 'account-delete-audit/v1:' || user_id)
  auth_providers_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(auth_providers_json)),
  deleted_counts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(deleted_counts_json)),
  apple_revoke_status TEXT NOT NULL DEFAULT 'not_applicable'
    CHECK (apple_revoke_status IN ('not_applicable', 'revoked', 'failed')),
  gmail_revoke_status TEXT NOT NULL DEFAULT 'not_applicable'
    CHECK (gmail_revoke_status IN ('not_applicable', 'revoked', 'partial_failed')),
  r2_objects_deleted INTEGER NOT NULL DEFAULT 0 CHECK (r2_objects_deleted >= 0),
  completed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
```

### 3.2 认证、验证码、会话吊销与运营门禁接口规范（`T2-1`～`T2-4` / `T2-7` / `T2-8` / `T2-13`）

1. **会话纪元与未验证拦截（`lib/session.ts` + `lib/auth-guard.server.ts`）**：
   - `SessionPayload` 扩展可选字段 `ep?: number`（签发时取 `users.session_epoch`，缺省旧令牌按 `1` 处理，保证升级不踢现存登录态）。
   - 所有业务入口（`/api/rpc/*`、`/api/sync/push`、`/api/sync/pull`、`/api/attachments/*`、`/api/gmail/*`）统一经过 `requireVerifiedActiveSession(request, { isWrite })`：
     1. 验签 `wc_user` Cookie 或 `Bearer` 令牌。
     2. 单主键读取 `users(id, email, name, email_verified_at, session_epoch, sync_epoch)` + 内存短缓存（5s）读取 `system_settings(maintenance_mode, min_client_version)`。
     3. 若用户不存在或 `(payload.ep ?? 1) !== userRow.session_epoch` → 返回 **`401` `{ error: "登录状态已失效，请重新登录", code: "SESSION_REVOKED" }`**（实现改密/销户后其他设备 7 天令牌**秒级吊销**）。
     4. 若 `maintenance_mode.enabled === true && session.role !== 'admin'` → 返回 **`503` `{ error: maintenance_mode.message || "系统维护中，请稍后重试", code: "MAINTENANCE_MODE" }`**。
     5. 若 `isWrite` 且请求头 `X-Client-Platform: ios` 的 `X-Client-Version` 低于 `min_client_version.ios` → 返回 **`426` `{ error: "当前版本过低，请升级至最新版本", code: "CLIENT_UPGRADE_REQUIRED", min_version: min_client_version.ios }`**。
     6. 若 `!userRow.email_verified_at` → 返回 **`403` `{ error: "请先完成邮箱验证后再使用", code: "EMAIL_NOT_VERIFIED" }`**。
2. **新增/扩展 REST 接口契约**：
   - `GET /api/app-config`（公开免登录）：返回 `{ allow_registration, maintenance_mode, min_client_version, current_ai_consent_version: "2026-11-29", legal_urls: { privacy: "https://app.all-bill.com/privacy", terms: "https://app.all-bill.com/terms", support: "https://app.all-bill.com/support" } }`。
   - `POST /api/auth/register`：
     - 检查 `allow_registration`（关闭且非管理员邮箱返 `403 REGISTRATION_CLOSED`）及 IP 限流。
     - 新建用户 `email_verified_at = NULL`，生成 6 位数字验证码（有效期 10 分钟，HMAC 落 `auth_verification_codes`），通过 D8 发信通道（Resend / Cloudflare Email）异步投递并记 `email_delivery_logs`。
     - 响应返回 `{ user: { ...user, email_verified: false }, verification_required: true, token?, refresh_token? }`（令牌仅可用于调用验证邮箱、重发验证码、登出、销户接口）。
   - `POST /api/auth/send-code`：`{ email, purpose }`。限流：同一 `email + purpose` 60 秒冷却、每小时最多 5 次；同一 IP 每小时最多 15 次（复用扩展 `auth_login_attempts` 原子计数窗口）；命中 `email_suppressions` 硬退信地址直接拒绝发送。对 `login_otp` / `reset_password` 在邮箱未注册时返回相同成功提示，防止枚举注册邮箱。
   - `POST /api/auth/verify-email`：`{ email, code, issue_token?: boolean }` → 恒定时间比对 `code_hash`，错误递增 `attempt_count`（达 5 次该码作废），成功则原子标记 `consumed_at = now()` 与 `users.email_verified_at = COALESCE(email_verified_at, now())`，换发正式会话令牌。
   - `POST /api/auth/token` 扩展 `grant_type`：
     - `password`：保持兼容；若 `email_verified_at IS NULL`，返回 `403` `{ error: "邮箱尚未验证，请先输入验证码完成验证", code: "EMAIL_NOT_VERIFIED" }`。
     - `otp`：`{ grant_type: "otp", email, code }` → 校验 `login_otp` 验证码，自动补齐 `email_verified_at`，下发 `token` + `refresh_token`。
     - `google`：补充 **`T2-4` 防抢注合并规则**：当按 `email` 查到已有用户但 `existing.email_verified_at IS NULL` 时，**拒绝自动合并**，返回 `409` `{ error: "该邮箱存在未验证的注册记录，请先验证邮箱或重置密码", code: "EMAIL_UNVERIFIED_CONFLICT" }`（Web 端 `/api/auth/google/callback` 同步执行相同守卫）。
     - `apple`：见 §3.3。
   - `POST /api/auth/password/reset`：`{ email, code, new_password }` → 校验 `reset_password` 验证码与新密码长度（≥ 8 字符），原子更新 `password_hash`、`email_verified_at = COALESCE(email_verified_at, now())`、`session_epoch = session_epoch + 1`，并执行 `DELETE FROM session_refresh_tokens WHERE user_id = ?` 吊销全部设备长效会话。
   - `POST /api/auth/password/change`（需已登录）：`{ current_password?, otp_code?, new_password }` → 密码账号校验 `current_password`（纯第三方登录首次设密校验 `otp_code`），更新 `password_hash`、`session_epoch = session_epoch + 1`，清空旧 `session_refresh_tokens` 并为当前设备签发新 `token`（带新 `ep`）与新 `refresh_token`。
   - `POST /api/auth/profile`（需已登录）：`{ name }` → 修改昵称（`T2-9`），校验 1–40 字符。
   - `POST /api/auth/ai-consent`（需已登录，支撑 `T2-13`）：`{ granted: boolean, version: string }` → `granted = true` 时写 `ai_consent_version = version, ai_consent_at = now(), ai_consent_revoked_at = NULL`；`granted = false` 时写 `ai_consent_revoked_at = now()`。邮件转发 Worker（`email-worker`）、Gmail 同步与 `billDrafts.importAndParseBill` 调用外部 AI 前统一查验：`ai_consent_at IS NOT NULL AND ai_consent_revoked_at IS NULL`，未同意或已撤回时仅保存原始草稿/邮件记录（`parse_status = 'ai_consent_required'`），绝不向第三方 AI 发送任何账单文本或图片。

### 3.3 Sign in with Apple 认证与吊销完整时序（`T2-5` / `T2-6`）

#### 加密与密钥规范（`lib/apple/token-crypto.ts` & `lib/apple/oauth.server.ts`）
- **环境变量**：
  - `wrangler.jsonc` `vars`：`APPLE_BUNDLE_ID = "com.chunfenshijie.worldcredit"`，`APPLE_TEAM_ID = "27LU47J28S"`，`APPLE_KEY_ID = "<10位KeyID>"`（可选 `APPLE_SERVICES_ID` 供 Web 登录扩展）。
  - Worker Secret：`APPLE_PRIVATE_KEY`（Apple Developer 下载的 `.p8` PKCS#8 P-256 私钥原文）。
- **Apple `refresh_token` 静态加密（HKDF 域隔离）**：
  - 使用 `SESSION_SECRET` 经 WebCrypto `HKDF-SHA256` 派生 256-bit `AES-GCM` 密钥：
    - `salt = "worldcredit-apple-auth"`
    - `info = "apple-refresh-token/v1:" + userId`
  - 密文格式：`'v1:' + base64url(12B IV || AES-GCM Ciphertext)`，与 `gmail_connections` 和 `statement_password_vault` 完全域隔离，跨模块、跨用户密文不可互解。
- **动态 `client_secret` 签发**：每次请求 Apple `/auth/token` 或 `/auth/revoke` 时，用 `APPLE_PRIVATE_KEY` 现场签发有效期 300 秒的 `ES256` JWT（`iss = APPLE_TEAM_ID`, `sub = clientId`, `aud = "https://appleid.apple.com"`）。

```mermaid
sequenceDiagram
  autonumber
  participant iOS as iOS App (ASAuthorizationController)
  participant API as Worker (/api/auth/token & /api/auth/account/delete)
  participant Apple as Apple ID Server (appleid.apple.com)
  participant D1 as Cloudflare D1
  participant R2 as Cloudflare R2

  rect rgb(240, 248, 255)
  Note over iOS,D1: 阶段 A：Sign in with Apple 注册 / 登录 (T2-5)
  iOS->>Apple: 请求 Apple ID 授权 (.fullName, .email, SHA256(nonce))
  Apple-->>iOS: identityToken + authorizationCode + fullName(仅首次非空)
  iOS->>API: POST /api/auth/token { grant_type:"apple", id_token, authorization_code, nonce, full_name }
  API->>Apple: GET /auth/keys (缓存 JWKS 验签 iss/aud/exp/nonce)
  API->>Apple: POST /auth/token (code=authorization_code, client_id, client_secret)
  Apple-->>API: { access_token, refresh_token, id_token } (二次核对 sub 一致)
  API->>D1: 1. 查 apple_sub 命中则直接登录并刷新加密 apple_refresh_token_enc<br/>2. 未命中查 email：若已有账号且 email_verified_at IS NULL 则返 409 防抢注；<br/>   若已验证则绑定 apple_sub；否则新建用户并保存首次 full_name
  API-->>iOS: 200 { token, refresh_token, user }
  end

  rect rgb(255, 245, 245)
  Note over iOS,R2: 阶段 B：删除账号与凭证吊销级联清理 (T2-6 / T2-11)
  iOS->>API: POST /api/auth/account/delete (Bearer + 二次认证凭据: apple_authorization_code / password / otp_code)
  API->>D1: 校验二次认证凭据 & 读取用户 apple_refresh_token_enc / gmail_connections
  alt 绑定了 Apple 登录 (apple_sub != NULL)
    opt 重认证传入了新鲜 apple_authorization_code
      API->>Apple: POST /auth/token 换取最新 token
    end
    API->>Apple: POST /auth/revoke (client_id, client_secret, token=apple_refresh_token, token_type_hint=refresh_token)
    Apple-->>API: 200 OK (若 5xx 重试 1 次仍失败则中止并返 502 供用户安全重试)
  end
  opt 绑定了 Gmail 连接
    API->>API: POST https://oauth2.googleapis.com/revoke 逐个吊销
  end
  API->>R2: 批量删除精确 storage_path/raw_r2_key + 扫清 draft-files/{uid}/ 与 gmail-raw/{uid}/
  API->>D1: db.batch 单事务：加 _cascade_purge_locks -> 按拓扑逆序清零全部用户表 -> 删 users -> 清 sync_changes -> 写匿名审计行
  API-->>iOS: 200 { ok: true }
  iOS->>iOS: 清空本地 SQLite / Keychain / App Group JSON 快照 / Widget 时间线 -> 回退登录页
  end
```

> **Apple 吊销端点说明**：Apple 官方 OAuth2 吊销接口规范地址为 `https://appleid.apple.com/auth/revoke`（OIDC Discovery 同义端点为 `https://appleid.apple.com/auth/oauth2/v2/revoke`，请求体均为 `application/x-www-form-urlencoded`：`client_id`、`client_secret`、`token`、`token_type_hint=refresh_token`）。客户端必须使用与换取 token 时相同的 `client_id`（iOS 原生端固定为 `com.chunfenshijie.worldcredit`）。

### 3.4 删号级联覆盖清单与全库 42 张表清零矩阵（`T2-6`）

> **为什么不能只执行 `DELETE FROM users WHERE id = ?`？**
> 1. 存量库中 `user_preferences`、`notification_preferences`、`notification_history`、`recurring_payables`、`push_subscriptions`、`email_parse_logs`、`bill_import_drafts`、`gmail_ledger_entries`、`record_attachments`、`session_refresh_tombstones` 等 **12 张表没有指向 `users(id)` 的外键**，仅删 `users` 会留下永久孤儿数据，且同邮箱重注册或审计核查时残留行数不为 0。
> 2. `promo_usages.card_id` 定义为 `ON DELETE SET NULL`，若不先显式删除，删卡后会变成 `card_id IS NULL` 的残留孤儿行。
> 3. `0013`–`0017` 的 14 张权益表全部是 `ON DELETE RESTRICT`，不按叶→根拓扑顺序显式删除会直接触发外键中止。
> 4. 业务表删除触发器会往 `sync_changes` 追加 `delete` 记录，因此 **`DELETE FROM sync_changes WHERE owner_id = ?` 必须在 `DELETE FROM users` 之后执行**。

#### 外部存储清理（在 `db.batch` 之前幂等执行）
1. **Cloudflare R2 (`env.ATTACHMENTS`)**：
   - 收集精确键：`record_attachments`（`uploaded_by = uid` 或关联 `draft` / `bill` / `card` / `holder` 归属 `uid`）的 `storage_path`，以及 `gmail_sync_messages`（`user_id = uid`）的 `raw_r2_key`。
   - 扫描前缀兜底：`bucket.list({ prefix: 'draft-files/' + uid + '/' })` 与 `bucket.list({ prefix: 'gmail-raw/' + uid + '/' })`。
   - 分批执行 `bucket.delete(keys)`（每批 ≤ 1000 个键），统计 `r2_objects_deleted`。
2. **第三方 OAuth 令牌吊销**：Apple `/auth/revoke` + Google `https://oauth2.googleapis.com/revoke`。

#### D1 全量表级联删除拓扑执行序（单次或分阶段幂等 `db.batch`）

| 执行步序 | 表名 | 关联归属列 / 关系 | 现有外键行为 | 删号事务精确 SQL 动作 | 删后验收行数 |
|---|---|---|---|---|---|
| 0 | `_cascade_purge_locks` | `scope_type, scope_id` | — | `INSERT OR REPLACE` 写入 `('user', uid)` 及该用户全部 `('holder', hid)` | 步序 39 移除后为 `0` |
| 1 | `opportunity_notification_deliveries` | `job_id -> opportunity_notification_jobs` | `RESTRICT` | `DELETE WHERE job_id IN (SELECT id FROM opportunity_notification_jobs WHERE user_id = ? OR holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?))` | `0` |
| 2 | `opportunity_notification_jobs` | `user_id`, `holder_id` | `RESTRICT` | `DELETE WHERE user_id = ? OR holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)` | `0` |
| 3 | `opportunity_reminder_states` | `user_id` | `RESTRICT` | `DELETE WHERE user_id = ?` | `0` |
| 4 | `opportunity_user_states` | `user_id`, `account_id` | `RESTRICT` | `DELETE WHERE user_id = ? OR account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?))` | `0` |
| 5 | `opportunity_fulfillments` | `holder_id`, `created_by`, `updated_by` | `RESTRICT` | `DELETE WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ? OR updated_by = ?` | `0` |
| 6 | `opportunity_legacy_links` | `assigned_by`, `target_usage_id` | `RESTRICT` | `DELETE WHERE assigned_by = ? OR target_usage_id IN (SELECT id FROM opportunity_usages WHERE created_by = ? OR updated_by = ? OR account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)))` | `0` |
| 7 | `opportunity_events` | `command_id`, `account_id` | `RESTRICT` + Trigger | `DELETE WHERE command_id IN (SELECT id FROM opportunity_commands WHERE actor_user_id = ?) OR account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?))` | `0` |
| 8 | `opportunity_write_checks` | `command_id` | `RESTRICT` | `DELETE WHERE command_id IN (SELECT id FROM opportunity_commands WHERE actor_user_id = ?)` | `0` |
| 9 | `opportunity_commands` | `actor_user_id` | `RESTRICT` | `DELETE WHERE actor_user_id = ?` | `0` |
| 10 | `opportunity_usages` | `account_id`, `created_by`, `updated_by` | `RESTRICT` | `DELETE WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)) OR created_by = ? OR updated_by = ?` | `0` |
| 11 | `opportunity_task_cycles` | `task_id`, `updated_by` | `RESTRICT` | 先 `UPDATE SET updated_by = NULL WHERE updated_by = ?`，再 `DELETE WHERE task_id IN (SELECT id FROM opportunity_tasks WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?)` | `0` |
| 12 | `opportunity_tasks` | `holder_id`, `created_by` | `RESTRICT` | `DELETE WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?` | `0` |
| 13 | `opportunity_cycles` | `account_id`, `verified_by` | `RESTRICT` | 先 `UPDATE SET verified_by = NULL WHERE verified_by = ?`，再 `DELETE WHERE account_id IN (SELECT id FROM opportunity_accounts WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?))` | `0` |
| 14 | `opportunity_account_cards` | `holder_id` | `RESTRICT` | `DELETE WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)` | `0` |
| 15 | `opportunity_accounts` | `holder_id`, `created_by`, `eligibility_confirmed_by` | `RESTRICT` | 先 `UPDATE SET eligibility_confirmed_by = NULL WHERE eligibility_confirmed_by = ?`，再 `DELETE WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?` | `0` |
| 16 | `opportunity_rule_versions` | `definition_id` (private) | `RESTRICT` + Trigger | `DELETE WHERE definition_id IN (SELECT id FROM opportunity_definitions WHERE visibility = 'private' AND (private_holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?))`（注：持共享目录创建记录的管理员账号禁止自助销户，返 `409 ADMIN_ACCOUNT_PROTECTED`） | 私有行 `0` |
| 17 | `opportunity_definitions` | `private_holder_id`, `created_by` (private) | `RESTRICT` | `DELETE WHERE visibility = 'private' AND (private_holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?) OR created_by = ?)` | 私有行 `0` |
| 18 | `promo_usages` | `card_id -> credit_cards` | **`SET NULL`（会留孤儿！）** | **必须在删卡前执行**：`DELETE WHERE card_id IN (SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?)` | `0` |
| 19 | `record_attachments` | `uploaded_by`, `record_type + record_id` | 无外键 | `DELETE WHERE uploaded_by = ? OR (record_type = 'draft' AND record_id IN (SELECT id FROM bill_import_drafts WHERE created_by = ?)) OR (record_type = 'bill' AND record_id IN (SELECT b.id FROM bills b JOIN credit_cards cc ON cc.id = b.card_id JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?)) OR (record_type = 'card' AND record_id IN (SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?)) OR (record_type = 'holder' AND record_id IN (SELECT id FROM card_holders WHERE managed_by = ?))` | `0` |
| 20 | `payments` / `bill_items` / `bill_card_subtotals` / `reminder_logs` | `bill_id` / `card_id` | `CASCADE` | 显式删除归属该用户的 `payments`、`bill_items`、`bill_card_subtotals`、`reminder_logs` | `0` |
| 21 | `installment_plans` | `card_id -> credit_cards` | `CASCADE` | `DELETE WHERE card_id IN (SELECT cc.id FROM credit_cards cc JOIN card_holders ch ON ch.id = cc.holder_id WHERE ch.managed_by = ?)` | `0` |
| 22 | `bills` | `card_id`, `account_id -> credit_accounts` | `account_id` 为 **`RESTRICT`** | **必须在 `credit_accounts` 之前删除**：`DELETE WHERE card_id IN (...) OR account_id IN (SELECT ca.id FROM credit_accounts ca JOIN card_holders ch ON ch.id = ca.holder_id WHERE ch.managed_by = ?)` | `0` |
| 23 | `credit_cards` | `holder_id`, `card_product_id` | `product` 为 **`RESTRICT`** | **必须在私有 `card_products` 之前删除**：`DELETE WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)` | `0` |
| 24 | `credit_accounts` | `holder_id -> card_holders` | `CASCADE` | `DELETE WHERE holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)` | `0` |
| 25 | `statement_password_vault` | `user_id` | `CASCADE` | `DELETE WHERE user_id = ?` | `0` |
| 26 | `gmail_sync_messages` & `gmail_connections` | `user_id` | `CASCADE` | `DELETE FROM gmail_sync_messages WHERE user_id = ?`；`DELETE FROM gmail_connections WHERE user_id = ?` | `0` |
| 27 | `bill_import_drafts` / `gmail_ledger_entries` / `email_parse_logs` | `created_by` / `user_id` | **无外键** | 显式按 `created_by = ?` / `user_id = ?` 全删 | `0` |
| 28 | `holder_shares` | `grantee_user_id`, `granted_by_user_id`, `holder_id` | `CASCADE` | `DELETE WHERE grantee_user_id = ? OR granted_by_user_id = ? OR holder_id IN (SELECT id FROM card_holders WHERE managed_by = ?)` | `0` |
| 29 | `card_holders` | `managed_by`, 历史 `auth_user_id` | `CASCADE` | 先 `UPDATE SET auth_user_id = NULL WHERE auth_user_id = ?`（解除他人持卡人历史残留引用），再 `DELETE WHERE managed_by = ?` | `0` |
| 30 | `card_products` & `banks`（仅私有） | `owner_user_id` | `CASCADE` | 先 `DELETE FROM card_products WHERE owner_user_id = ?`（关联私有 `benefits` 级联删除），再 `DELETE FROM banks WHERE owner_user_id = ?`（公共目录 `owner_user_id IS NULL` 保持不动） | 私有行 `0` |
| 31 | `recurring_payable_payments` & `recurring_payables` & `payable_custom_categories` | `created_by` / `user_id` | **无 `users` 外键** | 先删 `recurring_payable_payments`，再 `DELETE FROM recurring_payables WHERE created_by = ?`，再 `DELETE FROM payable_custom_categories WHERE user_id = ?` | `0` |
| 32 | `merchant_category_rules` | `user_id` | `CASCADE` | `DELETE WHERE user_id = ?` | `0` |
| 33 | `notification_history` / `notification_preferences` / `user_preferences` | `user_id` | **无外键** | 显式按 `user_id = ?` 全删 | `0` |
| 34 | `push_subscriptions` & `device_tokens` | `user_id` | `push` 无外键 | 显式按 `user_id = ?` 全删 | `0` |
| 35 | `session_refresh_tokens` & `session_refresh_tombstones` | `user_id` | `tombstones` 无外键 | 显式按 `user_id = ?` 全删 | `0` |
| 36 | `auth_verification_codes` / `email_delivery_logs` / `sync_mutations` | `user_id` / `email` | `CASCADE` | `DELETE FROM auth_verification_codes WHERE user_id = ? OR lower(email) = lower(?)`；`DELETE FROM email_delivery_logs WHERE user_id = ? OR recipient_hash = ?`；`DELETE FROM sync_mutations WHERE user_id = ?` | `0` |
| 37 | `users` | `id` | 根表 | `DELETE FROM users WHERE id = ?` | `0` |
| 38 | `sync_changes` | `owner_id` | **无外键，且被步序 20–33 触发器写入** | **必须在 `DELETE FROM users` 之后执行**：`DELETE FROM sync_changes WHERE owner_id = ?` | **`0`** |
| 39 | `_cascade_purge_locks` & `account_deletion_audit_logs` | 锁释放 + 匿名留痕 | — | 删除本次锁行；向 `account_deletion_audit_logs` 插入 1 条仅含 `user_id_hash` 与删除计数的匿名审计记录 | 审计表 `+1`（零 PII） |

*(注：其余全局公共表 `system_settings`、`promos`、公共 `benefits`、无用户归属的 `benefit_usages` 及 `auth_login_attempts` / `email_suppressions` 哈希防刷桶不含个人身份关联，不阻断同邮箱重新注册为空白新账号。)*

---

## 4. `T5-6` 数据库与扩展访问边界方案（明确二选一裁决）

### 4.1 扩展直连核查事实

逐文件核查 `ios/` 全部 Target 与 `ios/project.yml` 依赖图，结论如下：

| Target | 工程类型 | 是否链接 `GRDB` | 访问 App Group 内容 | 是否读写 `worldcredit.sqlite` |
|---|---|---|---|---|
| `WorldCredit`（主 App） | `application` (iOS) | 是 | 写入 `watch_snapshot.json` 与 `ShareExtensionCache/cards_lite.json` | **唯一读写方**（`DatabaseManager.defaultDatabase()`） |
| `WorldCreditWidgets` | `app-extension` (iOS) | 间接经 Core（未使用） | 仅调用 `WatchSnapshotManager.shared.load()` 读 `watch_snapshot.json` | **否（零 SQLite 访问）** |
| `WorldCreditShareExtension` | `app-extension` (iOS) | **否**（未链接 Core/GRDB） | 仅读 `ShareExtensionCache/cards_lite.json` + Keychain | **否（零 SQLite 访问）** |
| `WorldCreditWatch` / `WatchWidgets` | watchOS 独立沙盒 | 间接经 Core（未使用） | 通过 `WatchConnectivity` 接收并在手表沙盒读写 `watch_snapshot.json` | **否（跨设备物理隔离）** |

### 4.2 二选一明确裁决：**采用方案 A（迁回主 App 私有目录 `Application Support/Database/`）**

- **裁决结论**：**选择“迁回 App 私有目录”，不采用“留在 App Group 做 GRDB 后台挂起协调”**。
- **技术依据**：
  1. iOS RunningBoard 对 **App Group 共享容器内的文件锁零容忍**：即使没有任何扩展打开 `worldcredit.sqlite`，只要主 App 在挂起瞬间仍持有位于 `group.com.chunfenshijie.worldcredit` 目录下的 SQLite WAL `-shm` 文件锁，系统就会以 `0xdead10cc` 终止进程。静默推送（`UIBackgroundModes: remote-notification`）在锁屏后台唤醒 `AppState.sync()` 完成后立即挂起，是 `0xdead10cc` 的高发路径。
  2. iOS 对**应用私有容器**（`Application Support` / `Documents`）内的 SQLite 连接明确豁免 `0xdead10cc` 强杀。由于所有扩展已采用纯 JSON 快照通信，将 SQLite 留在 App Group 没有任何收益。

### 4.3 私有目录迁移与文件保护实现规范（供 `HUB-486` 直接落地）

1. **新私有数据库路径**：
   - `Application Support/Database/worldcredit.sqlite`（由 `FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Database", isDirectory: true)` 解析）。
   - 对 `Database` 目录设置：
     - `FileProtectionType.completeUntilFirstUserAuthentication`（保持与现有 `DatabaseProtectionRegressionTests.swift` 一致：真机强校验回读属性，既保证开机首次解锁前硬件加密，又允许锁屏期间静默推送唤醒后台同步正常读写）。
     - `URLResourceValues.isExcludedFromBackup = true`（本地库为服务端同步缓存，禁止随未加密备份导出）。
2. **首次启动幂等热迁移步骤（`DatabaseManager.migrateFromLegacyAppGroupIfNeeded`）**：
   - 在 `defaultDatabase()` 打开 `DatabasePool` **之前**执行：
     1. 计算私有目标路径 `privateURL` 与旧共享路径 `legacyURL = groupContainer.appendingPathComponent("worldcredit.sqlite")`。
     2. **场景 1：`privateURL` 不存在，且 `legacyURL` 存在**：
        - 创建并保护私有 `Database/` 目录，准备临时目标文件 `tempURL = Database/worldcredit.sqlite.migrating`（清理可能上次中断遗留的 `tempURL*`）。
        - 以只读/串行 `DatabaseQueue(path: legacyURL.path)` 打开旧库，调用 GRDB 原生在线备份 `sourceQueue.backup(to: destQueue)` 写入 `tempURL`（自动合并旧 `-wal` 未落盘帧并校验 SQLite 页完整性，避免裸 `copyItem` 漏拷 `-wal` 丢失离线 `mutation_outbox`）。
        - 关闭 `sourceQueue` 与 `destQueue`，调用 `FileManager.moveItem(at: tempURL, to: privateURL)` 原子落位，并施加 `completeUntilFirstUserAuthentication` 文件保护。
        - 删除 App Group 下旧 `worldcredit.sqlite`、`worldcredit.sqlite-wal`、`worldcredit.sqlite-shm`。
     3. **场景 2：`privateURL` 已存在，且 `legacyURL`（或 `-wal`/`-shm`）仍残留**：
        - 直接删除 App Group 下残留的 `worldcredit.sqlite*` 三件套（保证崩溃恢复幂等）。
     4. **场景 3：两者均不存在（全新安装）**：
        - 直接在 `privateURL` 初始化新库并运行 `v1`–`v6` 迁移。
3. **登出与销户清理闭环（联动 `T2-11` / `T5-8`）**：
   - `AppState.logout()` 与 `AppState.deleteAccount()` 必须依次完成：
     1. `dbManager.clearUserData()`（含新增 `bill_items`、`installment_plans`、`merchant_category_rules` 本地表清理）。
     2. 清除 Keychain 会话与刷新令牌（`ApiClient` + `ShareKeychainStore` 同组键）。
     3. 清除 `Application Support/PayablesCache/` 下用户快照。
     4. 调用 `WatchSnapshotManager.shared.clear()` 与 `ShareExtensionCacheStore.clear()` 删除 App Group 下的 `watch_snapshot.json` 和 `ShareExtensionCache/cards_lite.json`，并调用 `WidgetCenter.shared.reloadAllTimelines()` 立即刷新小组件为空态。

---

## 5. 下游子任务落地清单与验收门禁映射

| 下游子任务 | 对应本方案章节 | 关键交付物与可检验验收标准 |
|---|---|---|
| **`HUB-481` [Backend-Data]** | §2.1, §2.5, §3.1 | 落地 `0046` 与 `0047` D1 SQL 迁移及 `T1-7` 幂等归属迁移与对账脚本；验证空库与 `0045` 存量库迁移成功，迁移前后持卡人/卡片/账单数量及各币种金额汇总 100% 一致，并完成 `sync_changes` 尾部重放。 |
| **`HUB-482` [Backend-API]** | §2.2–§2.5, §3.2–§3.4 | 改造 `rpc-dispatch.ts`（非 `admin:true` 全角色执行守卫）、`member-scope.ts`、`scope.server.ts`、修复 §2.4 全部标注“加固/放开/新增”条目；实现发信、邮箱验证、OTP、重置/修改密码（递增 `session_epoch`）、防抢注合并、`grant_type=apple`、全量删号接口、APNs 环境分流与 `T1-6` 自动遍历 `registry.ts` 全条目双账号隔离测试 + 删号 42 表清零断言。 |
| **`HUB-485` [Frontend W2]** | §3.2, §3.3, §4.3 | 接入注册验证码、OTP/找回/修改密码、Apple 登录（首次上传 `full_name` + 必传 `authorization_code`）、AI 单独同意弹窗与撤回开关、删号二次认证与本地全清（SQLite + Keychain + App Group 快照 + Widget）。 |
| **`HUB-486` [Frontend W4/W5]** | §2.3, §2.5, §4.1–§4.3 | 按 §4.3 将 `DatabaseManager` 迁回私有目录 `Application Support/Database/` 并附带旧库备份迁移单测；接入私有银行创建（`banks.createPrivateBank`）、卡片/持卡人/账单删除及断网禁用在线操作策略。 |
