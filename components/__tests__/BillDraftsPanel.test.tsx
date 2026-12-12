// BillDraftsPanel 字段编辑流程测试：
// 1. 编辑金额保存后调 updateBillImportDraft 且刷新草稿列表
// 2. 非法月份/日期被前端校验拦截（不发起请求）
// 3. 取消不发送请求
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
// jest-dom 扩展 toBeInTheDocument 等 chai 匹配器（vitest 环境下走 @vitest/expect 桥）
import "@testing-library/jest-dom/vitest";
import { BillDraftsPanel } from "@/components/mobile/BillDraftsPanel";
import { validateDraftFields } from "@/components/mobile/BillDraftEditForm";
import type { BillImportDraft } from "@/lib/api/billDrafts";

vi.mock("@/lib/api/billDrafts", () => ({
  getBillImportDrafts: vi.fn(),
  confirmBillImportDraft: vi.fn(),
  discardBillImportDraft: vi.fn(),
  updateBillImportDraft: vi.fn(),
}));

vi.mock("@/lib/api/bills", () => ({
  getCardsWithBillsSummary: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/api/holders", () => ({
  getHolders: vi.fn().mockResolvedValue([]),
}));

import { getCardsWithBillsSummary } from "@/lib/api/bills";
import { getHolders } from "@/lib/api/holders";

import { getBillImportDrafts, updateBillImportDraft } from "@/lib/api/billDrafts";
import {
  batchDiscardBillDrafts,
  batchRetryParseDrafts,
  confirmBillImportDraftWithOptions,
  forceClearBillDrafts,
} from "@/components/mobile/omnibusApi";

vi.mock("@/components/mobile/omnibusApi", async () => {
  const actual = await vi.importActual<typeof import("@/components/mobile/omnibusApi")>(
    "@/components/mobile/omnibusApi",
  );
  return {
    ...actual,
    batchDiscardBillDrafts: vi.fn(),
    batchRetryParseDrafts: vi.fn(),
    confirmBillImportDraftWithOptions: vi.fn(),
    forceClearBillDrafts: vi.fn(),
  };
});

const mockedGetDrafts = vi.mocked(getBillImportDrafts);
const mockedUpdate = vi.mocked(updateBillImportDraft);
const mockedBatchDiscard = vi.mocked(batchDiscardBillDrafts);
const mockedBatchRetry = vi.mocked(batchRetryParseDrafts);
const mockedConfirmWithOptions = vi.mocked(confirmBillImportDraftWithOptions);
const mockedForceClear = vi.mocked(forceClearBillDrafts);
const mockedGetCards = vi.mocked(getCardsWithBillsSummary);
const mockedGetHolders = vi.mocked(getHolders);

