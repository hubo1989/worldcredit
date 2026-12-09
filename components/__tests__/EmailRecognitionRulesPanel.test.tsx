// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { EmailRecognitionRulesPanel } from "../mobile/EmailRecognitionRulesPanel";

const listRulesMock = vi.fn();
const deleteRuleMock = vi.fn();

vi.mock("@/lib/api/emailRules", () => ({
  listEmailRecognitionRules: (...args: unknown[]) => listRulesMock(...args),
  deleteEmailRecognitionRule: (...args: unknown[]) => deleteRuleMock(...args),
}));

describe("EmailRecognitionRulesPanel", () => {
  beforeEach(() => {
    listRulesMock.mockReset();
    deleteRuleMock.mockReset();
  });

  it("renders remembered rules and deletes a rule after confirmation", async () => {
    listRulesMock
      .mockResolvedValueOnce([
        {
          id: "rule-1",
          rule_type: "ignore_sender",
          sender_email: "promo@bank.test",
          subject_keyword: null,
          bank_alias: null,
          target_bank_id: null,
          target_bank_name: null,
          target_card_id: null,
          target_card_label: null,
          source_draft_id: "draft-1",
          hit_count: 3,
          last_hit_at: null,
          created_at: "2026-12-09T10:00:00Z",
          updated_at: "2026-12-09T10:00:00Z",
        },
        {
          id: "rule-2",
          rule_type: "sender_card_mapping",
          sender_email: "bill@cmb.test",
          subject_keyword: null,
          bank_alias: "招商银行",
          target_bank_id: "bank-cmb",
          target_bank_name: "招商银行",
          target_card_id: "c1",
          target_card_label: "招商银行 •••• 8888",
          source_draft_id: "draft-2",
          hit_count: 1,
          last_hit_at: null,
          created_at: "2026-12-09T10:05:00Z",
          updated_at: "2026-12-09T10:05:00Z",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "rule-2",
          rule_type: "sender_card_mapping",
          sender_email: "bill@cmb.test",
          subject_keyword: null,
          bank_alias: "招商银行",
          target_bank_id: "bank-cmb",
          target_bank_name: "招商银行",
          target_card_id: "c1",
          target_card_label: "招商银行 •••• 8888",
          source_draft_id: "draft-2",
          hit_count: 1,
          last_hit_at: null,
          created_at: "2026-12-09T10:05:00Z",
          updated_at: "2026-12-09T10:05:00Z",
        },
      ]);
    deleteRuleMock.mockResolvedValue({ deleted: true });

    const onChanged = vi.fn();
    render(<EmailRecognitionRulesPanel onChanged={onChanged} />);

    await waitFor(() => {
      expect(screen.getByText("发件人：promo@bank.test")).toBeTruthy();
      expect(screen.getByText("目标归属：招商银行 •••• 8888")).toBeTruthy();
    });

    fireEvent.click(screen.getByLabelText("删除规则 发件人：promo@bank.test"));
    await waitFor(() => {
      expect(screen.getByText("确认删除")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("确认删除"));

    await waitFor(() => {
      expect(deleteRuleMock).toHaveBeenCalledWith("rule-1");
      expect(onChanged).toHaveBeenCalled();
      expect(screen.queryByText("发件人：promo@bank.test")).toBeNull();
    });
  });
});
