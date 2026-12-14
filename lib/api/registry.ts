// lib/api/registry.ts — server-only allowlist of the RPC API surface.
// A client request /api/rpc/<module>/<fn> only executes if a matching entry
// exists here. Identity always comes from the HMAC-signed wc_user session
// cookie:
//   - bindUser: positional arg index replaced with the session user id
//   - bindField: field inside an object arg overwritten with the session user id
//   - admin: requires role === 'admin'
//   - memberGuard: runs for members before the impl (validates/rewrites args;
//     must fail closed via MemberScopeError)
//   - memberFilter: response filter applied to member results

import * as adminServer from './admin.server'
import * as accountsServer from './accounts.server'
import * as aiServer from './ai.server'
import * as analyticsServer from './analytics.server'
import * as attachmentsServer from './attachments.server'
import * as banksServer from './banks.server'
import * as benefitsServer from './benefits.server'
import * as billDraftsServer from './billDrafts.server'
import * as billItemsServer from './billItems.server'
import * as billsServer from './bills.server'
import * as cardsServer from './cards.server'
import * as dashboardServer from './dashboard.server'
import * as devicesServer from './devices.server'
import * as emailBillsServer from './emailBills.server'
import * as emailRulesServer from './emailRules.server'
import * as exportsServer from './exports.server'
import * as gmailServer from './gmail.server'
import * as gmailLedgerServer from './gmail-ledger.server'
import * as holdersServer from './holders.server'
import * as installmentsServer from './installments.server'
import * as notificationsServer from './notifications.server'
import * as payablesServer from './payables.server'
// payments.ts 直接持有 db 访问（历史文件无 .server 拆分），registry 是
// server-only 模块，导入即并入服务端 bundle，符合现有约定。
import * as paymentsServer from './payments'
import * as preferencesServer from './preferences.server'
import * as passwordVaultServer from './passwordVault.server'
import * as promosServer from './promos.server'
import * as recommendationsServer from './recommendations.server'
import * as opportunitiesServer from './opportunities.server'
import { getTodayAvailableCount } from '../opportunities/queries.server'
import * as pushServer from './push.server'
import * as remindersServer from './reminders.server'
import * as syncGmailServer from './sync-gmail.server'
import { RpcDomainError } from './errors'
import {
  applyAnalyticsScope,
  assertAccountAccess,
  assertBenefitAccess,
  assertBillAccess,
  assertCardAccess,
  assertCatalogAccess,
  assertDraftAccess,
  assertDraftsAccess,
  assertInstallmentAccess,
  assertWritableAccountAccess,
  assertWritableAttachmentAccessById,
  assertWritableBillItemAccess,
  assertWritableInstallmentAccess,
  assertWritableBillListAccess,
  assertHolderAccess,
  assertHolderIdsAccess,
  assertLedgerAccess,
  assertOwnedHolderAccess,
  assertRecordAccess,
  assertPayableAccess,
  assertWritableBillAccess,
  assertWritableCardAccess,
  assertWritableHolderAccess,
  filterCardsByHolder,
  filterHolders,
  guardFamilyExport,
  guardRecommendationScope,
  memberAssert,
  MemberScopeError,
  type MemberContext,
} from './member-scope'

export interface RpcEntry {
  impl: unknown
  admin?: boolean
  bindUser?: number
  bindField?: { arg: number; field: string }
  memberGuard?: (args: unknown[], ctx: MemberContext) => Promise<void>
  memberFilter?: (data: unknown, ctx: MemberContext) => unknown
  /**
   * Entries for the opportunity ledger: the route prepends the session-derived
   * OpportunityActor as impl argument 0. Client args shift by one; an entry
   * must never bind client input at position 0 (contract-tested). Impl
   * re-authorizes objects via lib/opportunities/scope.server.ts for both
   * roles — the flag alone is not an authorization.
   */
  prependActor?: boolean
}

type Guard = NonNullable<RpcEntry['memberGuard']>

// Shorthand guards keeping the table below readable.
const guardHolder = (index: number): Guard => async (args, ctx) => assertHolderAccess(args[index], ctx)
const guardOwnedHolder = (index: number): Guard => async (args, ctx) => assertOwnedHolderAccess(args[index], ctx)
const guardWritableHolder = (index: number): Guard => async (args, ctx) => assertWritableHolderAccess(args[index], ctx)
const guardCard = (index: number): Guard => async (args, ctx) => assertCardAccess(args[index], ctx)
const guardWritableCard = (index: number): Guard => async (args, ctx) => assertWritableCardAccess(args[index], ctx)
const guardBill = (index: number): Guard => async (args, ctx) => assertBillAccess(args[index], ctx)
const guardWritableBill = (index: number): Guard => async (args, ctx) => assertWritableBillAccess(args[index], ctx)
const guardAnalytics = (): Guard => async (args, ctx) => {
  if (args[0] === undefined || args[0] === null) args[0] = {}
  await applyAnalyticsScope(args[0], ctx)
}
const guardObjField =
  (index: number, field: string, check: (value: unknown, ctx: MemberContext) => Promise<void>): Guard =>
  async (args, ctx) => {
    const obj = args[index] as Record<string, unknown> | undefined | null
    if (!obj || typeof obj !== 'object') throw new MemberScopeError('参数缺少必需对象')
    await check(obj[field], ctx)
  }

