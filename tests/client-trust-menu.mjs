/**
 * client-trust-menu 测试：工作区「…」菜单「信任记忆库」入口（#64 信任门手动入口）。
 *
 * 锁死的行为：
 * 1. 没有 contextMenus 服务（旧版 DSH）→ 什么都不注册、不抛。
 * 2. 注册项：target='workspace'、order=150、图标 key 走 contextMenu.icon 槽。
 * 3. resolve 状态三分支：未信任→可点项；已信任→disabled；门未启用→不出现。
 * 4. resolve 拿不到工作区路径 / fetch 失败 → 不出现或退化为可点项（不猜已信任）。
 * 5. run：POST 成功/失败各弹对应 Toast；disposer 注销菜单项与图标。
 * 6. 服务晚到（#156）：分派器先不注册，有界轮询，服务一到就注册一次；dispose 后不再注册；
 *    轮询到期放弃。
 * 7. 路径来源：0.3.0-rc.4 起 target 自带 path 优先；旧宿主退回 workspaces 快照（resolve 时现取）。
 *
 * 运行：node tests/client-trust-menu.mjs（内部 esbuild 现场打包源码，保证与 src 同步）。
 */
import { build } from 'esbuild'

let seq = 0
async function loadModule() {
  const { outputFiles } = await build({
    entryPoints: ['src/client-trust-menu.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    // 图标组件用 createElement；测试只验证注册契约，不需要真 React 渲染。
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
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

const WS = 'D:/ws-one'

/** fetch mock：按用例替换 behavior。 */
function installFetch(behavior) {
  globalThis.fetch = async (url, init = {}) => behavior({ url: String(url), method: init.method ?? 'GET', body: init.body })
}

function makeCtx({ menus = true, workspaces = true, fetchBehavior } = {}) {
  // menus / workspaces 可以传函数：每次 get 现算（模拟服务比插件晚就绪）
  const live = (flag) => (typeof flag === 'function' ? flag() : flag)
  const registrations = []
  const notifications = []
  const iconDefinitions = []
  const injectedSlots = []
  const effectDisposers = []
  const ctx = {
    get: (name) => {
      if (name === 'contextMenus' && live(menus)) {
        return {
          register: (contribution) => {
            registrations.push(contribution)
            return () => { contribution.__disposed = true }
          },
          notify: (text, success) => { notifications.push({ text, success }) },
        }
      }
      if (name === 'workspaces' && live(workspaces)) {
        return {
          list: {
            getSnapshot: () => ({
              items: [
                { workspaceId: 'w1', path: WS, title: 'ws-one' },
                { workspaceId: 'w2', path: 'D:/ws-two', title: 'ws-two' },
              ],
            }),
          },
        }
      }
      return undefined
    },
    effect: (fn) => {
      const dispose = fn()
      effectDisposers.push(dispose)
      return dispose
    },
    slots: {
      inject: (name, fn) => { injectedSlots.push(name); return fn() },
      register: (definition) => { iconDefinitions.push(definition); return () => {} },
    },
  }
  if (fetchBehavior !== undefined) installFetch(fetchBehavior)
  return { ctx, registrations, notifications, iconDefinitions, injectedSlots, effectDisposers }
}

const m = await loadModule()
console.log('=== client-trust-menu ===')

// ── 1. 旧版宿主（无 contextMenus）：静默不注册 ─────────────────────────────
{
  const { ctx, registrations, effectDisposers } = makeCtx({ menus: false })
  let threw = false
  let dispose
  check('无 contextMenus：单次安装返回 null（重不重试由分派器决定）', m.installTrustMenu(ctx) === null)
  try {
    dispose = m.startTrustMenu(ctx)
  } catch {
    threw = true
  }
  check('无 contextMenus：分派器不抛且返回 disposer', threw === false && typeof dispose === 'function')
  check('无 contextMenus：不注册菜单项', registrations.length === 0 && effectDisposers.length === 0)
  dispose()
}

// ── 2. 注册契约 ────────────────────────────────────────────────────────────
{
  const { ctx, registrations, iconDefinitions, injectedSlots } = makeCtx({
    fetchBehavior: async () => ({ ok: true, json: async () => ({ enabled: true, trusted: false }) }),
  })
  m.installTrustMenu(ctx)
  const reg = registrations[0]
  check('注册一项：id/target/order', reg?.id === 'meow-memory.trust' && reg?.target === 'workspace' && reg?.order === 150,
    JSON.stringify({ id: reg?.id, target: reg?.target, order: reg?.order }))
  check('图标槽已注入', injectedSlots.includes('contextMenu.icon'))
  check('图标注册 key', iconDefinitions[0]?.name === 'contextMenu.icon' && iconDefinitions[0]?.key === 'meow-memory.trust',
    JSON.stringify(iconDefinitions[0]))
}

// ── 3. resolve 三分支 ──────────────────────────────────────────────────────
async function resolveWith(behavior, workspaceId = 'w1') {
  const { ctx, registrations } = makeCtx({ fetchBehavior: behavior })
  m.installTrustMenu(ctx)
  return registrations[0].resolve({ workspaceId, displayTitle: 'ws-one' })
}

{
  const items = await resolveWith(async () => ({ ok: true, json: async () => ({ enabled: true, trusted: false }) }))
  check('未信任：一项可点（id/label/icon/run）', items.length === 1 && items[0].id === 'trust' &&
    items[0].label === '信任此工作区的记忆库' && items[0].icon?.key === 'meow-memory.trust' &&
    items[0].disabled !== true && typeof items[0].run === 'function', JSON.stringify(items))

  const trusted = await resolveWith(async () => ({ ok: true, json: async () => ({ enabled: true, trusted: true }) }))
  check('已信任：一项 disabled', trusted.length === 1 && trusted[0].id === 'trusted' && trusted[0].disabled === true &&
    trusted[0].label === '记忆库已信任 ✓', JSON.stringify(trusted))

  const gatedOff = await resolveWith(async () => ({ ok: true, json: async () => ({ enabled: false, trusted: false }) }))
  check('门未启用：不出现', gatedOff.length === 0)

  const unknown = await resolveWith(async () => ({ ok: true, json: async () => ({ enabled: true, trusted: false }) }), 'nope')
  check('未知工作区：不出现', unknown.length === 0)

  const fetchDown = await resolveWith(async () => { throw new Error('network down') })
  check('fetch 失败：退化为可点项（不猜已信任）', fetchDown.length === 1 && fetchDown[0].id === 'trust' && fetchDown[0].disabled !== true)

  const httpFail = await resolveWith(async () => ({ ok: false, json: async () => ({}) }))
  check('状态路由非 2xx：退化为可点项', httpFail.length === 1 && httpFail[0].id === 'trust')
}

// ── 4. run：POST 结果与 Toast ──────────────────────────────────────────────
{
  const calls = []
  const { ctx, registrations, notifications } = makeCtx({
    fetchBehavior: async ({ url, method, body }) => {
      calls.push({ url, method, body })
      if (method === 'POST') return { ok: true, json: async () => ({ ok: true, trusted: true }) }
      return { ok: true, json: async () => ({ enabled: true, trusted: false }) }
    },
  })
  m.installTrustMenu(ctx)
  const items = await registrations[0].resolve({ workspaceId: 'w1' })
  items[0].run()
  await tick()
  const post = calls.find((c) => c.method === 'POST')
  check('run：POST 到信任路由且带路径', post?.url === '/meow-memory/trust-status' &&
    JSON.parse(post.body ?? '{}').path === WS, JSON.stringify(post))
  check('run：成功 → 成功 Toast', notifications.length === 1 && notifications[0].success === true &&
    notifications[0].text.includes('已信任此工作区的记忆库'), JSON.stringify(notifications))
}

{
  const { ctx, registrations, notifications } = makeCtx({
    fetchBehavior: async ({ method }) => {
      if (method === 'POST') return { ok: false, json: async () => ({ ok: false }) }
      return { ok: true, json: async () => ({ enabled: true, trusted: false }) }
    },
  })
  m.installTrustMenu(ctx)
  const items = await registrations[0].resolve({ workspaceId: 'w1' })
  items[0].run()
  await tick()
  check('run：失败 → 失败 Toast', notifications.length === 1 && notifications[0].success === false &&
    notifications[0].text.includes('信任失败'), JSON.stringify(notifications))
}

// ── 5. disposer：注销菜单项与图标 ─────────────────────────────────────────
{
  const { ctx, registrations } = makeCtx({
    fetchBehavior: async () => ({ ok: true, json: async () => ({ enabled: true, trusted: false }) }),
  })
  const dispose = m.installTrustMenu(ctx)
  dispose()
  check('disposer：菜单项被注销', registrations[0]?.__disposed === true)
}

/** 接住 console.warn：放弃重试时要有留痕，同时不让测试输出变脏。 */
async function captureWarn(run) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')) }
  try {
    await run(warnings)
  } finally {
    console.warn = original
  }
  return warnings
}

// ── 6. 服务晚到（#156 冷启动竞态）：分派器有界轮询 ──────────────────────────
// contextMenus 由官方插件提供、要等 slots / locale / shortcuts 就绪，冷启动时常比本插件晚；
// 原先只在 apply 时取一次，取不到就整个页面生命周期都不注册。
{
  const m2 = await loadModule() // 独立模块实例：重试节奏的测试旋钮不影响其他用例
  m2.setTrustMenuRetryForTest(2, 50)
  let menusAvailable = false
  const { ctx, registrations, effectDisposers } = makeCtx({ menus: () => menusAvailable })
  const warnings = await captureWarn(async () => {
    const dispose = m2.startTrustMenu(ctx)
    check('服务缺席：分派器先不注册，返回 disposer', registrations.length === 0 && typeof dispose === 'function')
    await sleep(15)
    check('服务缺席：轮询期间不注册', registrations.length === 0)
    menusAvailable = true
    await sleep(15)
    check('服务晚到：有界重试后注册一次（#156）', registrations.length === 1 && registrations[0].id === 'meow-memory.trust',
      `registrations=${registrations.length}`)
    await sleep(10)
    check('服务到达后不重复注册', registrations.length === 1)
    dispose()
    check('服务晚到：disposer 注销已装上的菜单项', registrations[0]?.__disposed === true && effectDisposers.length === 1)
    const count = registrations.length
    await sleep(10)
    check('dispose 后不再注册', registrations.length === count)
  })
  check('中途正常装上：不告警', warnings.length === 0, warnings.join(' | '))
}
{
  const m2 = await loadModule()
  m2.setTrustMenuRetryForTest(1, 3)
  const { ctx, registrations } = makeCtx({ menus: false })
  await captureWarn(async () => {
    m2.startTrustMenu(ctx)() // 返回值即 disposer
    await sleep(10)
    check('dispose 在服务到达前：之后不再注册', registrations.length === 0)
  })
}
{
  const m2 = await loadModule()
  m2.setTrustMenuRetryForTest(1, 3)
  let menusAvailable = false
  const { ctx, registrations } = makeCtx({ menus: () => menusAvailable })
  const warnings = await captureWarn(async () => {
    const dispose = m2.startTrustMenu(ctx)
    for (let i = 0; i < 10; i++) await sleep(5) // 每轮至少跨一个定时器阶段：机器再卡，3 次 1ms 重试也一定先跑完，再放服务进来
    check('服务始终不来：到上限放弃，不注册（真·旧宿主）', registrations.length === 0)
    menusAvailable = true
    await sleep(10)
    check('放弃后服务才到也不再注册', registrations.length === 0)
    dispose()
  })
  check('放弃时留一条 warn（区分旧宿主与注入没拿到）', warnings.filter((w) => w.includes('contextMenus')).length === 1,
    warnings.join(' | '))
}

// ── 7. 路径来源：target.path 优先；旧宿主退回 workspaces 快照（resolve 时现取）──
{
  // DSH 0.3.0-rc.4 起 target 自带 path：workspaces 服务缺席也照常出菜单项
  const calls = []
  const { ctx, registrations } = makeCtx({
    workspaces: false,
    fetchBehavior: async ({ method, body }) => {
      calls.push({ method, body })
      return method === 'POST'
        ? { ok: true, json: async () => ({ ok: true, trusted: true }) }
        : { ok: true, json: async () => ({ enabled: true, trusted: false }) }
    },
  })
  m.installTrustMenu(ctx)
  const items = await registrations[0].resolve({ workspaceId: 'w1', path: WS, displayTitle: 'ws-one' })
  check('target.path：workspaces 服务缺席也出菜单项', items.length === 1 && items[0].id === 'trust', JSON.stringify(items))
  items[0].run()
  await tick()
  const post = calls.find((c) => c.method === 'POST')
  check('target.path：POST 带的是 target 给的目录', JSON.parse(post?.body ?? '{}').path === WS, JSON.stringify(post))
}
{
  // 旧宿主（target 无 path）：workspaces 在安装之后才就绪——resolve 时现取，不算拿不到
  let workspacesReady = false
  const { ctx, registrations } = makeCtx({
    workspaces: () => workspacesReady,
    fetchBehavior: async () => ({ ok: true, json: async () => ({ enabled: true, trusted: false }) }),
  })
  m.installTrustMenu(ctx)
  const before = await registrations[0].resolve({ workspaceId: 'w1', displayTitle: 'ws-one' })
  check('旧宿主：workspaces 未就绪时不出现（不猜路径）', before.length === 0)
  workspacesReady = true
  const after = await registrations[0].resolve({ workspaceId: 'w1', displayTitle: 'ws-one' })
  check('旧宿主：workspaces 就绪后出现（resolve 时现取，#156）', after.length === 1 && after[0].id === 'trust',
    JSON.stringify(after))
}

console.log(failed === 0 ? `\nclient-trust-menu: ${passed} passed` : `\nclient-trust-menu: ${passed} passed, ${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1
