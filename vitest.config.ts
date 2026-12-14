import { fileURLToPath } from 'node:url'
import { defineConfig, type ViteUserConfig } from 'vitest/config'

// 组件测试含 JSX，rolldown-vite 的 oxc 转换需要插件设置 oxc.jsx 才会处理 .tsx。
// 手写最小插件而非 import @vitejs/plugin-react：tsconfig 的 moduleResolution
// 是 "node"，解析不了该包 exports 里的类型声明，会让 npm run typecheck 挂掉。
// （vitest 不跑 dev server，fast-refresh 分支全不需要。）
const reactJsxPlugin = {
  name: 'vitest:react-jsx',
  config: () => ({
    oxc: { jsx: { runtime: 'automatic' as const } },
  }),
}

export default defineConfig({
  // 双重断言是刻意的：vitest 打包的 vite 类型不含 rolldown-vite 的 oxc 字段，
  // 直接 as Plugin 不通过（oxc 不在其类型里），只能经 unknown 中转——勿删。
  plugins: [reactJsxPlugin as unknown as ViteUserConfig['plugins'][number]],
  resolve: {
    alias: {
      // Mirror tsconfig "paths" so tests can import app/ route handlers the
      // same way the Next.js (vinext) build resolves them.
      '@': fileURLToPath(new URL('./', import.meta.url)),
      'next/navigation': fileURLToPath(new URL('./node_modules/vinext/dist/shims/navigation.js', import.meta.url)),
      'next/link': fileURLToPath(new URL('./node_modules/vinext/dist/shims/link.js', import.meta.url)),
    },
  },
  test: {
    globals: true,
    // 全量并行跑时，0048/0049 迁移带来的触发器与守卫探测会让个别 DB 密集用例
    // 在 12 核机器上超过默认 5s（单独跑只要几百毫秒）。放宽默认超时消除这类负载抖动。
    testTimeout: 20_000,
    include: ['lib/__tests__/**/*.test.ts', 'components/__tests__/**/*.test.{ts,tsx}'],
    // 组件测试用文件级 `@vitest-environment jsdom` 注解声明 DOM 环境
    //（vitest 4 移除了 environmentMatchGlobs）；lib 纯函数测试仍是 node 环境。
  },
})
