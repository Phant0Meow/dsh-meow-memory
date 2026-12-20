/**
 * client-participation-menu 测试：会话行「…」菜单「记忆参与」官方子菜单（v0.38.0）。
 *
 * 锁死的行为：
 * 1. buildParticipationActions：父行「记忆参与 · <当前模式>」+ 四个子项（全开/不自动
 *    注入/不自动整理/只用工具），当前模式带勾图标、不置灰；空 sessionId 返回 []。
 * 2. installParticipationMenu：无 contextMenus 服务 → 返回 null、不抛、不注册。
 * 3. 注册契约：id/target='session'/order=550、observe 重解析源、resolve 同步返回。
 * 4. 选模式：POST { sessionId, scope }（两档一次写完）→ 缓存更新 → observe 源通知 →
 *    重解析换行 + Toast；已选当前模式 → 静默 no-op（不发请求）。
 * 5. 落库失败：乐观更新回滚、不弹成功 Toast、run reject（宿主用 failureLabel 提示）。
 * 6. 旧宿主路由（响应无 scope）：退回逐档 { field, value } 把两档写正。
 * 7. 图标：contextMenu.icon keyed 槽两枚（月牙 + 勾）。
 * 8. 分派器：有服务走官方；服务晚到 → 先起降级面，服务一到拆降级面换官方；
 *    无 get 能力 → 直接降级面，不抛。
 * 9. 首答等待：启动对账未回来时 resolve 等首答（封顶 FIRST_SYNC_WAIT_MS），菜单被关
 *    （signal 中止）立即返回 []。
 *
 * 运行：node tests/client-participation-menu.mjs（内部 esbuild 现场打包源码，保证与 src 同步）。
 */
import { build } from 'esbuild'

// 旧宿主降级面（startDreamSkipManager）需要的最小 DOM/window 桩；Node 里 globalThis
// 自带 timer，直接当 window 用。
globalThis.window = globalThis
class FakeMutationObserver {
  observe() {}
  disconnect() {}
}
globalThis.MutationObserver = FakeMutationObserver
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  querySelectorAll: () => [],
  querySelector: () => null,
  body: {},
  createElement: () => ({ style: {}, setAttribute() {}, append() {}, appendChild() {}, addEventListener() {} }),
}

let seq = 0
async function loadModule() {
  const { outputFiles } = await build({
    entryPoints: ['src/client-participation-menu.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    alias: { react: './tests/react-stub.mjs' },
  })
  const code = new TextDecoder().decode(outputFiles[0].contents)
  seq++
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`)
}

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ok  ${name}`) }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const tick = () => new Promise((resolve) => { setImmediate(resolve) })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 宿主路由 mock：state.scopes 记录门控（true=停用），calls 记录全部请求。
 * legacy=true 模拟只认 { field, value } / { skip } 的旧宿主路由（对 { scope } 请求
 * 按 { skip: undefined } 处理成 dream=false，响应不带 scope 字段）。
 */
