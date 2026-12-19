import XCTest
@testable import WorldCreditCore

/// HUBO-62: iOS 多草稿连续核对编辑态持久化与并发提交索引竞态防护回归测试。
final class MultiDraftReviewStateTests: XCTestCase {
    private func makeDraft(id: String, amount: Double? = nil) -> BillImportDraftDTO {
        var payload = BillDraftPayloadDTO()
        payload.billAmount = amount
        return BillImportDraftDTO(id: id, parsedPayload: payload)
    }

    func testPersistsUnsavedEditsAcrossTabSwitchesPerDraft() {
        var state = MultiDraftReviewState(drafts: [
            makeDraft(id: "d1", amount: 100),
            makeDraft(id: "d2", amount: 200),
        ])

        let editA = DraftEditSnapshot(
            selectedCardId: "card-1",
            billMonth: "2026-12",
            currency: "CNY",
            billAmountText: "188.50",
            dueDateText: "2026-12-25"
        )
        state.saveSnapshot(editA, for: "d1")

        // 切到 d2 并编辑 d2
        XCTAssertTrue(state.selectDraft(id: "d2"))
        XCTAssertEqual(state.activeDraft?.id, "d2")
        let editB = DraftEditSnapshot(
            selectedCardId: "card-2",
            billMonth: "2026-12",
            currency: "USD",
            billAmountText: "42.00"
        )
        state.saveSnapshot(editB, for: "d2")

        // 切回 d1，两份草稿的未保存编辑态都应完整保留
        XCTAssertTrue(state.selectDraft(id: "d1"))
        XCTAssertEqual(state.snapshot(for: "d1"), editA)
        XCTAssertEqual(state.snapshot(for: "d2"), editB)
    }

    func testBlocksTabSwitchWhileSubmitting() {
        var state = MultiDraftReviewState(drafts: [
            makeDraft(id: "d1"),
            makeDraft(id: "d2"),
        ])

        state.setSubmitting(true)
        XCTAssertFalse(state.selectDraft(id: "d2"))
        XCTAssertEqual(state.activeDraft?.id, "d1")

        state.setSubmitting(false)
        XCTAssertTrue(state.selectDraft(id: "d2"))
        XCTAssertEqual(state.activeDraft?.id, "d2")
    }

    func testCompleteDraftRemovesByIdAndAdvancesSafelyWithoutIndexRace() {
        var state = MultiDraftReviewState(drafts: [
            makeDraft(id: "d1"),
            makeDraft(id: "d2"),
            makeDraft(id: "d3"),
        ])
        state.saveSnapshot(DraftEditSnapshot(billAmountText: "99"), for: "d1")
        state.saveSnapshot(DraftEditSnapshot(billAmountText: "299"), for: "d2")

        // 切到最后一项 d3 后完成 d3，应安全回退到 d2 且不越界
        XCTAssertTrue(state.selectDraft(id: "d3"))
        state.setSubmitting(true)
        XCTAssertFalse(state.completeDraft(id: "d3"))
        XCTAssertFalse(state.isSubmitting)
        XCTAssertEqual(state.drafts.map(\.id), ["d1", "d2"])
        XCTAssertEqual(state.activeDraft?.id, "d2")
        XCTAssertEqual(state.snapshot(for: "d2")?.billAmountText, "299")

        // 即使重复完成已移除的 id，也不崩溃、不误删其它草稿
        XCTAssertFalse(state.completeDraft(id: "d3"))
        XCTAssertEqual(state.drafts.map(\.id), ["d1", "d2"])

        // 完成 d1，应清理其编辑快照并保持 d2 为激活项
        XCTAssertFalse(state.completeDraft(id: "d1"))
        XCTAssertNil(state.snapshot(for: "d1"))
        XCTAssertEqual(state.activeDraft?.id, "d2")

        // 完成最后一份 d2，返回 true 通知父视图关闭
        XCTAssertTrue(state.completeDraft(id: "d2"))
        XCTAssertTrue(state.isEmpty)
        XCTAssertNil(state.activeDraft)
    }

    func testUpdateDraftReplacesPayloadAndClearsStaleSnapshot() {
        var state = MultiDraftReviewState(drafts: [
            makeDraft(id: "d1", amount: 100),
            makeDraft(id: "d2", amount: 200),
        ])
        state.saveSnapshot(DraftEditSnapshot(billAmountText: "150"), for: "d1")

        let saved = makeDraft(id: "d1", amount: 150)
        state.updateDraft(saved)

        XCTAssertEqual(state.drafts.first?.parsedPayload.billAmount, 150)
        XCTAssertNil(state.snapshot(for: "d1"))
    }
}
