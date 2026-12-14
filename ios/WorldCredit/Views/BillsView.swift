import SwiftUI
import WorldCreditCore

/// 渲染路径共享的 DateFormatter（DateFormatter 创建成本高，body 内不新建；
/// 统一 Asia/Shanghai 业务时区，日期口径与 diffInCalendarDays 一致）
enum BillsFormatters {
    static let mmdd: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "MM/dd"
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current
        return f
    }()

    static let yyyymmdd: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current
        return f
    }()

    static let mmddCn: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "MM月dd日"
        f.locale = Locale(identifier: "zh_CN")
        f.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current
        return f
    }()
}

struct BillsView: View {
    @Environment(AppState.self) private var appState

    @State private var navigationPath = NavigationPath()
    @State private var payingItem: BillDisplayItem?
    @State private var viewingHistoryItem: BillDisplayItem?
    @State private var adjustingItem: BillDisplayItem?
    @State private var editingBillItem: BillDisplayItem?
    @State private var creatingBill: Bool = false
    @State private var supplementTarget: SupplementBillTargetItem?
    @State private var zeroBillConfirmTarget: MissingStatementDetectionItem?
    @State private var isSubmittingZeroBill: Bool = false
    @State private var zeroBillError: String?
    @State private var showingSmartImport: Bool = false
    @State private var smartImportInitialCardId: String?
    @State private var deepLinkedDraftItem: DeepLinkedDraftItem?
    @State private var editingPayable: PayableItem?
    @State private var creatingPayable = false
    @State private var payingPayable: PayableItem?
    @State private var payablePayAmount = ""
    @State private var showPayAllConfirm = false
    @State private var isPayingAll = false
    @State private var payAllError: String?
    @State private var selectedCardForEdit: CardDisplayItem?
    @State private var hapticImpactTrigger: Int = 0
    @State private var hapticSuccessTrigger: Int = 0

    // 单维度筛选（持卡人与银行互斥）
    @State private var holderFilterId: String?
    @State private var bankFilterName: String?
    @State private var isFilterDrawerPresented: Bool = false
    @State private var payablePayError: String?

    private var presentation: BillsPresentation {
        appState.billsPresentation(holderId: holderFilterId, bankName: bankFilterName)
    }

    private var overdueItems: [BillDisplayItem] { presentation.overdueBills }
    private var convertedSummary: BillsAmountSummary { presentation.convertedSummary }
    private var convertedTotalAmount: Double { convertedSummary.totalAmount }
    private var overdueConvertedSummary: BillsAmountSummary { presentation.overdueSummary }
    private var overdueTotalAmount: Double { overdueConvertedSummary.totalAmount }
    private var dueSoonConvertedSummary: BillsAmountSummary { presentation.dueSoonSummary }
    private var dueSoonTotalAmount: Double { dueSoonConvertedSummary.totalAmount }
    private var cnyUnpaidTotal: Double { presentation.currencyTotals["CNY", default: 0] }
    private var hkdUnpaidTotal: Double { presentation.currencyTotals["HKD", default: 0] }
    private var usdUnpaidTotal: Double { presentation.currencyTotals["USD", default: 0] }

    private var overdueTotalLabel: String {
        let total = BillsGrouping.total(
            of: BillsGrouping.groups(from: overdueItems),
            rates: appState.dashboardRates,
            displayCurrency: appState.dashboardCurrency
        )
        var label = DashboardMoney.format(total.amount, currency: appState.dashboardCurrency)
        if !total.unconvertedCurrencies.isEmpty {
            label += "（\(total.unconvertedCurrencies.joined(separator: "、")) 未折算）"
        }
        return label
    }

    private var holderOptions: [(id: String, name: String)] {
        var seen = Set<String>()
        var options: [(id: String, name: String)] = []
        for card in appState.cards {
            let holderId = card.card.holderId
            guard !holderId.isEmpty, seen.insert(holderId).inserted else { continue }
            options.append((holderId, card.holderName))
        }
        // 固定支出也可以归属到没有信用卡的持卡人：筛选标签必须覆盖这些归属
        for payable in appState.payables {
            guard let holderId = payable.holderId, !holderId.isEmpty,
                  seen.insert(holderId).inserted else { continue }
            let name = appState.dashboardHolders.first(where: { $0.id == holderId })?.name
                ?? "未知持卡人"
            options.append((holderId, name))
        }
        return options
    }

    private func payableHolderName(_ payable: PayableItem) -> String? {
        guard let holderId = payable.holderId, !holderId.isEmpty else { return nil }
        return appState.dashboardHolders.first(where: { $0.id == holderId })?.name
            ?? appState.cards.first(where: { $0.card.holderId == holderId })?.holderName
    }

    private var bankOptions: [String] {
        var seen = Set<String>()
        var names: [String] = []
        for card in appState.cards where !card.bankName.isEmpty {
            if seen.insert(card.bankName).inserted { names.append(card.bankName) }
        }
        for payable in appState.payables {
            guard let bank = payable.bankName, !bank.isEmpty else { continue }
            if seen.insert(bank).inserted { names.append(bank) }
        }
        return names.sorted()
    }

    private var filterSummary: String {
        var parts: [String] = []
        if appState.selectedEntityFilter != .all {
            parts.append(appState.selectedEntityFilter.rawValue)
        }
        if !appState.selectedStatusFilters.isEmpty {
            let order: [BillStatusFilter] = [.unpaid, .overdue, .missingStatement, .unissued, .paid]
            parts.append(
                order.filter { appState.selectedStatusFilters.contains($0) }
                    .map(\.rawValue).joined(separator: "+")
            )
        }
        if let holderFilterId {
            parts.append(holderOptions.first(where: { $0.id == holderFilterId })?.name ?? "持卡人")
        }
        if let bankFilterName {
            parts.append(
                bankFilterName == BillsPresentationFilter.noBankValue ? "非银行" : bankFilterName)
        }
        return parts.isEmpty ? "筛选" : parts.joined(separator: " · ")
    }