function makeServer({ legacy = false } = {}) {
  const state = { scopes: new Map(), calls: [], failPosts: false }
  const ok = (data) => ({ ok: true, status: 200, json: async () => data })
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    state.calls.push({ url: u, method, body })
    if (u.startsWith('/meow-memory/dreamed-sessions')) return ok({ sessionIds: [], dreamingIds: [] })
    if (u.startsWith('/meow-memory/skip-dreams')) {
      if (method === 'GET') {
        return ok({
          sessionIds: [...state.scopes.entries()].filter(([, sc]) => sc.dream === true).map(([id]) => id),
          scopes: [...state.scopes.entries()].map(([sessionId, sc]) => ({ sessionId, ...sc })),
        })
      }
      if (state.failPosts) return { ok: false, status: 500, json: async () => ({ ok: false }) }
      if (!legacy && body.scope !== undefined) {
        const cur = { dream: false, inject: false, write: false, ...(state.scopes.get(body.sessionId) ?? {}) }
        Object.assign(cur, body.scope)
        state.scopes.set(body.sessionId, cur)
        return ok({ ok: true, scope: cur })
      }
      const field = body.field ?? 'dream'
      const value = body.field !== undefined ? body.value === true : body.skip === true
      const cur = { dream: false, inject: false, write: false, ...(state.scopes.get(body.sessionId) ?? {}) }
      cur[field] = value
      state.scopes.set(body.sessionId, cur)
      return ok({ ok: true, field, value })
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  return state
}

function makeCtx({ menus = true, slots = true, get = true } = {}) {
  const registrations = []
  const notifications = []
  const iconDefinitions = []
  const injectedSlots = []
  const menusObj = {
    register: (contribution) => {
      registrations.push(contribution)
      return () => { contribution.__disposed = true }
    },
    notify: (text, success) => { notifications.push({ text, success }) },
  }
  const ctx = {
    effect: (fn) => fn(),
    slots: slots ? {
      inject: (name, fn) => { injectedSlots.push(name); return fn() },
      register: (definition, component) => { iconDefinitions.push({ definition, component }); return () => { definition.__disposed = true } },
    } : undefined,
  }
  if (get) ctx.get = (name) => (name === 'contextMenus' && menus ? menusObj : undefined)
  return { ctx, registrations, notifications, iconDefinitions, injectedSlots }
}

const MODES = ['active', 'writeonly', 'readonly', 'exited']
const LABELS_ZH = ['功能全开', '不自动注入', '不自动整理', '只用工具']

// ── 1. buildParticipationActions：四态子菜单 ────────────────────────────────
{
  const m = await loadModule()
  const actions = m.buildParticipationActions('s1', async () => {})
  const parent = actions[0]
  check('父行：单元素数组，文案「记忆参与 · 当前模式」，图标月牙', actions.length === 1 &&
    parent.id === 'participation' && parent.label === '记忆参与 · 功能全开' && parent.icon?.key === 'meow-memory.participation',
    JSON.stringify({ label: parent?.label, icon: parent?.icon }))
  const children = parent.children ?? []
  check('子项：四态按序、文案三语对应', children.map((c) => c.id).join() === MODES.join() &&
    children.map((c) => c.label).join('|') === LABELS_ZH.join('|'), JSON.stringify(children.map((c) => [c.id, c.label])))
  check('子项：当前模式带勾图标（不置灰），其余无图标', children[0].icon?.key === 'meow-memory.participation.current' &&
    children[0].disabled === undefined && children.slice(1).every((c) => c.icon === undefined && c.disabled === undefined),
    JSON.stringify(children.map((c) => c.icon?.key)))
  check('子项：每个都有 failureLabel 与 run', children.every((c) => typeof c.run === 'function' && typeof c.failureLabel === 'string' && c.failureLabel.includes('失败')))
  check('空 sessionId → 空数组', m.buildParticipationActions('', async () => {}).length === 0)
}

// ── 2. 无 contextMenus：返回 null、不注册、不抛 ──────────────────────────────
{
  const m = await loadModule()
  check('无 ctx → null', m.installParticipationMenu(undefined) === null)
  check('无 get 能力 → null', m.installParticipationMenu({}) === null)
  const h = makeCtx({ menus: false })
  let result
  let threw = false
  try { result = m.installParticipationMenu(h.ctx) } catch { threw = true }
  check('无菜单服务 → null 且不抛不注册', threw === false && result === null && h.registrations.length === 0)
}

// ── 3-4. 注册契约 + 选模式 + Toast + observe 重解析 ─────────────────────────
{
  const m = await loadModule()
  const server = makeServer()
  const h = makeCtx()
  const dispose = m.installParticipationMenu(h.ctx)
  const reg = h.registrations[0]
  check('注册一项：id/target/order', reg?.id === 'meow-memory.participation' && reg?.target === 'session' && reg?.order === 550,
    JSON.stringify({ id: reg?.id, target: reg?.target, order: reg?.order }))
  const sources = reg.observe({ sessionId: 's1' })
  const source = sources[0]
  let bumps = 0
  const off = source.subscribe(() => { bumps++ })
  const actions = await reg.resolve({ sessionId: 's1' }, new AbortController().signal)
  check('resolve：父行状态后缀（默认功能全开）', actions[0]?.label === '记忆参与 · 功能全开')
  check('resolve：空 sessionId → []', (await reg.resolve({}, new AbortController().signal)).length === 0)

  const child = actions[0].children.find((c) => c.id === 'writeonly')
  await child.run()
  const post = server.calls.find((c) => c.method === 'POST')
  check('选模式：POST { sessionId, scope } 两档一次写完', post?.body?.sessionId === 's1' &&
    post?.body?.scope?.inject === true && post?.body?.scope?.dream === false, JSON.stringify(post?.body))
  check('选模式：只发一次 POST（新宿主原子形态）', server.calls.filter((c) => c.method === 'POST').length === 1)
  check('成功 Toast：带模式名 + success', h.notifications.length === 1 && h.notifications[0].success === true &&
    h.notifications[0].text.includes('不自动注入'), JSON.stringify(h.notifications))
  check('缓存更新 → observe 重解析源通知', bumps > 0)
  const after = await reg.resolve({ sessionId: 's1' }, new AbortController().signal)
  check('重解析：父行后缀 + 当前模式勾换位', after[0].label === '记忆参与 · 不自动注入' &&
    after[0].children.find((c) => c.id === 'writeonly').icon?.key === 'meow-memory.participation.current' &&
    after[0].children.find((c) => c.id === 'active').icon === undefined)
  const postCountBefore = server.calls.filter((c) => c.method === 'POST').length
  await after[0].children.find((c) => c.id === 'writeonly').run()
  check('已选当前模式：静默 no-op（不发请求、不重复 Toast）', server.calls.filter((c) => c.method === 'POST').length === postCountBefore &&
    h.notifications.length === 1)

  // 图标：contextMenu.icon 槽两枚
  check('图标槽已注入 + 两枚 key', h.injectedSlots.includes('contextMenu.icon') &&
    h.iconDefinitions.map((d) => d.definition?.key).join() === 'meow-memory.participation,meow-memory.participation.current' &&
    h.iconDefinitions.every((d) => d.definition?.name === 'contextMenu.icon'))
  check('图标组件产出 svg（react stub）', h.iconDefinitions.every((d) => typeof d.component === 'function' && d.component().type === 'svg'))
  off()
  dispose()
  check('disposer：菜单项与图标都被注销', reg.__disposed === true &&
    h.iconDefinitions.every((d) => d.definition.__disposed === true))
  const bumpsAfterDispose = bumps
  await m.switchParticipation('s1', 'exited', () => {}) // 缓存变化不再让已注销的源通知
  check('disposer：重解析源已断开', bumps === bumpsAfterDispose)
}

// ── 5. 落库失败：回滚 + reject + 不弹成功 Toast ─────────────────────────────
{
  const m = await loadModule()
  const server = makeServer()
  const h = makeCtx()
  const dispose = m.installParticipationMenu(h.ctx)
  const reg = h.registrations[0]
  const actions = await reg.resolve({ sessionId: 's5' }, new AbortController().signal)
  server.failPosts = true
  const err = await actions[0].children.find((c) => c.id === 'exited').run().then(() => null, (e) => e)
  check('失败：run reject（宿主用 failureLabel 提示）', err !== null)
  check('失败：不弹成功 Toast', h.notifications.length === 0)
  const re = await reg.resolve({ sessionId: 's5' }, new AbortController().signal)
  check('失败：乐观更新已回滚（父行回到原模式）', re[0].label === '记忆参与 · 功能全开')
  check('失败：没有落进服务端状态', server.scopes.get('s5')?.dream !== true && server.scopes.get('s5')?.inject !== true)
  dispose()
}

// ── 6. 旧宿主路由（响应无 scope）：退回逐档写正 ──────────────────────────────
{
  const m = await loadModule()
  const server = makeServer({ legacy: true })
  const h = makeCtx()
  const dispose = m.installParticipationMenu(h.ctx)
  const reg = h.registrations[0]
  const actions = await reg.resolve({ sessionId: 's6' }, new AbortController().signal)
  // readonly = inject:false, dream:true（旧路由对 scope 包会误写 dream=false，逐档兜底要纠正它）
  await actions[0].children.find((c) => c.id === 'readonly').run()
  const posts = server.calls.filter((c) => c.method === 'POST')
  check('旧路由兜底：1 次 scope 包 + 2 次逐档', posts.length === 3 && posts[0].body?.scope !== undefined &&
    posts[1].body?.field === 'inject' && posts[1].body?.value === false &&
    posts[2].body?.field === 'dream' && posts[2].body?.value === true,
    JSON.stringify(posts.map((p) => p.body)))
  check('旧路由兜底：服务端最终两档写正', server.scopes.get('s6')?.inject === false && server.scopes.get('s6')?.dream === true,
    JSON.stringify(server.scopes.get('s6')))
  const re = await reg.resolve({ sessionId: 's6' }, new AbortController().signal)
  check('旧路由兜底：重解析为「不自动整理」+ 成功 Toast', re[0].label === '记忆参与 · 不自动整理' && h.notifications.length === 1)
  dispose()
}

// ── 8. 分派器：服务晚到 → 先降级面，服务一到换官方 ─────────────────────────
{
  const m = await loadModule()
  m.setParticipationMenuRetryForTest(5, 40)
  makeServer()
  let menusAvailable = false
  const registrations = []
  const menusObj = {
    register: (contribution) => { registrations.push(contribution); return () => { contribution.__disposed = true } },
    notify: () => {},
  }
  const ctx = {
    get: (name) => (name === 'contextMenus' && menusAvailable ? menusObj : undefined),
    effect: (fn) => fn(),
    slots: {
      inject: (name, fn) => fn(),
      register: () => () => {},
    },
  }
  const dispose = m.startParticipationMenu(ctx)
  check('分派器：服务缺席时先不注册官方菜单', registrations.length === 0)
  menusAvailable = true
  await sleep(40)
  check('分派器：服务晚到 → 有界重试后注册官方子菜单', registrations.length === 1 && registrations[0].id === 'meow-memory.participation')
  dispose()
  check('分派器：disposer 注销官方菜单', registrations[0].__disposed === true)
  const countAfterDispose = registrations.length
  await sleep(20)
  check('分派器：disposer 后不再注册', registrations.length === countAfterDispose)
}

// 无 get 能力（老宿主/受限动态包）：直接起降级面（DOM 桩已就位），不抛
{
  const m = await loadModule()
  makeServer()
  let dispose
  let threw = false
  try { dispose = m.startParticipationMenu({}) } catch { threw = true }
  check('分派器：无 get 能力 → 降级面不抛且返回 disposer', threw === false && typeof dispose === 'function')
  dispose?.()
}

// ── 9. 首答等待：启动对账未落定时 resolve 等首答；signal 中止立即 [] ──────────
{
  const m = await loadModule()
  const pending = []
  globalThis.fetch = (url) => new Promise((resolve) => {
    pending.push(() => resolve({ ok: true, status: 200, json: async () => ({ scopes: [], sessionIds: [], dreamingIds: [] }) }))
  })
  const h = makeCtx()
  const dispose = m.installParticipationMenu(h.ctx)
  const reg = h.registrations[0]
  const result = reg.resolve({ sessionId: 's9' }, new AbortController().signal)
  check('未对账：resolve 返回 Promise（等首答）', typeof result?.then === 'function')
  for (const release of pending) release()
  const actions = await result
  check('首答落地：返回四态子菜单', actions.length === 1 && actions[0].children.length === 4)
  dispose()
}
{
  const m = await loadModule()
  globalThis.fetch = () => new Promise(() => {}) // 永不回来
  const h = makeCtx()
  const dispose = m.installParticipationMenu(h.ctx)
  const reg = h.registrations[0]
  const controller = new AbortController()
  const result = reg.resolve({ sessionId: 's10' }, controller.signal)
  setTimeout(() => controller.abort(), 10)
  const actions = await result
  check('未对账 + 菜单被关（signal 中止）：立即返回 []', Array.isArray(actions) && actions.length === 0)
  dispose()
}

console.log(failed === 0 ? `\nclient-participation-menu: ${passed} passed` : `\nclient-participation-menu: ${passed} passed, ${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
