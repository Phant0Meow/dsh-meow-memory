/**
 * 把插件工作树拷进一个全新的临时目录，并把真 node_modules 用联接挂进去，让回归测试链
 * 在真机目录（DSH 实际加载的那份）之外跑——测试会往 storage/ 写东西，不该直接落在真机目录里。
 *
 * 不拷：.git、node_modules（改为联接）、lib（副本里由 build.mjs 现场重建，正好用来核对
 * 「提交的源码构建出来 = 真机上的 lib/」）、storage（真机状态）。
 * 本脚本不删除任何东西；临时目录必须尚不存在。
 *
 * 用法：node scripts/make-scratch.mjs <仓库根目录> <临时目录>
 */
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

const SKIP = new Set(['.git', 'node_modules', 'lib', 'storage'])

const [rootArg, scratchArg] = process.argv.slice(2)
if (!rootArg || !scratchArg) { console.error('usage: node scripts/make-scratch.mjs <repoRoot> <scratchDir>'); process.exit(2) }
// 联接目标必须是绝对路径：传 `.` 时直接 join 会得到相对目标，联接就指向临时目录自己了
const repoRoot = realpathSync(resolve(rootArg))
const scratch = resolve(scratchArg)
if (existsSync(scratch)) { console.error(`scratch dir already exists: ${scratch}`); process.exit(2) }
mkdirSync(scratch, { recursive: true })
for (const name of readdirSync(repoRoot)) {
  if (SKIP.has(name)) continue
  cpSync(join(repoRoot, name), join(scratch, name), { recursive: true, dereference: false })
}
symlinkSync(join(repoRoot, 'node_modules'), join(scratch, 'node_modules'), 'junction')
console.log(`scratch ready: ${scratch} (skipped: ${[...SKIP].join(', ')})`)
