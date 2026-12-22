import SwiftUI
import WorldCreditCore

/// AI 智能账单解析单独同意（T2-13）的共享文案。
///
/// 披露四要素与 PRD §3.6 保持一致：传输内容与处理方 / 隐私与数据保留 / 不同意的替代方案 / 随时撤回。
enum AiConsentCopy {
    static let title = "AI 智能账单解析"
    static let sectionTitle = "AI 智能解析授权"
    static let dialogTitle = "是否开启 AI 智能账单解析？"
    static let disclosures: [String] = [
        "开启后，您主动提交的账单文本、截图、PDF 月结单及转发至专属邮箱的账单内容，将通过加密通道发送至平台配置的第三方 AI 大模型服务（如 OpenAI 兼容模型接口），用于自动提取银行、卡号后四位、账单金额、账单日与还款日。",
        "相关内容仅用于本次账单结构化识别，不会用于模型训练；解析结果保存于您的个人账单草稿箱，您可随时丢弃或随账号注销一并彻底删除。",
        "若暂不开启，您仍可正常使用手动录入账单、手动记录还款、本地提醒等全部基础功能；转发邮箱收到的邮件将仅作为待手动填写的原始草稿保存，不会发送给 AI 解析。",
        "您可随时前往「我的 → AI 智能解析授权」关闭此授权。"
    ]
    static let grantLabel = "同意并开启 AI 解析"
    static let declineLabel = "暂不开启（仅手动录入）"
    static let revokeTitle = "撤回 AI 智能解析授权？"
    static let revokeBody = "撤回后，账单智能导入、Gmail 与转发邮箱的自动解析、表单内嵌 AI 填充将立即停止；已生成的账单草稿与已入账账单不受影响，您仍可手动录入与核对。"
    static let revokeLabel = "撤回授权"
    static let keepLabel = "保留授权"

    /// 弹层正文：逐条列出披露要素。
    static var disclosureMessage: String {
        disclosures.enumerated().map { "\($0.offset + 1). \($0.element)" }.joined(separator: "\n\n")
    }
}

/// 披露正文列表（设置页内嵌展示用）。
struct AiConsentDisclosure: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(AiConsentCopy.disclosures.enumerated()), id: \.offset) { index, item in
                Text("\(index + 1). \(item)")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

/// 设置页「AI 智能解析授权」卡片：展示当前状态，支持开启与撤回。
///
/// 单独同意不得默认勾选，也不与《隐私政策》捆绑，因此开启与撤回都要过确认弹层。
struct AiConsentSection: View {
    @Environment(AppState.self) private var appState
    @State private var state: ApiClient.AiConsentState?
    @State private var isLoading = false
    @State private var isUpdating = false
    @State private var errorMessage: String?
    @State private var showingGrantDialog = false
    @State private var showingRevokeDialog = false

    private var granted: Bool { state?.granted == true }

    var body: some View {
        Section {
            Toggle(isOn: Binding(
                get: { granted },
                set: { next in
                    if next {
                        showingGrantDialog = true
                    } else {
                        showingRevokeDialog = true
                    }
                }
            )) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(AiConsentCopy.title)
                    Text(granted ? "已开启，可随时撤回" : "未开启：智能导入与邮箱自动解析会被服务端拦截")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .disabled(isLoading || isUpdating || state == nil)
            .accessibilityIdentifier("settings.aiConsentToggle")

            if let errorMessage {
                Text(errorMessage)
                    .font(.footnote)
                    .foregroundStyle(WCColors.dangerInk)
            }

            DisclosureGroup("授权说明") {
                AiConsentDisclosure()
            }
            .font(.footnote)
        } header: {
            Text(AiConsentCopy.sectionTitle)
        }
        .task { await load() }
        .confirmationDialog(AiConsentCopy.dialogTitle, isPresented: $showingGrantDialog, titleVisibility: .visible) {
            Button(AiConsentCopy.grantLabel) {
                Task { await apply(granted: true) }
            }
            Button(AiConsentCopy.declineLabel, role: .cancel) {}
        } message: {
            Text(AiConsentCopy.disclosureMessage)
        }
        .confirmationDialog(AiConsentCopy.revokeTitle, isPresented: $showingRevokeDialog, titleVisibility: .visible) {
            Button(AiConsentCopy.revokeLabel, role: .destructive) {
                Task { await apply(granted: false) }
            }
            Button(AiConsentCopy.keepLabel, role: .cancel) {}
        } message: {
            Text(AiConsentCopy.revokeBody)
        }
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        do {
            state = try await appState.apiClient.fetchAiConsent()
            errorMessage = nil
        } catch {
            errorMessage = "查询 AI 解析授权失败：\(error.localizedDescription)"
        }
    }

    private func apply(granted: Bool) async {
        isUpdating = true
        defer { isUpdating = false }
        do {
            state = try await appState.apiClient.updateAiConsent(granted: granted)
            errorMessage = nil
        } catch {
            errorMessage = (granted ? "开启 AI 解析授权失败：" : "撤回 AI 解析授权失败：") + error.localizedDescription
        }
    }
}
