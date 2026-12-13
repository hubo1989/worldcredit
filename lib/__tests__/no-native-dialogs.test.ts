import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

// 原生 alert/confirm/prompt 会阻塞主线程、无法套用主题，也打断 PWA 全屏体验。
// 设计门禁只拦 window.* 写法；裸调用 alert('…') 同样要拦，统一走 Toast / ConfirmDialog。
const ROOT = join(__dirname, '../..')
const NATIVE_DIALOG = /(?<![\w.])(?:window\.)?(?:alert|confirm|prompt)\(\s*['"`]|window\.(?:alert|confirm|prompt)\(/

function collectTsx(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'node_modules') continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) collectTsx(full, out)
    else if (name.endsWith('.tsx')) out.push(full)
  }
  return out
}

describe('界面不使用浏览器原生对话框', () => {
  it('app/ 与 components/ 下没有 alert / confirm / prompt 调用', () => {
    const offenders = [...collectTsx(join(ROOT, 'app')), ...collectTsx(join(ROOT, 'components'))].flatMap(file =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ line, i }))
        .filter(({ line }) => NATIVE_DIALOG.test(line) && !line.trim().startsWith('//'))
        .map(({ line, i }) => `${relative(ROOT, file)}:${i + 1}: ${line.trim()}`),
    )
    expect(offenders).toEqual([])
  })
})
