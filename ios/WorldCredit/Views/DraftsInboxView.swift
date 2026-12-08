import SwiftUI
import QuickLook
import WorldCreditCore

struct DraftsInboxView: View {
    private enum DraftFilterTab: String, CaseIterable, Identifiable {
        case all = "全部"
        case ready = "待确认"
        case parseFailed = "解析失败"
        case needsPassword = "待输密码"
        var id: String { rawValue }

        var forceClearScope: ForceClearScope {
            switch self {
            case .all: return .all
            case .ready: return .ready
            case .parseFailed: return .parseFailed
            case .needsPassword: return .needsPassword
            }
        }
    }

    private enum ForceClearScope: String, CaseIterable, Identifiable {
        case all = "all"
        case ready = "ready"
        case parseFailed = "parse_failed"
        case needsPassword = "needs_password"
        case legacyLedger = "legacy_ledger"

        var id: String { rawValue }

        var label: String {
            switch self {
            case .all: return "清空全部待处理草稿"
            case .ready: return "仅清除「待确认」草稿"
            case .parseFailed: return "仅清除「解析失败」草稿"
            case .needsPassword: return "仅清除「待输密码」草稿"
            case .legacyLedger: return "仅清除「历史账本迁入」草稿"
            }
        }
    }

    @Environment(AppState.self) private var appState
    @State private var showingSmartImport = false
    @State private var pendingBatchDiscardIds: [String]?
    @State private var showingForceClearSheet = false
    @State private var forceClearScope: ForceClearScope = .all
    @State private var actionError: String?
    @State private var batchFeedback: String?
    @State private var isBatchWorking = false
    @State private var filterTab: DraftFilterTab = .all
    @State private var isSelecting = false
    @State private var selectedDraftIds: Set<String> = []

    private var sortedDrafts: [BillImportDraftDTO] {
        appState.billDrafts.sorted { a, b in
            urgencyWeight(a) < urgencyWeight(b)
        }
    }

    private var filteredDrafts: [BillImportDraftDTO] {
        switch filterTab {
        case .all:
            return sortedDrafts
        case .ready:
            return sortedDrafts.filter { $0.parseStatus != "parse_failed" && $0.parseStatus != "needs_password" }
        case .parseFailed:
            return sortedDrafts.filter { $0.parseStatus == "parse_failed" }
        case .needsPassword:
            return sortedDrafts.filter { $0.parseStatus == "needs_password" }
        }
    }

    private var cleanableDraftIds: [String] {
        sortedDrafts
            .filter { $0.parseStatus == "parse_failed" || $0.parsedPayload.isBill == false }
            .map(\.id)
    }

    private var selectedRetryIds: [String] {
        sortedDrafts
            .filter { selectedDraftIds.contains($0.id) && $0.parseStatus == "parse_failed" }
            .map(\.id)
    }

    private func count(for tab: DraftFilterTab) -> Int {
        switch tab {
        case .all:
            return sortedDrafts.count
        case .ready:
            return sortedDrafts.filter { $0.parseStatus != "parse_failed" && $0.parseStatus != "needs_password" }.count
        case .parseFailed:
            return sortedDrafts.filter { $0.parseStatus == "parse_failed" }.count
        case .needsPassword:
            return sortedDrafts.filter { $0.parseStatus == "needs_password" }.count
        }
    }

    private func urgencyWeight(_ draft: BillImportDraftDTO) -> Int {
        switch draft.parseStatus {
        case "needs_password": return 0
        case "parse_failed": return 1
        default:
            let hasMissing = draft.cardId == nil || draft.parsedPayload.billAmount == nil || draft.parsedPayload.billMonth == nil
            return hasMissing ? 2 : 3
        }
    }

