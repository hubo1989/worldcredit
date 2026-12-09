import { describe, expect, it } from "vitest";
import { detectPreLlmNoise } from "../email-core/noise-filter";
import { validateParsedStatement } from "../email-core/post-validation";
import type { ParsedStatementItem } from "../email-core/types";

const baseStatement: ParsedStatementItem = {
  is_bill: true,
  email_kind: "statement",
  bank_name: "Chase Bank",
  card_last4: "7491",
  bill_amount: 1200,
  min_payment: 100,
  due_date: "2026-11-10",
  due_date_status: "exact",
  bill_month: "2026-10",
  statement_date: "2026-10-16",
  currency: "USD",
  confidence: 0.95,
};

describe("detectPreLlmNoise", () => {
  it("拦截高确定性 SaaS / 云服务 / 电商 / 物流平台账单或通知邮件", () => {
    const noiseCases = [
      { from: "notifications@github.com", subject: "Your GitHub billing statement" },
      { from: "Vercel <billing@vercel.com>", subject: "Your Vercel account summary" },
      { from: "no-reply@aws.amazon.com", subject: "AWS Billing Statement Available" },
      { from: "noreply@linear.app", subject: "Your statement is ready" },
      { from: "service@sf-express.com", subject: "快件派送通知" },
      { from: "noreply@example.com", subject: "Your verification code is 482910" },
      { from: "noreply@shop.example", subject: "Order confirmed #99812" },
    ];

    for (const c of noiseCases) {
      const res = detectPreLlmNoise(c);
      expect(res.isNoise, `expected noise for ${c.from} / ${c.subject}`).toBe(true);
      expect(res.reason).toBeTruthy();
    }
  });

  it("绝不误杀真实银行与发卡组织邮件", () => {
    const bankCases = [
      { from: "ccsvc@message.cmbchina.com", subject: "招商银行信用卡电子账单" },
      { from: "no.reply.alerts@chase.com", subject: "Your credit card statement is ready" },
      { from: "estatement@hsbc.com.hk", subject: "您的電子結單已備妥" },
      { from: "creditcard@citibank.com", subject: "Your Citi billing statement" },
      { from: "statements@regional-bank.example", subject: "Your monthly credit card statement" },
      { from: "billing@bank.example", subject: "2026年10月信用卡月結單" },
    ];

    for (const c of bankCases) {
      const res = detectPreLlmNoise(c);
      expect(res.isNoise, `false positive on ${c.from} / ${c.subject}`).toBe(false);
    }
  });
});

describe("validateParsedStatement", () => {
  it("公式一致或仅存在小额舍入误差时校验通过", () => {
    const exact = validateParsedStatement({
      ...baseStatement,
      bill_amount: 1200,
      formula_breakdown: {
        previous_balance: 500,
        previous_payment: 500,
        new_charges: 1180,
        adjustment: 0,
        interest: 20,
      },
    });
    expect(exact.valid).toBe(true);
    expect(exact.warnings).toEqual([]);

    const rounding = validateParsedStatement({
      ...baseStatement,
      bill_amount: 1200.05,
      formula_breakdown: {
        previous_balance: 500,
        previous_payment: 500,
        new_charges: 1180,
        adjustment: 0,
        interest: 20,
      },
    });
    expect(rounding.valid).toBe(true);
  });

  it("公式偏差超过舍入误差时返回警告", () => {
    const res = validateParsedStatement({
      ...baseStatement,
      bill_amount: 1500,
      formula_breakdown: {
        previous_balance: 500,
        previous_payment: 500,
        new_charges: 1180,
        adjustment: 0,
        interest: 20,
      },
    });
    expect(res.valid).toBe(false);
    expect(res.warnings[0]).toContain("账单公式自洽校验异常");
  });

  it("还款日早于或等于账单日、或间隔超出 5–65 天窗口时返回警告", () => {
    const inverted = validateParsedStatement({
      ...baseStatement,
      statement_date: "2026-10-20",
      due_date: "2026-10-15",
    });
    expect(inverted.valid).toBe(false);
    expect(inverted.warnings[0]).toContain("早于或等于账单日");

    const tooShort = validateParsedStatement({
      ...baseStatement,
      statement_date: "2026-10-20",
      due_date: "2026-10-23",
    });
    expect(tooShort.valid).toBe(false);
    expect(tooShort.warnings[0]).toContain("超出常规窗口");

    const tooLong = validateParsedStatement({
      ...baseStatement,
      statement_date: "2026-10-01",
      due_date: "2026-12-15",
    });
    expect(tooLong.valid).toBe(false);
    expect(tooLong.warnings[0]).toContain("超出常规窗口");
  });

  it("币种不符或账单金额超过已知额度 5 倍时返回警告", () => {
    const currencyMismatch = validateParsedStatement(
      { ...baseStatement, currency: "HKD" },
      { currency: "USD", creditLimit: 10000 },
    );
    expect(currencyMismatch.valid).toBe(false);
    expect(currencyMismatch.warnings[0]).toContain("币种");

    const limitAnomaly = validateParsedStatement(
      { ...baseStatement, bill_amount: 6000 },
      { currency: "USD", creditLimit: 1000 },
    );
    expect(limitAnomaly.valid).toBe(false);
    expect(limitAnomaly.warnings[0]).toContain("5 倍");

    const withinLimit = validateParsedStatement(
      { ...baseStatement, bill_amount: 5000 },
      { currency: "USD", creditLimit: 1000 },
    );
    expect(withinLimit.valid).toBe(true);
  });
});
