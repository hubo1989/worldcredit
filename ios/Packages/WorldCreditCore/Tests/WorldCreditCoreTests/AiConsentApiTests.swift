import Foundation
import Testing
@testable import WorldCreditCore

@Suite("AI consent API authentication and failures")
struct AiConsentApiTests {
    private func response(for request: URLRequest, status: Int = 200, json: String) -> (Data, URLResponse) {
        (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }

    private func makeClient(handler: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse)) -> ApiClient {
        ApiClient(baseURL: URL(string: "https://test.local")!, session: MockNetworkSession(handler: handler), token: "session-token", useKeychain: false)
    }

    @Test("Reading consent state uses the authenticated GET endpoint")
    func fetchConsentState() async throws {
        let client = makeClient { request in
            #expect(request.url?.path == "/api/auth/ai-consent")
            #expect(request.httpMethod == "GET")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer session-token")
            return response(
                for: request,
                json: #"{"granted":true,"version":"2026-11-29","consented_at":"2026-12-01T10:00:00.000Z","revoked_at":null,"current_version":"2026-11-29"}"#
            )
        }
        let state = try await client.fetchAiConsent()
        #expect(state.granted)
        #expect(state.version == "2026-11-29")
        #expect(state.consentedAt == "2026-12-01T10:00:00.000Z")
        #expect(state.revokedAt == nil)
        #expect(state.currentVersion == "2026-11-29")
    }

    @Test("Granting consent posts only the boolean flag")
    func grantConsent() async throws {
        let client = makeClient { request in
            #expect(request.url?.path == "/api/auth/ai-consent")
            #expect(request.httpMethod == "POST")
            let body = try #require(request.httpBody)
            let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(json["granted"] as? Bool == true)
            #expect(json["version"] == nil, "同意版本必须由服务端写入，客户端不得提交")
            return response(
                for: request,
                json: #"{"granted":true,"version":"2026-11-29","consented_at":"2026-12-22T01:02:03.000Z","revoked_at":null,"current_version":"2026-11-29"}"#
            )
        }
        let state = try await client.updateAiConsent(granted: true)
        #expect(state.granted)
    }

    @Test("Revoking consent posts granted=false")
    func revokeConsent() async throws {
        let client = makeClient { request in
            let body = try #require(request.httpBody)
            let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(json["granted"] as? Bool == false)
            return response(
                for: request,
                json: #"{"granted":false,"version":"2026-11-29","consented_at":"2026-12-01T10:00:00.000Z","revoked_at":"2026-12-22T01:02:03.000Z","current_version":"2026-11-29"}"#
            )
        }
        let state = try await client.updateAiConsent(granted: false)
        #expect(state.granted == false)
        #expect(state.revokedAt == "2026-12-22T01:02:03.000Z")
    }

    @Test("Server-side consent block is recognizable by its business code")
    func consentRequiredDetection() async throws {
        let blocked = makeClient { request in
            response(
                for: request,
                status: 403,
                json: #"{"error":"请先开启 AI 智能账单解析授权后再使用该功能","code":"AI_CONSENT_REQUIRED"}"#
            )
        }
        do {
            _ = try await blocked.fetchAiConsent()
            Issue.record("403 AI_CONSENT_REQUIRED 应当抛出错误")
        } catch {
            #expect(ApiClient.isAiConsentRequired(error))
            #expect((error as NSError).localizedDescription == "请先开启 AI 智能账单解析授权后再使用该功能")
        }

        let other = makeClient { request in
            response(for: request, status: 500, json: #"{"error":"服务暂时不可用","code":"INTERNAL_ERROR"}"#)
        }
        do {
            _ = try await other.fetchAiConsent()
            Issue.record("500 应当抛出错误")
        } catch {
            #expect(ApiClient.isAiConsentRequired(error) == false)
        }
    }
}
