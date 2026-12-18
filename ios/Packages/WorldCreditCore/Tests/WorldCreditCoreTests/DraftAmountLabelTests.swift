import XCTest
@testable import WorldCreditCore

/// 多草稿 Tab 标签金额格式与 Web 端 `formatAmount` 口径一致性回归（PR #101 评审）。
final class DraftAmountLabelTests: XCTestCase {
    func testIntegerAmountOmitsFractionDigits() {
        XCTAssertEqual(DraftAmountLabel.format(12345), "12,345")
        XCTAssertEqual(DraftAmountLabel.format(3200), "3,200")
        XCTAssertEqual(DraftAmountLabel.format(0), "0")
    }

    func testFractionalAmountKeepsTwoDigits() {
        XCTAssertEqual(DraftAmountLabel.format(3200.5), "3,200.50")
        XCTAssertEqual(DraftAmountLabel.format(680.25), "680.25")
        XCTAssertEqual(DraftAmountLabel.format(0.1), "0.10")
    }

    func testMissingAmountUsesPlaceholder() {
        XCTAssertEqual(DraftAmountLabel.format(nil), "—")
    }

    func testRoundingNeverShowsMoreThanTwoDigits() {
        XCTAssertEqual(DraftAmountLabel.format(12.345), "12.35")
        // 四舍五入成整数后不再带小数点
        XCTAssertEqual(DraftAmountLabel.format(99.999), "100")
    }
}
