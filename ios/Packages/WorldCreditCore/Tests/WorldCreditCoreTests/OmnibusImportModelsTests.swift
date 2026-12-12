import Foundation
import Testing
@testable import WorldCreditCore

@Suite("Omnibus Import & Multi-Gmail Contracts")
struct OmnibusImportModelsTests {
    private func makeClient(
        handler: @escaping @Sendable (URLRequest) throws -> (Data, URLResponse)
    ) -> ApiClient {
        ApiClient(
            baseURL: URL(string: "https://test.local")!,
            session: MockNetworkSession(handler: handler),
            token: "session-token",
            useKeychain: false
        )
    }

    @Test("BillImportDraftDTO 解码支持 subtotals、attachment_ids 与 legacy_ledger")
    func decodesFullDraftDTO() throws {
        let json = """
        {
          "id": "draft-1",
          "created_by": "u-1",
          "source_type": "pdf",
          "status": "draft",
          "parse_status": "needs_password",
          "card_id": null,
          "holder_id": "h-1",
          "source_connection_id": "conn-1",
          "source_label": "HSBC Statement",
          "parsed_payload": {
            "bank_name": "HSBC HK",
            "card_last4": "8848",
            "bill_amount": 12450.5,
            "min_payment": 500,
            "currency": "HKD",
            "bill_month": "2026-10",
            "statement_date": "2026-10-15",
            "due_date": "2026-11-05",
            "attachment_ids": ["att-1", "att-2"],
            "card_subtotals": [
              { "card_last4": "8848", "card_name": "Red", "amount": 8000, "currency": "HKD" },
              { "card_last4": "1122", "card_name": "Pulse", "amount": 4450.5, "currency": "HKD" }
            ],
            "legacy_ledger": {
              "entry_id": "le-1",
              "ledger_id": "gl-1",
              "paid_amount": 300,
              "payment_status": "partial",
              "payment_date": "2026-10-20",
              "payment_note": "已还部分"
            }
          },
          "attribution_source": "connection_default",
          "attribution_trusted": false,
          "password_hint": "身份证后6位",
          "error_message": "需要 PDF 密码",
          "confidence": 0.91,
          "created_at": "2026-10-16T08:00:00Z"
        }
        """
        let dto = try JSONDecoder().decode(BillImportDraftDTO.self, from: Data(json.utf8))
        #expect(dto.id == "draft-1")
        #expect(dto.parseStatus == "needs_password")
        #expect(dto.parsedPayload.attachmentIds == ["att-1", "att-2"])
        #expect(dto.parsedPayload.currency == "HKD")
        #expect(dto.parsedPayload.cardSubtotals?.count == 2)
        #expect(dto.parsedPayload.legacyLedger?.paidAmount == 300)
        #expect(dto.passwordHint == "身份证后6位")
        #expect(dto.attributionSource == "connection_default")
    }

    @Test("GmailConnectionDTO 支持整数 sync_enabled 与缺失默认值")
    func decodesGmailConnectionWithSQLiteBool() throws {
        let json = """
        [
          {
            "id": "conn-1",
            "email": "main@gmail.com",
            "display_label": "家庭主邮箱",
            "default_holder_id": "h-1",
            "attribution_mode": "force_default_unless_conflict",
            "sync_enabled": 1,
            "status": "active",
            "created_at": "2026-10-01T00:00:00Z"
          },
          {
            "id": "conn-2",
            "email": "spouse@gmail.com",
            "sync_enabled": 0
          }
        ]
        """
        let list = try JSONDecoder().decode([GmailConnectionDTO].self, from: Data(json.utf8))
        #expect(list.count == 2)
        #expect(list[0].syncEnabled == true)
        #expect(list[0].displayLabel == "家庭主邮箱")
        #expect(list[0].attributionMode == "force_default_unless_conflict")
        #expect(list[1].syncEnabled == false)
        #expect(list[1].attributionMode == "auto_then_default")
        #expect(list[1].status == "active")
    }

