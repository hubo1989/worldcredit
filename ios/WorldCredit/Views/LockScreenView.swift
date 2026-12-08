import SwiftUI

public struct LockScreenView: View {
    @Environment(AppState.self) private var appState
    @State private var showingLogoutConfirm = false
    @State private var unlockError: String?

    public init() {}

    public var body: some View {
        ZStack {
            WCColors.canvas
                .ignoresSafeArea()

            VStack(spacing: 32) {
                Spacer()

                // 锁屏品牌与图标
                VStack(spacing: 16) {
                    ZStack {
                        Circle()
                            .fill(WCColors.surface)
                            .frame(width: 88, height: 88)
                            .overlay(
                                Circle()
                                    .stroke(WCColors.border, lineWidth: 1)
                            )

                        Image(systemName: "lock.shield.fill")
                            .font(.largeTitle)
                            .foregroundStyle(WCColors.goldAccent)
                            .accessibilityHidden(true)
                    }

                    Text("WorldCredit")
                        .font(.title2.bold())
                        .foregroundStyle(WCColors.textPrimary)

                    Text("财务数据已受生物识别保护")
                        .font(.footnote)
                        .foregroundStyle(WCColors.textSecondary)

                    if let unlockError {
                        Text(unlockError)
                            .font(.caption)
                            .foregroundStyle(WCColors.dangerInk)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                    }
                }

                Spacer()

                // 解锁按钮
                VStack(spacing: 16) {
                    Button {
                        unlockError = nil
                        Task {
                            await appState.unlockWithBiometrics()
                            if appState.isLocked {
                                unlockError = "验证未通过，请重试或退出当前账号"
                            }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: BiometricAuthManager.shared.biometryKind == .touchID ? "touchid" : "faceid")
                            Text("点击使用 \(BiometricAuthManager.shared.biometryName) 解锁")
                        }
                        .font(.body.weight(.medium))
                        .foregroundStyle(Color.white)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(WCColors.primaryAccent, in: RoundedRectangle(cornerRadius: 12))
                    }

                    Button("退出当前账号", role: .destructive) {
                        showingLogoutConfirm = true
                    }
                    .font(.subheadline)
                    .frame(minHeight: 44)
                }
                .padding(.horizontal, 32)
                .padding(.bottom, 48)
            }
            .wcReadableContainer(maxWidth: 480)
        }
        .confirmationDialog("退出当前账号？", isPresented: $showingLogoutConfirm, titleVisibility: .visible) {
            Button("退出登录", role: .destructive) {
                // 清库失败时抛错：保持锁屏可见，并明确告知用户原因。
                Task {
                    do {
                        try await appState.logout()
                    } catch {
                        HapticManager.error()
                        unlockError = "退出失败：\(error.localizedDescription)"
                    }
                }
            }
            Button("取消", role: .cancel) {}
        }
        .task {
            // 视图出现时自动发起一次认证
            await appState.unlockWithBiometrics()
        }
    }
}
