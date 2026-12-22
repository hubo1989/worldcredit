"use client";
// components/settings/AiConsent.tsx — AI 智能账单解析单独同意（T2-13）的共享文案、
// 设置页开关面板，以及功能被服务端硬阻断（403 AI_CONSENT_REQUIRED）时的补授权弹层。
//
// 同意版本一律由服务端写入（CURRENT_AI_CONSENT_VERSION），客户端只提交 granted 布尔值。

import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/obsidian/overlays";
import { Button, Toggle } from "@/components/obsidian/controls";
import { Alert, Spinner } from "@/components/obsidian/feedback";
import { getAiConsentState, setAiConsent, type AiConsentState } from "@/lib/api/aiConsent";

/** 与 PRD §3.6 一致的披露要素：传输内容与处理方 / 隐私与保留 / 不同意的替代方案 / 随时撤回。 */
export const AI_CONSENT_COPY = {
  title: "AI 智能账单解析",
  entryLabel: "AI 智能解析授权",
  dialogTitle: "是否开启 AI 智能账单解析？",
  disclosures: [
    "开启后，您主动提交的账单文本、截图、PDF 月结单及转发至专属邮箱的账单内容，将通过加密通道发送至平台配置的第三方 AI 大模型服务（如 OpenAI 兼容模型接口），用于自动提取银行、卡号后四位、账单金额、账单日与还款日。",
    "相关内容仅用于本次账单结构化识别，不会用于模型训练；解析结果保存于您的个人账单草稿箱，您可随时丢弃或随账号注销一并彻底删除。",
    "若暂不开启，您仍可正常使用手动录入账单、手动记录还款、本地提醒等全部基础功能；转发邮箱收到的邮件将仅作为待手动填写的原始草稿保存，不会发送给 AI 解析。",
    "您可随时前往「我的 → AI 智能解析授权」关闭此授权。",
  ],
  grantLabel: "同意并开启 AI 解析",
  declineLabel: "暂不开启（仅手动录入）",
  revokeTitle: "撤回 AI 智能解析授权？",
  revokeBody:
    "撤回后，账单智能导入、Gmail 与转发邮箱的自动解析、表单内嵌 AI 填充将立即停止；已生成的账单草稿与已入账账单不受影响，您仍可手动录入与核对。",
  revokeLabel: "撤回授权",
} as const;

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function formatConsentedAt(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 披露正文（四项要素），弹层与设置面板共用。 */
export function AiConsentDisclosure() {
  return (
    <ul className="flex flex-col gap-2 text-[13px] leading-5 text-d-muted">
      {AI_CONSENT_COPY.disclosures.map((item) => (
        <li key={item} className="flex gap-2">
          <span aria-hidden className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-d-muted" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * 设置页面板：展示当前授权状态，支持开启与撤回。
 * 开启/撤回都要过确认框——单独同意不得默认勾选，也不得与其它条款捆绑。
 */
export function AiConsentPanel({ onChanged }: { onChanged?: (state: AiConsentState) => void }) {
  const [state, setState] = useState<AiConsentState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmGrant, setConfirmGrant] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setState(await getAiConsentState());
    } catch (err) {
      setError(errorMessage(err, "查询 AI 解析授权失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const apply = useCallback(
    async (granted: boolean) => {
      setSaving(true);
      setError(null);
      try {
        const next = await setAiConsent(granted);
        setState(next);
        onChanged?.(next);
        return true;
      } catch (err) {
        setError(errorMessage(err, granted ? "开启 AI 解析授权失败" : "撤回 AI 解析授权失败"));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [onChanged],
  );

  const granted = state?.granted === true;
  const outdated = granted && !!state?.current_version && state?.version !== state.current_version;

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-d-muted">
        <Spinner size={18} />
        正在读取授权状态…
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex items-center justify-between gap-3 rounded-xl border border-d-border bg-d-subtle px-3.5 py-3">
        <div className="min-w-0">
          <p className="text-[14px] font-semibold text-d-text">{AI_CONSENT_COPY.title}</p>
          <p className="mt-0.5 text-[12px] text-d-muted">
            {granted
              ? `已开启${formatConsentedAt(state?.consented_at ?? null) ? ` · ${formatConsentedAt(state?.consented_at ?? null)}` : ""}`
              : "未开启：智能导入与邮箱自动解析已被服务端拦截"}
          </p>
        </div>
        <Toggle
          checked={granted}
          disabled={saving || !state}
          ariaLabel={AI_CONSENT_COPY.entryLabel}
          onChange={(next) => (next ? setConfirmGrant(true) : setConfirmRevoke(true))}
        />
      </div>

      {outdated ? (
        <Alert severity="warning">
          授权条款已更新（当前版本 {state?.current_version}）。关闭后重新开启即可按新版条款重新授权。
        </Alert>
      ) : null}

      {error ? (
        <Alert severity="error" action={<Button size="sm" variant="secondary" onClick={() => void load()}>重试</Button>}>
          {error}
        </Alert>
      ) : null}

      <AiConsentDisclosure />

      <ConfirmDialog
        open={confirmGrant}
        title={AI_CONSENT_COPY.dialogTitle}
        onClose={() => (saving ? undefined : setConfirmGrant(false))}
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => setConfirmGrant(false)}
            >
              {AI_CONSENT_COPY.declineLabel}
            </Button>
            <Button
              size="sm"
              loading={saving}
              onClick={() => {
                void apply(true).then((ok) => {
                  if (ok) setConfirmGrant(false);
                });
              }}
            >
              {AI_CONSENT_COPY.grantLabel}
            </Button>
          </>
        }
      >
        <AiConsentDisclosure />
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmRevoke}
        title={AI_CONSENT_COPY.revokeTitle}
        onClose={() => (saving ? undefined : setConfirmRevoke(false))}
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => setConfirmRevoke(false)}
            >
              保留授权
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={saving}
              onClick={() => {
                void apply(false).then((ok) => {
                  if (ok) setConfirmRevoke(false);
                });
              }}
            >
              {AI_CONSENT_COPY.revokeLabel}
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-5 text-d-muted">{AI_CONSENT_COPY.revokeBody}</p>
      </ConfirmDialog>
    </div>
  );
}

/**
 * 功能被 AI_CONSENT_REQUIRED 拦截时的补授权弹层：说明披露要素，用户同意后立即开启授权，
 * 由调用方决定是否重试原操作（onGranted）。
 */
export function AiConsentGateDialog({
  open,
  onClose,
  onGranted,
  context,
}: {
  open: boolean;
  onClose: () => void;
  onGranted?: (state: AiConsentState) => void;
  /** 触发拦截的功能说明，例如「Gmail 账单同步」。 */
  context?: string;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const grant = async () => {
    setSaving(true);
    setError(null);
    try {
      const next = await setAiConsent(true);
      onGranted?.(next);
      onClose();
    } catch (err) {
      setError(errorMessage(err, "开启 AI 解析授权失败"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ConfirmDialog
      open={open}
      title={AI_CONSENT_COPY.dialogTitle}
      onClose={() => (saving ? undefined : onClose())}
      actions={
        <>
          <Button variant="secondary" size="sm" disabled={saving} onClick={onClose}>
            {AI_CONSENT_COPY.declineLabel}
          </Button>
          <Button size="sm" loading={saving} onClick={() => void grant()}>
            {AI_CONSENT_COPY.grantLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5">
        {context ? (
          <p className="text-[13px] leading-5 text-d-text">
            「{context}」需要先开启 {AI_CONSENT_COPY.title}授权。
          </p>
        ) : null}
        {error ? <Alert severity="error">{error}</Alert> : null}
        <AiConsentDisclosure />
      </div>
    </ConfirmDialog>
  );
}
