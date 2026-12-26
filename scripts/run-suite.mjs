/**
 * 在临时副本里跑插件的完整回归测试链（不在真机目录里跑），每一步的输出各写一个日志文件。
 * 步骤清单取自 package.json 的 scripts.test，这里不另维护一份。没有一步会删东西。
 *
 * 用法：node scripts/run-suite.mjs <临时目录> <日志目录>
 *   环境变量 ONLY=<步骤>[,<步骤>] 只跑指定步骤，例如 ONLY=tests/client-trust-menu.mjs
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [scratch, logDir] = process.argv.slice(2)
if (!scratch || !logDir) { console.error('usage: node scripts/run-suite.mjs <scratchDir> <logDir>'); process.exit(2) }
mkdirSync(logDir, { recursive: true })
const { scripts } = JSON.parse(readFileSync(join(scratch, 'package.json'), 'utf8'))
const steps = scripts.test.split('&&').map((part) => part.trim())
  .map((cmd) => (cmd === 'npm run build' ? 'build.mjs' : cmd.replace(/^node /, '')))
const only = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null
const rows = []
for (const step of steps) {
  if (only !== null && !only.has(step)) continue
  const started = Date.now()
  const r = spawnSync(process.execPath, [step], { cwd: scratch, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  writeFileSync(join(logDir, step.replace(/[\\/]/g, '__') + '.log'), out)
  const pass = (out.match(/^PASS\b/gm) ?? []).length + (out.match(/^\s+ok\s/gm) ?? []).length
  const fail = (out.match(/^FAIL\b/gm) ?? []).length + (out.match(/^\s+FAIL\s/gm) ?? []).length
  rows.push({ step, code: r.status, pass, fail, ms: Date.now() - started })
}
for (const row of rows) {
  console.log(`${row.code === 0 ? 'exit 0' : `EXIT ${row.code}`}  pass=${String(row.pass).padStart(4)}  fail=${String(row.fail).padStart(3)}  ${String(row.ms).padStart(6)}ms  ${row.step}`)
}
process.exitCode = rows.length > 0 && rows.every((row) => row.code === 0) ? 0 : 1
