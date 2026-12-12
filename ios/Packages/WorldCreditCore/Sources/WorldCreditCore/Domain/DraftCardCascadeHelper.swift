import Foundation

/// 草稿选卡三级联动（持卡人 → 银行 → 卡片）纯逻辑辅助器，供 iOS DraftConfirmView 与 BillSmartImportSheet 复用。
public enum DraftCardCascadeHelper {
    public static let unassignedHolderId = "__unassigned__"
    public static let unassignedHolderLabel = "未指定持卡人"
    public static let unknownBankName = "其他银行"

    public struct HolderOption: Identifiable, Equatable, Sendable {
        public let id: String
        public let name: String
        public let hasCandidate: Bool
        public let count: Int

        public init(id: String, name: String, hasCandidate: Bool, count: Int) {
            self.id = id
            self.name = name
            self.hasCandidate = hasCandidate
            self.count = count
        }
    }

    public struct BankOption: Identifiable, Equatable, Sendable {
        public var id: String { name }
        public let name: String
        public let hasCandidate: Bool
        public let count: Int

        public init(name: String, hasCandidate: Bool, count: Int) {
            self.name = name
            self.hasCandidate = hasCandidate
            self.count = count
        }
    }

    public static func resolveHolderId(_ card: CardDisplayItem) -> String {
        let raw = card.card.holderId.trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? unassignedHolderId : raw
    }

    public static func resolveHolderName(_ card: CardDisplayItem) -> String {
        let raw = card.holderName.trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? unassignedHolderLabel : raw
    }

    public static func resolveBankName(_ card: CardDisplayItem) -> String {
        let raw = card.bankName.trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? unknownBankName : raw
    }

    public static func holderOptions(
        cards: [CardDisplayItem],
        candidateIds: Set<String> = []
    ) -> [HolderOption] {
        var bucket: [String: (name: String, hasCandidate: Bool, count: Int)] = [:]
        for card in cards {
            let id = resolveHolderId(card)
            let name = resolveHolderName(card)
            let isCand = candidateIds.contains(card.id)
            if var existing = bucket[id] {
                existing.count += 1
                if isCand { existing.hasCandidate = true }
                if existing.name == unassignedHolderLabel && name != unassignedHolderLabel {
                    existing.name = name
                }
                bucket[id] = existing
            } else {
                bucket[id] = (name: name, hasCandidate: isCand, count: 1)
            }
        }
        return bucket.map { HolderOption(id: $0.key, name: $0.value.name, hasCandidate: $0.value.hasCandidate, count: $0.value.count) }
            .sorted { a, b in
                if a.hasCandidate != b.hasCandidate { return a.hasCandidate }
                if a.id == unassignedHolderId && b.id != unassignedHolderId { return false }
                if b.id == unassignedHolderId && a.id != unassignedHolderId { return true }
                return a.name.localizedStandardCompare(b.name) == .orderedAscending
            }
    }

    public static func bankOptions(
        cards: [CardDisplayItem],
        selectedHolderId: String,
        candidateIds: Set<String> = []
    ) -> [BankOption] {
        var bucket: [String: (hasCandidate: Bool, count: Int)] = [:]
        for card in cards {
            if !selectedHolderId.isEmpty && resolveHolderId(card) != selectedHolderId { continue }
            let bank = resolveBankName(card)
            let isCand = candidateIds.contains(card.id)
            if var existing = bucket[bank] {
                existing.count += 1
                if isCand { existing.hasCandidate = true }
                bucket[bank] = existing
            } else {
                bucket[bank] = (hasCandidate: isCand, count: 1)
            }
        }
        return bucket.map { BankOption(name: $0.key, hasCandidate: $0.value.hasCandidate, count: $0.value.count) }
            .sorted { a, b in
                if a.hasCandidate != b.hasCandidate { return a.hasCandidate }
                if a.name == unknownBankName && b.name != unknownBankName { return false }
                if b.name == unknownBankName && a.name != unknownBankName { return true }
                return a.name.localizedStandardCompare(b.name) == .orderedAscending
            }
    }

    public static func filteredCards(
        cards: [CardDisplayItem],
        selectedHolderId: String,
        selectedBankName: String,
        candidateIds: Set<String> = []
    ) -> [CardDisplayItem] {
        let matched = cards.filter { card in
            if !selectedHolderId.isEmpty && resolveHolderId(card) != selectedHolderId { return false }
            if !selectedBankName.isEmpty && resolveBankName(card) != selectedBankName { return false }
            return true
        }
        if candidateIds.isEmpty { return matched }
        return matched.filter { candidateIds.contains($0.id) } + matched.filter { !candidateIds.contains($0.id) }
    }

    public static func nextBankAfterHolderChange(
        cards: [CardDisplayItem],
        nextHolderId: String,
        currentBankName: String,
        candidateIds: Set<String> = []
    ) -> String {
        if nextHolderId.isEmpty { return "" }
        let banks = bankOptions(cards: cards, selectedHolderId: nextHolderId, candidateIds: candidateIds)
        if banks.count == 1 { return banks[0].name }
        if banks.contains(where: { $0.name == currentBankName }) { return currentBankName }
        return ""
    }

    public static func formatCardLabel(
        _ card: CardDisplayItem,
        isCandidate: Bool,
        holderSelected: Bool,
        bankSelected: Bool
    ) -> String {
        let prefix = isCandidate ? "★ " : ""
        let tail = card.last4.isEmpty ? "" : " (\(card.last4))"
        var parts: [String] = []
        if !bankSelected, !card.bankName.isEmpty {
            parts.append(card.bankName)
        }
        parts.append("\(card.displayName)\(tail)")
        if !holderSelected, !card.holderName.isEmpty {
            parts.append(card.holderName)
        }
        return "\(prefix)\(parts.joined(separator: " · "))"
    }
}
