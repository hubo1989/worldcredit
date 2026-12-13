import SwiftUI
import WorldCreditCore

struct BillAmountOverrideSheetView: View {
    @Environment(\.dismiss) private var dismiss
    let item: BillDisplayItem
    let onSave: (Double?) async throws -> Void

    @State private var amountText: String
    @State private var isSubmitting: Bool = false
    @State private var showingResetConfirm: Bool = false
    @State private var errorMessage: String?

    init(item: BillDisplayItem, onSave: @escaping (Double?) async throws -> Void) {
        self.item = item
        self.onSave = onSave
        _amountText = State(initialValue: String(format: "%.2f", item.bill.effectiveAmount))
    }

    /// 账单以原币种结算，固定 ¥ 会把外币账单显示成人民币。
    private func money(_ amount: Double) -> String {
        DashboardMoney.format(amount, currency: item.currency)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("账单金额") {
                    LabeledContent("原始出账金额", value: money(item.bill.billAmount))

                    if let override = item.bill.billAmountOverride {
                        LabeledContent("当前人工调整", value: money(override))
                    }

                    HStack {
                        Text("调整为 (\(DashboardMoney.currencySymbol(item.currency)))")
                        Spacer()
                        TextField("输入调整金额", text: $amountText)
                            .keyboardType(.numbersAndPunctuation)
                            .multilineTextAlignment(.trailing)
                            .accessibilityIdentifier("bill.adjust.amount")
                    }
                }

                if item.bill.billAmountOverride != nil {
                    Section {
                        Button("恢复原始出账金额", role: .destructive) {
                            showingResetConfirm = true
                        }
                        .disabled(isSubmitting)
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(WCColors.dangerInk)
                            .font(.footnote)
                    }
                }
            }
            .navigationTitle("调整账单金额")
            .navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(isSubmitting)
            .wcKeyboardDoneToolbar()
            .confirmationDialog("恢复原始出账金额？", isPresented: $showingResetConfirm, titleVisibility: .visible) {
                Button("恢复原始金额", role: .destructive) {
                    submit(nil)
                }
                Button("取消", role: .cancel) {}
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                        .disabled(isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        guard let amt = Double(amountText), amt.isFinite else {
                            errorMessage = "请输入有效的数字金额"
                            return
                        }
                        submit(amt)
                    } label: {
                        if isSubmitting {
                            ProgressView()
                        } else {
                            Text("保存").bold()
                        }
                    }
                    .disabled(isSubmitting)
                    .accessibilityIdentifier("bill.adjust.save")
                }
            }
        }
    }

    private func submit(_ amount: Double?) {
        isSubmitting = true
        errorMessage = nil

        Task {
            do {
                try await onSave(amount)
                dismiss()
            } catch {
                errorMessage = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}
