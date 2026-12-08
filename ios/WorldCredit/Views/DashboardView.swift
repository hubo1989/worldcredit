import SwiftUI
import WorldCreditCore

struct DashboardView: View {
    @Environment(AppState.self) private var appState
    @State private var payingItem: BillDisplayItem?
    @State private var holderFilter: String?
    @State private var futureDays = 7
    @State private var debtExpanded = false
    @State private var showPayAllConfirm = false
    @State private var showPushNotificationsCenter = false
    @State private var showingCreateBillSheet = false
    @State private var showingCreateCardSheet = false
    @State private var showingDraftsInbox = false
    @State private var showingRecommendationSheet = false
    @State private var payingPayableIds: Set<String> = []

    private let futureOptions = [7, 14, 30]

    var body: some View {
        let currentMetrics = metrics
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    if let syncError = appState.lastSyncError, !syncError.isEmpty {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(WCColors.dangerInk)
                            Text(syncError)
                                .font(.caption)
                                .foregroundStyle(WCColors.dangerInk)
                                .multilineTextAlignment(.leading)
                            Spacer()
                            Button {
                                appState.lastSyncError = nil
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption.bold())
                                    .foregroundStyle(WCColors.textSecondary)
                                    .frame(width: 32, height: 32)
                            }
                            .accessibilityLabel("关闭错误提示")
                        }
                        .padding(12)
                        .background(WCColors.dangerSoft, in: RoundedRectangle(cornerRadius: 12))
                    }

                    summaryCard(currentMetrics)
                    overdueBanner(currentMetrics)
                    accountsSection
                    metricsGrid(currentMetrics)
                    dueTodaySection(currentMetrics)
                    remindersSection
                    quickActionsRow
                    overdueDetailSection(currentMetrics)
                    urgentBillsSection(currentMetrics)
                }
                .padding()
            }
            .background(WCColors.canvas.ignoresSafeArea())
            .navigationTitle("概览")
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    NavigationLink {
                        NotificationsCenterView()
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: appState.unreadNotificationCount > 0 ? "bell.badge" : "bell")
                            if appState.unreadNotificationCount > 0 {
                                Text(appState.unreadNotificationCount > 99 ? "99+" : "\(appState.unreadNotificationCount)")
                                    .font(.caption2.bold())
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(WCColors.dangerInk, in: Capsule())
                                    .offset(x: 6, y: -6)
                            }
                        }
                    }
                    .accessibilityLabel("通知中心，\(appState.unreadNotificationCount) 条未读")
                    .accessibilityIdentifier("dashboard.notifications")

                    Button {
                        HapticManager.selection()
                        Task { await appState.setDashboardPrivacy(!appState.dashboardPrivacy) }
                    } label: {
                        Image(systemName: appState.dashboardPrivacy ? "eye.slash" : "eye")
                    }
                    .accessibilityLabel(appState.dashboardPrivacy ? "显示金额" : "隐匿金额")
                    .accessibilityIdentifier("dashboard.privacy")
                }
            }
            .navigationDestination(for: BillDetailRoute.self) { route in
                BillDetailView(item: route.item)
            }
            .navigationDestination(for: CardDetailRoute.self) { route in
                CardDetailView(cardId: route.cardId)
            }
            .navigationDestination(isPresented: $showPushNotificationsCenter) {
                NotificationsCenterView()
            }
            .onAppear {
                consumePendingNotificationRoutes()
                consumePendingCreateSheets()
            }
            .onChange(of: appState.pendingOpenNotifications) { _, _ in
                consumePendingNotificationRoutes()
            }
            .onChange(of: appState.showingCreateBillSheet) { _, newValue in
                if newValue {
                    appState.showingCreateBillSheet = false
                    showingCreateBillSheet = true
                }
            }
            .onChange(of: appState.showingCreateCardSheet) { _, newValue in
                if newValue && appState.selectedTab == 0 {
                    appState.showingCreateCardSheet = false
                    showingCreateCardSheet = true
                }
            }
            .refreshable { await appState.refreshDashboard() }
            .task { await appState.loadInitialDataIfNeeded() }
            .sheet(item: $payingItem) { item in
                PaymentSheetView(
                    item: item,
                    onPay: { amount, date, channel, note in
                        try await appState.recordPayment(
                            billId: item.bill.id, amount: amount,
                            paidAt: date, channel: channel, note: note
                        )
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
                    }
                )
            }
            .sheet(isPresented: $showingCreateBillSheet) {
                BillCreateSheetView()
            }
            .sheet(isPresented: $showingCreateCardSheet) {
                CardCreateSheetView()
            }
            .sheet(isPresented: $showingDraftsInbox) {
                NavigationStack {
                    DraftsInboxView()
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("关闭") { showingDraftsInbox = false }
                            }
                        }
                }
            }
            .sheet(isPresented: $showingRecommendationSheet) {
                CardRecommendationSheetView()
            }
            .confirmationDialog(
                "一键结清 \(metrics.overdueBills.count) 笔逾期账单？",
                isPresented: $showPayAllConfirm, titleVisibility: .visible
            ) {
                Button("全部结清", role: .destructive) {
                    let ids = metrics.overdueBills.map(\.id)
                    Task {
                        do {
                            _ = try await appState.payDashboardBills(ids)
                            HapticManager.success()
                        } catch {
                            HapticManager.error()
                            appState.lastSyncError = error.localizedDescription
                        }
                    }
                }
                Button("取消", role: .cancel) {}
            }
        }
    }

    /// 所有金额、列表与 CTA 同源于这一份过滤快照，避免区块间口径漂移。
    private var metrics: DashboardMetrics {
        DashboardMetrics.compute(
            bills: appState.dashboardBills,
            cards: appState.cards,
            holderId: holderFilter,
            futureDays: futureDays,
            displayCurrency: appState.dashboardCurrency,
            rates: appState.dashboardRates,
            payables: appState.payables,
            creditAccounts: appState.creditAccountGroups.map(\.account)
        )
    }

    private var currency: String { appState.dashboardCurrency }

    private func consumePendingNotificationRoutes() {
        if appState.pendingOpenNotifications {
            appState.pendingOpenNotifications = false
            showPushNotificationsCenter = true
        }
    }

    private func consumePendingCreateSheets() {
        if appState.showingCreateBillSheet {
            appState.showingCreateBillSheet = false
            showingCreateBillSheet = true
        }
        if appState.showingCreateCardSheet && appState.selectedTab == 0 {
            appState.showingCreateCardSheet = false
            showingCreateCardSheet = true
        }
    }

    // MARK: - 金额

    private func money(_ amount: Double, billCurrency: String? = nil) -> some View {
        Text(DashboardMoney.format(amount, currency: billCurrency ?? currency))
            .privacy(appState.dashboardPrivacy)
    }

    // MARK: - 页头 + 汇总

    private func summaryCard(_ m: DashboardMetrics) -> some View {
        VStack(spacing: 14) {
            HStack(spacing: 12) {
                Text(initial)
                    .font(.subheadline.bold())
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .background(WCColors.primaryAccent, in: Circle())
                Text(displayName)
                    .font(.headline)
                    .foregroundStyle(WCColors.textPrimary)
                Spacer()
                Text(currency)
                    .font(.caption2.bold())
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(WCColors.subtle, in: Capsule())
                    .foregroundStyle(WCColors.primaryAccent)
            }

            Text("总待还款")
                .font(.subheadline)
                .foregroundStyle(WCColors.textSecondary)
            money(m.totalPending)
                .font(.largeTitle.bold().monospacedDigit())
                .foregroundStyle(WCColors.textPrimary)
                .accessibilityIdentifier("dashboard.totalDebt")

            HStack(spacing: 16) {
                VStack(spacing: 2) {
                    Text("含逾期").font(.caption).foregroundStyle(WCColors.textSecondary)
                    money(m.overdueAmount)
                        .font(.subheadline.bold())
                        .foregroundStyle(WCColors.dangerInk)
                }
                .frame(maxWidth: .infinity)
                VStack(spacing: 2) {
                    Text("当日待还").font(.caption).foregroundStyle(WCColors.textSecondary)
                    money(m.dueTodayAmount)
                        .font(.subheadline.bold())
                        .foregroundStyle(WCColors.warningInk)
                        .accessibilityIdentifier("dashboard.dueTodayAmount")
                }
                .frame(maxWidth: .infinity)
                VStack(spacing: 2) {
                    Text("未来 \(futureDays) 天").font(.caption).foregroundStyle(WCColors.textSecondary)
                    money(m.futureAmount)
                        .font(.subheadline.bold())
                        .foregroundStyle(WCColors.warningInk)
                }
                .frame(maxWidth: .infinity)
            }

            if !m.unconvertedCurrencies.isEmpty {
                Text("未含汇率：\(m.unconvertedCurrencies.joined(separator: "、")) 未计入合计")
                    .font(.caption2)
                    .foregroundStyle(WCColors.textSecondary)
                    .accessibilityIdentifier("dashboard.unconverted")
            }

            Divider()

            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("总信用额度").font(.caption).foregroundStyle(WCColors.textSecondary)
                    money(m.totalCreditLimit)
                        .font(.subheadline.bold())
                        .foregroundStyle(WCColors.textPrimary)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 4) {
                    Text("额度使用率").font(.caption).foregroundStyle(WCColors.textSecondary)
                    let pct = m.totalCreditLimit > 0
                        ? (m.totalPending / m.totalCreditLimit) * 100 : 0
                    Text(String(format: "%.1f%%", pct))
                        .font(.subheadline.bold())
                        .foregroundStyle(pct > 70 ? WCColors.dangerInk : (pct > 50 ? WCColors.warningInk : WCColors.textPrimary))
                }
            }
        }
        .padding()
        .background(WCColors.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var initial: String {
        let name = appState.currentUser?.name ?? appState.currentUser?.email ?? "我"
        let first = name.trimmingCharacters(in: .whitespaces).prefix(1)
        return first.isEmpty ? "我" : first.uppercased().description
    }

    private var displayName: String {
        if let name = appState.currentUser?.name, !name.isEmpty { return name }
        return appState.currentUser?.email ?? "我"
    }

    // MARK: - 逾期横幅

    private func overdueBanner(_ m: DashboardMetrics) -> some View {
        Group {
            if !m.overdueBills.isEmpty {
                HStack(spacing: 12) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(WCColors.dangerInk).font(.title3)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(m.overdueBills.count) 笔账单已逾期")
                            .font(.subheadline.bold()).foregroundStyle(WCColors.dangerInk)
                        Text("建议今日处理，避免逾期费用")
                            .font(.caption).foregroundStyle(WCColors.textSecondary)
                    }
                    Spacer()
                    Button("一键全部还款") { showPayAllConfirm = true }
                        .font(.caption.bold())
                        .buttonStyle(.borderedProminent)
                        .tint(WCColors.dangerInk)
                        .accessibilityIdentifier("dashboard.payAllOverdue")
                }
                .padding()
                .background(WCColors.dangerSoft)
                .clipShape(RoundedRectangle(cornerRadius: 12))
            }
        }
    }

    // MARK: - 指标 2x2

    private func metricsGrid(_ m: DashboardMetrics) -> some View {
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
            metricCard("已逾期", value: m.overdueAmount,
                       caption: m.overdueAmount > 0
                           ? "\(m.overdueBills.count) 笔待处理" : "暂无逾期",
                       accent: m.overdueAmount > 0 ? WCColors.dangerInk : WCColors.successInk) {
                appState.selectedTab = 1
            }
            futureCard(m)
            debtCard(m)
            metricCard(
                "待确认草稿",
                value: nil,
                placeholder: "\(appState.billDrafts.count) 份",
                caption: appState.billDrafts.isEmpty ? "草稿箱已清空" : "点击核对入账",
                accent: appState.billDrafts.isEmpty ? WCColors.textSecondary : WCColors.primaryAccent
            ) {
                showingDraftsInbox = true
            }
        }
    }

    private func metricCard(_ title: String, value: Double?, placeholder: String? = nil,
                            caption: String, accent: Color, action: (() -> Void)?) -> some View {
        Button {
            action?()
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.caption).foregroundStyle(WCColors.textSecondary)
                if let placeholder {
                    Text(placeholder).font(.title3.bold()).foregroundStyle(accent)
                } else {
                    money(value ?? 0).font(.title3.bold()).foregroundStyle(accent)
                }
                Text(caption).font(.caption2).foregroundStyle(WCColors.textSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
            .background(WCColors.surface)
            .clipShape(RoundedRectangle(cornerRadius: 16))
        }
        .disabled(action == nil)
        .buttonStyle(.plain)
    }

    private func futureCard(_ m: DashboardMetrics) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("未来待还").font(.caption).foregroundStyle(WCColors.textSecondary)
                Spacer()
                HStack(spacing: 4) {
                    ForEach(futureOptions, id: \.self) { option in
                        Button("\(option)天") { futureDays = option }
                            .font(.caption2.bold())
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(futureDays == option ? WCColors.warningSoft : .clear)
                            .foregroundStyle(futureDays == option ? WCColors.warningInk : WCColors.textSecondary)
                            .clipShape(Capsule())
                            .accessibilityIdentifier("dashboard.future.\(option)")
                    }
                }
            }
            money(m.futureAmount).font(.title3.bold()).foregroundStyle(WCColors.textPrimary)
            Text("\(futureDays) 天内到期合计").font(.caption2).foregroundStyle(WCColors.textSecondary)
        }
        .padding()
        .background(WCColors.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func debtCard(_ m: DashboardMetrics) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("普通未还").font(.caption).foregroundStyle(WCColors.textSecondary)
            money(m.plainOwed).font(.title3.bold()).foregroundStyle(WCColors.textPrimary)
            Text("当前有效账单待还").font(.caption2).foregroundStyle(WCColors.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
        .background(WCColors.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    // MARK: - 今天需还款

    private func dueTodaySection(_ m: DashboardMetrics) -> some View {
        Group {
            if m.dueTodayCount > 0 {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("今天需还款").font(.headline).foregroundStyle(WCColors.textPrimary)
                        Spacer()
                        HStack(spacing: 4) {
                            Text("当日待还")
                                .font(.caption)
                                .foregroundStyle(WCColors.warningInk)
                            money(m.dueTodayAmount)
                                .font(.caption.bold())
                                .foregroundStyle(WCColors.warningInk)
                            Text("· \(m.dueTodayCount) 笔")
                                .font(.caption.bold())
                                .foregroundStyle(WCColors.warningInk)
                        }
                    }
                    ForEach(m.dueTodayBills) { item in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(item.bankName) · 尾号 \(item.last4)")
                                    .font(.subheadline.bold())
                                    .foregroundStyle(WCColors.textPrimary)
                                HStack(spacing: 4) {
                                    Text("今日到期 ·")
                                        .font(.caption).foregroundStyle(WCColors.warningInk)
                                    money(item.remainingAmount, billCurrency: item.currency)
                                        .font(.caption.bold()).foregroundStyle(WCColors.warningInk)
                                }
                            }
                            Spacer()
                            Button("立即还款") { payingItem = item }
                                .font(.caption.bold())
                                .buttonStyle(.borderedProminent)
                                .tint(WCColors.warningInk)
                                .accessibilityIdentifier("dashboard.dueToday.pay.\(item.id)")
                        }
                        .padding()
                        .background(WCColors.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                    ForEach(m.dueTodayPayables) { item in
                        let isPaying = payingPayableIds.contains(item.id)
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(item.name)
                                        .font(.subheadline.bold())
                                        .foregroundStyle(WCColors.textPrimary)
                                    Text(item.category.label)
                                        .font(.caption2)
                                        .foregroundStyle(WCColors.textSecondary)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(WCColors.subtle, in: Capsule())
                                }
                                HStack(spacing: 4) {
                                    Text("今日应付 ·")
                                        .font(.caption).foregroundStyle(WCColors.warningInk)
                                    money(item.remainingAmount, billCurrency: item.currency)
                                        .font(.caption.bold()).foregroundStyle(WCColors.warningInk)
                                }
                            }
                            Spacer()
                            Button {
                                guard !isPaying else { return }
                                payingPayableIds.insert(item.id)
                                Task {
                                    defer { payingPayableIds.remove(item.id) }
                                    do {
                                        try await appState.payPayable(item, amount: item.remainingAmount)
                                        HapticManager.success()
                                    } catch {
                                        HapticManager.error()
                                        appState.lastSyncError = error.localizedDescription
                                    }
                                }
                            } label: {
                                if isPaying {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Text("标记已付")
                                }
                            }
                            .font(.caption.bold())
                            .buttonStyle(.borderedProminent)
                            .tint(WCColors.warningInk)
                            .disabled(isPaying)
                            .accessibilityIdentifier("dashboard.dueToday.payable.\(item.id)")
                        }
                        .padding()
                        .background(WCColors.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                }
            }
        }
    }

    // MARK: - 优惠 / 权益

    private var promoEntry: some View {
        Button {
            HapticManager.selection()
            appState.selectedTab = 3
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "percent")
                    .font(.title3).foregroundStyle(.orange)
                    .frame(width: 40, height: 40)
                    .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                VStack(alignment: .leading, spacing: 2) {
                    Text("优惠活动").font(.subheadline.bold())
                    Text(promoSubtitle)
                        .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
            }
            .padding()
            .background(Color(uiColor: .secondarySystemGroupedBackground))
            .clipShape(RoundedRectangle(cornerRadius: 16))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("dashboard.promos")
    }

    private var promoSubtitle: String {
        if let count = appState.dashboardAvailableCount {
            return "今天可用 \(count) 项"
        }
        if !appState.promos.isEmpty {
            return "查看 \(appState.promos.count) 项银行优惠活动"
        }
        return "查看可用机会与银行优惠"
    }

    private var remindersSection: some View {
        Group {
            if !appState.dashboardReminders.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("权益待办").font(.headline)
                        Spacer()
                        Button("全部 ›") { appState.openBenefits(.calendar()) }
                            .font(.caption.bold())
                    }
                    ForEach(appState.dashboardReminders) { reminder in
                        Button { appState.openBenefits(.calendar(eventKey: reminder.eventKey)) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(reminder.title).font(.subheadline.bold())
                                    .lineLimit(1)
                                Text("\(reminder.localDateOn) · \(reminder.actionHint)")
                                    .font(.caption).foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding()
                            .background(Color(uiColor: .secondarySystemGroupedBackground))
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    // MARK: - 账户

    private var accountsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("账户").font(.headline)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    accountChip("全部 \(appState.cards.count) 张", selected: holderFilter == nil) {
                        holderFilter = nil
                    }
                    ForEach(appState.dashboardHolders) { holder in
                        let count = appState.cards.filter { $0.holder?.id == holder.id }.count
                        accountChip("\(holder.name) \(count) 张", selected: holderFilter == holder.id) {
                            holderFilter = holder.id
                        }
                    }
                }
            }
        }
    }

    private func accountChip(_ title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.caption.bold())
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(selected ? Color.accentColor : Color(uiColor: .secondarySystemGroupedBackground))
                .foregroundStyle(selected ? .white : .primary)
                .clipShape(Capsule())
        }
        .accessibilityIdentifier("dashboard.account.\(title)")
    }

    // MARK: - 金刚区

    private var quickActionsRow: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                quickAction("记一笔", systemImage: "square.and.pencil") {
                    HapticManager.impactLight()
                    showingCreateBillSheet = true
                }
                quickAction("优惠", systemImage: "percent") {
                    HapticManager.selection()
                    appState.selectedTab = 3
                }
                quickAction("权益", systemImage: "gift") {
                    HapticManager.impactLight()
                    appState.openBenefits(.ledger(accountId: nil))
                }
                quickAction(
                    appState.billDrafts.isEmpty ? "账单草稿" : "账单草稿 (\(appState.billDrafts.count))",
                    systemImage: "tray.full"
                ) {
                    HapticManager.impactLight()
                    showingDraftsInbox = true
                }
            }

            Button {
                HapticManager.impactLight()
                showingRecommendationSheet = true
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "wand.and.stars")
                        .foregroundStyle(WCColors.primaryAccent)
                    Text("消费前选卡助手")
                        .font(.subheadline.bold())
                    Spacer()
                    Text("Top 3 净回报")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Image(systemName: "chevron.right")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(Color(uiColor: .secondarySystemGroupedBackground))
                .clipShape(RoundedRectangle(cornerRadius: 14))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("dashboard.quick.recommend")
        }
    }

    private func quickAction(_ title: String, systemImage: String,
                             action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: systemImage).font(.title3)
                Text(title).font(.caption.bold())
            }
            .frame(maxWidth: .infinity, minHeight: 76)
            .background(Color(uiColor: .secondarySystemGroupedBackground))
            .clipShape(RoundedRectangle(cornerRadius: 16))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("dashboard.quick.\(title)")
    }

    // MARK: - 逾期明细

    private func overdueDetailSection(_ m: DashboardMetrics) -> some View {
        Group {
            if !m.overdueBills.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text("逾期明细").font(.headline).foregroundStyle(WCColors.textPrimary)
                    ForEach(m.overdueBills) { item in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(item.bankName).font(.subheadline.bold()).foregroundStyle(WCColors.textPrimary)
                                Spacer()
                                Text("逾期")
                                    .font(.caption2.bold()).foregroundStyle(WCColors.dangerInk)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(WCColors.dangerSoft, in: RoundedRectangle(cornerRadius: 6))
                            }
                            Text("\(item.cardTitle) · 尾号 \(item.last4)")
                                .font(.caption).foregroundStyle(WCColors.textSecondary)
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("待还金额").font(.caption2).foregroundStyle(WCColors.textSecondary)
                                    money(item.remainingAmount, billCurrency: item.currency)
                                        .font(.headline).foregroundStyle(WCColors.dangerInk)
                                }
                                Spacer()
                                Button("全额结清") { payingItem = item }
                                    .font(.caption.bold())
                                    .buttonStyle(.borderedProminent)
                                    .accessibilityIdentifier("dashboard.overdue.pay.\(item.id)")
                            }
                        }
                        .padding()
                        .background(WCColors.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                }
            }
        }
    }

    // MARK: - 近期还款

    private func urgentBillsSection(_ m: DashboardMetrics) -> some View {
        let nonOverdueVisible = m.visibleBills.filter { !$0.isOverdue }
        let displayBills = nonOverdueVisible.isEmpty ? m.visibleBills : nonOverdueVisible
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("近期还款").font(.headline).foregroundStyle(WCColors.textPrimary)
                Spacer()
                Button("查看账单") { appState.selectedTab = 1 }
                    .font(.caption.bold())
                    .accessibilityIdentifier("dashboard.gotoBills")
            }
            if displayBills.isEmpty {
                HStack {
                    Spacer()
                    Text("暂无待还账单")
                        .font(.subheadline).foregroundStyle(WCColors.textSecondary)
                        .padding(.vertical, 24)
                    Spacer()
                }
                .background(WCColors.surface)
                .clipShape(RoundedRectangle(cornerRadius: 12))
            } else {
                ForEach(displayBills.prefix(6)) { item in
                    NavigationLink(value: BillDetailRoute(item: item)) {
                        VStack(spacing: 8) {
                            HStack {
                                Text("\(item.bankName) · \(item.cardTitle)")
                                    .font(.headline)
                                    .foregroundStyle(WCColors.textPrimary)
                                Spacer()
                                money(item.remainingAmount, billCurrency: item.currency)
                                    .font(.headline)
                                    .foregroundStyle(item.isOverdue ? WCColors.dangerInk : WCColors.textPrimary)
                            }
                            HStack {
                                Text("\(item.holderName) · 尾号 \(item.last4)")
                                    .font(.caption).foregroundStyle(WCColors.textSecondary)
                                Spacer()
                                Text(item.distanceLabel)
                                    .font(.caption.bold())
                                    .foregroundStyle(item.isOverdue ? WCColors.dangerInk : WCColors.warningInk)
                            }
                        }
                        .padding()
                        .background(WCColors.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("dashboard.bill.\(item.id)")
                }
            }
        }
    }
}

private extension View {
    func privacy(_ hidden: Bool) -> some View {
        blur(radius: hidden ? 5 : 0)
    }
}
