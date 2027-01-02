/**
 * settings-page 测试：设置页的 i18n 接线（标签与字段文案跟随 DSH 语言设置）。
 *
 * 用 React 桩 + DOM 桩渲染一次真实组件树（createElement 形式，无需 JSX），覆盖：
 * 字段表键完整性、标签随语言重注册、页面文案随语言切换、错误文案本地化；
 * #153 月牙显示开关的字段渲染与「保存成功 → 通知图标管理器重拉」这条热生效链。
 * 运行：node tests/settings-page.mjs
 */
import { build } from 'esbuild'
import { rmSync, writeFileSync } from 'node:fs'

// React 桩：组件只用到 createElement / useCallback / useSyncExternalStore /
// useState（渲染一次即可，不需要调度器）。渲染结果是一个普通对象树，直接断言。
const reactStub = `
export function createElement(type, props, ...children) {
  return { type, props: props ?? {}, children: children.flat() }
}
export function useCallback(fn) { return fn }
export function useState(init) { return [init, () => {}] }
export function useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot() }
export const __stub = true
`

// 单一入口：settings-page 与 i18n 必须在同一 bundle 图里（两个实例的语言状态互不相通）。
const ENTRY = 'tests/_settings-page-entry.ts'
writeFileSync(
  ENTRY,
  [
    "export { applySettingsPage, MemorySettingsSection, MeowSettingsIcon, parseSuppressWindows, serializeSuppressWindows } from '../src/settings-page.ts'",
    "export { createModelCatalogSource } from '../src/client-model-catalog.ts'",
    "export { setUiLocaleForTest, getUiLocale, t } from '../src/i18n/index.js'",
    // #153：与 settings-page 同一个 bundle 图（页面保存后要通知到同一个模块实例的管理器）。
    "export { startDreamIconManager } from '../src/client-dream-icon.ts'",
  ].join('\n'),
  'utf8',
)

let modUrl
try {
  const { outputFiles } = await build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'react-stub',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-stub', namespace: 'stub' }))
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: reactStub, loader: 'js' }))
        },
      },
    ],
  })
  const code = new TextDecoder().decode(outputFiles[0].contents)
  modUrl = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
} finally {
  rmSync(ENTRY, { force: true })
}
const settings = await import(modUrl)

