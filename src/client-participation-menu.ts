/**
 * meow-memory — 会话行「…」菜单「记忆参与」官方子菜单（client 端，v0.38.0）。
 *
 * 背景：v0.30.0 起「记忆参与」是克隆宿主菜单项的 DOM 硬塞进去的，点击弹插件自绘
 * 面板——当时不赌宿主 Menu 的嵌套支持。DSH 0.2.x 起官方菜单服务 contextMenus 的
 * MenuAction 自带 children（子菜单，母行带向右箭头，悬停/聚焦/点击/→ 都能展开），
 * 内置的「在应用中打开」就是 target='session' + order=500 + children。2026-12-20
 * 猫猫拍板：记忆参与也改成这个样子——子菜单里四态单选。
 *
 * 机制（与 client-trust-menu.ts 同一套官方服务）：
 *   - 注册项 id='meow-memory.participation'，target='session'，order=550——会话行菜单
 *     的原生排布是 置顶100 / 重命名200 / 已读250 / 分叉300 / 复制ID 450 / 在应用中
 *     打开 500 / 归档 600，本项紧跟「在应用中打开」，与它同组同为子菜单；
 *   - resolve 同步读共享门控缓存（client-memory-scope.ts）：母行「记忆参与 · <当前
 *     模式>」+ 四个子项（功能全开 / 不自动注入 / 不自动整理 / 只用工具），当前模式
 *     的子项带勾图标。宿主给每个提供方的准备预算只有 1s（超时即丢弃并提示失败），
 *     所以绝不在这里等网络——只有「菜单比启动对账先打开」那一瞬才等首答（封顶
 *     FIRST_SYNC_WAIT_MS）；
 *   - observe 给宿主一个重解析源：门控缓存变化 / 界面语言切换都通知一次，开着的
 *     菜单原地换行（同步 resolve 不闪、不关菜单）；
 *   - 选子项 → POST { sessionId, scope }（两档一次写完），乐观更新缓存，失败回滚并
 *     reject（宿主用 failureLabel 弹失败提示），成功弹 Toast；
 *   - contextMenus 服务可能比本插件晚就绪（#32/#33 冷启动竞态同款：菜单服务依赖
 *     locale/shortcuts）：拿不到时先起旧宿主降级面（DOM 注入 + 面板），有界轮询，
 *     服务一到就拆降级面换官方子菜单；老 DSH 轮询到期后留在降级面。
 *
 * 图标：官方 contextMenu.icon keyed 槽（月牙=入口，勾=当前模式；没有该槽的版本
 * 等不到声明，不抛）。
 */
import { createElement } from 'react'
import { startDreamSkipManager } from './client-dream-skip.ts'
import {
  PARTICIPATION_GATES,
  PARTICIPATION_STATES,
  SCOPE_ROUTE,
  applyScopePatch,
  participationLabel,
  participationState,
  participationStateLabel,
  readScope,
  scopesSynced,
  startScopeSync,
  subscribeScopeChanges,
  whenScopesSynced,
} from './client-memory-scope.ts'
import type { ParticipationState } from './client-memory-scope.ts'
import { onUiLocaleChange, t } from './i18n/index.js'

/** 测试接点：界面语言（生产代码读 DSH locale 服务）。 */
export { setUiLocaleForTest, getUiLocale } from './i18n/index.js'

/** 宿主菜单贡献项 id / 会话行菜单里的排序（见文件头）/ 两个图标 key。 */
export const CONTRIBUTION_ID = 'meow-memory.participation'
export const MENU_ORDER = 550
export const ICON_KEY = 'meow-memory.participation'
export const ICON_CURRENT_KEY = 'meow-memory.participation.current'

/** 首次对账没回来时菜单最多等多久（宿主准备预算 1000ms，留足余量）。 */
export const FIRST_SYNC_WAIT_MS = 400

