# iOS 1.0 发布基线、CI 门禁与 TestFlight 签名通道指南（W0）

对应任务：`HUB-484`（`B-1`～`B-6`），Team ID：`27LU47J28S`（Chengdu Chunfenshijie Technology Co.,Ltd.）。

---

## 1. 基线与发布分支规范（`B-1`、`B-2`）

### 1.1 基线核查结论（`B-1`）
- 仓库 `origin` 及 Multica 共享 bare 仓库中均不存在 `feat/ios-ui-sync` 分支（该分支仅在个人本机未推送 worktree 存在过，对应 2026-11-23 `#56/#57/#58` 基线）。
- `origin/main` 已推进至 `55e8ff1`（包含 `#60`–`#73` 全部服务端与 iOS 对齐修复）。
- `release/1.0` 基于 `origin/main`（`55e8ff1`）切出；若个人本机 `feat/ios-ui-sync` 仍有未合入的设置页/卡片编辑重构，须先 rebase 到 `release/1.0` 并拆分为小 PR 逐项合入，严禁覆盖 `#60`–`#73`。

### 1.2 `release/1.0` 分支与 PR 合并门禁（`B-2`）
所有面向 iOS 1.0 上架的工作线（W1–W10）均通过 PR 合入 `release/1.0`，禁止直接向 `main` 或 `release/1.0` force-push 或直推。

**GitHub 分支保护规则（`release/1.0` & `main`）：**
- Require a pull request before merging（禁止直推）。
- Require status checks to pass before merging（且 Require branches to be up to date）：
  - `设计源质量（字段 / 几何 / Frame / Token / Candidate / 导出 / Python 回归）`（job id: `design-source`）
  - `代码质量（typecheck / lint / test / build）`（job id: `code-quality`）
  - `iOS 质量（swift test / xcodebuild test / Release 归档）`（job id: `ios-quality`）
- Require conversation resolution before merging。
- Do not allow bypassing the above settings / Restrict deletions & force pushes。

**PR 测试门槛：**
- 源码改动超过 100 行，或涉及权限隔离、账号安全、数据删除逻辑的 PR，必须附带对应自动化测试（Vitest / Swift Testing / XCUITest）。

---

## 2. 版本号统一与 `Package.resolved` 管理（`B-4`、`B-5`）

### 2.1 统一版本号（`B-4`）
`ios/project.yml` 在顶层 `settings.base` 统一定义：
- `MARKETING_VERSION: "1.0.0"`
- `CURRENT_PROJECT_VERSION: "20261129.1"`（CI 归档时通过 `CURRENT_PROJECT_VERSION="$(date -u +%Y%m%d).${GITHUB_RUN_NUMBER}"` 自动递增覆盖）

全部 5 个可打包 target（`WorldCredit`、`WorldCreditWidgets`、`WorldCreditShareExtension`、`WorldCreditWatch`、`WorldCreditWatchWidgets`）均移除各自独立的版本覆盖，且各自 `Info.plist` 统一引用：
- `CFBundleShortVersionString = $(MARKETING_VERSION)`
- `CFBundleVersion = $(CURRENT_PROJECT_VERSION)`

### 2.2 `Package.resolved` 双端分离（`B-5`）
- `ios/Packages/WorldCreditCore/Package.resolved`：仅保存 `WorldCreditCore/Package.swift` 声明的依赖（`GRDB.swift` 固定 revision `0d8cf958b4b66a0473ec6e6986eb9da462171da9`）。运行 `swift test --package-path ios/Packages/WorldCreditCore` 不会修改该文件。
- `ios/Package.resolved`：保存完整 Xcode 工程（含 `GoogleSignIn-iOS` 与 `GRDB.swift`）的锁定版本。
- `ios/project.yml` 的 `options.postGenCommand` 在每次执行 `xcodegen generate --spec ios/project.yml` 时自动将 `ios/Package.resolved` 同步到 `ios/WorldCredit.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`（该目录在 `.gitignore` 中）。因此无论先跑 `swift test` 还是先跑 `xcodebuild`，工作区 `git status` 均保持干净。

---

## 3. Distribution 证书、Bundle ID 能力与 App Store Connect 指引（`B-6`）

### 3.1 Bundle ID 与 Capabilities 清单
Team ID：`27LU47J28S`，App Group：`group.com.chunfenshijie.worldcredit`。