// ── DOM 桩：CSS 注入与 render 期间的 window 访问 ─────────────────────────────
const head = []
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: (el) => head.push(el) },
}
globalThis.window = { setTimeout: () => 1 }

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${detail}`)
  }
}

/** 收集树里的所有字符串：子节点 + 字符串型 props（placeholder/title 等）。 */
function texts(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(texts)
  const props = node.props ?? {}
  const fromProps = Object.entries(props)
    .filter(([key, value]) => key !== 'children' && typeof value === 'string')
    .map(([, value]) => value)
  return [...fromProps, ...texts(props.children), ...texts(node.children ?? [])]
}

/** render 一次当前设置页（scope 桩：writable、有 user 层覆盖值）。 */
function renderPage() {
  const scope = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', value: { enabled: true, hitTopK: 5 }, user: { hitTopK: 5 }, base: {}, writable: true, mode: 'user' }),
    set: async () => {},
    unset: async () => {},
  }
  return settings.MemorySettingsSection({ scope })
}

// ── 1. 注册契约：label 是函数，语言切换触发重注册 ────────────────────────────
// slots.inject 在 slot 可用时同步调用回调（真实外壳语义）→ applySettingsPage 里
// 注册一次；随后 i18n 订阅在挂载时立即回调，会再重注册一次（幂等，文案相同）。
console.log('=== 1. settings.section 注册与语言重注册 ===')
const registrations = []
const ctx = {
  settingsScope: { bind: () => ({ subscribe: () => () => {}, getSnapshot: () => ({}), set: async () => {}, unset: async () => {} }) },
  slots: {
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
    inject: (_slot, cb) => {
      cb()
      return () => {}
    },
  },
}
settings.setUiLocaleForTest('zh')
const dispose = settings.applySettingsPage(ctx)
check('注册了一次 settings.section', registrations.length >= 1 && registrations[0].options.name === 'settings.section', String(registrations.length))
check('注册参数 id/order 正确', registrations[0].options.id === 'meow-memory' && registrations[0].options.order === 35)
check('label 是函数（官方契约：注册者本地化）', typeof registrations[0].options.label === 'function')
check('zh 标签', registrations[0].options.label() === '猫猫记忆', registrations[0].options.label())
check('渲染组件已挂上', typeof registrations[0].component === 'function')
const iconReg = registrations.find((r) => r.options.name === 'settings.section.icon')
check('注册了 settings.section.icon 导航图标', iconReg !== undefined)
check('图标 id 与设置页分区一致', iconReg?.options.id === 'meow-memory')
check('图标组件是猫猫图标', iconReg?.component === settings.MeowSettingsIcon)
check('CSS 只注入一次', head.length === 1)

// 语言切换 → 重新注册（否则外壳永远显示旧语言）。
const afterMount = registrations.length
settings.setUiLocaleForTest('en')
check('切到 en 后重注册', registrations.length === afterMount + 1, String(registrations.length))
check('en 标签', registrations[registrations.length - 1].options.label() === 'Meow memory', registrations[registrations.length - 1].options.label())
settings.setUiLocaleForTest('pt-br')
check('切到 pt-br 后重注册', registrations.length === afterMount + 2, String(registrations.length))
check('pt-br 标签', registrations[registrations.length - 1].options.label() === 'Meow memory', registrations[registrations.length - 1].options.label())

dispose()
const afterDispose = registrations.length
settings.setUiLocaleForTest('en')
check('dispose 后不再重注册', registrations.length === afterDispose, String(registrations.length))

// ── 1.5 #86-①：slot 未声明（inject 未回调）时，语言订阅的同步首调不注册、不抛 ──
// 真实外壳语义：inject 的回调在外壳渲染 settings 页时才调用；挂载时 slot 还没声明，
// onUiLocaleChange 订阅即同步回调——未就绪就注册会抛 "slot settings.section is not
// declared"（每次界面加载刷一条 error）。以 inject 回调作就绪信号：未就绪跳过。
console.log('=== 1.5 #86-① 未就绪不抢注册 / 无图标 slot 不影响设置页 ===')
{
  const regs15 = []
  const injectFns = new Map()
  const ctx15 = {
    settingsScope: { bind: () => ({ subscribe: () => () => {}, getSnapshot: () => ({}), set: async () => {}, unset: async () => {} }) },
    slots: {
      register: (options, component) => {
        regs15.push({ options, component })
        return () => {}
      },
      inject: (slot, cb) => {
        injectFns.set(slot, cb) // 挂载时不调用（slot 未声明），外壳渲染时才调用
        return () => {}
      },
    },
  }
  const dispose15 = settings.applySettingsPage(ctx15)
  check('未就绪时零注册（不再刷 slot 未声明 error）', regs15.length === 0, String(regs15.length))
  settings.setUiLocaleForTest('pt-br') // 未就绪时的语言变化：跳过注册
  check('未就绪时语言变化仍零注册', regs15.length === 0, String(regs15.length))
  injectFns.get('settings.section')() // 外壳渲染 slot → 就绪，补挂注册（此时图标 slot 仍无声明）
  check('就绪后注册一次', regs15.length === 1 && regs15[0].options.name === 'settings.section', String(regs15.length))
  const before15 = regs15.length
  settings.setUiLocaleForTest('en')
  check('就绪后语言变化重注册', regs15.length === before15 + 1, String(regs15.length))
  injectFns.get('settings.section.icon')() // 图标 slot 声明后（新版宿主）补挂猫猫图标
  check('图标 slot 声明后注册猫猫图标', regs15.some((r) => r.options.name === 'settings.section.icon' && r.options.id === 'meow-memory'))
  const afterIcon = regs15.length
  dispose15()
  settings.setUiLocaleForTest('zh')
  check('dispose 后不再注册', regs15.length === afterIcon, String(regs15.length))
}

// ── 2.5 导航图标：与官方 outline 图标同款规格 ───────────────────────────────
console.log('=== 2.5 猫猫导航图标 ===')
{
  const icon = settings.MeowSettingsIcon({ size: 16, active: true })
  check('图标是 svg', icon.type === 'svg')
  check('尺寸跟随宿主传入的 size', icon.props.width === 16 && icon.props.height === 16)
  check('画布 16×16', icon.props.viewBox === '0 0 16 16')
  check('线条规格与官方 outline 一致（fill none / 1.3 描边 / currentColor）',
    icon.props.fill === 'none' && icon.props.stroke === 'currentColor' && icon.props.strokeWidth === 1.3)
  const paths = icon.children.filter((c) => c?.type === 'path')
  check('含猫脸轮廓 + 五官 path', paths.length >= 4, String(paths.length))
  check('所有 path 非缩放描边（同宿主图标）', paths.every((c) => c.props.vectorEffect === 'non-scaling-stroke'))
  check('不写死颜色（currentColor 随主题）', !/#[0-9a-fA-F]{3,8}/.test(JSON.stringify(icon)))
  const big = settings.MeowSettingsIcon({ size: 20, active: false })
  check('其它 size 生效', big.props.width === 20 && big.props.height === 20)
  const def = settings.MeowSettingsIcon({})
  check('缺省 size=16', def.props.width === 16 && def.props.height === 16)
}

// ── 2. 页面文案随语言切换 ───────────────────────────────────────────────────
console.log('=== 2. 页面渲染文案 ===')
settings.setUiLocaleForTest('zh')
let page = texts(renderPage())
check('zh 页面标题', page.includes('猫猫记忆'))
check('zh 分组标题', page.includes('基础') && page.includes('空闲整理（dream）') && page.includes('语言'))
check('zh 字段标签', page.includes('总开关') && page.includes('prompt 与检索语言'))
check('zh 徽章', page.includes('已覆盖') && page.includes('默认'))
check('zh 恢复默认按钮', page.includes('恢复默认'))
check('zh 占位符（字面量原样）', page.includes('.dsh-meow'))
check('zh 占位符（i18n 键翻译）', page.includes('zh / en'))
// 回归防线：promptLang 只选模型文案包，设置页不得宣称内置 pt-br（src/prompts/ 只有 zh + en）。
check('zh 不宣称内置 pt-br 提示包', !page.some((s) => s.includes('内置巴西葡语')))
check('zh 说明界面语言由 DSH 决定', page.some((s) => s.includes('界面语言与它无关')))

settings.setUiLocaleForTest('en')
page = texts(renderPage())
check('en 页面标题', page.includes('Meow memory'))
check('en 分组标题', page.includes('Basics') && page.includes('Idle consolidation (dream)') && page.includes('Language'))
check('en 字段标签', page.includes('Master switch') && page.includes('Prompt and retrieval language'))
check('en 徽章', page.includes('Overridden') && page.includes('Default'))
check('en 恢复默认按钮', page.includes('Restore default'))
check('en 提示不宣称内置 pt-br', !page.some((s) => s.includes('built-in Brazilian Portuguese pack')))
check('en 说明界面语言由 DSH 决定', page.some((s) => s.includes('UI language is unrelated')))

settings.setUiLocaleForTest('pt-br')
page = texts(renderPage())
check('pt-br 页面标题', page.includes('Meow memory'))
check('pt-br 分组标题', page.includes('Básico') && page.includes('Consolidação ociosa (dream)') && page.includes('Idioma'))
check('pt-br 字段标签', page.includes('Chave geral') && page.includes('Idioma dos prompts e da busca'))
check('pt-br 徽章', page.includes('Alterado') && page.includes('Padrão'))
check('pt-br 恢复默认按钮', page.includes('Restaurar padrão'))
check('pt-br 占位符', page.includes('ex.: zai-coding-cn/glm-5.3-flash'))
check('pt-br 提示不宣称内置 pt-br', !page.some((s) => s.includes('pacote português do Brasil embutido')))
check('pt-br 说明界面语言由 DSH 决定', page.some((s) => s.includes('idioma da interface não tem relação')))

// ── 2.6 标题下第一行：GitHub 星星链接 ───────────────────────────────────────
console.log('=== 2.6 标题下第一行 GitHub 星星链接 ===')
{
  settings.setUiLocaleForTest('zh')
  const tree = renderPage()
  const kids = (tree.children ?? []).filter((c) => c !== null && c !== undefined && c !== false)
  const titleIndex = kids.findIndex((c) => c.type === 'h2')
  const starLink = kids[titleIndex + 1]
  check('标题下第一行就是链接（a 元素）', titleIndex >= 0 && starLink?.type === 'a', String(titleIndex))
  check('链接指向仓库地址', starLink?.props?.href === 'https://github.com/Phant0Meow/dsh-meow-memory', String(starLink?.props?.href))
  check('新窗口打开（桌面端交给系统默认浏览器）', starLink?.props?.target === '_blank' && starLink?.props?.rel === 'noopener noreferrer')
  check('链接文案逐字一致', (starLink?.children ?? []).join('') === '如果用着顺手，Github给个小星星嘛，喵呜～', (starLink?.children ?? []).join(''))
  settings.setUiLocaleForTest('en')
  const enLink = (renderPage().children ?? []).find((c) => c?.type === 'a')
  check('en 链接已翻译', (enLink?.children ?? []).join('') === 'If it works nicely for you, drop a little star on GitHub, meow~', (enLink?.children ?? []).join(''))
  settings.setUiLocaleForTest('pt-br')
  const ptLink = (renderPage().children ?? []).find((c) => c?.type === 'a')
  check('pt-br 链接已翻译', (ptLink?.children ?? []).join('') === 'Se estiver funcionando bem para você, deixa uma estrelinha no GitHub, miau~', (ptLink?.children ?? []).join(''))
  settings.setUiLocaleForTest('zh')
}

// ── 3. 峰时解析错误文案本地化 ───────────────────────────────────────────────
console.log('=== 3. 峰时解析错误文案 ===')
settings.setUiLocaleForTest('zh')
check('zh 格式错误', settings.parseSuppressWindows('abc').error === '时段格式应为 "HH:MM-HH:MM"，收到 "abc"')
check('zh 空段错误', settings.parseSuppressWindows(',').error === '至少一个时段')
settings.setUiLocaleForTest('en')
check('en 格式错误', settings.parseSuppressWindows('abc').error === 'A window must look like "HH:MM-HH:MM"; got "abc"')
check('en 空段错误', settings.parseSuppressWindows(',').error === 'At least one window is required')
settings.setUiLocaleForTest('pt-br')
check('pt-br 格式错误', settings.parseSuppressWindows('abc').error === 'O intervalo deve ter o formato "HH:MM-HH:MM"; recebido "abc"')
check('解析成功路径不变', JSON.stringify(settings.parseSuppressWindows('09:00-12:00, 14:00-18:00').value) === JSON.stringify([{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]))
check('序列化不变', settings.serializeSuppressWindows([{ start: '09:00', end: '12:00' }]) === '09:00-12:00')

// ── 4. 双版本挂载：0.1.6 settingsScope 腿 / 0.1.7 configForms 腿 ────────────
// 0.1.7 移除客户端 settingsScope，改用设置域 configForms：get(entryId) 的共享
// 表单与组件吃的 scope 形状同构（getSnapshot/subscribe/单层键 set/unset）。
// 本节锁死：软取分腿、configForms 就绪前轮询等待、双缺安全降级、dispose 清理。
console.log('=== 4. 双版本挂载（settingsScope / configForms）===')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 有上限地等条件成立，返回最终是否成立。等真实定时器不能靠固定 sleep：Windows 上 setInterval(5)
 *  实际按系统时钟节拍走（一跳 15ms 上下），机器忙时更慢，固定等 60ms 会偶发误报。 */
const waitFor = async (pred, timeoutMs = 3000, stepMs = 10) => {
  const deadline = Date.now() + timeoutMs
  while (!pred() && Date.now() < deadline) await sleep(stepMs)
  return pred()
}

/** slots 服务桩：记录每次 register 的 {options, component}，inject 同步回调（真实外壳语义）。 */
function makeSlots() {
  const registrations = []
  return {
    registrations,
    slots: {
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
      inject: (_slot, cb) => {
        cb()
        return () => {}
      },
    },
  }
}

/** ctx.get 形态的宿主桩（真实宿主两版都有 ctx.get；返回 undefined=服务缺席）。 */
function ctxWithGet(services, slots) {
  return { get: (name) => services[name], slots }
}

/** configForms.get 产出的共享表单桩：0.1.7 ConfigForm 的形状（含 mode/revision）。 */
function makeFormStub() {
  return {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', value: { enabled: true }, base: {}, user: {}, writable: true, revision: 3, mode: 'host' }),
    set: async () => true,
    unset: async () => true,
  }
}

// 4.1 0.1.6 腿（ctx.get 软取路线）：bind 的命名空间结果原样当 scope。
{
  const bound = { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', value: {}, base: {}, user: {}, writable: true, mode: 'user' }), set: async () => {}, unset: async () => {} }
  const bindArgs = []
  const { registrations, slots } = makeSlots()
  const ctx = ctxWithGet({ settingsScope: { bind: (args) => { bindArgs.push(args); return bound } } }, slots)
  const disposeLeg = settings.applySettingsPage(ctx)
  const sectionReg = registrations.find((r) => r.options.name === 'settings.section')
  check('0.1.6 腿（ctx.get）注册了设置页', sectionReg !== undefined)
  check('0.1.6 腿绑定 meow-memory 命名空间', bindArgs.length >= 1 && bindArgs[0].namespace === 'meow-memory', JSON.stringify(bindArgs))
  check('0.1.6 腿 scope=bind 结果', sectionReg?.options.inject().scope === bound)
  check('0.1.6 腿注册了猫猫导航图标', registrations.some((r) => r.options.name === 'settings.section.icon' && r.options.id === 'meow-memory'))
  disposeLeg()
}

// 4.2 0.1.7 腿（configForms 就绪）：get(entryId) 表单直接当 scope，组件可渲染。
{
  const form = makeFormStub()
  const getCalls = []
  const { registrations, slots } = makeSlots()
  const ctx = ctxWithGet({ configForms: { get: (id) => { getCalls.push(id); return form } } }, slots)
  const disposeLeg = settings.applySettingsPage(ctx)
  const sectionReg = registrations.find((r) => r.options.name === 'settings.section')
  check('0.1.7 腿注册了设置页', sectionReg !== undefined)
  check('0.1.7 腿以命名空间取表单', getCalls.includes('meow-memory'), JSON.stringify(getCalls))
  check('0.1.7 腿 scope=configForms 表单', sectionReg?.options.inject().scope === form)
  check('0.1.7 腿注册了猫猫导航图标', registrations.some((r) => r.options.name === 'settings.section.icon' && r.options.id === 'meow-memory'))
  const page = texts(settings.MemorySettingsSection({ scope: form }))
  check('0.1.7 形状快照可渲染（标题在场）', page.includes('Meow memory') || page.includes('猫猫记忆'))
  disposeLeg()
  const afterDispose = registrations.length
  settings.setUiLocaleForTest('zh')
  check('0.1.7 腿 dispose 后不再重注册', registrations.length === afterDispose, String(registrations.length))
}

// 4.3 双缺（异常宿主）：不注册、轮询自行放弃、dispose 安全。
{
  const { registrations, slots } = makeSlots()
  const ctx = ctxWithGet({}, slots)
  const disposeLeg = settings.applySettingsPage(ctx, { pollMs: 5, maxPollAttempts: 2 })
  check('双缺不注册设置页', registrations.length === 0, String(registrations.length))
  await sleep(40)
  check('双缺轮询放弃后仍不注册', registrations.length === 0, String(registrations.length))
  disposeLeg()
}

// 4.4 0.1.7 腿（configForms 迟到）：提供方晚于插件 apply 就绪，轮询等到即挂页。
{
  const form = makeFormStub()
  let calls = 0
  const { registrations, slots } = makeSlots()
  const ctx = ctxWithGet({ get configForms() { calls += 1; return calls > 3 ? { get: () => form } : undefined } }, slots)
  const disposeLeg = settings.applySettingsPage(ctx, { pollMs: 5, maxPollAttempts: 200 })
  check('configForms 缺席期间不注册', registrations.length === 0, String(registrations.length))
  await waitFor(() => registrations.length > 0)
  check('configForms 就绪后轮询挂页', registrations.some((r) => r.options.name === 'settings.section' && r.options.inject().scope === form), String(registrations.length))
  disposeLeg()
  const afterDispose = registrations.length
  await sleep(20)
  check('0.1.7 腿迟到挂页 dispose 后稳定', registrations.length === afterDispose, String(registrations.length))
}


// ── 5. 全局目录控件（homeDir）：预设 radio + 实际路径显示 + 自定义输入 ──────────
// 收集树里的 radio（type/checked），按渲染序=default/dsh-storage/plugin-root/custom。
function collectRadios(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  const props = node.props ?? {}
  if (props.type === 'radio') out.push(props)
  for (const c of [].concat(props.children ?? [], node.children ?? [])) collectRadios(c, out)
  return out
}
function collectTextInputs(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  const props = node.props ?? {}
  if (props.type === 'text') out.push(props)
  for (const c of [].concat(props.children ?? [], node.children ?? [])) collectTextInputs(c, out)
  return out
}

function renderWithHomeDir(snapshotValue, base) {
  const scope = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', value: snapshotValue, user: snapshotValue, base, writable: true, mode: 'user' }),
    set: async () => {},
    unset: async () => {},
  }
  return settings.MemorySettingsSection({ scope })
}

const PRESETS_BASE = {
  homeDirPresets: {
    default: String.raw`C:\Users\meow\.dsh-meow`,
    'dsh-storage': String.raw`C:\dsh\storages\meow-memory`,
    'plugin-root': String.raw`C:\plugins\meow-memory\storage`,
  },
}

console.log('=== 5. 全局目录控件 ===')
settings.setUiLocaleForTest('zh')
{
  // 缺省值：default radio 选中，三个预设显示实际路径
  const tree = renderWithHomeDir({ enabled: true }, PRESETS_BASE)
  const page = texts(tree)
  const radios = collectRadios(tree)
  check('homeDir: 渲染四个 radio', radios.length === 4, String(radios.length))
  check('homeDir: 缺省=default 选中', radios[0] !== undefined && radios[0].checked === true && radios.slice(1).every((r) => !r.checked))
  check('homeDir: 三预设显示实际落点', page.some((s) => s.includes(String.raw`C:\dsh\storages\meow-memory`)) && page.some((s) => s.includes(String.raw`C:\plugins\meow-memory\storage`)))
  check('homeDir: 自定义选项存在', page.includes('自定义路径'))
  check('homeDir: hint 带多实例提醒', page.some((s) => s.includes('多个 dsh 实例')))
  // 布局结构：每个预设的实际路径是独立次行节点（等宽小字类），不是挤在名称行里
  const pathNodes = (function collectPaths(n, out = []) {
    if (n === null || n === undefined || typeof n !== 'object') return out
    const p = n.props ?? {}
    if (p.className === 'meowmm_set_homedir_path') out.push(p)
    for (const c of [].concat(p.children ?? [], n.children ?? [])) collectPaths(c, out)
    return out
  })(tree)
  check('homeDir: 三条路径各自独立次行节点', pathNodes.length === 3, String(pathNodes.length))

  // 预设标记值：对应 radio 选中
  const tree2 = renderWithHomeDir({ enabled: true, homeDir: 'dsh-storage' }, PRESETS_BASE)
  texts(tree2)
  const radios2 = collectRadios(tree2)
  check('homeDir: 预设标记选中对应 radio', radios2[1] !== undefined && radios2[1].checked === true && !radios2[0].checked && !radios2[3].checked)

  // 自定义绝对路径：custom radio 选中 + 输入框回填路径值
  const tree3 = renderWithHomeDir({ enabled: true, homeDir: String.raw`D:\data\meow` }, PRESETS_BASE)
  texts(tree3)
  const radios3 = collectRadios(tree3)
  const textInputs = collectTextInputs(tree3)
  check('homeDir: 自定义值选中 custom radio', radios3[3] !== undefined && radios3[3].checked === true && radios3.slice(0, 3).every((r) => !r.checked))
  check('homeDir: 自定义路径回填输入框', textInputs.some((p) => p.value === String.raw`D:\data\meow`))

  // 只读镜像横幅：mode='memory'（非 loopback 连接）时页面顶部亮牌——写入会被客户端丢弃
  const treeMem = renderWithHomeDir({ enabled: true }, PRESETS_BASE)
  const pageMem = texts({ ...treeMem })
  check('mirror: host 模式无横幅', !pageMem.some((s) => s.includes('只读镜像')))
  function withMode(baseTree, mode) { return null }
  const memScope = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', value: { enabled: true }, user: { enabled: true }, base: {}, writable: true, mode: 'memory' }),
    set: async () => {},
    unset: async () => {},
  }
  const pageMem2 = texts(settings.MemorySettingsSection({ scope: memScope }))
  check('mirror: memory 模式亮只读横幅', pageMem2.some((s) => s.includes('只读镜像')))
}

console.log('=== 6. #132 徽标比较：未设置(空串默认)≠已覆盖 ===')
settings.setUiLocaleForTest('zh')
{
  // 渲染辅助：snapshot 按 issue 诊断实况（resolved 视图 effort 被归一化吃掉、model 保留 ""）
  const render1342 = (value, user) => settings.MemorySettingsSection({
    scope: {
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', value, user, base: {}, writable: true, mode: 'user' }),
      set: async () => {},
      unset: async () => {},
    },
  })
  const collectClass = (node, cls, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    const p = node.props ?? {}
    if (typeof p.className === 'string' && p.className.includes(cls)) out.push(node)
    for (const c of [].concat(p.children ?? [], node.children ?? [])) collectClass(c, cls, out)
    return out
  }
  const badgeText = (b) => [].concat(b.children ?? []).join('')
  // 未设置（value.delegate = {model:""}、effort 键不存在）：model/effort 都应显示「默认」，
  // 且整页无「已覆盖」（resolved 视图缺字段一律按默认值参与比较）
  const treeU = render1342({ enabled: true, delegate: { model: '' } }, { delegate: { model: '' } })
  const badgesU = collectClass(treeU, 'meowmm_set_badge')
  check('#132 未设置时 model/effort 徽标=默认', badgesU.filter((b) => badgeText(b) === '默认').length >= 3, `badges=${JSON.stringify(badgesU.map(badgeText))}`)
  check('#132 未设置时整页无「已覆盖」', !badgesU.some((b) => badgeText(b) === '已覆盖'), `badges=${JSON.stringify(badgesU.map(badgeText))}`)
  // 已设置 effort='high'：徽标=已覆盖 + 恢复默认按钮出现
  const treeO = render1342({ enabled: true, delegate: { model: '', effort: 'high' } }, { delegate: { model: '', effort: 'high' } })
  const badgesOv = collectClass(treeO, 'meowmm_set_badge')
  check('#132 effort=high 显示已覆盖', badgesOv.some((b) => badgeText(b) === '已覆盖'), `badges=${JSON.stringify(badgesOv.map(badgeText))}`)
  const resetBtns = collectClass(treeO, 'meowmm_set_reset')
  check('#132 已覆盖时恢复默认按钮出现', resetBtns.length >= 1, String(resetBtns.length))
}

console.log('=== 7. 月牙显示开关（#153）：字段渲染 + 保存即热生效 ===')
settings.setUiLocaleForTest('zh')
/** 渲染辅助：value / user 按 snapshot 原样给（mode 可指定，默认可写的 host 模式）。 */
const render153 = (value, user = {}, mode = 'user') => settings.MemorySettingsSection({
  scope: { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', value, user, base: {}, writable: true, mode }), set: async () => {}, unset: async () => {} },
})
/** 收集树里满足谓词的节点（createElement 桩的树：props.children + children 都要下）。 */
function collect153(node, pred, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const n of node) collect153(n, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  collect153(node.props?.children ?? [], pred, out)
  collect153(node.children ?? [], pred, out)
  return out
}
/** showIcons 那一行（key=showIcons 的 meowmm_set_row）与其中的 checkbox。 */
const row153 = (tree) => collect153(tree, (n) => n.type === 'div' && n.props?.key === 'showIcons' && n.props?.className === 'meowmm_set_row')[0]
const box153 = (tree) => collect153(row153(tree), (n) => n.type === 'input' && n.props?.type === 'checkbox')[0]

// 7.1 字段渲染：在 dream 分组卡片里、三语文案、勾选态与徽标跟随已保存值。
{
  const on = render153({ enabled: true, dream: { enabled: true, showIcons: true } })
  const dreamCard = collect153(on, (n) => n.type === 'div' && n.props?.className === 'meowmm_set_card' && texts(n).includes('空闲整理（dream）'))[0]
  check('#153 开关行在 dream 分组卡片里、默认勾选', !!dreamCard && collect153(dreamCard, (n) => n === row153(on)).length === 1 && box153(on)?.props.checked === true)
  const textsOn = texts(row153(on))
  check('#153 zh 文案：标签 + 说明（关=只留整理中、保存即生效）', textsOn.includes('会话列表显示月牙图标') && textsOn.some((s) => s.includes('隐藏已整理和已跳过')) && textsOn.some((s) => s.includes('保存后立即生效')))
  check('#153 出厂值显示「默认」徽标、无恢复默认按钮', textsOn.includes('默认') && !textsOn.includes('已覆盖') && collect153(row153(on), (n) => n.type === 'button').length === 0)

  const off = render153({ enabled: true, dream: { enabled: true, showIcons: false } }, { dream: { showIcons: false } })
  check('#153 关着：复选框不勾、徽标「已覆盖」、出现恢复默认按钮', box153(off)?.props.checked === false && texts(row153(off)).includes('已覆盖') && collect153(row153(off), (n) => n.type === 'button').length === 1)

  settings.setUiLocaleForTest('en')
  const textsEn = texts(row153(render153({ enabled: true, dream: { showIcons: true } })))
  check('#153 en 文案', textsEn.includes('Show moon icons in the session list') && textsEn.some((s) => s.includes('takes effect on save')))
  settings.setUiLocaleForTest('pt-br')
  const textsPt = texts(row153(render153({ enabled: true, dream: { showIcons: true } })))
  check('#153 pt-br 文案', textsPt.includes('Mostrar ícones de lua na lista de sessões') && textsPt.some((s) => s.includes('aplica ao salvar')))
  settings.setUiLocaleForTest('zh')
}

// 7.2 热生效链：勾选 → 写入 dream.showIcons → 保存成功 → 通知图标管理器重拉快照 → 月牙增减。
// 真机上点不了设置页，这条链只能在这里验证；图标管理器用与 client-dream-icon 测试同款的 DOM 桩。
{
  const dot = { attrs: {}, remove() {} } // 槽位里 dsh 自己的状态点（React 所有）
  const isIcon = (c) => ['data-meow-dreamed', 'data-meow-dreaming', 'data-meow-skip-dream'].some((a) => c.attrs?.[a] === 'true')
  const slot = {
    children: [dot],
    get firstChild() { return this.children[0] ?? null },
    querySelector(sel) { return this.children.find((c) => isIcon(c) && ['data-meow-dreamed', 'data-meow-dreaming', 'data-meow-skip-dream'].some((a) => sel.includes(a))) ?? null },
    insertBefore(node, ref) {
      const at = ref === null ? this.children.length : this.children.indexOf(ref)
      node._container = slot
      node.remove = () => { slot.children = slot.children.filter((c) => c !== node) }
      this.children.splice(at < 0 ? this.children.length : at, 0, node)
    },
  }
  const row = {
    firstChild: null, children: [], slot, parentElement: null,
    __reactFiber$zz: { key: 'sess-1', return: null },
    querySelector: (sel) => (sel === '[class$="_slot"]' ? slot : slot.querySelector(sel)),
  }
  const hasMoon = () => slot.children.length === 2
  // 「服务端」：设置写入落到 server，快照路由从 server 读——对应 host 侧每次请求现解析。
  const server = { showIcons: true }
  const fetches = []
  globalThis.fetch = async (url) => {
    fetches.push(url)
    const body = url === '/meow-memory/dreamed-sessions'
      ? { sessionIds: ['sess-1'], dreamingIds: [], showIcons: server.showIcons }
      : url === '/meow-memory/skip-dreams' ? { sessionIds: [] } : null
    return { ok: body !== null, json: async () => body }
  }
  globalThis.document = {
    visibilityState: 'visible',
    createElement: () => ({
      attrs: {}, dataset: {}, innerHTML: '', textContent: '',
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] ?? null },
      remove() { if (this._container) this._container.children = this._container.children.filter((c) => c !== this) },
    }),
    head: { appendChild: () => {} },
    body: {},
    querySelectorAll: (sel) => (sel.includes('_sessionRow') ? [row] : slot.children.filter((c) => c !== dot)),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.MutationObserver = class { observe() {} disconnect() {} }
  globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id), setInterval: () => 1, clearInterval: () => {} }
  /** 可写 scope 桩：set 落到 user 层并同步到「服务端」；rejectWrites=写入抛错，dropWrites=静默未落地。 */
  const makeScope = ({ user: user0 = {}, mode = 'host', rejectWrites = false, dropWrites = false } = {}) => {
    let user = structuredClone(user0)
    return {
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', value: { enabled: true, dream: { enabled: true, showIcons: user.dream?.showIcons ?? true } }, user, base: {}, writable: true, mode }),
      set: async (key, value) => {
        if (rejectWrites) throw new Error('rejected by host')
        if (!dropWrites) {
          user = { ...user, [key]: value }
          if (key === 'dream' && typeof value.showIcons === 'boolean') server.showIcons = value.showIcons
        }
        return true
      },
      unset: async () => true,
    }
  }
  const snapFetches = () => fetches.filter((u) => u === '/meow-memory/dreamed-sessions').length

  const disposeIcons = settings.startDreamIconManager()
  await sleep(10)
  check('hot: 管理器挂载后画了已整理月牙（默认显示），状态点保留', hasMoon() && slot.children[1] === dot)

  const scope = makeScope()
  const page = settings.MemorySettingsSection({ scope })
  let before = snapFetches()
  await box153(page).props.onChange({ target: { checked: false } })
  await sleep(10)
  check('hot: 取消勾选 → 只写 dream.showIcons=false（不带出别的子键）', JSON.stringify(scope.getSnapshot().user.dream) === JSON.stringify({ showIcons: false }))
  check('hot: 保存成功后图标管理器重拉了快照', snapFetches() === before + 1)
  check('hot: 月牙随之消失，状态点不动', !hasMoon() && slot.children[0] === dot)

  const page2 = settings.MemorySettingsSection({ scope })
  check('hot: 关着时重新渲染，复选框反映已保存值', box153(page2)?.props.checked === false)
  before = snapFetches()
  await box153(page2).props.onChange({ target: { checked: true } })
  await sleep(10)
  check('hot: 重新勾选 → 重拉、月牙回来', snapFetches() === before + 1 && hasMoon())

  // 改别的字段不触发重拉（只登记了 showIcons 一个例外）。
  const rowEnabled = collect153(page2, (n) => n.type === 'div' && n.props?.className === 'meowmm_set_row' && texts(n).includes('空闲整理开关'))[0]
  const boxEnabled = collect153(rowEnabled, (n) => n.type === 'input' && n.props?.type === 'checkbox')[0]
  before = fetches.length
  await boxEnabled.props.onChange({ target: { checked: false } })
  await sleep(10)
  check('hot: 改别的字段（dream.enabled）不触发图标重拉', fetches.length === before && hasMoon())

  // 恢复默认（关着时才有按钮）：写回出厂值 true，同样重拉。
  disposeIcons()
  server.showIcons = false
  const disposeOff = settings.startDreamIconManager()
  await sleep(10)
  check('hot: 关着时启动不画常驻月牙', !hasMoon())
  const scopeReset = makeScope({ user: { dream: { showIcons: false } } })
  const pageReset = settings.MemorySettingsSection({ scope: scopeReset })
  const resetBtn = collect153(row153(pageReset), (n) => n.type === 'button')[0]
  before = snapFetches()
  await resetBtn.props.onClick()
  await sleep(10)
  check('hot: 恢复默认 → 写回 true、重拉、月牙回来', scopeReset.getSnapshot().user.dream?.showIcons === true && snapFetches() === before + 1 && hasMoon())

  // 保存没成（写入抛错 / 静默未落地 / 只读镜像）：不重拉，图标保持现状。
  const pageRejected = settings.MemorySettingsSection({ scope: makeScope({ rejectWrites: true }) })
  before = snapFetches()
  await box153(pageRejected).props.onChange({ target: { checked: false } })
  await sleep(10)
  check('hot: 写入抛错 → 不重拉', snapFetches() === before && hasMoon())
  const pageDropped = settings.MemorySettingsSection({ scope: makeScope({ dropWrites: true }) })
  before = snapFetches()
  await box153(pageDropped).props.onChange({ target: { checked: false } })
  await sleep(10)
  check('hot: 写入静默未落地 → 不重拉', snapFetches() === before && hasMoon())
  const pageMirror = settings.MemorySettingsSection({ scope: makeScope({ mode: 'memory' }) })
  before = snapFetches()
  await box153(pageMirror).props.onChange({ target: { checked: false } })
  await sleep(10)
  check('hot: 只读镜像连接 → 不重拉', snapFetches() === before && hasMoon())
  disposeOff()
}

// ── 8. 响应式布局：窄屏（手机 / 窄窗口）下字段行不把标签挤成竖排 ─────────────
console.log('=== 8. 设置页响应式布局（窄屏） ===')
{
  const css = head[0].textContent
  const inputRule = /\.meowmm_set_input\{([^}]*)\}/.exec(css)?.[1] ?? ''
  const rowRule = /\.meowmm_set_row\{([^}]*)\}/.exec(css)?.[1] ?? ''
  const cardRule = /\.meowmm_set_card\{([^}]*)\}/.exec(css)?.[1] ?? ''
  check('卡片是宽度查询容器', cardRule.includes('container-type:inline-size'))
  check('字段行允许换行（不依赖容器查询也能排布）', rowRule.includes('flex-wrap:wrap'))
  check('输入框 box-sizing + max-width 不溢出卡片',
    inputRule.includes('box-sizing:border-box') && inputRule.includes('max-width:100%'))
  const at = css.indexOf('@container (max-width:460px)')
  check('窄屏容器查询规则存在', at >= 0)
  const narrow = at >= 0 ? css.slice(at) : ''
  check('窄屏字段行改上下排布', /\.meowmm_set_row\{[^}]*flex-direction:column/.test(narrow))
  check('窄屏输入框随剩余宽度伸缩', /\.meowmm_set_ctrl \.meowmm_set_input\{[^}]*flex:1 1 140px/.test(narrow))
  check('窄屏峰时输入框有较宽基准宽', /\.meowmm_set_ctrl \.meowmm_set_input_time\{[^}]*flex-basis:180px/.test(narrow))
  check('全局目录不再强制 300px 最小宽', !css.includes('min-width:300px'))
  check('全局目录自定义输入框限宽', /\.meowmm_set_homedir_input\{[^}]*max-width:calc\(100% - 27px\)/.test(css))
  check('窄屏下全局目录输入框铺满', /\.meowmm_set_homedir_input\{[^}]*max-width:100%/.test(narrow))
  check('徽标与恢复默认不折行', /\.meowmm_set_badge\{[^}]*white-space:nowrap/.test(css) && /\.meowmm_set_reset\{[^}]*white-space:nowrap/.test(css))
  check('标签行允许徽标 / 恢复默认换行', /\.meowmm_set_labelrow\{[^}]*flex-wrap:wrap/.test(css))
  // 原生 <select> 弹层配色：底色跟 color-scheme 走、文字跟继承色走，Chromium 不保证对比度——
  // 深色主题下不显式声明 dark 就是白底浅字，整列模型只有高亮行看得见（2027-01-02 真机截图）。
  // 根元素的 color-scheme 只在页面启动时写一次、应用内切主题不更新，所以默认值不能靠继承。
  // （取第一条 .meowmm_set_select{…} 即主规则；后面的 color-scheme 规则与容器查询里的同名规则单独断言。）
  const selectRule = /\.meowmm_set_select\{([^}]*)\}/.exec(css)?.[1] ?? ''
  check('下拉文字继承页面文字色', selectRule.includes('color:inherit'))
  check('下拉弹层默认浅色（不依赖根元素启动时写入的 color-scheme）', /\.meowmm_set_select\{color-scheme:light\}/.test(css))
  check('深色主题下按宿主标记切到深色弹层', /body\[data-ds-dark-theme\] \.meowmm_set_select\{color-scheme:dark\}/.test(css))
}

console.log('=== 9. 整理任务模型 / 思考档位：模型目录下拉 ===')
settings.setUiLocaleForTest('zh')
// 第 7 节把 document 换成了只服务图标管理器的桩；applySettingsPage 的 CSS 注入还要 querySelector。
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: () => {} },
}
{
  const catalogValue = {
    default: { provider: 'prov-a', model: 'model-1' },
    groups: [
      {
        id: 'prov-a',
        name: 'Provider A',
        models: [
          { id: 'model-1', name: 'Model One', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
          { id: 'model-2', name: 'model-2' },
        ],
      },
      {
        id: 'prov-b',
        name: 'Provider B',
        models: [
          { id: 'vision', name: 'Vision', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'on', name: 'On' }] } },
        ],
      },
    ],
  }
  const readyCatalog = { status: 'ready', value: catalogValue, error: null }

  /** 渲染带目录的设置页，并记录 scope.set 的写入（同步更新 user 层，apply 的落地判定才能通过）。 */
  const renderDropdown = (delegate, modelCatalog = readyCatalog) => {
    let user = { delegate: { ...delegate } }
    const writes = []
    const scope = {
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', value: { enabled: true, delegate: { ...delegate } }, user, base: {}, writable: true, mode: 'user' }),
      set: async (key, value) => {
        writes.push([key, structuredClone(value)])
        user = { ...user, [key]: value }
        return true
      },
      unset: async () => true,
    }
    const tree = settings.MemorySettingsSection({ scope, modelCatalog })
    return { tree, writes }
  }
  const rowOf = (tree, label) => collect153(tree, (n) => n.type === 'div' && n.props?.className === 'meowmm_set_row' && texts(n).includes(label))[0]
  const selectOf = (tree, label) => collect153(rowOf(tree, label), (n) => n.type === 'select')[0]
  const optionsOf = (select) => collect153(select, (n) => n.type === 'option')
  const valuesOf = (select) => optionsOf(select).map((option) => option.props.value)
  // option 的可见文案只在 children 里（texts 会把 key/value 等字符串 props 也算进去）。
  const optionLabel = (option) => [].concat(option.children ?? []).map((c) => (typeof c === 'string' ? c : '')).join('')

  // 8.1 模型框：原生 select，按 provider 分组，value = provider/model。
  const base = renderDropdown({ model: '', effort: '' })
  const modelSelect = selectOf(base.tree, '反思/梦境换模型')
  check('模型框渲染为 select', modelSelect !== undefined && modelSelect.type === 'select')
  check('模型选项 = 跟随主会话 + 目录里全部 provider/model',
    JSON.stringify(valuesOf(modelSelect)) === JSON.stringify(['', 'prov-a/model-1', 'prov-a/model-2', 'prov-b/vision']),
    JSON.stringify(valuesOf(modelSelect)))
  check('模型选项显式跟随主会话文案', optionLabel(optionsOf(modelSelect)[0]) === '跟随主会话（默认）', optionLabel(optionsOf(modelSelect)[0]))
  const modelGroups = collect153(modelSelect, (n) => n.type === 'optgroup')
  check('模型选项按 provider 分组（optgroup label）', modelGroups.length === 2 && modelGroups[0].props.label === 'Provider A' && modelGroups[1].props.label === 'Provider B')
  check('模型名不同于 id 时带 id 便于对齐配置值', optionLabel(optionsOf(modelSelect)[1]) === 'Model One (model-1)', optionLabel(optionsOf(modelSelect)[1]))
  check('留空时选中默认跟随主会话', modelSelect.props.value === '')

  // 8.2 思考档位框：供应商默认思考档位 + inherit + 目录 default 模型声明的 efforts。
  const effortSelect = selectOf(base.tree, '换用模型的思考档位')
  check('思考档位框渲染为 select', effortSelect !== undefined && effortSelect.type === 'select')
  check('留空 delegate.model 时用目录 default 模型列档位',
    JSON.stringify(valuesOf(effortSelect)) === JSON.stringify(['', 'inherit', 'low', 'medium', 'high']),
    JSON.stringify(valuesOf(effortSelect)))
  check('档位文案：供应商默认思考档位 + 沿用主会话',
    optionLabel(optionsOf(effortSelect)[0]) === '供应商默认思考档位' && optionLabel(optionsOf(effortSelect)[1]) === '沿用主会话档位（inherit）',
    JSON.stringify(optionsOf(effortSelect).slice(0, 2).map(optionLabel)))

  // 8.3 档位随所选 delegate 模型变化；模型不声明档位时只留默认/inherit，旧显式值保留为禁用项。
  const visionTree = renderDropdown({ model: 'prov-b/vision', effort: '' }).tree
  const visionEffort = selectOf(visionTree, '换用模型的思考档位')
  check('选 prov-b/vision → 档位来自该模型（off/on）',
    JSON.stringify(valuesOf(visionEffort)) === JSON.stringify(['', 'inherit', 'off', 'on']),
    JSON.stringify(valuesOf(visionEffort)))
  const plainTree = renderDropdown({ model: 'prov-a/model-2', effort: 'high' }).tree
  const plainEffort = selectOf(plainTree, '换用模型的思考档位')
  const plainOptions = optionsOf(plainEffort)
  check('选无 reasoning 的模型 → 只列供应商默认思考档位/inherit + 保留当前显式值',
    JSON.stringify(valuesOf(plainEffort)) === JSON.stringify(['', 'inherit', 'high']),
    JSON.stringify(valuesOf(plainEffort)))
  const invalidEffort = plainOptions.find((option) => option.props.value === 'high')
  check('当前显式档位不被模型声明 → 禁用项 + 标注',
    invalidEffort !== undefined && invalidEffort.props.disabled === true && optionLabel(invalidEffort) === '当前值（模型未声明）：high',
    invalidEffort === undefined ? 'missing' : JSON.stringify({ disabled: invalidEffort.props.disabled, label: optionLabel(invalidEffort) }))

  // 8.4 已保存值不在目录里（旧版裸模型名 / provider 暂不可用）：保留显示为禁用的当前配置项。
  const ghostTree = renderDropdown({ model: 'ghost/x', effort: '' }).tree
  const ghostSelect = selectOf(ghostTree, '反思/梦境换模型')
  const ghostOption = optionsOf(ghostSelect).find((option) => option.props.value === 'ghost/x')
  check('不在目录的已存模型仍选中并保留为禁用项',
    ghostSelect.props.value === 'ghost/x' && ghostOption !== undefined && ghostOption.props.disabled === true
      && optionLabel(ghostOption) === '当前配置（不在模型列表）：ghost/x',
    JSON.stringify({ value: ghostSelect.props.value, option: ghostOption === undefined ? null : { disabled: ghostOption.props.disabled, label: optionLabel(ghostOption) } }))
  const knownTree = renderDropdown({ model: 'prov-a/model-1', effort: '' }).tree
  check('目录内已存模型正常选中', selectOf(knownTree, '反思/梦境换模型').props.value === 'prov-a/model-1')

  // 8.5 选择即保存：模型写 provider/model 且保留 effort；档位写 effort 且保留 model。
  const modelPick = renderDropdown({ model: '', effort: 'low' })
  const modelPickSelect = selectOf(modelPick.tree, '反思/梦境换模型')
  modelPickSelect.props.onChange({ target: { value: 'prov-a/model-1' } })
  await sleep(10)
  check('选模型 → 写 delegate.model=prov-a/model-1（保留 effort=low）',
    JSON.stringify(modelPick.writes) === JSON.stringify([['delegate', { model: 'prov-a/model-1', effort: 'low' }]]),
    JSON.stringify(modelPick.writes))
  const effortPick = renderDropdown({ model: 'prov-a/model-1', effort: '' })
  const effortPickSelect = selectOf(effortPick.tree, '换用模型的思考档位')
  effortPickSelect.props.onChange({ target: { value: 'high' } })
  await sleep(10)
  check('选档位 → 写 delegate.effort=high（保留 model=prov-a/model-1）',
    JSON.stringify(effortPick.writes) === JSON.stringify([['delegate', { model: 'prov-a/model-1', effort: 'high' }]]),
    JSON.stringify(effortPick.writes))
  const clearPick = renderDropdown({ model: 'prov-a/model-1', effort: 'high' })
  selectOf(clearPick.tree, '换用模型的思考档位').props.onChange({ target: { value: '' } })
  await sleep(10)
  check('选回「供应商默认思考档位」→ 写 delegate.effort=""', JSON.stringify(clearPick.writes) === JSON.stringify([['delegate', { model: 'prov-a/model-1', effort: '' }]]), JSON.stringify(clearPick.writes))

  // 8.6 降级：加载中显示禁用占位下拉；目录不可用 / 读取失败 / 空目录回退原文本框。
  const loadingTree = renderDropdown({ model: '', effort: '' }, { status: 'loading', value: null, error: null }).tree
  const loadingModel = selectOf(loadingTree, '反思/梦境换模型')
  check('加载中：禁用的下拉占位（模型列表）', loadingModel !== undefined && loadingModel.props.disabled === true && optionLabel(optionsOf(loadingModel)[0]).includes('正在加载模型列表'))
  const loadingEffort = selectOf(loadingTree, '换用模型的思考档位')
  check('加载中：禁用的下拉占位（思考档位）', loadingEffort !== undefined && loadingEffort.props.disabled === true && optionLabel(optionsOf(loadingEffort)[0]).includes('正在加载思考档位'))
  for (const [name, state] of [
    ['unavailable（旧宿主）', { status: 'unavailable', value: null, error: null }],
    ['error（目录读取失败）', { status: 'error', value: null, error: 'boom' }],
    ['ready 但空目录', { status: 'ready', value: { groups: [] }, error: null }],
  ]) {
    const tree = renderDropdown({ model: 'keep/me', effort: 'high' }, state).tree
    const modelRow = rowOf(tree, '反思/梦境换模型')
    const effortRow = rowOf(tree, '换用模型的思考档位')
    check(`降级文本框：${name}`,
      selectOf(tree, '反思/梦境换模型') === undefined
        && collect153(modelRow, (n) => n.type === 'input' && n.props?.type === 'text').length === 1
        && collect153(effortRow, (n) => n.type === 'input' && n.props?.type === 'text').length === 1)
  }

  // 8.7 createModelCatalogSource：服务晚到 → 订阅后才开始有界轮询，服务一到接上并通知。
  let available = false
  const lateListeners = new Set()
  let lateState = { status: 'idle', value: null, error: null }
  const lateService = {
    catalogState: { getSnapshot: () => lateState, subscribe: (cb) => { lateListeners.add(cb); return () => lateListeners.delete(cb) } },
    readCatalog: async () => {
      lateState = { status: 'ready', value: catalogValue, error: null }
      for (const cb of [...lateListeners]) cb()
      return lateState
    },
  }
  const lateSource = settings.createModelCatalogSource(
    { get: (name) => (name === 'modelDirectories' && available ? lateService : undefined) },
    { retryMs: 5, retryMax: 5 },
  )
  check('晚到：创建时无服务 → unavailable、不轮询', lateSource.getSnapshot().status === 'unavailable')
  let lateNotifications = 0
  const stopLate = lateSource.subscribe(() => { lateNotifications++ })
  available = true
  await sleep(40)
  check('晚到：订阅后轮询到服务 → 挂接并发布 ready', lateSource.getSnapshot().status === 'ready' && lateNotifications > 0 && lateListeners.size === 1)
  lateSource.dispose()
  check('晚到：dispose 取消 catalogState 订阅', lateListeners.size === 0)
  stopLate()

  // 8.8 applySettingsPage 生产接线：软取 modelDirectories，把快照注入设置页；dispose 取消订阅。
  const wiredListeners = new Set()
  let wiredState = { status: 'idle', value: null, error: null }
  let wiredReads = 0
  const wiredService = {
    catalogState: { getSnapshot: () => wiredState, subscribe: (cb) => { wiredListeners.add(cb); return () => wiredListeners.delete(cb) } },
    readCatalog: async () => {
      wiredReads++
      wiredState = { status: 'ready', value: catalogValue, error: null }
      for (const cb of [...wiredListeners]) cb()
      return wiredState
    },
  }
  const wiredScope = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', value: { enabled: true, delegate: { model: '', effort: '' } }, user: {}, base: {}, writable: true, mode: 'user' }),
    set: async () => true,
    unset: async () => true,
  }
  const wiredRegs = []
  const wiredCtx = {
    get: (name) => (name === 'modelDirectories' ? wiredService : name === 'settingsScope' ? { bind: () => wiredScope } : undefined),
    slots: {
      register: (options, component) => { wiredRegs.push({ options, component }); return () => {} },
      inject: (_slot, cb) => { cb(); return () => {} },
    },
  }
  const disposeWired = settings.applySettingsPage(wiredCtx)
  await sleep(0)
  check('接线：applySettingsPage 软取目录服务并订阅/加载', wiredRegs.length >= 1 && wiredListeners.size === 1 && wiredReads >= 1,
    JSON.stringify({ regs: wiredRegs.length, listeners: wiredListeners.size, reads: wiredReads }))
  const wiredProps = wiredRegs[wiredRegs.length - 1].options.inject()
  const wiredElement = wiredRegs[wiredRegs.length - 1].component(wiredProps)
  const wiredTree = wiredElement !== null && wiredElement !== undefined && wiredElement.type === settings.MemorySettingsSection
    ? wiredElement.type(wiredElement.props)
    : wiredElement
  check('接线：注入目录后设置页渲染出模型下拉', selectOf(wiredTree, '反思/梦境换模型')?.type === 'select')
  disposeWired()
  check('接线：dispose 后取消目录订阅', wiredListeners.size === 0)

  // 8.9 旧宿主（没有 modelDirectories、ctx 只有 settingsScope 属性）→ 仍是原文本框。
  const oldRegs = []
  const oldCtx = {
    settingsScope: { bind: () => wiredScope },
    slots: {
      register: (options, component) => { oldRegs.push({ options, component }); return () => {} },
      inject: (_slot, cb) => { cb(); return () => {} },
    },
  }
  const disposeOld = settings.applySettingsPage(oldCtx)
  const oldProps = oldRegs[oldRegs.length - 1].options.inject()
  const oldElement = oldRegs[oldRegs.length - 1].component(oldProps)
  const oldTree = oldElement !== null && oldElement !== undefined && oldElement.type === settings.MemorySettingsSection
    ? oldElement.type(oldElement.props)
    : oldElement
  check('旧宿主无目录服务 → 两框回退原文本框',
    selectOf(oldTree, '反思/梦境换模型') === undefined
      && collect153(rowOf(oldTree, '反思/梦境换模型'), (n) => n.type === 'input' && n.props?.type === 'text').length === 1
      && collect153(rowOf(oldTree, '换用模型的思考档位'), (n) => n.type === 'input' && n.props?.type === 'text').length === 1)
  disposeOld()

  // 8.10 展示分组与官方选择器一致：0.4.x 宿主有 modelDirectories.pickerGroups → 用它（同一排序 + 本地化
  //      分组名，如 deepseek-account →「DeepSeek 账号」）；旧宿主没有 → 本地镜像同一排序，账号分组用插件文案；
  //      同一目录引用稳定（不多触发渲染）；界面语言变化重取分组名；宿主方法抛错退回本地镜像。
  settings.setUiLocaleForTest('zh')
  const pickerValue = {
    default: { provider: 'deepseek-official', model: 'deepseek-chat' },
    groups: [
      { id: 'openrouter2', name: 'openrouter2', models: [{ id: 'minimax-m3', name: 'Minimax M3' }] },
      { id: 'deepseek-official', name: 'DeepSeek API', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
      { id: 'zai-coding-cn', name: 'zai-coding-cn', models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }] },
      { id: 'deepseek-account', name: 'deepseek-account', models: [{ id: 'deepseek-v4.1-flash' }, { id: 'deepseek-v4-pro' }] },
    ],
  }
  const accountNames = { zh: 'DeepSeek 账号', en: 'DeepSeek Account', 'pt-br': 'DeepSeek Conta' }
  const providerOrder = (groups) => groups.map((group) => group.id).join(',')
  const makeHost = (extra = {}) => {
    const listeners = new Set()
    let state = { status: 'idle', value: null, error: null }
    return {
      listeners,
      service: {
        catalogState: { getSnapshot: () => state, subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb) } },
        readCatalog: async () => {
          state = { status: 'ready', value: pickerValue, error: null }
          for (const cb of [...listeners]) cb()
          return state
        },
        ...extra,
      },
      // 模拟目录刷新：同一份 value 再发一次通知
      reemit: () => { for (const cb of [...listeners]) cb() },
    }
  }
  let hostPickerCalls = 0
  const newHost = makeHost({
    pickerGroups: (groups) => {
      hostPickerCalls++
      const priority = (id) => (id === 'deepseek-account' ? 0 : id === 'deepseek-official' ? 1 : 2)
      return groups.toSorted((a, b) => priority(a.id) - priority(b.id))
        .map((group) => (group.id === 'deepseek-account' ? { ...group, name: accountNames[settings.getUiLocale()] } : group))
    },
  })
  const newSource = settings.createModelCatalogSource({ get: (name) => (name === 'modelDirectories' ? newHost.service : undefined) })
  const newSnapshot = newSource.getSnapshot()
  check('新宿主：经 pickerGroups 发布 ready，账号分组排第一并显示本地化名',
    newSnapshot.status === 'ready' && providerOrder(newSnapshot.value.groups) === 'deepseek-account,deepseek-official,openrouter2,zai-coding-cn'
      && newSnapshot.value.groups[0].name === 'DeepSeek 账号',
    JSON.stringify({ status: newSnapshot.status, order: newSnapshot.value === null ? null : providerOrder(newSnapshot.value.groups), first: newSnapshot.value?.groups?.[0]?.name }))
  check('新宿主：非账号分组与模型原样透传', newSnapshot.value.groups[1].name === 'DeepSeek API' && newSnapshot.value.groups[2] === pickerValue.groups[0])
  check('新宿主：挂接 + 语言订阅各 refresh 一次，同一目录只调宿主一次', hostPickerCalls === 1, String(hostPickerCalls))
  newHost.reemit()
  check('新宿主：目录未变时 value 引用稳定', newSource.getSnapshot().value === newSnapshot.value && hostPickerCalls === 1, String(hostPickerCalls))
  const rendered = settings.MemorySettingsSection({
    scope: {
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', value: { enabled: true, delegate: { model: '', effort: '' } }, user: {}, base: {}, writable: true, mode: 'user' }),
      set: async () => true,
      unset: async () => true,
    },
    modelCatalog: newSnapshot,
  })
  const renderedSelect = selectOf(rendered, '反思/梦境换模型')
  const renderedGroups = collect153(renderedSelect, (n) => n.type === 'optgroup')
  check('新宿主：下拉分组顺序与分组名与官方选择器一致',
    renderedGroups.map((group) => group.props.label).join('|') === 'DeepSeek 账号|DeepSeek API|openrouter2|zai-coding-cn',
    renderedGroups.map((group) => group.props.label).join('|'))
  check('新宿主：选项 value 仍为 provider/model（排序不影响路由值）',
    valuesOf(renderedSelect).join(',') === ',deepseek-account/deepseek-v4.1-flash,deepseek-account/deepseek-v4-pro,deepseek-official/deepseek-chat,openrouter2/minimax-m3,zai-coding-cn/glm-5.3-flash',
    valuesOf(renderedSelect).join(','))
  settings.setUiLocaleForTest('en')
  check('新宿主：界面语言切到 en → 重取分组名，顺序不变',
    newSource.getSnapshot().value.groups[0].name === 'DeepSeek Account' && hostPickerCalls === 2
      && providerOrder(newSource.getSnapshot().value.groups) === 'deepseek-account,deepseek-official,openrouter2,zai-coding-cn',
    JSON.stringify({ name: newSource.getSnapshot().value.groups[0].name, calls: hostPickerCalls }))
  settings.setUiLocaleForTest('zh')
  check('新宿主：切回 zh → 分组名跟着回来', newSource.getSnapshot().value.groups[0].name === 'DeepSeek 账号' && hostPickerCalls === 3)
  newSource.dispose()
  settings.setUiLocaleForTest('en')
  check('新宿主：dispose 后不再随语言变化调宿主', hostPickerCalls === 3, String(hostPickerCalls))
  settings.setUiLocaleForTest('zh')
  check('新宿主：dispose 取消 catalogState 订阅', newHost.listeners.size === 0)

  const oldHost = makeHost()
  const oldSource = settings.createModelCatalogSource({ get: (name) => (name === 'modelDirectories' ? oldHost.service : undefined) })
  const oldSnapshot = oldSource.getSnapshot()
  check('旧宿主（无 pickerGroups）：本地镜像官方排序，账号分组用插件文案',
    oldSnapshot.status === 'ready' && providerOrder(oldSnapshot.value.groups) === 'deepseek-account,deepseek-official,openrouter2,zai-coding-cn'
      && oldSnapshot.value.groups[0].name === 'DeepSeek 账号' && oldSnapshot.value.groups[0].models === pickerValue.groups[3].models,
    JSON.stringify({ status: oldSnapshot.status, order: oldSnapshot.value === null ? null : providerOrder(oldSnapshot.value.groups), first: oldSnapshot.value?.groups?.[0]?.name }))
  check('旧宿主：其余分组对象原样透传（只排序，不改名）',
    oldSnapshot.value.groups[1] === pickerValue.groups[1] && oldSnapshot.value.groups[2] === pickerValue.groups[0] && oldSnapshot.value.groups[3] === pickerValue.groups[2])
  check('旧宿主：default 路由等其余字段保留', JSON.stringify(oldSnapshot.value.default) === JSON.stringify(pickerValue.default))
  settings.setUiLocaleForTest('pt-br')
  check('旧宿主：语言切到 pt-br → 账号分组名跟着变', oldSource.getSnapshot().value.groups[0].name === 'Conta DeepSeek',
    oldSource.getSnapshot().value.groups[0].name)
  settings.setUiLocaleForTest('zh')
  check('旧宿主：切回 zh', oldSource.getSnapshot().value.groups[0].name === 'DeepSeek 账号')
  oldSource.dispose()

  const throwingHost = makeHost({ pickerGroups: () => { throw new Error('unexpected shape') } })
  const throwingSource = settings.createModelCatalogSource({ get: (name) => (name === 'modelDirectories' ? throwingHost.service : undefined) })
  const thrownSnapshot = throwingSource.getSnapshot()
  check('宿主 pickerGroups 抛错 → 退回本地镜像，不抛出到设置页',
    thrownSnapshot.status === 'ready' && thrownSnapshot.error === null && providerOrder(thrownSnapshot.value.groups) === 'deepseek-account,deepseek-official,openrouter2,zai-coding-cn')
  throwingSource.dispose()
}

console.log('=== 8. 全局空闲才整理（#170）：字段渲染 + 写入 ===')
settings.setUiLocaleForTest('zh')
{
  /** 可写 scope 桩：set 落到 user 层并记录每次写入。 */
  const makeScope170 = ({ user: user0 = {} } = {}) => {
    let user = structuredClone(user0)
    const sets = []
    return {
      sets,
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', value: { enabled: true, dream: { enabled: true, idleMinutes: 180, requireAllIdle: user.dream?.requireAllIdle ?? false } }, user, base: {}, writable: true, mode: 'user' }),
      set: async (key, value) => { sets.push({ key, value }); user = { ...user, [key]: value }; return true },
      unset: async () => true,
    }
  }
  const row170 = (tree) => collect153(tree, (n) => n.type === 'div' && n.props?.key === 'requireAllIdle' && n.props?.className === 'meowmm_set_row')[0]
  const box170 = (tree) => collect153(row170(tree), (n) => n.type === 'input' && n.props?.type === 'checkbox')[0]
  const scope = makeScope170()
  const page = settings.MemorySettingsSection({ scope })
  const dreamCard = collect153(page, (n) => n.type === 'div' && n.props?.className === 'meowmm_set_card' && texts(n).includes('空闲整理（dream）'))[0]
  const rowKeys = collect153(dreamCard, (n) => n.type === 'div' && n.props?.className === 'meowmm_set_row').map((n) => n.props?.key)
  check('#170 开关行在 dream 分组卡片里、紧跟在空闲分钟数后面', rowKeys.includes('requireAllIdle') && rowKeys.indexOf('requireAllIdle') === rowKeys.indexOf('idleMinutes') + 1, JSON.stringify(rowKeys))
  const textsOff = texts(row170(page))
  check('#170 出厂值关：复选框不勾、「默认」徽标、无恢复默认按钮', box170(page)?.props.checked === false && textsOff.includes('默认') && !textsOff.includes('已覆盖') && collect153(row170(page), (n) => n.type === 'button').length === 0)
  check('#170 zh 文案：标签 + 说明（用户拍板的原文：开=所有会话都空闲才整理；关=各窗口独立触发，默认推荐）', textsOff.includes('全局空闲才整理') && textsOff.some((s) => s.includes('开=所有会话都空闲才整理。') && s.includes('1.手动 /dream 不受限') && s.includes('掉出梦境整理队列') && s.includes('关=各窗口独立触发梦境整理任务（默认模式，推荐）。')))
  settings.setUiLocaleForTest('en')
  const textsEn = texts(row170(settings.MemorySettingsSection({ scope })))
  check('#170 en 文案', textsEn.includes('Require all windows idle') && textsEn.some((s) => s.includes('On = consolidate only when every session is idle') && s.includes('manual /dream is unaffected') && s.includes('default mode, recommended')))
  settings.setUiLocaleForTest('pt-br')
  const textsPt = texts(row170(settings.MemorySettingsSection({ scope })))
  check('#170 pt-br 文案', textsPt.includes('Exigir que todas as janelas estejam ociosas') && textsPt.some((s) => s.includes('Ligado = só consolida quando todas as sessões estão ociosas') && s.includes('o /dream manual não é afetado') && s.includes('modo padrão, recomendado')))
  settings.setUiLocaleForTest('zh')

  // 勾选 → 只写 dream.requireAllIdle=true（不带出别的子键）→ 重渲染显示已保存值与「已覆盖」。
  await box170(page).props.onChange({ target: { checked: true } })
  check('#170 勾选 → 只写 dream.requireAllIdle=true', scope.sets.length === 1 && scope.sets[0].key === 'dream' && JSON.stringify(scope.sets[0].value) === JSON.stringify({ requireAllIdle: true }), JSON.stringify(scope.sets))
  const pageOn = settings.MemorySettingsSection({ scope })
  check('#170 开着：复选框勾上、徽标「已覆盖」、出现恢复默认按钮', box170(pageOn)?.props.checked === true && texts(row170(pageOn)).includes('已覆盖') && collect153(row170(pageOn), (n) => n.type === 'button').length === 1)
  // 恢复默认 → 写回出厂值 false。
  await collect153(row170(pageOn), (n) => n.type === 'button')[0].props.onClick()
  check('#170 恢复默认 → 写回出厂值 false', scope.sets.length === 2 && JSON.stringify(scope.sets[1].value) === JSON.stringify({ requireAllIdle: false }) && scope.getSnapshot().user.dream?.requireAllIdle === false, JSON.stringify(scope.sets))

  // 视图里没有该字段（旧 base / 旧宿主）：按关显示。
  const pageLegacy = settings.MemorySettingsSection({ scope: { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', value: { enabled: true, dream: { enabled: true } }, user: {}, base: {}, writable: true, mode: 'user' }), set: async () => true, unset: async () => true } })
  check('#170 视图里没有该字段 → 按关显示', box170(pageLegacy)?.props.checked === false)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
