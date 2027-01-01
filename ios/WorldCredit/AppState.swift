import Foundation
import OSLog
import SwiftUI
import Observation
import UserNotifications
#if canImport(WidgetKit)
import WidgetKit
#endif
import WorldCreditCore

public enum BenefitsHubRoute: Equatable, Sendable {
    case ledger(accountId: String? = nil)
    case calendar(eventKey: String? = nil)
    case tasks(taskCycleId: String? = nil)
    case promos
}

@MainActor
@Observable
public final class AppState {
    private static let dbLogger = Logger(subsystem: "com.chunfenshijie.worldcredit", category: "Database")
    public let dbManager: DatabaseManager
    /// 仅测试构造器注入 mock 会替换实例；生产路径构造后不变。
    @ObservationIgnored public private(set) var apiClient: ApiClient
    /// 登出时的附加清理钩子。GoogleSignIn 依赖不能进 AppState（见 loginWithGoogle 注释），
    /// 由 App 入口注入 `GIDSignIn.sharedInstance.signOut()`，防止 Google 身份跨 app 会话存活。
    @ObservationIgnored public var sessionIdentityCleanup: (@Sendable () -> Void)?
    public private(set) var syncEngine: SyncEngine
    public let paymentService: PaymentService
    public let billEditService: BillEditService
    public let cardEditService: CardEditService
    public let queryService: QueryService
    public let opportunityQueryService: OpportunityQueryService
    public let opportunityWriteService: OpportunityWriteService
    public let notificationScheduler: NotificationScheduler
    @ObservationIgnored private var syncCoordinator = SyncCoordinator()
    @ObservationIgnored private var accountCleanupTask: Task<Void, Error>?
    @ObservationIgnored private var accountTransitionTask: Task<Void, Error>?
    @ObservationIgnored private var watchSnapshots: WatchSnapshotManager = .shared
    @ObservationIgnored private var saveWatchSnapshot: @MainActor (WatchSnapshot) throws -> Void = {
        try WatchSnapshotManager.shared.save($0)
    }
    @ObservationIgnored private var sendWatchSnapshot: @MainActor (WatchSnapshot) throws -> Void = {
        WatchSyncCoordinator.shared.sendSnapshotToWatch($0)
    }
    #if DEBUG
    /// 用于在读库开始前暂停任务，验证换号与取消的竞态。
    @ObservationIgnored var beforeLocalReload: (@MainActor () async -> Void)?
    #endif
    /// 测试注入点：替换清库行为验证登出链路；生产路径为 nil 时走 dbManager.clearUserData()。
    @ObservationIgnored private var clearUserDataHandler: (@Sendable () async throws -> Void)?

    public var isLoggedIn: Bool = false
    public var currentUser: SessionUser?
    public var isSyncing: Bool = false
    /// Gmail 分轮拉取在迹标记：防「查看邮箱」连点重入
    public var isGmailSyncing: Bool = false
    public var lastSyncError: String?
    public var pendingSyncCount: Int = 0
    public var lastSyncedAt: String?

    public static func initialTab(for arguments: [String]) -> Int {
        if arguments.contains("--tab=bills") { return 1 }
        if arguments.contains("--tab=accounts") || arguments.contains("--tab=cards") { return 2 }
        if arguments.contains("--tab=benefits") { return 3 }
        if arguments.contains("--tab=settings") || arguments.contains("--tab=mine") { return 4 }
        return 0
    }

    public var selectedTab: Int = AppState.initialTab(for: CommandLine.arguments)
    public var dashboardBills: [BillDisplayItem] = []
    public var dashboardHolders: [CardHolder] = []
    /// 公开银行目录；固定支出归属选择用，加载失败时退回卡片上的银行名。
    public var bankOptions: [BankOption] = []
    public var creditAccountGroups: [CreditAccountGroup] = [] {
        didSet { invalidateBillsPresentation() }
    }
    public var promos: [PromoRecord] = []
    public var displayConfig: UserDisplayConfig = UserDisplayConfig()
    public var isolatedSyncChanges: [[String: String]] = []
    public var showingCreateBillSheet: Bool = false
    public var showingCreateCardSheet: Bool = false
    public var dashboardCurrency = "CNY"
    public var dashboardPrivacy = true
    public var dashboardRates: FxRates? {
        didSet { invalidateBillsPresentation() }
    }
    public var dashboardAvailableCount: Int?
    public var dashboardReminders: [DashboardReminder] = []
    public var dashboardRemoteErrors: [String] = []
    public var isDashboardLoading = false
    public var dashboardLoadError: String?
    @ObservationIgnored private var dashboardRemoteTask: Task<Void, Never>?
    @ObservationIgnored private var dashboardRequestID = UUID()
    @ObservationIgnored private let refreshState = SessionDataRefreshState()
    @ObservationIgnored private var sessionEpoch: UUID { refreshState.sessionEpoch }
    @ObservationIgnored private var reloadGeneration: Int = 0
    @ObservationIgnored private var inFlightReloads: [UUID: (epoch: UUID, generation: Int)] = [:]
    @ObservationIgnored private var lastFinishedReload: (epoch: UUID, generation: Int, result: Bool)?
    public private(set) var reloadSequence: Int = 0
    #if DEBUG
    public private(set) var isUITestBootstrapCompleted: Bool = !UITestConfiguration.isEnabled
    @ObservationIgnored private var uitestBootstrapTask: Task<Void, Never>?
    #endif
    /// 推进会话（登出/换号/登录前调用）：旧 epoch 失效并取消在途首载/跨日刷新。
    /// 不暴露为可赋值属性，避免「赋值即替换」被误读成普通 setter。
    @discardableResult
    private func advanceSession() -> UUID { refreshState.advanceSession() }
    @ObservationIgnored private lazy var dashboardRemote = DashboardRemoteService(apiClient: apiClient)
    @ObservationIgnored private lazy var payablesService = PayablesRemoteService(apiClient: apiClient)
    @ObservationIgnored private lazy var notificationsRemote = NotificationsRemoteService(apiClient: apiClient)
    @ObservationIgnored private lazy var opportunityRemote = OpportunityRemoteService(apiClient: apiClient)
    @ObservationIgnored public private(set) lazy var recommendationsService = RecommendationsRemoteService(apiClient: apiClient)

    public var summary: DashboardSummary?
    public var bills: [BillDisplayItem] = []
    /// 全量账单（不受状态 tab 过滤）：账单页「缺账单提醒」的最新期基线必须用它，
    /// 否则「待还」tab 里被过滤掉的已还最新期会让提醒误报。
    public var allBills: [BillDisplayItem] = [] {
        didSet { invalidateBillsPresentation() }
    }
    public var cards: [CardDisplayItem] = [] {
        didSet { invalidateBillsPresentation() }
    }
    public var selectedEntityFilter: BillsEntityFilter = .all
    public var selectedStatusFilters: Set<BillStatusFilter> = []
    public var billsSortMode: BillsSortMode = .nearestDue
    // 固定支出(周期应付)为在线数据：失败只降级提示，不影响本地账单。
    public var payables: [PayableItem] = [] {
        didSet { invalidateBillsPresentation() }
    }
    @ObservationIgnored private var billsPresentationCache = BillsPresentationCache()
    private var billsDataRevision = UUID()

    private func invalidateBillsPresentation() {
        billsPresentationCache.invalidate()
        billsDataRevision = UUID()
    }

    public func billsPresentation(holderId: String?, bankName: String?) -> BillsPresentation {
        // 观察 revision，缓存本身不发布状态，避免在 body 求值时反向触发更新。
        _ = billsDataRevision
        let filter = BillsPresentationFilter(
            entity: selectedEntityFilter,
            statuses: selectedStatusFilters,
            holderId: holderId,
            bankName: bankName
        )
        let today = Date()
        let bills = allBills
        let cards = cards
        let payables = payables
        let rates = dashboardRates
        let accounts = creditAccountGroups.map(\.account)
        let graceDays = reminderPreferences.missingStatementGraceDays
        return billsPresentationCache.value(for: filter, today: today) {
            BillsPresentation(bills: bills, cards: cards, payables: payables,
                              rates: rates, filter: filter, today: today,
                              accounts: accounts, graceDays: graceDays)
        }
    }
    /// 固定支出历史还款：按 payable id 缓存，展开时按需加载。
    public var payablePayments: [String: [PayablePaymentRecord]] = [:]
    /// 已展开历史的固定支出。
    public var expandedPayableIds: Set<String> = []
    /// 历史加载失败的固定支出（再次展开会重试）。
    public var payableHistoryErrors: Set<String> = []
    /// 历史请求版本号：还款后递增，过期响应直接丢弃。
    private var payableHistoryRevision: [String: Int] = [:]
    /// 刷新后待重取历史的已展开项：下一次展开交互时拉取。
    private var payableHistoryStale: Set<String> = []

    public var payablesError: String?
    public var notifications: [UserNotificationItem] = []
    public var unreadNotificationCount: Int = 0
    public var totalNotificationCount: Int = 0
    public var isLoadingNotifications: Bool = false
    public var isLoadingMoreNotifications: Bool = false
    public var hasMoreNotifications: Bool = false
    public var notificationsError: String?
    public var pendingOpenNotifications: Bool = false
    public var pendingWebDestination: DashboardWebDestination?
    public var billDrafts: [BillImportDraftDTO] = []
    public var isLoadingBillDrafts: Bool = false
    public var billDraftsError: String?
    public var pendingOpenDraftsInbox: Bool = false
    public var pendingDraftIdToConfirm: String?
    public var pendingSupplementCardId: String?
    public var pendingSupplementBillMonth: String?
    public var pendingBenefitsRoute: BenefitsHubRoute?
    public var pendingBenefitsAction: String?
    public var pendingDeepLinkCardId: String?
    public var pendingDeepLinkCardSection: String?
    public var opportunityLedger: [OpportunityLedgerItem] = []
    public var opportunityLedgerCounts: [String: Int] = [:]
    public var opportunityCalendarEvents: [OpportunityCalendarEventView] = []
    public var opportunityReminders: [OpportunityCalendarEventView] = []
    public var opportunityTasks: [OpportunityTaskView] = []
    public var syncRejectedNotices: [SyncRejectedNotice] = []
    public var reminderPreferences: UserReminderPreferences = UserReminderPreferences() {
        didSet {
            if oldValue.missingStatementGraceDays != reminderPreferences.missingStatementGraceDays {
                invalidateBillsPresentation()
            }
        }
    }
    public var isSavingReminderPreferences: Bool = false
    public var reminderPreferencesError: String?
    @ObservationIgnored private var reminderPrefsRevision: Int = 0
    @ObservationIgnored private var reminderPrefsSaveTail: Task<Void, Never>?
    @ObservationIgnored private var notificationRescheduleRevision: Int = 0
    @ObservationIgnored private var notificationRescheduleTask: Task<Void, Never>?
    @ObservationIgnored private var lastConfirmedReminderPreferences: UserReminderPreferences?
    @ObservationIgnored private var displayConfigRevision: Int = 0
    @ObservationIgnored private var hasRemotePayables: Bool = false
    @ObservationIgnored private var currentNotificationFilter: String = "all"
    @ObservationIgnored private let notificationPageSize = 50
    /// 盘库打不开、退到内存库时的可恢复提示（数据不持久化），由 UI 展示。
    public var dbInitWarning: String?

    // MARK: - Theme Mode
    public var themeMode: AppThemeMode = {
        let saved = UserDefaults.standard.string(forKey: "worldcredit_theme_mode") ?? AppThemeMode.system.rawValue
        return AppThemeMode(rawValue: saved) ?? .system
    }() {
        didSet {
            UserDefaults.standard.set(themeMode.rawValue, forKey: "worldcredit_theme_mode")
        }
    }

    // MARK: - Server Base URL
    public private(set) var serverBaseURL: URL
    @ObservationIgnored private let baseURLDefaults: UserDefaults?

    public var isUsingCustomBaseURL: Bool {
        ServerBaseURLConfig.isCustomURL(serverBaseURL)
    }

    public var serverBaseURLDisplay: String {
        ServerBaseURLConfig.displayText(for: serverBaseURL)
    }

    // MARK: - Biometric Security
    public var isBiometricsEnabled: Bool {
        get {
            if UITestConfiguration.isEnabled { return false }
            return UserDefaults.standard.bool(forKey: "worldcredit_biometrics_enabled")
        }
        set {
            UserDefaults.standard.set(newValue, forKey: "worldcredit_biometrics_enabled")
        }
    }
    public var isLocked: Bool = false

    public init(
        dbManager: DatabaseManager? = nil,
        baseURL: URL? = nil,
        apiClient injectedClient: ApiClient? = nil,
        baseURLDefaults: UserDefaults? = nil
    ) {
        self.baseURLDefaults = baseURLDefaults
        let resolvedBaseURL = baseURL ?? ServerBaseURLConfig.currentURL(defaults: baseURLDefaults)
        let db: DatabaseManager
        #if DEBUG
        if UITestConfiguration.isEnabled {
            do {
                db = try DatabaseManager.file(at: UITestConfiguration.databaseURL)
            } catch {
                preconditionFailure("UI test database could not open: \(error)")
            }
        } else if let dbManager {
            db = dbManager
        } else {
            do {
                db = try DatabaseManager.defaultDatabase()
            } catch {
                Self.dbLogger.error("本地数据库打开失败: \(String(describing: error), privacy: .public)")
                db = Self.fallbackInMemoryDatabase(originalError: error)
                dbInitWarning = "本地数据库打开失败（\(Self.conciseDatabaseError(error))），已启用临时内存库：本次数据不会持久化"
            }
        }
        #else
        if let dbManager {
            db = dbManager
        } else {
            do {
                db = try DatabaseManager.defaultDatabase()
            } catch {
                // 盘库失败退到内存库（可恢复：数据不持久化但功能可用）
                Self.dbLogger.error("本地数据库打开失败: \(String(describing: error), privacy: .public)")
                db = Self.fallbackInMemoryDatabase(originalError: error)
                dbInitWarning = "本地数据库打开失败（\(Self.conciseDatabaseError(error))），已启用临时内存库：本次数据不会持久化"
            }
        }
        #endif
        self.dbManager = db
        let client: ApiClient
        if let injectedClient {
            client = injectedClient
        } else {
            #if DEBUG
            if UITestConfiguration.isEnabled {
                client = ApiClient(baseURL: URL(string: "https://ui-tests.invalid")!,
                                   session: OfflineUITestNetworkSession(), token: "ui-test-session", useKeychain: false)
            } else {
                client = ApiClient(baseURL: resolvedBaseURL)
            }
            #else
            client = ApiClient(baseURL: resolvedBaseURL)
            #endif
        }
        self.apiClient = client
        self.serverBaseURL = client.baseURL
        self.syncEngine = SyncEngine(dbManager: db, apiClient: client)
        self.paymentService = PaymentService(dbManager: db)
        self.billEditService = BillEditService(dbManager: db)
        self.cardEditService = CardEditService(dbManager: db)
        self.queryService = QueryService(dbManager: db)
        self.opportunityQueryService = OpportunityQueryService(dbManager: db)
        self.opportunityWriteService = OpportunityWriteService(dbManager: db)
        self.notificationScheduler = NotificationScheduler(dbManager: db)
        self.clearUserDataHandler = { [db] in try await db.clearUserData() }

        self.isLoggedIn = client.token != nil
        if UITestConfiguration.isEnabled { dashboardPrivacy = false }
        if self.isLoggedIn && isBiometricsEnabled {
            self.isLocked = true
        }

        // 清除旧版本全局未隔离的遗留缓存 key；已登录冷启动保留当前账号文件快照供离线兜底。
        Self.clearLegacyPayablesCaches(preserveCurrentOwnerSnapshot: self.isLoggedIn)

        if UITestConfiguration.isEnabled {
            self.payables = Self.generateDemoPayables()
        } else {
            self.payables = []
        }
    }

    /// 测试辅助构造器：支持注入 MockNetworkSession 和文件路径数据库。
    /// 用于端到端验证 logout/login 会话切换安全。
    #if DEBUG
    public convenience init(
        dbManager: DatabaseManager,
        apiClient: ApiClient,
        watchSnapshots: WatchSnapshotManager = .shared,
        sendWatchSnapshot: @escaping @MainActor (WatchSnapshot) throws -> Void = { _ in },
        clearUserData: (@Sendable () async throws -> Void)? = nil,
        syncCoordinator: SyncCoordinator? = nil,
        baseURLDefaults: UserDefaults? = nil
    ) {
        self.init(
            dbManager: dbManager,
            baseURL: apiClient.baseURL,
            apiClient: apiClient,
            baseURLDefaults: baseURLDefaults
        )
        self.watchSnapshots = watchSnapshots
        self.saveWatchSnapshot = { _ in }
        self.sendWatchSnapshot = sendWatchSnapshot
        if let clearUserData { self.clearUserDataHandler = clearUserData }
        if let syncCoordinator { self.syncCoordinator = syncCoordinator }
    }

