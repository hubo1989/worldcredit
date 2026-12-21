import Foundation

/// 账单草稿确认入账前的字段校验规则（与 Web / 服务端保持同口径）。
///
/// 截图导入（`image` 及非 PDF 的 `share_ios`）无需还款截止日即可确认入账，
/// 服务端会按已绑定/新建信用卡的还款日规则自动推算；仅有账单日（`statementDate` 或 `statementDay`）
/// 时亦可自动推导账单月份。
public enum DraftValidation {
    public static func isScreenshotDraft(sourceType: String, sourceLabel: String?) -> Bool {
        if sourceType == "image" {
            return true
        }
        if sourceType == "share_ios" {
            let label = (sourceLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return !label.hasSuffix(".pdf")
        }
        return false
    }

    public static func isBillFieldsValid(
        billAmountText: String,
        billMonth: String,
        dueDateText: String,
        statementDateText: String,
        statementDay: Int?,
        isScreenshot: Bool
    ) -> Bool {
        let trimmedAmount = billAmountText.trimmingCharacters(in: .whitespaces)
        guard let amount = Double(trimmedAmount), amount.isFinite else {
            return false
        }
        let noPayment = amount <= 0
        let hasMonth = !billMonth.trimmingCharacters(in: .whitespaces).isEmpty
        let hasStatementPeriod =
            !statementDateText.trimmingCharacters(in: .whitespaces).isEmpty
            || (statementDay.map { $0 >= 1 && $0 <= 31 } ?? false)
        guard hasMonth || (isScreenshot && hasStatementPeriod) else {
            return false
        }
        let hasDueDate = !dueDateText.trimmingCharacters(in: .whitespaces).isEmpty
        return noPayment || isScreenshot || hasDueDate
    }

    public static func missingConfirmFields(
        selectedCardId: String,
        billAmountText: String,
        billMonth: String,
        dueDateText: String,
        statementDateText: String,
        statementDay: Int?,
        isScreenshot: Bool
    ) -> [String] {
        var list: [String] = []
        if selectedCardId.isEmpty {
            list.append("归属信用卡")
        }
        let hasMonth = !billMonth.trimmingCharacters(in: .whitespaces).isEmpty
        let hasStatementPeriod =
            !statementDateText.trimmingCharacters(in: .whitespaces).isEmpty
            || (statementDay.map { $0 >= 1 && $0 <= 31 } ?? false)
        if !hasMonth && !(isScreenshot && hasStatementPeriod) {
            list.append(isScreenshot ? "账单月份或账单日" : "账单月份")
        }
        let amount = Double(billAmountText.trimmingCharacters(in: .whitespaces))
        let hasValidAmount = amount?.isFinite == true
        if !hasValidAmount {
            list.append("应还金额")
        }
        let noPayment = (amount ?? 1) <= 0
        if !noPayment && !isScreenshot && dueDateText.trimmingCharacters(in: .whitespaces).isEmpty {
            list.append("还款截止日")
        }
        return list
    }
}