function makeDraft(overrides: Partial<BillImportDraft> = {}): BillImportDraft {
  return {
    id: "draft-1",
    created_by: "user-1",
    card_id: null,
    source_type: "email",
    raw_text: null,
    file_ref: null,
    parsed_payload: {
      bill_month: "2026-10",
      bill_amount: 4860.5,
      min_payment: 486.05,
      statement_date: "2026-10-26",
      due_date: "2026-11-24",
    },
    status: "draft",
    confidence: 0.9,
    created_at: "2026-10-27T08:00:00Z",
    confirmed_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("validateDraftFields", () => {
  const base = {
    bill_amount: "100",
    min_payment: "",
    bill_month: "2026-10",
    due_date: "2026-11-24",
    statement_date: "",
  };

  it("通过合法值", () => {
    expect(validateDraftFields(base)).toEqual({});
  });

  it("允许负金额（溢缴款），拒绝非数字与空金额", () => {
    expect(validateDraftFields({ ...base, bill_amount: "-88.5" })).toEqual({});
    expect(validateDraftFields({ ...base, bill_amount: "-88.5", due_date: "" })).toEqual({});
    expect(validateDraftFields({ ...base, bill_amount: "abc" }).bill_amount).toBeTruthy();
    expect(validateDraftFields({ ...base, bill_amount: "" }).bill_amount).toBeTruthy();
  });

  it("拒绝非法月份格式", () => {
    expect(validateDraftFields({ ...base, bill_month: "2026/10" }).bill_month).toBeTruthy();
    expect(validateDraftFields({ ...base, bill_month: "2026-13" }).bill_month).toBeTruthy();
    expect(validateDraftFields({ ...base, bill_month: "" }).bill_month).toBeTruthy();
  });

  it("拒绝不存在的日历日期", () => {
    expect(validateDraftFields({ ...base, due_date: "2026-02-30" }).due_date).toBeTruthy();
    expect(validateDraftFields({ ...base, due_date: "2026-11-31" }).due_date).toBeTruthy();
    expect(
      validateDraftFields({ ...base, statement_date: "2026-13-01" }).statement_date,
    ).toBeTruthy();
  });
});

describe("BillDraftsPanel 编辑字段流程", () => {
  it("编辑金额后保存：调 updateBillImportDraft（带合并后的 parsed_payload）并刷新列表", async () => {
    const user = userEvent.setup();
    const draft = makeDraft();
    mockedGetDrafts
      .mockResolvedValueOnce([draft])
      .mockResolvedValueOnce([
        { ...draft, parsed_payload: { ...draft.parsed_payload, bill_amount: 5200 } },
      ]);
    mockedUpdate.mockResolvedValueOnce({ ...draft });

    render(<BillDraftsPanel />);

    await screen.findByText(/待确认导入草稿/);
    await user.click(screen.getByRole("button", { name: "编辑字段" }));
    await screen.findByText("编辑草稿字段");

    const amountInput = screen.getByLabelText(/账单金额/);
    await user.clear(amountInput);
    await user.type(amountInput, "5200");

    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(mockedUpdate).toHaveBeenCalledTimes(1);
    });
    expect(mockedUpdate).toHaveBeenCalledWith("draft-1", {
      parsed_payload: expect.objectContaining({
        bill_amount: 5200,
        bill_month: "2026-10",
        due_date: "2026-11-24",
        min_payment: 486.05,
        statement_date: "2026-10-26",
      }),
    });
    // 刷新后表单关闭
    await waitFor(() => {
      expect(screen.queryByText("编辑草稿字段")).not.toBeInTheDocument();
    });
    expect(mockedGetDrafts).toHaveBeenCalledTimes(2);
  });

  it("非法/被清空的月份与日期被前端校验拦截，不发起保存请求", async () => {
    const user = userEvent.setup();
    mockedGetDrafts.mockResolvedValue([makeDraft()]);

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿/);

    await user.click(screen.getByRole("button", { name: "编辑字段" }));
    await screen.findByText("编辑草稿字段");

    // jsdom 对 type=month/date 输入做值净化，非法字面量（2026/13、2026-02-30）
    // 会被浏览器层吞成空串——行为上等价于必填拦截；非法格式本身由上面
    // validateDraftFields 的单测覆盖。
    await user.clear(screen.getByLabelText(/账单月份/));
    await user.clear(screen.getByLabelText(/还款到期日/));

    await user.click(screen.getByRole("button", { name: "保存" }));

    // 校验错误横幅可见，且没有发出任何写请求
    expect(await screen.findByText("请先修正标红的字段再保存")).toBeInTheDocument();
    expect(screen.getByText("请填写账单月份")).toBeInTheDocument();
    expect(screen.getByText("请填写还款到期日")).toBeInTheDocument();
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it("取消关闭弹窗且不发送请求", async () => {
    const user = userEvent.setup();
    mockedGetDrafts.mockResolvedValue([makeDraft()]);

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿/);

    await user.click(screen.getByRole("button", { name: "编辑字段" }));
    await screen.findByText("编辑草稿字段");

    await user.click(screen.getByRole("button", { name: "取消" }));

    await waitFor(() => {
      expect(screen.queryByText("编辑草稿字段")).not.toBeInTheDocument();
    });
    expect(mockedUpdate).not.toHaveBeenCalled();
  });
});

