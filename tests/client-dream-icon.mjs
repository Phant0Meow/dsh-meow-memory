/**
 * client-dream-icon 测试：readSessionId（React fiber key 读取）/ applyDreamIcons（状态槽位
 * 追加·React 状态点不动 + 三态幂等）/ mergeIconStates（v0.18.0 三态优先级）；#153 月牙显示
 * 开关（filterIconStates / showIconsOf 纯函数 + DOM 桩下的管理器端到端：快照里的开关 →
 * 画不画、保存后重拉、窗口重新可见重拉、卸载后不再动 DOM）。
 * 运行：node tests/client-dream-icon.mjs（构建后；内部 esbuild 打包源码保证与 src 同步）。
 */
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: ['src/client-dream-icon.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'silent',
})
const code = new TextDecoder().decode(outputFiles[0].contents)
const modUrl = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
const { readSessionId, applyDreamIcons, mergeIconStates, makeSkipMoonSvg, SESSION_ROWS_SEL, DREAM_ICON_ATTR, DREAMING_ATTR, SKIPPED_ATTR, ICONS_MODE_ATTR, ICON_INSTANCE_ATTR, sessionListRootOf, mutationsTouchSessionList, filterIconStates, showIconsOf, notifyDreamIconSettingsChanged, startDreamIconManager } = await import(modUrl)

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`) }
  else { failed++; console.log(`FAIL  ${name} ${detail}`) }
}

// ── document stub：applyDreamIcons 里 createElement('span') 用 ──────────────
globalThis.document = {
  createElement: () => {
    const el = {
      attrs: {},
      innerHTML: '',
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] ?? null },
      hasAttribute(k) { return Object.hasOwn(this.attrs, k) },
      remove() { if (this._container) this._container.children = this._container.children.filter((c) => c !== this) },
    }
    return el
  },
}

/** 我们图标的三个标记属性（applyDreamIcons 的 OR 选择器全量包含）。 */
const MEOW_ICON_ATTRS = ['data-meow-dreamed', 'data-meow-dreaming', 'data-meow-skip-dream']

/** 在 children 里按逗号选择器找我们的图标（模拟 querySelector 的多属性 OR 语义）。 */
function findIcon(children, sel) {
  return children.find((el) =>
    MEOW_ICON_ATTRS.some((a) => sel.includes(a) && el.attrs?.[a] === 'true'),
  ) ?? null
}

/** 造一个状态槽位 fake（children + querySelector + insertBefore/firstChild）。
 *  刻意不实现 replaceChildren：src 若回归成整槽改写会在这里直接抛错而非静默通过。 */
function fakeSlot(initial = []) {
  const slot = {
    children: [],
    querySelector(sel) { return findIcon(slot.children, sel) },
    get firstChild() { return slot.children[0] ?? null },
    insertBefore(node, ref) {
      const at = ref === null ? slot.children.length : slot.children.indexOf(ref)
      node._container = slot
      node.remove = () => { slot.children = slot.children.filter((c) => c !== node) }
      slot.children.splice(at < 0 ? slot.children.length : at, 0, node)
    },
    remove() {},
  }
  for (const el of initial) {
    el._container = slot
    el.remove = () => { slot.children = slot.children.filter((c) => c !== el) }
    slot.children.push(el)
  }
  return slot
}

/** 造一个会话行 fake（挂 React fiber；含状态槽位；无槽位时用 hasSlot=false）。 */
function fakeRow(fiber, { slotChildren = [], hasSlot = true } = {}) {
  const row = { firstChild: null, children: [] }
  if (fiber !== null) row['__reactFiber$abc123'] = fiber
  row.slot = hasSlot ? fakeSlot(slotChildren) : null
  row.querySelector = (sel) => {
    if (sel === '[class$="_slot"]') return row.slot
    if (MEOW_ICON_ATTRS.some((a) => sel.includes(a))) {
      if (row.slot !== null) {
        const inSlot = findIcon(row.slot.children, sel)
        if (inSlot !== null) return inSlot
      }
      return findIcon(row.children, sel)
    }
    return null
  }
  row.insertBefore = (node, _ref) => {
    node._container = row
    node.remove = () => { row.children = row.children.filter((c) => c !== node) }
    row.children.unshift(node)
    row.firstChild = node
  }
  return row
}

// ── readSessionId：React fiber key 读取 ──────────────────────────────────────
// 行选择器必须子串匹配：选中/菜单打开行带尾随类，结尾匹配会失配丢图标（v0.18.0）。
check('row selector uses substring match (selected/menuOpen rows survive)', SESSION_ROWS_SEL.includes('[class*="_sessionRow"]') && !SESSION_ROWS_SEL.includes('class$='))
check('readSessionId: direct fiber key', readSessionId(fakeRow({ key: 'session-1', return: null })) === 'session-1')
check('readSessionId: skips empty key up the chain', readSessionId(fakeRow({ key: '', return: { key: 'session-2', return: null } })) === 'session-2')
// dsh 真实结构：行 div fiber（无 key）→ SessionNodeItem fiber（key=session id）→ 组 div fiber（key=workspace id）
const dshChain = {
  key: null, return: {
    key: 'session-x', return: { key: 'workspace-y', return: null },
  },
}
check('readSessionId: real dsh chain returns session key (before workspace key)', readSessionId(fakeRow(dshChain)) === 'session-x')
check('readSessionId: no fiber property → null', readSessionId(fakeRow(null)) === null)
check('readSessionId: chain without any string key → null', readSessionId(fakeRow({ key: 42, return: { key: null, return: null } })) === null)

// ── applyDreamIcons：状态槽位追加（React 子节点不动）/ 三态 / 幂等 ──────────
// dreamed：图标追加进 slot 状态点左侧，dsh 状态点（React 所有）原样保留
const dotA = { attrs: {}, remove() {} } // slot 里原有的 dsh 状态点
const rowDreamed = fakeRow({ key: 'session-a', return: null }, { slotChildren: [dotA] })
applyDreamIcons(new Map([['session-a', 'dreamed']]), [rowDreamed])
check('apply: dreamed icon prepends into slot, dsh dot untouched', rowDreamed.slot.children.length === 2 && rowDreamed.slot.children[0].attrs[DREAM_ICON_ATTR] === 'true' && rowDreamed.slot.children[1] === dotA && rowDreamed.children.length === 0)
check('apply: moon svg inside icon', rowDreamed.slot.children[0].innerHTML.includes('<svg'))
// dreaming：呼吸灯属性 + 状态点仍保留
const dotB = { attrs: {}, remove() {} }
const rowDreaming = fakeRow({ key: 'session-b', return: null }, { slotChildren: [dotB] })
applyDreamIcons(new Map([['session-b', 'dreaming']]), [rowDreaming])
check('apply: dreaming icon has breathing attr (dot kept)', rowDreaming.slot.children.length === 2 && rowDreaming.slot.children[0].attrs[DREAMING_ATTR] === 'true' && rowDreaming.slot.children[0].attrs[DREAM_ICON_ATTR] === undefined && rowDreaming.slot.children[1] === dotB)
// 幂等：同状态重跑不重建
const iconBefore = rowDreamed.slot.children[0]
applyDreamIcons(new Map([['session-a', 'dreamed']]), [rowDreamed])
check('apply idempotent: same icon element kept', rowDreamed.slot.children[0] === iconBefore)
// 状态切换 dreamed → dreaming：旧图标摘除、新图标补位（状态点不动）
applyDreamIcons(new Map([['session-a', 'dreaming']]), [rowDreamed])
check('apply: state switch dreamed→dreaming swaps attr', rowDreamed.slot.children.length === 2 && rowDreamed.slot.children[0].attrs[DREAMING_ATTR] === 'true' && rowDreamed.slot.children[0].attrs[DREAM_ICON_ATTR] === undefined && rowDreamed.slot.children[1] === dotA)
// 状态消失 → 图标移除（状态点原样保留）
applyDreamIcons(new Map(), [rowDreamed])
check('apply: state gone → icon removed, dot kept', rowDreamed.slot.children.length === 1 && rowDreamed.slot.children[0] === dotA)
// 无状态槽位（flat 无状态视图）→ 行首内联
const rowFlat = fakeRow({ key: 'session-f', return: null }, { hasSlot: false })
applyDreamIcons(new Map([['session-f', 'dreamed']]), [rowFlat])
check('apply: no-slot row gets inline icon at row start', rowFlat.children.length === 1 && rowFlat.firstChild === rowFlat.children[0] && rowFlat.children[0].attrs[DREAM_ICON_ATTR] === 'true' && rowFlat.children[0].attrs['data-meow-inline-icon'] === 'true')
// 无 fiber → 不动
const rowNoId = fakeRow(null)
applyDreamIcons(new Map([['whatever', 'dreamed']]), [rowNoId])
check('apply: row without fiber id untouched', rowNoId.slot.children.length === 0 && rowNoId.children.length === 0)
// 非目标行（不在状态表）→ 移除已有图标
const rowStale = fakeRow({ key: 'session-old', return: null }, { slotChildren: [{ attrs: { [DREAM_ICON_ATTR]: 'true' }, remove() {} }] })
applyDreamIcons(new Map(), [rowStale])
check('apply: stale icon removed when not in states', rowStale.slot.children.length === 0)

// ── v0.18.0：skipped 第三态（月牙+斜杠）与 mergeIconStates 优先级 ────────────
check('skip svg: mask cutout + unique mask id per call', (() => {
  const a = makeSkipMoonSvg(); const b = makeSkipMoonSvg()
  return a.includes('<mask') && a.includes('mask="url(#') && a !== b
})())
// skipped：图标进 slot 状态点左侧，带 skip 属性与挖缝 SVG
const dotC = { attrs: {}, remove() {} }
const rowSkipped = fakeRow({ key: 'session-s', return: null }, { slotChildren: [dotC] })
applyDreamIcons(new Map([['session-s', 'skipped']]), [rowSkipped])
check('apply: skipped icon into slot with skip attr', rowSkipped.slot.children.length === 2 && rowSkipped.slot.children[0].attrs[SKIPPED_ATTR] === 'true' && String(rowSkipped.slot.children[0].innerHTML).includes('<mask') && rowSkipped.slot.children[1] === dotC)
// 状态切换 dreamed → skipped：旧图标摘除换新（状态点不动）
const dotD = { attrs: {}, remove() {} }
const rowSwap = fakeRow({ key: 'session-t', return: null }, { slotChildren: [dotD] })
applyDreamIcons(new Map([['session-t', 'dreamed']]), [rowSwap])
applyDreamIcons(new Map([['session-t', 'skipped']]), [rowSwap])
check('apply: dreamed→skipped swaps attr in place', rowSwap.slot.children.length === 2 && rowSwap.slot.children[0].attrs[SKIPPED_ATTR] === 'true' && rowSwap.slot.children[0].attrs[DREAM_ICON_ATTR] === undefined && rowSwap.slot.children[1] === dotD)
// 无槽位行：skipped 也走行首内联
const rowFlatSkip = fakeRow({ key: 'session-fs', return: null }, { hasSlot: false })
applyDreamIcons(new Map([['session-fs', 'skipped']]), [rowFlatSkip])
check('apply: skipped inline icon on flat view', rowFlatSkip.children.length === 1 && rowFlatSkip.children[0].attrs[SKIPPED_ATTR] === 'true')
// 取消跳过 → 图标移除（状态点保留）
applyDreamIcons(new Map(), [rowSkipped, rowFlatSkip])
check('apply: skipped icon removed when state gone (dot kept)', rowSkipped.slot.children.length === 1 && rowSkipped.slot.children[0] === dotC && rowFlatSkip.children.length === 0)
// mergeIconStates：dreaming > skipped > dreamed
check('merge: dreaming beats skipped', mergeIconStates(new Map([['x', 'dreaming']]), new Set(['x'])).get('x') === 'dreaming')
check('merge: skipped beats dreamed', mergeIconStates(new Map([['y', 'dreamed']]), new Set(['y'])).get('y') === 'skipped')
check('merge: plain skipped stays skipped', mergeIconStates(new Map(), new Set(['z'])).get('z') === 'skipped')
check('merge: untouched session stays absent', !mergeIconStates(new Map([['a', 'dreamed']]), new Set(['z'])).has('w'))

// ── #144 observer 相关性过滤（纯函数）─────────────────────────────────────────
// 报告人现场：observer 盯 document.body，流式输出时聊天区的每次 DOM 变动都触发全量
// 重放（扫行 + 翻 fiber），占流式段 renderer CPU 22%。图标只挂在会话行上：变动目标
// 不在列表子树内 → 与图标无关，不排重放。
{
  // 树形 fake：app > [sidebar > list > rowA, rowB], [main > stream]
  const node = (parent) => ({ parentElement: parent, children: [] })
  const append = (parent, child) => { parent.children.push(child); return child }
  const containsOf = (self) => (x) => { for (let cur = x; cur !== undefined && cur !== null; cur = cur.parentElement) if (cur === self) return true; return false }
  const app = node(null)
  const sidebar = append(app, node(app))
  const list = append(sidebar, node(sidebar))
  const rowA = append(list, node(list))
  const rowB = append(list, node(list))
  const main = append(app, node(app))
  const stream = append(main, node(main))
  for (const n of [app, sidebar, list, rowA, rowB, main, stream]) n.contains = containsOf(n)

  check('#144 列表根 = 首尾会话行的最近公共祖先', sessionListRootOf([rowA, rowB]) === list)
  check('#144 零行 → 无列表根', sessionListRootOf([]) === null)
  const root = { isConnected: true, contains: list.contains }
  check('#144 聊天区的变动与图标无关', mutationsTouchSessionList([{ target: stream }, { target: main }], root) === false)
  check('#144 列表内的变动相关（React 重建行 / 槽位被恢复）', mutationsTouchSessionList([{ target: stream }, { target: rowA }], root) === true)
  check('#144 列表根自身的变动相关（行增删）', mutationsTouchSessionList([{ target: list }], root) === true)
  check('#144 列表根未知（冷启动）一律相关', mutationsTouchSessionList([{ target: stream }], null) === true)
  check('#144 列表根已被重建移除 一律相关（视图切换）', mutationsTouchSessionList([{ target: stream }], { isConnected: false, contains: list.contains }) === true)
  check('#144 变动目标为空不抛', mutationsTouchSessionList([{ target: null }, {}], root) === false)
}

// ── #153 月牙显示开关：filterIconStates / showIconsOf（纯函数）+ apply 联动 ──────
{
  const states = new Map([['a', 'dreamed'], ['b', 'dreaming'], ['c', 'skipped']])
  check('#153 开着：状态表原样返回', filterIconStates(states, true) === states)
  const hidden = filterIconStates(states, false)
  check('#153 关着：只留整理中的呼吸灯', hidden.size === 1 && hidden.get('b') === 'dreaming')
  check('#153 裁剪不改动原表（开关翻回来原样恢复）', states.size === 3 && states.get('a') === 'dreamed' && states.get('c') === 'skipped')
  check('#153 空表两种模式都不抛', filterIconStates(new Map(), false).size === 0 && filterIconStates(new Map(), true).size === 0)
  check(
    '#153 快照开关：缺席 / true / 形状不对都按显示，只有显式 false 才关',
    showIconsOf({}) === true && showIconsOf(undefined) === true && showIconsOf(null) === true
      && showIconsOf({ showIcons: true }) === true && showIconsOf({ showIcons: 'false' }) === true && showIconsOf({ showIcons: 0 }) === true
      && showIconsOf({ showIcons: false }) === false,
  )
  // 裁剪结果直接喂给 applyDreamIcons：已整理 / 已跳过的既有图标被摘掉（状态点不动），整理中的照画。
  const dotH = { attrs: {}, remove() {} }
  const rowH = fakeRow({ key: 'a', return: null }, { slotChildren: [dotH] })
  applyDreamIcons(states, [rowH])
  applyDreamIcons(filterIconStates(states, false), [rowH])
  check('#153 关着：已整理图标被摘掉，状态点保留', rowH.slot.children.length === 1 && rowH.slot.children[0] === dotH)
  const dotR = { attrs: {}, remove() {} }
  const rowR = fakeRow({ key: 'b', return: null }, { slotChildren: [dotR] })
  applyDreamIcons(filterIconStates(states, false), [rowR])
  check('#153 关着：整理中的呼吸灯照画', rowR.slot.children.length === 2 && rowR.slot.children[0].attrs[DREAMING_ATTR] === 'true' && rowR.slot.children[1] === dotR)
  const dotS = { attrs: {}, remove() {} }
  const rowS = fakeRow({ key: 'c', return: null }, { slotChildren: [dotS] })
  applyDreamIcons(states, [rowS])
  applyDreamIcons(filterIconStates(states, false), [rowS])
  check('#153 关着：已跳过的划线月牙被摘掉', rowS.slot.children.length === 1 && rowS.slot.children[0] === dotS)
}

// ── #153 管理器端到端（DOM 桩）──────────────────────────────────────────────────
// 真机上点不了设置页也开不了第二个窗口，这条路径（快照里的开关 → 画不画 / 保存后重拉 /
// 窗口重新可见重拉 / 并发与卸载时的收尾）只能在这里验证。
{
  const ANY_ICON = `[${DREAM_ICON_ATTR}], [${DREAMING_ATTR}], [${SKIPPED_ATTR}]`
  const isIcon = (el) => MEOW_ICON_ATTRS.some((a) => el.attrs?.[a] === 'true')
  const makeEl = (tag) => ({
    tag, attrs: {}, dataset: {}, innerHTML: '', textContent: '', removed: false,
    setAttribute(k, v) { this.attrs[k] = String(v) },
    getAttribute(k) { return this.attrs[k] ?? null },
    remove() {
      this.removed = true
      if (this._container) this._container.children = this._container.children.filter((c) => c !== this)
    },
  })
  // 四行：已整理 / 整理中 / 已跳过 / 无状态；每行状态槽里先放一个 dsh 状态点（React 所有）。
  const mkRow = (id) => Object.assign(fakeRow({ key: id, return: null }, { slotChildren: [{ attrs: {}, remove() {} }] }), { parentElement: null })
  const rows = [mkRow('s-done'), mkRow('s-run'), mkRow('s-skip'), mkRow('s-plain')]
  const iconIn = (id) => rows.find((r) => r['__reactFiber$abc123'].key === id).querySelector(ANY_ICON)
  const dotsKept = () => rows.every((r) => r.slot.children.filter((c) => !isIcon(c)).length === 1)

  // 宿主两个路由的可变快照：每次响应深拷贝一份（模拟真实 JSON）。
  let dreamed = { sessionIds: ['s-done'], dreamingIds: ['s-run'] }
  let skipped = { sessionIds: ['s-skip'] }
  let routeDown = false
  let hold = null // { promise }：扣住下一次 dreamed-sessions 响应（并发 / 卸载用例）
  const fetches = []
  globalThis.fetch = async (url) => {
    fetches.push(url)
    const body = url === '/meow-memory/dreamed-sessions' ? dreamed : url === '/meow-memory/skip-dreams' ? skipped : null
    if (url === '/meow-memory/dreamed-sessions' && hold !== null) {
      const h = hold
      hold = null
      await h.promise
    }
    return { ok: !routeDown && body !== null, json: async () => JSON.parse(JSON.stringify(body)) }
  }
  const spans = []
  const styles = []
  const docListeners = new Map()
  let debounce = null
  let observer = null
  globalThis.document = {
    visibilityState: 'visible',
    createElement: (tag) => { const el = makeEl(tag); (tag === 'span' ? spans : styles).push(el); return el },
    head: { appendChild: () => {} },
    body: {},
    querySelectorAll: (sel) => (sel === SESSION_ROWS_SEL ? rows : spans.filter(isIcon)),
    addEventListener: (type, fn) => { docListeners.set(type, [...(docListeners.get(type) ?? []), fn]) },
    removeEventListener: (type, fn) => { docListeners.set(type, (docListeners.get(type) ?? []).filter((f) => f !== fn)) },
  }
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; observer = this }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  globalThis.window = {
    setTimeout: (fn) => { debounce = fn; return 1 },
    clearTimeout: () => { debounce = null },
    setInterval: () => 1,
    clearInterval: () => {},
  }
  /** 让管理器内部的 await 跑完（真实宏任务一轮，微任务全部排空）。 */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const dreamedFetches = () => fetches.filter((u) => u === '/meow-memory/dreamed-sessions').length
  const fireVisibility = () => { for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn() }

  const dispose = startDreamIconManager()
  await settle()
  check(
    '#153 挂载：快照没有 showIcons 字段 → 默认三态全画',
    !!iconIn('s-done')?.attrs[DREAM_ICON_ATTR] && !!iconIn('s-run')?.attrs[DREAMING_ATTR] && !!iconIn('s-skip')?.attrs[SKIPPED_ATTR] && iconIn('s-plain') === null,
  )

  dreamed = { sessionIds: ['s-done'], dreamingIds: ['s-run'], showIcons: false }
  let before = dreamedFetches()
  notifyDreamIconSettingsChanged()
  await settle()
  check(
    '#153 保存后重拉：关 → 已整理 / 已跳过摘掉，整理中保留',
    dreamedFetches() > before && iconIn('s-done') === null && iconIn('s-skip') === null && !!iconIn('s-run')?.attrs[DREAMING_ATTR],
  )
  check('#153 摘图标不动 dsh 状态点', dotsKept())

  // React 重渲染把槽位恢复成只剩状态点 → observer 防抖重放：关着时不会把已整理月牙补回来。
  for (const r of rows) r.slot.children = r.slot.children.filter((c) => !isIcon(c))
  observer.cb([])
  check('#153 observer 变动 → 排了一次防抖重放', typeof debounce === 'function')
  debounce()
  check('#153 关着时 DOM 兜底重放：已整理 / 已跳过不补回，整理中的自愈补回', iconIn('s-done') === null && iconIn('s-skip') === null && !!iconIn('s-run')?.attrs[DREAMING_ATTR])

  dreamed = { sessionIds: ['s-done'], dreamingIds: ['s-run'], showIcons: true }
  notifyDreamIconSettingsChanged()
  await settle()
  check('#153 保存后重拉：开 → 三态全部回来', !!iconIn('s-done')?.attrs[DREAM_ICON_ATTR] && !!iconIn('s-skip')?.attrs[SKIPPED_ATTR] && !!iconIn('s-run')?.attrs[DREAMING_ATTR])

  dreamed = { sessionIds: ['s-done'], dreamingIds: ['s-run'], showIcons: false }
  check('#153 监听了窗口可见性变化', (docListeners.get('visibilitychange') ?? []).length === 1)
  globalThis.document.visibilityState = 'hidden'
  before = dreamedFetches()
  fireVisibility()
  check('#153 窗口不可见时不重拉', dreamedFetches() === before)
  globalThis.document.visibilityState = 'visible'
  fireVisibility()
  await settle()
  check('#153 窗口重新可见 → 重拉对账（别的窗口里改的设置跟上来）', dreamedFetches() > before && iconIn('s-done') === null && !!iconIn('s-run')?.attrs[DREAMING_ATTR])

  routeDown = true
  notifyDreamIconSettingsChanged()
  await settle()
  check('#153 重拉失败保持现状（不闪、不抛）', iconIn('s-done') === null && !!iconIn('s-run')?.attrs[DREAMING_ATTR] && dotsKept())
  routeDown = false

  // 并发对账：先发的那轮响应晚到，不能盖掉后发那轮的结果（连续切换开关的场景）。
  let release
  hold = { promise: new Promise((resolve) => { release = resolve }) }
  dreamed = { sessionIds: ['s-done'], dreamingIds: ['s-run'], showIcons: false }
  notifyDreamIconSettingsChanged() // 先发：响应被扣住，带的是旧值
  dreamed = { sessionIds: ['s-done'], dreamingIds: ['s-run'], showIcons: true }
  notifyDreamIconSettingsChanged() // 后发：先到
  await settle()
  check('#153 后发的一轮先落地（开）', !!iconIn('s-done')?.attrs[DREAM_ICON_ATTR])
  release()
  await settle()
  check('#153 先发的一轮晚到被作废，不把旧值盖回来', !!iconIn('s-done')?.attrs[DREAM_ICON_ATTR] && !!iconIn('s-skip')?.attrs[SKIPPED_ATTR])

  // 卸载：在途的一轮回来后不得再重放（热重载时不与新管理器抢 DOM）；通知变空操作。
  before = dreamedFetches()
  hold = { promise: new Promise((resolve) => { release = resolve }) }
  dreamed = { sessionIds: ['s-done'], dreamingIds: ['s-run'], showIcons: false }
  fireVisibility()
  dispose()
  release()
  await settle()
  check('#153 卸载：observer 断开、样式移除、已画图标清掉', observer.disconnected === true && styles.every((s) => s.removed) && rows.every((r) => r.querySelector(ANY_ICON) === null))
  check('#153 卸载：可见性监听摘除', (docListeners.get('visibilitychange') ?? []).length === 0)
  notifyDreamIconSettingsChanged()
  await settle()
  check('#153 卸载后通知是空操作、在途的一轮回来不再重放', dreamedFetches() === before + 1 && rows.every((r) => r.querySelector(ANY_ICON) === null))

  // 热重载：旧管理器卸载后再启动一个，照常对账。
  const disposeAgain = startDreamIconManager()
  await settle()
  check('#153 重新启动后照常对账（热重载）', iconIn('s-done') === null && !!iconIn('s-run')?.attrs[DREAMING_ATTR])
  disposeAgain()
}


// ── #164 重复启动/热重载漏清理：旧管理器不能和新管理器拉锯闪烁 ─────────────────
// 现场：关闭 showIcons 后月牙每秒数次出现/消失。旧管理器仍带着 showIcons=true：
// 它的 MutationObserver 每 120ms 把月牙补回来，新管理器（showIcons=false）再摘掉，
// 两个 observer 无限来回。修复：startDreamIconManager 启动前停掉上一代。
{
  const ANY_ICON = `[${DREAM_ICON_ATTR}], [${DREAMING_ATTR}], [${SKIPPED_ATTR}]`
  const isIcon = (el) => MEOW_ICON_ATTRS.some((a) => el.attrs?.[a] === 'true')
  const makeEl = (tag) => ({
    tag, attrs: {}, dataset: {}, innerHTML: '', textContent: '', removed: false,
    setAttribute(k, v) { this.attrs[k] = String(v) },
    getAttribute(k) { return this.attrs[k] ?? null },
    remove() {
      this.removed = true
      if (this._container) this._container.children = this._container.children.filter((c) => c !== this)
    },
  })
  const row = Object.assign(
    fakeRow({ key: 's-done', return: null }, { slotChildren: [{ attrs: {}, remove() {} }] }),
    { parentElement: null },
  )
  const iconInRow = () => row.querySelector(ANY_ICON)

  let showIcons = true
  globalThis.fetch = async (url) => {
    const body = url === '/meow-memory/dreamed-sessions'
      ? { sessionIds: ['s-done'], dreamingIds: [], showIcons }
      : { sessionIds: [] }
    return { ok: true, json: async () => JSON.parse(JSON.stringify(body)) }
  }
  const docListeners = new Map()
  const observers = []
  const timers = new Map()
  let nextTimer = 1
  globalThis.document = {
    visibilityState: 'visible',
    createElement: (tag) => makeEl(tag),
    head: { appendChild: () => {} },
    body: {},
    querySelectorAll: (sel) => (sel === SESSION_ROWS_SEL ? [row] : isIcon({ attrs: {} }) ? [] : []),
    addEventListener: (type, fn) => { docListeners.set(type, [...(docListeners.get(type) ?? []), fn]) },
    removeEventListener: (type, fn) => { docListeners.set(type, (docListeners.get(type) ?? []).filter((f) => f !== fn)) },
  }
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  globalThis.window = {
    setTimeout: (fn) => { const id = nextTimer++; timers.set(id, fn); return id },
    clearTimeout: (id) => { timers.delete(id) },
    setInterval: () => 1,
    clearInterval: () => {},
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const fireActiveObservers = () => { for (const ob of observers) if (!ob.disconnected) ob.cb([]) }
  const runTimers = () => {
    for (const [id, fn] of [...timers]) { timers.delete(id); fn() }
  }

  const disposeA = startDreamIconManager()
  await settle()
  check('#164 旧管理器开着 showIcons：画出月牙', iconInRow() !== null)

  showIcons = false
  // 不先调用 disposeA：模拟宿主重复 apply / 热重载漏跑旧 cleanup。
  const disposeB = startDreamIconManager()
  await settle()
  check('#164 启动新管理器先停掉上一代（旧 observer 断开）', observers.length === 2 && observers[0].disconnected === true)
  check(
    '#164 旧管理器的可见性监听已摘除，只剩当前管理器一枚',
    (docListeners.get('visibilitychange') ?? []).length === 1,
  )
  check('#164 新管理器按 showIcons=false 摘掉月牙', iconInRow() === null)

  // 触发当前 observer 的防抖重放：旧管理器若没被停掉，会在这轮重新插入月牙（拉锯）。
  fireActiveObservers()
  let sawIcon = false
  for (const [id, fn] of [...timers]) {
    timers.delete(id)
    fn()
    if (iconInRow() !== null) sawIcon = true
  }
  check('#164 DOM 兜底重放不会把已隐藏的月牙补回来（无闪烁拉锯）', !sawIcon && iconInRow() === null && observers[0].disconnected)

  // 宿主迟到的旧 cleanup 此时才调用：旧 stop 已幂等，不能拆掉接任的新管理器。
  disposeA()
  check('#164 迟到的旧 cleanup 不影响当前管理器监听', (docListeners.get('visibilitychange') ?? []).length === 1)

  // 重新打开开关：当前管理器重拉后三态回来；再关掉仍稳定。
  showIcons = true
  notifyDreamIconSettingsChanged()
  await settle()
  check('#164 重新打开开关：当前管理器照常补回月牙', iconInRow() !== null)
  showIcons = false
  notifyDreamIconSettingsChanged()
  await settle()
  check('#164 再关闭开关：月牙稳定隐藏', iconInRow() === null)

  disposeB()
  disposeA() // 幂等：旧关闭函数重复调用不再动 DOM / 不抛
  disposeB() // 幂等：重复卸载不抛
  check(
    '#164 卸载后监听清空、图标清空',
    (docListeners.get('visibilitychange') ?? []).length === 0 && iconInRow() === null,
  )
}


// ── #164 第二画手兜底：开关关着时，页面里任何来源的静态月牙都不占位不显示 ───────────
// 闪烁的机制是两个画手拉锯（一个带着 showIcons=true 补月牙、一个按 false 摘），单例保护只
// 管得住登记过的上一代。这里兜住其余来源（旧版本残留实例 / 同页重复装载）：
//   1) <html data-meow-dream-icons="off"> + CSS !important：外来月牙被补回来的那一帧也看不见；
//   2) 上次已知开关值落 localStorage：拿到快照之前不按默认「显示」起步；
//   3) 摘掉的图标不是本模块实例画的 → console.warn 一次。
{
  const ANY_ICON = `[${DREAM_ICON_ATTR}], [${DREAMING_ATTR}], [${SKIPPED_ATTR}]`
  const makeEl = (tag) => ({
    tag, attrs: {}, dataset: {}, innerHTML: '', textContent: '', removed: false,
    setAttribute(k, v) { this.attrs[k] = String(v) },
    getAttribute(k) { return this.attrs[k] ?? null },
    removeAttribute(k) { delete this.attrs[k] },
    remove() {
      this.removed = true
      if (this._container) this._container.children = this._container.children.filter((c) => c !== this)
    },
  })
  const dot = { attrs: {}, remove() {} }
  const row = Object.assign(
    fakeRow({ key: 's-done', return: null }, { slotChildren: [dot] }),
    { parentElement: null },
  )
  const iconInRow = () => row.querySelector(ANY_ICON)
  const html = makeEl('html')
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, String(v)) },
  }
  const styles = []
  const observers = []
  const timers = new Map()
  let nextTimer = 1
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => { warns.push(args.join(' ')) }
  let showIcons = false
  let routeOk = true
  globalThis.fetch = async (url) => {
    if (!routeOk) return { ok: false, json: async () => ({}) }
    const body = url === '/meow-memory/dreamed-sessions'
      ? { sessionIds: ['s-done'], dreamingIds: [], showIcons }
      : { sessionIds: [] }
    return { ok: true, json: async () => JSON.parse(JSON.stringify(body)) }
  }
  globalThis.document = {
    visibilityState: 'visible',
    documentElement: html,
    createElement: (tag) => { const el = makeEl(tag); if (tag === 'style') styles.push(el); return el },
    head: { appendChild: () => {} },
    body: {},
    querySelectorAll: (sel) => (sel === SESSION_ROWS_SEL ? [row] : []),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  globalThis.window = {
    setTimeout: (fn) => { const id = nextTimer++; timers.set(id, fn); return id },
    clearTimeout: (id) => { timers.delete(id) },
    setInterval: () => 1,
    clearInterval: () => {},
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const runTimers = () => {
    for (const [id, fn] of [...timers]) { timers.delete(id); fn() }
  }
  /** 模拟外来画手：往槽位塞一枚没有本实例标记的「已整理」月牙，再让 observer 看见这次变动。 */
  const zombiePaint = () => {
    const el = makeEl('span')
    el.setAttribute(DREAM_ICON_ATTR, 'true')
    row.slot.insertBefore(el, row.slot.firstChild)
    for (const ob of observers) if (!ob.disconnected) ob.cb([])
  }
  const iconsMode = () => html.attrs[ICONS_MODE_ATTR]
  const css = () => styles.at(-1)?.textContent ?? ''
  const KEY = 'meow-memory:dream.showIcons'

  try {
    // 冷启动：上次关着 → 拿到快照之前 <html> 就已经是 off，不按默认「显示」起步。
    store.set(KEY, '0')
    const disposeA = startDreamIconManager()
    check('#164 冷启动：按上次已知的关闭值起步（<html> 立刻标 off）', iconsMode() === 'off')
    check(
      '#164 样式表带按死规则（!important，只按死已整理 / 已跳过，呼吸灯不在内）',
      css().includes(`html[${ICONS_MODE_ATTR}="off"] [${DREAM_ICON_ATTR}]`)
        && css().includes(`html[${ICONS_MODE_ATTR}="off"] [${SKIPPED_ATTR}]`)
        && css().includes('display: none !important')
        && !css().includes(`html[${ICONS_MODE_ATTR}="off"] [${DREAMING_ATTR}]`),
    )
    await settle()
    check('#164 快照关闭：不画月牙、不碰 dsh 状态点', iconInRow() === null && row.slot.children.length === 1 && row.slot.children[0] === dot)
    check('#164 快照关闭：开关值落盘', store.get(KEY) === '0')

    zombiePaint()
    check('#164 外来月牙被补进来的瞬间：<html> 仍是 off（CSS 按死，那一帧也看不见）', iconInRow() !== null && iconsMode() === 'off')
    runTimers()
    check('#164 防抖重放摘掉外来月牙', iconInRow() === null)
    check('#164 发现外来画手：打一条带 [meow-memory] 的诊断', warns.length === 1 && warns[0].includes('[meow-memory]') && warns[0].includes('#164'))
    zombiePaint()
    runTimers()
    check('#164 再补再摘，诊断只打一次（不刷屏）', iconInRow() === null && warns.length === 1)

    // 打开开关：<html> 改 on、自己画的图标带实例标记、落盘改 1。
    showIcons = true
    notifyDreamIconSettingsChanged()
    await settle()
    check('#164 打开开关：<html> 标 on、月牙回来', iconsMode() === 'on' && iconInRow()?.attrs[DREAM_ICON_ATTR] === 'true')
    check(
      '#164 自己画的月牙带本模块实例标记',
      typeof iconInRow()?.attrs[ICON_INSTANCE_ATTR] === 'string' && iconInRow().attrs[ICON_INSTANCE_ATTR].length > 0,
    )
    check('#164 打开开关：落盘改 1', store.get(KEY) === '1')

    // 再关：摘的是自己画的图标 → 不算外来画手。
    showIcons = false
    notifyDreamIconSettingsChanged()
    await settle()
    check('#164 再关闭：摘自己画的图标不误报外来画手', iconInRow() === null && iconsMode() === 'off' && warns.length === 1)

    // 重拉失败：保持现状。
    routeOk = false
    notifyDreamIconSettingsChanged()
    await settle()
    check('#164 重拉失败保持关闭现状', iconsMode() === 'off' && iconInRow() === null)
    routeOk = true

    disposeA()
    check('#164 卸载：<html> 上的模式标记一并摘掉', iconsMode() === undefined)
    check('#164 关闭值留在盘上（下次冷启动按关闭值起步）', store.get(KEY) === '0')

    // 没记录过（首次安装 / 从老版本升上来）：照旧按默认「显示」起步。
    store.clear()
    const disposeB = startDreamIconManager()
    check('#164 没有历史记录：按默认显示起步（<html> 标 on）', iconsMode() === 'on')
    disposeB()

    // localStorage 不可用（抛错的宿主）：起步不抛，快照样落地。
    globalThis.localStorage = {
      getItem() { throw new Error('denied') },
      setItem() { throw new Error('denied') },
    }
    const disposeC = startDreamIconManager()
    check('#164 localStorage 不可用：起步不抛、按默认显示', iconsMode() === 'on')
    showIcons = true
    notifyDreamIconSettingsChanged()
    await settle()
    check('#164 localStorage 写入失败：快照照常落地（月牙画出来）', iconInRow()?.attrs[DREAM_ICON_ATTR] === 'true' && iconsMode() === 'on')
    disposeC()
  } finally {
    console.warn = origWarn
    delete globalThis.localStorage
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
