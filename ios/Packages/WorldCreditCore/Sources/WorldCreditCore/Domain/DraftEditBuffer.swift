import Foundation

/// 单份草稿在核对界面的未保存编辑态快照。
///
/// 在多草稿连续核对（如长截图识别出多张卡）切换 Tab 时，按草稿 ID 持久化表单输入，
/// 避免 SwiftUI 销毁重建 `DraftConfirmView` 导致未保存修改丢失。
public struct DraftEditSnapshot: Equatable, Sendable {
    public var selectedHolderId: String
    public var selectedBankName: String
    public var selectedCardId: String
    public var billMonth: String
    public var currency: String
    public var billAmountText: String
    public var minPaymentText: String
    public var statementDateText: String
    public var dueDateText: String
    public var rememberSenderMapping: Bool
    public var ignoreSenderOnDiscard: Bool
    public var pdfPassword: String
    public var savePasswordToVault: Bool
    public var vaultHint: String

    public init(
        selectedHolderId: String = "",
        selectedBankName: String = "",
        selectedCardId: String = "",
        billMonth: String = "",
        currency: String = "CNY",
        billAmountText: String = "",
        minPaymentText: String = "",
        statementDateText: String = "",
        dueDateText: String = "",
        rememberSenderMapping: Bool = false,
        ignoreSenderOnDiscard: Bool = false,
        pdfPassword: String = "",
        savePasswordToVault: Bool = true,
        vaultHint: String = ""
    ) {
        self.selectedHolderId = selectedHolderId
        self.selectedBankName = selectedBankName
        self.selectedCardId = selectedCardId
        self.billMonth = billMonth
        self.currency = currency
        self.billAmountText = billAmountText
        self.minPaymentText = minPaymentText
        self.statementDateText = statementDateText
        self.dueDateText = dueDateText
        self.rememberSenderMapping = rememberSenderMapping
        self.ignoreSenderOnDiscard = ignoreSenderOnDiscard
        self.pdfPassword = pdfPassword
        self.savePasswordToVault = savePasswordToVault
        self.vaultHint = vaultHint
    }
}

/// 多草稿连续核对状态机。
///
/// 职责：
/// 1. 按 `draftId`（而非易漂移的数组下标）跟踪当前激活草稿与收尾移除，消除并发提交索引竞态；
/// 2. 提交中（`isSubmitting == true`）锁定 Tab 切换，防止在途请求完成后误删或错位；
/// 3. 按 `draftId` 持久化每份草稿的未保存编辑态，切回时无损恢复。
public struct MultiDraftReviewState: Equatable, Sendable {
    public private(set) var drafts: [BillImportDraftDTO]
    public private(set) var activeDraftId: String?
    public private(set) var editSnapshots: [String: DraftEditSnapshot]
    public private(set) var isSubmitting: Bool

    public init(drafts: [BillImportDraftDTO] = []) {
        self.drafts = drafts
        self.activeDraftId = drafts.first?.id
        self.editSnapshots = [:]
        self.isSubmitting = false
    }

    public var isEmpty: Bool {
        drafts.isEmpty
    }

    public var activeIndex: Int {
        guard !drafts.isEmpty else { return 0 }
        if let activeDraftId, let idx = drafts.firstIndex(where: { $0.id == activeDraftId }) {
            return idx
        }
        return 0
    }

    public var activeDraft: BillImportDraftDTO? {
        guard !drafts.isEmpty else { return nil }
        return drafts[activeIndex]
    }

    public mutating func reset(with newDrafts: [BillImportDraftDTO]) {
        drafts = newDrafts
        activeDraftId = newDrafts.first?.id
        editSnapshots = [:]
        isSubmitting = false
    }

    public mutating func setSubmitting(_ submitting: Bool) {
        isSubmitting = submitting
    }

    /// 切换当前激活草稿；提交进行中或目标不存在时拒绝切换并返回 `false`。
    @discardableResult
    public mutating func selectDraft(id: String) -> Bool {
        guard !isSubmitting else { return false }
        guard drafts.contains(where: { $0.id == id }) else { return false }
        activeDraftId = id
        return true
    }

    public mutating func saveSnapshot(_ snapshot: DraftEditSnapshot, for draftId: String) {
        guard drafts.contains(where: { $0.id == draftId }) else { return }
        editSnapshots[draftId] = snapshot
    }

    public func snapshot(for draftId: String) -> DraftEditSnapshot? {
        editSnapshots[draftId]
    }

    /// 服务端保存/解锁/重试成功后更新本地草稿记录，并清理该草稿的临时未保存快照。
    public mutating func updateDraft(_ updated: BillImportDraftDTO) {
        if let idx = drafts.firstIndex(where: { $0.id == updated.id }) {
            drafts[idx] = updated
        }
        editSnapshots.removeValue(forKey: updated.id)
    }

    /// 确认入账 / 自动建卡入账 / 丢弃完成后按 `id` 移除草稿并定位到下一份。
    /// 返回 `true` 表示全部草稿已处理完毕（父视图可关闭）。
    @discardableResult
    public mutating func completeDraft(id: String) -> Bool {
        isSubmitting = false
        editSnapshots.removeValue(forKey: id)
        guard let removedIdx = drafts.firstIndex(where: { $0.id == id }) else {
            return drafts.isEmpty
        }
        let wasActive = (activeDraftId == id) || (activeDraftId == nil)
        drafts.remove(at: removedIdx)
        if drafts.isEmpty {
            activeDraftId = nil
            return true
        }
        if wasActive {
            let nextIdx = min(removedIdx, drafts.count - 1)
            activeDraftId = drafts[nextIdx].id
        } else if let currentId = activeDraftId, !drafts.contains(where: { $0.id == currentId }) {
            activeDraftId = drafts.first?.id
        }
        return false
    }
}
