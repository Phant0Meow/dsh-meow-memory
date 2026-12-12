/**
 * README 相对链接可解析契约测试（#137 回归锁死件）。
 *
 * 背景：npm 包只带 package.json `files` 白名单里命中的文件（外加 npm 自动包含的
 * package.json / README* / LICENSE / 主入口）。0.33.6 之前白名单只有 6 项，
 * docs/ 与 CHANGELOG.md 根本没随包发布，而三份 README 里共 36 处相对链接指向它们
 * ——npm / unpkg / jsDelivr 的读者点进去全是 404，且没有任何提示。
 *
 * 本测试锁死的不变量（两条，缺一不可）：
 *   1. README 里的每个相对链接，在仓库里真实存在（防手滑写错文件名）；
 *   2. 该目标路径确实在 `npm pack` 的产物清单里（防「仓库里有、包里没有」重演）。
 *
 * 判据取自 `npm pack --dry-run --json` 的真实产物清单，不用手写白名单猜 npm 的
 * 自动包含规则（例如 CHANGELOG.md 并不在自动包含之列，这点最容易漏）。
 *
 * 运行：node tests/readme-links.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const READMES = ['README.md', 'README.en.md', 'README.pt-br.md']

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ok  ${name}`) }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

/** npm 产物清单（posix 相对路径，不含 package/ 前缀）。 */
function packList() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const out = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32', // .cmd 不能直接 spawn（Node ≥20 EINVAL）
  })
  // --json 只输出一个数组，但 npm 版本差异下偶有前缀噪声：从第一个 '[' 起解析
  const start = out.indexOf('[')
  if (start < 0) throw new Error(`npm pack --json 输出无法识别: ${out.slice(0, 200)}`)
  const [info] = JSON.parse(out.slice(start))
  return new Set(info.files.map((f) => f.path))
}

/** README 里的相对链接（去掉 #锚点 / ?查询串；跳过外链与纯锚点）。 */
function relativeLinks(file) {
  const text = readFileSync(resolve(ROOT, file), 'utf8')
  const links = new Set()
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const raw = m[1]
    if (/^(https?:|mailto:|#)/i.test(raw)) continue
    let target = raw.split('#')[0].split('?')[0]
    if (!target) continue
    try {
      target = decodeURIComponent(target)
    } catch {
      // 非法转义就按原文比对
    }
    links.add(target)
  }
  return links
}

try {
  const packed = packList()
  check('npm pack 产物非空', packed.size > 0, `size=${packed.size}`)
  for (const must of ['CHANGELOG.md', 'docs/配置参考.md', 'docs/configuration-reference.md']) {
    check(`产物含 ${must}`, packed.has(must))
  }

  for (const readme of READMES) {
    const links = relativeLinks(readme)
    check(`${readme} 存在相对链接`, links.size > 0, `size=${links.size}`)
    for (const target of links) {
      const abs = resolve(ROOT, dirname(readme), target)
      // 不变量 1：仓库里真实存在
      check(`${readme} → ${target} 在仓库中存在`, existsSync(abs))
      // 不变量 2：确实随包发布（README 在包根，链接相对包根解析）
      const inPack = packed.has(relative(ROOT, abs).split('\\').join('/'))
      check(`${readme} → ${target} 随包发布`, inPack, inPack ? '' : '不在 npm files 清单里')
    }
  }
} catch (error) {
  failed++
  console.log(`  FAIL  测试装挂失败 — ${error instanceof Error ? error.message : error}`)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
