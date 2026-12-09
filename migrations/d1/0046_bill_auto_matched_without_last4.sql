-- 0046: 无卡尾号高置信度自动匹配标记（HUBO-35）。
--
-- 当邮件未印卡尾号，但「发件域名/银行 + 持卡人 + 币种」下仅有一张活跃卡/合并账户
-- 且满足高置信度自动入账条件时，持久化 auto_matched_without_last4 = 1，便于 Web/iOS
-- 账单页展示标记并支持用户核对。历史账单默认 NULL（按未触发处理），完全向后兼容。

ALTER TABLE bills ADD COLUMN auto_matched_without_last4 INTEGER;