describe("BillDraftsPanel 状态筛选、批量清理与重试解析", () => {
  it("支持状态筛选并展示来源摘要与具体失败原因", async () => {
    const user = userEvent.setup();
    mockedGetDrafts.mockResolvedValue([
      makeDraft({
        id: "d-ready",
        parse_status: "ready",
        parsed_payload: { bank_name: "招商银行", bill_amount: 1200, bill_month: "2026-11", due_date: "2026-12-05" },
      }),
      makeDraft({
        id: "d-failed",
        parse_status: "parse_failed",
        raw_text: "From: notifications@github.com Subject: [PR #42] 账单字段讨论",
        error_message: "AI 接口限流 (HTTP 429)",
        parsed_payload: {},
      }),
      makeDraft({
        id: "d-lock",
        parse_status: "needs_password",
        parsed_payload: { bank_name: "汇丰银行" },
      }),
    ]);

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿 3/);

    expect(screen.getByText(/来源摘要：From: notifications@github.com/)).toBeInTheDocument();
    expect(screen.getByText(/失败原因：AI 接口限流 \(HTTP 429\)/)).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "解析失败 (1)" }));
    expect(screen.getByText(/AI 接口限流/)).toBeInTheDocument();
    expect(screen.queryByText(/招商银行/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "待输入密码 (1)" }));
    expect(screen.getByText(/汇丰银行/)).toBeInTheDocument();
    expect(screen.queryByText(/AI 接口限流/)).not.toBeInTheDocument();
  });

  it("批量清理展示幂等结果并在成功或异常后均强制刷新列表", async () => {
    const user = userEvent.setup();
    const failed1 = makeDraft({
      id: "d-f1",
      parse_status: "parse_failed",
      error_message: "AI 请求超时 (45s)",
      parsed_payload: {},
    });
    const failed2 = makeDraft({
      id: "d-f2",
      parse_status: "parse_failed",
      error_message: "AI 服务异常 (HTTP 502)",
      parsed_payload: {},
    });

    mockedGetDrafts
      .mockResolvedValueOnce([failed1, failed2])
      .mockResolvedValueOnce([failed2]) // 报错后强制刷新，只剩 1 条
      .mockResolvedValueOnce([]); // 第二次清理后刷新为空
    mockedBatchDiscard
      .mockRejectedValueOnce(new Error("网络中断"))
      .mockResolvedValueOnce({ discarded_count: 1, skipped_count: 1 });

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿 2/);

    await user.click(screen.getByRole("button", { name: "批量清理 (2)" }));
    await user.click(screen.getByRole("button", { name: "确定清理" }));

    expect(await screen.findByText("网络中断")).toBeInTheDocument();
    expect(mockedGetDrafts).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/待确认导入草稿 1/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "批量清理 (1)" }));
    await user.click(screen.getByRole("button", { name: "确定清理" }));

    expect(await screen.findByText("已清理 1 条，跳过 1 条已处理草稿")).toBeInTheDocument();
    expect(mockedGetDrafts).toHaveBeenCalledTimes(3);
  });

  it("多选批量重试解析并刷新列表", async () => {
    const user = userEvent.setup();
    const failed = makeDraft({
      id: "d-retry-1",
      parse_status: "parse_failed",
      error_message: "AI 服务异常 (HTTP 502)",
      parsed_payload: {},
    });
    mockedGetDrafts
      .mockResolvedValueOnce([failed])
      .mockResolvedValueOnce([
        makeDraft({
          id: "d-retry-1",
          parse_status: "ready",
          parsed_payload: { bank_name: "招商银行", bill_amount: 888, bill_month: "2026-11", due_date: "2026-12-05" },
        }),
      ]);
    mockedBatchRetry.mockResolvedValueOnce({ succeeded_ids: ["d-retry-1"], failed: [] });

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿 1/);

    await user.click(screen.getByRole("button", { name: "多选" }));
    await user.click(screen.getByRole("checkbox", { name: "选择草稿 d-retry-1" }));
    await user.click(screen.getByRole("button", { name: "批量重试解析 (1)" }));

    await waitFor(() => {
      expect(mockedBatchRetry).toHaveBeenCalledWith(["d-retry-1"]);
    });
    expect(await screen.findByText("批量重试完成：成功 1 条")).toBeInTheDocument();
    expect(mockedGetDrafts).toHaveBeenCalledTimes(2);
  });
});

