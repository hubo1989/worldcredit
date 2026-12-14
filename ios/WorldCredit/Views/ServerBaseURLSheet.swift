import SwiftUI
import WorldCreditCore

/// 允许用户在登录前或设置页中自定义后端 Base URL，支持格式归一化、连通性测试与一键恢复默认。
struct ServerBaseURLSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    @State private var inputText: String = ""
    @State private var isTesting: Bool = false
    @State private var isSaving: Bool = false
    @State private var testStatusMessage: String?
    @State private var testSucceeded: Bool = false
    @State private var saveErrorMessage: String?
    @State private var pendingAction: PendingAction?

    private enum PendingAction: Equatable {
        case save(String)
        case reset
    }

    private var validationResult: Result<URL, ServerBaseURLValidationError> {
        do {
            let normalized = try ServerBaseURLConfig.normalize(inputText)
            return .success(normalized)
        } catch let error as ServerBaseURLValidationError {
            return .failure(error)
        } catch {
            return .failure(.invalidFormat)
        }
    }

    private var normalizedURL: URL? {
        if case .success(let url) = validationResult {
            return url
        }
        return nil
    }

    private var validationErrorText: String? {
        let trimmed = inputText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if case .failure(let err) = validationResult {
            return err.localizedDescription
        }
        return nil
    }

    private var hasChanges: Bool {
        guard let normalizedURL else { return false }
        return normalizedURL.absoluteString != appState.serverBaseURL.absoluteString
    }

    private var isHTTPWarning: Bool {
        normalizedURL?.scheme?.lowercased() == "http"
    }

    private var isBusy: Bool { isTesting || isSaving }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 8) {
                        TextField("https://app.all-bill.com", text: $inputText)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onChange(of: inputText) { _, _ in
                                testStatusMessage = nil
                                saveErrorMessage = nil
                            }
                            .accessibilityIdentifier("serverURL.input")

                        if !inputText.isEmpty {
                            Button {
                                inputText = ""
                                testStatusMessage = nil
                                saveErrorMessage = nil
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("清空输入")
                        }
                    }

                    if let normalizedURL {
                        LabeledContent("生效地址") {
                            Text(normalizedURL.absoluteString)
                                .font(.system(.footnote, design: .monospaced))
                                .foregroundStyle(WCColors.textSecondary)
                                .multilineTextAlignment(.trailing)
                        }
                    } else if let validationErrorText {
                        Text(validationErrorText)
                            .font(.footnote)
                            .foregroundStyle(WCColors.dangerInk)
                    }

                    if isHTTPWarning {
                        Label("明文 HTTP 仅建议用于局域网或本地调试，公网部署请使用 HTTPS。", systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(WCColors.warningInk)
                    }
                } header: {
                    Text("服务器 Base URL")
                } footer: {
                    Text("默认使用 \(ServerBaseURLConfig.defaultURLString)。可填写自建或私有部署域名（如 https://bill.example.com），未写协议时默认补全 https://。")
                }

                Section {
                    Button {
                        runConnectionTest()
                    } label: {
                        HStack {
                            Label("测试服务器连接", systemImage: "network")
                            Spacer()
                            if isTesting {
                                ProgressView()
                            }
                        }
                    }
                    .disabled(isBusy || normalizedURL == nil)
                    .accessibilityIdentifier("serverURL.testButton")

                    if let testStatusMessage {
                        Label(
                            testStatusMessage,
                            systemImage: testSucceeded ? "checkmark.circle.fill" : "xmark.circle.fill"
                        )
                        .font(.footnote)
                        .foregroundStyle(testSucceeded ? WCColors.successInk : WCColors.dangerInk)
                    }

                    if appState.isUsingCustomBaseURL || inputText.trimmingCharacters(in: .whitespacesAndNewlines) != ServerBaseURLConfig.defaultURLString {
                        Button {
                            if appState.isLoggedIn && appState.isUsingCustomBaseURL {
                                pendingAction = .reset
                            } else if appState.isUsingCustomBaseURL {
                                applyReset()
                            } else {
                                inputText = ServerBaseURLConfig.defaultURLString
                                testStatusMessage = nil
                                saveErrorMessage = nil
                            }
                        } label: {
                            Label("恢复默认地址（app.all-bill.com）", systemImage: "arrow.counterclockwise")
                        }
                        .disabled(isBusy)
                        .accessibilityIdentifier("serverURL.resetButton")
                    }
                }

                if appState.isLoggedIn {
                    Section {
                        Label(
                            "修改服务器地址将退出当前账号并清理本地离线缓存，随后需在新服务器重新登录。",
                            systemImage: "exclamationmark.shield"
                        )
                        .font(.footnote)
                        .foregroundStyle(WCColors.warningInk)
                    }
                }

                if let saveErrorMessage {
                    Section {
                        Text(saveErrorMessage)
                            .font(.footnote)
                            .foregroundStyle(WCColors.dangerInk)
                    }
                }
            }
            .navigationTitle("服务器地址")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                        .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        guard let target = normalizedURL?.absoluteString else { return }
                        if appState.isLoggedIn && hasChanges {
                            pendingAction = .save(target)
                        } else {
                            applySave(target)
                        }
                    }
                    .bold()
                    .disabled(isBusy || normalizedURL == nil || !hasChanges)
                    .accessibilityIdentifier("serverURL.saveButton")
                }
            }
            .onAppear {
                inputText = appState.serverBaseURL.absoluteString
            }
            .confirmationDialog(
                "切换服务器地址？",
                isPresented: Binding(
                    get: { pendingAction != nil },
                    set: { if !$0 { pendingAction = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("退出登录并切换", role: .destructive) {
                    guard let action = pendingAction else { return }
                    pendingAction = nil
                    switch action {
                    case .save(let target):
                        applySave(target)
                    case .reset:
                        applyReset()
                    }
                }
                Button("取消", role: .cancel) {
                    pendingAction = nil
                }
            } message: {
                Text("切换服务器将退出当前账号并清理本地离线缓存，需在新服务器重新登录。")
            }
        }
    }

    private func runConnectionTest() {
        guard !isBusy else { return }
        let raw = inputText
        isTesting = true
        testStatusMessage = nil
        saveErrorMessage = nil

        Task {
            do {
                let testedURL = try await appState.testServerConnection(raw)
                testSucceeded = true
                testStatusMessage = "连接成功：\(ServerBaseURLConfig.displayText(for: testedURL))"
                HapticManager.success()
            } catch {
                testSucceeded = false
                testStatusMessage = "连接失败：\(error.localizedDescription)"
                HapticManager.error()
            }
            isTesting = false
        }
    }

    private func applySave(_ raw: String) {
        guard !isBusy else { return }
        isSaving = true
        saveErrorMessage = nil

        Task {
            do {
                _ = try await appState.updateServerBaseURL(raw)
                HapticManager.success()
                dismiss()
            } catch {
                saveErrorMessage = "保存失败：\(error.localizedDescription)"
                HapticManager.error()
            }
            isSaving = false
        }
    }

    private func applyReset() {
        guard !isBusy else { return }
        isSaving = true
        saveErrorMessage = nil

        Task {
            do {
                let restored = try await appState.resetServerBaseURL()
                inputText = restored.absoluteString
                HapticManager.success()
                dismiss()
            } catch {
                saveErrorMessage = "恢复默认失败：\(error.localizedDescription)"
                HapticManager.error()
            }
            isSaving = false
        }
    }
}
