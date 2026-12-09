import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const tmpFile = path.join(os.tmpdir(), `worldcredit-eval-bills-${process.pid}.mjs`)

try {
  await build({
    entryPoints: ['evals/email-bills/run-eval.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: tmpFile,
    external: ['node:*'],
    define: {
      __dirname: JSON.stringify(path.resolve('lib/__tests__/helpers')),
    },
  })

  const mod = await import(pathToFileURL(tmpFile).href)
  const report = await mod.runGoldenEval()
  console.log(mod.formatEvalReport(report))
  if (report.failures.length > 0) {
    process.exitCode = 1
  }
} finally {
  if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
}