describe("BillDraftsPanel 强制清除草稿（强二次确认）", () => {
  it("打开强二次确认弹窗展示分类构成与正式账单保护声明，取消不发请求", async () => {
    const user = userEvent.setup();
    mockedGetDrafts.mockResolvedValue([
      makeDraft({
        id: "d-ready-1",
        source_type: "legacy_ledger",
        parse_status: "ready",
        parsed_payload: { bank_name: "招商银行", bill_amount: 100, bill_month: "2026-11", due_date: "2026-12-05" },
      }),
      makeDraft({
        id: "d-lock-1",
        parse_status: "needs_password",
        parsed_payload: { bank_name: "汇丰银行" },
      }),
      makeDraft({
        id: "d-fail-1",
        parse_status: "parse_failed",
        parsed_payload: {},
      }),
    ]);

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿 3/);

    await user.click(screen.getByRole("button", { name: "强制清除草稿 (3)" }));

    expect(await screen.findByText("即将强制清除 3 条草稿：")).toBeInTheDocument();
    expect(screen.getByText(/含 1 条待确认、1 条待解锁、1 条解析失败/)).toBeInTheDocument();
    expect(screen.getByText(/其中 1 条来自历史账本迁入/)).toBeInTheDocument();
    expect(screen.getByText(/不会删除已确认入账的正式账单/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(mockedForceClear).not.toHaveBeenCalled();
  });

  it("确认强制清除后调用接口、刷新列表并展示结果反馈；失败时同样强制刷新", async () => {
    const user = userEvent.setup();
    const d1 = makeDraft({
      id: "d-1",
      source_type: "legacy_ledger",
      parse_status: "ready",
      parsed_payload: { bank_name: "招商银行", bill_amount: 100, bill_month: "2026-11", due_date: "2026-12-05" },
    });
    const d2 = makeDraft({
      id: "d-2",
      parse_status: "parse_failed",
      parsed_payload: {},
    });

    mockedGetDrafts
      .mockResolvedValueOnce([d1, d2])
      .mockResolvedValueOnce([d1]) // 首次失败后强制刷新
      .mockResolvedValueOnce([]);  // 第二次成功后刷新为空
    mockedForceClear
      .mockRejectedValueOnce(new Error("服务端超时"))
      .mockResolvedValueOnce({ cleared_count: 1, remaining_draft_count: 0 });

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿 2/);

    // 1. 切换范围并触发一次失败
    await user.click(screen.getByRole("button", { name: "强制清除草稿 (2)" }));
    await user.click(screen.getByRole("button", { name: "仅清除「历史账本迁入」草稿" }));
    await user.click(screen.getByRole("button", { name: "确认强制清除 (1)" }));

    expect(mockedForceClear).toHaveBeenCalledWith({ scope: "legacy_ledger" });
    expect(await screen.findByText("服务端超时")).toBeInTheDocument();
    expect(mockedGetDrafts).toHaveBeenCalledTimes(2);

    // 2. 再次强制清除全部并成功
    await user.click(screen.getByRole("button", { name: "强制清除草稿 (1)" }));
    await user.click(screen.getByRole("button", { name: "确认强制清除 (1)" }));

    expect(mockedForceClear).toHaveBeenLastCalledWith({ scope: "all" });
    expect(await screen.findByText("已强制清除 1 条草稿")).toBeInTheDocument();
    expect(mockedGetDrafts).toHaveBeenCalledTimes(3);
  });

  it("支持按持卡人、银行、卡片三级选择并回写草稿 card_id", async () => {
    const user = userEvent.setup();
    const draft = makeDraft({ id: "draft-cascade", card_id: null });
    mockedGetDrafts
      .mockResolvedValueOnce([draft])
      .mockResolvedValueOnce([{ ...draft, card_id: "card-li-hsbc" }]);
    mockedUpdate.mockResolvedValueOnce({ ...draft, card_id: "card-li-hsbc" });
    mockedGetHolders.mockResolvedValueOnce([
      { id: "h-zhang", name: "张三" },
      { id: "h-li", name: "李四" },
    ] as never);
    mockedGetCards.mockResolvedValueOnce([
      {
        holder_id: "h-zhang",
        card: {
          id: "card-z-cmb",
          holder_id: "h-zhang",
          card_number_last4: "1111",
          card_product: { bank_name: "招商银行", card_name: "经典白", currency: "CNY" },
        },
      },
      {
        holder_id: "h-li",
        card: {
          id: "card-li-hsbc",
          holder_id: "h-li",
          card_number_last4: "4444",
          card_product: { bank_name: "汇丰银行", card_name: "Red", currency: "HKD" },
        },
      },
      {
        holder_id: "h-li",
        card: {
          id: "card-li-icbc",
          holder_id: "h-li",
          card_number_last4: "5555",
          card_product: { bank_name: "工商银行", card_name: "牡丹卡", currency: "CNY" },
        },
      },
    ] as never);

    render(<BillDraftsPanel />);
    await screen.findByText(/待确认导入草稿 1/);

    const holderSelect = screen.getByRole("combobox", { name: "持卡人" });
    const bankSelect = screen.getByRole("combobox", { name: "银行" });
    const cardSelect = screen.getByRole("combobox", { name: "卡片" });

    // 等卡片与持卡人异步加载完成
    await waitFor(() => {
      expect(within(holderSelect).getAllByRole("option").length).toBe(3);
    });

    await user.selectOptions(holderSelect, "h-li");
    expect(mockedUpdate).not.toHaveBeenCalled();
    expect(within(bankSelect).getAllByRole("option").length).toBe(3); // 全部银行 + 汇丰 + 工行

    await user.selectOptions(bankSelect, "汇丰银行");
    expect(mockedUpdate).not.toHaveBeenCalled();
    expect(within(cardSelect).getAllByRole("option").length).toBe(2); // placeholder + Red

    await user.selectOptions(cardSelect, "card-li-hsbc");
    await waitFor(() => {
      expect(mockedUpdate).toHaveBeenCalledWith("draft-cascade", { card_id: "card-li-hsbc" });
    });
  });
});