    var body: some View {
        List {
            if let feedback = batchFeedback {
                Section {
                    Label(feedback, systemImage: "checkmark.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(WCColors.successInk)
                }
            }

            if let err = actionError ?? appState.billDraftsError {
                Section {
                    Label(err, systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(WCColors.dangerInk)
                }
            }

            if UITestConfiguration.isEnabled {
                Section {
                    Text("草稿解析、密码本解锁与确认入账需连接服务端后执行。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if appState.isLoadingBillDrafts && appState.billDrafts.isEmpty {
                Section {
                    HStack {
                        Spacer()
                        ProgressView("正在加载草稿箱…")
                        Spacer()
                    }
                    .padding(.vertical, 24)
                }
            } else if sortedDrafts.isEmpty {
                Section {
                    ContentUnavailableView {
                        Label("暂无待确认草稿", systemImage: "tray")
                    } description: {
                        Text("通过邮件同步、智能导入或系统分享提交的账单会停泊在这里供核对入账。")
                    } actions: {
                        Button("智能导入账单") {
                            showingSmartImport = true
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    .padding(.vertical, 20)
                }
            } else {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(DraftFilterTab.allCases) { tab in
                                let active = filterTab == tab
                                Button {
                                    filterTab = tab
                                } label: {
                                    Text("\(tab.rawValue) (\(count(for: tab)))")
                                        .font(.caption.bold())
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(
                                            active ? WCColors.accent.opacity(0.18) : WCColors.subtle,
                                            in: Capsule()
                                        )
                                        .foregroundStyle(active ? WCColors.accent : WCColors.textSecondary)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }

                if isSelecting && !filteredDrafts.isEmpty {
                    Section {
                        HStack(spacing: 12) {
                            Button {
                                toggleSelectAllFiltered()
                            } label: {
                                let allSelected = filteredDrafts.allSatisfy { selectedDraftIds.contains($0.id) }
                                Text(allSelected ? "取消全选" : "全选当前")
                                    .font(.caption.bold())
                            }
                            Text("已选 \(selectedDraftIds.count) 条")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            if !selectedRetryIds.isEmpty {
                                Button("批量重试(\(selectedRetryIds.count))") {
                                    Task { await performBatchRetry(selectedRetryIds) }
                                }
                                .font(.caption.bold())
                                .disabled(isBatchWorking)
                            }
                            if !selectedDraftIds.isEmpty {
                                Button("清理所选(\(selectedDraftIds.count))", role: .destructive) {
                                    pendingBatchDiscardIds = Array(selectedDraftIds)
                                }
                                .font(.caption.bold())
                                .disabled(isBatchWorking)
                            }
                        }
                    }
                }

                if filteredDrafts.isEmpty {
                    Section {
                        Text("当前筛选下暂无草稿")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } else {
                    Section {
                        ForEach(filteredDrafts) { draft in
                            if isSelecting {
                                Button {
                                    if selectedDraftIds.contains(draft.id) {
                                        selectedDraftIds.remove(draft.id)
                                    } else {
                                        selectedDraftIds.insert(draft.id)
                                    }
                                } label: {
                                    HStack(spacing: 10) {
                                        Image(systemName: selectedDraftIds.contains(draft.id) ? "checkmark.circle.fill" : "circle")
                                            .foregroundStyle(selectedDraftIds.contains(draft.id) ? WCColors.accent : .secondary)
                                        draftRow(draft)
                                    }
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("draft.row.\(draft.id)")
                            } else {
                                NavigationLink {
                                    DraftConfirmView(draftId: draft.id, initialDraft: draft)
                                } label: {
                                    draftRow(draft)
                                }
                                .accessibilityIdentifier("draft.row.\(draft.id)")
                            }
                        }
                    } header: {
                        Text("共 \(filteredDrafts.count) / \(sortedDrafts.count) 份待处理草稿")
                    } footer: {
                        Text("解析与确认入账需联网写入服务端；确认后自动同步刷新本地账单。")
                    }
                }

                Section {
                    if filterTab != .all && !filteredDrafts.isEmpty {
                        Button(role: .destructive) {
                            forceClearScope = filterTab.forceClearScope
                            showingForceClearSheet = true
                        } label: {
                            Label("强制清除当前分类 (\(filteredDrafts.count))…", systemImage: "trash.slash")
                        }
                        .disabled(isBatchWorking)
                        .accessibilityIdentifier("drafts.forceClearFiltered")
                    }

                    Button(role: .destructive) {
                        forceClearScope = .all
                        showingForceClearSheet = true
                    } label: {
                        Label("强制清除全部草稿 (\(sortedDrafts.count))…", systemImage: "exclamationmark.triangle")
                    }
                    .disabled(isBatchWorking)
                    .accessibilityIdentifier("drafts.forceClearAll")
                } header: {
                    Text("危险操作")
                } footer: {
                    Text("可按范围强制清除积压或异常草稿（不受 200 条上限限制），不会删除已确认入账的正式账单。")
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("账单草稿箱")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if !sortedDrafts.isEmpty {
                    Button(isSelecting ? "完成" : "多选") {
                        isSelecting.toggle()
                        if !isSelecting { selectedDraftIds.removeAll() }
                    }
                    .disabled(isBatchWorking)
                }

                if !cleanableDraftIds.isEmpty {
                    Button {
                        pendingBatchDiscardIds = cleanableDraftIds
                    } label: {
                        Image(systemName: "trash")
                    }
                    .disabled(isBatchWorking)
                    .accessibilityLabel("批量清理草稿")
                }

                Button {
                    showingSmartImport = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                }
                .accessibilityLabel("智能导入账单")
                .accessibilityIdentifier("drafts.smartImport")
            }
        }
        .refreshable {
            await appState.refreshBillDrafts(silent: false)
        }
        .task {
            await appState.refreshBillDrafts(silent: false)
        }
        .sheet(isPresented: $showingSmartImport) {
            BillSmartImportSheet()
        }
        .sheet(isPresented: $showingForceClearSheet) {
            forceClearConfirmationSheet
        }
        .confirmationDialog(
            "批量清理草稿？",
            isPresented: Binding(
                get: { pendingBatchDiscardIds != nil },
                set: { if !$0 { pendingBatchDiscardIds = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("确认清理", role: .destructive) {
                let ids = pendingBatchDiscardIds ?? []
                pendingBatchDiscardIds = nil
                Task { await performBatchDiscard(ids) }
            }
            Button("取消", role: .cancel) {
                pendingBatchDiscardIds = nil
            }
        } message: {
            Text("将清理 \(pendingBatchDiscardIds?.count ?? 0) 份草稿，清理后无法恢复。")
        }
    }

    private func draftRow(_ draft: BillImportDraftDTO) -> some View {
        let p = draft.parsedPayload
        let currency = p.currency ?? appState.cards.first(where: { $0.id == draft.cardId })?.product?.currency ?? "CNY"
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(draft.sourceLabel ?? sourceDisplayName(draft.sourceType))
                    .font(.caption2.bold())
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(WCColors.subtle, in: Capsule())
                    .foregroundStyle(WCColors.textSecondary)

                statusBadge(for: draft)

                Spacer()

                if let conf = draft.confidence {
                    Text("\(Int((conf * 100).rounded()))%")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                }
            }

            HStack {
                Text(rowTitle(draft))
                    .font(.subheadline.bold())
                    .foregroundStyle(WCColors.textPrimary)
                    .lineLimit(1)
                Spacer()
                if let amount = p.billAmount {
                    Text(DashboardMoney.format(amount, currency: currency))
                        .font(.subheadline.bold())
                        .foregroundStyle(WCColors.textPrimary)
                } else {
                    Text("金额待补")
                        .font(.caption.bold())
                        .foregroundStyle(WCColors.warningInk)
                }
            }

            HStack(spacing: 8) {
                Text(p.billMonth ?? "月份待补")
                Text("·")
                Text("到期 \(p.dueDate ?? "待补")")
                if draft.cardId == nil {
                    Text("· 待选卡")
                        .foregroundStyle(WCColors.warningInk)
                }
            }
            .font(.caption)
            .foregroundStyle(WCColors.textSecondary)

            if let excerpt = sourceExcerpt(draft) {
                Text("来源摘要：\(excerpt)")
                    .font(.caption2)
                    .foregroundStyle(WCColors.textSecondary)
                    .lineLimit(1)
            }

            if let errMsg = draft.errorMessage, !errMsg.isEmpty {
                Text("失败原因：\(errMsg)")
                    .font(.caption2)
                    .foregroundStyle(WCColors.dangerInk)
                    .lineLimit(2)
            }

            if let warn = p.warnings?.first, !warn.isEmpty {
                Text(warn)
                    .font(.caption2)
                    .foregroundStyle(WCColors.warningInk)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private func statusBadge(for draft: BillImportDraftDTO) -> some View {
        switch draft.parseStatus {
        case "needs_password":
            Text("待输密码")
                .font(.caption2.bold())
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(WCColors.warningSoft, in: Capsule())
                .foregroundStyle(WCColors.warningInk)
        case "parse_failed":
            Text("解析失败")
                .font(.caption2.bold())
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(WCColors.dangerSoft, in: Capsule())
                .foregroundStyle(WCColors.dangerInk)
        default:
            if draft.cardId == nil || draft.parsedPayload.billAmount == nil || draft.parsedPayload.dueDate == nil {
                Text("待补全")
                    .font(.caption2.bold())
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(WCColors.warningSoft, in: Capsule())
                    .foregroundStyle(WCColors.warningInk)
            } else {
                Text("可确认")
                    .font(.caption2.bold())
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(WCColors.successSoft, in: Capsule())
                    .foregroundStyle(WCColors.successInk)
            }
        }
    }

    private func rowTitle(_ draft: BillImportDraftDTO) -> String {
        let bank = draft.parsedPayload.bankName ?? "待识别银行"
        if let tail = draft.parsedPayload.cardLast4, !tail.isEmpty {
            return "\(bank) (\(tail))"
        }
        return bank
    }

    private func sourceDisplayName(_ sourceType: String) -> String {
        switch sourceType {
        case "pdf": return "PDF 上传"
        case "image": return "截图导入"
        case "text": return "文本导入"
        case "share_ios": return "iOS 分享"
        case "legacy_ledger": return "历史账本迁入"
        default: return "邮件同步"
        }
    }

    private func sourceExcerpt(_ draft: BillImportDraftDTO) -> String? {
        let raw = (draft.rawText ?? draft.parsedPayload.rawText ?? "")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        return raw.count > 84 ? String(raw.prefix(84)) + "…" : raw
    }

    private func toggleSelectAllFiltered() {
        let ids = filteredDrafts.map(\.id)
        let allSelected = !ids.isEmpty && ids.allSatisfy { selectedDraftIds.contains($0) }
        if allSelected {
            for id in ids { selectedDraftIds.remove(id) }
        } else {
            for id in ids { selectedDraftIds.insert(id) }
        }
    }

    private func performBatchDiscard(_ targetIds: [String]) async {
        guard !targetIds.isEmpty else { return }
        isBatchWorking = true
        actionError = nil
        batchFeedback = nil
        do {
            let res = try await appState.batchDiscardBillDrafts(draftIds: targetIds)
            batchFeedback = res.skippedCount > 0
                ? "已清理 \(res.discardedCount) 条，跳过 \(res.skippedCount) 条已处理草稿"
                : "已清理 \(res.discardedCount) 条草稿"
            selectedDraftIds.removeAll()
            isSelecting = false
        } catch {
            actionError = "批量清理失败：\(error.localizedDescription)"
        }
        isBatchWorking = false
    }

    private func performBatchRetry(_ targetIds: [String]) async {
        guard !targetIds.isEmpty else { return }
        isBatchWorking = true
        actionError = nil
        batchFeedback = nil
        do {
            let res = try await appState.batchRetryParseDrafts(draftIds: targetIds)
            batchFeedback = res.failed.isEmpty
                ? "批量重试完成：成功 \(res.succeededIds.count) 条"
                : "批量重试完成：成功 \(res.succeededIds.count) 条，失败 \(res.failed.count) 条"
            selectedDraftIds.removeAll()
            isSelecting = false
        } catch {
            actionError = "批量重试失败：\(error.localizedDescription)"
        }
        isBatchWorking = false
    }

    private func forceClearTargets(for scope: ForceClearScope) -> [BillImportDraftDTO] {
        switch scope {
        case .all:
            return sortedDrafts
        case .ready:
            return sortedDrafts.filter { $0.parseStatus != "parse_failed" && $0.parseStatus != "needs_password" }
        case .parseFailed:
            return sortedDrafts.filter { $0.parseStatus == "parse_failed" }
        case .needsPassword:
            return sortedDrafts.filter { $0.parseStatus == "needs_password" }
        case .legacyLedger:
            return sortedDrafts.filter { $0.sourceType == "legacy_ledger" }
        }
    }

    private var availableForceClearScopes: [ForceClearScope] {
        var scopes: [ForceClearScope] = [.all]
        if filterTab != .all {
            scopes.append(filterTab.forceClearScope)
        }
        if sortedDrafts.contains(where: { $0.sourceType == "legacy_ledger" }) {
            scopes.append(.legacyLedger)
        }
        return scopes
    }

    @ViewBuilder
    private var forceClearConfirmationSheet: some View {
        let targets = forceClearTargets(for: forceClearScope)
        let readyCount = targets.filter { $0.parseStatus != "parse_failed" && $0.parseStatus != "needs_password" }.count
        let lockedCount = targets.filter { $0.parseStatus == "needs_password" }.count
        let failedCount = targets.filter { $0.parseStatus == "parse_failed" }.count
        let legacyCount = targets.filter { $0.sourceType == "legacy_ledger" }.count

        NavigationStack {
            Form {
                Section("清除范围") {
                    Picker("清除范围", selection: $forceClearScope) {
                        ForEach(availableForceClearScopes) { scope in
                            Text("\(scope.label) (\(forceClearTargets(for: scope).count))")
                                .tag(scope)
                        }
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                }

                Section("待清除明细") {
                    Text("即将强制清除 \(targets.count) 条草稿")
                        .font(.subheadline.bold())
                    Text("含 \(readyCount) 条待确认、\(lockedCount) 条待解锁、\(failedCount) 条解析失败" +
                         (legacyCount > 0 ? "（其中 \(legacyCount) 条来自历史账本迁入）" : ""))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    Text("此操作仅丢弃草稿箱中的待处理记录，不会删除已确认入账的正式账单，清理后无法恢复。")
                        .font(.footnote)
                        .foregroundStyle(WCColors.dangerInk)
                }

                Section {
                    Button(role: .destructive) {
                        let scope = forceClearScope
                        showingForceClearSheet = false
                        Task { await performForceClear(scope) }
                    } label: {
                        HStack {
                            Spacer()
                            Text("确认强制清除 (\(targets.count))")
                                .bold()
                            Spacer()
                        }
                    }
                    .disabled(isBatchWorking || targets.isEmpty)
                    .accessibilityIdentifier("drafts.confirmForceClear")
                }
            }
            .navigationTitle("强制清除草稿")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        showingForceClearSheet = false
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func performForceClear(_ scope: ForceClearScope) async {
        isBatchWorking = true
        actionError = nil
        batchFeedback = nil
        do {
            let res = try await appState.forceClearBillDrafts(scope: scope.rawValue)
            batchFeedback = res.clearedCount > 0
                ? "已强制清除 \(res.clearedCount) 条草稿"
                : "没有需要强制清除的草稿"
            selectedDraftIds.removeAll()
            isSelecting = false
        } catch {
            actionError = "强制清除失败：\(error.localizedDescription)"
        }
        isBatchWorking = false
    }
}