    var body: some View {
        NavigationStack(path: $navigationPath) {
            ZStack {
                WCColors.canvas
                    .ignoresSafeArea()

                ScrollViewReader { scrollProxy in
                    ScrollView {
                        VStack(spacing: 14) {
                            sortTabs
                                .padding(.horizontal, 16)
                                .padding(.top, 4)

                            if appState.billsSortMode == .nearestDue {
                                heroSummary
                                    .padding(.horizontal, 16)
                            }

                            overdueBanner

                            missingStatementBanner(scrollProxy: scrollProxy)

                            draftsBanner
                            if let error = appState.payablesError {
                                HStack(spacing: 8) {
                                    Image(systemName: "wifi.exclamationmark")
                                        .foregroundStyle(WCColors.warningInk)
                                    Text("固定支出同步异常：\(error)")
                                        .font(.caption)
                                        .foregroundStyle(WCColors.textSecondary)
                                    Spacer()
                                    Button("重试") {
                                        Task { await appState.refreshPayables() }
                                    }
                                    .font(.caption.bold())
                                    .foregroundStyle(WCColors.primaryAccent)
                                }
                                .padding(10)
                                .background(WCColors.warningSoft, in: RoundedRectangle(cornerRadius: 8))
                                .padding(.horizontal, 16)
                            }

                            if appState.billsSortMode == .nearestDue {
                                listHeading
                                    .padding(.horizontal, 16)

                                cardsListView
                                    .padding(.horizontal, 16)
                            } else {
                                interestExplanationHeader
                                    .padding(.horizontal, 16)

                                interestCardsList
                                    .padding(.horizontal, 16)

                                interestDisclaimer
                                    .padding(.horizontal, 16)
                                    .padding(.top, 4)
                            }
                        }
                        .padding(.bottom, 32)
                        .wcReadableContainer()
                    }
                    .refreshable {
                        await appState.sync()
                        await appState.refreshPayables()
                        await appState.refreshDashboardRemote()
                        await appState.refreshBillDrafts(silent: true)
                    }
                }
            }
            .sheet(isPresented: $isFilterDrawerPresented) {
                BillsFilterDrawerView(
                    isPresented: $isFilterDrawerPresented,
                    currentEntity: appState.selectedEntityFilter,
                    currentStatuses: appState.selectedStatusFilters,
                    currentHolderId: holderFilterId,
                    currentBankName: bankFilterName,
                    holderOptions: holderOptions,
                    bankOptions: bankOptions
                ) { newEntity, newStatuses, newHolderId, newBankName in
                    appState.selectedEntityFilter = newEntity
                    appState.selectedStatusFilters = newStatuses
                    holderFilterId = newHolderId
                    bankFilterName = newBankName
                }
                .presentationDetents([.large, .medium])
                .presentationDragIndicator(.visible)
            }
            .navigationTitle("账单")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        openFilterDrawerWithAnimation()
                    } label: {
                        Image(systemName: hasActiveFilters
                            ? "line.3.horizontal.decrease.circle.fill"
                            : "line.3.horizontal.decrease.circle")
                    }
                    .tint(hasActiveFilters ? WCColors.primaryAccent : nil)
                    .accessibilityLabel(hasActiveFilters ? "筛选：\(filterSummary)" : "筛选账单")
                    .accessibilityIdentifier("bills.holderBankFilter")

                    if appState.billsSortMode == .nearestDue {
                        Menu {
                            Button {
                                hapticImpactTrigger += 1
                                creatingBill = true
                            } label: {
                                Label("录入账单", systemImage: "square.and.pencil")
                            }
                            .accessibilityIdentifier("bills.addBill")

                            Button {
                                hapticImpactTrigger += 1
                                showingSmartImport = true
                            } label: {
                                Label("智能导入账单", systemImage: "doc.viewfinder")
                            }
                            .accessibilityIdentifier("bills.smartImport")

                            Button {
                                hapticImpactTrigger += 1
                                creatingPayable = true
                            } label: {
                                Label("添加固定支出", systemImage: "plus.circle")
                            }
                            .accessibilityIdentifier("bills.addPayable")
                        } label: {
                            Image(systemName: "plus")
                        }
                        .accessibilityLabel("新增账单或导入")
                        .accessibilityIdentifier("bills.addMenu")
                    }
                }
            }
            .sheet(isPresented: $showingSmartImport, onDismiss: {
                smartImportInitialCardId = nil
            }) {
                BillSmartImportSheet(initialCardId: smartImportInitialCardId)
            }
            .sheet(item: $deepLinkedDraftItem) { item in
                NavigationStack {
                    DraftConfirmView(draftId: item.id)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("关闭") { deepLinkedDraftItem = nil }
                            }
                        }
                }
            }
            .animation(UITestConfiguration.isEnabled ? nil : .spring(response: 0.35, dampingFraction: 0.78), value: isFilterDrawerPresented)
            .navigationDestination(for: BillDetailRoute.self) { route in
                BillDetailView(item: route.item)
            }
            .navigationDestination(for: CardDetailRoute.self) { route in
                CardDetailView(cardId: route.cardId)
            }
            .navigationDestination(for: DraftsInboxRoute.self) { _ in
                DraftsInboxView()
            }
            .sheet(isPresented: $creatingBill) {
                BillCreateSheetView(onSwitchToSmartImport: { cardId in
                    smartImportInitialCardId = cardId.isEmpty ? nil : cardId
                    showingSmartImport = true
                })
            }
            .sheet(item: $supplementTarget) { target in
                BillCreateSheetView(
                    initialCardId: target.cardId,
                    initialBillMonth: target.billMonth,
                    isSupplementMode: true,
                    onSwitchToSmartImport: { cardId in
                        smartImportInitialCardId = cardId.isEmpty ? nil : cardId
                        showingSmartImport = true
                    }
                )
            }
            .confirmationDialog(
                "确认记为 0 元零账单？",
                isPresented: Binding(
                    get: { zeroBillConfirmTarget != nil },
                    set: { if !$0 && !isSubmittingZeroBill { zeroBillConfirmTarget = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("确认 0 元账单") {
                    if let target = zeroBillConfirmTarget {
                        Task { await confirmZeroBill(target) }
                    }
                }
                .disabled(isSubmittingZeroBill)
                Button("取消", role: .cancel) {
                    zeroBillConfirmTarget = nil
                }
            } message: {
                if let target = zeroBillConfirmTarget {
                    Text("将 \(target.subject) \(target.missingBillMonth) 期记为 0 元已结清并消除超期提醒。")
                }
            }
            .alert("确认 0 元账单失败", isPresented: Binding(
                get: { zeroBillError != nil },
                set: { if !$0 { zeroBillError = nil } }
            )) {
                Button("知道了", role: .cancel) { zeroBillError = nil }
            } message: {
                if let zeroBillError {
                    Text(zeroBillError)
                }
            }
            .onAppear { consumeDraftRoutes() }
            .onChange(of: appState.pendingOpenDraftsInbox) { _, _ in consumeDraftRoutes() }
            .onChange(of: appState.pendingDraftIdToConfirm) { _, _ in consumeDraftRoutes() }
            .onChange(of: appState.pendingSupplementCardId) { _, _ in consumeDraftRoutes() }
            .sheet(item: $editingBillItem) { item in
                BillEditSheetView(item: item)
            }
            .sheet(item: $selectedCardForEdit) { card in
                CardEditSheetView(card: card) { input in
                    try await appState.updateCard(cardId: card.id, input: input)
                    await appState.reloadData()
                }
            }
            .sheet(item: $payingItem) { item in
                RecordPaymentView(
                    item: item,
                    onPay: { amount, date, channel, note in
                        try await appState.recordPayment(
                            billId: item.bill.id,
                            amount: amount,
                            paidAt: date,
                            channel: channel,
                            note: note
                        )
                        await appState.reloadData()
                    },
                    onPayWithFx: { amount, date, channel, note, settledCur, settledAmt, lockedRate in
                        try await appState.recordPayment(
                            billId: item.bill.id,
                            amount: amount,
                            paidAt: date,
                            channel: channel,
                            note: note,
                            settledCurrency: settledCur,
                            settledAmount: settledAmt,
                            lockedFxRate: lockedRate
                        )
                        await appState.reloadData()
                    }
                )
            }
            .sheet(item: $viewingHistoryItem) { item in
                PaymentHistoryView(item: item) {
                    payingItem = item
                }
            }
            .sheet(isPresented: $creatingPayable) {
                PayableFormView(existing: nil)
            }
            .sheet(item: $editingPayable) { payable in
                PayableFormView(existing: payable)
            }
            .sheet(item: $adjustingItem) { item in
                BillAmountOverrideSheetView(item: item) { newAmount in
                    try await appState.setBillAmountOverride(billId: item.bill.id, amount: newAmount)
                }
            }
            .confirmationDialog(
                "一键结清 \(overdueItems.count) 笔逾期信用卡账单？",
                isPresented: $showPayAllConfirm,
                titleVisibility: .visible
            ) {
                Button("一键结清", role: .destructive) {
                    Task { await payAllOverdue() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                // 口径说明：hero 区逾期标签含固定支出，此处一键结清仅覆盖信用卡账单；
                // 固定支出请在固定支出条目上单独登记还款。
                Text("按原币种全额结清信用卡逾期账单，待还合计 \(overdueTotalLabel)。固定支出请单独登记。")
            }
            .alert("登记固定支出还款", isPresented: Binding(
                get: { payingPayable != nil },
                set: { if !$0 { payingPayable = nil } }
            )) {
                TextField("金额", text: $payablePayAmount)
                    .keyboardType(.decimalPad)
                Button("登记") {
                    if let payable = payingPayable,
                       let amount = Double(payablePayAmount), amount > 0 {
                        Task {
                            do {
                                try await appState.payPayable(payable, amount: amount)
                                hapticSuccessTrigger += 1
                            } catch {
                                payablePayError = error.localizedDescription
                            }
                        }
                    }
                    payingPayable = nil
                }
                Button("取消", role: .cancel) { payingPayable = nil }
            } message: {
                if let payable = payingPayable {
                    Text("\(payable.name) · 本期应付 \(payable.currency) \(payable.amount, format: .number.precision(.fractionLength(2)))")
                }
            }
            .alert("固定支出还款失败", isPresented: Binding(
                get: { payablePayError != nil },
                set: { if !$0 { payablePayError = nil } }
            )) {
                Button("知道了", role: .cancel) { payablePayError = nil }
            } message: {
                if let payablePayError {
                    Text(payablePayError)
                }
            }
            .sensoryFeedback(.selection, trigger: appState.billsSortMode)
            .sensoryFeedback(.impact(weight: .medium), trigger: hapticImpactTrigger)
            .sensoryFeedback(.success, trigger: hapticSuccessTrigger)
        }
    }

    private var hasActiveFilters: Bool {
        holderFilterId != nil
            || bankFilterName != nil
            || appState.selectedEntityFilter != .all
            || !appState.selectedStatusFilters.isEmpty
    }

    // MARK: - Hero Summary
    private var heroSummary: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("待还汇总")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(WCColors.textSecondary)
                Spacer()
                Text("折算基准 · 人民币 (CNY)")
                    .font(.caption2)
                    .foregroundStyle(WCColors.textSecondary)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text("折算人民币总额")
                    .font(.caption2)
                    .foregroundStyle(WCColors.textSecondary)
                Text(DashboardMoney.format(convertedTotalAmount, currency: "CNY"))
                    .font(.largeTitle.bold().monospacedDigit())
                    .foregroundStyle(WCColors.textPrimary)
                    .wcPrivacyBlur(appState.dashboardPrivacy)
                    .accessibilityIdentifier("bills.total")
                if convertedSummary.hasUnconverted {
                    Text("（另有 \(convertedSummary.unconvertedCurrencies.joined(separator: "、")) 币种暂无汇率未折算）")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                }
            }

            Divider()
                .background(WCColors.border)

            // 三大币种待还：人民币、港币、美元
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("人民币 (CNY)")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                    Text(DashboardMoney.format(cnyUnpaidTotal, currency: "CNY"))
                        .font(.subheadline.bold().monospacedDigit())
                        .foregroundStyle(WCColors.textPrimary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .wcPrivacyBlur(appState.dashboardPrivacy)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 3) {
                    Text("港币 (HKD)")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                    Text(DashboardMoney.format(hkdUnpaidTotal, currency: "HKD"))
                        .font(.subheadline.bold().monospacedDigit())
                        .foregroundStyle(WCColors.textPrimary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .wcPrivacyBlur(appState.dashboardPrivacy)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 3) {
                    Text("美元 (USD)")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                    Text(DashboardMoney.format(usdUnpaidTotal, currency: "USD"))
                        .font(.subheadline.bold().monospacedDigit())
                        .foregroundStyle(WCColors.textPrimary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .wcPrivacyBlur(appState.dashboardPrivacy)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if overdueTotalAmount > 0.01 || dueSoonTotalAmount > 0.01 || overdueConvertedSummary.hasUnconverted {
                HStack(spacing: 8) {
                    if overdueTotalAmount > 0.01 || overdueConvertedSummary.hasUnconverted {
                        HStack(spacing: 4) {
                            Image(systemName: "exclamationmark.circle.fill")
                                .font(.caption2)
                            Text("逾期折算 \(DashboardMoney.format(overdueTotalAmount, currency: "CNY"))\(overdueConvertedSummary.hasUnconverted ? " *" : "")")
                                .font(.caption.bold())
                                .wcPrivacyBlur(appState.dashboardPrivacy, radius: 4)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(WCColors.dangerSoft, in: Capsule())
                        .foregroundStyle(WCColors.dangerInk)
                    }

                    if dueSoonTotalAmount > 0.01 || dueSoonConvertedSummary.hasUnconverted {
                        HStack(spacing: 4) {
                            Image(systemName: "clock.fill")
                                .font(.caption2)
                            Text("3天内折算 \(DashboardMoney.format(dueSoonTotalAmount, currency: "CNY"))\(dueSoonConvertedSummary.hasUnconverted ? " *" : "")")
                                .font(.caption.bold())
                                .wcPrivacyBlur(appState.dashboardPrivacy, radius: 4)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(WCColors.warningSoft, in: Capsule())
                        .foregroundStyle(WCColors.warningInk)
                    }

                    Spacer()
                }
            }
        }
        .padding(16)
        .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .stroke(WCColors.border, lineWidth: 1)
        )
    }

    // MARK: - Sort Tabs
    private var sortTabs: some View {
        BillsSortTabs(selection: Binding(
            get: { appState.billsSortMode },
            set: { appState.billsSortMode = $0 }
        ))
    }

    // MARK: - Drafts Banner
    @ViewBuilder
    private var draftsBanner: some View {
        if !appState.billDrafts.isEmpty && appState.billsSortMode == .nearestDue {
            Button {
                navigationPath.append(DraftsInboxRoute())
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "tray.full.fill")
                        .foregroundStyle(WCColors.primaryAccent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("待确认账单草稿 (\(appState.billDrafts.count))")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(WCColors.textPrimary)
                        Text("点击核对归属卡片并一键确认入账")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.bold())
                        .foregroundStyle(WCColors.textSecondary)
                }
                .padding(12)
                .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(WCColors.primaryAccent.opacity(0.4), lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .accessibilityIdentifier("bills.draftsBanner")
        }
    }

    private func consumeDraftRoutes() {
        if let draftId = appState.pendingDraftIdToConfirm {
            appState.pendingDraftIdToConfirm = nil
            deepLinkedDraftItem = DeepLinkedDraftItem(id: draftId)
        } else if appState.pendingOpenDraftsInbox {
            appState.pendingOpenDraftsInbox = false
            navigationPath.append(DraftsInboxRoute())
        } else if let cardId = appState.pendingSupplementCardId {
            let billMonth = appState.pendingSupplementBillMonth
            appState.pendingSupplementCardId = nil
            appState.pendingSupplementBillMonth = nil

            let resolvedCardId: String? = {
                if appState.cards.contains(where: { $0.id == cardId }) { return cardId }
                if let group = appState.creditAccountGroups.first(where: { group in
                    group.cards.contains(where: { $0.id == cardId })
                }) {
                    return group.account.primaryCardId ?? group.cards.first?.id
                }
                return nil
            }()
            guard let resolvedCardId else { return }

            if let billMonth,
               let existing = appState.allBills.first(where: { item in
                   guard item.bill.billMonth == billMonth else { return false }
                   if item.card.id == resolvedCardId || item.card.id == cardId { return true }
                   if let accId = appState.cards.first(where: { $0.id == resolvedCardId })?.card.accountId,
                      !accId.isEmpty,
                      item.bill.accountId == accId || item.card.accountId == accId {
                       return true
                   }
                   return false
               }) {
                navigationPath.append(BillDetailRoute(item: existing))
            } else {
                supplementTarget = SupplementBillTargetItem(cardId: resolvedCardId, billMonth: billMonth)
            }
        }
    }

    // MARK: - Missing Statement Banner
    @ViewBuilder
    private func missingStatementBanner(scrollProxy: ScrollViewProxy) -> some View {
        let missingItems = presentation.detectedMissingStatements
        let isMissingOnly = appState.selectedStatusFilters == [.missingStatement]
        if !missingItems.isEmpty && appState.billsSortMode == .nearestDue {
            let maxDays = missingItems.map(\.daysPast).max() ?? 0
            HStack(spacing: 10) {
                Image(systemName: "doc.badge.clock")
                    .foregroundStyle(WCColors.warningInk)
                VStack(alignment: .leading, spacing: 2) {
                    Text("有 \(missingItems.count) 张卡（账户）已过账单日仍未获得账单")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(WCColors.warningInk)
                    if missingItems.count == 1, let first = missingItems.first {
                        Text("\(first.subject) · \(first.missingBillMonth) 期已过 \(first.daysPast) 天")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                    } else {
                        Text("最长已过 \(maxDays) 天，建议及时补录或确认 0 元账单")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                    }
                }
                Spacer(minLength: 8)
                if missingItems.count == 1, let first = missingItems.first {
                    Button("立即补录") {
                        supplementTarget = SupplementBillTargetItem(
                            cardId: first.anchorCardId,
                            billMonth: first.missingBillMonth
                        )
                    }
                    .font(.caption.bold())
                    .foregroundStyle(Color.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(WCColors.warningInk, in: RoundedRectangle(cornerRadius: 6))
                    .accessibilityIdentifier("bills.missingBanner.supplement")
                } else if isMissingOnly {
                    Button("显示全部") {
                        hapticImpactTrigger += 1
                        appState.selectedEntityFilter = .all
                        appState.selectedStatusFilters = []
                    }
                    .font(.caption.bold())
                    .foregroundStyle(WCColors.warningInk)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 6))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(WCColors.warningInk.opacity(0.4), lineWidth: 1)
                    )
                    .accessibilityIdentifier("bills.missingBanner.showAll")
                } else {
                    Button("查看全部") {
                        hapticImpactTrigger += 1
                        appState.selectedEntityFilter = .cards
                        appState.selectedStatusFilters = [.missingStatement]
                        DispatchQueue.main.async {
                            withAnimation(.easeInOut(duration: 0.25)) {
                                scrollProxy.scrollTo("bills.missingSection", anchor: .top)
                            }
                        }
                    }
                    .font(.caption.bold())
                    .foregroundStyle(Color.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(WCColors.warningInk, in: RoundedRectangle(cornerRadius: 6))
                    .accessibilityIdentifier("bills.missingBanner.viewAll")
                }
            }
            .padding(12)
            .background(WCColors.warningSoft, in: RoundedRectangle(cornerRadius: 12))
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .stroke(WCColors.warningInk.opacity(0.3), lineWidth: 1)
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
        }
    }

    private func confirmZeroBill(_ item: MissingStatementDetectionItem) async {
        isSubmittingZeroBill = true
        defer {
            isSubmittingZeroBill = false
            zeroBillConfirmTarget = nil
        }
        do {
            _ = try await appState.supplementMissingBill(
                input: ApiClient.SupplementMissingBillInput(
                    cardId: item.anchorCardId,
                    billMonth: item.missingBillMonth,
                    billAmount: 0,
                    minPayment: 0,
                    dueDate: item.suggestedDueDate,
                    statementDate: item.expectedStatementDate,
                    pinDueDate: false,
                    pinStatementDate: false,
                    pinMinPayment: false,
                    markAsPaid: false
                )
            )
            hapticSuccessTrigger += 1
        } catch {
            zeroBillError = error.localizedDescription
        }
    }

    // MARK: - Overdue Banner
    @ViewBuilder
    private var overdueBanner: some View {
        if !overdueItems.isEmpty && appState.billsSortMode == .nearestDue {
            VStack(spacing: 4) {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(WCColors.dangerInk)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("存在 \(overdueItems.count) 笔逾期账单未结清")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(WCColors.textPrimary)
                        Text("待还合计 \(overdueTotalLabel)")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                            .wcPrivacyBlur(appState.dashboardPrivacy, radius: 4)
                    }
                    Spacer(minLength: 8)
                    Button("一键还清") {
                        showPayAllConfirm = true
                    }
                    .font(.caption.bold())
                    .foregroundStyle(Color.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(WCColors.dangerInk, in: RoundedRectangle(cornerRadius: 6))
                    .disabled(isPayingAll)
                    .accessibilityIdentifier("bills.payAllOverdue")
                }
                if let payAllError {
                    Text(payAllError)
                        .font(.caption2)
                        .foregroundStyle(WCColors.dangerInk)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(12)
            .background(WCColors.dangerSoft, in: RoundedRectangle(cornerRadius: 12))
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .stroke(WCColors.dangerInk.opacity(0.3), lineWidth: 1)
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
        }
    }

    private func payAllOverdue() async {
        guard !overdueItems.isEmpty else { return }
        isPayingAll = true
        payAllError = nil
        do {
            _ = try await appState.payDashboardBills(overdueItems.map { $0.bill.id })
            hapticSuccessTrigger += 1
        } catch {
            payAllError = "一键结清失败：\(error.localizedDescription)"
        }
        isPayingAll = false
    }

    // MARK: - List Heading
    private var listHeading: some View {
        HStack {
            Text("信用卡账单")
                .font(.subheadline.bold())
                .foregroundStyle(WCColors.textPrimary)
            Spacer()
            Text(appState.selectedEntityFilter == .all && appState.selectedStatusFilters.isEmpty
                ? "全部 · 按到期日"
                : "\(filterSummary) · 按到期日")
                .font(.caption)
                .foregroundStyle(WCColors.textSecondary)
        }
    }

    // MARK: - Cards List View
    @ViewBuilder
    private var cardsListView: some View {
        if presentation.entries.isEmpty && presentation.detectedMissingStatements.isEmpty {
            VStack(spacing: 12) {
                // 固定支出是在线数据：刷新失败且无缓存时明确降级提示，避免固定支出凭空消失无解释
                if let payablesError = appState.payablesError {
                    Label(payablesError, systemImage: "wifi.exclamationmark")
                        .font(.footnote)
                        .foregroundStyle(WCColors.warningInk)
                        .padding(.horizontal, 12)
                }
                Image(systemName: "line.3.horizontal.decrease.circle")
                    .font(.largeTitle)
                    .foregroundStyle(WCColors.textSecondary)
                Text("没有符合条件的账单或固定支出")
                    .font(.subheadline)
                    .foregroundStyle(WCColors.textSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 36)
            .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
        } else {
            let isMissingFilterActive = appState.selectedStatusFilters.contains(.missingStatement)
            let isMissingOnly = appState.selectedStatusFilters == [.missingStatement]

            VStack(spacing: 12) {
                if isMissingFilterActive && !presentation.detectedMissingStatements.isEmpty {
                    HStack {
                        Text("超期未出账（\(presentation.detectedMissingStatements.count)）")
                            .font(.caption.bold())
                            .foregroundStyle(WCColors.warningInk)
                        Spacer()
                        Button("重置筛选") {
                            hapticImpactTrigger += 1
                            appState.selectedEntityFilter = .all
                            appState.selectedStatusFilters = []
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(WCColors.primaryAccent)
                    }
                    .id("bills.missingSection")

                    ForEach(presentation.detectedMissingStatements) { missing in
                        missingStatementCard(item: missing)
                    }
                }

                if !isMissingOnly {
                    // 账单与固定支出统一混合展示（按还款日排序）
                    ForEach(presentation.entries) { entry in
                        switch entry {
                        case .cardBill(let item, let group):
                            billCard(item: item, group: group)
                        case .payable(let payable):
                            payableCard(payable)
                        case .unbilledCard(let card):
                            unbilledCardView(card)
                        }
                    }

                    // 缺账单提醒放在列表最末：先看账单数据，再看采集异常
                    if !isMissingFilterActive {
                        ForEach(presentation.detectedMissingStatements) { missing in
                            missingStatementCard(item: missing)
                        }
                        .id("bills.missingSection")
                    }
                }
            }
        }
    }

    // MARK: - Bill Card
    private func billCard(item: BillDisplayItem, group: CardBillsGroup) -> some View {
        let config = appState.displayConfig
        return NavigationLink(value: BillDetailRoute(item: item)) {
            BillSwipeCardContainer(
                canPay: item.remainingAmount > 0.01,
                onSwipePay: {
                    hapticImpactTrigger += 1
                    if item.remainingAmount > 0.01 {
                        payingItem = item
                    } else {
                        viewingHistoryItem = item
                    }
                },
                onSwipeAdjust: {
                    hapticImpactTrigger += 1
                    adjustingItem = item
                }
            ) {
                VStack(alignment: .leading, spacing: 10) {
                    // Card Identity Row
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(group.bankName)
                                    .font(.headline.bold())
                                    .foregroundStyle(WCColors.textPrimary)
                                Text(group.holderName)
                                    .font(.subheadline)
                                    .foregroundStyle(WCColors.textSecondary)
                            }

                            HStack(spacing: 6) {
                                Text(group.cardTitle)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(WCColors.textSecondary)
                                if config.showCardLast4 && !item.last4.isEmpty {
                                    Text("(\(item.last4))")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(WCColors.textSecondary)
                                }
                                Image(systemName: "chevron.right")
                                    .font(.caption2.bold())
                                    .foregroundStyle(WCColors.textSecondary)
                                Text("· \(item.bill.billMonth)期账单")
                                    .font(.caption)
                                    .foregroundStyle(WCColors.textSecondary)
                            }
                        }

                        Spacer()

                        VStack(alignment: .trailing, spacing: 4) {
                            billStatusBadge(item: item)
                            if item.bill.autoMatchedWithoutLast4 == true {
                                Text("无尾号自动匹配")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(WCColors.warningInk)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(WCColors.warningInk.opacity(0.14), in: Capsule())
                            }
                        }
                    }

                    // Payment Row
                    HStack(alignment: .center) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("剩余应还")
                                .font(.caption2)
                                .foregroundStyle(WCColors.textSecondary)
                            Text(DashboardMoney.format(item.remainingAmount, currency: item.currency))
                                .font(.title2.bold().monospacedDigit())
                                .foregroundStyle(
                                    item.remainingAmount <= 0.01 ? WCColors.successInk :
                                        (item.isOverdue ? WCColors.dangerInk : (item.daysUntilDue <= 3 ? WCColors.warningInk : WCColors.textPrimary))
                                )
                                .wcPrivacyBlur(appState.dashboardPrivacy)
                        }

                        Spacer()

                        if item.remainingAmount > 0.01 {
                            Button(action: {
                                hapticImpactTrigger += 1
                                payingItem = item
                            }) {
                                HStack(spacing: 4) {
                                    Image(systemName: "pencil.line")
                                        .font(.caption.bold())
                                    Text("登记还款")
                                        .font(.caption.bold())
                                }
                                .foregroundStyle(item.isOverdue ? Color.white : WCColors.primaryAccent)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .background(
                                    item.isOverdue ? WCColors.primaryAccent : WCColors.subtle,
                                    in: RoundedRectangle(cornerRadius: 8)
                                )
                            }
                            .buttonStyle(.borderless)
                            .accessibilityIdentifier("bill.row.pay.\(item.bill.id)")
                        } else {
                            Button(action: {
                                hapticImpactTrigger += 1
                                viewingHistoryItem = item
                            }) {
                                HStack(spacing: 4) {
                                    Image(systemName: "doc.text")
                                        .font(.caption)
                                    Text("查看记录")
                                        .font(.caption.bold())
                                }
                                .foregroundStyle(WCColors.primaryAccent)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(WCColors.subtle, in: RoundedRectangle(cornerRadius: 8))
                            }
                            .buttonStyle(.borderless)
                            .accessibilityIdentifier("bill.row.pay.\(item.bill.id)")
                        }
                    }

                    // Payment Amounts Row
                    HStack(spacing: 12) {
                        Text("应还 \(DashboardMoney.format(item.bill.effectiveAmount, currency: item.currency))")
                            .font(.caption)
                            .foregroundStyle(WCColors.textSecondary)
                            .blur(radius: config.privacyMode ? 4 : 0)

                        if config.showMinPayment, let minP = item.bill.effectiveMinPayment, minP > 0 {
                            Text("最低 \(DashboardMoney.format(minP, currency: item.currency))")
                                .font(.caption)
                                .foregroundStyle(WCColors.textSecondary)
                                .blur(radius: config.privacyMode ? 4 : 0)
                        }

                        if item.totalPaid > 0 {
                            Text("已还 \(DashboardMoney.format(item.totalPaid, currency: item.currency))")
                                .font(.caption.bold())
                                .foregroundStyle(WCColors.successInk)
                                .blur(radius: config.privacyMode ? 4 : 0)
                        }
                        Spacer()
                    }

                    Divider()
                        .background(WCColors.border)

                    // Cycle Footer Row
                    HStack {
                        Text("\(item.bill.effectiveDueDate)到期 · \(item.distanceLabel)")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(rowCaptionColor(item))

                        Spacer()

                        if config.showStatementDate,
                           let stmtDate = item.bill.effectiveStatementDate, !stmtDate.isEmpty {
                            Text("出账 \(stmtDate)")
                                .font(.caption2)
                                .foregroundStyle(WCColors.textSecondary)
                        } else if let nextBilling = group.nextBillingDate(today: Date()),
                                  let nextDue = group.nextDueDate(today: Date()) {
                            let f = BillsFormatters.mmdd
                            Text("下期账单 \(f.string(from: nextBilling)) · 还款 \(f.string(from: nextDue))")
                                .font(.caption2)
                                .foregroundStyle(WCColors.textSecondary)
                        }
                    }
                }
                .padding(16)
                .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
                .overlay(
                    RoundedRectangle(cornerRadius: 16)
                        .stroke(WCColors.border, lineWidth: 1)
                )
            }
        }
        .buttonStyle(.plain)
        .contextMenu {
            if item.remainingAmount > 0.01 {
                Button {
                    payingItem = item
                } label: {
                    Label("登记还款", systemImage: "pencil.line")
                }
            } else {
                Button {
                    viewingHistoryItem = item
                } label: {
                    Label("查看记录", systemImage: "doc.text")
                }
            }
            Button {
                adjustingItem = item
            } label: {
                Label("调整金额", systemImage: "slider.horizontal.3")
            }
            Button {
                editingBillItem = item
            } label: {
                Label("编辑账单", systemImage: "square.and.pencil")
            }
            Button {
                navigationPath.append(BillDetailRoute(item: item))
            } label: {
                Label("查看详情", systemImage: "doc.text.magnifyingglass")
            }
        }
        .accessibilityAction(named: item.remainingAmount > 0.01 ? "登记还款" : "查看记录") {
            if item.remainingAmount > 0.01 {
                payingItem = item
            } else {
                viewingHistoryItem = item
            }
        }
        .accessibilityAction(named: "调整金额") {
            adjustingItem = item
        }
        .accessibilityIdentifier("bill.row.\(item.id)")
    }

    private func billStatusBadge(item: BillDisplayItem) -> some View {
        HStack(spacing: 4) {
            if item.remainingAmount <= 0.01 {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption2)
                Text("已结清")
                    .font(.caption.bold())
            } else if item.isOverdue {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.caption2)
                Text(item.daysUntilDue < 0 ? "逾期 \(-item.daysUntilDue) 天" : "逾期")
                    .font(.caption.bold())
            } else if item.daysUntilDue <= 3 {
                Image(systemName: "clock.fill")
                    .font(.caption2)
                Text(item.daysUntilDue == 0 ? "今天到期" : "\(item.daysUntilDue)天后到期")
                    .font(.caption.bold())
            } else {
                Image(systemName: "clock.fill")
                    .font(.caption2)
                Text("\(item.daysUntilDue)天后到期")
                    .font(.caption.weight(.medium))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(
            item.remainingAmount <= 0.01 ? WCColors.successSoft :
                (item.isOverdue ? WCColors.dangerSoft : (item.daysUntilDue <= 3 ? WCColors.warningSoft : WCColors.subtle)),
            in: Capsule()
        )
        .foregroundStyle(
            item.remainingAmount <= 0.01 ? WCColors.successInk :
                (item.isOverdue ? WCColors.dangerInk : (item.daysUntilDue <= 3 ? WCColors.warningInk : WCColors.textSecondary))
        )
    }

    private func rowCaptionColor(_ item: BillDisplayItem) -> Color {
        if item.remainingAmount <= 0.01 { return WCColors.successInk }
        return item.isOverdue ? WCColors.dangerInk : (item.daysUntilDue <= 3 ? WCColors.warningInk : WCColors.textSecondary)
    }

    // MARK: - Missing Statement Card
    private func missingStatementCard(item: MissingStatementDetectionItem) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(item.bankName)
                            .font(.headline.bold())
                            .foregroundStyle(WCColors.textPrimary)
                        Text(item.holderName)
                            .font(.subheadline)
                            .foregroundStyle(WCColors.textSecondary)
                    }
                    Text(item.isMerged ? item.subject : "\(item.cardTitle) · 信用卡")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(WCColors.textSecondary)
                }
                Spacer()
                HStack(spacing: 4) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.caption2)
                    Text("超期未出账")
                        .font(.caption.bold())
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(WCColors.warningSoft, in: Capsule())
                .foregroundStyle(WCColors.warningInk)
            }

            VStack(alignment: .leading, spacing: 3) {
                Text("\(item.missingBillMonth) 期账单已过账单日 \(item.daysPast) 天，仍未收到")
                    .font(.subheadline.bold())
                    .foregroundStyle(WCColors.warningInk)
                Text("金额待确认 · 不计入待还合计")
                    .font(.caption2)
                    .foregroundStyle(WCColors.textSecondary)
            }

            HStack(spacing: 8) {
                Button {
                    hapticImpactTrigger += 1
                    supplementTarget = SupplementBillTargetItem(
                        cardId: item.anchorCardId,
                        billMonth: item.missingBillMonth
                    )
                } label: {
                    Text("补充账单")
                        .font(.caption.bold())
                        .foregroundStyle(Color.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(WCColors.primaryAccent, in: RoundedRectangle(cornerRadius: 8))
                }
                .accessibilityIdentifier("bills.missing.supplement")

                Button {
                    hapticImpactTrigger += 1
                    zeroBillConfirmTarget = item
                } label: {
                    Text("本期 0 元")
                        .font(.caption.bold())
                        .foregroundStyle(WCColors.warningInk)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(WCColors.warningSoft, in: RoundedRectangle(cornerRadius: 8))
                }
                .accessibilityIdentifier("bills.missing.zeroBill")

                Button(action: {
                    // 缺账单的场景需要真正检查邮箱：走 Gmail 拉取流程（含本地账单刷新）
                    Task { await appState.syncGmailBills() }
                }) {
                    HStack(spacing: 4) {
                        if appState.isGmailSyncing {
                            ProgressView().controlSize(.mini)
                        }
                        Text(appState.isGmailSyncing ? "同步中…" : "查看邮箱")
                            .font(.caption.bold())
                            .foregroundStyle(WCColors.textPrimary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 9)
                            .background(WCColors.subtle, in: RoundedRectangle(cornerRadius: 8))
                    }
                }
                .disabled(appState.isGmailSyncing)
                .accessibilityIdentifier("bills.checkMailbox")
            }
        }
        .padding(16)
        .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .stroke(WCColors.warningInk.opacity(0.4), lineWidth: 1)
        )
    }

    // MARK: - Payable Card (固定支出卡片)
    private func payableCard(_ payable: PayableItem) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            // Identity Row: Name + Category & Status badge
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(payable.name)
                            .font(.headline.bold())
                            .foregroundStyle(WCColors.textPrimary)
                        Text(payable.categoryDisplayLabel)
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(WCColors.subtle, in: RoundedRectangle(cornerRadius: 4))
                            .foregroundStyle(WCColors.textSecondary)
                        if let holderName = payableHolderName(payable) {
                            Text(holderName)
                                .font(.caption2.weight(.medium))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(WCColors.subtle, in: RoundedRectangle(cornerRadius: 4))
                                .foregroundStyle(WCColors.textSecondary)
                                .accessibilityIdentifier("payable.holder")
                        }
                    }

                    HStack(spacing: 6) {
                        if let bankAccount = payable.bankAccount, !bankAccount.isEmpty {
                            Text(bankAccount)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(WCColors.textSecondary)
                        } else {
                            Text("固定支出 · 周期应付")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(WCColors.textSecondary)
                        }
                        Text("· \(payable.period)期")
                            .font(.caption)
                            .foregroundStyle(WCColors.textSecondary)
                    }
                }

                Spacer()

                payableStatusBadge(payable)
            }

            // Payment Row: Remaining Amount & Action Button
            HStack(alignment: .center) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("剩余应付")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                    Text(DashboardMoney.format(payable.remainingAmount, currency: payable.currency))
                        .font(.title2.bold().monospacedDigit())
                        .foregroundStyle(
                            payable.isSettled ? WCColors.successInk :
                                (payable.status == .overdue || (payable.daysUntilDue < 0 && payable.remainingAmount > 0.01) ? WCColors.dangerInk : (payable.daysUntilDue <= 3 ? WCColors.warningInk : WCColors.textPrimary))
                        )
                        .wcPrivacyBlur(appState.dashboardPrivacy)
                }

                Spacer()

                if !payable.isSettled && payable.remainingAmount > 0.01 {
                    Button(action: {
                        payingPayable = payable
                        payablePayAmount = String(format: "%.2f", payable.remainingAmount)
                    }) {
                        HStack(spacing: 4) {
                            Image(systemName: "pencil.line")
                                .font(.caption.bold())
                            Text("登记还款")
                                .font(.caption.bold())
                        }
                        .foregroundStyle(payable.status == .overdue ? Color.white : WCColors.primaryAccent)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(
                            payable.status == .overdue ? WCColors.primaryAccent : WCColors.subtle,
                            in: RoundedRectangle(cornerRadius: 8)
                        )
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("bills.payable.pay.\(payable.id)")
                } else {
                    HStack(spacing: 4) {
                        Image(systemName: "checkmark.circle")
                            .font(.caption)
                        Text("已结清")
                            .font(.caption.bold())
                    }
                    .foregroundStyle(WCColors.successInk)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(WCColors.successSoft, in: RoundedRectangle(cornerRadius: 8))
                }
            }

            // Payment Amounts Row
            HStack(spacing: 16) {
                Text("本期应付 \(DashboardMoney.format(payable.amount, currency: payable.currency))")
                    .font(.caption)
                    .foregroundStyle(WCColors.textSecondary)
                    .wcPrivacyBlur(appState.dashboardPrivacy, radius: 4)

                if payable.paidAmount > 0 {
                    Text("已付 \(DashboardMoney.format(payable.paidAmount, currency: payable.currency))")
                        .font(.caption.bold())
                        .foregroundStyle(WCColors.successInk)
                        .wcPrivacyBlur(appState.dashboardPrivacy, radius: 4)
                }
                Spacer()
            }

            Divider()
                .background(WCColors.border)

            // Cycle Footer Row
            HStack {
                Text("\(payable.dueDate)到期 · \(payable.distanceLabel)")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(payableCaptionColor(payable))

                Spacer()

                if let note = payable.note, !note.isEmpty {
                    Text(note)
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                        .lineLimit(1)
                } else {
                    Text("\(payable.cycleDisplayLabel)到期")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                }
            }

            payableHistorySection(payable)
        }
        .padding(16)
        .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .stroke(WCColors.border, lineWidth: 1)
        )
        // 整卡可点进编辑（与 Web 端 PayableRow 整卡进编辑对齐）：固定支出没有
        // 详情页，编辑表单就是它的详情视图。「登记还款」按钮用 .borderless
        // 样式接收自己的点击，不会触发整卡手势；长按菜单保留作第二入口。
        .onTapGesture { editingPayable = payable }
        // 补回重构丢失的编辑入口：iOS 端的固定支出编辑路径（PayableFormView(existing:)），
        // 与 Web bills 页 onEditPayable 对齐；「编辑」不与登记还款按钮争抢点击区。
        .contextMenu {
            Button {
                editingPayable = payable
            } label: {
                Label("编辑固定支出", systemImage: "pencil")
            }
        }
        .accessibilityIdentifier("bills.payable.row.\(payable.id)")
    }

    /// 与服务端 PAYABLE_HISTORY_LIMIT 对齐：达到上限时改称「最近 N 笔」。
    private func payableHistoryLabel(_ records: [PayablePaymentRecord]?) -> String {
        guard let records, !records.isEmpty else { return "历史还款" }
        if records.count >= PayablePaymentHistory.limit {
            return "最近 \(PayablePaymentHistory.limit) 笔还款"
        }
        return "历史还款 \(records.count) 笔"
    }

    /// 固定支出历史还款：按钮常驻，展开才拉取；数据来自 AppState 缓存。
    @ViewBuilder
    private func payableHistorySection(_ payable: PayableItem) -> some View {
        let records = appState.payablePayments[payable.id]
        let expanded = appState.expandedPayableIds.contains(payable.id)
        let failed = appState.payableHistoryErrors.contains(payable.id)

        Divider().background(WCColors.border)
        Button {
            Task { await appState.togglePayableHistory(payable.id) }
        } label: {
            HStack {
                Text(payableHistoryLabel(records))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(WCColors.textSecondary)
                Spacer()
                Text(expanded ? "收起" : "展开")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(WCColors.primaryAccent)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("bills.payable.history.\(payable.id)")

        if expanded {
            if failed {
                // 失败态优先：失败时 records 恒为 nil，先判 nil 会让错误永远不可见
                Button {
                    Task { await appState.retryPayableHistory(payable.id) }
                } label: {
                    Text("加载失败，点此重试")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WCColors.dangerInk)
                }
                .buttonStyle(.plain)
            } else if appState.isPayableHistoryStale(payable.id) {
                // 刷新后缓存已清空但行仍展开：手动触发重取，避免 .task(id:) 不重触发的死锁
                Button {
                    Task { await appState.retryPayableHistory(payable.id) }
                } label: {
                    Text("点击加载最新历史")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WCColors.primaryAccent)
                }
                .buttonStyle(.plain)
            } else if records == nil {
                Text("加载中…")
                    .font(.caption2)
                    .foregroundStyle(WCColors.textSecondary)
            } else if let records {
                if records.isEmpty {
                    Text("还没有历史还款记录")
                        .font(.caption2)
                        .foregroundStyle(WCColors.textSecondary)
                } else {
                    VStack(spacing: 6) {
                        ForEach(records) { record in
                            HStack {
                                Text(record.period)
                                    .font(.caption2)
                                    .foregroundStyle(WCColors.textSecondary)
                                Text(record.paidAt)
                                    .font(.caption2)
                                    .foregroundStyle(WCColors.textSecondary)
                                if let note = record.note, !note.isEmpty {
                                    Text(note)
                                        .font(.caption2)
                                        .foregroundStyle(WCColors.textSecondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                Text(DashboardMoney.format(record.amount, currency: payable.currency))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(WCColors.textPrimary)
                            }
                        }
                    }
                }
            }
        }
    }

    private func payableStatusBadge(_ payable: PayableItem) -> some View {
        HStack(spacing: 4) {
            if payable.isSettled || payable.remainingAmount <= 0.01 {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption2)
                Text("已结清")
                    .font(.caption.bold())
            } else if payable.status == .overdue || (payable.daysUntilDue < 0 && payable.remainingAmount > 0.01) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.caption2)
                Text(payable.daysUntilDue < 0 ? "逾期 \(-payable.daysUntilDue) 天" : "逾期")
                    .font(.caption.bold())
            } else if payable.daysUntilDue <= 3 {
                Image(systemName: "clock.fill")
                    .font(.caption2)
                Text(payable.daysUntilDue == 0 ? "今天到期" : "\(payable.daysUntilDue)天后到期")
                    .font(.caption.bold())
            } else {
                Image(systemName: "clock.fill")
                    .font(.caption2)
                Text("\(payable.daysUntilDue)天后到期")
                    .font(.caption.weight(.medium))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(
            (payable.isSettled || payable.remainingAmount <= 0.01) ? WCColors.successSoft :
                (payable.status == .overdue || (payable.daysUntilDue < 0 && payable.remainingAmount > 0.01) ? WCColors.dangerSoft : (payable.daysUntilDue <= 3 ? WCColors.warningSoft : WCColors.subtle)),
            in: Capsule()
        )
        .foregroundStyle(
            (payable.isSettled || payable.remainingAmount <= 0.01) ? WCColors.successInk :
                (payable.status == .overdue || (payable.daysUntilDue < 0 && payable.remainingAmount > 0.01) ? WCColors.dangerInk : (payable.daysUntilDue <= 3 ? WCColors.warningInk : WCColors.textSecondary))
        )
    }

    private func payableCaptionColor(_ payable: PayableItem) -> Color {
        if payable.isSettled || payable.remainingAmount <= 0.01 { return WCColors.successInk }
        return (payable.status == .overdue || (payable.daysUntilDue < 0 && payable.remainingAmount > 0.01)) ? WCColors.dangerInk : (payable.daysUntilDue <= 3 ? WCColors.warningInk : WCColors.textSecondary)
    }

    // MARK: - Max Interest Free Mode Views
    private var interestExplanationHeader: some View {
        HStack {
            Text("今日消费，多久后还款？")
                .font(.title3.bold())
                .foregroundStyle(WCColors.textPrimary)
            Spacer()
            HStack(spacing: 4) {
                Text("\(BillsFormatters.mmddCn.string(from: Date())) · 估算")
                    .font(.caption.bold())
                    .foregroundStyle(WCColors.primaryAccent)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(WCColors.subtle, in: Capsule())
        }
    }

    private var interestCardsList: some View {
        VStack(spacing: 12) {
            ForEach(presentation.interestRows) { row in
                interestCard(group: row.group, item: row.item)
            }
        }
    }

    private func interestCard(group: CardBillsGroup, item: BillDisplayItem) -> some View {
        NavigationLink(value: BillDetailRoute(item: item)) {
            VStack(alignment: .leading, spacing: 10) {
                // Identity & duration
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(group.bankName)
                                .font(.headline.bold())
                                .foregroundStyle(WCColors.textPrimary)
                            Text(group.holderName)
                                .font(.subheadline)
                                .foregroundStyle(WCColors.textSecondary)
                        }
                        HStack(spacing: 6) {
                            Text(group.cardTitle)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(WCColors.textSecondary)
                            Image(systemName: "chevron.right")
                                .font(.caption2.bold())
                                .foregroundStyle(WCColors.textSecondary)
                        }
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 2) {
                        Text("\(group.interestFreeDaysToday) 天")
                            .font(.title2.bold().monospacedDigit())
                            .foregroundStyle(WCColors.primaryAccent)
                        Text("今日刷卡免息 \(group.interestFreeDaysToday) 日")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                    }
                }

                Divider()
                    .background(WCColors.border)

                // Purchase to repayment flow；缺还款规则（无产品/无 loanDueDay）时
                // nextDueDate 返回 nil，不拿今天充当预计还款日编造财务数据
                let today = Date()
                let nextDue = group.nextDueDate(today: today)
                let f = BillsFormatters.mmddCn

                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("今日消费")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                        Text(f.string(from: today))
                            .font(.subheadline.bold())
                            .foregroundStyle(WCColors.textPrimary)
                    }

                    Image(systemName: "arrow.right")
                        .font(.subheadline.bold())
                        .foregroundStyle(WCColors.primaryAccent)
                        .padding(.horizontal, 4)

                    if let nextDue {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("预计还款日")
                                .font(.caption2)
                                .foregroundStyle(WCColors.textSecondary)
                            Text(f.string(from: nextDue))
                                .font(.subheadline.bold())
                                .foregroundStyle(WCColors.textPrimary)
                        }
                    }

                    Spacer()
                }
                .padding(10)
                .background(WCColors.subtle, in: RoundedRectangle(cornerRadius: 10))

                // Next billing and debt status
                HStack {
                    if let nextBilling = group.nextBillingDate(today: today) {
                        Text("下次出账 \(BillsFormatters.mmdd.string(from: nextBilling)) · 新消费还款日")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                    }
                    Spacer()
                    if group.unpaidAmount <= 0.01 {
                        Text("已结清")
                            .font(.caption2.bold())
                            .foregroundStyle(WCColors.successInk)
                    } else {
                        Text("本期待还 \(DashboardMoney.format(group.unpaidAmount, currency: group.currency))")
                            .font(.caption2.bold())
                            .foregroundStyle(WCColors.textPrimary)
                    }
                }
            }
            .padding(16)
            .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
            .overlay(
                RoundedRectangle(cornerRadius: 16)
                    .stroke(WCColors.border, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("bill.row.\(item.id)")
    }

    private var interestDisclaimer: some View {
        Text("按当前账单周期估算；实际免息期以银行出账为准。")
            .font(.caption2)
            .foregroundStyle(WCColors.textSecondary)
            .frame(maxWidth: .infinity, alignment: .center)
    }

    // MARK: - Unbilled Card View (未出账单卡片)
    private func unbilledCardView(_ card: CardDisplayItem) -> some View {
        NavigationLink(value: CardDetailRoute(cardId: card.id)) {
            VStack(alignment: .leading, spacing: 10) {
                // Card Identity Row
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(card.bankName)
                                .font(.headline.bold())
                                .foregroundStyle(WCColors.textPrimary)
                            Text(card.holderName)
                                .font(.subheadline)
                                .foregroundStyle(WCColors.textSecondary)
                        }

                        HStack(spacing: 6) {
                            Text(card.displayName)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(WCColors.textSecondary)
                            if appState.displayConfig.showCardLast4 && !card.last4.isEmpty {
                                Text("(\(card.last4))")
                                    .font(.caption)
                                    .foregroundStyle(WCColors.textSecondary)
                            }
                        }
                    }

                    Spacer()

                    Text("未出账单")
                        .font(.caption2.bold())
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(WCColors.subtle, in: Capsule())
                        .foregroundStyle(WCColors.textSecondary)
                }

                // Amount Row
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("当前待还")
                            .font(.caption2)
                            .foregroundStyle(WCColors.textSecondary)
                        Text(DashboardMoney.format(0.0, currency: card.product?.currency ?? "CNY"))
                            .font(.title2.bold().monospacedDigit())
                            .foregroundStyle(WCColors.textSecondary)
                    }

                    Spacer()

                    HStack(spacing: 4) {
                        Text("卡片详情")
                            .font(.caption.bold())
                        Image(systemName: "chevron.right")
                            .font(.caption2.bold())
                    }
                    .foregroundStyle(WCColors.primaryAccent)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(WCColors.subtle, in: RoundedRectangle(cornerRadius: 8))
                }

                let effectiveBillingDay = card.card.overrideBillingDay ?? card.card.billingDay
                let daysToBilling = BillingDateCalculator.daysUntilNextBilling(billingDay: effectiveBillingDay)

                Divider()
                    .background(WCColors.border)

                // Footer Row
                HStack {
                    Text("距账单日 \(daysToBilling) 天 · 每月 \(effectiveBillingDay) 日出账")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(WCColors.textSecondary)

                    Spacer()

                    Text("今日免息 \(card.interestFreeDaysToday) 天")
                        .font(.caption2.bold())
                        .foregroundStyle(WCColors.primaryAccent)
                }
            }
            .padding(16)
            .background(WCColors.surface, in: RoundedRectangle(cornerRadius: 16))
            .overlay(
                RoundedRectangle(cornerRadius: 16)
                    .stroke(WCColors.border, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("card.unbilled.row.\(card.id)")
    }

    // MARK: - Filter Sheet

    private func openFilterDrawerWithAnimation() {
        isFilterDrawerPresented = true
    }
}