    @Test("confirmBillImportDraft 遇到 409 CONFLICT DUPLICATE_BILL 时保留现有账单详情")
    func surfacesDuplicateBillConflict409() async throws {
        let session = MockNetworkSession { request in
            #expect(request.url?.path == "/api/rpc/billDrafts/confirmBillImportDraft")
            let body = """
            {
              "error": "检测到同卡同账期已存在账单",
              "code": "CONFLICT",
              "details": {
                "reason": "DUPLICATE_BILL",
                "existing_bill": {
                  "id": "bill-existing-9",
                  "bill_month": "2026-10",
                  "bill_amount": 5200.0,
                  "paid_amount": 0,
                  "status": "unpaid"
                },
                "draft_bill": {
                  "bill_amount": 5400.0,
                  "due_date": "2026-11-10",
                  "currency": "USD"
                }
              }
            }
            """
            let res = HTTPURLResponse(
                url: request.url!,
                statusCode: 409,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (Data(body.utf8), res)
        }
        let client = ApiClient(
            baseURL: URL(string: "https://test.local")!,
            session: session,
            token: "session-token",
            useKeychain: false
        )

        do {
            _ = try await client.confirmBillImportDraft(draftId: "draft-dup")
            Issue.record("Expected 409 conflict error")
        } catch let error as NSError {
            #expect(error.code == 409)
            #expect((error.userInfo["rpc_code"] as? String) == "CONFLICT")
            let conflict = DuplicateBillConflictDetails.parse(from: error)
            #expect(conflict?.existingBillId == "bill-existing-9")
            #expect(conflict?.currency == "USD")
            #expect(conflict?.existingAmount == 5200.0)
            #expect(conflict?.draftAmount == 5400.0)
        }
    }

    @Test("confirmBillImportDraft 携带原子 patch 时将 patch 与 conflict_resolution 合并进单次 RPC")
    func confirmBillImportDraftEncodesAtomicPatch() async throws {
        final class Capture: @unchecked Sendable {
            var body: [String: Any]?
        }
        let capture = Capture()
        let session = MockNetworkSession { request in
            #expect(request.url?.path == "/api/rpc/billDrafts/confirmBillImportDraft")
            if let data = request.httpBody {
                capture.body = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            }
            let resJSON = """
            {"data":{"id":"bill-new-1","card_id":"card-1","bill_month":"2026-10","bill_amount":888.5,"due_date":"2026-11-10","status":"unpaid","created_at":"2026-11-01T00:00:00Z"}}
            """
            let res = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (Data(resJSON.utf8), res)
        }
        let client = ApiClient(
            baseURL: URL(string: "https://test.local")!,
            session: session,
            token: "session-token",
            useKeychain: false
        )
        let payload = BillDraftPayloadDTO(
            isBill: true,
            billMonth: "2026-10",
            billAmount: 888.5,
            dueDate: "2026-11-10"
        )
        let bill = try await client.confirmBillImportDraft(
            draftId: "draft-1",
            conflictResolution: "merge_update",
            cardId: "card-1",
            holderId: "holder-1",
            parsedPayload: payload
        )
        #expect(bill.id == "bill-new-1")
        let args = capture.body?["args"] as? [Any]
        #expect(args?.count == 2)
        #expect(args?.first as? String == "draft-1")
        let opts = args?.last as? [String: Any]
        #expect(opts?["conflict_resolution"] as? String == "merge_update")
        let patch = opts?["patch"] as? [String: Any]
        #expect(patch?["card_id"] as? String == "card-1")
        #expect(patch?["holder_id"] as? String == "holder-1")
        let parsed = patch?["parsed_payload"] as? [String: Any]
        #expect(parsed?["bill_amount"] as? Double == 888.5)
    }

    @Test("密码本 CRUD 与导入偏好接口发送正确的 RPC 与路径")
    func callsVaultAndImportPreferenceEndpoints() async throws {
        final class Capture: @unchecked Sendable {
            private let lock = NSLock()
            private var paths: [String] = []
            func append(_ p: String) {
                lock.withLock { paths.append(p) }
            }
            func all() -> [String] {
                lock.withLock { paths }
            }
        }
        let capture = Capture()

        let client = makeClient { request in
            let path = request.url?.path ?? ""
            capture.append(path)

            let url = request.url!
            let res = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!

            if path == "/api/rpc/passwordVault/listPasswordRules" {
                let json = """
                {
                  "data": [
                    {
                      "id": "pw-1",
                      "user_id": "u-1",
                      "label": "招商身份证后6位",
                      "hint": "***4321",
                      "use_count": 3,
                      "created_at": "2026-10-01T00:00:00Z",
                      "updated_at": "2026-10-01T00:00:00Z"
                    }
                  ]
                }
                """
                return (Data(json.utf8), res)
            }
            if path == "/api/rpc/preferences/getUserImportPreferences" {
                return (Data(#"{"data":{"auto_commit_trusted_email":false}}"#.utf8), res)
            }
            if path == "/api/rpc/preferences/updateUserImportPreferences" {
                return (Data(#"{"data":{"auto_commit_trusted_email":true}}"#.utf8), res)
            }
            return (Data(#"{"data":{}}"#.utf8), res)
        }

        let rules = try await client.listPasswordRules()
        #expect(rules.count == 1)
        #expect(rules[0].label == "招商身份证后6位")

        let prefs = try await client.fetchImportPreferences()
        #expect(prefs.autoCommitTrustedEmail == false)

        let updated = try await client.updateImportPreferences(autoCommitTrustedEmail: true)
        #expect(updated.autoCommitTrustedEmail == true)

        let recorded = capture.all()
        #expect(recorded.contains("/api/rpc/passwordVault/listPasswordRules"))
        #expect(recorded.contains("/api/rpc/preferences/getUserImportPreferences"))
        #expect(recorded.contains("/api/rpc/preferences/updateUserImportPreferences"))
    }

    @Test("fetchAttachmentData 对含斜杠的 file_ref 做单段编码")
    func encodesAttachmentIdPathSegment() async throws {
        final class PathBox: @unchecked Sendable {
            var rawPath: String?
        }
        let box = PathBox()
        let client = makeClient { request in
            box.rawPath = request.url?.absoluteString
            let res = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/pdf"]
            )!
            return (Data("%PDF-1.4".utf8), res)
        }
        let (data, mime) = try await client.fetchAttachmentData(attachmentId: "folder/att 1")
        #expect(String(data: data, encoding: .utf8) == "%PDF-1.4")
        #expect(mime == "application/pdf")
        #expect(box.rawPath == "https://test.local/api/attachments/folder%2Fatt%201")
    }

    @Test("batchDiscardBillDrafts 与 batchRetryParseDrafts 解码幂等与批量结果")
    func decodesBatchDraftActions() async throws {
        let client = makeClient { request in
            let res = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            if request.url?.path == "/api/rpc/billDrafts/batchDiscardBillDrafts" {
                let body = #"{"data":{"discarded_count":10,"skipped_count":5}}"#
                return (Data(body.utf8), res)
            }
            if request.url?.path == "/api/rpc/billDrafts/batchRetryParseDrafts" {
                let body = #"{"data":{"succeeded_ids":["d1"],"failed":[{"id":"d2","error":"AI 接口限流 (HTTP 429)"}]}}"#
                return (Data(body.utf8), res)
            }
            return (Data(#"{"data":{}}"#.utf8), res)
        }

        let discardRes = try await client.batchDiscardBillDrafts(draftIds: ["d1", "d2"])
        #expect(discardRes.discardedCount == 10)
        #expect(discardRes.skippedCount == 5)

        let retryRes = try await client.batchRetryParseDrafts(draftIds: ["d1", "d2"])
        #expect(retryRes.succeededIds == ["d1"])
        #expect(retryRes.failed.count == 1)
        #expect(retryRes.failed[0].id == "d2")
        #expect(retryRes.failed[0].error.contains("429"))
    }

    @Test("forceClearBillDrafts 发送 scope 参数并解码 cleared_count 与 remaining_draft_count")
    func decodesForceClearDrafts() async throws {
        let client = makeClient { request in
            let res = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            #expect(request.url?.path == "/api/rpc/billDrafts/forceClearBillDrafts")
            let body = #"{"data":{"cleared_count":235,"remaining_draft_count":0}}"#
            return (Data(body.utf8), res)
        }

        let result = try await client.forceClearBillDrafts(scope: "all")
        #expect(result.clearedCount == 235)
        #expect(result.remainingDraftCount == 0)
    }

    @Test("emailRules RPC 与草稿忽略发件人选项")
    func emailRecognitionRulesRpcAndDraftOptions() async throws {
        final class RulePathCapture: @unchecked Sendable {
            private let lock = NSLock()
            private var paths: [String] = []
            func record(_ path: String) {
                lock.lock(); defer { lock.unlock() }
                paths.append(path)
            }
            func all() -> [String] {
                lock.lock(); defer { lock.unlock() }
                return paths
            }
        }
        let capture = RulePathCapture()
        let client = makeClient { request in
            let path = request.url?.path ?? ""
            capture.record(path)
            let res = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            if path == "/api/rpc/emailRules/listEmailRecognitionRules" {
                let json = """
                {
                  "data": [
                    {
                      "id": "er-1",
                      "rule_type": "ignore_sender",
                      "sender_email": "promo@bank.test",
                      "subject_keyword": null,
                      "bank_alias": null,
                      "target_bank_id": null,
                      "target_bank_name": null,
                      "target_card_id": null,
                      "target_card_label": null,
                      "source_draft_id": "d-1",
                      "hit_count": 2,
                      "last_hit_at": null,
                      "created_at": "2026-12-09T10:00:00Z",
                      "updated_at": "2026-12-09T10:00:00Z"
                    }
                  ]
                }
                """
                return (Data(json.utf8), res)
            }
            return (Data(#"{"data":{"deleted":true}}"#.utf8), res)
        }

        let rules = try await client.listEmailRecognitionRules()
        #expect(rules.count == 1)
        #expect(rules[0].ruleType == "ignore_sender")
        #expect(rules[0].senderEmail == "promo@bank.test")

        try await client.deleteEmailRecognitionRule(ruleId: "er-1")
        try await client.discardBillImportDraft(draftId: "d-1", ignoreSender: true)

        let recorded = capture.all()
        #expect(recorded.contains("/api/rpc/emailRules/listEmailRecognitionRules"))
        #expect(recorded.contains("/api/rpc/emailRules/deleteEmailRecognitionRule"))
        #expect(recorded.contains("/api/rpc/billDrafts/discardBillImportDraft"))
    }

    @Test("BillImportDraftDTO 解码 suggested_new_card 且 confirmBillImportDraft 发送 quick_create_card")
    func decodesSuggestedNewCardAndSendsQuickCreateCard() async throws {
        let json = """
        {
          "id": "draft-auto-card",
          "created_by": "u-1",
          "source_type": "email",
          "status": "draft",
          "parse_status": "ready",
          "card_id": null,
          "holder_id": "h-1",
          "parsed_payload": {
            "bank_name": "招商银行",
            "card_last4": "9527",
            "bill_amount": 1234.56,
            "currency": "CNY",
            "bill_month": "2026-11",
            "statement_date": "2026-11-15",
            "due_date": "2026-12-05"
          },
          "suggested_new_card": {
            "bank_id": "bank-cmb",
            "bank_name": "招商银行",
            "card_product_id": "cp-cmb",
            "card_name": "招行经典白",
            "currency": "CNY",
            "holder_id": "h-1",
            "holder_name": "张三",
            "card_number_last4": "9527",
            "billing_day": 15,
            "credit_limit": 50000,
            "ready_to_create": true,
            "missing_fields": []
          },
          "created_at": "2026-11-16T08:00:00Z"
        }
        """
        let dto = try JSONDecoder().decode(BillImportDraftDTO.self, from: Data(json.utf8))
        #expect(dto.suggestedNewCard?.readyToCreate == true)
        #expect(dto.suggestedNewCard?.bankId == "bank-cmb")
        #expect(dto.suggestedNewCard?.cardNumberLast4 == "9527")
        #expect(dto.suggestedNewCard?.billingDay == 15)

        final class BodyCapture: @unchecked Sendable {
            var body: String = ""
        }
        let bodyCapture = BodyCapture()
        let client = makeClient { request in
            bodyCapture.body = String(data: request.httpBody ?? Data(), encoding: .utf8) ?? ""
            let res = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            let billJson = """
            {
              "data": {
                "id": "bill-created-1",
                "card_id": "card-created-1",
                "bill_month": "2026-11",
                "bill_amount": 1234.56,
                "min_payment": 0,
                "due_date": "2026-12-05",
                "status": "unpaid"
              }
            }
            """
            return (Data(billJson.utf8), res)
        }

        let bill = try await client.confirmBillImportDraft(
            draftId: "draft-auto-card",
            quickCreateCard: QuickCreateCardRequest(
                holderId: "h-1",
                cardProductId: "cp-cmb",
                bankId: "bank-cmb",
                cardName: "招行经典白",
                cardNumberLast4: "9527",
                billingDay: 15,
                creditLimit: 50000
            )
        )
        #expect(bill.cardId == "card-created-1")
        #expect(bodyCapture.body.contains("quick_create_card"))
        #expect(bodyCapture.body.contains("9527"))
    }
}
