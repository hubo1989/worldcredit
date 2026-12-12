import XCTest
@testable import WorldCreditCore

final class DraftCardCascadeHelperTests: XCTestCase {
    private func makeCard(
        id: String,
        holderId: String,
        holderName: String,
        bankName: String,
        cardName: String,
        last4: String
    ) -> CardDisplayItem {
        let card = CreditCard(
            id: id,
            holderId: holderId,
            cardProductId: "prod-\(id)",
            billingDay: 15,
            cardNumberLast4: last4,
            creditLimit: 50_000,
            nameOverride: cardName
        )
        let product = CardProduct(
            id: "prod-\(id)",
            bankName: bankName,
            cardName: cardName,
            currency: "CNY",
            paymentDueType: .fixed,
            paymentDueValue: 5
        )
        let holder = holderName.isEmpty
            ? nil
            : CardHolder(id: holderId, createdBy: "u1", managedBy: "u1", name: holderName)
        return CardDisplayItem(
            card: card,
            product: product,
            bank: nil,
            holder: holder,
            latestBill: nil,
            remainingAmount: 0,
            interestFreeDaysToday: 30,
            nextDueDate: Date()
        )
    }

    func testThreeLevelCascadeAndCandidatePriority() {
        let cards = [
            makeCard(id: "c1", holderId: "h1", holderName: "张三", bankName: "招商银行", cardName: "经典白", last4: "1111"),
            makeCard(id: "c2", holderId: "h1", holderName: "张三", bankName: "招商银行", cardName: "自由人生", last4: "2222"),
            makeCard(id: "c3", holderId: "h1", holderName: "张三", bankName: "工商银行", cardName: "环球旅行", last4: "3333"),
            makeCard(id: "c4", holderId: "h2", holderName: "李四", bankName: "汇丰银行", cardName: "Red", last4: "4444"),
        ]
        let candidates: Set<String> = ["c4"]

        let holders = DraftCardCascadeHelper.holderOptions(cards: cards, candidateIds: candidates)
        XCTAssertEqual(holders.map(\.id), ["h2", "h1"])
        XCTAssertTrue(holders[0].hasCandidate)
        XCTAssertEqual(holders[1].count, 3)

        let zhangBanks = DraftCardCascadeHelper.bankOptions(cards: cards, selectedHolderId: "h1", candidateIds: candidates)
        XCTAssertEqual(zhangBanks.count, 2)
        XCTAssertEqual(Set(zhangBanks.map(\.name)), Set(["招商银行", "工商银行"]))

        let cmbCards = DraftCardCascadeHelper.filteredCards(
            cards: cards,
            selectedHolderId: "h1",
            selectedBankName: "招商银行",
            candidateIds: candidates
        )
        XCTAssertEqual(cmbCards.map(\.id), ["c1", "c2"])

        // 持卡人名下只有一家银行时自动选中该银行
        let nextBankForLi = DraftCardCascadeHelper.nextBankAfterHolderChange(
            cards: cards,
            nextHolderId: "h2",
            currentBankName: "招商银行",
            candidateIds: candidates
        )
        XCTAssertEqual(nextBankForLi, "汇丰银行")

        // 持卡人名下多家银行且不含当前银行时重置为空
        let nextBankForZhang = DraftCardCascadeHelper.nextBankAfterHolderChange(
            cards: cards,
            nextHolderId: "h1",
            currentBankName: "汇丰银行",
            candidateIds: candidates
        )
        XCTAssertEqual(nextBankForZhang, "")
    }

    func testFallbacksForMissingHolderAndBank() {
        let misc = makeCard(id: "c-misc", holderId: "", holderName: "", bankName: "", cardName: "未知卡", last4: "9999")
        XCTAssertEqual(DraftCardCascadeHelper.resolveHolderId(misc), DraftCardCascadeHelper.unassignedHolderId)
        XCTAssertEqual(DraftCardCascadeHelper.resolveHolderName(misc), DraftCardCascadeHelper.unassignedHolderLabel)
        XCTAssertEqual(DraftCardCascadeHelper.resolveBankName(misc), DraftCardCascadeHelper.unknownBankName)
    }

    func testFormatCardLabelAdaptsToSelectedFilters() {
        let card = makeCard(id: "c1", holderId: "h1", holderName: "张三", bankName: "招商银行", cardName: "经典白", last4: "1111")
        XCTAssertEqual(
            DraftCardCascadeHelper.formatCardLabel(card, isCandidate: true, holderSelected: true, bankSelected: true),
            "★ 经典白 (1111)"
        )
        XCTAssertEqual(
            DraftCardCascadeHelper.formatCardLabel(card, isCandidate: false, holderSelected: false, bankSelected: false),
            "招商银行 · 经典白 (1111) · 张三"
        )
    }
}
