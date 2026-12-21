import SwiftUI
import QuickLook
import WorldCreditCore

struct DraftConfirmView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    let draftId: String
    let initialDraft: BillImportDraftDTO?
    /// 嵌入多草稿连续核对时，由父视图按草稿维度传入上次切走前保存的未提交编辑态。
    let initialEditSnapshot: DraftEditSnapshot?
    var onConfirmed: (() -> Void)? = nil
    var onEditSnapshotChanged: ((DraftEditSnapshot) -> Void)? = nil
    var onDraftUpdated: ((BillImportDraftDTO) -> Void)? = nil
    var onSubmittingChanged: ((Bool) -> Void)? = nil
    /// 嵌入批量核对（如 BillSmartImportSheet 多草稿连续核对）时由父视图接管收尾，
    /// 确认 / 自动建卡入账 / 丢弃后不再调用环境 dismiss，避免把外层 sheet 一起关掉。
    var dismissesOnCompletion = true

    @State private var draft: BillImportDraftDTO?
    @State private var isLoading = false
    @State private var isSubmitting = false
    @State private var errorMessage: String?
    @State private var hasAppliedInitialState = false
    @State private var hasUnsavedLocalEdits = false
    @State private var lastAppliedSnapshot: DraftEditSnapshot?

    // 解密状态
    @State private var pdfPassword = ""
    @State private var savePasswordToVault = true
    @State private var vaultHint = ""

    // 编辑字段
    @State private var selectedHolderId = ""
    @State private var selectedBankName = ""
    @State private var selectedCardId = ""
    @State private var billMonth = ""
    @State private var currency = "CNY"
    @State private var billAmountText = ""
    @State private var minPaymentText = ""
    @State private var statementDateText = ""
    @State private var dueDateText = ""

    // 建卡与预览
    @State private var showingCardCreate = false
    @State private var showingAutoCreateConfirm = false
    @State private var showingDiscardConfirm = false
    @State private var duplicateConflict: DuplicateBillConflictDetails?
    @State private var previewFileURL: URL?
    @State private var isLoadingPreview = false

    // 规则沉淀（HUBO-39）
    @State private var rememberSenderMapping = false
    @State private var ignoreSenderOnDiscard = false

    private static let supportedCurrencies = ["CNY", "USD", "HKD", "JPY", "EUR", "GBP"]

    private static let shanghaiZone = TimeZone(identifier: "Asia/Shanghai") ?? .current

    private static let yyyymmddFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = shanghaiZone
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private var isScreenshotDraft: Bool {
        guard let draft else { return false }
        return DraftValidation.isScreenshotDraft(
            sourceType: draft.sourceType,
            sourceLabel: draft.sourceLabel
        )
    }

    private var hasDueDateBinding: Binding<Bool> {
        Binding(
            get: { !dueDateText.trimmingCharacters(in: .whitespaces).isEmpty },
            set: { enabled in
                dueDateText = enabled ? Self.yyyymmddFormatter.string(from: Date()) : ""
            }
        )
    }

    private var dueDateBinding: Binding<Date> {
        Binding(
            get: { Self.yyyymmddFormatter.date(from: String(dueDateText.prefix(10))) ?? Date() },
            set: { dueDateText = Self.yyyymmddFormatter.string(from: $0) }
        )
    }

    private var hasStatementDateBinding: Binding<Bool> {
        Binding(
            get: { !statementDateText.trimmingCharacters(in: .whitespaces).isEmpty },
            set: { enabled in
                let next = enabled ? Self.yyyymmddFormatter.string(from: Date()) : ""
                statementDateText = next
                if enabled && billMonth.trimmingCharacters(in: .whitespaces).isEmpty {
                    billMonth = String(next.prefix(7))
                }
            }
        )
    }

    private var statementDateBinding: Binding<Date> {
        Binding(
            get: { Self.yyyymmddFormatter.date(from: String(statementDateText.prefix(10))) ?? Date() },
            set: {
                let formatted = Self.yyyymmddFormatter.string(from: $0)
                statementDateText = formatted
                if billMonth.trimmingCharacters(in: .whitespaces).isEmpty {
                    billMonth = String(formatted.prefix(7))
                }
            }
        )
    }

    init(
        draftId: String,
        initialDraft: BillImportDraftDTO? = nil,
        dismissesOnCompletion: Bool = true,
        initialEditSnapshot: DraftEditSnapshot? = nil,
        onEditSnapshotChanged: ((DraftEditSnapshot) -> Void)? = nil,
        onDraftUpdated: ((BillImportDraftDTO) -> Void)? = nil,
        onSubmittingChanged: ((Bool) -> Void)? = nil,
        onConfirmed: (() -> Void)? = nil
    ) {
        self.draftId = draftId
        self.initialDraft = initialDraft
        self.dismissesOnCompletion = dismissesOnCompletion
        self.initialEditSnapshot = initialEditSnapshot
        self.onEditSnapshotChanged = onEditSnapshotChanged
        self.onDraftUpdated = onDraftUpdated
        self.onSubmittingChanged = onSubmittingChanged
        self.onConfirmed = onConfirmed
    }

    private var currentEditSnapshot: DraftEditSnapshot {
        DraftEditSnapshot(
            selectedHolderId: selectedHolderId,
            selectedBankName: selectedBankName,
            selectedCardId: selectedCardId,
            billMonth: billMonth,
            currency: currency,
            billAmountText: billAmountText,
            minPaymentText: minPaymentText,
            statementDateText: statementDateText,
            dueDateText: dueDateText,
            rememberSenderMapping: rememberSenderMapping,
            ignoreSenderOnDiscard: ignoreSenderOnDiscard,
            pdfPassword: pdfPassword,
            savePasswordToVault: savePasswordToVault,
            vaultHint: vaultHint
        )
    }

    var body: some View {
        Form {
            if let errorMessage {
                Section {
                    Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(WCColors.dangerInk)
                }
            }

            if isLoading && draft == nil {
                Section {
                    HStack {
                        Spacer()
                        ProgressView("正在加载草稿详情…")
                        Spacer()
                    }
                    .padding(.vertical, 20)
                }
            } else if let draft {
                statusHeaderSection(draft)

                if draft.parseStatus == "needs_password" {
                    passwordUnlockSection(draft)
                } else if draft.parseStatus == "parse_failed" {
                    parseFailedSection(draft)
                } else {
                    editFieldsSection(draft)
                    if let subtotals = draft.parsedPayload.cardSubtotals, !subtotals.isEmpty {
                        subtotalsSection(subtotals)
                    }
                    sourcePreviewSection(draft)
                    actionsSection(draft)
                }
            }
        }
        .navigationTitle("核对账单草稿")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(isSubmitting)
        .wcKeyboardDoneToolbar()
        .task {
            if !hasAppliedInitialState {
                if let initialEditSnapshot {
                    if let initialDraft, draft == nil {
                        draft = initialDraft
                    }
                    applyEditSnapshot(initialEditSnapshot)
                    hasUnsavedLocalEdits = true
                } else if let initialDraft, draft == nil {
                    applyDraft(initialDraft)
                }
                hasAppliedInitialState = true
            }
            await reloadDraft()
        }
        .onChange(of: currentEditSnapshot) { _, next in
            guard hasAppliedInitialState else { return }
            if next == lastAppliedSnapshot { return }
            lastAppliedSnapshot = nil
            hasUnsavedLocalEdits = true
            onEditSnapshotChanged?(next)
        }
        .onChange(of: isSubmitting) { _, submitting in
            onSubmittingChanged?(submitting)
        }
        .sheet(isPresented: $showingCardCreate) {
            let suggested = draft?.suggestedNewCard
            CardCreateSheetView(
                initialBankId: suggested?.bankId,
                initialBankName: suggested?.bankName ?? draft?.parsedPayload.bankName,
                initialProductId: suggested?.cardProductId,
                initialCurrency: suggested?.currency ?? draft?.parsedPayload.currency,
                initialHolderId: suggested?.holderId ?? draft?.holderId,
                initialLast4: suggested?.cardNumberLast4 ?? draft?.parsedPayload.cardLast4,
                initialBillingDay: suggested?.billingDay,
                initialCreditLimit: suggested?.creditLimit
            )
            .onDisappear {
                Task { await appState.reloadData() }
            }
        }
        .alert("确认自动创建新卡并入账", isPresented: $showingAutoCreateConfirm) {
            Button("确认创建并入账") {
                Task { await performConfirmWithAutoCreateCard() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            if let s = draft?.suggestedNewCard {
                let parts = [
                    "发卡银行：\(s.bankName ?? "—")",
                    "卡片名称：\(s.cardName ?? "标准信用卡")",
                    s.cardNumberLast4.map { "尾号：\($0)" },
                    "持卡人：\(s.holderName ?? "—")",
                    s.billingDay.map { "账单日：每月 \($0) 日" },
                    "币种：\(s.currency)"
                ].compactMap { $0 }.joined(separator: "\n")
                Text("当前账单未匹配到已有卡片。确认后将按以下信息创建新卡并立即入账：\n\(parts)")
            }
        }
        .quickLookPreview($previewFileURL)
        .onDisappear {
            if let tmp = previewFileURL {
                try? FileManager.default.removeItem(at: tmp)
            }
        }
        .confirmationDialog("确定丢弃此草稿？", isPresented: $showingDiscardConfirm, titleVisibility: .visible) {
            Button("丢弃草稿", role: .destructive) {
                Task { await performDiscard(ignoreSender: ignoreSenderOnDiscard) }
            }
            if let fromEmail = draft?.parsedPayload.fromEmail, !fromEmail.isEmpty, !ignoreSenderOnDiscard {
                Button("丢弃并以后忽略此发件人", role: .destructive) {
                    Task { await performDiscard(ignoreSender: true) }
                }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("邮件来源草稿丢弃后将保留去重标记，下次同步不会重复生成。")
        }
        .alert("检测到同卡同月重复账单", isPresented: Binding(
            get: { duplicateConflict != nil },
            set: { if !$0 { duplicateConflict = nil } }
        )) {
            Button("合并更新原账单") {
                Task { await performConfirm(conflictResolution: "merge_update") }
            }
            Button("丢弃草稿", role: .destructive) {
                duplicateConflict = nil
                Task { await performDiscard() }
            }
            Button("取消", role: .cancel) { duplicateConflict = nil }
        } message: {
            if let dup = duplicateConflict {
                Text(
                    "该卡在 \(dup.billMonth) 已存在账单（\(DashboardMoney.format(dup.existingAmount, currency: dup.currency))，状态：\(dup.existingStatus)），新草稿金额为 \(DashboardMoney.format(dup.draftAmount, currency: dup.currency))。是否合并更新？"
                )
            }
        }
    }

    @ViewBuilder
    private func statusHeaderSection(_ draft: BillImportDraftDTO) -> some View {
        Section("识别摘要") {
            LabeledContent("来源", value: draft.sourceLabel ?? draft.sourceType)
            if let conf = draft.confidence {
                LabeledContent("置信度", value: "\(Int((conf * 100).rounded()))%")
            }
            if let attr = draft.attributionSource {
                LabeledContent("归属依据", value: attributionLabel(attr))
            }
            if let legacy = draft.parsedPayload.legacyLedger, legacy.paidAmount > 0 {
                Text("历史已还 \(DashboardMoney.format(legacy.paidAmount, currency: currency))，确认后将自动补记还款记录。")
                    .font(.caption)
                    .foregroundStyle(WCColors.successInk)
            }
            if let warnings = draft.parsedPayload.warnings, !warnings.isEmpty {
                ForEach(warnings, id: \.self) { warn in
                    Label(warn, systemImage: "exclamationmark.circle")
                        .font(.caption)
                        .foregroundStyle(WCColors.warningInk)
                }
            }
        }
    }

    @ViewBuilder
    private func passwordUnlockSection(_ draft: BillImportDraftDTO) -> some View {
        Section("PDF 密码解锁") {
            if let hint = draft.passwordHint, !hint.isEmpty {
                Text("提示：\(hint)")
                    .font(.caption)
                    .foregroundStyle(WCColors.warningInk)
            }
            SecureField("输入 PDF 打开密码", text: $pdfPassword)
                .accessibilityIdentifier("draft.unlock.password")
            Toggle("保存到月结单密码本", isOn: $savePasswordToVault)
            if savePasswordToVault {
                TextField("密码提示词（选填，如：身份证后6位）", text: $vaultHint)
            }
            Button {
                Task { await performUnlock(draft) }
            } label: {
                HStack {
                    Text("解锁并解析")
                    Spacer()
                    if isSubmitting { ProgressView() }
                }
            }
            .disabled(pdfPassword.isEmpty || isSubmitting)
            .accessibilityIdentifier("draft.unlock.submit")
        }

        Section {
            Button("丢弃草稿", role: .destructive) {
                showingDiscardConfirm = true
            }
        }
    }

    @ViewBuilder
    private func parseFailedSection(_ draft: BillImportDraftDTO) -> some View {
        Section("解析异常") {
            Text(draft.errorMessage ?? "智能解析失败或超时，原件已保留。")
                .font(.footnote)
                .foregroundStyle(WCColors.dangerInk)
            Button("重试解析") {
                Task { await performRetry(manualMode: false) }
            }
            .disabled(isSubmitting)
            Button("转为手动补全字段") {
                Task { await performRetry(manualMode: true) }
            }
            .disabled(isSubmitting)
            Button("丢弃草稿", role: .destructive) {
                showingDiscardConfirm = true
            }
        }
    }

    @ViewBuilder
    private func editFieldsSection(_ draft: BillImportDraftDTO) -> some View {
        let candidateIds = Set(draft.parsedPayload.candidateCardIds ?? [])
        let holderOptions = DraftCardCascadeHelper.holderOptions(
            cards: appState.cards,
            candidateIds: candidateIds
        )
        let bankOptions = DraftCardCascadeHelper.bankOptions(
            cards: appState.cards,
            selectedHolderId: selectedHolderId,
            candidateIds: candidateIds
        )
        let filteredCards = DraftCardCascadeHelper.filteredCards(
            cards: appState.cards,
            selectedHolderId: selectedHolderId,
            selectedBankName: selectedBankName,
            candidateIds: candidateIds
        )

        let holderBinding = Binding<String>(
            get: { selectedHolderId },
            set: { nextHolder in
                selectedHolderId = nextHolder
                selectedBankName = DraftCardCascadeHelper.nextBankAfterHolderChange(
                    cards: appState.cards,
                    nextHolderId: nextHolder,
                    currentBankName: selectedBankName,
                    candidateIds: candidateIds
                )
                let nextCards = DraftCardCascadeHelper.filteredCards(
                    cards: appState.cards,
                    selectedHolderId: nextHolder,
                    selectedBankName: selectedBankName,
                    candidateIds: candidateIds
                )
                if !selectedCardId.isEmpty && !nextCards.contains(where: { $0.id == selectedCardId }) {
                    selectedCardId = ""
                }
            }
        )

        let bankBinding = Binding<String>(
            get: { selectedBankName },
            set: { nextBank in
                selectedBankName = nextBank
                let nextCards = DraftCardCascadeHelper.filteredCards(
                    cards: appState.cards,
                    selectedHolderId: selectedHolderId,
                    selectedBankName: nextBank,
                    candidateIds: candidateIds
                )
                if !selectedCardId.isEmpty && !nextCards.contains(where: { $0.id == selectedCardId }) {
                    selectedCardId = ""
                }
            }
        )

        let cardBinding = Binding<String>(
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
        )

        Section("账单归属与核心字段") {
            Picker("持卡人", selection: holderBinding) {
                Text("全部持卡人 (\(holderOptions.count))").tag("")
                ForEach(holderOptions) { holder in
                    let prefix = holder.hasCandidate ? "★ " : ""
                    Text("\(prefix)\(holder.name) (\(holder.count))").tag(holder.id)
                }
            }
            .accessibilityIdentifier("draft.confirm.holderPicker")

            Picker("银行", selection: bankBinding) {
                Text("全部银行 (\(bankOptions.count))").tag("")
                ForEach(bankOptions) { bank in
                    let prefix = bank.hasCandidate ? "★ " : ""
                    Text("\(prefix)\(bank.name) (\(bank.count))").tag(bank.name)
                }
            }
            .accessibilityIdentifier("draft.confirm.bankPicker")

            Picker("归属信用卡", selection: cardBinding) {
                Text("请选择信用卡").tag("")
                ForEach(filteredCards) { card in
                    Text(
                        DraftCardCascadeHelper.formatCardLabel(
                            card,
                            isCandidate: candidateIds.contains(card.id),
                            holderSelected: !selectedHolderId.isEmpty,
                            bankSelected: !selectedBankName.isEmpty
                        )
                    )
                    .tag(card.id)
                }
            }
            .accessibilityIdentifier("draft.confirm.cardPicker")

            if selectedCardId.isEmpty {
                if let suggested = draft.suggestedNewCard {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("未匹配到已有卡片 · 建议自动创建新卡")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(WCColors.primaryAccent)
                        Text([
                            suggested.bankName ?? "未识别银行",
                            suggested.cardName,
                            suggested.cardNumberLast4.map { "尾号 \($0)" },
                            suggested.holderName.map { "持卡人 \($0)" },
                            suggested.billingDay.map { "账单日 \($0) 日" },
                            "币种 \(suggested.currency)"
                        ].compactMap { $0 }.joined(separator: " · "))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        if !suggested.readyToCreate {
                            let missingText = suggested.missingFields.map { field -> String in
                                switch field {
                                case "bank": return "发卡银行"
                                case "holder": return "持卡人"
                                case "billing_day": return "账单日"
                                default: return field
                                }
                            }.joined(separator: "、")
                            Text("还需补全：\(missingText)")
                                .font(.caption2)
                                .foregroundStyle(WCColors.warningInk)
                        }
                    }
                    .padding(.vertical, 4)

                    if suggested.readyToCreate {
                        Button {
                            showingAutoCreateConfirm = true
                        } label: {
                            Label("确认自动建卡并入账", systemImage: "sparkles")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(WCColors.primaryAccent)
                        }
                        .disabled(isSubmitting || !isBillFieldsValid)
                        .accessibilityIdentifier("draft.confirm.autoCreateCard")
                    }
                }

                Button {
                    showingCardCreate = true
                } label: {
                    Label(
                        draft.suggestedNewCard?.readyToCreate == true ? "调整信息后建卡" : "补全并新建信用卡",
                        systemImage: "plus.circle"
                    )
                    .font(.footnote)
                    .foregroundStyle(WCColors.primaryAccent)
                }
            }

            HStack {
                Text("账单月份")
                Spacer()
                TextField("YYYY-MM", text: $billMonth)
                    .multilineTextAlignment(.trailing)
                    .keyboardType(.numbersAndPunctuation)
                    .accessibilityIdentifier("draft.confirm.billMonth")
            }

            Picker("币种", selection: $currency) {
                ForEach(Self.supportedCurrencies, id: \.self) { code in
                    Text("\(code) (\(DashboardMoney.currencySymbol(code)))").tag(code)
                }
            }

            HStack {
                Text("应还金额 (\(DashboardMoney.currencySymbol(currency)))")
                Spacer()
                TextField("0.00", text: $billAmountText)
                    .multilineTextAlignment(.trailing)
                    .keyboardType(.numbersAndPunctuation)
                    .accessibilityIdentifier("draft.confirm.amount")
            }

            HStack {
                Text("最低还款 (\(DashboardMoney.currencySymbol(currency)))")
                Spacer()
                TextField("选填", text: $minPaymentText)
                    .multilineTextAlignment(.trailing)
                    .keyboardType(.decimalPad)
            }

            Toggle(isScreenshotDraft ? "记录账单日" : "记录出账日（选填）", isOn: hasStatementDateBinding)
            if hasStatementDateBinding.wrappedValue {
                DatePicker(isScreenshotDraft ? "账单日" : "出账日", selection: statementDateBinding, displayedComponents: .date)
                    .environment(\.timeZone, Self.shanghaiZone)
            }

            if isScreenshotDraft {
                Toggle("指定还款截止日（选填）", isOn: hasDueDateBinding)
                if hasDueDateBinding.wrappedValue {
                    DatePicker("还款截止日", selection: dueDateBinding, displayedComponents: .date)
                        .environment(\.timeZone, Self.shanghaiZone)
                        .accessibilityIdentifier("draft.confirm.dueDate")
                } else {
                    Text("留空将在入账时按卡片规则自动推算还款日")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else {
                DatePicker("还款截止日", selection: dueDateBinding, displayedComponents: .date)
                    .environment(\.timeZone, Self.shanghaiZone)
                    .accessibilityIdentifier("draft.confirm.dueDate")
            }
        }
    }

    @ViewBuilder
    private func subtotalsSection(_ subtotals: [BillDraftSubtotalDTO]) -> some View {
        Section("合并账户分卡小计") {
            ForEach(Array(subtotals.enumerated()), id: \.offset) { _, sub in
                HStack {
                    Text("\(sub.cardName ?? "卡") · 尾号 \(sub.cardLast4)")
                        .font(.subheadline)
                    Spacer()
                    Text(DashboardMoney.format(sub.amount, currency: sub.currency ?? currency))
                        .font(.subheadline.bold())
                }
            }
        }
    }

    @ViewBuilder
    private func sourcePreviewSection(_ draft: BillImportDraftDTO) -> some View {
        if draft.fileRef != nil || (draft.rawText != nil && !(draft.rawText?.isEmpty ?? true)) {
            Section("原件溯源") {
                if let fileRef = draft.fileRef {
                    Button {
                        Task { await loadPreview(fileRef: fileRef, sourceType: draft.sourceType) }
                    } label: {
                        HStack {
                            Label("预览 PDF / 图片原件", systemImage: "doc.text.magnifyingglass")
                            Spacer()
                            if isLoadingPreview { ProgressView() }
                        }
                    }
                    .disabled(isLoadingPreview)
                }
                if let rawText = draft.rawText, !rawText.isEmpty {
                    DisclosureGroup("查看原始文本") {
                        Text(rawText)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                }
            }
        }
    }

    private var isBillFieldsValid: Bool {
        DraftValidation.isBillFieldsValid(
            billAmountText: billAmountText,
            billMonth: billMonth,
            dueDateText: dueDateText,
            statementDateText: statementDateText,
            statementDay: draft?.parsedPayload.statementDay,
            isScreenshot: isScreenshotDraft
        )
    }

    @ViewBuilder
    private func actionsSection(_ draft: BillImportDraftDTO) -> some View {
        let missingFields = DraftValidation.missingConfirmFields(
            selectedCardId: selectedCardId,
            billAmountText: billAmountText,
            billMonth: billMonth,
            dueDateText: dueDateText,
            statementDateText: statementDateText,
            statementDay: draft.parsedPayload.statementDay,
            isScreenshot: isScreenshotDraft
        )
        let canConfirm = !selectedCardId.isEmpty && isBillFieldsValid

        Section {
            if !missingFields.isEmpty {
                Label("请先补全：\(missingFields.joined(separator: "、"))", systemImage: "info.circle")
                    .font(.caption)
                    .foregroundStyle(WCColors.warningInk)
            }

            if let fromEmail = draft.parsedPayload.fromEmail, !fromEmail.isEmpty {
                Toggle(isOn: $rememberSenderMapping) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("记住此发件人归属此卡")
                            .font(.subheadline)
                        Text(fromEmail)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("draft.confirm.rememberSender")

                Toggle(isOn: $ignoreSenderOnDiscard) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("丢弃时以后自动忽略此发件人")
                            .font(.subheadline)
                        Text(fromEmail)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("draft.confirm.ignoreSender")
            } else if let bankName = draft.parsedPayload.bankName, !bankName.isEmpty {
                Toggle("记住银行别名「\(bankName)」归属此卡", isOn: $rememberSenderMapping)
                    .font(.subheadline)
                    .accessibilityIdentifier("draft.confirm.rememberBankAlias")
            }

            Button {
                Task { await performConfirm(conflictResolution: nil) }
            } label: {
                HStack {
                    Spacer()
                    if isSubmitting {
                        ProgressView()
                    } else {
                        Text("确认入账")
                            .bold()
                    }
                    Spacer()
                }
            }
            .disabled(!canConfirm || isSubmitting)
            .accessibilityIdentifier("draft.confirm.submit")

            Button("保存草稿修改") {
                Task { await performSaveEdits() }
            }
            .disabled(isSubmitting)

            Button("丢弃草稿", role: .destructive) {
                showingDiscardConfirm = true
            }
            .disabled(isSubmitting)
        }
    }

    private func applyEditSnapshot(_ snapshot: DraftEditSnapshot) {
        selectedHolderId = snapshot.selectedHolderId
        selectedBankName = snapshot.selectedBankName
        selectedCardId = snapshot.selectedCardId
        billMonth = snapshot.billMonth
        currency = snapshot.currency
        billAmountText = snapshot.billAmountText
        minPaymentText = snapshot.minPaymentText
        statementDateText = snapshot.statementDateText
        dueDateText = snapshot.dueDateText
        rememberSenderMapping = snapshot.rememberSenderMapping
        ignoreSenderOnDiscard = snapshot.ignoreSenderOnDiscard
        pdfPassword = snapshot.pdfPassword
        savePasswordToVault = snapshot.savePasswordToVault
        vaultHint = snapshot.vaultHint
        lastAppliedSnapshot = snapshot
    }

    private func applyDraft(_ item: BillImportDraftDTO) {
        draft = item
        selectedCardId = item.cardId ?? ""
        if let matched = appState.cards.first(where: { $0.id == item.cardId }) {
            selectedHolderId = DraftCardCascadeHelper.resolveHolderId(matched)
            selectedBankName = DraftCardCascadeHelper.resolveBankName(matched)
        } else {
            selectedHolderId = ""
            selectedBankName = ""
        }
        billMonth = item.parsedPayload.billMonth ?? ""
        let cardCurrency = appState.cards.first(where: { $0.id == item.cardId })?.product?.currency
        currency = DashboardFx.normalizeCurrencyOrDefault(item.parsedPayload.currency ?? cardCurrency, "CNY")
        billAmountText = item.parsedPayload.billAmount.map { String($0) } ?? ""
        minPaymentText = item.parsedPayload.minPayment.map { String($0) } ?? ""
        statementDateText = item.parsedPayload.statementDate ?? ""
        dueDateText = item.parsedPayload.dueDate ?? ""
        lastAppliedSnapshot = currentEditSnapshot
    }

    private func buildUpdatedPayload(_ existing: BillDraftPayloadDTO) -> BillDraftPayloadDTO {
        var next = existing
        next.billMonth = billMonth.trimmingCharacters(in: .whitespaces)
        next.currency = currency
        next.billAmount = Double(billAmountText.trimmingCharacters(in: .whitespaces))
        next.minPayment = Double(minPaymentText.trimmingCharacters(in: .whitespaces))
        let stmt = statementDateText.trimmingCharacters(in: .whitespaces)
        next.statementDate = stmt.isEmpty ? nil : stmt
        let due = dueDateText.trimmingCharacters(in: .whitespaces)
        next.dueDate = due.isEmpty ? nil : due
        return next
    }

    private func reloadDraft() async {
        isLoading = true
        defer { isLoading = false }
        do {
            let fetched = try await appState.fetchBillDraft(id: draftId)
            // 不只依赖 hasUnsavedLocalEdits：onChange 是异步派发的，用户在拉取期间输入的内容
            // 可能尚未被标记（甚至刚好被覆盖），因此同时比对「当前表单 vs 最近一次应用的基线」，
            // 只要已经偏离基线就判定为有本地未保存编辑，绝不用服务端值覆盖用户输入。
            let divergedFromBaseline = lastAppliedSnapshot != nil && currentEditSnapshot != lastAppliedSnapshot
            if hasUnsavedLocalEdits || divergedFromBaseline {
                // 保留本地未保存编辑态（含多草稿切回恢复的快照），仅刷新服务端只读元数据。
                draft = fetched
                hasUnsavedLocalEdits = true
            } else {
                applyDraft(fetched)
            }
        } catch {
            if draft == nil {
                errorMessage = "加载草稿失败：\(error.localizedDescription)"
            }
        }
    }

    private func performUnlock(_ draft: BillImportDraftDTO) async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let updatedList = try await appState.unlockEncryptedDraft(
                draftId: draft.id,
                password: pdfPassword,
                saveToVault: savePasswordToVault,
                label: "\(draft.parsedPayload.bankName ?? "月结单")密码",
                holderId: draft.holderId,
                bankKeyword: draft.parsedPayload.bankName,
                hint: vaultHint.trimmingCharacters(in: .whitespaces).isEmpty ? nil : vaultHint
            )
            pdfPassword = ""
            if let first = updatedList.first {
                hasUnsavedLocalEdits = false
                applyDraft(first)
                onDraftUpdated?(first)
            }
        } catch {
            errorMessage = "解锁失败：\(error.localizedDescription)"
        }
    }

    private func performRetry(manualMode: Bool) async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let updated = try await appState.retryParseDraft(draftId: draftId, manualMode: manualMode)
            hasUnsavedLocalEdits = false
            applyDraft(updated)
            onDraftUpdated?(updated)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func performSaveEdits() async {
        guard let current = draft else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let updated = try await appState.updateBillDraft(
                draftId: current.id,
                cardId: selectedCardId.isEmpty ? nil : selectedCardId,
                clearCardId: selectedCardId.isEmpty,
                holderId: current.holderId,
                payload: buildUpdatedPayload(current.parsedPayload)
            )
            hasUnsavedLocalEdits = false
            applyDraft(updated)
            onDraftUpdated?(updated)
            HapticManager.success()
        } catch {
            HapticManager.error()
            errorMessage = "保存修改失败：\(error.localizedDescription)"
        }
    }

    private func isDraftDirty(_ current: BillImportDraftDTO) -> Bool {
        if selectedCardId != (current.cardId ?? "") { return true }
        let updated = buildUpdatedPayload(current.parsedPayload)
        let cardCurrency = appState.cards.first(where: { $0.id == current.cardId })?.product?.currency
        let originalCurrency = DashboardFx.normalizeCurrencyOrDefault(
            current.parsedPayload.currency ?? cardCurrency,
            "CNY"
        )
        if (updated.billMonth ?? "") != (current.parsedPayload.billMonth ?? "") { return true }
        if (updated.currency ?? "CNY") != originalCurrency { return true }
        if updated.billAmount != current.parsedPayload.billAmount { return true }
        if updated.minPayment != current.parsedPayload.minPayment { return true }
        if updated.statementDate != current.parsedPayload.statementDate { return true }
        if updated.dueDate != current.parsedPayload.dueDate { return true }
        return false
    }

    private func performConfirm(conflictResolution: String?) async {
        guard let current = draft else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            if isDraftDirty(current) {
                _ = try await appState.confirmBillDraft(
                    draftId: current.id,
                    conflictResolution: conflictResolution,
                    cardId: selectedCardId.isEmpty ? nil : selectedCardId,
                    clearCardId: selectedCardId.isEmpty,
                    holderId: current.holderId,
                    payload: buildUpdatedPayload(current.parsedPayload),
                    rememberSenderMapping: rememberSenderMapping,
                    rememberBankAlias: rememberSenderMapping
                )
            } else {
                _ = try await appState.confirmBillDraft(
                    draftId: current.id,
                    conflictResolution: conflictResolution,
                    rememberSenderMapping: rememberSenderMapping,
                    rememberBankAlias: rememberSenderMapping
                )
            }
            HapticManager.success()
            onConfirmed?()
            finishAfterCompletion()
        } catch {
            HapticManager.error()
            if let dup = DuplicateBillConflictDetails.parse(from: error) {
                duplicateConflict = dup
            } else {
                errorMessage = "确认入账失败：\(error.localizedDescription)"
            }
        }
    }

    private func performConfirmWithAutoCreateCard() async {
        guard let current = draft,
              let suggested = current.suggestedNewCard,
              suggested.readyToCreate,
              let holderId = suggested.holderId,
              let billingDay = suggested.billingDay else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        let quick = QuickCreateCardRequest(
            holderId: holderId,
            cardProductId: suggested.cardProductId,
            bankId: suggested.bankId,
            cardName: suggested.cardName,
            cardNumberLast4: suggested.cardNumberLast4,
            billingDay: billingDay,
            creditLimit: suggested.creditLimit
        )
        do {
            _ = try await appState.confirmBillDraft(
                draftId: current.id,
                conflictResolution: nil,
                holderId: holderId,
                payload: isDraftDirty(current) ? buildUpdatedPayload(current.parsedPayload) : nil,
                rememberSenderMapping: rememberSenderMapping,
                rememberBankAlias: rememberSenderMapping,
                quickCreateCard: quick
            )
            onConfirmed?()
            finishAfterCompletion()
        } catch {
            if let dup = DuplicateBillConflictDetails.parse(from: error) {
                duplicateConflict = dup
            } else {
                errorMessage = "自动建卡并入账失败：\(error.localizedDescription)"
            }
        }
    }

    private func performDiscard(ignoreSender: Bool = false) async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            try await appState.discardBillDraft(draftId: draftId, ignoreSender: ignoreSender)
            onConfirmed?()
            finishAfterCompletion()
        } catch {
            errorMessage = "丢弃失败：\(error.localizedDescription)"
        }
    }

    /// 收尾：嵌入批量核对（多草稿连续核对）时父视图已在 onConfirmed 中移除当前草稿，
    /// 此处不能再调用环境 dismiss，否则会把外层 sheet 一并关闭、中断剩余草稿核对。
    private func finishAfterCompletion() {
        guard dismissesOnCompletion else { return }
        dismiss()
    }

    private func loadPreview(fileRef: String, sourceType: String) async {
        isLoadingPreview = true
        errorMessage = nil
        defer { isLoadingPreview = false }
        do {
            let (data, mime) = try await appState.fetchAttachmentData(attachmentId: fileRef)
            let ext: String
            if let mime, mime.contains("pdf") {
                ext = "pdf"
            } else if let mime, mime.contains("png") {
                ext = "png"
            } else if sourceType == "pdf" {
                ext = "pdf"
            } else {
                ext = "jpg"
            }
            let safeRef = fileRef.map { ch -> Character in
                (ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-" || ch == "_")) ? ch : "_"
            }
            let fileNameStem = safeRef.isEmpty ? UUID().uuidString : String(safeRef)
            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("draft-\(fileNameStem).\(ext)")
            try data.write(to: tmp, options: .atomic)
            previewFileURL = tmp
        } catch {
            errorMessage = "预览原件失败：\(error.localizedDescription)"
        }
    }

    private func attributionLabel(_ source: String) -> String {
        switch source {
        case "unique_card": return "唯一卡片匹配"
        case "header_name": return "邮件称呼匹配"
        case "body_honorific": return "正文姓名匹配"
        case "pdf_holder_hint": return "PDF 持卡人匹配"
        case "connection_default": return "邮箱默认归属"
        case "holder_email": return "持卡人邮箱匹配"
        case "conflict": return "多卡同尾号冲突"
        case "manual": return "手动指定"
        default: return "待确认归属"
        }
    }
}