describe("BillDraftsPanel 无匹配卡片自动建卡确认流程", () => {
  it("展示自动建卡建议且必须经用户弹窗确认后才调用 quick_create_card 入账", async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    const onQuickCreateCard = vi.fn();
    const draft = makeDraft({
      id: "draft-new-card",
      card_id: null,
      holder_id: "h-1",
      parsed_payload: {
        bank_name: "招商银行",
        card_last4: "9527",
        currency: "CNY",
        bill_month: "2026-11",
        bill_amount: 1234.56,
        statement_date: "2026-11-15",
        due_date: "2026-12-05",
      },
      suggested_new_card: {
        bank_id: "bank-cmb",
        bank_name: "招商银行",
        card_product_id: "cp-cmb",
        card_name: "招行经典白",
        currency: "CNY",
        holder_id: "h-1",
        holder_name: "张三",
        card_number_last4: "9527",
        billing_day: 15,
        credit_limit: 50000,
        ready_to_create: true,
        missing_fields: [],
      },
    });

    mockedGetDrafts.mockResolvedValueOnce([draft]).mockResolvedValueOnce([]);
    mockedConfirmWithOptions.mockResolvedValueOnce({ id: "bill-new-1" } as never);

    render(<BillDraftsPanel onChanged={onChanged} onQuickCreateCard={onQuickCreateCard} />);

    expect(await screen.findByText(/未匹配到已有卡片 · 建议自动创建新卡/)).toBeInTheDocument();
    // 未点击确认前不会调用任何建卡/确认接口
    expect(mockedConfirmWithOptions).not.toHaveBeenCalled();

    // 点击「调整信息后建卡」透传完整预填
    await user.click(screen.getByRole("button", { name: "调整信息后建卡" }));
    expect(onQuickCreateCard).toHaveBeenCalledWith({
      draftId: "draft-new-card",
      bankId: "bank-cmb",
      productId: "cp-cmb",
      bankName: "招商银行",
      currency: "CNY",
      holderId: "h-1",
      last4: "9527",
      billingDay: 15,
      creditLimit: 50000,
    });

    // 点击「确认建卡并入账」弹出确认框
    await user.click(screen.getByRole("button", { name: "确认建卡并入账" }));
    expect(screen.getByText("确认自动创建新卡并入账")).toBeInTheDocument();
    expect(mockedConfirmWithOptions).not.toHaveBeenCalled();

    // 用户在确认弹窗点击「确认创建并入账」
    await user.click(screen.getByRole("button", { name: "确认创建并入账" }));
    await waitFor(() => {
      expect(mockedConfirmWithOptions).toHaveBeenCalledWith("draft-new-card", {
        quick_create_card: {
          holder_id: "h-1",
          card_product_id: "cp-cmb",
          bank_id: "bank-cmb",
          card_name: "招行经典白",
          card_number_last4: "9527",
          billing_day: 15,
          credit_limit: 50000,
        },
      });
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("建议信息不完整时隐藏一键确认按钮并提示补全字段", async () => {
    const draft = makeDraft({
      id: "draft-missing-day",
      card_id: null,
      suggested_new_card: {
        bank_id: "bank-cmb",
        bank_name: "招商银行",
        card_product_id: "cp-cmb",
        card_name: "标准信用卡",
        currency: "CNY",
        holder_id: "h-1",
        holder_name: "张三",
        card_number_last4: "8888",
        billing_day: null,
        credit_limit: null,
        ready_to_create: false,
        missing_fields: ["billing_day"],
      },
    });
    mockedGetDrafts.mockResolvedValueOnce([draft]);

    render(<BillDraftsPanel onQuickCreateCard={vi.fn()} />);

    expect(await screen.findByText(/还需确认：账单日/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认建卡并入账" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "补全信息并建卡" })).toBeInTheDocument();
  });
});