    public convenience init(
        dbURL: URL,
        networkSession: some NetworkSession,
        baseURL: URL = ServerBaseURLConfig.defaultURL
    ) throws {
        let db = try DatabaseManager.file(at: dbURL)
        let client = ApiClient(baseURL: baseURL, session: networkSession, token: nil, useKeychain: false)
        self.init(dbManager: db, baseURL: baseURL, apiClient: client)
    }
    #endif

    /// 探测目标服务器 `/api/app-config` 是否可达，不携带任何认证凭据。
    public func testServerConnection(_ rawInput: String) async throws -> URL {
        let normalized = try ServerBaseURLConfig.normalize(rawInput)
        try await apiClient.probeServerConfig(at: normalized)
        return normalized
    }

    /// 更新后端 Base URL：已登录时先登出并清空本地缓存，防止旧凭据发送到新服务器或跨服数据混杂。
    @discardableResult
    public func updateServerBaseURL(_ rawInput: String) async throws -> URL {
        let normalized = try ServerBaseURLConfig.normalize(rawInput)
        if normalized.absoluteString == serverBaseURL.absoluteString {
            return normalized
        }
        if isLoggedIn {
            try await logout()
        }
        let saved = try ServerBaseURLConfig.save(normalized.absoluteString, defaults: baseURLDefaults)
        apiClient.baseURL = saved
        serverBaseURL = saved
        return saved
    }

    /// 恢复默认生产服务器地址（`https://app.all-bill.com`）。
    @discardableResult
    public func resetServerBaseURL() async throws -> URL {
        try await updateServerBaseURL(ServerBaseURLConfig.defaultURLString)
    }

    /// 盘库不可用时的内存库兜底。进程内 SQLite 也创建失败属环境级故障，
    /// 所有服务都依赖 DB，无可恢复 UI 可退——带原因终止，而不是裸 `!` 崩在隐晦位置。
    private static func fallbackInMemoryDatabase(originalError: Error) -> DatabaseManager {
        do {
            return try DatabaseManager.inMemory()
        } catch {
            fatalError("本地数据库与内存兜底库均创建失败（不可恢复）：disk=\(originalError), memory=\(error)")
        }
    }

    public func lock() {
        if isBiometricsEnabled && isLoggedIn {
            isLocked = true
        }
    }

    public func unlockWithBiometrics() async {
        guard isLocked else { return }
        let success = await BiometricAuthManager.shared.authenticate(reason: "解锁 WorldCredit 查看财务数据")
        if success {
            isLocked = false
        }
    }

    #if DEBUG
    public func bootstrapUITestsIfNeeded() async {
        guard UITestConfiguration.isEnabled else {
            isUITestBootstrapCompleted = true
            return
        }
        if isUITestBootstrapCompleted { return }
        if let existing = uitestBootstrapTask {
            await existing.value
            return
        }
        let task = Task { @MainActor in
            await loadDemoData(onlyIfNeeded: true)
            refreshState.markLoaded(today: Date())
            isUITestBootstrapCompleted = true
        }
        uitestBootstrapTask = task
        await task.value
        uitestBootstrapTask = nil
    }
    #endif

    /// 一次会话只做一次首屏加载；切页和回到前台都复用内存快照。
    public func loadInitialDataIfNeeded() async {
        #if DEBUG
        if UITestConfiguration.isEnabled && !isUITestBootstrapCompleted {
            await bootstrapUITestsIfNeeded()
        }
        #endif
        await refreshState.loadInitialIfNeeded(
            isLoggedIn: { self.isLoggedIn },
            initialLoad: { epoch in
                guard await self.reloadData() else { return false }
                guard self.refreshState.isCurrent(epoch, isLoggedIn: self.isLoggedIn) else { return false }
                self.restorePayablesSnapshotIfNeeded()
                guard !UITestConfiguration.isEnabled,
                      !CommandLine.arguments.contains("--demo-mode") else { return true }
                await self.sync()
                guard self.refreshState.isCurrent(epoch, isLoggedIn: self.isLoggedIn) else { return false }
                await self.refreshPayables()
                guard self.refreshState.isCurrent(epoch, isLoggedIn: self.isLoggedIn) else { return false }
                await self.refreshDashboardRemote()
                guard self.refreshState.isCurrent(epoch, isLoggedIn: self.isLoggedIn) else { return false }
                await self.refreshUnreadNotificationCount()
                guard self.refreshState.isCurrent(epoch, isLoggedIn: self.isLoggedIn) else { return false }
                await self.refreshBillDrafts(silent: true)
                guard self.refreshState.isCurrent(epoch, isLoggedIn: self.isLoggedIn) else { return false }
                await self.loadReminderPreferences(silent: true)
                return true
            },
            dayRefresh: { epoch, now in
                await self.performBusinessDayRefresh(epoch: epoch, now: now)
            }
        )
    }

    /// 跨上海自然日时只刷新本地日期派生值和应付倒计时，不发起服务器同步。
    public func refreshForBusinessDayIfNeeded(now: Date = Date()) async {
        await refreshState.refreshBusinessDayIfNeeded(
            isLoggedIn: { self.isLoggedIn },
            now: now
        ) { epoch, day in
            await self.performBusinessDayRefresh(epoch: epoch, now: day)
        }
    }

    private func performBusinessDayRefresh(epoch: UUID, now: Date) async {
        guard await reloadData(today: now),
              refreshState.isCurrent(epoch, isLoggedIn: isLoggedIn) else { return }
        if !payables.isEmpty {
            payables = payables.map { Self.recalculatePayableStatus($0, today: now) }
        }
    }

    /// 按上海午夜唤醒；设备本地午夜通知无法覆盖海外时区。
    public func observeBusinessDayChanges() async {
        guard isLoggedIn else { return }
        let epoch = sessionEpoch
        await loadInitialDataIfNeeded()
        while refreshState.isCurrent(epoch, isLoggedIn: isLoggedIn) {
            await refreshForBusinessDayIfNeeded()
            guard refreshState.isCurrent(epoch, isLoggedIn: isLoggedIn) else { return }
            do {
                try await Task.sleep(for: .seconds(BillingDateCalculator.secondsUntilNextBusinessMidnight()))
            } catch { return }
        }
    }

    private func restorePayablesSnapshotIfNeeded() {
        guard payables.isEmpty,
              !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode"),
              let userId = currentUser?.id ?? UserDefaults.standard.string(forKey: Self.payablesOwnerKey),
              let cached = Self.loadPayablesSnapshot(userId: userId) else { return }
        payables = cached.map { Self.recalculatePayableStatus($0) }
    }

    @discardableResult
    public func reloadData(today: Date = Date()) async -> Bool {
        guard isLoggedIn, !Task.isCancelled else { return false }
        let epoch = sessionEpoch
        let token = UUID()
        reloadGeneration &+= 1
        var attemptGeneration = reloadGeneration
        inFlightReloads[token] = (epoch, attemptGeneration)
        defer { inFlightReloads.removeValue(forKey: token) }

        #if DEBUG
        await beforeLocalReload?()
        #endif

        while true {
            guard isLoggedIn, sessionEpoch == epoch, !Task.isCancelled else { return false }
            if attemptGeneration != reloadGeneration {
                reloadGeneration &+= 1
                attemptGeneration = reloadGeneration
                inFlightReloads[token] = (epoch, attemptGeneration)
            }
            do {
                let userId = currentUser?.id
                let sum = try await queryService.fetchDashboardSummary(today: today)
                // 只读一次全量账单，筛选与模式切换在内存完成。
                let allBillsList = try await queryService.fetchBills(filter: .all, today: today)
                let bList = allBillsList
                let cList = try await queryService.fetchCards(today: today)
                let dashboardList = try await queryService.fetchDashboardBills(today: today)
                let holders = try await queryService.fetchHolders()
                let localBanks = try await queryService.fetchBanks()
                let accountGroups = try await queryService.fetchCreditAccountGroups(today: today)
                let promoList = try await queryService.fetchPromos(activeOnly: true, asOf: today, includeUpcoming: true)
                let loadedDisplayConfig = try await queryService.fetchDisplayConfig(userId: userId)
                let offlinePayables = try await fetchOfflinePayablesFallback(today: today)
                let ledgerResult = (try? await opportunityQueryService.fetchLedger(userId: userId, today: today))
                    ?? (items: [], counts: [:])
                let localReminders = (try? await opportunityQueryService.fetchReminders(userId: userId, today: today)) ?? []
                let localTasks = (try? await opportunityQueryService.fetchTasks(today: today)) ?? []
                let rejectedNotices = await syncEngine.fetchRejectedNotices()

                // 读失败只保留旧值，不把同步状态静默重置为「0 待同步/从未同步」。
                let meta: (String?, Int, [[String: String]], Bool)? = try? await dbManager.dbWriter.read { db in
                    let lastSync = try SyncMeta.fetchOne(db, key: "last_synced_at")?.value
                    let outboxCount = try MutationOutbox.fetchCount(db)
                    let isolatedRaw = try SyncMeta.fetchOne(db, key: "sync_isolated_changes")?.value
                    let isolated: [[String: String]] = isolatedRaw.flatMap {
                        try? JSONDecoder().decode([[String: String]].self, from: Data($0.utf8))
                    } ?? []
                    let hasPrefRow: Bool
                    if let userId, !userId.isEmpty {
                        hasPrefRow = (try UserPreferenceRecord.fetchOne(db, key: userId)) != nil
                    } else {
                        hasPrefRow = try UserPreferenceRecord.fetchCount(db) > 0
                    }
                    return (lastSync, outboxCount, isolated, hasPrefRow)
                }
                guard isLoggedIn, sessionEpoch == epoch, !Task.isCancelled else { return false }

                if attemptGeneration != reloadGeneration {
                    // A newer reloadData started while our reads were in flight; never clobber newer state with stale reads.
                    if let finished = lastFinishedReload,
                       finished.epoch == epoch,
                       finished.generation >= reloadGeneration {
                        return finished.result
                    }
                    while isLoggedIn,
                          sessionEpoch == epoch,
                          !Task.isCancelled,
                          inFlightReloads.contains(where: { $0.key != token && $0.value.epoch == epoch && $0.value.generation > attemptGeneration }) {
                        try? await Task.sleep(for: .milliseconds(5))
                    }
                    if let finished = lastFinishedReload,
                       finished.epoch == epoch,
                       finished.generation >= reloadGeneration {
                        return finished.result
                    }
                    continue
                }

                self.summary = sum
                self.bills = bList
                self.allBills = allBillsList
                self.cards = cList
                self.dashboardBills = dashboardList
                self.dashboardHolders = holders
                if self.bankOptions.isEmpty && !localBanks.isEmpty {
                    self.bankOptions = localBanks.filter(\.isActive).map { BankOption(id: $0.id, name: $0.name) }
                }
                self.creditAccountGroups = accountGroups
                self.promos = promoList
                self.opportunityLedger = ledgerResult.items
                self.opportunityLedgerCounts = ledgerResult.counts
                self.opportunityReminders = localReminders
                self.opportunityTasks = localTasks
                self.syncRejectedNotices = rejectedNotices
                self.displayConfig = loadedDisplayConfig
                let hasSyncedDisplayConfig = (meta?.3 ?? false) || (loadedDisplayConfig != UserDisplayConfig())
                if hasSyncedDisplayConfig {
                    self.dashboardPrivacy = loadedDisplayConfig.privacyMode
                    self.dashboardCurrency = loadedDisplayConfig.defaultCurrency
                }
                if !UITestConfiguration.isEnabled,
                   !CommandLine.arguments.contains("--demo-mode"),
                   !hasRemotePayables,
                   !offlinePayables.isEmpty {
                    self.payables = offlinePayables
                }
                if self.dashboardAvailableCount == nil || !ledgerResult.items.isEmpty {
                    let localCount = (ledgerResult.counts[OpportunityAvailabilityStatus.availableToday.rawValue] ?? 0)
                        + (ledgerResult.counts[OpportunityAvailabilityStatus.expiringSoon.rawValue] ?? 0)
                        + (ledgerResult.counts[OpportunityAvailabilityStatus.claimable.rawValue] ?? 0)
                    if self.dashboardAvailableCount == nil {
                        self.dashboardAvailableCount = localCount
                    }
                }
                if self.dashboardReminders.isEmpty && !localReminders.isEmpty {
                    self.dashboardReminders = Self.mapToDashboardReminders(Array(localReminders.prefix(3)))
                }
                self.dashboardLoadError = nil
                self.refreshState.markLoaded(today: today)
                if let meta {
                    self.lastSyncedAt = meta.0
                    self.pendingSyncCount = meta.1
                    self.isolatedSyncChanges = meta.2
                }

                // 同步写入 Share Extension 轻量化脱敏卡片缓存
                let shareCards = cList.map { item in
                    ShareCardLite(
                        id: item.id,
                        bankName: item.bankName,
                        cardName: item.displayName,
                        last4: item.last4,
                        currency: item.product?.currency ?? "CNY",
                        holderName: item.holderName
                    )
                }
                ShareExtensionCacheStore.writeCards(shareCards)

                // 生成并更新 Apple Watch 与桌面组件快照（复用本次已查数据，避免重复查询）
                let snapshot = watchSnapshots.buildSnapshot(
                    summary: sum,
                    bills: bList,
                    cards: cList,
                    today: today,
                    displayCurrency: self.dashboardCurrency,
                    rates: self.dashboardRates,
                    payables: self.payables,
                    creditAccounts: accountGroups.map(\.account)
                )
                // 仅主线程写盘与传表前再二次校验会话未切号。
                if isLoggedIn, sessionEpoch == epoch, !Task.isCancelled {
                    try? saveWatchSnapshot(snapshot)
                    try? sendWatchSnapshot(snapshot)
                    #if canImport(WidgetKit)
                    WidgetCenter.shared.reloadAllTimelines()
                    #endif
                }
                reloadSequence &+= 1
                lastFinishedReload = (epoch, attemptGeneration, true)
                #if DEBUG
                if UITestConfiguration.isEnabled {
                    // 证据采集不得阻塞业务链路：放后台，失败也不影响 UI 测试主流程。
                    Task { await UITestConfiguration.recordMetadata() }
                }
                #endif
                return true
            } catch {
                guard isLoggedIn, sessionEpoch == epoch, !Task.isCancelled else { return false }
                if attemptGeneration != reloadGeneration {
                    if let finished = lastFinishedReload,
                       finished.epoch == epoch,
                       finished.generation >= reloadGeneration {
                        return finished.result
                    }
                    continue
                }
                dashboardLoadError = "本地数据加载失败：\(error.localizedDescription)"
                print("Failed to reload local data: \(error)")
                lastFinishedReload = (epoch, attemptGeneration, false)
                return false
            }
        }
    }

    public func refreshDashboard() async {
        isDashboardLoading = dashboardBills.isEmpty
        defer { isDashboardLoading = false }
        _ = await reloadData()
        await refreshPayables()
        await refreshDashboardRemote()
        await refreshUnreadNotificationCount()
    }

    public func refreshDashboardRemote() async {
        guard isLoggedIn, !UITestConfiguration.isEnabled else { return }
        let requestID = UUID()
        dashboardRequestID = requestID
        let credential = apiClient.token
        // 把在途请求登记到 dashboardRemoteTask：logout() 的 cancel() 才能真正取消，
        // 而不是只靠 requestID/token 守卫丢弃结果。
        let task = Task {
            await self.performDashboardRemoteFetch(requestID: requestID, credential: credential)
        }
        dashboardRemoteTask = task
        await task.value
    }

    private func performDashboardRemoteFetch(requestID: UUID, credential: String?) async {
        do {
            let user: SessionUser
            if let currentUser { user = currentUser }
            else { user = try await apiClient.fetchSessionUser() }
            guard dashboardRequestID == requestID, isLoggedIn, apiClient.token == credential else { return }
            currentUser = user
            await persistSyncOwner(user.id)
            let snapshot = await dashboardRemote.fetch(userId: user.id)
            guard dashboardRequestID == requestID, isLoggedIn, apiClient.token == credential,
                  currentUser?.id == user.id else { return }
            if let currency = snapshot.displayCurrency {
                dashboardCurrency = currency
                displayConfig.defaultCurrency = currency
            }
            if let privacy = snapshot.privacyMode {
                dashboardPrivacy = privacy
                displayConfig.privacyMode = privacy
            }
            if let remoteBanks: [BankOption] = try? await apiClient.rpc(module: "banks", function: "getBankNames"),
               !remoteBanks.isEmpty,
               dashboardRequestID == requestID, isLoggedIn {
                self.bankOptions = remoteBanks
            }
            let localAvailable = try? await opportunityQueryService.fetchTodayAvailableCount()
            dashboardAvailableCount = snapshot.availableCount ?? localAvailable
            let remoteReminders = snapshot.reminders ?? []
            if !remoteReminders.isEmpty {
                dashboardReminders = Array(remoteReminders.prefix(3))
            } else {
                let localReminders = (try? await opportunityQueryService.fetchReminders(userId: user.id)) ?? []
                dashboardReminders = Self.mapToDashboardReminders(Array(localReminders.prefix(3)))
            }
            if let rates = snapshot.exchangeRates {
                dashboardRates = FxRates(base: rates.base, rates: rates.rates,
                                         timestamp: rates.timestamp, fetchedAt: rates.fetchedAt.timeIntervalSince1970 * 1000)
            } else { dashboardRates = nil }
            dashboardRemoteErrors = snapshot.failures
                .sorted { $0.key.rawValue < $1.key.rawValue }
                .map { "\($0.key.rawValue) 暂不可用：\($0.value.message)" }
        } catch {
            guard dashboardRequestID == requestID, apiClient.token == credential else { return }
            dashboardRemoteErrors = ["首页在线信息暂不可用：\(error.localizedDescription)"]
            dashboardAvailableCount = try? await opportunityQueryService.fetchTodayAvailableCount()
            let localReminders = (try? await opportunityQueryService.fetchReminders(userId: currentUser?.id)) ?? []
            dashboardReminders = Self.mapToDashboardReminders(Array(localReminders.prefix(3)))
        }
    }

