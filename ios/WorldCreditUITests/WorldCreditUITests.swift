import XCTest

@MainActor
final class WorldCreditUITests: XCTestCase {
    /// 截图保存目录：优先读环境变量 WORLDREDIT_UITEST_SCREENSHOT_DIR，
    /// 未设置时落到自动创建的临时目录，避免硬编码个人绝对路径在 CI/其他机器上不可写。
    nonisolated static func screenshotSaveDir() -> String {
        let dir = ProcessInfo.processInfo.environment["WORLDREDIT_UITEST_SCREENSHOT_DIR"]
            ?? NSTemporaryDirectory() + "/worldcredit-uitest-screenshots"
        do {
            try FileManager.default.createDirectory(
                atPath: dir, withIntermediateDirectories: true, attributes: nil
            )
        } catch {
            XCTFail("截图目录创建失败：\(error.localizedDescription)（dir=\(dir)）")
        }
        return dir
    }

    /// 保存失败不再静默吞掉：写入异常时记 XCTFail，保证「跑完必有截图」可验证。
    nonisolated static func saveScreenshot(_ app: XCUIApplication, to dir: String, name: String) {
        let path = "\(dir)/\(name).png"
        do {
            try app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: path))
        } catch {
            XCTFail("截图写入失败：\(error.localizedDescription)（path=\(path)）")
        }
    }

    override func tearDownWithError() throws {
        if let testRun, testRun.totalFailureCount > 0 {
            let app = XCUIApplication()
            if app.state == .runningForeground {
                let screenshot = XCTAttachment(screenshot: app.screenshot())
                screenshot.name = "failure-screen"
                screenshot.lifetime = .keepAlways
                add(screenshot)
                let hierarchy = XCTAttachment(string: app.debugDescription)
                hierarchy.name = "failure-ui-hierarchy"
                hierarchy.lifetime = .keepAlways
                add(hierarchy)
            }
        }
        try super.tearDownWithError()
    }

    func test01BrowseAllTabsWithNotificationsDenied() {
        let app = launchScenario()
        assertLabel(app.staticTexts["dashboard.totalDebt"], equals: "¥18,230.5")
        attachScreenshot(app, name: "01-overview")

        tab("账单", in: app)
        XCTAssertTrue(app.buttons["bill.row.bill-cmb-202610"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["bill.row.bill-icbc-202609"].exists)
        setBillStatus("未出账", in: app)
        XCTAssertTrue(app.buttons["bill.row.bill-boc-202609"].waitForExistence(timeout: 5))
        attachScreenshot(app, name: "02-bills-paid-filter")

        tab("账户", in: app)
        XCTAssertTrue(app.buttons["card.row.card-cmb-1"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["card.row.card-icbc-1"].exists)
        attachScreenshot(app, name: "03-cards")

        tab("我的", in: app)
        let databaseRow = app.staticTexts.matching(NSPredicate(
            format: "label == %@ OR label == %@", "SQLite (GRDB)", "本地数据库, SQLite (GRDB)"
        )).firstMatch
        scrollTo(databaseRow, in: app)
        XCTAssertTrue(databaseRow.isHittable)
        attachScreenshot(app, name: "04-settings")
    }

    func test02OfflineFullPaymentUpdatesCurrentDetailAndPersistsAfterRelaunch() {
        let app = launchScenario()
        assertLabel(app.staticTexts["dashboard.totalDebt"], equals: "¥18,230.5")
        openBill("bill-cmb-202610", in: app)
        app.buttons["bill.detail.pay"].tap()
        XCTAssertTrue(app.buttons["payment.confirm"].waitForExistence(timeout: 5))
        app.segmentedControls["payment.type"].buttons["全额还款"].tap()
        attachScreenshot(app, name: "05-payment-confirmation")
        app.buttons["payment.confirm"].tap()
        XCTAssertTrue(app.buttons["payment.confirm"].waitForNonExistence(timeout: 10), "Payment must finish and dismiss its sheet before checking the detail")

        scrollTo(app.staticTexts["bill.detail.remaining"], in: app)
        assertLabel(app.staticTexts["bill.detail.remaining"], equals: "¥0", field: "剩余应还")
        assertLabel(app.staticTexts["bill.detail.status"], equals: "已结清", field: "状态")
        XCTAssertFalse(app.buttons["bill.detail.pay"].exists, "A paid bill must close its payment entry immediately")
        attachScreenshot(app, name: "06-paid-current-detail")

        tab("概览", in: app)
        assertLabel(app.staticTexts["dashboard.totalDebt"], equals: "¥5,430")
        tab("我的", in: app)
        assertPendingChanges(1, in: app)
        attachScreenshot(app, name: "07-offline-payment-outbox")

        relaunch(app)
        assertLabel(app.staticTexts["dashboard.totalDebt"], equals: "¥5,430")
        tab("账单", in: app)
        XCTAssertTrue(app.buttons["bill.row.bill-icbc-202609"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["bill.row.bill-cmb-202610"].exists)
        setBillStatus("未出账", in: app)
        let paidBill = app.buttons["bill.row.bill-cmb-202610"]
        XCTAssertTrue(paidBill.waitForExistence(timeout: 5))
        paidBill.tap()
        scrollTo(app.staticTexts["bill.detail.status"], in: app)
        assertLabel(app.staticTexts["bill.detail.status"], equals: "已结清", field: "状态")
        XCTAssertFalse(app.buttons["bill.detail.pay"].exists)
        attachScreenshot(app, name: "08-paid-after-relaunch")
    }

    func test03OfflineBillAmountEditRefreshesCurrentDetail() {
        let app = launchScenario()
        openBill("bill-icbc-202609", in: app)
        scrollToAndTap(app.buttons["bill.detail.adjust"], in: app)
        let amount = app.textFields["bill.adjust.amount"]
        XCTAssertTrue(amount.waitForExistence(timeout: 5))
        replaceText(in: amount, with: "6000")
        app.buttons["bill.adjust.save"].tap()
        XCTAssertTrue(app.buttons["bill.adjust.save"].waitForNonExistence(timeout: 10), "Amount edit must finish and dismiss its sheet before checking the detail")
        scrollTo(app.staticTexts["bill.detail.remaining"], in: app)
        assertLabel(app.staticTexts["bill.detail.remaining"], equals: "¥6,000", field: "剩余应还")
        XCTAssertTrue(app.buttons["bill.detail.pay"].exists)
        attachScreenshot(app, name: "09-adjusted-current-detail")
        tab("概览", in: app)
        assertLabel(app.staticTexts["dashboard.totalDebt"], equals: "¥18,800.5")
        tab("我的", in: app)
        assertPendingChanges(1, in: app)

        relaunch(app)
        assertLabel(app.staticTexts["dashboard.totalDebt"], equals: "¥18,800.5")
        openBill("bill-icbc-202609", in: app)
        scrollTo(app.staticTexts["bill.detail.remaining"], in: app)
        assertLabel(app.staticTexts["bill.detail.remaining"], equals: "¥6,000", field: "剩余应还")
        attachScreenshot(app, name: "10-adjusted-after-relaunch")
    }

    func test04OfflineCardConfigurationPersistsAfterRelaunch() {
        let app = launchScenario()
        tab("账户", in: app)
        let card = app.buttons["card.row.card-cmb-1"]
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        card.tap()

        // 进入 CardDetailView，分别通过「卡片定义设置」与「账户与账单规则」完成编辑
        let editDef = app.buttons["card.detail.editDefinition"]
        XCTAssertTrue(editDef.waitForExistence(timeout: 5))
        editDef.tap()
        let name = app.textFields["card.def.name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        replaceText(in: name, with: "UI Test Card")
        app.buttons["card.def.save"].tap()
        XCTAssertTrue(app.buttons["card.def.save"].waitForNonExistence(timeout: 10),
                      "Card definition edit must finish and dismiss its sheet before editing rules")

        let editRules = app.buttons["card.detail.editRules"]
        XCTAssertTrue(editRules.waitForExistence(timeout: 5))
        editRules.tap()
        let limit = app.textFields["card.rules.limit"]
        XCTAssertTrue(limit.waitForExistence(timeout: 5))
        replaceText(in: limit, with: "65000")
        replaceText(in: app.textFields["card.rules.billingDay"], with: "7")
        // Saving with notification permission denied must still commit the local edit.
        app.buttons["card.rules.save"].tap()
        XCTAssertTrue(app.buttons["card.rules.save"].waitForNonExistence(timeout: 10),
                      "Card rules edit must finish and dismiss its sheet before navigating back")
        XCTAssertTrue(app.staticTexts["UI Test Card"].waitForExistence(timeout: 5))

        let back = app.navigationBars.buttons.element(boundBy: 0)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        back.tap()
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        let updated = NSPredicate(format: "label CONTAINS %@", "UI Test Card")
        expectation(for: updated, evaluatedWith: card)
        waitForExpectations(timeout: 5)
        attachScreenshot(app, name: "11-edited-card")
        tab("我的", in: app)
        assertPendingChanges(2, in: app)

        relaunch(app)
        tab("账户", in: app)
        let cardAfter = app.buttons["card.row.card-cmb-1"]
        XCTAssertTrue(cardAfter.waitForExistence(timeout: 5))
        cardAfter.tap()

        XCTAssertTrue(app.buttons["card.detail.editDefinition"].waitForExistence(timeout: 5))
        app.buttons["card.detail.editDefinition"].tap()
        XCTAssertTrue(app.textFields["card.def.name"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.textFields["card.def.name"].value as? String, "UI Test Card")
        app.navigationBars["卡片定义设置"].buttons["取消"].tap()
        XCTAssertTrue(app.textFields["card.def.name"].waitForNonExistence(timeout: 5))

        XCTAssertTrue(app.buttons["card.detail.editRules"].waitForExistence(timeout: 5))
        app.buttons["card.detail.editRules"].tap()
        XCTAssertTrue(app.textFields["card.rules.limit"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.textFields["card.rules.limit"].value as? String, "65000")
        XCTAssertEqual(app.textFields["card.rules.billingDay"].value as? String, "7")
        attachScreenshot(app, name: "12-card-settings-after-relaunch")
    }

    /// 隐私开关切换后金额不再可读。XCTest 只能断言开关状态与金额元素仍占位；
    /// 真实模糊效果由截图人工核验（见 attachment）。
    func test05DashboardPrivacyToggleHidesAmounts() {
        let app = launchScenario()
        let debt = app.staticTexts["dashboard.totalDebt"]
        XCTAssertTrue(debt.waitForExistence(timeout: 5))
        XCTAssertTrue(debt.label.contains("¥"), "汇总金额应以原币符号展示")
        attachScreenshot(app, name: "13-dashboard-privacy-shown")

        let toggle = app.buttons["dashboard.privacy"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        XCTAssertEqual(toggle.label, "隐匿金额")
        toggle.tap()
        XCTAssertTrue(debt.exists, "隐私模式下金额仍占位，不应导致布局塌陷")
        XCTAssertEqual(app.buttons["dashboard.privacy"].label, "显示金额")
        attachScreenshot(app, name: "14-dashboard-privacy-hidden")

        app.buttons["dashboard.privacy"].tap()
        XCTAssertEqual(app.buttons["dashboard.privacy"].label, "隐匿金额")
    }

    /// 首页一键结清逾期：演示数据中 bill-icbc-202609 已逾期 5430，
    /// 结清后总待还只余 bill-cmb-202610 的 12800.5。
    func test06DashboardPayAllOverdueFromHero() {
        let app = launchScenario()
        let payAll = app.buttons["dashboard.payAllOverdue"]
        XCTAssertTrue(payAll.waitForExistence(timeout: 5), "存在逾期时首页应提供一键全部还款")
        attachScreenshot(app, name: "15-dashboard-overdue-banner")
        payAll.tap()

        let confirm = app.buttons["全部结清"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "批量结清必须二次确认，避免误触")
        confirm.tap()

        let debt = app.staticTexts["dashboard.totalDebt"]
        let settled = NSPredicate(format: "label == %@", "¥12,800.5")
        expectation(for: settled, evaluatedWith: debt)
        waitForExpectations(timeout: 10)
        XCTAssertFalse(app.buttons["dashboard.payAllOverdue"].exists, "逾期结清后不应再显示一键还款入口")
        attachScreenshot(app, name: "16-dashboard-after-pay-all")
    }

    /// 快捷入口打开全原生权益四分段界面（零 WebView），可切换各分段并切回概览。
    func test07DashboardQuickActionOpensAndClosesWebPage() {
        let app = launchScenario()
        let quick = app.buttons["dashboard.quick.权益"]
        XCTAssertTrue(quick.waitForExistence(timeout: 5))
        quick.tap()

        let picker = app.segmentedControls["benefits.segmented"]
        XCTAssertTrue(picker.waitForExistence(timeout: 8), "快捷入口应打开原生权益四分段页面")
        for name in ["权益台账", "权益日历", "达标任务", "优惠活动"] {
            let section = picker.buttons[name]
            XCTAssertTrue(section.exists, name)
            section.tap()
            XCTAssertTrue(section.isSelected, name)
            XCTAssertFalse(app.buttons["webview.close"].exists, "原生权益分段不应回退到 WebView：\(name)")
        }
        attachScreenshot(app, name: "17-dashboard-benefits-native")
        tab("概览", in: app)
        XCTAssertTrue(app.buttons["dashboard.quick.权益"].waitForExistence(timeout: 5),
                      "切回后应回到首页")
    }

    /// 账单页排序双 tab：切到「最大免息期」后行内提示换为免息天数，切回恢复距还款日。
    /// 演示数据的还款日相对当天生成，免息数值随日期漂移，因此只断言提示文案的切换。
    func test08BillsSortTabsSwitchRowCaption() {
        let app = launchScenario()
        tab("账单", in: app)
        let nearest = app.buttons["bills.sort.nearestDue"]
        let maxFree = app.buttons["bills.sort.maxInterestFree"]
        XCTAssertTrue(nearest.waitForExistence(timeout: 5), "排序应为顶部双 tab 而非折叠菜单")
        XCTAssertTrue(maxFree.exists)

        let interestFreeText = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "今日刷卡免息")
        ).firstMatch
        let distanceText = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@", "还款日")
        ).firstMatch

        // 筛选选项来自全部卡片而非当前 tab 的账单：默认「待还」下，
        // 只有已还账单的持卡人/银行也必须出现在菜单里。
        app.buttons["bills.holderBankFilter"].tap()
        XCTAssertTrue(app.buttons["王五"].waitForExistence(timeout: 5), "无待还账单的持卡人也不应从筛选里消失")
        // 点导航栏标题收起菜单（点"筛选" label 会命中菜单内项、干扰后续排序 tap）
        app.staticTexts["账单"].firstMatch.tap()

        maxFree.tap()
        XCTAssertTrue(interestFreeText.waitForExistence(timeout: 5), "最大免息期模式下行内应展示免息天数")
        XCTAssertFalse(app.staticTexts["固定支出"].exists, "最大免息期是选卡刷卡的排序，固定支出无免息概念不应出现")
        // 免息排序是选卡视角：不受状态筛选限制，已结清卡的账单（默认待还下不可见）也必须展示。
        // List 惰性加载屏外行，滚动后断言。
        scrollTo(app.buttons["bill.row.bill-boc-202609"], in: app)
        XCTAssertFalse(app.buttons["bill.row.bill-boc-202608"].exists,
                       "最大免息期只看当前期，历史账单不应展示")
        attachScreenshot(app, name: "18-bills-sort-max-interest-free")

        nearest.tap()
        XCTAssertTrue(distanceText.waitForExistence(timeout: 5), "最近需还款模式下行内应恢复距还款日")
    }

    /// 缓存支持反复切换，且状态筛选不会污染免息模式或在切回时丢失。
    func test08bBillsModesKeepCachedFilterAndSelection() {
        let app = launchScenario()
        tab("账单", in: app)
        let nearest = app.buttons["bills.sort.nearestDue"]
        let maxFree = app.buttons["bills.sort.maxInterestFree"]
        XCTAssertTrue(nearest.waitForExistence(timeout: 5))
        for _ in 0..<3 {
            maxFree.tap()
            XCTAssertTrue(maxFree.isSelected)
            XCTAssertFalse(app.staticTexts["待还汇总"].exists)
            XCTAssertTrue(app.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@", "今日刷卡免息")
            ).firstMatch.exists)
            nearest.tap()
            XCTAssertTrue(nearest.isSelected)
            XCTAssertTrue(app.staticTexts["待还汇总"].exists)
        }
        setBillStatus("未出账", in: app)
        let paid = app.buttons["bill.row.bill-boc-202609"]
        scrollTo(paid, in: app)
        XCTAssertTrue(paid.exists)
        maxFree.tap()
        XCTAssertTrue(maxFree.isSelected)
        nearest.tap()
        XCTAssertTrue(nearest.isSelected)
        scrollTo(paid, in: app)
        XCTAssertTrue(paid.exists, "切回最近还款后应沿用已还筛选的缓存结果")
        attachScreenshot(app, name: "18b-bills-cached-paid-filter")
    }

    /// 账单页逾期横幅一键结清：默认「待还」tab 出现横幅，结清后只剩未逾期账单，
    /// 待提交改动 +1（离线 fixture 只结清逾期那一笔）。
    func test09BillsOverdueBannerPayAll() {
        let app = launchScenario()
        tab("账单", in: app)
        let payAll = app.buttons["bills.payAllOverdue"]
        XCTAssertTrue(payAll.waitForExistence(timeout: 5), "存在逾期时账单页应提供一键结清横幅")

        payAll.tap()
        // dialog 按钮按 label 定位（与首页 test06 同模式），identifier 会匹配到多个元素
        let confirm = app.buttons["一键结清"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "批量结清必须二次确认，避免误触")
        confirm.tap()

        XCTAssertTrue(app.buttons["bill.row.bill-icbc-202609"].waitForNonExistence(timeout: 10), "逾期账单结清后应离开待还列表")
        XCTAssertTrue(app.buttons["bill.row.bill-cmb-202610"].waitForExistence(timeout: 5), "未逾期账单不应被一键结清误伤")
        XCTAssertFalse(app.buttons["bills.payAllOverdue"].exists, "逾期结清后横幅应消失")
        attachScreenshot(app, name: "19-bills-after-banner-pay-all")

        tab("我的", in: app)
        assertPendingChanges(1, in: app)
    }

    /// 账单页行内快捷还款：不进详情直接从列表行发起，全额还款后行离开待还列表。
    func test10BillsQuickPayFromRow() {
        let app = launchScenario()
        tab("账单", in: app)
        let quickPay = app.buttons["bill.row.pay.bill-cmb-202610"]
        XCTAssertTrue(quickPay.waitForExistence(timeout: 5), "未结清账单行内应有快捷还款入口")
        quickPay.tap()

        let confirm = app.buttons["payment.confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        app.segmentedControls["payment.type"].buttons["全额还款"].tap()
        confirm.tap()
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 10), "还款提交完成并关闭弹窗")

        XCTAssertTrue(app.buttons["bill.row.bill-cmb-202610"].waitForNonExistence(timeout: 5), "结清账单应离开待还列表")
        XCTAssertTrue(app.buttons["bill.row.bill-icbc-202609"].exists, "其他账单不受影响")

        tab("我的", in: app)
        assertPendingChanges(1, in: app)
    }

    /// Gmail 账单同步卡片：契约 mock 验证未连接/已连接两套布局与断开确认。
    func test11SettingsGmailSyncCardLayouts() {
        let app = launchScenario()
        tab("我的", in: app)
        let connect = app.buttons["gmail.connect"]
        scrollTo(connect, in: app)
        XCTAssertTrue(connect.waitForExistence(timeout: 5), "未连接时应展示「连接 Gmail（只读）」")
        XCTAssertFalse(app.buttons["gmail.sync"].exists, "未连接时不提供手动同步入口")
        attachScreenshot(app, name: "11-gmail-disconnected")

        app.launchEnvironment["WORLDCREDIT_UI_TEST_GMAIL"] = "connected"
        relaunch(app)
        tab("我的", in: app)
        let sync = app.buttons["gmail.sync"]
        scrollTo(sync, in: app)
        XCTAssertTrue(sync.waitForExistence(timeout: 5), "已连接时应展示「立即同步」")
        XCTAssertTrue(app.buttons["gmail.disconnect"].exists, "已连接时应展示「断开 Gmail」")
        let emailRow = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "test-user@example.com")).firstMatch
        XCTAssertTrue(emailRow.waitForExistence(timeout: 5), "已连接时应展示授权邮箱")
        attachScreenshot(app, name: "12-gmail-connected")

        app.buttons["gmail.disconnect"].tap()
        let confirmDisconnect = app.buttons["断开"].firstMatch
        XCTAssertTrue(confirmDisconnect.waitForExistence(timeout: 5), "断开前必须出现确认弹窗")
        attachScreenshot(app, name: "13-gmail-disconnect-confirm")
        confirmDisconnect.tap()
        // UI 测试夹具网络对 disconnect 直接失败：断言错误以 alert 呈现而不是静默。
        let failureText = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "断开失败")).firstMatch
        XCTAssertTrue(failureText.waitForExistence(timeout: 10), "断开请求失败时应弹出提示")
        let dismiss = app.buttons["好"].firstMatch
        if dismiss.waitForExistence(timeout: 2) { dismiss.tap() }
    }

    /// 状态筛选：打开筛选抽屉 → 重置并选状态 → 点击查看账单（应用） → 断言列表切换完成。
    private func setBillStatus(_ status: String, in app: XCUIApplication) {
        app.buttons["bills.holderBankFilter"].tap()
        let reset = app.buttons["bills.filter.reset"]
        if reset.waitForExistence(timeout: 2) {
            reset.tap()
        }
        let byId = app.buttons["bills.status.\(status)"]
        let item = byId.waitForExistence(timeout: 5) ? byId : app.buttons[status].firstMatch
        XCTAssertTrue(item.exists, "筛选菜单里应提供状态项「\(status)」")
        item.tap()
        let apply = app.buttons["bills.filter.apply"]
        if apply.waitForExistence(timeout: 2) {
            apply.tap()
        }
    }

    private func launchScenario() -> XCUIApplication {        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--ui-testing", "--ui-test-request-notifications", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launchEnvironment["WORLDCREDIT_UI_TEST_ID"] = UUID().uuidString
        app.launch()
        denyNotificationPermissionIfPresented()
        XCTAssertTrue(app.tabBars.buttons["概览"].waitForExistence(timeout: 10))
        return app
    }

    private func relaunch(_ app: XCUIApplication) {
        app.terminate()
        app.launch()
        denyNotificationPermissionIfPresented()
        XCTAssertTrue(app.tabBars.buttons["概览"].waitForExistence(timeout: 10))
    }

    private func denyNotificationPermissionIfPresented() {
        // 系统权限弹窗可能晚于启动出现；单次短等待会漏掉，残留的 Springboard Alert
        // 会阻塞后续所有 UI 查询。但轮询预算必须克制：每条用例都会跑一次，
        // 过长会把整套用例拖过单测试执行时限。
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = springboard.alerts.firstMatch
        for _ in 0..<10 {
            guard alert.waitForExistence(timeout: 0.5) else { continue }
            let deny = alert.buttons.matching(
                NSPredicate(format: "label IN %@", ["不允许", "Don't Allow", "Don’t Allow"])
            ).firstMatch
            if deny.exists {
                deny.tap()
            }
            XCTAssertTrue(alert.waitForNonExistence(timeout: 2), "System alert did not dismiss: \(alert.debugDescription)")
        }
    }

    private func tab(_ title: String, in app: XCUIApplication) {
        let button = app.tabBars.buttons[title]
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        let hittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: button)
        XCTAssertEqual(XCTWaiter.wait(for: [hittable], timeout: 5), .completed, "Tab \(title) must be reachable")
        button.tap()
        let selected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "selected == true"), object: button)
        XCTAssertEqual(XCTWaiter.wait(for: [selected], timeout: 5), .completed, "Tab \(title) must be selected before querying its contents")
    }

    private func openBill(_ id: String, in app: XCUIApplication) {
        tab("账单", in: app)
        let row = app.buttons["bill.row.\(id)"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(app.buttons["bill.detail.pay"].waitForExistence(timeout: 5))
    }

    private func assertLabel(_ element: XCUIElement, equals expected: String, field: String? = nil, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 5), file: file, line: line)
        let combinedLabel = field.map { "\($0), \(expected)" } ?? expected
        let predicate = NSPredicate(format: "label == %@ OR label == %@", expected, combinedLabel)
        let match = XCTNSPredicateExpectation(predicate: predicate, object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [match], timeout: 5), .completed, "Expected \(expected), received \(element.label)", file: file, line: line)
    }

    private func assertPendingChanges(_ count: Int, in app: XCUIApplication) {
        let row = app.descendants(matching: .any).matching(identifier: "settings.pendingChanges").firstMatch
        scrollTo(row, in: app)
        assertLabel(row, equals: "\(count) 条待提交", field: "待提交改动")
    }

    private func scrollTo(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<5 {
            if element.exists && element.isHittable { return }
            app.swipeUp()
        }
        XCTFail("Could not reach element: \(element)")
    }

    private func scrollToAndTap(_ element: XCUIElement, in app: XCUIApplication) {
        scrollTo(element, in: app)
        element.tap()
    }

    private func replaceText(in field: XCUIElement, with text: String) {
        XCTAssertTrue(field.exists)
        let oldValue = field.value as? String ?? ""
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: oldValue.count) + text)
    }

    private func attachScreenshot(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// 自动化截取各页面在深浅主题下的真实渲染效果，供人工验收
    func test99CaptureVerificationScreenshots() {
        executionTimeAllowance = 240
        let saveDir = Self.screenshotSaveDir()
        let save: (XCUIApplication, String) -> Void = { app, name in
            Self.saveScreenshot(app, to: saveDir, name: name)
        }

        let app = launchScenario()

        // 1. 设置页切换到深色模式
        tab("我的", in: app)
        let themePicker = app.segmentedControls["settings.themePicker"]
        if themePicker.waitForExistence(timeout: 5) {
            themePicker.buttons["深色"].tap()
            Thread.sleep(forTimeInterval: 0.8)
            save(app, "01_settings_dark_mode")
        }

        // 2. 账单列表（深色模式）
        tab("账单", in: app)
        Thread.sleep(forTimeInterval: 0.8)
        save(app, "02_bills_dark")

        // 3. 右侧持卡人/银行筛选抽屉（深色模式）
        app.buttons["bills.holderBankFilter"].tap()
        Thread.sleep(forTimeInterval: 0.8)
        save(app, "03_bills_filter_drawer_dark")

        // 关闭抽屉
        let closeDrawer = app.buttons["bills.filter.close"]
        if closeDrawer.waitForExistence(timeout: 3) {
            closeDrawer.tap()
            Thread.sleep(forTimeInterval: 0.5)
        }

        // 4. 最大免息期（深色模式）
        app.buttons["bills.sort.maxInterestFree"].tap()
        Thread.sleep(forTimeInterval: 0.8)
        save(app, "04_max_interest_free_dark")

        // 切回最近需还款
        app.buttons["bills.sort.nearestDue"].tap()
        Thread.sleep(forTimeInterval: 0.5)

        // 5. 登记还款页面（深色模式）
        let quickPay = app.buttons["bill.row.pay.bill-cmb-202610"]
        if quickPay.waitForExistence(timeout: 5) {
            quickPay.tap()
            Thread.sleep(forTimeInterval: 0.8)
            save(app, "05_record_payment_dark")

            // 切换为自定义金额，唤起键盘输入
            let customType = app.segmentedControls["payment.type"].buttons["自定义"]
            if customType.waitForExistence(timeout: 3) {
                customType.tap()
                Thread.sleep(forTimeInterval: 0.5)
            }
            let amountField = app.textFields["payment.amountInput"]
            if amountField.waitForExistence(timeout: 3) {
                amountField.tap()
                amountField.typeText("1500")
                Thread.sleep(forTimeInterval: 0.8)
                save(app, "06_record_payment_keyboard_dark")
            }

            // 取消还款弹窗
            let cancelPayment = app.buttons["取消"]
            if cancelPayment.waitForExistence(timeout: 3) {
                cancelPayment.tap()
                Thread.sleep(forTimeInterval: 0.5)
            }
        }

        // 6. 还款记录页面（深色模式）
        setBillStatus("未出账", in: app)
        Thread.sleep(forTimeInterval: 0.5)
        let viewHistoryDark = app.buttons["bill.row.pay.bill-boc-202609"]
        if viewHistoryDark.waitForExistence(timeout: 5) {
            viewHistoryDark.tap()
            Thread.sleep(forTimeInterval: 0.8)
            save(app, "07_payment_history_dark")
            let closeHist = app.buttons["关闭"]
            if closeHist.waitForExistence(timeout: 3) {
                closeHist.tap()
                Thread.sleep(forTimeInterval: 0.5)
            }
        }
        setBillStatus("待还", in: app)
        Thread.sleep(forTimeInterval: 0.5)

        // 7. 设置页切换到浅色模式
        tab("我的", in: app)
        if themePicker.waitForExistence(timeout: 5) {
            themePicker.buttons["浅色"].tap()
            Thread.sleep(forTimeInterval: 0.8)
            save(app, "08_settings_light_mode")
        }

        // 8. 账单列表（浅色模式）
        tab("账单", in: app)
        Thread.sleep(forTimeInterval: 0.8)
        save(app, "09_bills_light")

        // 9. 右侧持卡人/银行筛选抽屉（浅色模式）
        app.buttons["bills.holderBankFilter"].tap()
        Thread.sleep(forTimeInterval: 0.8)
        save(app, "10_bills_filter_drawer_light")
        let closeDrawerLight = app.buttons["bills.filter.close"]
        if closeDrawerLight.waitForExistence(timeout: 3) {
            closeDrawerLight.tap()
            Thread.sleep(forTimeInterval: 0.5)
        }

        // 10. 最大免息期（浅色模式）
        app.buttons["bills.sort.maxInterestFree"].tap()
        Thread.sleep(forTimeInterval: 0.8)
        save(app, "11_max_interest_free_light")
        app.buttons["bills.sort.nearestDue"].tap()
        Thread.sleep(forTimeInterval: 0.5)

        // 11. 登记还款页面（浅色模式）
        if quickPay.waitForExistence(timeout: 5) {
            quickPay.tap()
            Thread.sleep(forTimeInterval: 0.8)
            save(app, "12_record_payment_light")
            let cancelPayment = app.buttons["取消"]
            if cancelPayment.waitForExistence(timeout: 3) {
                cancelPayment.tap()
                Thread.sleep(forTimeInterval: 0.5)
            }
        }

        // 12. 还款记录页面（浅色模式）
        setBillStatus("未出账", in: app)
        Thread.sleep(forTimeInterval: 0.5)
        let viewHistoryLight = app.buttons["bill.row.pay.bill-boc-202609"]
        if viewHistoryLight.waitForExistence(timeout: 5) {
            viewHistoryLight.tap()
            Thread.sleep(forTimeInterval: 0.8)
            save(app, "13_payment_history_light")
            let closeHist = app.buttons["关闭"]
            if closeHist.waitForExistence(timeout: 3) {
                closeHist.tap()
                Thread.sleep(forTimeInterval: 0.5)
            }
        }
        setBillStatus("待还", in: app)

        // 13. 设置页切换回跟随系统并截图
        tab("我的", in: app)
        if themePicker.waitForExistence(timeout: 5) {
            themePicker.buttons["跟随系统"].tap()
            Thread.sleep(forTimeInterval: 0.8)
            save(app, "14_settings_system_theme")
        }
    }

    /// 专供人工视觉检查的截图采集用例（验证高度44pt双tab、三币种待还、真实三笔固定支出、未出账单Tier2与详情联动）
    func testVisualCheckBillsTabsAndDetails() {
        let saveDir = Self.screenshotSaveDir()
        let save: (XCUIApplication, String) -> Void = { app, name in
            Self.saveScreenshot(app, to: saveDir, name: name)
        }

        let app = launchScenario()
        tab("账单", in: app)
        Thread.sleep(forTimeInterval: 1.2)
        save(app, "visual_check_bills_nearest_due")

        // 切换到最大免息期
        let maxFree = app.buttons["bills.sort.maxInterestFree"]
        if maxFree.waitForExistence(timeout: 5) {
            maxFree.tap()
            Thread.sleep(forTimeInterval: 1.0)
            save(app, "visual_check_bills_max_interest_free")
        }

        // 切回最近需还款
        let nearest = app.buttons["bills.sort.nearestDue"]
        if nearest.waitForExistence(timeout: 5) {
            nearest.tap()
            Thread.sleep(forTimeInterval: 0.8)
        }

        // 打开筛选抽屉
        app.buttons["bills.holderBankFilter"].tap()
        Thread.sleep(forTimeInterval: 0.8)
        save(app, "visual_check_bills_filter_drawer")
        let closeDrawer = app.buttons["bills.filter.close"]
        if closeDrawer.waitForExistence(timeout: 3) {
            closeDrawer.tap()
            Thread.sleep(forTimeInterval: 0.5)
        }

        // 点击第一笔账单进入账单详情
        let firstBill = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "bill.row.")).firstMatch
        if firstBill.waitForExistence(timeout: 5) {
            firstBill.tap()
            Thread.sleep(forTimeInterval: 1.0)
            save(app, "visual_check_bill_detail")
        }
    }
}