/** contextMenus 服务晚到的有界重试节奏（生产 1s × 30；测试可调）。 */
let menuRetryMs = 1000
let menuRetryMax = 30

/** 测试专用：调整菜单服务晚到重试的节奏与上限。 */
export function setParticipationMenuRetryForTest(intervalMs: number, maxAttempts: number): void {
  menuRetryMs = intervalMs
  menuRetryMax = maxAttempts
}

/** 宿主 MenuAction 的最小结构（不 import 官方包：插件对宿主零硬依赖，结构化类型即可）。 */
export interface MenuActionLike {
  readonly id: string
  readonly label: string
  readonly icon?: { readonly key: string }
  readonly disabled?: boolean
  readonly failureLabel?: string
  readonly children?: readonly MenuActionLike[]
  readonly run?: () => void | Promise<void>
}

interface ContextMenusLike {
  register?: (contribution: unknown) => () => void
  notify?: (text: string, success: boolean) => void
}

/** 受限 client ctx 里用到的最小面（探测式取用，绝不进 inject）。 */
export interface ParticipationMenuHost {
  get?: (name: string) => unknown
  effect?: (fn: () => () => void, label?: string) => () => void
  slots?: { inject?: (name: string, fn: () => () => void) => () => void; register?: (definition: unknown, component: unknown) => () => void }
}

/** 宿主重解析源的最小结构：getSnapshot + subscribe（通知即重新 resolve，值本身不用）。 */
interface ReResolveSource {
  readonly getSnapshot: () => number
  readonly subscribe: (listener: () => void) => () => void
}

/**
 * 某会话的菜单动作：一项带子菜单的「记忆参与」。
 * @param sessionId - 菜单目标会话。
 * @param run - 选了某个模式后的执行回调（子项的 run）。
 * @returns 单元素数组（宿主按数组拼菜单）；无有效会话 id 返回空数组。
 */
export function buildParticipationActions(
  sessionId: string,
  run: (mode: ParticipationState) => Promise<void>,
): MenuActionLike[] {
  if (sessionId.length === 0) return []
  const scope = readScope(sessionId)
  const current = participationState(scope)
  return [{
    id: 'participation',
    label: participationLabel(scope),
    icon: { key: ICON_KEY },
    children: PARTICIPATION_STATES.map((mode) => ({
      id: mode,
      label: participationStateLabel(mode),
      failureLabel: t('part.modeFailed'),
      // 当前模式打勾；不置灰——置灰读起来像「这一档不可用」，而 macOS/VS Code 的
      // 惯例是选中项保持可点（点了是静默 no-op，见 switchParticipation）。
      ...(mode === current ? { icon: { key: ICON_CURRENT_KEY } } : {}),
      run: () => run(mode),
    })),
  }]
}

/**
 * 把两档写进宿主：优先 { sessionId, scope }（v0.38.0 路由一次写完）。响应里没有
 * scope 字段 = 宿主侧还是旧路由（只认 { field, value }，会把这包请求当成
 * { skip: false } 记到 dream 档）——页面刷新了而宿主插件没重载时会这样；退回逐档
 * POST 把两档写正。
 */
