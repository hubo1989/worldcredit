import Foundation

/// 草稿核对 Tab 标签金额格式。
///
/// 与 Web 端 `lib/fx.ts` 的 `formatAmount` 保持同一口径：整数省略小数、千分位分组、
/// 最多两位小数。抽成共享纯逻辑后由 `BillSmartImportSheet.draftTabLabel` 复用，
/// 避免两端各自实现导致同一草稿标签呈现 "12345.00" 与 "12,345" 的差异。
public enum DraftAmountLabel {
    public static func format(_ amount: Double?) -> String {
        guard let amount, amount.isFinite else { return "—" }
        // 先四舍五入到分，再判断是否整数：99.999 应显示 "100" 而不是 "100.00"。
        let rounded = (amount * 100).rounded() / 100
        let formatter = NumberFormatter()
        formatter.numberStyle = .decimal
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.usesGroupingSeparator = true
        formatter.minimumFractionDigits = rounded == rounded.rounded() ? 0 : 2
        formatter.maximumFractionDigits = 2
        return formatter.string(from: NSNumber(value: rounded)) ?? String(format: "%.2f", rounded)
    }
}
