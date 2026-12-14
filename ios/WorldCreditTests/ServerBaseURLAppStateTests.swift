import XCTest
import GRDB
import WorldCreditCore
@testable import WorldCredit

@MainActor
final class ServerBaseURLAppStateTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    private actor RecordingNetwork: NetworkSession {
        private(set) var requestedURLs: [String] = []

        func data(for request: URLRequest) async throws -> (Data, URLResponse) {
            let url = try XCTUnwrap(request.url)
            requestedURLs.append(url.absoluteString)
            let body: Data
            if url.path.hasSuffix("/api/app-config") {
                body = Data(#"{"allow_registration":true}"#.utf8)
            } else {
                body = Data(#"{"ok":true}"#.utf8)
            }
            return (body, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    override func setUp() {
        super.setUp()
        suiteName = "ServerBaseURLAppStateTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    private func makeState(loggedIn: Bool) throws -> (AppState, RecordingNetwork, DatabaseManager) {
        let db = try DatabaseManager.inMemory()
        try db.dbWriter.write { db in
            try db.execute(sql: """
                INSERT INTO banks (id, name) VALUES ('bank', '测试银行');
                INSERT INTO card_products (id, bank_id, bank_name, card_name, currency, payment_due_type, payment_due_value)
                VALUES ('product', 'bank', '测试银行', '测试卡', 'CNY', 'fixed', 25);
                INSERT INTO card_holders (id, created_by, managed_by, name, created_at)
                VALUES ('holder', 'u1', 'u1', '持卡人', '2026-01-01');
                INSERT INTO credit_cards (id, holder_id, card_product_id, billing_day, credit_limit)
                VALUES ('card', 'holder', 'product', 10, 10000);
                INSERT INTO bills (id, card_id, bill_month, bill_amount, due_date, status)
                VALUES ('bill', 'card', '2026-10', 100, '2026-10-30', 'unpaid');
                """)
        }
        let network = RecordingNetwork()
        let client = ApiClient(
            baseURL: ServerBaseURLConfig.defaultURL,
            session: network,
            token: loggedIn ? "session-token" : nil,
            useKeychain: false
        )
        let state = AppState(
            dbManager: db,
            apiClient: client,
            clearUserData: { try await db.clearUserData() },
            baseURLDefaults: defaults
        )
        state.isLoggedIn = loggedIn
        state.currentUser = loggedIn ? SessionUser(id: "u1", email: "u1@example.test") : nil
        return (state, network, db)
    }

    func testUpdateBaseURLWhileLoggedOutPersistsAndUpdatesApiClient() async throws {
        let (state, _, _) = try makeState(loggedIn: false)

        let updated = try await state.updateServerBaseURL("selfhosted.all-bill.test/")
        XCTAssertEqual(updated.absoluteString, "https://selfhosted.all-bill.test")
        XCTAssertEqual(state.serverBaseURL, updated)
        XCTAssertEqual(state.apiClient.baseURL, updated)
        XCTAssertTrue(state.isUsingCustomBaseURL)
        XCTAssertEqual(ServerBaseURLConfig.currentURL(defaults: defaults), updated)

        let restored = try await state.resetServerBaseURL()
        XCTAssertEqual(restored, ServerBaseURLConfig.defaultURL)
        XCTAssertEqual(state.serverBaseURL, ServerBaseURLConfig.defaultURL)
        XCTAssertEqual(state.apiClient.baseURL, ServerBaseURLConfig.defaultURL)
        XCTAssertFalse(state.isUsingCustomBaseURL)
    }

    func testUpdateBaseURLWhileLoggedInLogsOutAndClearsLocalData() async throws {
        let (state, _, db) = try makeState(loggedIn: true)

        let updated = try await state.updateServerBaseURL("https://private.example.com")
        XCTAssertEqual(updated.absoluteString, "https://private.example.com")
        XCTAssertFalse(state.isLoggedIn, "切换服务器后必须退出当前登录态")
        XCTAssertNil(state.currentUser)
        XCTAssertNil(state.apiClient.token, "旧服务器 token 必须已清除")
        XCTAssertEqual(state.apiClient.baseURL, updated)
        XCTAssertEqual(state.serverBaseURL, updated)

        let remainingBills = try await db.dbWriter.read { db in
            try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM bills") ?? -1
        }
        XCTAssertEqual(remainingBills, 0, "切换服务器后本地离线账单缓存应已清理")
    }

    func testSettingIdenticalBaseURLWhileLoggedInIsNoOp() async throws {
        let (state, _, _) = try makeState(loggedIn: true)

        let unchanged = try await state.updateServerBaseURL("https://app.all-bill.com/")
        XCTAssertEqual(unchanged, ServerBaseURLConfig.defaultURL)
        XCTAssertTrue(state.isLoggedIn, "未改变地址时不应触发登出")
        XCTAssertEqual(state.apiClient.token, "session-token")
    }

    func testTestServerConnectionUsesNormalizedURL() async throws {
        let (state, network, _) = try makeState(loggedIn: false)

        let tested = try await state.testServerConnection("staging.example.com/")
        XCTAssertEqual(tested.absoluteString, "https://staging.example.com")
        let urls = await network.requestedURLs
        XCTAssertEqual(urls, ["https://staging.example.com/api/app-config"])
    }
}
