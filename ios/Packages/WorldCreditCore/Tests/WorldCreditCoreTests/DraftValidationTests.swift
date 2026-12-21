import XCTest
@testable import WorldCreditCore

final class DraftValidationTests: XCTestCase {
    func testScreenshotSourceDetection() {
        XCTAssertTrue(DraftValidation.isScreenshotDraft(sourceType: "image", sourceLabel: "shot.png"))
        XCTAssertTrue(DraftValidation.isScreenshotDraft(sourceType: "share_ios", sourceLabel: "IMG_001.jpg"))
        XCTAssertTrue(DraftValidation.isScreenshotDraft(sourceType: "share_ios", sourceLabel: nil))
        XCTAssertFalse(DraftValidation.isScreenshotDraft(sourceType: "share_ios", sourceLabel: "statement.pdf"))
        XCTAssertFalse(DraftValidation.isScreenshotDraft(sourceType: "email", sourceLabel: nil))
        XCTAssertFalse(DraftValidation.isScreenshotDraft(sourceType: "pdf", sourceLabel: "bill.pdf"))
        XCTAssertFalse(DraftValidation.isScreenshotDraft(sourceType: "text", sourceLabel: nil))
    }

    func testScreenshotDraftValidWithoutDueDateWhenStatementDatePresent() {
        XCTAssertTrue(
            DraftValidation.isBillFieldsValid(
                billAmountText: "3250.5",
                billMonth: "",
                dueDateText: "",
                statementDateText: "2026-12-15",
                statementDay: nil,
                isScreenshot: true
            )
        )
        let missing = DraftValidation.missingConfirmFields(
            selectedCardId: "card-1",
            billAmountText: "3250.5",
            billMonth: "",
            dueDateText: "",
            statementDateText: "2026-12-15",
            statementDay: nil,
            isScreenshot: true
        )
        XCTAssertTrue(missing.isEmpty)
    }

    func testScreenshotDraftValidWithOnlyStatementDayAndAmount() {
        XCTAssertTrue(
            DraftValidation.isBillFieldsValid(
                billAmountText: "1800",
                billMonth: "",
                dueDateText: "",
                statementDateText: "",
                statementDay: 15,
                isScreenshot: true
            )
        )
    }

    func testNonScreenshotDraftStillRequiresDueDateAndBillMonth() {
        XCTAssertFalse(
            DraftValidation.isBillFieldsValid(
                billAmountText: "3250.5",
                billMonth: "2026-12",
                dueDateText: "",
                statementDateText: "2026-12-15",
                statementDay: 15,
                isScreenshot: false
            )
        )
        let missing = DraftValidation.missingConfirmFields(
            selectedCardId: "card-1",
            billAmountText: "3250.5",
            billMonth: "2026-12",
            dueDateText: "",
            statementDateText: "2026-12-15",
            statementDay: 15,
            isScreenshot: false
        )
        XCTAssertEqual(missing, ["还款截止日"])
    }
}
