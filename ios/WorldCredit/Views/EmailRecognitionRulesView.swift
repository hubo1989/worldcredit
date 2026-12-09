import SwiftUI
import WorldCreditCore

struct EmailRecognitionRulesView: View {
    @Environment(AppState.self) private var appState

    @State private var rules: [EmailRecognitionRuleDTO] = []
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var deletingRule: EmailRecognitionRuleDTO?

    var body: some View {
        List {
            Section {
                Text("在草稿箱丢弃非账单邮件或确认归属卡片时勾选记住规则，系统将在后续邮件同步时自动跳过或优先匹配。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let errorMessage {
                Section {
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }

            Section("已记住的规则（\(rules.count)）") {
                if isLoading && rules.isEmpty {
                    HStack {
                        Spacer()
                        ProgressView("加载中...")
                        Spacer()
                    }
                    .padding(.vertical, 12)
                } else if rules.isEmpty {
                    ContentUnavailableView {
                        Label("暂无邮件识别规则", systemImage: "line.3.horizontal.decrease.circle")
                    } description: {
                        Text("在账单草稿箱处理邮件时勾选「以后自动忽略」或「记住归属」，规则会显示在这里。")
                    }
                } else {
                    ForEach(rules) { rule in
                        ruleRow(rule)
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button(role: .destructive) {
                                    deletingRule = rule
                                } label: {
                                    Label("删除", systemImage: "trash")
                                }
                            }
                    }
                }
            }
        }
        .navigationTitle("邮件识别规则")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await loadRules()
        }
        .task {
            await loadRules()
        }
        .confirmationDialog(
            "确定删除此规则？",
            isPresented: Binding(
                get: { deletingRule != nil },
                set: { if !$0 { deletingRule = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let deletingRule {
                Button("删除规则", role: .destructive) {
                    Task { await performDelete(deletingRule.id) }
                }
            }
            Button("取消", role: .cancel) { deletingRule = nil }
        } message: {
            Text("删除后，后续同源邮件将恢复默认识别与归属逻辑。")
        }
    }

    @ViewBuilder
    private func ruleRow(_ rule: EmailRecognitionRuleDTO) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(ruleTypeLabel(rule.ruleType))
                        .font(.caption2.bold())
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(ruleTypeColor(rule.ruleType).opacity(0.14), in: Capsule())
                        .foregroundStyle(ruleTypeColor(rule.ruleType))

                    Text("命中 \(rule.hitCount) 次")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                Text(conditionSummary(rule))
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)

                if let target = rule.targetCardLabel ?? rule.targetBankName {
                    Text("目标归属：\(target)")
                        .font(.caption)
                        .foregroundStyle(WCColors.primaryAccent)
                }

                Text("创建于 \(String(rule.createdAt.prefix(10)))")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            Spacer(minLength: 8)

            Button(role: .destructive) {
                deletingRule = rule
            } label: {
                Image(systemName: "trash")
                    .font(.subheadline)
            }
            .buttonStyle(.borderless)
            .accessibilityIdentifier("emailRules.delete.\(rule.id)")
        }
        .padding(.vertical, 2)
    }

    private func ruleTypeLabel(_ type: String) -> String {
        switch type {
        case "ignore_sender": return "忽略发件人"
        case "sender_card_mapping": return "发件人归属"
        case "bank_alias_mapping": return "银行别名归属"
        default: return type
        }
    }

    private func ruleTypeColor(_ type: String) -> Color {
        switch type {
        case "ignore_sender": return .red
        case "sender_card_mapping": return WCColors.primaryAccent
        case "bank_alias_mapping": return .orange
        default: return .secondary
        }
    }

    private func conditionSummary(_ rule: EmailRecognitionRuleDTO) -> String {
        var parts: [String] = []
        if let sender = rule.senderEmail, !sender.isEmpty {
            parts.append("发件人：\(sender)")
        }
        if let keyword = rule.subjectKeyword, !keyword.isEmpty {
            parts.append("主题含「\(keyword)」")
        }
        if let alias = rule.bankAlias, !alias.isEmpty {
            parts.append("识别银行：\(alias)")
        }
        return parts.isEmpty ? "自定义规则" : parts.joined(separator: " · ")
    }

    private func loadRules() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            rules = try await appState.listEmailRecognitionRules()
        } catch {
            errorMessage = "加载失败：\(error.localizedDescription)"
        }
    }

    private func performDelete(_ ruleId: String) async {
        errorMessage = nil
        do {
            try await appState.deleteEmailRecognitionRule(ruleId: ruleId)
            rules.removeAll { $0.id == ruleId }
            deletingRule = nil
        } catch {
            errorMessage = "删除失败：\(error.localizedDescription)"
        }
    }
}