/// 动画状态留在按钮内，凝聚和回弹不会使列表重新求值。
private struct BillsSortTabs: View {
    @Binding var selection: BillsSortMode

    var body: some View {
        HStack(spacing: 6) {
            BillsSortButton(selection: $selection, mode: .nearestDue,
                            label: "最近需还款", identifier: "bills.sort.nearestDue")
            BillsSortButton(selection: $selection, mode: .maxInterestFree,
                            label: "最大免息期", identifier: "bills.sort.maxInterestFree")
        }
        .frame(height: 44)
        .padding(4)
        .background(WCColors.subtle, in: RoundedRectangle(cornerRadius: 12))
    }
}

private struct BillsSortButton: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var selection: BillsSortMode
    let mode: BillsSortMode
    let label: String
    let identifier: String
    @State private var isCondensed = false
    @State private var animationTask: Task<Void, Never>?

    var body: some View {
        let isSelected = selection == mode
        Button {
            guard selection != mode else { return }
            animationTask?.cancel()
            // 先提交内容样式，不让装饰动画 transaction 传到列表与汇总布局。
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) { selection = mode }
            guard !reduceMotion, !UITestConfiguration.isEnabled else { return }
            withAnimation(.easeIn(duration: 0.08)) { isCondensed = true }
            animationTask = Task { @MainActor in
                do { try await Task.sleep(for: .milliseconds(80)) }
                catch { return }
                withAnimation(.spring(response: 0.30, dampingFraction: 0.72)) {
                    isCondensed = false
                }
            }
        } label: {
            ZStack {
                if isSelected {
                    RoundedRectangle(cornerRadius: isCondensed ? 16 : 8)
                        .fill(WCColors.primaryAccent)
                        .frame(width: isCondensed ? 32 : nil, height: isCondensed ? 32 : nil)
                        .shadow(color: WCColors.primaryAccent.opacity(isCondensed ? 0.45 : 0), radius: 6)
                }
                Text(label)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(isSelected ? WCColors.onDark : WCColors.textSecondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .onChange(of: selection) { _, value in
            if value != mode {
                animationTask?.cancel()
                isCondensed = false
            }
        }
        .onDisappear {
            animationTask?.cancel()
            animationTask = nil
            isCondensed = false
        }
    }
}

/// 账单卡轻量水平滑动手势容器：只响应明显水平拖拽，绝不阻塞外层 ScrollView 纵向滚动，
/// 也不破坏内部 NavigationLink 点击与 `bill.row.<id>` 标识符。
private struct BillSwipeCardContainer<Content: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let canPay: Bool
    let onSwipePay: () -> Void
    let onSwipeAdjust: () -> Void
    @ViewBuilder let content: () -> Content

    @State private var swipeOffset: CGFloat = 0
    @State private var didCrossThreshold: Bool = false
    @State private var thresholdTick: Int = 0

    private let triggerThreshold: CGFloat = 56

    var body: some View {
        ZStack {
            if abs(swipeOffset) > 4 {
                HStack {
                    if swipeOffset > 0 {
                        Label("调整金额", systemImage: "slider.horizontal.3")
                            .font(.caption.bold())
                            .foregroundStyle(WCColors.warningInk)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(WCColors.warningSoft, in: Capsule())
                            .scaleEffect(swipeOffset >= triggerThreshold ? 1.05 : 0.92)
                        Spacer()
                    } else {
                        Spacer()
                        Label(canPay ? "登记还款" : "查看记录", systemImage: canPay ? "pencil.line" : "doc.text")
                            .font(.caption.bold())
                            .foregroundStyle(Color.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(WCColors.primaryAccent, in: Capsule())
                            .scaleEffect(swipeOffset <= -triggerThreshold ? 1.05 : 0.92)
                    }
                }
                .padding(.horizontal, 8)
            }

            content()
                .offset(x: swipeOffset)
                .simultaneousGesture(
                    DragGesture(minimumDistance: 24, coordinateSpace: .local)
                        .onChanged { value in
                            let dx = value.translation.width
                            let dy = value.translation.height
                            guard abs(dx) > abs(dy) * 1.6, abs(dx) > 20 else {
                                if swipeOffset != 0 {
                                    swipeOffset = 0
                                    didCrossThreshold = false
                                }
                                return
                            }
                            let clamped = max(-88, min(88, dx * 0.7))
                            swipeOffset = clamped
                            let crossed = abs(clamped) >= triggerThreshold
                            if crossed && !didCrossThreshold {
                                thresholdTick += 1
                            }
                            didCrossThreshold = crossed
                        }
                        .onEnded { value in
                            let dx = value.translation.width
                            let dy = value.translation.height
                            let horizontal = abs(dx) > abs(dy) * 1.6
                            let triggerPay = swipeOffset <= -triggerThreshold || (horizontal && dx <= -84)
                            let triggerAdjust = swipeOffset >= triggerThreshold || (horizontal && dx >= 84)
                            if reduceMotion {
                                swipeOffset = 0
                                didCrossThreshold = false
                            } else {
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                    swipeOffset = 0
                                    didCrossThreshold = false
                                }
                            }
                            if triggerPay {
                                onSwipePay()
                            } else if triggerAdjust {
                                onSwipeAdjust()
                            }
                        }
                )
        }
        .sensoryFeedback(.impact(weight: .light), trigger: thresholdTick)
    }
}

private struct DraftsInboxRoute: Hashable {}

private struct DeepLinkedDraftItem: Identifiable {
    let id: String
}

private struct SupplementBillTargetItem: Identifiable {
    let id = UUID()
    let cardId: String
    let billMonth: String?
}