| Target | Bundle ID | 必选 Capabilities | 工程配置状态 |
| --- | --- | --- | --- |
| 主 App（iPhone） | `com.chunfenshijie.worldcredit` | App Groups (`group.com.chunfenshijie.worldcredit`)、Keychain Sharing (`$(AppIdentifierPrefix)com.chunfenshijie.worldcredit`)、Push Notifications、**Sign in with Apple**（待 `T2-5`/`T2-10` 启用） | 已配 App Groups / Keychain / Push；Sign in with Apple 需在 Developer Portal 勾选并随 `T2-10` 写入 entitlements |
| 桌面小组件 | `com.chunfenshijie.worldcredit.widgets` | App Groups (`group.com.chunfenshijie.worldcredit`) | 已配置 |
| 分享扩展 | `com.chunfenshijie.worldcredit.share` | App Groups (`group.com.chunfenshijie.worldcredit`)、Keychain Sharing (`$(AppIdentifierPrefix)com.chunfenshijie.worldcredit`) | 已配置 |
| Watch App | `com.chunfenshijie.worldcredit.watch` | App Groups (`group.com.chunfenshijie.worldcredit`)（若 D2 首版不打包 Watch，随 `T3-4` 移除嵌入） | 已配置 |
| Watch 小组件 | `com.chunfenshijie.worldcredit.watch.widgets` | App Groups (`group.com.chunfenshijie.worldcredit`)（随 Watch target 同步） | 已配置 |

### 3.2 APNs AuthKey（复用既有凭证）
- 已在 Apple Developer 创建通用 APNs Key：Key ID `C9QG6Q5T26`，Team ID `27LU47J28S`（Sandbox 与 Production 共用同一个 `.p8`）。
- 上传 TestFlight / App Store 正式包时，Worker 的 `APNS_ENVIRONMENT` 需同步切换或按设备环境字段路由（`T5-3`）。

### 3.3 人工操作清单（证书 / Developer Portal / App Store Connect）
以下操作涉及 Apple Developer / App Store Connect 账号权限与本地钥匙串私钥，须由团队管理员人工完成：

1. **Apple Distribution 证书确认与导入**
   - 登录 [Apple Developer Certificates](https://developer.apple.com/account/resources/certificates/list)，确认 Team `27LU47J28S` 下存在有效的 **Apple Distribution** 证书（或新建并下载 `.cer` 后双击导入本地 macOS 登录钥匙串，确保含对应私钥，且导出 `.p12` 备份；若后续需 CI 自动上传 TestFlight，再将 `.p12` 及 App Store Connect API Key `.p8` 写入 GitHub Secrets）。
2. **核对 4+1 个 App ID 与 Capabilities**
   - 在 [Identifiers](https://developer.apple.com/account/resources/identifiers/list) 逐一核对上表 5 个 Bundle ID 均已注册且所属 Team 为 `27LU47J28S`。
   - 对 `com.chunfenshijie.worldcredit` 勾选 **Push Notifications**、**App Groups**（绑定 `group.com.chunfenshijie.worldcredit`）及 **Sign in with Apple**（Primary App ID）；其余扩展全部绑定同一 App Group。
   - 若要为 `T2-5` 服务端调 Apple `/auth/oauth2/revoke` 准备私钥：在 Developer Portal → Keys 创建启用了 **Sign in with Apple** 的 Key（选 Primary App ID `com.chunfenshijie.worldcredit`），下载 `.p8` 并记录 Key ID，交由服务端配置 Secret。
3. **App Store Connect 创建应用记录**
   - 登录 [App Store Connect](https://appstoreconnect.apple.com) →「我的 App」→「+ 新建 App」：
     - 平台：iOS
     - 名称：WorldCredit（或已确定的中文/双语名称）
     - 主要语言：简体中文
     - 套装 ID（Bundle ID）：`com.chunfenshijie.worldcredit`
     - SKU：如 `com.chunfenshijie.worldcredit.ios`
     - 用户访问权限：完全访问权限
   - 在「商务」→「协议、税务和银行业务」中确认付费/免费协议与 **DSA 商户身份信息**已填写完成（欧盟分发合规所需）。
4. **首包 TestFlight 试传验证**
   - 在已登录 Team `27LU47J28S` 且具备 Distribution 证书的 Mac 上执行：
     ```sh
     xcodegen generate --spec ios/project.yml
     xcodebuild archive \
       -project ios/WorldCredit.xcodeproj \
       -scheme WorldCredit \
       -configuration Release \
       -destination 'generic/platform=iOS' \
       -archivePath /tmp/WorldCredit.xcarchive \
       -allowProvisioningUpdates
     ```
   - 在 Xcode Organizer（或 `xcodebuild -exportArchive` 配 `method=app-store-connect`、`destination=upload`）上传至 TestFlight，确认无签名、Bundle ID 或描述文件校验阻断，并在 TestFlight「内部测试」分组验证安装。
