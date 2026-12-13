# AGENTS.md — WorldCredit 工程约定

## 架构（2026-10 起，已完全脱离 InsForge）

本项目跑在 **Cloudflare** 上，不是 InsForge/Supabase：

- **运行时**：Cloudflare Workers，入口 `worker/index.ts`，vinext（Next.js App Router 的 Vite 实现）构建
- **数据库**：Cloudflare D1（SQLite）。binding 由 worker 注入，代码经 `lib/db/` 的 `getDb()` 使用；迁移在 `db/migrations/`（`wrangler d1 migrations apply worldcredit --remote`）
- **存储**：R2 桶 `worldcredit-attachments`（账单附件）；图片走 Images binding
- **认证**：自建——PBKDF2 密码 + 邮箱 OTP + Google OAuth（ID token 验证），HMAC 签名 session cookie（`lib/session.ts`，secret 是 Worker 变量 `SESSION_SECRET`）
- **邮件**：独立 `email-worker/` 接 Cloudflare Email Routing（`bills+{userId}@20160325.xyz`），直写 D1
- **定时**：cron `0 9 * * *`（`worker/cron.ts`）——每日账单提醒 + Web Push
- **生产域名**：`https://app.all-bill.com`（Google OAuth 回调登记在这里）

## 关键约定

- 浏览器端**不写 SQL**：组件只调 `lib/api/*.ts` 包装函数，走 `/api/rpc/<module>/<fn>` 命名白名单路由（`lib/api/rpc-client.ts` + `lib/api/registry.ts`）
- UI 用 ObsidianUI 暗色体系：`components/obsidian/` 原语 + `globals.css` 的 `d-*` token（Tailwind v4 `@theme`）。不要再引入 MUI
- 设计源在 `design/baoyu/`：baoyu-design（`canvas.json` + `.dc.html` 画板）是现行唯一真源，token 三方对齐（`tokens.json` ↔ `foundations.json` ↔ `globals.css`），CI 门禁 `verify-batch.sh --source-only` 会拦漂移；`design/openpencil/` 与 `.op` 文件保留为历史存档，不再对其进行写操作
- 部署：`npx vinext deploy`（本地构建 + 上传）；密钥用 `wrangler secret put`
- `db/seed*.ts`、`scripts/*.mjs` 里残留的 `@insforge/sdk` 脚本是历史存档，SDK 已从依赖移除，跑不动了——别照着它们写新代码

## 交互、动效与金额约定

- 弹层一律用 `components/obsidian/overlays`（Modal / BottomSheet / ConfirmDialog / Toast：进出场动画、焦点管理、滚动锁、Esc 只关最上层）；禁止原生 `alert` / `confirm` / `prompt`，`lib/__tests__/no-native-dialogs.test.ts` 会拦
- 动效走 `globals.css` 的 `--ease-*` / `--dur-*` 令牌和 `wc-anim-*`、`wc-press` 原语：只动 transform / opacity，退场快于进场；挂载式进出场用 `components/obsidian/presence.ts` 的 `usePresence` 延迟卸载；减弱动效时只保留淡入淡出
- 容器里有 `fixed` 子元素（FAB 等）时不要给容器加 transform 动画（用 `wc-anim-fade-in`），否则 fixed 会改以容器定位
- 金额数字统一 `formatAmount`（`lib/fx.ts`，固定 zh-CN 千分位、有分补足两位），整串用 `formatMoney`；不要裸 `toLocaleString()` / `toFixed(2)` 拼金额
- 站内跳转用 `next/link` 或 `router.push`，不要 `<a href="/…">` / `window.location`（整页刷新、无预取）；登出这类需要清空内存状态的场景除外
- 只在个别页面用到的重组件（recharts 图表、导入/草稿弹窗）用 `lazy()` + `<Suspense>` 拆包，别塞进所有页面共享的首屏包

## 本地验证（代理 / TUN 网络）

`scripts/opportunities-local.mjs` 每条迁移都起一次 wrangler，在代理环境下 wrangler 会卡在外网请求上。可改用：一次 `wrangler d1 execute --local --persist-to <dir>` 生成 D1 文件，再用 `sqlite3` 按序执行 `migrations/d1/*.sql` 与 seed，然后 `WC_LOCAL_WRANGLER_CONFIG=<dir>/wrangler.local.jsonc WC_LOCAL_PERSIST=<dir> npx vinext dev -p <port>`（dev 只监听 `localhost`）。

## 测试与门禁

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # eslint --max-warnings=0
npm test            # vitest run
bash design/openpencil/verify-batch.sh --source-only   # 设计源质量门禁（baoyu-design 画板/Token/热区）
```

CI（`.github/workflows/ci.yml`）：代码质量 + 设计源质量，PR 到 main 时跑。