async function postScope(sessionId: string, gates: { readonly inject: boolean; readonly dream: boolean }): Promise<void> {
  const post = (body: unknown): Promise<Response> =>
    fetch(SCOPE_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const resp = await post({ sessionId, scope: gates })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  const body = await resp.json().catch(() => ({})) as { ok?: unknown; scope?: unknown }
  if (body.ok !== true) throw new Error('scope write rejected')
  if (body.scope !== undefined) return
  for (const [field, value] of [['inject', gates.inject], ['dream', gates.dream]] as const) {
    const single = await post({ sessionId, field, value })
    if (!single.ok) throw new Error(`HTTP ${single.status}`)
  }
}

/**
 * 切换某会话的参与模式：乐观更新共享缓存 → 落库 → 失败回滚并 reject（宿主拿子项的
 * failureLabel 弹失败提示）；成功弹 Toast。已是该模式时静默 no-op（不发请求）。
 * 写档（skip_write）不参与模式命名，切模式不碰它。
 */
export async function switchParticipation(
  sessionId: string,
  mode: ParticipationState,
  notify?: (text: string, success: boolean) => void,
): Promise<void> {
  const gates = PARTICIPATION_GATES[mode]
  if (participationState(readScope(sessionId)) === mode) return
  const before = readScope(sessionId)
  applyScopePatch(sessionId, gates)
  try {
    await postScope(sessionId, gates)
  } catch (error) {
    applyScopePatch(sessionId, { inject: before.inject, dream: before.dream })
    throw error
  }
  notify?.(t('part.modeDone', { mode: participationStateLabel(mode) }), true)
}

/** 菜单图标：月牙（与 DOM 注入时代同一枚）。 */
function MoonIcon(): unknown {
  return createElement(
    'svg',
    { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
    createElement('path', { fill: 'currentColor', d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }),
  )
}

/** 子菜单「当前模式」图标：对勾（fill currentColor 随行配色；尺寸由宿主 .itemIcon 定）。 */
function CheckIcon(): unknown {
  return createElement(
    'svg',
    { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
    createElement('path', { fill: 'currentColor', d: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z' }),
  )
}

function contextMenusOf(ctx: ParticipationMenuHost | undefined): ContextMenusLike | null {
  if (ctx === undefined || typeof ctx.get !== 'function') return null
  const menus = ctx.get('contextMenus') as ContextMenusLike | null | undefined
  if (menus === null || menus === undefined || typeof menus.register !== 'function') return null
  return menus
}

/** 重解析源：门控缓存变化 / 界面语言切换 → 版本号 +1 并通知。@returns 源与清理函数。 */
function createReResolveSource(): { readonly source: ReResolveSource; readonly dispose: () => void } {
  let version = 0
  const listeners = new Set<() => void>()
  const bump = (): void => {
    version++
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[meow-memory] 菜单重解析订阅者异常：', error)
      }
    }
  }
  const stopScope = subscribeScopeChanges(bump)
  // onUiLocaleChange 注册时会立刻回调一次当前语言——此刻还没有订阅者，空转无害。
  const stopLocale = onUiLocaleChange(bump)
  return {
    source: {
      getSnapshot: () => version,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    dispose: () => {
      stopScope()
      stopLocale()
      listeners.clear()
    },
  }
}

/**
 * 经官方菜单服务注册「记忆参与」子菜单（会话行菜单 + 行右键 + 标题右键）。
 * @param ctx - client 根上下文（可选服务走 ctx 软取，不进 inject）。
 * @returns disposer（注销菜单项、图标、门控同步）；拿不到 contextMenus / effect 时
 *   返回 null（调用方决定降级，这里不猜）。
 */
export function installParticipationMenu(ctx: ParticipationMenuHost): (() => void) | null {
  const contextMenus = contextMenusOf(ctx)
  if (contextMenus === null || typeof ctx.effect !== 'function') return null
  const stopSync = startScopeSync()
  const reResolve = createReResolveSource()
  const notify = (text: string, success: boolean): void => {
    try {
      contextMenus.notify?.(text, success)
    } catch {
      /* Toast 失败不影响切换结果 */
    }
  }
  let menuDispose: (() => void) | undefined
  try {
    menuDispose = ctx.effect(() => (contextMenus.register as (contribution: unknown) => () => void)({
      id: CONTRIBUTION_ID,
      target: 'session',
      order: MENU_ORDER,
      observe: () => [reResolve.source],
      resolve: (target: { sessionId?: unknown }, signal: AbortSignal) => {
        const sessionId = typeof target.sessionId === 'string' ? target.sessionId : ''
        const actions = (): MenuActionLike[] => buildParticipationActions(sessionId, (mode) => switchParticipation(sessionId, mode, notify))
        // 已对账过 → 同步返回：宿主对异步 resolve 会先清空本提供方的行再等结果（菜单
        // 开着时原地重解析会闪一下），同步返回则无感换行。
        if (scopesSynced()) return actions()
        return whenScopesSynced(FIRST_SYNC_WAIT_MS, signal).then(() => (signal.aborted ? [] : actions()))
      },
    }), 'meow-memory: session participation menu')
  } catch (e) {
    console.warn('[meow-memory] 记忆参与菜单注册失败（入口退回旧版面板，其余功能照常）：', e)
    reResolve.dispose()
    stopSync()
    return null
  }
  // 图标：keyed 槽，两枚不同 key 共存；没有该槽的版本 slots.inject 等不到声明，不抛也不注册。
  let iconDispose: (() => void) | undefined
  try {
    const slots = ctx.slots
    if (slots !== undefined && typeof slots.inject === 'function' && typeof slots.register === 'function') {
      iconDispose = slots.inject('contextMenu.icon', () => {
        const disposers = ([[ICON_KEY, MoonIcon], [ICON_CURRENT_KEY, CheckIcon]] as const).map(([key, component]) =>
          (slots.register as (definition: unknown, component: unknown) => () => void)({ name: 'contextMenu.icon', key }, component))
        return () => {
          for (const dispose of disposers) dispose()
        }
      })
    }
  } catch (e) {
    console.warn('[meow-memory] 记忆参与菜单图标注册失败（菜单项无图标，不影响使用）：', e)
  }
  return () => {
    try {
      menuDispose?.()
    } catch {
      /* 注销失败不阻塞 */
    }
    try {
      iconDispose?.()
    } catch {
      /* 同上 */
    }
    reResolve.dispose()
    stopSync()
  }
}

/**
 * 启动「记忆参与」入口（分派器）：宿主有 contextMenus → 官方子菜单；没有 → 旧宿主
 * 降级面（DOM 注入 + 面板）。ctx 有 get 能力却拿不到菜单服务时，服务可能只是晚到
 * （#32/#33 冷启动竞态同款）——先起降级面保证入口可用，再有界轮询：服务一到就拆
 * 降级面换官方子菜单；轮询到期（真·老宿主）留在降级面。两条路同一时刻只走一条，
 * 菜单里绝不会出现两个「记忆参与」。
 * @param ctx - client 根上下文。
 * @returns disposer（停轮询、注销当前在用的那条路）。
 */
export function startParticipationMenu(ctx: ParticipationMenuHost): () => void {
  const official = installParticipationMenu(ctx)
  if (official !== null) return official
  let disposeLegacy: (() => void) | null = null
  try {
    disposeLegacy = startDreamSkipManager()
  } catch (e) {
    console.warn('[meow-memory] 记忆参与入口启动失败（该入口不可用，其余功能照常）：', e)
    disposeLegacy = null
  }
  let officialDispose: (() => void) | null = null
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  if (typeof ctx?.get === 'function') {
    let attempts = 0
    const tick = (): void => {
      timer = undefined
      if (disposed) return
      attempts++
      let installed: (() => void) | null = null
      try {
        installed = installParticipationMenu(ctx)
      } catch (e) {
        console.warn('[meow-memory] 记忆参与菜单注册失败（保留旧版面板）：', e)
      }
      if (installed !== null) {
        officialDispose = installed
        disposeLegacy?.()
        disposeLegacy = null
        return
      }
      if (attempts >= menuRetryMax) return // 封顶放弃：真·老宿主，留在降级面
      timer = setTimeout(tick, menuRetryMs)
    }
    timer = setTimeout(tick, menuRetryMs)
  }
  return () => {
    disposed = true
    if (timer !== undefined) clearTimeout(timer)
    disposeLegacy?.()
    officialDispose?.()
    disposeLegacy = null
    officialDispose = null
  }
}
