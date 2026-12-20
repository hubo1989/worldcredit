import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import UIKit
import WorldCreditCore

struct BillSmartImportSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    enum ImportMode: String, CaseIterable, Identifiable {
        case text = "粘贴文本"
        case image = "相册截图"
        case pdf = "PDF 月结单"
        var id: String { rawValue }
    }

    let initialCardId: String?

    @State private var mode: ImportMode = .text
    @State private var selectedHolderId = ""
    @State private var selectedBankName = ""
    @State private var selectedCardId: String
    @State private var rawText = ""

    init(initialCardId: String? = nil) {
        self.initialCardId = initialCardId
        _selectedCardId = State(initialValue: initialCardId ?? "")
    }

    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var pickedImages: [(name: String, data: Data, mime: String)] = []

    @State private var showingFileImporter = false
    @State private var pickedPdf: (name: String, data: Data)?
    @State private var pdfPassword = ""
    @State private var savePasswordToVault = true

    @State private var isSubmitting = false
    @State private var errorMessage: String?
    @State private var nonBillWarning: String?
    @State private var reviewState = MultiDraftReviewState()
    /// 全部草稿核对完毕、正在关闭 sheet：保持核对态占位，避免 dismiss 动画期间闪回导入表单。
    @State private var isFinishingReview = false
    /// 有未保存编辑时请求关闭（顶部「完成」或下滑手势）的二次确认。
    @State private var showingDiscardEditsConfirm = false

    private static let maxSingleFileBytes = 10 * 1024 * 1024
    private static let maxTotalImageBytes = 20 * 1024 * 1024

    var body: some View {
        NavigationStack {
            if isFinishingReview {
                // 全部草稿已完成：sheet 正在关闭，渲染稳定占位而不是导入表单。
                Color.clear
                    .background(WCColors.canvas)
            } else if !reviewState.isEmpty {
                draftReviewContent
            } else {
                Form {
                    if let errorMessage {
                        Section {
                            Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                                .font(.footnote)
                                .foregroundStyle(WCColors.dangerInk)
                        }
                    }

                    if let nonBillWarning {
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(nonBillWarning)
                                    .font(.footnote)
                                    .foregroundStyle(WCColors.warningInk)
                                Button("仍转为草稿手动填写") {
                                    Task { await submit(forceSaveNonBill: true) }
                                }
                                .font(.footnote.bold())
                            }
                        }
                    }

                    Section("预选信用卡（选填）") {
                        let holderOptions = DraftCardCascadeHelper.holderOptions(cards: appState.cards)
                        let bankOptions = DraftCardCascadeHelper.bankOptions(
                            cards: appState.cards,
                            selectedHolderId: selectedHolderId
                        )
                        let filteredCards = DraftCardCascadeHelper.filteredCards(
                            cards: appState.cards,
                            selectedHolderId: selectedHolderId,
                            selectedBankName: selectedBankName
                        )

                        Picker("持卡人", selection: Binding(
                            get: { selectedHolderId },
                            set: { nextHolder in
                                selectedHolderId = nextHolder
                                selectedBankName = DraftCardCascadeHelper.nextBankAfterHolderChange(
                                    cards: appState.cards,
                                    nextHolderId: nextHolder,
                                    currentBankName: selectedBankName
                                )
                                let nextCards = DraftCardCascadeHelper.filteredCards(
                                    cards: appState.cards,
                                    selectedHolderId: nextHolder,
                                    selectedBankName: selectedBankName
                                )
                                if !selectedCardId.isEmpty && !nextCards.contains(where: { $0.id == selectedCardId }) {
                                    selectedCardId = ""
                                }
                            }
                        )) {
                            Text("全部持卡人 (\(holderOptions.count))").tag("")
                            ForEach(holderOptions) { holder in
                                Text("\(holder.name) (\(holder.count))").tag(holder.id)
                            }
                        }

                        Picker("银行", selection: Binding(
                            get: { selectedBankName },
                            set: { nextBank in
                                selectedBankName = nextBank
                                let nextCards = DraftCardCascadeHelper.filteredCards(
                                    cards: appState.cards,
                                    selectedHolderId: selectedHolderId,
                                    selectedBankName: nextBank
                                )
                                if !selectedCardId.isEmpty && !nextCards.contains(where: { $0.id == selectedCardId }) {
                                    selectedCardId = ""
                                }
                            }
                        )) {
                            Text("全部银行 (\(bankOptions.count))").tag("")
                            ForEach(bankOptions) { bank in
                                Text("\(bank.name) (\(bank.count))").tag(bank.name)
                            }
                        }

                        Picker("关联卡片", selection: Binding(
                            get: {
                                filteredCards.contains(where: { $0.id == selectedCardId }) ? selectedCardId : ""
                            },
                            set: { nextCardId in
                                selectedCardId = nextCardId
                                if let picked = appState.cards.first(where: { $0.id == nextCardId }) {
                                    selectedHolderId = DraftCardCascadeHelper.resolveHolderId(picked)
                                    selectedBankName = DraftCardCascadeHelper.resolveBankName(picked)
                                }
                            }
                        )) {
                            Text("自动识别匹配（推荐）").tag("")
                            ForEach(filteredCards) { card in
                                Text(
                                    DraftCardCascadeHelper.formatCardLabel(
                                        card,
                                        isCandidate: false,
                                        holderSelected: !selectedHolderId.isEmpty,
                                        bankSelected: !selectedBankName.isEmpty
                                    )
                                )
                                .tag(card.id)
                            }
                        }
                    }
                    .onAppear {
                        if !selectedCardId.isEmpty,
                           let matched = appState.cards.first(where: { $0.id == selectedCardId }) {
                            selectedHolderId = DraftCardCascadeHelper.resolveHolderId(matched)
                            selectedBankName = DraftCardCascadeHelper.resolveBankName(matched)
                        }
                    }

                    Section("导入方式") {
                        Picker("导入方式", selection: $mode) {
                            ForEach(ImportMode.allCases) { item in
                                Text(item.rawValue).tag(item)
                            }
                        }
                        .pickerStyle(.segmented)
                    }

                    switch mode {
                    case .text:
                        Section {
                            ZStack(alignment: .topLeading) {
                                if rawText.isEmpty {
                                    Text("粘贴银行账单短信、邮件正文或消费汇总…")
                                        .font(.subheadline)
                                        .foregroundStyle(WCColors.textSecondary)
                                        .padding(.top, 8)
                                        .padding(.leading, 4)
                                        .allowsHitTesting(false)
                                }
                                TextEditor(text: $rawText)
                                    .frame(minHeight: 150)
                                    .accessibilityIdentifier("import.textEditor")
                            }
                            Button {
                                if let pasted = UIPasteboard.general.string, !pasted.isEmpty {
                                    rawText = pasted
                                    HapticManager.selection()
                                }
                            } label: {
                                Label("从剪贴板粘贴", systemImage: "doc.on.clipboard")
                                    .font(.subheadline)
                            }
                        } header: {
                            Text("账单短信 / 邮件文本")
                        }
                    case .image:
                        Section {
                            PhotosPicker(
                                selection: $selectedPhotoItems,
                                maxSelectionCount: 3,
                                matching: .images
                            ) {
                                Label("从相册选择账单截图（最多 3 张）", systemImage: "photo.on.rectangle")
                            }
                            .onChange(of: selectedPhotoItems) { _, items in
                                Task { await loadPickedPhotos(items) }
                            }

                            ForEach(Array(pickedImages.enumerated()), id: \.offset) { idx, img in
                                HStack {
                                    Text(img.name)
                                        .font(.subheadline)
                                        .lineLimit(1)
                                    Spacer()
                                    Text("\(max(1, img.data.count / 1024)) KB")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                    Button(role: .destructive) {
                                        pickedImages.remove(at: idx)
                                    } label: {
                                        Image(systemName: "trash")
                                    }
                                    .accessibilityLabel("移除截图 \(idx + 1)")
                                }
                            }
                        } footer: {
                            Text("支持云闪付 / 支付宝 / 微信还款列表长截图；单张 ≤ 10MB，合计 ≤ 20MB，支持 PNG / JPEG / HEIC。")
                        }
                    case .pdf:
                        Section {
                            Button {
                                showingFileImporter = true
                            } label: {
                                Label(
                                    pickedPdf?.name ?? "从「文件」选择 PDF 月结单",
                                    systemImage: "doc.fill"
                                )
                            }

                            if let pdf = pickedPdf {
                                LabeledContent("文件大小", value: "\(max(1, pdf.data.count / 1024)) KB")
                            }

                            SecureField("如已知加密密码可提前填写（选填）", text: $pdfPassword)
                            if !pdfPassword.isEmpty {
                                Toggle("同时保存到月结单密码本", isOn: $savePasswordToVault)
                            }
                        } footer: {
                            Text("单个 PDF ≤ 10MB；加密 PDF 会先自动尝试家庭密码本。")
                        }
                    }
                }
                .navigationTitle("智能导入账单")
                .navigationBarTitleDisplayMode(.inline)
                .interactiveDismissDisabled(isSubmitting)
                .wcKeyboardDoneToolbar()
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { dismiss() }
                            .disabled(isSubmitting)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button {
                            Task { await submit(forceSaveNonBill: false) }
                        } label: {
                            if isSubmitting {
                                ProgressView()
                            } else {
                                Text("解析").bold()
                            }
                        }
                        .disabled(isSubmitting || !canSubmit)
                    }
                }
                .fileImporter(
                    isPresented: $showingFileImporter,
                    allowedContentTypes: [.pdf],
                    allowsMultipleSelection: false
                ) { result in
                    handlePdfImportResult(result)
                }
            }
        }
        .onDisappear {
            // sheet 关闭后清空核对态，保证下次重新呈现时从导入表单开始。
            reviewState.reset(with: [])
            isFinishingReview = false
        }
    }

    /// 多草稿连续核对：顶部标签切换 + 当前草稿的 DraftConfirmView（由父视图接管收尾）。
    /// 拆成独立 ViewBuilder，避免单个巨大 body 表达式让类型推断失败。
    @ViewBuilder
    private var draftReviewContent: some View {
        if let currentDraft = reviewState.activeDraft {
            let currentId = currentDraft.id
            VStack(spacing: 0) {
                if reviewState.drafts.count > 1 {
                    draftTabBar(activeId: currentId)
                }
                DraftConfirmView(
                    draftId: currentId,
                    initialDraft: currentDraft,
                    dismissesOnCompletion: false,
                    initialEditSnapshot: reviewState.snapshot(for: currentId),
                    onEditSnapshotChanged: { snapshot in
                        reviewState.saveSnapshot(snapshot, for: currentId)
                    },
                    onDraftUpdated: { updated in
                        reviewState.updateDraft(updated)
                    },
                    onSubmittingChanged: { submitting in
                        reviewState.setSubmitting(submitting)
                    }
                ) {
                    if reviewState.completeDraft(id: currentId) {
                        // 最后一份草稿完成后先进入收尾占位再 dismiss，避免关闭动画期间闪回导入表单。
                        isFinishingReview = true
                        dismiss()
                    }
                }
                .id(currentId)
            }
            .interactiveDismissDisabled(reviewState.isSubmitting || hasUnsavedDraftEdits)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { requestCloseReview() }
                        .disabled(reviewState.isSubmitting)
                }
            }
            .confirmationDialog(
                "有未保存的修改",
                isPresented: $showingDiscardEditsConfirm,
                titleVisibility: .visible
            ) {
                Button("放弃修改并关闭", role: .destructive) {
                    isFinishingReview = true
                    dismiss()
                }
                Button("继续核对", role: .cancel) {}
            } message: {
                Text("部分草稿的金额、日期等修改尚未保存，关闭后这些输入将丢失。")
            }
        }
    }

    /// 是否存在任何草稿的未保存编辑态（快照非空即视为有未保存修改）。
    private var hasUnsavedDraftEdits: Bool {
        !reviewState.editSnapshots.isEmpty
    }

    /// 关闭核对 sheet：有未保存编辑时先二次确认，绝不静默丢弃用户输入的金额/日期。
    private func requestCloseReview() {
        if hasUnsavedDraftEdits {
            showingDiscardEditsConfirm = true
        } else {
            isFinishingReview = true
            dismiss()
        }
    }

    @ViewBuilder
    private func draftTabBar(activeId: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(
                reviewState.isSubmitting
                    ? "正在提交当前草稿，请稍候…"
                    : "已识别 \(reviewState.drafts.count) 份账单草稿，请逐一核对入账："
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(WCColors.blueLight)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(reviewState.drafts) { draft in
                        let isActive = draft.id == activeId
                        let hasEdits = reviewState.snapshot(for: draft.id) != nil
                        Button {
                            reviewState.selectDraft(id: draft.id)
                        } label: {
                            HStack(spacing: 4) {
                                if hasEdits {
                                    Circle()
                                        .fill(isActive ? Color.white : WCColors.primaryAccent)
                                        .frame(width: 6, height: 6)
                                }
                                Text(Self.draftTabLabel(draft, snapshot: reviewState.snapshot(for: draft.id)))
                            }
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                isActive ? WCColors.primaryAccent : WCColors.surface,
                                in: Capsule()
                            )
                            .foregroundStyle(isActive ? .white : WCColors.textSecondary)
                            .opacity(reviewState.isSubmitting && !isActive ? 0.5 : 1)
                        }
                        .buttonStyle(.plain)
                        .disabled(reviewState.isSubmitting)
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(WCColors.canvas)
    }

    private var canSubmit: Bool {
        switch mode {
        case .text: return !rawText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .image: return !pickedImages.isEmpty
        case .pdf: return pickedPdf != nil
        }
    }

    private func loadPickedPhotos(_ items: [PhotosPickerItem]) async {
        errorMessage = nil
        var loaded: [(name: String, data: Data, mime: String)] = []
        var total = 0
        for (idx, item) in items.prefix(3).enumerated() {
            guard let raw = try? await item.loadTransferable(type: Data.self) else { continue }
            // 在后台线程解码压缩大图，避免主线程掉帧
            let normalized = await Task.detached(priority: .userInitiated) {
                Self.normalizeImageDataOffMain(raw)
            }.value
            if normalized.data.count > Self.maxSingleFileBytes {
                errorMessage = "单张截图不能超过 10MB"
                return
            }
            total += normalized.data.count
            if total > Self.maxTotalImageBytes {
                errorMessage = "多张截图合计不能超过 20MB"
                return
            }
            loaded.append(("screenshot-\(idx + 1).\(normalized.ext)", normalized.data, normalized.mime))
        }
        pickedImages = loaded
    }

    nonisolated private static func normalizeImageDataOffMain(_ data: Data) -> (data: Data, mime: String, ext: String) {
        if let image = UIImage(data: data), let jpeg = image.jpegData(compressionQuality: 0.85) {
            return (jpeg, "image/jpeg", "jpg")
        }
        return (data, "image/png", "png")
    }

    private func handlePdfImportResult(_ result: Result<[URL], Error>) {
        errorMessage = nil
        switch result {
        case .failure(let err):
            errorMessage = "选择文件失败：\(err.localizedDescription)"
        case .success(let urls):
            guard let url = urls.first else { return }
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            do {
                let data = try Data(contentsOf: url)
                guard data.count <= Self.maxSingleFileBytes else {
                    errorMessage = "单个 PDF 文件不能超过 10MB"
                    return
                }
                pickedPdf = (url.lastPathComponent, data)
            } catch {
                errorMessage = "读取 PDF 失败：\(error.localizedDescription)"
            }
        }
    }

    private func submit(forceSaveNonBill: Bool) async {
        isSubmitting = true
        errorMessage = nil
        nonBillWarning = nil
        defer { isSubmitting = false }

        do {
            let preDraftId = UUID().uuidString
            let clientReqId = UUID().uuidString
            var attachmentIds: [String]?

            switch mode {
            case .text:
                break
            case .image:
                var ids: [String] = []
                for img in pickedImages {
                    let uploaded = try await appState.uploadDraftAttachment(
                        recordId: preDraftId,
                        fileData: img.data,
                        fileName: img.name,
                        mimeType: img.mime
                    )
                    ids.append(uploaded.id)
                }
                attachmentIds = ids
            case .pdf:
                if let pdf = pickedPdf {
                    let uploaded = try await appState.uploadDraftAttachment(
                        recordId: preDraftId,
                        fileData: pdf.data,
                        fileName: pdf.name,
                        mimeType: "application/pdf"
                    )
                    attachmentIds = [uploaded.id]
                }
            }

            let sourceType: String = {
                switch mode {
                case .text: return "text"
                case .image: return "image"
                case .pdf: return "pdf"
                }
            }()

            let req = ImportAndParseBillRequest(
                sourceType: sourceType,
                rawText: mode == .text ? rawText.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
                attachmentIds: attachmentIds,
                cardId: selectedCardId.isEmpty ? nil : selectedCardId,
                pdfPassword: mode == .pdf && !pdfPassword.isEmpty ? pdfPassword : nil,
                savePasswordToVault: mode == .pdf && !pdfPassword.isEmpty ? savePasswordToVault : nil,
                forceSaveNonBill: forceSaveNonBill ? true : nil,
                clientRequestId: clientReqId
            )

            let res = try await appState.importAndParseBill(req)
            if res.outcome == "non_bill_warning" {
                nonBillWarning = res.message ?? "识别结果疑似非账单内容，请核对或转为手动填写。"
                return
            }
            if !res.drafts.isEmpty {
                reviewState.reset(with: res.drafts)
            } else {
                errorMessage = res.message ?? "未生成草稿"
            }
        } catch {
            errorMessage = "导入失败：\(error.localizedDescription)"
        }
    }

    private static func draftTabLabel(_ draft: BillImportDraftDTO, snapshot: DraftEditSnapshot? = nil) -> String {
        // parsedPayload 为非可选值（解码缺省给空 DTO），字段本身才是可选。
        let payload = draft.parsedPayload
        let bank = payload.bankName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let tail = payload.cardLast4?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let currency = (snapshot?.currency ?? payload.currency ?? "CNY").uppercased()
        let editedAmount = snapshot.flatMap { Double($0.billAmountText.trimmingCharacters(in: .whitespaces)) }
        let amountText = DraftAmountLabel.format(editedAmount ?? payload.billAmount)
        if !bank.isEmpty || !tail.isEmpty {
            let title = bank.isEmpty ? "信用卡" : bank
            return tail.isEmpty ? "\(title) · \(amountText)" : "\(title)(\(tail)) · \(amountText)"
        }
        return "\(currency) · \(amountText)"
    }
}