    /// 拉取固定支出列表；失败降级为缓存或兜底数据，不抛出异常阻塞界面。
    // MARK: - Payables Cache & Recalculation Helpers
    /// 敏感财务快照不用 UserDefaults（未加密 plist 随备份导出）：
    /// 改存 Application Support 下带 NSFileProtectionComplete 的专属文件。
    /// 快照归属记录：401 会话过期后直接换号登录不经过 logout（currentUser 已为 nil），
    /// per-user 文件只能靠 owner 记录定位清理。
    private static let payablesOwnerKey = "worldcredit_cached_payables_owner"

    private static var payablesCacheDirectory: URL? {
        let fm = FileManager.default
        guard let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
        let dir = base.appendingPathComponent("PayablesCache", isDirectory: true)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            return dir
        } catch { return nil }
    }

    private static func payablesCacheURL(userId: String) -> URL? {
        payablesCacheDirectory?.appendingPathComponent("\(userId).json")
    }

    /// 快照写入（原子落盘 + .completeFileProtection）。
    private static func savePayablesSnapshot(_ items: [PayableItem], userId: String) {
        guard let url = payablesCacheURL(userId: userId),
              let data = try? JSONEncoder().encode(items) else { return }
        try? data.write(to: url, options: [.atomic, .completeFileProtection])
        UserDefaults.standard.set(userId, forKey: payablesOwnerKey)
    }

    private static func loadPayablesSnapshot(userId: String) -> [PayableItem]? {
        guard let url = payablesCacheURL(userId: userId),
              let data = try? Data(contentsOf: url),
              let items = try? JSONDecoder().decode([PayableItem].self, from: data),
              !items.isEmpty else { return nil }
        return items
    }

    public static func payablesCacheKey(userId: String) -> String {
        "worldcredit_cached_payables_\(userId)"
    }

    /// 清理旧版本全局未隔离的遗留缓存 key（混淆 key 与明文 key 都清）。
    /// login/loginWithGoogle/init/logout 共用，保证换号/冷启动路径不残留前任用户快照。
    public static func clearLegacyPayablesCaches(preserveCurrentOwnerSnapshot: Bool = false) {
        let defaults = UserDefaults.standard
        // 旧版全局明文/混淆 key
        defaults.removeObject(forKey: "worldcredit_cached_payables")
        defaults.removeObject(forKey: "worldcredit_cached_payables")
        if let owner = defaults.string(forKey: payablesOwnerKey) {
            defaults.removeObject(forKey: payablesCacheKey(userId: owner))
            if !preserveCurrentOwnerSnapshot {
                if let url = payablesCacheURL(userId: owner) {
                    try? FileManager.default.removeItem(at: url)
                }
                defaults.removeObject(forKey: payablesOwnerKey)
            }
        }
        // 前缀扫清：不依赖 owner 完整性
        defaults.dictionaryRepresentation().keys
            .filter { $0.hasPrefix("worldcredit_cached_payables_") }
            .forEach { defaults.removeObject(forKey: $0) }
    }

    public static func recalculatePayableStatus(_ item: PayableItem, today: Date = Date()) -> PayableItem {
        let cal = BillingDateCalculator.businessCalendar
        let parts = item.dueDate.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return item }
        let comp = DateComponents(year: parts[0], month: parts[1], day: parts[2])
        guard let targetDate = cal.date(from: comp) else { return item }
        let diff = BillingDateCalculator.diffInCalendarDays(target: targetDate, today: today)
        let status: PayableStatus
        if item.isSettled {
            status = .paid
        } else if diff < 0 {
            status = .overdue
        } else {
            status = .unpaid
        }
        return PayableItem(
            id: item.id,
            createdBy: item.createdBy,
            name: item.name,
            category: item.category,
            amount: item.amount,
            currency: item.currency,
            dueDay: item.dueDay,
            holderId: item.holderId,
            bankName: item.bankName,
            note: item.note,
            bankAccount: item.bankAccount,
            period: item.period,
            dueDate: item.dueDate,
            daysUntilDue: diff,
            paidAmount: item.paidAmount,
            status: status,
            customCategory: item.customCategory,
            cycleType: item.cycleType,
            cycleMonths: item.cycleMonths,
            dueMonth: item.dueMonth,
            anchorPeriod: item.anchorPeriod
        )
    }

    private func fetchOfflinePayablesFallback(today: Date) async throws -> [PayableItem] {
        let records = try await queryService.fetchRecurringPayablesFromDB(activeOnly: true)
        guard !records.isEmpty else { return [] }
        let payments = try await dbManager.dbWriter.read { db in
            try RecurringPayablePaymentRecord.fetchAll(db)
        }
        var paidByKey: [String: Double] = [:]
        for p in payments {
            paidByKey["\(p.payableId)|\(p.period)", default: 0.0] += p.amount
        }

        let cal = BillingDateCalculator.businessCalendar
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd"
        df.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? .current

        return records.map { record in
            let cycleType = PayableCycleType(rawValue: record.cycleType) ?? .monthly
            let category = PayableCategory(rawValue: record.category) ?? .other
            var period = Self.offlinePayablePeriod(for: record, cycleType: cycleType, today: today, calendar: cal)
            var paidAmount = paidByKey["\(record.id)|\(period)", default: 0.0]
            let settled = record.amount > 0 && paidAmount >= record.amount - 0.01
            let nextPeriod = Self.offlineNextPayablePeriod(from: period, record: record, cycleType: cycleType)
            if settled,
               let nextDue = Self.offlinePayableDueDate(dueDay: record.dueDay, period: nextPeriod, calendar: cal),
               BillingDateCalculator.diffInCalendarDays(target: nextDue, today: today) < 30 {
                period = nextPeriod
                paidAmount = paidByKey["\(record.id)|\(nextPeriod)", default: 0.0]
            }
            let targetDate = Self.offlinePayableDueDate(dueDay: record.dueDay, period: period, calendar: cal) ?? today
            let dueDateStr = df.string(from: targetDate)
            let diff = BillingDateCalculator.diffInCalendarDays(target: targetDate, today: today)
            let status: PayableStatus
            if record.amount > 0 && paidAmount >= record.amount - 0.01 {
                status = .paid
            } else if diff < 0 {
                status = .overdue
            } else {
                status = .unpaid
            }
            return PayableItem(
                id: record.id,
                createdBy: record.createdBy,
                name: record.name,
                category: category,
                amount: record.amount,
                currency: record.currency,
                dueDay: record.dueDay,
                holderId: record.holderId,
                bankName: record.bankName,
                note: record.note,
                bankAccount: record.bankAccount,
                period: period,
                dueDate: dueDateStr,
                daysUntilDue: diff,
                paidAmount: paidAmount,
                status: status,
                customCategory: record.customCategory,
                cycleType: cycleType,
                cycleMonths: record.cycleMonths,
                dueMonth: record.dueMonth,
                anchorPeriod: record.anchorPeriod
            )
        }
    }

    private static func parsePayableYearMonth(_ raw: String?) -> (year: Int, month: Int)? {
        guard let raw else { return nil }
        let parts = raw.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "-")
        guard parts.count == 2, let year = Int(parts[0]), let month = Int(parts[1]),
              (1970...2100).contains(year), (1...12).contains(month) else {
            return nil
        }
        return (year, month)
    }

    private static func formatPayableYearMonth(year: Int, month: Int) -> String {
        String(format: "%04d-%02d", year, month)
    }

    private static func addMonthsToPayablePeriod(_ period: String, months: Int) -> String {
        guard let parsed = parsePayableYearMonth(period) else { return period }
        let total = parsed.year * 12 + (parsed.month - 1) + months
        let nextYear = total / 12
        let nextMonth = (total % 12) + 1
        return formatPayableYearMonth(year: nextYear, month: nextMonth)
    }

    private static func offlinePayablePeriod(
        for record: RecurringPayableRecord,
        cycleType: PayableCycleType,
        today: Date,
        calendar: Calendar
    ) -> String {
        let todayYear = calendar.component(.year, from: today)
        let todayMonth = calendar.component(.month, from: today)
        let currentPeriod = formatPayableYearMonth(year: todayYear, month: todayMonth)

        switch cycleType {
        case .monthly:
            return currentPeriod
        case .yearly:
            let parsedAnchor = parsePayableYearMonth(record.anchorPeriod)
            let dueMonth = record.dueMonth.flatMap { (1...12).contains($0) ? $0 : nil }
                ?? parsedAnchor?.month
                ?? todayMonth
            let anchorYear = (parsedAnchor?.month == dueMonth ? parsedAnchor?.year : nil) ?? todayYear
            let diffMonths = (todayYear - anchorYear) * 12 + (todayMonth - dueMonth)
            if diffMonths < 0 {
                return formatPayableYearMonth(year: anchorYear, month: dueMonth)
            }
            return formatPayableYearMonth(year: anchorYear + (diffMonths / 12), month: dueMonth)
        case .everyNMonths:
            let step = record.cycleMonths >= 2 ? record.cycleMonths : 1
            guard step > 1 else { return currentPeriod }
            let anchor = parsePayableYearMonth(record.anchorPeriod) ?? (todayYear, todayMonth)
            let anchorStr = formatPayableYearMonth(year: anchor.year, month: anchor.month)
            let diffMonths = (todayYear - anchor.year) * 12 + (todayMonth - anchor.month)
            if diffMonths < 0 { return anchorStr }
            let cyclesElapsed = diffMonths / step
            return addMonthsToPayablePeriod(anchorStr, months: cyclesElapsed * step)
        }
    }

    private static func offlineNextPayablePeriod(
        from period: String,
        record: RecurringPayableRecord,
        cycleType: PayableCycleType
    ) -> String {
        switch cycleType {
        case .monthly:
            return addMonthsToPayablePeriod(period, months: 1)
        case .yearly:
            let parsed = parsePayableYearMonth(period)
            let year = parsed?.year ?? 2026
            let month = record.dueMonth.flatMap { (1...12).contains($0) ? $0 : nil } ?? parsed?.month ?? 1
            return formatPayableYearMonth(year: year + 1, month: month)
        case .everyNMonths:
            let step = record.cycleMonths >= 2 ? record.cycleMonths : 1
            return addMonthsToPayablePeriod(period, months: step)
        }
    }

    private static func offlinePayableDueDate(dueDay: Int, period: String, calendar: Calendar) -> Date? {
        guard let parsed = parsePayableYearMonth(period) else { return nil }
        var comp = DateComponents()
        comp.year = parsed.year
        comp.month = parsed.month
        comp.day = 1
        guard let monthStart = calendar.date(from: comp) else { return nil }
        return BillingDateCalculator.getActualBillingDate(billingDay: max(1, min(31, dueDay)), month: monthStart)
    }

    /// 服务端判定会话失效（401）时落地到未登录态：本地 DB 保留，
    /// 用户重新登录后 sync 自动恢复数据。
    /// 注意不要清 Keychain——token 本身已失效，删除操作无意义且可能与在途请求竞态。
    private func handleSessionExpired() {
        guard isLoggedIn else { return }
        let expiredUserID = currentUser?.id
        advanceSession()
        dashboardRequestID = UUID()
        dashboardRemoteTask?.cancel()
        isLoggedIn = false
        currentUser = nil
        isSyncing = false
        summary = nil
        bills = []
        allBills = []
        cards = []
        dashboardBills = []
        dashboardHolders = []
        bankOptions = []
        creditAccountGroups = []
        promos = []
        displayConfig = UserDisplayConfig()
        displayConfigRevision += 1
        isolatedSyncChanges = []
        showingCreateBillSheet = false
        showingCreateCardSheet = false
        hasRemotePayables = false
        dashboardCurrency = "CNY"
        dashboardPrivacy = UITestConfiguration.isEnabled ? false : true
        dashboardRates = nil
        dashboardAvailableCount = nil
        dashboardReminders = []
        dashboardRemoteErrors = []
        payables = []
        payablesError = nil
        payablePayments = [:]
        expandedPayableIds = []
        payableHistoryErrors = []
        payableHistoryRevision = [:]
        payableHistoryStale = []
        notifications = []
        unreadNotificationCount = 0
        totalNotificationCount = 0
        isLoadingNotifications = false
        isLoadingMoreNotifications = false
        hasMoreNotifications = false
        notificationsError = nil
        pendingOpenNotifications = false
        pendingWebDestination = nil
        billDrafts = []
        isLoadingBillDrafts = false
        billDraftsError = nil
        pendingOpenDraftsInbox = false
        pendingDraftIdToConfirm = nil
        ShareExtensionCacheStore.clear()
        pendingBenefitsRoute = nil
        pendingBenefitsAction = nil
        opportunityLedger = []
        opportunityLedgerCounts = [:]
        opportunityCalendarEvents = []
        opportunityReminders = []
        opportunityTasks = []
        syncRejectedNotices = []
        currentNotificationFilter = "all"
        reminderPreferences = UserReminderPreferences()
        lastConfirmedReminderPreferences = nil
        reminderPrefsRevision += 1
        reminderPrefsSaveTail = nil
        notificationRescheduleRevision += 1
        notificationRescheduleTask?.cancel()
        notificationRescheduleTask = nil
        isSavingReminderPreferences = false
        reminderPreferencesError = nil
        lastSyncError = nil
        // 401 会话过期不走完整 logout：per-user 快照靠 owner 记录在这里补清，
        // 否则下一个账号直接 login 时前任财务快照残留磁盘
        if let expiredUserID {
            if let url = Self.payablesCacheURL(userId: expiredUserID) {
                try? FileManager.default.removeItem(at: url)
            }
            UserDefaults.standard.removeObject(forKey: Self.payablesCacheKey(userId: expiredUserID))
        }
        Self.clearLegacyPayablesCaches()
        // 引擎失效防止在途请求以旧会话写回；本地 SQLite 不清（重登后 pull 恢复）。
        syncEngine.invalidateSession()
        syncEngine = SyncEngine(dbManager: dbManager, apiClient: apiClient)
    }

    private static func conciseDatabaseError(_ error: Error) -> String {
        let compact = String(describing: error)
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if compact.count <= 120 { return compact }
        return String(compact.prefix(117)) + "..."
    }

    private enum SilentRefreshOutcome {
        case refreshed
        case expired
        case transientFailure(Error)
    }

    private nonisolated static let syncOwnerMetaKey = "sync_owner_user_id"
    private nonisolated static let syncLogger = Logger(subsystem: "com.chunfenshijie.worldcredit", category: "AppState.Sync")

    private static func isUnauthorizedError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == "ApiClient" && nsError.code == 401
    }

    private func loadSyncOwner() async -> String? {
        try? await dbManager.dbWriter.read { db in
            try SyncMeta.fetchOne(db, key: Self.syncOwnerMetaKey)?.value
        }
    }

    private func persistSyncOwner(_ userId: String) async {
        guard !userId.isEmpty else { return }
        try? await dbManager.dbWriter.write { db in
            try SyncMeta(key: Self.syncOwnerMetaKey, value: userId).save(db)
        }
    }

    /// access token 过期（401）时的处理：先尝试静默续期（refresh token 一次性轮换），
    /// 成功则重放原操作；仅当服务端明确拒认（401）或本地无 refresh token 时落地到登录页，
    /// 弱网/超时/5xx 等瞬态异常保留登录态与本地数据。
    private func trySilentRefresh(failedToken: String? = nil) async -> SilentRefreshOutcome {
        guard apiClient.refreshToken != nil else {
            handleSessionExpired()
            return .expired
        }
        do {
            let user = try await apiClient.refreshSession(failedToken: failedToken)
            currentUser = user
            isLoggedIn = true
            await persistSyncOwner(user.id)
            return .refreshed
        } catch {
            if Self.isUnauthorizedError(error) {
                handleSessionExpired()
                return .expired
            }
            return .transientFailure(error)
        }
    }

    public func refreshPayables() async {
        await refreshPayables(allowRefreshRetry: true)
    }

    private func refreshPayables(allowRefreshRetry: Bool) async {
        // 演示模式（--demo-mode）与 UI 测试都不拉在线固定支出：
        // 演示下 fetchSessionUser 必然失败，会污染特意清空的干净演示状态
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else { return }
        let epoch = sessionEpoch
        let token = apiClient.token
        // 会话级 401（Keychain 恢复中/token 过期）不是网络降级：不进入 payablesError
        // 降级横幅误导用户；静默跳过，待 sync()/重新登录后自然恢复
        guard token != nil else { return }
        // catch 分支的缓存兑底 key 依赖 userId；冷启动 currentUser 尚为 nil 且离线时
        // fetchSessionUser 必败，用持久化的 lastUserId 兑底（否则离线永远看不到本地快照）
        var fallbackUserId = currentUser?.id
            ?? UserDefaults.standard.string(forKey: Self.payablesOwnerKey)
        do {
            let user: SessionUser
            if let currentUser { user = currentUser }
            else { user = try await apiClient.fetchSessionUser() }
            guard sessionEpoch == epoch, apiClient.token == token else { return }
            currentUser = user
            fallbackUserId = user.id
            await persistSyncOwner(user.id)

            let items = try await payablesService.fetchPayables(userId: user.id)
            guard sessionEpoch == epoch, apiClient.token == token else { return }

            hasRemotePayables = true
            payables = items
            payablesError = nil
            // 服务端列表已重取：先作废所有在途历史请求（否则其回调会把刷新前的旧数据写回），
            // 再把已展开行标记为待重取，由视图按需拉取。
            for id in expandedPayableIds {
                payableHistoryRevision[id] = (payableHistoryRevision[id] ?? 0) + 1
            }
            payablePayments = [:]
            payableHistoryErrors = []
            payableHistoryStale = expandedPayableIds

            // 空结果 = 用户删空了固定支出：移除快照（否则「删空后重启+离线」会复活已删条目）；
            // 服务端瞬时异常返回空列表的窗口极窄且下次在线刷新即自愈，不值得为它保留陈旧快照。
            // 变化才写盘：高频路径避免重复序列化与磁盘写入。
            if items.isEmpty {
                if let url = Self.payablesCacheURL(userId: user.id) {
                    try? FileManager.default.removeItem(at: url)
                }
                UserDefaults.standard.removeObject(forKey: Self.payablesCacheKey(userId: user.id))
            } else if let existing = Self.loadPayablesSnapshot(userId: user.id), existing == items {
                // 内容未变，只刷新 owner 归属
                UserDefaults.standard.set(user.id, forKey: Self.payablesOwnerKey)
            } else {
                Self.savePayablesSnapshot(items, userId: user.id)
            }
            try? await rescheduleLocalNotifications()
        } catch is CancellationError {
            return
        } catch let urlError as URLError where urlError.code == .cancelled {
            // 下拉刷新松手/离页时系统取消任务：不是故障，不写降级横幅
            return
        } catch {
            guard sessionEpoch == epoch, apiClient.token == token else { return }
            // 401 = access token 过期：先静默续期，成功则重拉（单次）；续期明确失效回登录页，瞬态异常保留会话并提示降级
            if Self.isUnauthorizedError(error) {
                guard allowRefreshRetry else {
                    handleSessionExpired()
                    return
                }
                switch await trySilentRefresh(failedToken: token) {
                case .refreshed:
                    await refreshPayables(allowRefreshRetry: false)
                case .expired:
                    break
                case .transientFailure(let refreshError):
                    self.payablesError = refreshError.localizedDescription
                }
                return
            }
            self.payablesError = error.localizedDescription

            // 网络失败时优先保留内存中已有的数据；若内存为空则尝试读取本用户的有效本地快照并重算倒计时，再兜底读本地 DB
            if payables.isEmpty, let userId = fallbackUserId,
               let cached = Self.loadPayablesSnapshot(userId: userId) {
                payables = cached.map { Self.recalculatePayableStatus($0) }
            } else if payables.isEmpty,
                      let dbFallback = try? await fetchOfflinePayablesFallback(today: Date()),
                      !dbFallback.isEmpty {
                payables = dbFallback
            }
        }
    }

    /// 仅供演示模式和 UI 测试使用的虚拟示例数据（杜绝真实生产数据和内部真实持卡人信息泄露）
    public static func generateDemoPayables(today: Date = Date()) -> [PayableItem] {
        let cal = BillingDateCalculator.businessCalendar
        let currentYear = cal.component(.year, from: today)
        let currentMonth = cal.component(.month, from: today)
        let currentDay = cal.component(.day, from: today)

        func makeItem(
            id: String,
            name: String,
            category: PayableCategory,
            amount: Double,
            dueDay: Int,
            holderId: String? = nil,
            note: String? = nil,
            bankAccount: String? = nil
        ) -> PayableItem {
            var targetYear = currentYear
            var targetMonth = currentMonth
            if currentDay > dueDay {
                targetMonth += 1
                if targetMonth > 12 {
                    targetMonth = 1
                    targetYear += 1
                }
            }

            let period = String(format: "%04d-%02d", targetYear, targetMonth)
            let comp = DateComponents(year: targetYear, month: targetMonth, day: dueDay)
            let targetDate = cal.date(from: comp) ?? today
            let targetDueDateStr = String(format: "%04d-%02d-%02d", targetYear, targetMonth, dueDay)
            let diff = BillingDateCalculator.diffInCalendarDays(target: targetDate, today: today)

            return PayableItem(
                id: id,
                createdBy: "demo-user-id",
                name: name,
                category: category,
                amount: amount,
                currency: "CNY",
                dueDay: dueDay,
                holderId: holderId,
                note: note,
                bankAccount: bankAccount,
                period: period,
                dueDate: targetDueDateStr,
                daysUntilDue: diff,
                paidAmount: 0.0,
                status: diff < 0 ? .overdue : .unpaid
            )
        }

        let mortgage = makeItem(
            id: "demo-payable-mortgage",
            name: "房贷",
            category: .loan,
            amount: 3500.0,
            dueDay: 2,
            holderId: "demo-holder-c544",
            note: "房贷按月还款"
        )

        let lightning = makeItem(
            id: "demo-payable-lightning",
            name: "闪电贷",
            category: .loan,
            amount: 800.0,
            dueDay: 3,
            holderId: "demo-holder-3fb2",
            note: "按期应还借款"
        )

        let creditLoan = makeItem(
            id: "demo-payable-credit-loan",
            name: "个人信用贷",
            category: .loan,
            amount: 900.0,
            dueDay: 21,
            note: "按期应还借款"
        )

        return [mortgage, lightning, creditLoan]
    }

    private func persistPayablesLocally(_ items: [PayableItem]) {
        guard let userId = currentUser?.id ?? UserDefaults.standard.string(forKey: Self.payablesOwnerKey),
              !userId.isEmpty else { return }
        if items.isEmpty {
            if let url = Self.payablesCacheURL(userId: userId) {
                try? FileManager.default.removeItem(at: url)
            }
            UserDefaults.standard.removeObject(forKey: Self.payablesCacheKey(userId: userId))
        } else {
            Self.savePayablesSnapshot(items, userId: userId)
        }
    }

    private func upsertPayableLocally(_ item: PayableItem) {
        if let idx = payables.firstIndex(where: { $0.id == item.id }) {
            payables[idx] = item
        } else {
            payables.append(item)
        }
        hasRemotePayables = true
        payablesError = nil
        persistPayablesLocally(payables)
    }

    /// 登记固定支出当期还款，返回后即时更新本地列表并在后台异步刷新。
    public func payPayable(_ item: PayableItem, amount: Double) async throws {
        let updated = try await payablesService.pay(payableId: item.id, amount: amount)
        // 新还款落库：递增版本号作废在途请求；本地立即替换为最新返回值
        payableHistoryRevision[item.id] = (payableHistoryRevision[item.id] ?? 0) + 1
        payablePayments[item.id] = nil
        payableHistoryErrors.remove(item.id)
        if expandedPayableIds.contains(item.id) {
            payableHistoryStale.insert(item.id)
        }
        upsertPayableLocally(updated)
        try? await rescheduleLocalNotifications()
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.refreshPayables()
            await self.refreshUnreadNotificationCount()
        }
    }

    public func savePayable(_ draft: PayableDraft, existing: PayableItem?) async throws {
        let saved: PayableItem
        if let existing {
            saved = try await payablesService.update(
                payableId: existing.id, draft: draft, originalCurrency: existing.currency)
        } else {
            let user: SessionUser
            if let currentUser { user = currentUser }
            else { user = try await apiClient.fetchSessionUser() }
            saved = try await payablesService.create(userId: user.id, draft: draft)
        }
        upsertPayableLocally(saved)
        try? await rescheduleLocalNotifications()
        Task { @MainActor [weak self] in
            await self?.refreshPayables()
        }
    }

    /// 展开/收起某笔固定支出的历史；首次展开才拉取，失败保留空列表供重试。
    public func togglePayableHistory(_ payableId: String) async {
        if expandedPayableIds.contains(payableId) {
            expandedPayableIds.remove(payableId)
            return
        }
        expandedPayableIds.insert(payableId)
        guard payablePayments[payableId] == nil else { return }
        await loadPayableHistory(payableId)
    }

    /// 该行历史是否需要重新拉取（刷新后清空缓存但保持展开）。
    public func isPayableHistoryStale(_ payableId: String) -> Bool {
        payableHistoryStale.contains(payableId)
    }

    /// 错误态点击「重试」：保持展开，直接重拉。
    public func retryPayableHistory(_ payableId: String) async {
        expandedPayableIds.insert(payableId)
        await loadPayableHistory(payableId)
    }

    private func loadPayableHistory(_ payableId: String) async {
        // 演示模式与 UI 测试不访问在线固定支出，历史同样跳过
        guard !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else {
            payablePayments[payableId] = []
            return
        }
        let revision = (payableHistoryRevision[payableId] ?? 0) + 1
        payableHistoryRevision[payableId] = revision
        // 重试在途：先清旧错误，UI 显示「加载中」而不是上次的失败文案
        payableHistoryErrors.remove(payableId)
        do {
            let records = try await payablesService.fetchPayments(payableId: payableId)
            // 拉取在途期间发生还款会递增版本号，过期响应丢弃
            guard payableHistoryRevision[payableId] == revision else { return }
            payablePayments[payableId] = records
            payableHistoryErrors.remove(payableId)
            payableHistoryStale.remove(payableId)
        } catch is CancellationError {
            // 视图取消（收起/离屏）：不是失败，保持待重取状态
            guard payableHistoryRevision[payableId] == revision else { return }
            payablePayments[payableId] = nil
            payableHistoryStale.insert(payableId)
        } catch let urlError as URLError where urlError.code == .cancelled {
            guard payableHistoryRevision[payableId] == revision else { return }
            payablePayments[payableId] = nil
            payableHistoryStale.insert(payableId)
        } catch {
            guard payableHistoryRevision[payableId] == revision else { return }
            // 保持「未加载」以便下次展开重试，并记录错误供 UI 展示；
            // 同时清 stale，否则 stale 分支会反复自动重试形成死循环
            payablePayments[payableId] = nil
            payableHistoryErrors.insert(payableId)
            payableHistoryStale.remove(payableId)
        }
    }

    public func deletePayable(_ item: PayableItem) async throws {
        try await payablesService.delete(payableId: item.id)
        payablePayments[item.id] = nil
        expandedPayableIds.remove(item.id)
        payableHistoryErrors.remove(item.id)
        payableHistoryRevision[item.id] = nil
        payableHistoryStale.remove(item.id)
        payables.removeAll { $0.id == item.id }
        persistPayablesLocally(payables)
        try? await rescheduleLocalNotifications()
        Task { @MainActor [weak self] in
            await self?.refreshPayables()
        }
    }

    public func setDashboardPrivacy(_ enabled: Bool) async {
        await updateDisplayConfig { $0.privacyMode = enabled }
    }

    // MARK: - Notifications & Reminder Preferences

    private func rescheduleLocalNotifications() async throws {
        guard !UITestConfiguration.isEnabled else { return }
        let epoch = sessionEpoch
        notificationRescheduleRevision += 1
        let revision = notificationRescheduleRevision
        let previousTask = notificationRescheduleTask

        let task = Task<Void, Error> { @MainActor [weak self] in
            _ = await previousTask?.value
            guard let self, self.sessionEpoch == epoch, self.notificationRescheduleRevision == revision else {
                return
            }
            do {
                try await self.notificationScheduler.rescheduleAll(
                    payables: self.payables,
                    preferences: self.reminderPreferences
                )
            } catch {
                let nsError = error as NSError
                if nsError.domain == UNErrorDomain &&
                    nsError.code == UNError.Code.notificationsNotAllowed.rawValue {
                    Self.syncLogger.info("Skipped local notification reschedule: notifications not allowed")
                    return
                }
                throw error
            }
        }
        notificationRescheduleTask = Task<Void, Never> {
            _ = try? await task.value
        }
        try await task.value
    }

    /// Runs notification rescheduling asynchronously after local DB mutations so modal
    /// sheets and action buttons never stall waiting on UserNotificationsDaemon IPC.
    private func scheduleLocalNotificationReschedule(errorMessagePrefix: String? = nil) {
        guard !UITestConfiguration.isEnabled else { return }
        let epoch = sessionEpoch
        notificationRescheduleRevision += 1
        let revision = notificationRescheduleRevision
        let previousTask = notificationRescheduleTask

        notificationRescheduleTask = Task<Void, Never> { @MainActor [weak self] in
            _ = await previousTask?.value
            guard let self, self.sessionEpoch == epoch, self.notificationRescheduleRevision == revision else {
                return
            }
            do {
                try await self.notificationScheduler.rescheduleAll(
                    payables: self.payables,
                    preferences: self.reminderPreferences
                )
            } catch is CancellationError {
                return
            } catch {
                guard self.sessionEpoch == epoch else { return }
                if let errorMessagePrefix {
                    self.lastSyncError = "\(errorMessagePrefix)：\(error.localizedDescription)"
                }
                print("提醒更新失败：\(error)")
            }
        }
    }

    public func refreshUnreadNotificationCount() async {
        await refreshUnreadNotificationCount(allowRefreshRetry: true)
    }

    private func refreshUnreadNotificationCount(allowRefreshRetry: Bool) async {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode"),
              apiClient.token != nil else { return }
        let epoch = sessionEpoch
        let credential = apiClient.token
        do {
            let count = try await notificationsRemote.fetchUnreadCount()
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential else { return }
            unreadNotificationCount = max(0, count)
        } catch is CancellationError {
            return
        } catch let urlError as URLError where urlError.code == .cancelled {
            return
        } catch {
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential else { return }
            if Self.isUnauthorizedError(error) {
                guard allowRefreshRetry else {
                    handleSessionExpired()
                    return
                }
                if case .refreshed = await trySilentRefresh(failedToken: credential) {
                    await refreshUnreadNotificationCount(allowRefreshRetry: false)
                }
            }
        }
    }

    public func loadNotifications(filter: String = "all", syncToday: Bool = true) async {
        await loadNotifications(filter: filter, syncToday: syncToday, allowRefreshRetry: true)
    }

    private func loadNotifications(filter: String, syncToday: Bool, allowRefreshRetry: Bool) async {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode"),
              apiClient.token != nil else { return }
        let epoch = sessionEpoch
        let credential = apiClient.token
        currentNotificationFilter = filter
        isLoadingNotifications = true
        isLoadingMoreNotifications = false
        notificationsError = nil
        defer {
            if sessionEpoch == epoch {
                isLoadingNotifications = false
            }
        }
        do {
            let page = try await notificationsRemote.fetchNotifications(
                filter: filter,
                limit: notificationPageSize,
                offset: 0,
                syncToday: syncToday
            )
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential,
                  currentNotificationFilter == filter else { return }
            notifications = page.items
            unreadNotificationCount = max(0, page.unreadCount)
            totalNotificationCount = max(0, page.totalCount)
            let expectedTotal = filter == "unread" ? page.unreadCount : page.totalCount
            hasMoreNotifications = page.items.count >= notificationPageSize && page.items.count < expectedTotal
        } catch is CancellationError {
            return
        } catch let urlError as URLError where urlError.code == .cancelled {
            return
        } catch {
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential else { return }
            if Self.isUnauthorizedError(error) {
                guard allowRefreshRetry else {
                    handleSessionExpired()
                    return
                }
                switch await trySilentRefresh(failedToken: credential) {
                case .refreshed:
                    await loadNotifications(filter: filter, syncToday: syncToday, allowRefreshRetry: false)
                case .expired:
                    break
                case .transientFailure(let refreshError):
                    notificationsError = refreshError.localizedDescription
                }
                return
            }
            if let localPage = try? await opportunityQueryService.fetchLocalNotifications(
                category: filter == "unread" ? "all" : filter,
                unreadOnly: filter == "unread",
                limit: notificationPageSize,
                offset: 0
            ) {
                notifications = localPage.items
                unreadNotificationCount = max(0, localPage.unreadCount)
                totalNotificationCount = max(0, localPage.totalCount)
                hasMoreNotifications = false
                notificationsError = nil
            } else {
                notificationsError = error.localizedDescription
            }
        }
    }

    public func loadMoreNotifications() async {
        guard isLoggedIn,
              !isLoadingNotifications,
              !isLoadingMoreNotifications,
              hasMoreNotifications,
              !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode"),
              apiClient.token != nil else { return }
        let epoch = sessionEpoch
        let credential = apiClient.token
        let activeFilter = currentNotificationFilter
        let offset = notifications.count
        isLoadingMoreNotifications = true
        defer {
            if sessionEpoch == epoch {
                isLoadingMoreNotifications = false
            }
        }
        do {
            let page = try await performWithSilentRefresh {
                try await self.notificationsRemote.fetchNotifications(
                    filter: activeFilter,
                    limit: self.notificationPageSize,
                    offset: offset,
                    syncToday: false
                )
            }
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential,
                  currentNotificationFilter == activeFilter else { return }
            var existingIds = Set(notifications.map(\.id))
            let appended = page.items.filter { existingIds.insert($0.id).inserted }
            notifications.append(contentsOf: appended)
            unreadNotificationCount = max(0, page.unreadCount)
            totalNotificationCount = max(0, page.totalCount)
            let expectedTotal = activeFilter == "unread" ? page.unreadCount : page.totalCount
            hasMoreNotifications = page.items.count >= notificationPageSize && notifications.count < expectedTotal
        } catch is CancellationError {
            return
        } catch let urlError as URLError where urlError.code == .cancelled {
            return
        } catch {
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential else { return }
            notificationsError = error.localizedDescription
        }
    }

    public func handleNotificationRoute(_ rawUrl: String) {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"), !trimmed.hasPrefix("//") else { return }
        let components = URLComponents(string: trimmed)
        let noQuery = trimmed
            .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first
            .map(String.init) ?? trimmed
        let path = noQuery
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first
            .map(String.init) ?? noQuery
        let queryItems = components?.queryItems ?? []
        func queryValue(_ name: String) -> String? {
            guard let raw = queryItems.first(where: { $0.name == name })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines),
                !raw.isEmpty else {
                return nil
            }
            return raw
        }

        let accountIdQuery = queryValue("account_id")
        let actionQuery = queryValue("action")
        let eventKeyQuery = queryValue("event_key")
        let taskCycleIdQuery = queryValue("task_cycle_id")

        if path == "/dashboard" || path == "/" {
            pendingWebDestination = nil
            pendingOpenNotifications = false
            selectedTab = 0
        } else if path == "/notifications" {
            pendingWebDestination = nil
            selectedTab = 0
            pendingOpenNotifications = true
        } else if path == "/bills/drafts" || path == "/gmail-ledger" {
            pendingWebDestination = nil
            pendingOpenNotifications = false
            selectedTab = 1
            pendingDraftIdToConfirm = nil
            pendingOpenDraftsInbox = true
        } else if path == "/bills" || path.hasPrefix("/bills/") {
            pendingWebDestination = nil
            pendingOpenNotifications = false
            selectedTab = 1
            if let draftId = queryValue("draftId") {
                pendingOpenDraftsInbox = false
                pendingDraftIdToConfirm = draftId
            } else if queryValue("drafts") == "1" {
                pendingDraftIdToConfirm = nil
                pendingOpenDraftsInbox = true
            } else if queryValue("status") == "missing_statement" {
                selectedEntityFilter = .all
                selectedStatusFilters = [.missingStatement]
            } else if actionQuery == "supplement", let cardId = queryValue("cardId") {
                pendingSupplementCardId = cardId
                pendingSupplementBillMonth = queryValue("billMonth")
            }
        } else if path == "/cards" || path.hasPrefix("/cards/") || path == "/accounts" || path.hasPrefix("/accounts/") {
            pendingWebDestination = nil
            pendingOpenNotifications = false
            let queryItems = URLComponents(string: trimmed)?.queryItems
            let section = queryItems?.first(where: { $0.name == "section" })?.value
            if path == "/cards/roi" {
                pendingDeepLinkCardId = nil
                pendingDeepLinkCardSection = "roi_board"
            } else if path.hasPrefix("/cards/") {
                let cardId = String(path.dropFirst("/cards/".count))
                    .split(separator: "/").first.map(String.init) ?? ""
                pendingDeepLinkCardId = cardId.isEmpty ? nil : cardId
                pendingDeepLinkCardSection = section
            } else {
                pendingDeepLinkCardId = nil
                pendingDeepLinkCardSection = nil
            }
            selectedTab = 2
        } else if path == "/settings" {
            pendingWebDestination = nil
            pendingOpenNotifications = false
            selectedTab = 4
        } else if path == "/promos" {
            openBenefits(.promos, action: nil)
        } else if path == "/benefits/calendar" || path.hasPrefix("/benefits/calendar/") {
            openBenefits(.calendar(eventKey: eventKeyQuery), action: actionQuery)
        } else if path == "/benefits/tasks" || path.hasPrefix("/benefits/tasks/") {
            let suffix = path.hasPrefix("/benefits/tasks/")
                ? String(path.dropFirst("/benefits/tasks/".count))
                    .split(separator: "/").first.map(String.init)
                : nil
            let resolvedCycleId = taskCycleIdQuery ?? ((suffix?.isEmpty == false) ? suffix : nil)
            openBenefits(.tasks(taskCycleId: resolvedCycleId), action: actionQuery)
        } else if path == "/benefits" {
            openBenefits(.ledger(accountId: accountIdQuery), action: actionQuery)
        } else if path.hasPrefix("/benefits/") {
            let suffix = String(path.dropFirst("/benefits/".count))
                .split(separator: "/").first.map(String.init)
            let resolvedAccountId = accountIdQuery ?? ((suffix?.isEmpty == false) ? suffix : nil)
            openBenefits(.ledger(accountId: resolvedAccountId), action: actionQuery)
        } else {
            pendingWebDestination = nil
            selectedTab = 0
            pendingOpenNotifications = true
        }
    }

    /// 处理外部 URL Scheme（`worldcredit://drafts/<id>` / `worldcredit://drafts`）。
    public func handleIncomingURL(_ url: URL) {
        guard isLoggedIn,
              url.scheme?.lowercased() == "worldcredit" else { return }
        let host = url.host?.lowercased() ?? ""
        let pathSegments = url.pathComponents.filter { $0 != "/" }
        if host == "drafts" {
            pendingWebDestination = nil
            pendingOpenNotifications = false
            selectedTab = 1
            if let draftId = pathSegments.first, !draftId.isEmpty {
                pendingOpenDraftsInbox = false
                pendingDraftIdToConfirm = draftId
            } else {
                pendingDraftIdToConfirm = nil
                pendingOpenDraftsInbox = true
            }
        }
    }

    public func openBenefits(_ route: BenefitsHubRoute, action: String? = nil) {
        pendingWebDestination = nil
        pendingOpenNotifications = false
        selectedTab = 3
        pendingBenefitsAction = action
        pendingBenefitsRoute = route
    }

    private func performWithSilentRefresh<T>(
        _ operation: @escaping () async throws -> T
    ) async throws -> T {
        let attemptToken = apiClient.token
        do {
            return try await operation()
        } catch {
            if Self.isUnauthorizedError(error) {
                switch await trySilentRefresh(failedToken: attemptToken) {
                case .refreshed:
                    return try await operation()
                case .expired:
                    throw error
                case .transientFailure(let refreshError):
                    throw refreshError
                }
            }
            throw error
        }
    }

    public func markNotificationRead(_ id: String) async throws {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else { return }
        let prevItems = notifications
        let prevUnread = unreadNotificationCount
        let nowIso = ISO8601DateFormatter().string(from: Date())
        if let idx = notifications.firstIndex(where: { $0.id == id && $0.isUnread }) {
            notifications[idx] = notifications[idx].markingRead(at: nowIso)
            unreadNotificationCount = max(0, unreadNotificationCount - 1)
        }
        do {
            let result = try await performWithSilentRefresh {
                try await self.notificationsRemote.markRead(notificationId: id)
            }
            unreadNotificationCount = max(0, result.unreadCount)
        } catch {
            notifications = prevItems
            unreadNotificationCount = prevUnread
            throw error
        }
    }

    public func markAllNotificationsRead() async throws {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else { return }
        let prevItems = notifications
        let prevUnread = unreadNotificationCount
        let prevHasMore = hasMoreNotifications
        let nowIso = ISO8601DateFormatter().string(from: Date())
        notifications = currentNotificationFilter == "unread" ? [] : notifications.map { $0.markingRead(at: nowIso) }
        unreadNotificationCount = 0
        if currentNotificationFilter == "unread" {
            hasMoreNotifications = false
        }
        do {
            let result = try await performWithSilentRefresh {
                try await self.notificationsRemote.markAllRead()
            }
            unreadNotificationCount = max(0, result.unreadCount)
        } catch {
            notifications = prevItems
            unreadNotificationCount = prevUnread
            hasMoreNotifications = prevHasMore
            throw error
        }
    }

    public func deleteNotification(_ id: String) async throws {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else { return }
        let prevItems = notifications
        let prevUnread = unreadNotificationCount
        let prevTotal = totalNotificationCount
        if let removed = notifications.first(where: { $0.id == id }) {
            notifications.removeAll { $0.id == id }
            totalNotificationCount = max(0, totalNotificationCount - 1)
            if removed.isUnread {
                unreadNotificationCount = max(0, unreadNotificationCount - 1)
            }
        }
        do {
            let result = try await performWithSilentRefresh {
                try await self.notificationsRemote.delete(notificationId: id)
            }
            unreadNotificationCount = max(0, result.unreadCount)
        } catch let urlError as URLError {
            _ = urlError
            try await opportunityWriteService.deleteNotification(notificationId: id)
            await reloadData()
            scheduleBackgroundSync()
        } catch {
            notifications = prevItems
            unreadNotificationCount = prevUnread
            totalNotificationCount = prevTotal
            throw error
        }
    }

    public func deleteAllNotifications() async throws {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else { return }
        let prevItems = notifications
        let prevUnread = unreadNotificationCount
        let prevTotal = totalNotificationCount
        let prevHasMore = hasMoreNotifications
        notifications = []
        unreadNotificationCount = 0
        totalNotificationCount = 0
        hasMoreNotifications = false
        do {
            let result = try await performWithSilentRefresh {
                try await self.notificationsRemote.deleteAll()
            }
            unreadNotificationCount = max(0, result.unreadCount)
        } catch {
            notifications = prevItems
            unreadNotificationCount = prevUnread
            totalNotificationCount = prevTotal
            hasMoreNotifications = prevHasMore
            throw error
        }
    }

    public func loadReminderPreferences(silent: Bool = false) async {
        await loadReminderPreferences(silent: silent, allowRefreshRetry: true)
    }

    private func loadReminderPreferences(silent: Bool, allowRefreshRetry: Bool) async {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode"),
              apiClient.token != nil else { return }
        let epoch = sessionEpoch
        let credential = apiClient.token
        do {
            let user: SessionUser
            if let currentUser { user = currentUser }
            else { user = try await apiClient.fetchSessionUser() }
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential else { return }
            currentUser = user
            let prefs = try await notificationsRemote.fetchReminderPreferences(userId: user.id)
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential,
                  currentUser?.id == user.id else { return }
            reminderPreferences = prefs
            lastConfirmedReminderPreferences = prefs
            reminderPreferencesError = nil
            try? await rescheduleLocalNotifications()
        } catch is CancellationError {
            return
        } catch let urlError as URLError where urlError.code == .cancelled {
            return
        } catch {
            guard isLoggedIn, sessionEpoch == epoch, apiClient.token == credential else { return }
            if Self.isUnauthorizedError(error) {
                guard allowRefreshRetry else {
                    handleSessionExpired()
                    return
                }
                switch await trySilentRefresh(failedToken: credential) {
                case .refreshed:
                    await loadReminderPreferences(silent: silent, allowRefreshRetry: false)
                case .expired:
                    break
                case .transientFailure(let refreshError):
                    if !silent {
                        reminderPreferencesError = refreshError.localizedDescription
                    }
                }
                return
            }
            if !silent {
                reminderPreferencesError = error.localizedDescription
            }
        }
    }

    public func updateReminderPreferences(_ next: UserReminderPreferences) async throws {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else {
            reminderPreferences = next
            lastConfirmedReminderPreferences = next
            return
        }
        reminderPrefsRevision += 1
        let rev = reminderPrefsRevision
        let epoch = sessionEpoch
        let initialSnapshot = reminderPreferences
        let prevTail = reminderPrefsSaveTail

        reminderPreferences = next
        isSavingReminderPreferences = true
        reminderPreferencesError = nil

        let saveTask = Task<Void, Error> { @MainActor [weak self] in
            if let prevTail {
                _ = await prevTail.value
            }
            guard let self else { throw CancellationError() }
            let fallback = self.lastConfirmedReminderPreferences ?? initialSnapshot

            defer {
                if rev == self.reminderPrefsRevision && self.sessionEpoch == epoch {
                    self.isSavingReminderPreferences = false
                }
            }

            guard self.isLoggedIn, self.sessionEpoch == epoch else {
                throw CancellationError()
            }

            do {
                let (user, saved) = try await self.performWithSilentRefresh {
                    let resolvedUser: SessionUser
                    if let currentUser = self.currentUser {
                        resolvedUser = currentUser
                    } else {
                        resolvedUser = try await self.apiClient.fetchSessionUser()
                    }
                    self.currentUser = resolvedUser
                    let updated = try await self.notificationsRemote.updateReminderPreferences(
                        userId: resolvedUser.id,
                        config: next
                    )
                    return (resolvedUser, updated)
                }
                if self.isLoggedIn, self.sessionEpoch == epoch, self.currentUser?.id == user.id {
                    self.lastConfirmedReminderPreferences = saved
                    if rev == self.reminderPrefsRevision {
                        self.reminderPreferences = saved
                        try? await self.rescheduleLocalNotifications()
                    }
                }
            } catch {
                if self.sessionEpoch == epoch && rev == self.reminderPrefsRevision {
                    self.reminderPreferences = fallback
                    self.reminderPreferencesError = error.localizedDescription
                }
                throw error
            }
        }

        reminderPrefsSaveTail = Task<Void, Never> {
            _ = try? await saveTask.value
        }

        try await saveTask.value
    }

    public func payDashboardBills(_ ids: [String]) async throws -> Int {
        let count = try await paymentService.recordFullPayments(billIds: ids)
        await reloadData()
        scheduleLocalNotificationReschedule(errorMessagePrefix: "还款已保存，提醒更新失败")
        scheduleBackgroundSync()
        return count
    }

    /// Gmail 账单分轮拉取（与 GmailSyncSection.syncNow 同款流程）：每轮 6 封、按 remaining 续拉。
    /// 「查看邮箱」入口专用：拉完 Gmail 后刷新本地账单，让缺账单卡片真正检查到邮箱。
    /// 带 sessionEpoch 守卫：登出/换号期间慢请求返回不会写入新会话。
    public func syncGmailBills(maxRounds: Int = 6) async {
        // 对齐 refreshPayables 守卫：演示模式/UI 测试不发起真实 Gmail 同步
        //（演示态无 token，401 会触发会话落地、清空特意准备的干净演示状态；
        // 设备 Keychain 残留真实 token 时甚至会以真实凭证向生产环境发有副作用请求）
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else { return }
        guard maxRounds > 0 else { return }
        guard apiClient.token != nil else { return }
        // 防重入：按钮无 loading 态时用户易连点，每次都会再起最多 6 轮请求
        guard !isGmailSyncing else { return }
        isGmailSyncing = true
        defer { isGmailSyncing = false }
        let epoch = sessionEpoch
        var didRefreshInRun = false
        var didSyncAnyRound = false
        var round = 1
        while round <= maxRounds {
            let attemptToken = apiClient.token
            do {
                let result = try await apiClient.gmailSync(maxMessages: 6)
                guard sessionEpoch == epoch, isLoggedIn else { return }
                // 成功后清空历史错误：否则一次失败的「Gmail 同步异常」会永久滞留设置页
                lastSyncError = nil
                didSyncAnyRound = true
                guard let remaining = result.remaining, remaining > 0, round < maxRounds else { break }
                round += 1
            } catch is CancellationError {
                return // 取消不是故障：不落盘错误也不触发重载
            } catch let urlError as URLError where urlError.code == .cancelled {
                return
            } catch {
                guard sessionEpoch == epoch, isLoggedIn else { return }
                // 401 = access token 过期：整次至多静默续期并原地重试当前轮 1 次
                if Self.isUnauthorizedError(error) {
                    if !didRefreshInRun {
                        didRefreshInRun = true
                        switch await trySilentRefresh(failedToken: attemptToken) {
                        case .refreshed:
                            continue
                        case .expired:
                            break
                        case .transientFailure(let refreshError):
                            lastSyncError = "Gmail 账单同步失败：\(refreshError.localizedDescription)"
                        }
                    } else {
                        handleSessionExpired()
                    }
                    break
                }
                lastSyncError = "Gmail 账单同步失败：\(error.localizedDescription)"
                break
            }
        }
        if didSyncAnyRound, sessionEpoch == epoch, isLoggedIn {
            await sync()
        } else {
            await reloadData()
        }
    }

    private func performSyncCycle(epoch: UUID) async throws {
        guard isLoggedIn, sessionEpoch == epoch else { return }
        isSyncing = true
        lastSyncError = nil
        defer {
            if sessionEpoch == epoch { isSyncing = false }
        }
        do {
            let attemptToken = apiClient.token
            do {
                try await syncEngine.sync()
            } catch {
                guard sessionEpoch == epoch else { return }
                if Self.isUnauthorizedError(error) {
                    switch await trySilentRefresh(failedToken: attemptToken) {
                    case .refreshed:
                        guard isLoggedIn, sessionEpoch == epoch else { return }
                        do {
                            try await syncEngine.sync()
                        } catch {
                            if Self.isUnauthorizedError(error) {
                                handleSessionExpired()
                            }
                            throw error
                        }
                    case .expired:
                        throw error
                    case .transientFailure(let refreshError):
                        throw refreshError
                    }
                } else {
                    throw error
                }
            }
            guard isLoggedIn, sessionEpoch == epoch else { return }
            if let userId = currentUser?.id, !userId.isEmpty {
                await persistSyncOwner(userId)
            }
            guard await reloadData() else {
                throw NSError(domain: "WorldCredit.Sync", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "同步后刷新本地数据失败"])
            }
            do {
                try await rescheduleLocalNotifications()
            } catch {
                Self.syncLogger.error("Post-sync notification reschedule failed: \(error.localizedDescription, privacy: .public)")
            }
        } catch {
            guard sessionEpoch == epoch else { return }
            if isLoggedIn {
                lastSyncError = error.localizedDescription
                await reloadData()
            }
            throw error
        }
    }

    @discardableResult
    public func sync() async -> Bool {
        guard isLoggedIn else { return false }
        let epoch = sessionEpoch
        do {
            try await syncCoordinator.perform { [self] in
                try await self.performSyncCycle(epoch: epoch)
            }
            return sessionEpoch == epoch && isLoggedIn
        } catch {
            return false
        }
    }

    /// 后台节流合并调度同步（debounce + single-flight + dirty flag 尾部补跑）。
    /// 失败仅静默记录 lastSyncError，不打断当前页面交互。
    public func scheduleBackgroundSync() {
        guard isLoggedIn,
              !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode") else { return }
        let epoch = sessionEpoch
        syncCoordinator.scheduleBackground { [weak self] in
            guard let self else { return }
            try await self.performSyncCycle(epoch: epoch)
        }
    }

    /// 登录后按身份决定是否清库：同账号过期重登保留本地离线待提交队列，换号或无归属标记则 fail-closed 清空。
    private func prepareLocalDatabaseForLogin(user: SessionUser, forceClear: Bool = false) async throws {
        try? await accountTransitionTask?.value
        if let syncedTask = syncCoordinator.cancelInFlight() {
            do { try await syncedTask.value } catch {}
        }

        syncEngine.invalidateSession()
        let savedOwner = forceClear ? nil : await loadSyncOwner()
        if forceClear || savedOwner == nil || savedOwner != user.id {
            Self.clearLegacyPayablesCaches()
            accountTransitionTask = Task {
                do { try await dbManager.clearUserData() } catch {
                    throw LoginError.cleanupFailed(reason: error.localizedDescription)
                }
            }
            do {
                try await accountTransitionTask?.value
                accountTransitionTask = nil
            } catch {
                accountTransitionTask = nil
                apiClient.token = nil
                throw error
            }
        }
        syncEngine = SyncEngine(dbManager: dbManager, apiClient: apiClient)
        await persistSyncOwner(user.id)
    }

    /// 用 Google Sign-In 取到的 ID token 完成登录，状态迁移与密码登录一致。
    /// GoogleSignIn SDK 的交互留在 App 层，此处不引入该依赖。
    public func loginWithGoogle(idToken: String) async throws {
        advanceSession()
        let user = try await apiClient.loginWithGoogle(idToken: idToken)
        try await prepareLocalDatabaseForLogin(user: user)
        self.currentUser = user
        self.isLoggedIn = true
        await sync()
    }

    public func logout() async throws {
        let oldUserID = currentUser?.id
        // 先取凭据再清状态：登出请求吊销本设备 refresh token（单设备语义，
        // 不影响其他设备）；token 失效时服务端也能凭 refresh_token 吊销
        let deviceRefreshToken = apiClient.refreshToken
        advanceSession()
        dashboardRequestID = UUID()
        dashboardRemoteTask?.cancel()

        // 等待现有 account transition 完成，避免并发登录；失败不阻塞登出清理。
        try? await accountTransitionTask?.value

        // cancelInFlight 返回的旧 task 必须被 await；不允许异步“丢弃”它。
        if let syncedTask = syncCoordinator.cancelInFlight() {
            do { try await syncedTask.value } catch {
                print("Cancelled sync failed: \(error)")
            }
        }
        // 引擎失效不可逆：防止被取消前的在途请求以旧会话写回。
        syncEngine.invalidateSession()

        PushNotificationManager.shared.unregisterCurrentToken()
        sessionIdentityCleanup?()
        apiClient.token = nil
        isLoggedIn = false
        currentUser = nil
        isLocked = false
        isSyncing = false
        lastSyncError = nil
        pendingSyncCount = 0
        lastSyncedAt = nil
        summary = nil
        bills = []
        allBills = []
        cards = []
        dashboardBills = []
        dashboardHolders = []
        bankOptions = []
        creditAccountGroups = []
        promos = []
        displayConfig = UserDisplayConfig()
        displayConfigRevision += 1
        isolatedSyncChanges = []
        showingCreateBillSheet = false
        showingCreateCardSheet = false
        hasRemotePayables = false
        dashboardPrivacy = true
        dashboardCurrency = "CNY"
        dashboardRates = nil
        dashboardAvailableCount = nil
        dashboardReminders = []
        dashboardRemoteErrors = []
        dashboardLoadError = nil
        payables = []
        payablesError = nil
        payablePayments = [:]
        expandedPayableIds = []
        payableHistoryErrors = []
        payableHistoryRevision = [:]
        payableHistoryStale = []
        notifications = []
        unreadNotificationCount = 0
        totalNotificationCount = 0
        isLoadingNotifications = false
        isLoadingMoreNotifications = false
        hasMoreNotifications = false
        notificationsError = nil
        pendingOpenNotifications = false
        pendingWebDestination = nil
        billDrafts = []
        isLoadingBillDrafts = false
        billDraftsError = nil
        pendingOpenDraftsInbox = false
        pendingDraftIdToConfirm = nil
        ShareExtensionCacheStore.clear()
        pendingBenefitsRoute = nil
        pendingBenefitsAction = nil
        opportunityLedger = []
        opportunityLedgerCounts = [:]
        opportunityCalendarEvents = []
        opportunityReminders = []
        opportunityTasks = []
        syncRejectedNotices = []
        currentNotificationFilter = "all"
        reminderPreferences = UserReminderPreferences()
        lastConfirmedReminderPreferences = nil
        reminderPrefsRevision += 1
        reminderPrefsSaveTail = nil
        notificationRescheduleRevision += 1
        notificationRescheduleTask?.cancel()
        notificationRescheduleTask = nil
        isSavingReminderPreferences = false
        reminderPreferencesError = nil
        notificationScheduler.center.removeAllPendingNotificationRequests()
        watchSnapshots.clear()
        let emptySnapshot = WatchSnapshot(
            totalDebt: 0,
            overdueCount: 0,
            overdueAmount: 0,
            totalCreditLimit: 0,
            bills: [],
            cards: [],
            calendarEvents: []
        )
        try? sendWatchSnapshot(emptySnapshot)

        // 先清理 UserDefaults 等非 DB 持久化缓存，再执行可能抛错的 DB 清理：
        // 若 clearUserData 抛错，前一账号的财务快照也不能残留在磁盘。
        // 冷启动恢复会话时 currentUser 可能为 nil，需从缓存侧兼清旧全局 key。
        if let oldUserID {
            UserDefaults.standard.removeObject(forKey: Self.payablesCacheKey(userId: oldUserID))
            await dashboardRemote.clearCache(userId: oldUserID)
        }
        Self.clearLegacyPayablesCaches()

        // 阻塞式清理数据库，失败时抛出异常让 UI 无法继续下一步；这是登出防跨账号泄漏的最后防线。
        do {
            if let clearUserDataHandler {
                try await clearUserDataHandler()
            } else {
                try await dbManager.clearUserData()
            }
        } catch {
            throw LoginError.cleanupFailed(reason: error.localizedDescription)
        }
        // 吊销本设备 refresh 凭据（fire-and-forget：本地已清理，服务端吊销失败
        // 只影响该凭据自身的 180 天有效期，不影响登出语义）
        if let deviceRefreshToken {
            Task.detached { [apiClient] in
                try? await apiClient.requestLogoutRevoke(refreshToken: deviceRefreshToken)
            }
        }
        // 登出后重建引擎：invalidateSession 不可逆，新账号必须用全新引擎同步。
        syncEngine = SyncEngine(dbManager: dbManager, apiClient: apiClient)
    }

    public enum LoginError: LocalizedError {
        case cleanupFailed(reason: String)
        public var errorDescription: String? {
            switch self {
            case .cleanupFailed(let r): return "登录前清除数据失败：\(r)"
            }
        }
    }

    @discardableResult
    public func login(email: String, password: String) async throws -> UserSession {
        advanceSession()
        let user = try await apiClient.loginWithPassword(email: email, password: password)
        try await prepareLocalDatabaseForLogin(user: user)
        self.currentUser = user
        self.isLoggedIn = true
        let syncResult = await sync()
        return UserSession(user: user, syncSuccess: syncResult)
    }

    public func register(email: String, password: String, name: String) async throws {
        advanceSession()
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let tokenResponse = try await apiClient.register(
            email: trimmedEmail,
            password: password,
            name: trimmedName.isEmpty ? nil : trimmedName
        )
        try await prepareLocalDatabaseForLogin(user: tokenResponse.user, forceClear: true)
        self.currentUser = tokenResponse.user
        self.isLoggedIn = true
        await sync()
    }

    public struct UserSession: Sendable {
        public let user: SessionUser
        public let syncSuccess: Bool
    }

    public func recordPayment(
        billId: String,
        amount: Double,
        paidAt: String? = nil,
        channel: String? = "手动还款",
        note: String? = nil,
        settledCurrency: String? = nil,
        settledAmount: Double? = nil,
        lockedFxRate: Double? = nil
    ) async throws {
        try await paymentService.recordPayment(
            billId: billId,
            amount: amount,
            paidAt: paidAt,
            channel: channel,
            note: note,
            settledCurrency: settledCurrency,
            settledAmount: settledAmount,
            lockedFxRate: lockedFxRate
        )
        // Refresh local UI immediately
        await reloadData()
        scheduleLocalNotificationReschedule(errorMessagePrefix: "本地修改已保存，提醒更新失败")

        // Background trigger sync if online
        scheduleBackgroundSync()
    }

    public func setBillAmountOverride(billId: String, amount: Double?) async throws {
        try await billEditService.setBillAmountOverride(billId: billId, amount: amount)
        await reloadData()
        scheduleLocalNotificationReschedule(errorMessagePrefix: "本地修改已保存，提醒更新失败")
        scheduleBackgroundSync()
    }

    public func updateCard(cardId: String, input: CardUpdateInput) async throws {
        try await cardEditService.updateCard(cardId: cardId, input: input)
        await reloadData()
        scheduleBackgroundSync()
    }

    // MARK: - Phase 1 Bills, Payments, Accounts & Preferences

    @discardableResult
    public func createBill(
        cardId: String,
        billMonth: String,
        billAmount: Double,
        minPayment: Double?,
        dueDate: String,
        statementDate: String?,
        statementStart: String? = nil,
        statementEnd: String? = nil
    ) async throws -> Bill {
        let accountId = cards.first(where: { $0.id == cardId })?.card.accountId
        let input = ApiClient.CreateBillInput(
            cardId: cardId,
            billMonth: billMonth,
            dueDate: dueDate,
            billAmount: billAmount,
            minPayment: minPayment,
            statementStart: statementStart,
            statementEnd: statementEnd,
            statementDate: statementDate,
            accountId: accountId
        )
        let created = try await opportunityWriteService.createBillOffline(input: input)
        await reloadData()
        scheduleLocalNotificationReschedule(errorMessagePrefix: "账单已保存，提醒更新失败")
        scheduleBackgroundSync()
        return created
    }

    @discardableResult
    public func supplementMissingBill(
        input: ApiClient.SupplementMissingBillInput
    ) async throws -> ApiClient.SupplementMissingBillResult {
        let result = try await opportunityWriteService.supplementMissingBillOffline(input: input)
        await reloadData()
        try? await rescheduleLocalNotifications()
        scheduleBackgroundSync()
        return result
    }

    public func updateBillFields(billId: String, input: BillFieldsUpdateInput) async throws {
        try await billEditService.updateBillFields(billId: billId, input: input)
        await reloadData()
        scheduleLocalNotificationReschedule(errorMessagePrefix: "本地修改已保存，提醒更新失败")
        scheduleBackgroundSync()
    }

    public func clearBillOverride(billId: String, fields: [BillOverrideField]) async throws {
        try await billEditService.clearOverride(billId: billId, fields: fields)
        await reloadData()
        scheduleLocalNotificationReschedule(errorMessagePrefix: "本地修改已保存，提醒更新失败")
        scheduleBackgroundSync()
    }

    public func deleteBill(billId: String) async throws {
        try await performWithSilentRefresh {
            try await self.apiClient.deleteBill(billId: billId)
        }
        try? await dbManager.dbWriter.write { db in
            try Bill.deleteOne(db, id: billId)
        }
        await reloadData()
        try? await rescheduleLocalNotifications()
        scheduleBackgroundSync()
    }

    public func updatePayment(
        paymentId: String,
        billId: String,
        amount: Double?,
        paidAt: String?,
        channel: String?,
        note: String?,
        clearChannel: Bool = false,
        clearNote: Bool = false,
        settledCurrency: String? = nil,
        settledAmount: Double? = nil,
        lockedFxRate: Double? = nil,
        clearFxLock: Bool = false
    ) async throws {
        let updated = try await performWithSilentRefresh {
            try await self.apiClient.updatePayment(
                paymentId: paymentId,
                amount: amount,
                paidAt: paidAt,
                channel: channel,
                note: note,
                clearChannel: clearChannel,
                clearNote: clearNote,
                settledCurrency: settledCurrency,
                settledAmount: settledAmount,
                lockedFxRate: lockedFxRate,
                clearFxLock: clearFxLock
            )
        }
        try? await dbManager.dbWriter.write { db in
            try updated.save(db)
            if var bill = try Bill.fetchOne(db, id: billId) {
                let payments = try Payment.fetchAll(db).filter { $0.billId == billId }
                let totalPaid = payments.reduce(0.0) { $0 + $1.amount }
                if totalPaid >= bill.effectiveAmount - 0.01 {
                    bill.status = "paid"
                } else if totalPaid > 0 {
                    bill.status = "partial"
                } else {
                    bill.status = "unpaid"
                }
                try bill.update(db)
            }
        }
        await reloadData()
        try? await rescheduleLocalNotifications()
        scheduleBackgroundSync()
    }

    public func deletePayment(paymentId: String, billId: String) async throws {
        try await performWithSilentRefresh {
            try await self.apiClient.deletePayment(paymentId: paymentId)
        }
        try? await dbManager.dbWriter.write { db in
            try Payment.deleteOne(db, id: paymentId)
            if var bill = try Bill.fetchOne(db, id: billId) {
                let payments = try Payment.fetchAll(db).filter { $0.billId == billId }
                let totalPaid = payments.reduce(0.0) { $0 + $1.amount }
                if totalPaid >= bill.effectiveAmount - 0.01 {
                    bill.status = "paid"
                } else if totalPaid > 0 {
                    bill.status = "partial"
                } else {
                    bill.status = "unpaid"
                }
                try bill.update(db)
            }
        }
        await reloadData()
        try? await rescheduleLocalNotifications()
        scheduleBackgroundSync()
    }

    @discardableResult
    public func mergeCardsIntoAccount(targetAccountId: String, cardIds: [String]) async throws -> ApiClient.MergeAccountResult {
        let result = try await performWithSilentRefresh {
            try await self.apiClient.mergeCardsIntoAccount(targetAccountId: targetAccountId, cardIds: cardIds)
        }
        try? await dbManager.dbWriter.write { db in
            for cid in cardIds {
                if var card = try CreditCard.fetchOne(db, id: cid) {
                    card.accountId = targetAccountId
                    try card.update(db)
                }
            }
        }
        await reloadData()
        scheduleBackgroundSync()
        return result
    }

    @discardableResult
    public func splitCardFromAccount(cardId: String) async throws -> CreditAccount {
        let account = try await performWithSilentRefresh {
            try await self.apiClient.splitCardFromAccount(cardId: cardId)
        }
        try? await dbManager.dbWriter.write { db in
            try account.save(db)
            if var card = try CreditCard.fetchOne(db, id: cardId) {
                card.accountId = account.id
                try card.update(db)
            }
        }
        await reloadData()
        scheduleBackgroundSync()
        return account
    }

    @discardableResult
    public func updateCreditAccount(accountId: String, input: ApiClient.UpdateCreditAccountInput) async throws -> CreditAccount {
        let account = try await performWithSilentRefresh {
            try await self.apiClient.updateCreditAccount(accountId: accountId, input: input)
        }
        try? await dbManager.dbWriter.write { db in
            try account.save(db)
        }
        await reloadData()
        scheduleBackgroundSync()
        return account
    }

    public func updateDisplayConfig(_ mutate: @Sendable (inout UserDisplayConfig) -> Void) async {
        var draft = displayConfig
        mutate(&draft)
        let next = draft
        displayConfig = next
        dashboardPrivacy = next.privacyMode
        dashboardCurrency = next.defaultCurrency
        displayConfigRevision += 1
        let rev = displayConfigRevision
        let epoch = sessionEpoch
        let userId = currentUser?.id

        if let userId, !userId.isEmpty {
            try? await dbManager.dbWriter.write { db in
                var record = try UserPreferenceRecord.fetchOne(db, key: userId)
                    ?? UserPreferenceRecord(userId: userId)
                try record.setDisplayConfig(next)
                record.updatedAt = ISO8601DateFormatter().string(from: Date())
                try record.save(db)
            }
        }

        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode"),
              apiClient.token != nil else { return }

        do {
            let confirmed = try await performWithSilentRefresh {
                try await self.apiClient.updateDisplayPreferences(next)
            }
            guard isLoggedIn, sessionEpoch == epoch, rev == displayConfigRevision else { return }
            displayConfig = confirmed
            dashboardPrivacy = confirmed.privacyMode
            dashboardCurrency = confirmed.defaultCurrency
            if let uid = currentUser?.id ?? userId, !uid.isEmpty {
                try? await dbManager.dbWriter.write { db in
                    var record = try UserPreferenceRecord.fetchOne(db, key: uid)
                        ?? UserPreferenceRecord(userId: uid)
                    try record.setDisplayConfig(confirmed)
                    record.updatedAt = ISO8601DateFormatter().string(from: Date())
                    try record.save(db)
                }
            }
        } catch {
            guard isLoggedIn, sessionEpoch == epoch, rev == displayConfigRevision else { return }
            if let uid = currentUser?.id ?? userId,
               let jsonString = try? next.toJsonString(),
               let dict = try? JSONSerialization.jsonObject(with: Data(jsonString.utf8)),
               let argsData = try? JSONSerialization.data(withJSONObject: [uid, ["display_config": dict]]),
               let argsJson = String(data: argsData, encoding: .utf8) {
                try? await dbManager.dbWriter.write { db in
                    try MutationOutbox(
                        name: "preferences.updateUserPreferences",
                        argsJson: argsJson
                    ).insert(db)
                }
                await reloadData()
            }
        }
    }

    public func fetchBillSubtotals(billId: String) async -> [BillCardSubtotal] {
        (try? await queryService.fetchBillCardSubtotals(billId: billId)) ?? []
    }

    public func fetchCustomPayableCategories() async -> [String] {
        if isLoggedIn, !UITestConfiguration.isEnabled,
           !CommandLine.arguments.contains("--demo-mode"),
           apiClient.token != nil {
            if let remote = try? await performWithSilentRefresh({
                try await self.payablesService.fetchCustomCategories()
            }) {
                return remote
            }
        }
        return (try? await dbManager.dbWriter.read { db in
            try PayableCustomCategoryRecord.fetchAll(db)
                .sorted { lhs, rhs in
                    if lhs.createdAt != rhs.createdAt { return lhs.createdAt < rhs.createdAt }
                    return lhs.name < rhs.name
                }
                .map(\.name)
        }) ?? []
    }

    public func saveCustomPayableCategory(name: String) async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let userId = currentUser?.id ?? (UITestConfiguration.isEnabled ? "user-1" : nil) {
            try? await dbManager.dbWriter.write { db in
                let record = PayableCustomCategoryRecord(
                    id: "cat-\(UUID().uuidString.prefix(8).lowercased())",
                    userId: userId,
                    name: trimmed
                )
                try record.save(db)
            }
        }
        if isLoggedIn, !UITestConfiguration.isEnabled,
           !CommandLine.arguments.contains("--demo-mode"),
           apiClient.token != nil {
            _ = try? await performWithSilentRefresh {
                try await self.payablesService.saveCustomCategory(name: trimmed)
            }
            scheduleBackgroundSync()
        }
    }

    // MARK: - Omnibus Bill Drafts & Password Vault

    public func refreshBillDrafts(silent: Bool = true) async {
        guard isLoggedIn, !UITestConfiguration.isEnabled,
              !CommandLine.arguments.contains("--demo-mode"),
              apiClient.token != nil else { return }
        let epoch = sessionEpoch
        isLoadingBillDrafts = true
        defer { if sessionEpoch == epoch { isLoadingBillDrafts = false } }
        do {
            let list = try await performWithSilentRefresh {
                try await self.apiClient.fetchBillImportDrafts()
            }
            guard isLoggedIn, sessionEpoch == epoch else { return }
            billDrafts = list
            billDraftsError = nil
        } catch is CancellationError {
            return
        } catch let urlError as URLError where urlError.code == .cancelled {
            return
        } catch {
            guard isLoggedIn, sessionEpoch == epoch else { return }
            if !silent {
                billDraftsError = error.localizedDescription
            }
        }
    }

    public func fetchBillDraft(id: String) async throws -> BillImportDraftDTO {
        try await performWithSilentRefresh {
            try await self.apiClient.fetchBillImportDraft(id: id)
        }
    }

    public func uploadDraftAttachment(
        recordId: String,
        fileData: Data,
        fileName: String,
        mimeType: String
    ) async throws -> UploadedAttachmentDTO {
        try await performWithSilentRefresh {
            try await self.apiClient.uploadDraftAttachment(
                recordId: recordId,
                fileData: fileData,
                fileName: fileName,
                mimeType: mimeType
            )
        }
    }

    public func fetchAttachmentData(attachmentId: String) async throws -> (Data, String?) {
        try await performWithSilentRefresh {
            try await self.apiClient.fetchAttachmentData(attachmentId: attachmentId)
        }
    }

    private func upsertBillDraftsLocally(_ items: [BillImportDraftDTO], removing removedIds: Set<String> = []) {
        if !removedIds.isEmpty {
            billDrafts.removeAll { removedIds.contains($0.id) }
        }
        for item in items {
            if let idx = billDrafts.firstIndex(where: { $0.id == item.id }) {
                billDrafts[idx] = item
            } else {
                billDrafts.insert(item, at: 0)
            }
        }
    }

    public func importAndParseBill(_ input: ImportAndParseBillRequest) async throws -> ImportAndParseBillResponse {
        let res = try await performWithSilentRefresh {
            try await self.apiClient.importAndParseBill(input)
        }
        upsertBillDraftsLocally(res.drafts)
        return res
    }

    public func unlockEncryptedDraft(
        draftId: String,
        password: String,
        saveToVault: Bool,
        label: String?,
        holderId: String?,
        bankKeyword: String?,
        hint: String?
    ) async throws -> [BillImportDraftDTO] {
        let res = try await performWithSilentRefresh {
            try await self.apiClient.unlockEncryptedDraft(
                draftId: draftId,
                input: UnlockDraftRequest(
                    password: password,
                    saveToVault: saveToVault,
                    vaultLabel: label,
                    vaultHolderId: holderId,
                    vaultBankKeyword: bankKeyword,
                    vaultHint: hint
                )
            )
        }
        let returnedIds = Set(res.drafts.map(\.id))
        let toRemove: Set<String> = returnedIds.contains(draftId) ? [] : [draftId]
        upsertBillDraftsLocally(res.drafts, removing: toRemove)
        return res.drafts
    }

    public func retryParseDraft(draftId: String, manualMode: Bool) async throws -> BillImportDraftDTO {
        let updated = try await performWithSilentRefresh {
            try await self.apiClient.retryParseDraft(draftId: draftId, manualMode: manualMode)
        }
        upsertBillDraftsLocally([updated])
        return updated
    }

    public func updateBillDraft(
        draftId: String,
        cardId: String?,
        clearCardId: Bool,
        holderId: String?,
        payload: BillDraftPayloadDTO?
    ) async throws -> BillImportDraftDTO {
        let updated = try await performWithSilentRefresh {
            try await self.apiClient.updateBillImportDraft(
                draftId: draftId,
                cardId: cardId,
                clearCardId: clearCardId,
                holderId: holderId,
                parsedPayload: payload
            )
        }
        upsertBillDraftsLocally([updated])
        return updated
    }

    @discardableResult
    public func confirmBillDraft(
        draftId: String,
        conflictResolution: String? = nil,
        cardId: String? = nil,
        clearCardId: Bool = false,
        holderId: String? = nil,
        payload: BillDraftPayloadDTO? = nil,
        rememberSenderMapping: Bool = false,
        rememberBankAlias: Bool = false,
        quickCreateCard: QuickCreateCardRequest? = nil
    ) async throws -> Bill {
        let bill = try await performWithSilentRefresh {
            try await self.apiClient.confirmBillImportDraft(
                draftId: draftId,
                conflictResolution: conflictResolution,
                cardId: cardId,
                clearCardId: clearCardId,
                holderId: holderId,
                parsedPayload: payload,
                rememberSenderMapping: rememberSenderMapping,
                rememberBankAlias: rememberBankAlias,
                quickCreateCard: quickCreateCard
            )
        }
        try? await dbManager.dbWriter.write { db in
            try bill.save(db)
        }
        billDrafts.removeAll { $0.id == draftId }
        await reloadData()
        try? await rescheduleLocalNotifications()
        scheduleBackgroundSync()
        return bill
    }

    public func discardBillDraft(draftId: String, ignoreSender: Bool = false) async throws {
        try await performWithSilentRefresh {
            try await self.apiClient.discardBillImportDraft(draftId: draftId, ignoreSender: ignoreSender)
        }
        billDrafts.removeAll { $0.id == draftId }
    }

    public func batchDiscardBillDrafts(draftIds: [String]) async throws -> ApiClient.BatchDiscardDraftsResult {
        do {
            let res = try await performWithSilentRefresh {
                try await self.apiClient.batchDiscardBillDrafts(draftIds: draftIds)
            }
            let removed = Set(draftIds)
            billDrafts.removeAll { removed.contains($0.id) }
            return res
        } catch {
            await refreshBillDrafts(silent: true)
            throw error
        }
    }

    public func forceClearBillDrafts(
        scope: String = "all",
        parseStatuses: [String]? = nil,
        sourceTypes: [String]? = nil
    ) async throws -> ApiClient.ForceClearDraftsResult {
        do {
            let res = try await performWithSilentRefresh {
                try await self.apiClient.forceClearBillDrafts(
                    scope: scope,
                    parseStatuses: parseStatuses,
                    sourceTypes: sourceTypes
                )
            }
            await refreshBillDrafts(silent: true)
            return res
        } catch {
            await refreshBillDrafts(silent: true)
            throw error
        }
    }

    public func batchRetryParseDrafts(draftIds: [String]) async throws -> ApiClient.BatchRetryDraftsResult {
        var succeededIds: [String] = []
        var failed: [ApiClient.BatchRetryFailure] = []
        do {
            for start in stride(from: 0, to: draftIds.count, by: 20) {
                let end = min(start + 20, draftIds.count)
                let chunk = Array(draftIds[start..<end])
                let res = try await performWithSilentRefresh {
                    try await self.apiClient.batchRetryParseDrafts(draftIds: chunk)
                }
                succeededIds.append(contentsOf: res.succeededIds)
                failed.append(contentsOf: res.failed)
            }
            await refreshBillDrafts(silent: true)
            return ApiClient.BatchRetryDraftsResult(succeededIds: succeededIds, failed: failed)
        } catch {
            await refreshBillDrafts(silent: true)
            throw error
        }
    }

    public func listPasswordRules() async throws -> [StatementPasswordRuleDTO] {
        try await performWithSilentRefresh {
            try await self.apiClient.listPasswordRules()
        }
    }

    public func createPasswordRule(
        label: String,
        password: String,
        holderId: String?,
        bankKeyword: String?,
        hint: String?
    ) async throws -> StatementPasswordRuleDTO {
        try await performWithSilentRefresh {
            try await self.apiClient.createPasswordRule(
                label: label,
                password: password,
                holderId: holderId,
                bankKeyword: bankKeyword,
                hint: hint
            )
        }
    }

    public func updatePasswordRule(
        ruleId: String,
        label: String?,
        password: String?,
        holderId: String?,
        clearHolderId: Bool,
        bankKeyword: String?,
        hint: String?
    ) async throws -> StatementPasswordRuleDTO {
        try await performWithSilentRefresh {
            try await self.apiClient.updatePasswordRule(
                ruleId: ruleId,
                label: label,
                password: password,
                holderId: holderId,
                clearHolderId: clearHolderId,
                bankKeyword: bankKeyword,
                hint: hint
            )
        }
    }

    public func deletePasswordRule(ruleId: String) async throws {
        try await performWithSilentRefresh {
            try await self.apiClient.deletePasswordRule(ruleId: ruleId)
        }
    }

    public func listEmailRecognitionRules() async throws -> [EmailRecognitionRuleDTO] {
        try await performWithSilentRefresh {
            try await self.apiClient.listEmailRecognitionRules()
        }
    }

    public func deleteEmailRecognitionRule(ruleId: String) async throws {
        try await performWithSilentRefresh {
            try await self.apiClient.deleteEmailRecognitionRule(ruleId: ruleId)
        }
    }

    public func openWebDestination(_ dest: DashboardWebDestination) {
        pendingWebDestination = dest
    }

    @discardableResult
    public func createHolder(name: String) async throws -> CardHolder {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else {
            throw NSError(domain: "WorldCredit", code: 400, userInfo: [NSLocalizedDescriptionKey: "持卡人姓名不能为空"])
        }
        let payload: [String: AnyCodable] = ["name": AnyCodable(trimmed)]
        let holder: CardHolder = try await apiClient.rpc(module: "holders", function: "createHolder", args: [AnyCodable(payload)])
        try? await dbManager.dbWriter.write { db in
            try holder.save(db)
        }
        await reloadData()
        scheduleBackgroundSync()
        return holder
    }

    @discardableResult
    public func createCard(
        holderId: String,
        bankId: String,
        cardProductId: String?,
        cardName: String,
        last4: String?,
        creditLimit: Double,
        billingDay: Int
    ) async throws -> CreditCard {
        let trimmedName = cardName.trimmingCharacters(in: .whitespaces)
        let card = try await opportunityWriteService.createCardOffline(
            bankId: bankId,
            cardProductId: cardProductId ?? "",
            holderId: holderId,
            cardNumberLast4: last4?.trimmingCharacters(in: .whitespaces),
            creditLimit: creditLimit,
            billingDay: billingDay,
            nameOverride: trimmedName.isEmpty ? nil : trimmedName
        )
        await reloadData()
        scheduleBackgroundSync()
        return card
    }

    // MARK: - Phase 2 Opportunities (Native Offline-First & Online RPCs)

    private static func mapToDashboardReminders(_ items: [OpportunityCalendarEventView]) -> [DashboardReminder] {
        items.map { item in
            DashboardReminder(
                event: DashboardReminder.Event(
                    eventKey: item.eventKey,
                    kind: item.kind,
                    accountId: item.accountId,
                    cycleId: item.cycleId,
                    title: item.title,
                    localDateOn: item.localDateOn,
                    timeZone: item.timeZone,
                    deadlineBefore: item.deadlineBefore,
                    actionHint: item.actionHint,
                    needsReview: item.needsReview
                ),
                state: DashboardReminder.State(
                    readSteps: item.readSteps,
                    dismissedAt: nil,
                    snoozeUntil: item.snoozedUntil,
                    revision: item.stateRevision
                )
            )
        }
    }

    public func loadOpportunityCalendar(fromOn: String, toBefore: String, holderId: String? = nil, cardId: String? = nil) async {
        let userId = currentUser?.id
        opportunityCalendarEvents = (try? await opportunityQueryService.fetchCalendar(
            fromOn: fromOn,
            toBefore: toBefore,
            holderId: holderId,
            cardId: cardId,
            userId: userId
        )) ?? []
    }

    public func recordOpportunityUsage(
        accountId: String,
        cycleId: String,
        cardId: String,
        usedOn: String,
        quantity: Int,
        amountMinor: Int,
        note: String?
    ) async throws {
        let userId = currentUser?.id ?? ""
        _ = try await opportunityWriteService.recordUsage(
            accountId: accountId,
            cycleId: cycleId,
            cardId: cardId,
            usedOn: usedOn,
            quantity: quantity,
            amountMinor: amountMinor,
            note: note,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func correctOpportunityUsage(
        usageId: String,
        usedOn: String?,
        quantity: Int?,
        amountMinor: Int?,
        note: String?,
        clearNote: Bool,
        reason: String,
        expectedRevision: Int
    ) async throws {
        let userId = currentUser?.id ?? ""
        try await opportunityWriteService.correctUsage(
            usageId: usageId,
            usedOn: usedOn,
            quantity: quantity,
            amountMinor: amountMinor,
            note: note,
            clearNote: clearNote,
            reason: reason,
            expectedRevision: expectedRevision,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func voidOpportunityUsage(
        usageId: String,
        reason: String,
        expectedRevision: Int
    ) async throws {
        let userId = currentUser?.id ?? ""
        try await opportunityWriteService.voidUsage(
            usageId: usageId,
            reason: reason,
            expectedRevision: expectedRevision,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func recordOpportunityClaim(
        accountId: String,
        cycleId: String,
        cardId: String,
        holderId: String,
        claimedOn: String,
        note: String?
    ) async throws {
        let userId = currentUser?.id ?? ""
        _ = try await opportunityWriteService.recordClaim(
            accountId: accountId,
            cycleId: cycleId,
            cardId: cardId,
            claimedOn: claimedOn,
            holderId: holderId,
            note: note,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func voidOpportunityClaim(
        fulfillmentId: String,
        reason: String,
        expectedRevision: Int
    ) async throws {
        let userId = currentUser?.id ?? ""
        try await opportunityWriteService.voidClaim(
            fulfillmentId: fulfillmentId,
            reason: reason,
            expectedRevision: expectedRevision,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func recordOpportunityBooking(
        accountId: String,
        cycleId: String,
        cardId: String,
        holderId: String,
        serviceAt: String,
        serviceTimeZone: String,
        quantity: Int,
        amountMinor: Int,
        note: String?
    ) async throws {
        let userId = currentUser?.id ?? ""
        _ = try await opportunityWriteService.recordBooking(
            accountId: accountId,
            cycleId: cycleId,
            cardId: cardId,
            holderId: holderId,
            serviceAt: serviceAt,
            serviceTimeZone: serviceTimeZone,
            quantity: quantity,
            amountMinor: amountMinor,
            note: note,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func completeOpportunityBooking(
        fulfillmentId: String,
        usedOn: String,
        expectedRevision: Int
    ) async throws {
        let userId = currentUser?.id ?? ""
        try await opportunityWriteService.completeBooking(
            fulfillmentId: fulfillmentId,
            usedOn: usedOn,
            expectedRevision: expectedRevision,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func cancelOpportunityBooking(
        fulfillmentId: String,
        settlement: String,
        reason: String,
        expectedRevision: Int
    ) async throws {
        let userId = currentUser?.id ?? ""
        try await opportunityWriteService.cancelBooking(
            fulfillmentId: fulfillmentId,
            settlement: settlement,
            reason: reason,
            expectedRevision: expectedRevision,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func updateManualTaskProgress(
        taskCycleId: String,
        progress: ManualProgress,
        reason: String,
        expectedRevision: Int
    ) async throws {
        let userId = currentUser?.id ?? ""
        try await opportunityWriteService.updateTaskProgress(
            taskCycleId: taskCycleId,
            progress: progress,
            reason: reason,
            expectedRevision: expectedRevision,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func recordTaskRewardReceived(
        taskCycleId: String,
        rewardKey: String,
        receivedOn: String,
        holderId: String,
        accountId: String?,
        usableStartOn: String?,
        usableEndBefore: String?,
        note: String?
    ) async throws {
        let userId = currentUser?.id ?? ""
        _ = try await opportunityWriteService.recordTaskRewardReceived(
            taskCycleId: taskCycleId,
            rewardKey: rewardKey,
            receivedOn: receivedOn,
            holderId: holderId,
            accountId: accountId,
            usableStartOn: usableStartOn,
            usableEndBefore: usableEndBefore,
            note: note,
            actorUserId: userId
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func toggleOpportunityFollowed(_ item: OpportunityLedgerItem) async throws {
        guard let userId = currentUser?.id, !userId.isEmpty else { return }
        try await opportunityWriteService.setFollowed(
            userId: userId,
            accountId: item.account.id,
            followed: !item.followed,
            expectedRevision: item.userStateRevision > 0 ? item.userStateRevision : nil
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func updateOpportunityReminderState(
        eventKey: String,
        action: String,
        untilAt: String? = nil,
        deadlineUtc: String? = nil,
        expectedRevision: Int? = nil
    ) async throws {
        guard let userId = currentUser?.id, !userId.isEmpty else { return }
        try await opportunityWriteService.updateReminderState(
            userId: userId,
            eventKey: eventKey,
            action: action,
            untilAt: untilAt,
            deadlineUtc: deadlineUtc,
            expectedRevision: expectedRevision
        )
        await reloadData()
        scheduleBackgroundSync()
    }

    public func confirmOpportunityEligibility(
        accountId: String,
        eligibility: String,
        eligibleFromOn: String?,
        note: String?,
        expectedRevision: Int
    ) async throws {
        try await performWithSilentRefresh {
            try await self.opportunityRemote.confirmOpportunityEligibility(
                accountId: accountId,
                eligibility: eligibility,
                eligibleFromOn: eligibleFromOn,
                note: note,
                expectedRevision: expectedRevision
            )
        }
        scheduleBackgroundSync()
    }

    public func confirmOpeningBalance(
        accountId: String,
        cycleId: String,
        openingUsedCount: Int,
        openingUsedMinor: Int,
        asOfOn: String,
        expectedRevision: Int
    ) async throws {
        try await performWithSilentRefresh {
            try await self.opportunityRemote.confirmOpeningBalance(
                accountId: accountId,
                cycleId: cycleId,
                openingUsedCount: openingUsedCount,
                openingUsedMinor: openingUsedMinor,
                asOfOn: asOfOn,
                expectedRevision: expectedRevision
            )
        }
        scheduleBackgroundSync()
    }

    public func createOpportunityAccount(
        definitionId: String,
        holderId: String,
        scopeKind: String,
        cardIds: [String],
        eligibility: String,
        eligibleFromOn: String?,
        note: String?
    ) async throws {
        _ = try await performWithSilentRefresh {
            try await self.opportunityRemote.createOpportunityAccount(
                definitionId: definitionId,
                holderId: holderId,
                scopeKind: scopeKind,
                cardIds: cardIds,
                eligibility: eligibility,
                eligibleFromOn: eligibleFromOn,
                note: note
            )
        }
        scheduleBackgroundSync()
    }

    public func fetchOpportunityUsageHistory(accountId: String) async throws -> OpportunityUsageHistoryResponseDTO {
        try await performWithSilentRefresh {
            try await self.opportunityRemote.getUsageHistory(accountId: accountId)
        }
    }

    public func clearAllSyncRejectedNotices() async {
        try? await syncEngine.clearRejectedNotices()
        syncRejectedNotices = []
    }

    public func allBanks() async -> [Bank] {
        (try? await queryService.fetchBanks()) ?? []
    }

    public func cardProducts(for bankId: String? = nil) async -> [CardProduct] {
        (try? await queryService.fetchCardProducts(bankId: bankId)) ?? []
    }

    public func loadDemoData(onlyIfNeeded: Bool = false) async {
        let now = ISO8601DateFormatter().string(from: Date())
        // 演示账单的还款日相对当天生成：固定历史日期会随真实日期漂移，
        // 让「逾期 / 待还」状态和依赖它的断言失去确定性。字符串在进 DB 写闭包前算好，
        /// 闭包是 Sendable 的，捕获局部函数/DateFormatter 会编译失败。
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd"
        df.timeZone = TimeZone(identifier: "Asia/Shanghai")
        let dueSoon = df.string(from: Date().addingTimeInterval(3 * 86400))
        let overdueDue = df.string(from: Date().addingTimeInterval(-31 * 86400))
        do {
            try await dbManager.dbWriter.write { db in
                if onlyIfNeeded, try SyncMeta.fetchOne(db, key: "ui_test_seeded") != nil {
                    return
                }
                let holder = CardHolder(
                    id: "holder-me",
                    createdBy: "user-1",
                    managedBy: "user-1",
                    name: "自用",
                    createdAt: now
                )
                try holder.save(db)
                // 仅有已结清账单的持卡人：锁「筛选选项不能只来自待还账单」的回归
                let holder2 = CardHolder(
                    id: "holder-wang",
                    createdBy: "user-1",
                    managedBy: "user-1",
                    name: "王五",
                    createdAt: now
                )
                try holder2.save(db)

                let bank1 = Bank(id: "bank-cmb", name: "招商银行", shortName: "招行")
                let bank2 = Bank(id: "bank-icbc", name: "工商银行", shortName: "工行")
                let bank3 = Bank(id: "bank-boc", name: "中国银行", shortName: "中行")
                let bank4 = Bank(id: "bank-ccb", name: "建设银行", shortName: "建行")
                try bank1.save(db)
                try bank2.save(db)
                try bank3.save(db)
                try bank4.save(db)

                let prod1 = CardProduct(
                    id: "prod-cmb-1",
                    bankId: "bank-cmb",
                    bankName: "招商银行",
                    cardName: "经典白金卡",
                    paymentDueType: .fixed,
                    paymentDueValue: 25
                )
                let prod2 = CardProduct(
                    id: "prod-icbc-1",
                    bankId: "bank-icbc",
                    bankName: "工商银行",
                    cardName: "工银大莱卡",
                    paymentDueType: .fixed,
                    paymentDueValue: 26
                )
                let prod3 = CardProduct(
                    id: "prod-boc-1",
                    bankId: "bank-boc",
                    bankName: "中国银行",
                    cardName: "长城世界卡",
                    paymentDueType: .fixed,
                    paymentDueValue: 28
                )
                try prod1.save(db)
                try prod2.save(db)
                try prod3.save(db)

                let prod4 = CardProduct(
                    id: "prod-ccb-1",
                    bankId: "bank-ccb",
                    bankName: "建设银行",
                    cardName: "龙卡全球支付卡",
                    paymentDueType: .fixed,
                    paymentDueValue: 20
                )
                try prod4.save(db)

                let card1 = CreditCard(
                    id: "card-cmb-1",
                    holderId: "holder-me",
                    cardProductId: "prod-cmb-1",
                    billingDay: 5,
                    cardNumberLast4: "8888",
                    creditLimit: 60000.0,
                    createdAt: now
                )
                let card2 = CreditCard(
                    id: "card-icbc-1",
                    holderId: "holder-me",
                    cardProductId: "prod-icbc-1",
                    billingDay: 1,
                    cardNumberLast4: "6666",
                    creditLimit: 50000.0,
                    createdAt: now
                )
                let card3 = CreditCard(
                    id: "card-boc-1",
                    holderId: "holder-me",
                    cardProductId: "prod-boc-1",
                    billingDay: 10,
                    cardNumberLast4: "1234",
                    creditLimit: 100000.0,
                    createdAt: now
                )
                try card1.save(db)
                try card2.save(db)
                try card3.save(db)

                let card4 = CreditCard(
                    id: "card-ccb-1",
                    holderId: "holder-wang",
                    cardProductId: "prod-ccb-1",
                    billingDay: 15,
                    cardNumberLast4: "2222",
                    creditLimit: 30000.0,
                    createdAt: now
                )
                try card4.save(db)

                // 账单 1：待还账单
                let bill1 = Bill(
                    id: "bill-cmb-202610",
                    cardId: "card-cmb-1",
                    billMonth: "2026-10",
                    statementDate: "2026-10-05",
                    billAmount: 12800.50,
                    minPayment: 1280.0,
                    dueDate: dueSoon,
                    status: "unpaid",
                    createdAt: now
                )
                // 账单 2：逾期账单
                let bill2 = Bill(
                    id: "bill-icbc-202609",
                    cardId: "card-icbc-1",
                    billMonth: "2026-09",
                    statementDate: "2026-09-01",
                    billAmount: 5430.00,
                    minPayment: 543.0,
                    dueDate: overdueDue,
                    status: "unpaid",
                    createdAt: now
                )
                // 账单 3：已结清账单
                let bill3 = Bill(
                    id: "bill-boc-202609",
                    cardId: "card-boc-1",
                    billMonth: "2026-09",
                    statementDate: "2026-09-10",
                    billAmount: 8900.00,
                    minPayment: 890.0,
                    dueDate: "2026-09-28",
                    status: "paid",
                    createdAt: now
                )
                try bill1.save(db)
                try bill2.save(db)
                try bill3.save(db)

                // 账单 4：王五名下唯一账单（已结清）——待还 tab 下该持卡人无任何账单
                let bill4 = Bill(
                    id: "bill-ccb-202609",
                    cardId: "card-ccb-1",
                    billMonth: "2026-09",
                    statementDate: "2026-09-15",
                    billAmount: 2600.00,
                    minPayment: 260.0,
                    dueDate: overdueDue,
                    status: "paid",
                    createdAt: now
                )
                try bill4.save(db)

                // 王五那期的结清 payment
                let pay4 = Payment(
                    id: "pay-ccb-full",
                    billId: "bill-ccb-202609",
                    amount: 2600.00,
                    paidAt: overdueDue,
                    channel: "手机银行",
                    note: "结清",
                    idempotencyKey: "init-key-4",
                    createdAt: now
                )
                try pay4.save(db)

                // 账单 5：中行卡的已结清历史期——锁「最大免息期不展示历史账单」的回归
                let bill5 = Bill(
                    id: "bill-boc-202608",
                    cardId: "card-boc-1",
                    billMonth: "2026-08",
                    statementDate: "2026-08-10",
                    billAmount: 7500.00,
                    minPayment: 750.0,
                    dueDate: overdueDue,
                    status: "paid",
                    createdAt: now
                )
                try bill5.save(db)
                let pay5 = Payment(
                    id: "pay-boc-202608",
                    billId: "bill-boc-202608",
                    amount: 7500.00,
                    paidAt: overdueDue,
                    channel: "手机银行",
                    note: "结清",
                    idempotencyKey: "init-key-5",
                    createdAt: now
                )
                try pay5.save(db)

                // 为账单 3 写入结清的 payment
                let pay3 = Payment(
                    id: "pay-boc-full",
                    billId: "bill-boc-202609",
                    amount: 8900.00,
                    paidAt: "2026-09-20",
                    channel: "手机银行",
                    note: "结清",
                    idempotencyKey: "init-key",
                    createdAt: now
                )
                try pay3.save(db)

                let promo1 = PromoRecord(
                    id: "demo-promo-cmb",
                    cardProductId: "prod-cmb-1",
                    bankId: "bank-cmb",
                    bankName: "招商银行",
                    title: "掌上生活周三 5 折餐饮券",
                    description: "每周三 10:00 起可在掌上生活 App 抢指定品牌餐饮 5 折代金券。",
                    discountType: "折扣",
                    conditions: "招商银行信用卡持卡人限每周参与 1 次",
                    isActive: true,
                    createdAt: now
                )
                let promo2 = PromoRecord(
                    id: "demo-promo-icbc",
                    cardProductId: "prod-icbc-1",
                    bankId: "bank-icbc",
                    bankName: "工商银行",
                    title: "工银信用卡周末商超满 100 减 20",
                    description: "周五至周日绑定微信/支付宝使用工行信用卡单笔满 100 元立减 20 元。",
                    discountType: "满减",
                    conditions: "每自然月限享受 2 次优惠，名额有限先到先得",
                    isActive: true,
                    createdAt: now
                )
                try promo1.save(db)
                try promo2.save(db)

                if onlyIfNeeded {
                    try SyncMeta(key: "ui_test_seeded", value: "1").save(db)
                }
            }
            self.isLoggedIn = true
            self.payables = Self.generateDemoPayables()
            self.payablesError = nil
            await reloadData()
        } catch {
            print("Failed to load demo data: \(error)")
        }
    }

    public func recommendCardsOffline(input: PurchaseRecommendationInput) -> RecommendationEngineOutput {
        let groupByAccountId = Dictionary(uniqueKeysWithValues: creditAccountGroups.map { ($0.account.id, $0) })
        let scopedCards = cards.filter { item in
            guard let targetHolder = input.holderId, !targetHolder.isEmpty, targetHolder != "all" else {
                return true
            }
            return item.card.holderId == targetHolder
        }
        let snapshots: [OfflineCardSnapshot] = scopedCards.map { item in
            let account = item.card.accountId.flatMap { groupByAccountId[$0]?.account }
            let poolUnpaid = item.card.accountId.flatMap { groupByAccountId[$0]?.unpaidAmount } ?? item.remainingAmount
            return OfflineCardSnapshot(
                card: item.card,
                product: item.product,
                holderName: item.holderName,
                account: account,
                cardUnpaidTotal: item.remainingAmount,
                poolUnpaidTotal: poolUnpaid
            )
        }
        return CardRecommendationEngine.rankCardsForPurchase(
            snapshots: snapshots,
            input: input,
            rates: dashboardRates
        )
    }

    public func recommendCards(input: PurchaseRecommendationInput) async -> (output: RecommendationEngineOutput, isOfflineFallback: Bool) {
        if isLoggedIn, !UITestConfiguration.isEnabled, !CommandLine.arguments.contains("--demo-mode") {
            do {
                let remote = try await performWithSilentRefresh { [recommendationsService] in
                    try await recommendationsService.getCardRecommendations(input: input)
                }
                return (remote, false)
            } catch {
                // 离线或后端接口未就绪时自动降级到本地纯规则评分引擎
            }
        }
        return (recommendCardsOffline(input: input), true)
    }
}
