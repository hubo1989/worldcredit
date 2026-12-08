import SwiftUI
import WorldCreditCore

struct LedgerDeepLinkTarget: Hashable, Identifiable {
    let accountId: String
    let action: String?
    var id: String { "\(accountId):\(action ?? "")" }
}

struct OpportunityLedgerView: View {
    @Environment(AppState.self) private var appState
    @Binding var deepLinkedAccountId: String?
    @Binding var deepLinkedAction: String?

    @State private var searchText: String = ""
    @State private var selectedHolderId: String?
    @State private var selectedCardId: String?
    @State private var selectedStatus: OpportunityAvailabilityStatus?

    @State private var items: [OpportunityLedgerItem] = []
    @State private var statusCounts: [String: Int] = [:]

    @State private var usageTarget: OpportunityLedgerItem?
    @State private var claimTarget: OpportunityLedgerItem?
    @State private var bookingTarget: OpportunityLedgerItem?
    @State private var accountSetupPresented: Bool = false
    @State private var navigatedAccountRoute: LedgerDeepLinkTarget?
    @State private var actionError: String?

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                if let err = actionError {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(WCColors.dangerInk)
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(WCColors.dangerInk)
                        Spacer()
                    }
                    .padding(12)
                    .background(WCColors.dangerSoft, in: RoundedRectangle(cornerRadius: 12))
                }

                filterHeader

                if items.isEmpty {
                    ContentUnavailableView {
                        Label("暂无匹配权益", systemImage: "gift")
                    } description: {
                        Text(searchText.isEmpty && selectedStatus == nil ? "同步完成后可查看卡片对应的全部权益配额，也可点击右上角「+」新建权益账户。" : "可放宽筛选条件或清空搜索关键词。")
                    } actions: {
                        Button("新建权益账户") {
                            accountSetupPresented = true
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    .padding(.vertical, 32)
                } else {
                    LazyVStack(spacing: 10) {
                        ForEach(items) { item in
                            NavigationLink(value: item.account.id) {
                                ledgerRowCard(item)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("benefits.ledger.row.\(item.account.id)")
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 28)
            .wcReadableContainer()
        }
        .searchable(text: $searchText, prompt: "搜索权益名称")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    accountSetupPresented = true
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("新建权益账户")
                .accessibilityIdentifier("benefits.ledger.addAccount")
            }
        }
        .refreshable {
            _ = await appState.sync()
            await reloadFiltered()
        }
        .task {
            await reloadFiltered()
            consumeDeepLink()
        }
        .onChange(of: deepLinkedAccountId) { _, _ in
            consumeDeepLink()
        }
        .onChange(of: searchText) { _, _ in Task { await reloadFiltered() } }
        .onChange(of: selectedHolderId) { _, _ in
            selectedCardId = nil
            Task { await reloadFiltered() }
        }
        .onChange(of: selectedCardId) { _, _ in Task { await reloadFiltered() } }
        .onChange(of: selectedStatus) { _, _ in Task { await reloadFiltered() } }
        .onChange(of: appState.opportunityLedger) { _, _ in Task { await reloadFiltered() } }
        .navigationDestination(item: $navigatedAccountRoute) { target in
            OpportunityDetailView(accountId: target.accountId, initialAction: target.action)
        }
        .sheet(item: $usageTarget) { item in
            OpportunityUsageEditorSheet(item: item, editingUsage: nil) {
                await reloadFiltered()
            }
        }
        .sheet(item: $claimTarget) { item in
            OpportunityClaimSheet(item: item) {
                await reloadFiltered()
            }
        }
        .sheet(item: $bookingTarget) { item in
            OpportunityBookingSheet(item: item) {
                await reloadFiltered()
            }
        }
        .sheet(isPresented: $accountSetupPresented) {
            OpportunityAccountSetupSheet {
                await reloadFiltered()
            }
        }
    }

    private func consumeDeepLink() {
        guard let targetId = deepLinkedAccountId, !targetId.isEmpty else { return }
        let action = deepLinkedAction
        deepLinkedAccountId = nil
        deepLinkedAction = nil
        navigatedAccountRoute = LedgerDeepLinkTarget(accountId: targetId, action: action)
    }

    private func reloadFiltered() async {
        do {
            let result = try await appState.opportunityQueryService.fetchLedger(
                userId: appState.currentUser?.id,
                holderId: selectedHolderId,
                cardId: selectedCardId,
                status: selectedStatus,
                query: searchText
            )
            items = result.items
            statusCounts = result.counts
        } catch {
            items = appState.opportunityLedger
            statusCounts = appState.opportunityLedgerCounts
        }
    }

    // MARK: - Filters

    private var scopeSummaryLabel: String {
        if let cardId = selectedCardId,
           let card = appState.cards.first(where: { $0.id == cardId }) {
            return card.displayName
        }
        if let holderId = selectedHolderId,
           let holder = appState.dashboardHolders.first(where: { $0.id == holderId }) {
            return holder.name
        }
        return "全部人/卡"
    }

    private var filterHeader: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Menu {
                    Section("按持卡人") {
                        Button {
                            selectedHolderId = nil
                            selectedCardId = nil
                        } label: {
                            Label("全部持卡人", systemImage: selectedHolderId == nil ? "checkmark" : "person.2")
                        }
                        ForEach(appState.dashboardHolders) { holder in
                            Button {
                                selectedHolderId = holder.id
                                selectedCardId = nil
                            } label: {
                                Label(holder.name, systemImage: selectedHolderId == holder.id ? "checkmark" : "person")
                            }
                        }
                    }

                    let scopedCards = appState.cards.filter { card in
                        selectedHolderId == nil || card.card.holderId == selectedHolderId
                    }
                    if !scopedCards.isEmpty {
                        Section("按卡片") {
                            Button {
                                selectedCardId = nil
                            } label: {
                                Label("全部卡片", systemImage: selectedCardId == nil ? "checkmark" : "creditcard")
                            }
                            ForEach(scopedCards) { cardItem in
                                let tail = cardItem.last4.isEmpty ? "" : " (\(cardItem.last4))"
                                Button {
                                    selectedCardId = cardItem.id
                                } label: {
                                    Label("\(cardItem.displayName)\(tail)", systemImage: selectedCardId == cardItem.id ? "checkmark" : "creditcard")
                                }
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "line.3.horizontal.decrease")
                            .font(.caption2.bold())
                        Text(scopeSummaryLabel)
                            .font(.caption.bold())
                    }
                    .padding(.horizontal, 12)
                    .frame(minHeight: 38)
                    .background(
                        (selectedHolderId != nil || selectedCardId != nil) ? WCColors.primaryAccent : WCColors.surface,
                        in: Capsule()
                    )
                    .foregroundStyle((selectedHolderId != nil || selectedCardId != nil) ? Color.white : WCColors.textPrimary)
                }

                filterChip("全部 \(totalStatusCount)", selected: selectedStatus == nil) {
                    selectedStatus = nil
                }
                ForEach(OpportunityAvailabilityStatus.allCases.sorted(by: { $0.sortRank < $1.sortRank })) { status in
                    let c = statusCounts[status.rawValue] ?? 0
                    filterChip("\(status.label) \(c)", selected: selectedStatus == status) {
                        selectedStatus = (selectedStatus == status) ? nil : status
                    }
                }
            }
        }
    }

    private var totalStatusCount: Int {
        statusCounts.values.reduce(0, +)
    }

    private func filterChip(_ title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            HapticManager.selection()
            action()
        } label: {
            Text(title)
                .font(.caption.bold())
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(
                    selected ? WCColors.primaryAccent : WCColors.surface,
                    in: Capsule()
                )
                .foregroundStyle(selected ? Color.white : WCColors.textPrimary)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // MARK: - Row Card

    private func ledgerRowCard(_ item: OpportunityLedgerItem) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        statusPill(item.availability.status)
                        if let bank = item.bankName, !bank.isEmpty {
                            Text(bank)
                                .font(.caption2.bold())
                                .foregroundStyle(.secondary)
                        }
                        if !item.sharedText.isEmpty {
                            Text(item.sharedText)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    Text(item.rules.title)
                        .font(.headline)
                        .foregroundStyle(.primary)
                        .multilineTextAlignment(.leading)

                    let kindLabel = item.definition.kind == "benefit" ? "权益" : (item.definition.kind == "promo" ? "优惠" : "私人奖励")
                    Text("\(kindLabel) · \(item.holderName) · \(item.deadlineLabel)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Spacer()

                Button {
                    HapticManager.selection()
                    Task {
                        do {
                            try await appState.toggleOpportunityFollowed(item)
                        } catch {
                            actionError = error.localizedDescription
                        }
                    }
                } label: {
                    Image(systemName: item.followed ? "star.fill" : "star")
                        .font(.subheadline)
                        .foregroundStyle(item.followed ? WCColors.warningInk : WCColors.textSecondary)
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.followed ? "取消关注" : "关注权益")
            }

            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.balanceMain)
                        .font(.subheadline.bold())
                        .foregroundStyle(.primary)
                    if !item.balanceSub.isEmpty {
                        Text(item.balanceSub)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    if let hint = item.reviewHint {
                        Text(hint)
                            .font(.caption2.bold())
                            .foregroundStyle(WCColors.warningInk)
                    }
                }

                Spacer()

                if item.availability.action == .recordUsage {
                    Button("记录使用") {
                        HapticManager.impactLight()
                        usageTarget = item
                    }
                    .font(.caption.bold())
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .accessibilityIdentifier("benefits.row.recordUsage.\(item.account.id)")
                } else if item.availability.action == .recordClaim {
                    Button("记录已领取") {
                        HapticManager.impactLight()
                        claimTarget = item
                    }
                    .font(.caption.bold())
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .accessibilityIdentifier("benefits.row.recordClaim.\(item.account.id)")
                } else if item.availability.action == .fixData {
                    Button("去核对") {
                        navigatedAccountRoute = LedgerDeepLinkTarget(accountId: item.account.id, action: nil)
                    }
                    .font(.caption.bold())
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            Text(item.availability.reason)
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .padding(14)
        .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
    }

    private func statusPill(_ status: OpportunityAvailabilityStatus) -> some View {
        let style: (fg: Color, bg: Color) = switch status {
        case .availableToday: (WCColors.successInk, WCColors.successSoft)
        case .expiringSoon: (WCColors.warningInk, WCColors.warningSoft)
        case .claimable: (WCColors.primaryAccent, WCColors.primaryAccent.opacity(0.14))
        case .needsConfirmation: (WCColors.warningInk, WCColors.warningSoft)
        case .exhausted, .notStarted, .expired: (WCColors.textSecondary, WCColors.subtle)
        }
        return Text(status.label)
            .font(.caption2.bold())
            .foregroundStyle(style.fg)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(style.bg, in: Capsule())
    }
}
