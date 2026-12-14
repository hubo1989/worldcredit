import SwiftUI
import UIKit
import GoogleSignIn
import WorldCreditCore

struct LoginView: View {
    @Environment(AppState.self) private var appState
    @State private var email: String = ""
    @State private var password: String = ""
    @State private var isEmailLoading: Bool = false
    @State private var isGoogleLoading: Bool = false
    @State private var errorMessage: String?
    @State private var showingRegisterSheet: Bool = false
    @State private var showingServerURLSheet: Bool = false

    private enum Field: Hashable { case email, password }
    @FocusState private var focusedField: Field?

    private var isAnyLoading: Bool { isEmailLoading || isGoogleLoading }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    Spacer(minLength: 40)

                    VStack(spacing: 8) {
                        Image(systemName: "creditcard.circle.fill")
                            .font(.largeTitle)
                            .imageScale(.large)
                            .foregroundStyle(WCColors.primaryAccent)
                            .accessibilityHidden(true)

                        Text("WorldCredit")
                            .font(.largeTitle.bold())
                            .foregroundStyle(WCColors.textPrimary)

                        Text("离线优先 · 信用卡与账单管理")
                            .font(.subheadline)
                            .foregroundStyle(WCColors.textSecondary)
                    }

                    VStack(spacing: 16) {
                        TextField("邮箱地址", text: $email)
                            .keyboardType(.emailAddress)
                            .textContentType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.next)
                            .focused($focusedField, equals: .email)
                            .onSubmit { focusedField = .password }
                            .padding()
                            .background(WCColors.surface)
                            .clipShape(RoundedRectangle(cornerRadius: 12))

                        SecureField("密码", text: $password)
                            .textContentType(.password)
                            .submitLabel(.go)
                            .focused($focusedField, equals: .password)
                            .onSubmit {
                                if !isAnyLoading && !email.isEmpty && !password.isEmpty {
                                    handleLogin()
                                }
                            }
                            .padding()
                            .background(WCColors.surface)
                            .clipShape(RoundedRectangle(cornerRadius: 12))

                        if let errorMessage {
                            Text(errorMessage)
                                .font(.footnote)
                                .foregroundStyle(WCColors.dangerInk)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }

                        Button(action: handleLogin) {
                            HStack {
                                Spacer()
                                if isEmailLoading {
                                    ProgressView()
                                        .tint(.white)
                                } else {
                                    Text("登录")
                                        .bold()
                                }
                                Spacer()
                            }
                            .frame(minHeight: 48)
                            .background(WCColors.primaryAccent)
                            .foregroundStyle(.white)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                        }
                        .disabled(isAnyLoading || email.isEmpty || password.isEmpty)

                        HStack {
                            line
                            Text("或")
                                .font(.footnote)
                                .foregroundStyle(WCColors.textSecondary)
                            line
                        }

                        Button(action: handleGoogleLogin) {
                            HStack(spacing: 8) {
                                Spacer()
                                if isGoogleLoading {
                                    ProgressView()
                                        .tint(WCColors.textPrimary)
                                } else {
                                    Image(systemName: "g.circle.fill")
                                        .font(.title3)
                                    Text("使用 Google 登录")
                                        .bold()
                                }
                                Spacer()
                            }
                            .frame(minHeight: 48)
                            .background(WCColors.surface)
                            .foregroundStyle(WCColors.textPrimary)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12)
                                    .stroke(WCColors.border, lineWidth: 1)
                            )
                        }
                        .disabled(isAnyLoading)

                        Button {
                            showingRegisterSheet = true
                        } label: {
                            HStack(spacing: 4) {
                                Text("还没有账号？")
                                    .foregroundStyle(WCColors.textSecondary)
                                Text("立即注册")
                                    .bold()
                                    .foregroundStyle(WCColors.primaryAccent)
                            }
                            .font(.subheadline)
                            .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .disabled(isAnyLoading)
                        .accessibilityIdentifier("login.register")

                        Button("快速体验（演示账单数据）") {
                            Task {
                                await appState.loadDemoData()
                            }
                        }
                        .font(.subheadline)
                        .foregroundStyle(WCColors.textSecondary)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .disabled(isAnyLoading)

                        Button {
                            showingServerURLSheet = true
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "server.rack")
                                    .font(.caption)
                                Text("服务器：\(appState.serverBaseURLDisplay)")
                                    .font(.caption)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Image(systemName: "chevron.right")
                                    .font(.caption2)
                            }
                            .foregroundStyle(appState.isUsingCustomBaseURL ? WCColors.primaryAccent : WCColors.textSecondary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(WCColors.surface, in: Capsule())
                            .overlay(
                                Capsule()
                                    .stroke(WCColors.border, lineWidth: 1)
                            )
                        }
                        .disabled(isAnyLoading)
                        .accessibilityIdentifier("login.serverBaseURL")
                    }
                    .padding(.horizontal)

                    Spacer(minLength: 24)
                }
                .padding()
                .wcReadableContainer(maxWidth: 480)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(WCColors.canvas.ignoresSafeArea())
            .sheet(isPresented: $showingRegisterSheet) {
                RegisterView()
            }
            .sheet(isPresented: $showingServerURLSheet) {
                ServerBaseURLSheet()
            }
        }
    }

    private var line: some View {
        Rectangle()
            .fill(WCColors.border)
            .frame(height: 1)
    }

    private func handleLogin() {
        focusedField = nil
        isEmailLoading = true
        errorMessage = nil

        Task {
            do {
                try await appState.login(email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
                HapticManager.success()
            } catch {
                errorMessage = error.localizedDescription
                HapticManager.error()
            }
            isEmailLoading = false
        }
    }

    /// GoogleSignIn 走 ASWebAuthenticationSession，需要一个 presenting view controller。
    private func presentingViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let keyWindow = scenes.flatMap(\.windows).first(where: \.isKeyWindow)
        var top = keyWindow?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }

    /// 只负责取回 ID token；登录状态迁移与密码登录共用 AppState.loginWithGoogle。
    private func handleGoogleLogin() {
        guard let presenter = presentingViewController() else {
            errorMessage = "无法获取当前窗口，请稍后重试"
            return
        }
        focusedField = nil
        isGoogleLoading = true
        errorMessage = nil

        Task {
            do {
                let result = try await GIDSignIn.sharedInstance.signIn(withPresenting: presenter)
                guard let idToken = result.user.idToken?.tokenString else {
                    errorMessage = "Google 未返回 ID token，请重试"
                    isGoogleLoading = false
                    return
                }
                try await appState.loginWithGoogle(idToken: idToken)
                HapticManager.success()
            } catch {
                errorMessage = Self.friendlyGoogleError(error)
                HapticManager.error()
            }
            isGoogleLoading = false
        }
    }

    /// Google 授权页能打开≠换 token 能通：换 token 是 App 进程直连
    /// oauth2.googleapis.com，大陆网络/分流代理下会 TLS 失败。
    /// 识别这种网络错误给出可执行的指引，而不是拋 SDK 原文。
    private static func friendlyGoogleError(_ error: Error) -> String {
        let text = error.localizedDescription
        if text.contains("oauth2.googleapis.com")
            || text.contains("TLS")
            || text.contains("network connection was lost") {
            return "当前网络无法连接 Google 服务器（授权已完成，但换取登录凭证被中断）。\n\n请将代理切换为全局模式后重试，或改用邮箱密码登录（不受影响）。"
        }
        return text
    }
}
