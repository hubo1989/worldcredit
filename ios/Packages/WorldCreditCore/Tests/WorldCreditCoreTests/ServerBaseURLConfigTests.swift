import XCTest
@testable import WorldCreditCore

final class ServerBaseURLConfigTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "ServerBaseURLConfigTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    func testNormalizeAddsHTTPSAndStripsTrailingSlash() throws {
        let url1 = try ServerBaseURLConfig.normalize("my.bill.example.com/")
        XCTAssertEqual(url1.absoluteString, "https://my.bill.example.com")

        let url2 = try ServerBaseURLConfig.normalize("  HTTPS://My.Bill.Example.com:8443/subpath///  ")
        XCTAssertEqual(url2.absoluteString, "https://my.bill.example.com:8443/subpath")

        let url3 = try ServerBaseURLConfig.normalize("http://192.168.1.20:8787/")
        XCTAssertEqual(url3.absoluteString, "http://192.168.1.20:8787")
    }

    func testNormalizeRejectsInvalidInputs() {
        XCTAssertThrowsError(try ServerBaseURLConfig.normalize("   ")) { error in
            XCTAssertEqual(error as? ServerBaseURLValidationError, .empty)
        }
        XCTAssertThrowsError(try ServerBaseURLConfig.normalize("ftp://example.com")) { error in
            XCTAssertEqual(error as? ServerBaseURLValidationError, .unsupportedScheme("ftp"))
        }
        XCTAssertThrowsError(try ServerBaseURLConfig.normalize("https://user:pass@example.com")) { error in
            XCTAssertEqual(error as? ServerBaseURLValidationError, .embeddedCredentialsNotAllowed)
        }
        XCTAssertThrowsError(try ServerBaseURLConfig.normalize("https://example.com?foo=bar")) { error in
            XCTAssertEqual(error as? ServerBaseURLValidationError, .queryOrFragmentNotAllowed)
        }
        XCTAssertThrowsError(try ServerBaseURLConfig.normalize("https://example.com#section")) { error in
            XCTAssertEqual(error as? ServerBaseURLValidationError, .queryOrFragmentNotAllowed)
        }
        XCTAssertThrowsError(try ServerBaseURLConfig.normalize("https://bad host.example.com")) { error in
            XCTAssertEqual(error as? ServerBaseURLValidationError, .invalidFormat)
        }
    }

    func testDisplayTextFormatsCleanly() throws {
        XCTAssertEqual(ServerBaseURLConfig.displayText(for: ServerBaseURLConfig.defaultURL), "app.all-bill.com")
        let customPort = try ServerBaseURLConfig.normalize("https://bill.example.com:8443")
        XCTAssertEqual(ServerBaseURLConfig.displayText(for: customPort), "https://bill.example.com:8443")
        let customHTTP = try ServerBaseURLConfig.normalize("http://127.0.0.1:3000")
        XCTAssertEqual(ServerBaseURLConfig.displayText(for: customHTTP), "http://127.0.0.1:3000")
        let customPath = try ServerBaseURLConfig.normalize("https://example.com/wc")
        XCTAssertEqual(ServerBaseURLConfig.displayText(for: customPath), "https://example.com/wc")
    }

    func testSaveLoadAndResetPersistence() throws {
        XCTAssertEqual(ServerBaseURLConfig.currentURL(defaults: defaults), ServerBaseURLConfig.defaultURL)
        XCTAssertFalse(ServerBaseURLConfig.isCustomURL(ServerBaseURLConfig.defaultURL))

        let saved = try ServerBaseURLConfig.save("custom.all-bill.example/", defaults: defaults)
        XCTAssertEqual(saved.absoluteString, "https://custom.all-bill.example")
        XCTAssertEqual(ServerBaseURLConfig.currentURL(defaults: defaults), saved)
        XCTAssertTrue(ServerBaseURLConfig.isCustomURL(saved))

        // Saving default URL clears the stored override.
        let restored = try ServerBaseURLConfig.save("https://app.all-bill.com/", defaults: defaults)
        XCTAssertEqual(restored, ServerBaseURLConfig.defaultURL)
        XCTAssertNil(defaults.string(forKey: ServerBaseURLConfig.storageKey))

        _ = try ServerBaseURLConfig.save("https://another.example.com", defaults: defaults)
        ServerBaseURLConfig.reset(defaults: defaults)
        XCTAssertEqual(ServerBaseURLConfig.currentURL(defaults: defaults), ServerBaseURLConfig.defaultURL)
    }

    func testApiClientMutableBaseURLAndProbeServerConfig() async throws {
        actor ProbeMockSession: NetworkSession {
            var lastRequest: URLRequest?
            var statusCode: Int = 200
            var body: Data = Data(#"{"allow_registration":true}"#.utf8)

            func setResponse(statusCode: Int, body: String) {
                self.statusCode = statusCode
                self.body = Data(body.utf8)
            }

            func data(for request: URLRequest) async throws -> (Data, URLResponse) {
                lastRequest = request
                let url = request.url ?? URL(string: "https://fallback.invalid")!
                let response = HTTPURLResponse(url: url, statusCode: statusCode, httpVersion: nil, headerFields: nil)!
                return (body, response)
            }
        }

        let mock = ProbeMockSession()
        let client = ApiClient(
            baseURL: URL(string: "https://app.all-bill.com")!,
            session: mock,
            token: "secret-session-token",
            useKeychain: false
        )

        let target = URL(string: "https://selfhosted.example.com")!
        try await client.probeServerConfig(at: target)

        let req = await mock.lastRequest
        XCTAssertEqual(req?.url?.absoluteString, "https://selfhosted.example.com/api/app-config")
        XCTAssertNil(req?.value(forHTTPHeaderField: "Authorization"), "probe 不得携带认证凭据")

        // Mutating baseURL takes effect immediately.
        client.baseURL = target
        XCTAssertEqual(client.baseURL, target)

        // Non-200 fails probe.
        await mock.setResponse(statusCode: 503, body: #"{"error":"unavailable"}"#)
        do {
            try await client.probeServerConfig(at: target)
            XCTFail("Expected non-200 probe to throw")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("503"))
        }

        // Non-JSON fails probe.
        await mock.setResponse(statusCode: 200, body: "<html>not json</html>")
        do {
            try await client.probeServerConfig(at: target)
            XCTFail("Expected non-JSON probe to throw")
        } catch {
            XCTAssertFalse(error.localizedDescription.isEmpty)
        }
    }
}
