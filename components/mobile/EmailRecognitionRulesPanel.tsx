"use client";
// components/mobile/EmailRecognitionRulesPanel.tsx — 用户级邮件识别规则管理面板（HUBO-39）。
// 支持查看与删除在草稿箱沉淀的「忽略发件人」与「发件人/银行别名归属」规则。
import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/obsidian/overlays";
import { Button } from "@/components/obsidian/controls";
import { Alert, Spinner } from "@/components/obsidian/feedback";
import { TrashIcon } from "@/components/icons/WcIcon";
import {
  listEmailRecognitionRules,
  deleteEmailRecognitionRule,
  type EmailRecognitionRuleDto,
  type EmailRuleType,
} from "@/lib/api/emailRules";

function ruleTypeMeta(ruleType: EmailRuleType): { label: string; badgeClass: string } {
  switch (ruleType) {
    case "ignore_sender":
      return {
        label: "忽略发件人",
        badgeClass: "border-d-danger-ink/30 bg-d-danger-soft text-d-danger-ink",
      };
    case "sender_card_mapping":
      return {
        label: "发件人归属",
        badgeClass: "border-d-accent/40 bg-d-accent-soft text-d-accent-light",
      };
    case "bank_alias_mapping":
      return {
        label: "银行别名归属",
        badgeClass: "border-d-gold-deep/40 bg-d-gold-soft text-d-gold",
      };
  }
}

function formatRuleCondition(rule: EmailRecognitionRuleDto): string {
  const parts: string[] = [];
  if (rule.sender_email) parts.push(`发件人：${rule.sender_email}`);
  if (rule.subject_keyword) parts.push(`主题含「${rule.subject_keyword}」`);
  if (rule.bank_alias) parts.push(`识别银行：${rule.bank_alias}`);
  return parts.join(" · ") || "自定义规则";
}

export function EmailRecognitionRulesPanel({ onChanged }: { onChanged?: () => void }) {
  const [rules, setRules] = useState<EmailRecognitionRuleDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deletingRule, setDeletingRule] = useState<EmailRecognitionRuleDto | null>(null);
  const [deleting, setDeleting] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listEmailRecognitionRules();
      setRules(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载邮件识别规则失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleConfirmDelete = async () => {
    if (!deletingRule) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteEmailRecognitionRule(deletingRule.id);
      setDeletingRule(null);
      await reload();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除规则失败");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-[12px] leading-5 text-d-muted">
        在账单草稿箱丢弃非账单邮件或确认归属卡片时勾选记住规则，系统会在后续同步时自动跳过或优先匹配。
      </p>

      {error && <Alert severity="error">{error}</Alert>}

      {loading ? (
        <div className="flex items-center justify-center py-8">
          <Spinner />
        </div>
      ) : rules.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-d-border bg-d-bg/60 px-4 py-8 text-center">
          <p className="text-[13px] font-medium text-d-text">暂无已记住的邮件识别规则</p>
          <p className="mt-1 text-[12px] text-d-muted">
            在草稿箱处理邮件账单时勾选「以后自动忽略」或「记住归属」，规则会出现在这里。
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {rules.map((rule) => {
            const meta = ruleTypeMeta(rule.rule_type);
            const targetSummary = rule.target_card_label || rule.target_bank_name || null;
            return (
              <div
                key={rule.id}
                data-testid={`email-rule-item-${rule.id}`}
                className="flex items-start justify-between gap-3 rounded-2xl border border-d-border bg-d-bg px-3.5 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                    >
                      {meta.label}
                    </span>
                    <span className="text-[11px] text-d-muted">命中 {rule.hit_count} 次</span>
                  </div>
                  <p className="mt-1.5 break-all text-[13px] font-medium text-d-text">
                    {formatRuleCondition(rule)}
                  </p>
                  {targetSummary && (
                    <p className="mt-0.5 text-[12px] text-d-accent-light">
                      目标归属：{targetSummary}
                    </p>
                  )}
                  <p className="mt-1 text-[11px] text-d-muted">
                    创建于 {rule.created_at.slice(0, 10)}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label={`删除规则 ${formatRuleCondition(rule)}`}
                  onClick={() => setDeletingRule(rule)}
                  className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-d-border bg-d-surface text-d-muted transition-colors hover:border-d-danger/40 hover:text-d-danger-ink"
                >
                  <TrashIcon size={15} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={deletingRule !== null}
        title="删除邮件识别规则"
        onClose={() => !deleting && setDeletingRule(null)}
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={deleting}
              onClick={() => setDeletingRule(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              确认删除
            </Button>
          </>
        }
      >
        {deletingRule && (
          <p className="text-[13px] leading-5 text-d-muted">
            确定删除规则「{formatRuleCondition(deletingRule)}
            」吗？删除后后续同源邮件将恢复默认识别与归属逻辑。
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