// Gmail-ledger reads: members are scoped to the rows they ingested
// (created_by = their user id); admins keep the unscoped view. Two shapes need
// covering — getGmailLedgerEntries takes an options object, the other two take
// the owner id directly.
const scopeLedgerOptions = (index: number): Guard => async (args, ctx) => {
  const current = args[index]
  const base = current && typeof current === 'object' && !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : {}
  args[index] = { ...base, createdBy: ctx.userId }
}
const scopeLedgerUserArg = (index: number): Guard => async (args, ctx) => {
  args[index] = ctx.userId
}

export const RPC_REGISTRY: Record<string, Record<string, RpcEntry>> = {
  admin: {
    getAdminBanks: { impl: adminServer.getAdminBanks, admin: true },
    createBank: { impl: adminServer.createBank, admin: true },
    updateBank: { impl: adminServer.updateBank, admin: true },
    deleteBank: { impl: adminServer.deleteBank, admin: true },
    getAdminCardProducts: { impl: adminServer.getAdminCardProducts, admin: true },
    createCardProduct: { impl: adminServer.createCardProduct, admin: true },
    updateCardProduct: { impl: adminServer.updateCardProduct, admin: true },
    deleteCardProduct: { impl: adminServer.deleteCardProduct, admin: true },
    getAdminPromos: { impl: adminServer.getAdminPromos, admin: true },
    createPromo: { impl: adminServer.createPromo, admin: true },
    updatePromo: { impl: adminServer.updatePromo, admin: true },
    deletePromo: { impl: adminServer.deletePromo, admin: true },
    getAdminBenefits: { impl: adminServer.getAdminBenefits, admin: true },
    createBenefit: { impl: adminServer.createBenefit, admin: true },
    updateBenefit: { impl: adminServer.updateBenefit, admin: true },
    deleteBenefit: { impl: adminServer.deleteBenefit, admin: true },
    getSystemSettings: { impl: adminServer.getSystemSettings, admin: true },
    updateSystemSettings: { impl: adminServer.updateSystemSettings, admin: true },
    getEmailParseLogs: { impl: adminServer.getEmailParseLogs, admin: true, bindUser: 1 },
    getEmailParseLogHolders: { impl: adminServer.getEmailParseLogHolders, admin: true, bindUser: 1 },
    discardEmailParseLog: { impl: adminServer.discardEmailParseLog, admin: true, bindUser: 1 },
    createCardFromEmailParseLog: { impl: adminServer.createCardFromEmailParseLog, admin: true, bindUser: 1 },
    // 方向 4：AI 生成卡产品结构化规则草稿（只预览，写库由 updateCardProduct 人工确认）
    previewCardProductRules: { impl: aiServer.aiPreviewCardProductRules, admin: true },
  },
  ai: {
    aiComplete: {
      impl: aiServer.aiComplete,
      bindUser: 1,
      memberGuard: async (args, ctx) => {
        const req = args[0] as { type?: unknown } | undefined | null
        if (!req || typeof req !== 'object' || Array.isArray(req)) {
          throw new MemberScopeError('缺少 AI 补全请求参数')
        }
        if (req.type === 'bank' || req.type === 'card_product') {
          if (ctx.role !== 'admin') {
            throw new MemberScopeError('仅管理员可使用平台目录 AI 补全')
          }
          return
        }
        if (req.type !== 'bill_text' && req.type !== 'card_text') {
          throw new MemberScopeError('不支持的 AI 补全类型')
        }
      },
    },
    // 后台「按真实内容补全」：抓官网页面为证。只写 /tmp 无关，会读外网但绝不写库
    // （写库由调用方在界面上确认后走 admin.updateBank）。仅管理员可用。
    enrichBankFromWeb: { impl: aiServer.enrichBankFromWeb, admin: true },
    suggestPromosFromWeb: { impl: aiServer.suggestPromosFromWeb, admin: true },
  },
  accounts: {
    getCreditAccounts: { impl: accountsServer.getCreditAccounts, bindUser: 0 },
    getCreditAccountDetail: {
      impl: accountsServer.getCreditAccountDetail,
      memberGuard: async (args, ctx) => assertAccountAccess(args[0], ctx),
    },
    mergeCardsIntoAccount: {
      impl: accountsServer.mergeCardsIntoAccount,
      memberGuard: async (args, ctx) => {
        await assertWritableAccountAccess(args[0], ctx);
        const cardIds = args[1];
        memberAssert(Array.isArray(cardIds) && cardIds.length > 0, '参数必须是卡片 ID 数组');
        for (const cid of cardIds as unknown[]) {
          await assertWritableCardAccess(cid, ctx);
        }
      },
    },
    splitCardFromAccount: {
      impl: accountsServer.splitCardFromAccount,
      memberGuard: async (args, ctx) => assertWritableCardAccess(args[0], ctx),
    },
    updateCreditAccount: {
      impl: accountsServer.updateCreditAccount,
      memberGuard: async (args, ctx) => assertWritableAccountAccess(args[0], ctx),
    },
  },
  analytics: {
    getAnalyticsSummary: { impl: analyticsServer.getAnalyticsSummary, memberGuard: guardAnalytics() },
    getMonthlyDebtTrend: { impl: analyticsServer.getMonthlyDebtTrend, memberGuard: guardAnalytics() },
    getCategoryBreakdown: { impl: analyticsServer.getCategoryBreakdown, memberGuard: guardAnalytics() },
    getCategoryBreakdownReport: { impl: analyticsServer.getCategoryBreakdownReport, memberGuard: guardAnalytics() },
    getCategoryDrilldownItems: { impl: analyticsServer.getCategoryDrilldownItems, memberGuard: guardAnalytics() },
    // 现金流预测：第 2 个参数由 bindUser 注入会话用户 id（固定支出隐私过滤依赖它）。
    getCashflowForecast: {
      impl: analyticsServer.getCashflowForecast,
      bindUser: 1,
      memberGuard: guardAnalytics(),
    },
    getAnalyticsByHolder: { impl: analyticsServer.getAnalyticsByHolder, memberGuard: guardHolder(0) },
  },
  installments: {
    getInstallmentPlans: {
      impl: installmentsServer.getInstallmentPlans,
      // 允许不传筛选（服务端默认 {}），但仍必须把成员锁在自己的持卡人上。
      memberGuard: async (args, ctx) => {
        if (args[0] === undefined || args[0] === null) args[0] = {}
        await applyAnalyticsScope(args[0], ctx)
      },
    },
    createInstallmentPlan: {
      impl: installmentsServer.createInstallmentPlan,
      memberGuard: guardObjField(0, 'card_id', assertWritableCardAccess),
    },
    updateInstallmentPlan: {
      impl: installmentsServer.updateInstallmentPlan,
      memberGuard: async (args, ctx) => assertWritableInstallmentAccess(args[0], ctx),
    },
    advanceInstallmentPeriod: {
      impl: installmentsServer.advanceInstallmentPeriod,
      memberGuard: async (args, ctx) => assertWritableInstallmentAccess(args[0], ctx),
    },
    settleInstallmentEarly: {
      impl: installmentsServer.settleInstallmentEarly,
      memberGuard: async (args, ctx) => assertWritableInstallmentAccess(args[0], ctx),
    },
    deleteInstallmentPlan: {
      impl: installmentsServer.deleteInstallmentPlan,
      memberGuard: async (args, ctx) => assertWritableInstallmentAccess(args[0], ctx),
    },
    getInstallmentSchedule: {
      impl: installmentsServer.getInstallmentSchedule,
      memberGuard: async (args, ctx) => assertInstallmentAccess(args[0], ctx),
    },
  },
  exports: {
    // 全家庭报表导出：第 2 个参数由 bindUser 注入会话用户 id。
    exportFamilyCsvRows: {
      impl: exportsServer.exportFamilyCsvRows,
      bindUser: 1,
      memberGuard: async (args, ctx) => guardFamilyExport(args[0], ctx),
    },
    getStatementReport: {
      impl: exportsServer.getStatementReport,
      bindUser: 1,
      memberGuard: async (args, ctx) => guardFamilyExport(args[0], ctx),
    },
  },
  attachments: {
    getAttachments: {
      impl: attachmentsServer.getAttachments,
      memberGuard: async (args, ctx) => assertRecordAccess(args[0], args[1], ctx),
    },
    deleteRecordAttachment: {
      impl: attachmentsServer.deleteRecordAttachment,
      memberGuard: async (args, ctx) => {
        const obj = args[0] as Record<string, unknown> | undefined | null
        if (!obj || typeof obj !== 'object') throw new MemberScopeError('参数缺少附件信息')
        await assertWritableAttachmentAccessById(obj.id, ctx)
      },
    },
  },
  benefits: {
    getAllMyBenefits: { impl: benefitsServer.getAllMyBenefits, bindUser: 0 },
    recordBenefitUsage: { impl: benefitsServer.recordBenefitUsage, prependActor: true, memberGuard: guardObjField(0, "benefit_id", assertBenefitAccess) },
    autoEnrichCardBenefits: { impl: benefitsServer.autoEnrichCardBenefits, admin: true },
    createBenefit: { impl: benefitsServer.createBenefit, admin: true },
    updateBenefit: { impl: benefitsServer.updateBenefit, admin: true },
    deleteBenefit: { impl: benefitsServer.deleteBenefit, admin: true },
  },
  billDrafts: {
    // HUB-156（HUB-154 §3.3）：统一账单导入草稿箱。
    // 约定：bindUser 的位置 = impl 收到 userId 的参数位；客户端永远不传 userId。
    createBillImportDraft: {
      impl: billDraftsServer.createBillImportDraft,
      bindField: { arg: 0, field: "created_by" },
      memberGuard: async (args, ctx) => {
        const obj = args[0] as { card_id?: unknown; holder_id?: unknown } | undefined | null
        if (!obj || typeof obj !== 'object') throw new MemberScopeError('参数缺少必需对象')
        if (obj.card_id) await assertWritableCardAccess(obj.card_id, ctx)
        if (obj.holder_id) assertWritableHolderAccess(obj.holder_id, ctx)
      },
    },
    importAndParseBill: {
      impl: billDraftsServer.importAndParseBill,
      // 附件二进制走 /api/attachments/upload，RPC 只收 attachment_ids + 元数据。
      bindField: { arg: 0, field: 'user_id' },
      memberGuard: async (args, ctx) => {
        const input = args[0] as { card_id?: string | null; holder_id?: string | null } | undefined
        if (!input || typeof input !== 'object') throw new MemberScopeError('参数缺少必需对象')
        if (input.card_id) await assertWritableCardAccess(input.card_id, ctx)
        if (input.holder_id) assertWritableHolderAccess(input.holder_id, ctx)
      },
    },
    unlockEncryptedDraft: {
      impl: billDraftsServer.unlockEncryptedDraft,
      bindUser: 2,
      memberGuard: async (args, ctx) => {
        await assertDraftAccess(args[0], ctx)
        const input = args[1] as { vault_holder_id?: string | null } | undefined
        if (input?.vault_holder_id) assertWritableHolderAccess(input.vault_holder_id, ctx)
      },
    },
    retryParseDraft: {
      impl: billDraftsServer.retryParseDraft,
      bindUser: 2,
      memberGuard: (args, ctx) => assertDraftAccess(args[0], ctx),
    },
    getBillImportDrafts: { impl: billDraftsServer.getBillImportDrafts, bindUser: 0 },
    getBillImportDraftById: {
      impl: billDraftsServer.getBillImportDraftById,
      bindUser: 1,
      memberGuard: (args, ctx) => assertDraftAccess(args[0], ctx),
    },
    confirmBillImportDraft: {
      impl: billDraftsServer.confirmBillImportDraft,
      bindUser: 2,
      memberGuard: async (args, ctx) => {
        await assertDraftAccess(args[0], ctx)
        // 快捷建卡与随确认提交的 patch：成员只能绑定自己有权的卡/持卡人
        const opts = args[1] as {
          quick_create_card?: { holder_id?: string }
          patch?: { card_id?: string | null; holder_id?: string | null }
        } | undefined
        const quickHolder = opts?.quick_create_card?.holder_id
        if (quickHolder) assertWritableHolderAccess(quickHolder, ctx)
        if (opts?.patch?.card_id) await assertWritableCardAccess(opts.patch.card_id, ctx)
        if (opts?.patch?.holder_id) assertWritableHolderAccess(opts.patch.holder_id, ctx)
      },
    },
    discardBillImportDraft: {
      impl: billDraftsServer.discardBillImportDraft,
      bindUser: 2,
      memberGuard: (args, ctx) => assertDraftAccess(args[0], ctx),
    },
    batchDiscardBillDrafts: {
      impl: billDraftsServer.batchDiscardBillDrafts,
      bindUser: 1,
      memberGuard: (args, ctx) => assertDraftsAccess(args[0], ctx),
    },
    forceClearBillDrafts: {
      impl: billDraftsServer.forceClearBillDrafts,
      bindUser: 1,
      memberGuard: async (_args, ctx) => {
        if (!ctx.userId) throw new MemberScopeError('未登录或缺少用户身份')
      },
    },
    batchRetryParseDrafts: {
      impl: billDraftsServer.batchRetryParseDrafts,
      bindUser: 1,
      memberGuard: (args, ctx) => assertDraftsAccess(args[0], ctx),
    },
    updateBillImportDraft: {
      impl: billDraftsServer.updateBillImportDraft,
      bindUser: 2,
      memberGuard: async (args, ctx) => {
        // member 只能把草稿改绑到自己有权的卡/持卡人
        await assertDraftAccess(args[0], ctx)
        const updates = args[1] as { card_id?: string; holder_id?: string | null } | undefined
        if (updates?.card_id) await assertWritableCardAccess(updates.card_id, ctx)
        if (updates?.holder_id) assertWritableHolderAccess(updates.holder_id, ctx)
      },
    },
  },
  emailRules: {
    listEmailRecognitionRules: { impl: emailRulesServer.listEmailRecognitionRules, bindUser: 0 },
    createEmailRecognitionRule: {
      impl: emailRulesServer.createEmailRecognitionRule,
      bindUser: 1,
      memberGuard: async (args, ctx) => {
        const input = args[0] as { target_card_id?: string | null } | undefined
        if (input?.target_card_id) await assertWritableCardAccess(input.target_card_id, ctx)
      },
    },
    deleteEmailRecognitionRule: { impl: emailRulesServer.deleteEmailRecognitionRule, bindUser: 1 },
  },
  passwordVault: {
    // 月结单密码本（HUB-154 §3.3(2)）：bindUser 的位置按实际入参位数放置，
    // 不能照抄契约表里的 `bindUser: 0`——那会把入参对象整个替换成 userId。
    listPasswordRules: { impl: passwordVaultServer.listPasswordRules, bindUser: 0 },
    createPasswordRule: {
      impl: passwordVaultServer.createPasswordRule,
      bindField: { arg: 0, field: 'user_id' },
      memberGuard: guardObjField(0, 'holder_id', async (holderId, ctx) => {
        if (holderId) assertWritableHolderAccess(holderId, ctx)
      }),
    },
    updatePasswordRule: {
      impl: passwordVaultServer.updatePasswordRule,
      bindUser: 2,
      memberGuard: async (args, ctx) => {
        const input = args[1] as { holder_id?: string | null } | undefined
        if (input?.holder_id) assertWritableHolderAccess(input.holder_id, ctx)
      },
    },
    deletePasswordRule: { impl: passwordVaultServer.deletePasswordRule, bindUser: 1 },
  },
  gmail: {
    // 兼容红线：getGmailConnection / GET /api/gmail/status 的 6 字段结构不变。
    getGmailConnection: { impl: gmailServer.getGmailConnection, bindUser: 0 },
    syncGmailNow: { impl: gmailServer.syncGmailNow, bindUser: 0 },
    disconnectGmail: { impl: gmailServer.disconnectGmail, bindUser: 0 },
    // 多邮箱（HUB-154 §3.3(3)）。bindUser 指向「最后一个参数」，
    // 客户端的 (connectionId, patch) 两个入参保持原位。
    getGmailConnections: { impl: gmailServer.getGmailConnections, bindUser: 0 },
    updateGmailConnection: {
      impl: gmailServer.updateGmailConnection,
      bindUser: 2,
      memberGuard: async (args, ctx) => {
        // 非本人 connection 由 impl 内部判定并抛 MemberScopeError(403)；
        // 这里只拦「成员把邮箱映射到他人持卡人」。
        const patch = args[1] as { default_holder_id?: string | null } | undefined
        if (patch?.default_holder_id) assertHolderAccess(patch.default_holder_id, ctx)
      },
    },
    syncGmailConnection: {
      impl: gmailServer.syncGmailConnection,
      bindUser: 1,
      // 单邮箱同步的归属校验在 impl 内完成（loadOwnedConnection）。
    },
    disconnectGmailConnection: {
      impl: gmailServer.disconnectGmailConnection,
      bindUser: 1,
    },
  },
  billItems: {
    getBillItems: { impl: billItemsServer.getBillItems, memberGuard: guardBill(0) },
    createBillItem: { impl: billItemsServer.createBillItem, bindField: { arg: 0, field: 'user_id' }, memberGuard: guardObjField(0, 'bill_id', assertWritableBillAccess) },
    updateBillItem: { impl: billItemsServer.updateBillItem, bindField: { arg: 1, field: 'user_id' }, memberGuard: (args, ctx) => assertWritableBillItemAccess(args[0], ctx) },
    deleteBillItem: { impl: billItemsServer.deleteBillItem, memberGuard: (args, ctx) => assertWritableBillItemAccess(args[0], ctx) },
    batchImportBillItems: { impl: billItemsServer.batchImportBillItems, bindField: { arg: 0, field: 'user_id' }, memberGuard: guardObjField(0, 'bill_id', assertWritableBillAccess) },
    clearBillItems: { impl: billItemsServer.clearBillItems, memberGuard: guardWritableBill(0) },
    getMerchantCategoryRules: { impl: billItemsServer.getMerchantCategoryRules, bindUser: 0 },
  },

  bills: {
    getBillDashboardItems: { impl: billsServer.getBillDashboardItems, bindUser: 1 },
    getCardsWithBillsSummary: { impl: billsServer.getCardsWithBillsSummary, bindUser: 0 },
    getBillDetail: { impl: billsServer.getBillDetail, memberGuard: guardBill(0) },
    getUnpaidBills: { impl: billsServer.getUnpaidBills, memberGuard: async (args, ctx) => { args[1] = ctx.holderIds } },
    getPaymentTotal: { impl: billsServer.getPaymentTotal, memberGuard: guardBill(0) },
    getBillByCardMonth: { impl: billsServer.getBillByCardMonth, memberGuard: guardCard(0) },
    getBillsByHolder: { impl: billsServer.getBillsByHolder, memberGuard: guardHolder(0) },
    createBill: { impl: billsServer.createBill, bindField: { arg: 0, field: "created_by" }, memberGuard: guardObjField(0, "card_id", assertWritableCardAccess) },
    updateBill: {
      impl: billsServer.updateBill,
      memberGuard: async (args, ctx) => {
        await assertWritableBillAccess(args[0], ctx)
        const patch = args[1] as { card_id?: unknown } | undefined | null
        if (patch && typeof patch === 'object' && patch.card_id) {
          await assertWritableCardAccess(patch.card_id, ctx)
        }
      },
    },
    updateBillStatus: { impl: billsServer.updateBillStatus, memberGuard: guardWritableBill(0) },
    setBillAmountOverride: {
      impl: billsServer.setBillAmountOverride,
      memberGuard: async (args, ctx) => {
        if (typeof args[0] !== 'string' || !args[0].trim()) {
          throw new RpcDomainError('VALIDATION_FAILED', '账单 ID 不能为空')
        }
        await assertWritableBillAccess(args[0], ctx)
      },
    },
    setCardManualBillAmount: { impl: billsServer.setCardManualBillAmount, memberGuard: guardWritableCard(0) },
    createPayment: { impl: billsServer.createPayment, memberGuard: guardObjField(0, "bill_id", assertWritableBillAccess) },
    recordPayment: {
      impl: billsServer.recordPayment,
      memberGuard: async (args, ctx) => {
        const obj = args[0] as { bill_id?: unknown } | undefined | null
        if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.bill_id !== 'string' || !obj.bill_id.trim()) {
          throw new RpcDomainError('VALIDATION_FAILED', '缺少有效的账单 ID')
        }
        await assertWritableBillAccess(obj.bill_id, ctx)
      },
    },
    markBillAsPaid: { impl: billsServer.markBillAsPaid, memberGuard: guardWritableBill(0) },
    markAllOverdueBillsAsPaid: { impl: billsServer.markAllOverdueBillsAsPaid, bindUser: 0, memberGuard: (args, ctx) => assertWritableBillListAccess(args[1], ctx) },
    updateBillFields: { impl: billsServer.updateBillFields, memberGuard: guardWritableBill(0) },
    clearOverride: { impl: billsServer.clearOverride, memberGuard: guardWritableBill(0) },
    updateBillStatusChecked: {
      impl: (billId: string) => billsServer.updateBillStatusChecked(billId),
      memberGuard: guardWritableBill(0),
    },
    deleteBill: { impl: billsServer.deleteBill, memberGuard: guardWritableBill(0) },
    supplementMissingBill: {
      impl: billsServer.supplementMissingBill,
      bindField: { arg: 0, field: 'user_id' },
      memberGuard: guardObjField(0, 'card_id', assertWritableCardAccess),
    },
  },
  payments: {
    // 还款记录编辑（spec 13 §6.1/§6.2）：成员经 payment -> bill -> card -> holder
    // 归属链校验；更新/删除后 impl 内部重算所属账单状态。
    updatePayment: { impl: paymentsServer.updatePayment, memberGuard: (args, ctx) => paymentsServer.assertWritablePaymentAccess(args[0], ctx) },
    deletePayment: { impl: paymentsServer.deletePayment, memberGuard: (args, ctx) => paymentsServer.assertWritablePaymentAccess(args[0], ctx) },
  },
  cards: {
    getCardsByHolder: { impl: cardsServer.getCardsByHolder, memberGuard: guardHolder(0) },
    getCardHolders: { impl: cardsServer.getCardHolders, bindUser: 0, memberFilter: (data, ctx) => filterHolders(data as { id: string }[], ctx) },
    getCardProducts: { impl: cardsServer.getCardProducts, bindUser: 0 },
    getAllCardsWithProduct: { impl: cardsServer.getAllCardsWithProduct, bindUser: 0, memberFilter: (data, ctx) => filterCardsByHolder(data as { holder_id?: string }[], ctx) },
    getCardsBasicByHolders: { impl: cardsServer.getCardsBasicByHolders, memberGuard: async (args, ctx) => assertHolderIdsAccess(args[0], ctx) },
    getCardDetail: { impl: cardsServer.getCardDetail, prependActor: true, memberGuard: guardCard(0) },
    createCard: {
      impl: cardsServer.createCard,
      memberGuard: async (args, ctx) => {
        const obj = args[0] as Record<string, unknown> | undefined | null
        if (!obj || typeof obj !== 'object') throw new MemberScopeError('参数缺少必需对象')
        assertWritableHolderAccess(obj.holder_id, ctx)
        await assertCatalogAccess({ bankId: obj.bank_id, cardProductId: obj.card_product_id }, ctx.userId)
      },
    },
    updateCard: {
      impl: cardsServer.updateCard,
      memberGuard: async (args, ctx) => {
        await assertWritableCardAccess(args[0], ctx)
        const patch = args[1] as Record<string, unknown> | undefined | null
        if (patch && typeof patch === 'object') {
          if (patch.holder_id !== undefined && patch.holder_id !== null && patch.holder_id !== '') {
            assertWritableHolderAccess(patch.holder_id, ctx)
          }
          await assertCatalogAccess({ bankId: patch.bank_id, cardProductId: patch.card_product_id }, ctx.userId)
        }
      },
    },
    deleteCard: { impl: cardsServer.deleteCard, memberGuard: guardWritableCard(0) },
    updateCardHolder: { impl: cardsServer.updateCardHolder, bindUser: 0 },
    getDueDateReasonReport: { impl: cardsServer.getDueDateReasonReport, bindUser: 0 },
  },
  // 方向 4（HUB-177）：消费前 Top 3 推荐 + 单卡/全家庭年费 ROI。
  // 成员侧由 guardRecommendationScope 拦截 'all' / 他人 holder_id（403）；
  // 单卡入口沿用 guardCard，绝不让成员读到他人卡片的 ROI 明细。
  recommendations: {
    getCardRecommendations: {
      impl: recommendationsServer.getCardRecommendations,
      prependActor: true,
      memberGuard: (args, ctx) => guardRecommendationScope(args, ctx),
    },
    getCardAnnualFeeRoi: {
      impl: recommendationsServer.getCardAnnualFeeRoi,
      prependActor: true,
      memberGuard: guardCard(0),
    },
    getFamilyAnnualFeeRoi: {
      impl: recommendationsServer.getFamilyAnnualFeeRoi,
      prependActor: true,
      memberGuard: (args, ctx) => guardRecommendationScope(args, ctx),
    },
    getCardCycleSpendEstimate: {
      impl: recommendationsServer.getCardCycleSpendEstimate,
      prependActor: true,
      memberGuard: guardCard(0),
    },
    updateOpportunityValuation: {
      impl: recommendationsServer.updateOpportunityValuation,
      prependActor: true,
    },
    upsertPromoUsageCashback: {
      impl: recommendationsServer.upsertPromoUsageCashback,
      prependActor: true,
      memberGuard: guardObjField(0, 'card_id', assertWritableCardAccess),
    },
  },
  dashboard: {
    getOpportunityTodayCount: { impl: getTodayAvailableCount, prependActor: true },
    getDashboardStats: { impl: dashboardServer.getDashboardStats, admin: true },
    getUserActivity: { impl: dashboardServer.getUserActivity, admin: true },
    getCardProductStats: { impl: dashboardServer.getCardProductStats, admin: true },
    getPromoList: { impl: dashboardServer.getPromoList, admin: true },
    getBenefitStats: { impl: dashboardServer.getBenefitStats, admin: true },
  },
  emailBills: {
    syncEmailBillToAccount: { impl: emailBillsServer.syncEmailBillToAccount, admin: true, bindUser: 1 },
  },
  'gmail-ledger': {
    getGmailLedgerEntries: { impl: gmailLedgerServer.getGmailLedgerEntries, memberGuard: scopeLedgerOptions(0) },
    getGmailLedgerSummary: { impl: gmailLedgerServer.getGmailLedgerSummary, memberGuard: scopeLedgerUserArg(0) },
    // 已封板：impl 直接抛 409 CONFLICT，只保留条目让旧客户端拿到可读错误（AC-09）。
    markPayment: { impl: gmailLedgerServer.markPayment, memberGuard: (args, ctx) => assertLedgerAccess(args[0], ctx) },
    updateLedgerAmount: { impl: gmailLedgerServer.updateLedgerAmount, memberGuard: (args, ctx) => assertLedgerAccess(args[0], ctx) },
    getGmailLedgerBanks: { impl: gmailLedgerServer.getGmailLedgerBanks, memberGuard: scopeLedgerUserArg(0) },
    migrateLegacyLedgerToDrafts: { impl: gmailLedgerServer.migrateLegacyLedgerToDrafts, bindUser: 0 },
  },
  banks: {
    getBankNames: { impl: banksServer.getBankNames, bindUser: 0 },
    getBanks: { impl: banksServer.getBanks, bindUser: 0 },
    createPrivateBank: { impl: banksServer.createPrivateBank, bindUser: 1 },
  },
  holders: {
    getHolders: { impl: holdersServer.getHolders, bindUser: 0 },
    getHolder: { impl: holdersServer.getHolder, memberGuard: guardHolder(0) },
    getHolderStatsPageData: { impl: holdersServer.getHolderStatsPageData, memberGuard: guardHolder(0) },
    getHolderCardCounts: { impl: holdersServer.getHolderCardCounts, memberGuard: async (args, ctx) => assertHolderIdsAccess(args[0], ctx) },
    createHolder: { impl: holdersServer.createHolder, bindField: { arg: 0, field: "created_by" } },
    updateHolder: { impl: holdersServer.updateHolder, memberGuard: guardWritableHolder(0) },
    updateMyHolderAliases: {
      impl: holdersServer.updateMyHolderAliases,
      bindUser: 2,
      memberGuard: guardHolder(0),
    },
    mergeHolders: {
      impl: holdersServer.mergeHolders,
      memberGuard: async (args, ctx) => {
        assertOwnedHolderAccess(args[0], ctx)
        const sources = args[1]
        memberAssert(Array.isArray(sources), '参数必须是持卡人 ID 数组')
        for (const sid of sources as unknown[]) {
          assertOwnedHolderAccess(sid, ctx)
        }
      },
    },
    deleteHolder: { impl: holdersServer.deleteHolder, memberGuard: guardOwnedHolder(0) },
  },
  preferences: {
    getUserPreferences: { impl: preferencesServer.getUserPreferences, bindUser: 0 },
    updateUserPreferences: { impl: preferencesServer.updateUserPreferences, bindUser: 0 },
    // import_config 与 display_config / reminder_config 物理隔离（HUB-154 §2.2）。
    getUserImportPreferences: { impl: preferencesServer.getUserImportPreferences, bindUser: 0 },
    updateUserImportPreferences: {
      impl: preferencesServer.updateUserImportPreferences,
      bindUser: 0,
    },
  },
  notifications: {
    getNotifications: { impl: notificationsServer.getNotifications, bindUser: 0 },
    getUnreadNotificationCount: { impl: notificationsServer.getUnreadNotificationCount, bindUser: 0 },
    markNotificationRead: { impl: notificationsServer.markNotificationRead, bindUser: 0 },
    markAllNotificationsRead: { impl: notificationsServer.markAllNotificationsRead, bindUser: 0 },
    deleteNotification: { impl: notificationsServer.deleteNotification, bindUser: 0 },
    deleteAllNotifications: { impl: notificationsServer.deleteAllNotifications, bindUser: 0 },
  },
  promos: {
    getPromosWithBanks: { impl: promosServer.getPromosWithBanks, bindUser: 0 },
    createUserPromo: { impl: promosServer.createUserPromo, admin: true },
  },
  payables: {
    // 周期应付（房租/贷款）：一律绑定会话用户，成员只能碰自己创建的记录。
    getRecurringPayables: { impl: payablesServer.getRecurringPayables, bindUser: 0 },
    getPayableCustomCategories: { impl: payablesServer.getPayableCustomCategories, bindUser: 0 },
    savePayableCustomCategory: { impl: payablesServer.savePayableCustomCategory, bindUser: 0 },
    createRecurringPayable: {
      impl: payablesServer.createRecurringPayable,
      bindField: { arg: 0, field: 'created_by' },
      memberGuard: guardObjField(0, 'holder_id', async (holderId, ctx) => {
        if (holderId) assertWritableHolderAccess(holderId, ctx)
      }),
    },
    updateRecurringPayable: {
      impl: payablesServer.updateRecurringPayable,
      memberGuard: async (args, ctx) => {
        await assertPayableAccess(args[0], ctx)
        const patch = args[1] as { holder_id?: unknown } | undefined | null
        if (patch && typeof patch === 'object' && patch.holder_id) {
          assertWritableHolderAccess(patch.holder_id, ctx)
        }
      },
    },
    deleteRecurringPayable: { impl: payablesServer.deleteRecurringPayable, memberGuard: (args, ctx) => assertPayableAccess(args[0], ctx) },
    payRecurringPayable: { impl: payablesServer.payRecurringPayable, memberGuard: (args, ctx) => assertPayableAccess(args[0], ctx) },
    getPayablePayments: { impl: payablesServer.getPayablePayments, memberGuard: (args, ctx) => assertPayableAccess(args[0], ctx) },
  },
  opportunities: {
    // Session actor is prepended by the route; each impl re-authorizes via
    // lib/opportunities/scope.server.ts for both roles (tech spec §2.1/§2.2).
    createOpportunityAccount: { impl: opportunitiesServer.createOpportunityAccount, prependActor: true },
    confirmOpportunityEligibility: { impl: opportunitiesServer.confirmOpportunityEligibility, prependActor: true },
    confirmOpeningBalance: { impl: opportunitiesServer.confirmOpeningBalance, prependActor: true },
    updateOpportunityCycleWorkflow: { impl: opportunitiesServer.updateOpportunityCycleWorkflow, prependActor: true },
    recordOpportunityUsage: { impl: opportunitiesServer.recordOpportunityUsage, prependActor: true },
    correctOpportunityUsage: { impl: opportunitiesServer.correctOpportunityUsage, prependActor: true },
    voidOpportunityUsage: { impl: opportunitiesServer.voidOpportunityUsage, prependActor: true },
    getUsageHistory: { impl: opportunitiesServer.getUsageHistory, prependActor: true },
    getUnassignedLegacyUsages: { impl: opportunitiesServer.getUnassignedLegacyUsages, prependActor: true, admin: true },
    assignLegacyUsage: { impl: opportunitiesServer.assignLegacyUsage, prependActor: true, admin: true },
    getOpportunityPage: { impl: opportunitiesServer.getOpportunityPage, prependActor: true },
    getBenefitLedger: { impl: opportunitiesServer.getBenefitLedger, prependActor: true },
    getCardOpportunities: { impl: opportunitiesServer.getCardOpportunities, prependActor: true },
    getOpportunityDetail: { impl: opportunitiesServer.getOpportunityDetail, prependActor: true },
    setOpportunityFollowed: { impl: opportunitiesServer.setOpportunityFollowed, prependActor: true },
    getTodayAvailableCount: { impl: opportunitiesServer.getTodayAvailableCount, prependActor: true },
    previewOpportunityCandidates: { impl: opportunitiesServer.previewOpportunityCandidates, prependActor: true, admin: true },
    publishOpportunityVersion: { impl: opportunitiesServer.publishOpportunityVersion, prependActor: true },
    archiveOpportunityDefinition: { impl: opportunitiesServer.archiveOpportunityDefinition, prependActor: true, admin: true },
    exportOpportunityUsages: { impl: opportunitiesServer.exportOpportunityUsages, prependActor: true },
    getLegacyBenefitUsages: { impl: opportunitiesServer.getLegacyBenefitUsages, memberGuard: guardHolder(0) },
    getLegacyPromoUsages: { impl: opportunitiesServer.getLegacyPromoUsages, memberGuard: guardHolder(0) },
    getOpportunityCalendar: { impl: opportunitiesServer.getOpportunityCalendar, prependActor: true },
    getOpportunityReminders: { impl: opportunitiesServer.getOpportunityReminders, prependActor: true },
    updateOpportunityReminderState: { impl: opportunitiesServer.updateOpportunityReminderState, prependActor: true },
    getOpportunityTasks: { impl: opportunitiesServer.getOpportunityTasks, prependActor: true },
    saveOpportunityTask: { impl: opportunitiesServer.saveOpportunityTask, prependActor: true },
    updateManualTaskProgress: { impl: opportunitiesServer.updateManualTaskProgress, prependActor: true },
    recordOpportunityClaim: { impl: opportunitiesServer.recordOpportunityClaim, prependActor: true },
    recordTaskRewardReceived: { impl: opportunitiesServer.recordTaskRewardReceived, prependActor: true },
    voidOpportunityClaim: { impl: opportunitiesServer.voidOpportunityClaim, prependActor: true },
    recordOpportunityBooking: { impl: opportunitiesServer.recordOpportunityBooking, prependActor: true },
    completeOpportunityBooking: { impl: opportunitiesServer.completeOpportunityBooking, prependActor: true },
    cancelOpportunityBooking: { impl: opportunitiesServer.cancelOpportunityBooking, prependActor: true },
  },
  devices: {
    registerToken: { impl: devicesServer.registerDeviceToken, bindUser: 1 },
    unregisterToken: { impl: devicesServer.unregisterDeviceToken, bindUser: 1 },
  },
  push: {
    subscribePush: { impl: pushServer.subscribePush, bindUser: 1 },
  },
  reminders: {
    getDueBillsForReminders: { impl: remindersServer.getDueBillsForReminders, bindUser: 0 },
    getSentReminderKeys: {
      impl: remindersServer.getSentReminderKeys,
      memberGuard: async (args, ctx) => {
        const ids = args[0]
        memberAssert(Array.isArray(ids), '参数必须是账单 ID 数组')
        for (const id of ids as unknown[]) await assertBillAccess(id, ctx)
      },
    },
    recordBillReminder: { impl: remindersServer.recordBillReminder, memberGuard: guardWritableBill(0) },
    getActiveLoanCards: { impl: remindersServer.getActiveLoanCards, bindUser: 0, memberFilter: (data, ctx) => filterCardsByHolder(data as { holder_id?: string }[], ctx) },
    hasLoanReminderLog: { impl: remindersServer.hasLoanReminderLog, memberGuard: guardCard(0) },
    recordLoanReminder: { impl: remindersServer.recordLoanReminder, memberGuard: guardWritableCard(0) },
  },
  'sync-gmail': {
    syncGmailLedgerToCardsAndBills: { impl: syncGmailServer.syncGmailLedgerToCardsAndBills, bindUser: 0 },
  },
}
