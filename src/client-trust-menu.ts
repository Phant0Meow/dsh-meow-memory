/**
 * meow-memory — 工作区「…」菜单「信任记忆库」入口（client 端）。
 *
 * 背景：#64 外部记忆库信任门的恢复入口原先是斜杠命令 /meow-trust——它常驻在
 * composer 的 / 菜单里，绝大多数用户一辈子用不到一次，还是那排里唯一一行裸
 * 英文 slug。2026-12-14 猫猫拍板：入口迁到工作区行「…」菜单（那里全是工作区
 * 级动作，语义最贴），斜杠命令整个删掉，不留冗余。
 *
 * 机制：DSH 0.2.x 的官方菜单服务 ctx.contextMenus（target='workspace'，target
 * 值 {workspaceId, displayTitle}）。菜单项状态由宿主路由现查（信任注册表在宿主
 * 目录，客户端不知道）：
 *   - 未信任 → 「信任此工作区的记忆库」，点击 POST 写注册表并弹 Toast；
 *   - 已信任 → 「记忆库已信任 ✓」禁用。
 * 拿不到 contextMenus（旧版 DSH）时什么都不注册，插件其余功能照常。
 *
 * 路径来源：优先用菜单 target 自带的 path（DSH 0.3.0-rc.4 起宿主随 target 给出工作区
 * 目录，见 dsh-client-ui-workspace Rows.tsx 的 workspaceMenuTarget）；更早的宿主退回
 * ctx.workspaces.list 快照的 WorkspaceView.path（canonical host directory path），
 * 客户端不自己拼；宿主侧再校验目录真实存在才写注册表。
 *
 * 服务晚到（#156）：contextMenus 由官方插件 dsh-client-ui-context-menu 提供，它自己
 * 还要等 slots / locale / shortcuts 就绪，冷启动时常常比本插件晚——只在 apply 时取一次
 * 的话，取不到就整个页面生命周期都不注册，工作区菜单里永远只有官方四项。所以入口走
 * startTrustMenu：拿不到服务先不注册，有界轮询，服务一到就补上；轮询到期（真·旧宿主）
 * 打一条 warn 留痕后放弃。workspaces 同理不在安装时固化，resolve 时现取。
 *
 * 图标：官方 contextMenu.icon keyed 槽（没有该槽的版本等不到声明，不抛）。
 */
import { createElement } from 'react'
import { t } from './i18n/index.js'

/** 宿主信任状态/写入路由（同一路由 GET 查、POST 写）。 */
const STATUS_ROUTE = '/meow-memory/trust-status'
/** 菜单图标 key（contextMenu.icon 槽）。 */
const ICON_KEY = 'meow-memory.trust'
/** 菜单项顺序：重命名 100 → 本项 150 → 归档所有会话 250 → 删除 300。 */
const MENU_ORDER = 150

/** contextMenus 服务晚到的有界重试节奏（生产 1s × 30；测试可调）。 */
let menuRetryMs = 1000
let menuRetryMax = 30

/** 测试专用：调整菜单服务晚到重试的节奏与上限。 */
export function setTrustMenuRetryForTest(intervalMs: number, maxAttempts: number): void {
  menuRetryMs = intervalMs
  menuRetryMax = maxAttempts
}

/** 宿主菜单 target（工作区行）的最小结构。 */
interface WorkspaceTarget {
  workspaceId?: unknown
  /** 0.3.0-rc.4 起随 target 给出的工作区目录；更早的宿主没有这个字段。 */
  path?: unknown
}

/** 受限 client ctx 里用到的最小面（可选服务走 ctx.get，不进 inject）。 */
export interface TrustMenuHost {
  get?: (name: string) => unknown
  effect?: (fn: () => () => void, label?: string) => () => void
  slots?: { inject?: (name: string, fn: () => () => void) => () => void; register?: (definition: unknown, component: unknown) => () => void }
}

/** 查询超时：菜单等 resolve 的预算 1000ms，留出余量超时即按未信任展示。 */
const STATUS_TIMEOUT_MS = 800

function pathOfWorkspace(workspaces: unknown, workspaceId: string): string | undefined {
  try {
    const list = (workspaces as { list?: { getSnapshot?: () => unknown } } | undefined)?.list
    const snapshot = list?.getSnapshot?.()
    const items = (snapshot as { items?: unknown } | undefined)?.items
    if (!Array.isArray(items)) return undefined
    for (const item of items) {
      const row = item as { workspaceId?: unknown; path?: unknown }
      if (row.workspaceId === workspaceId && typeof row.path === 'string' && row.path.length > 0) return row.path
    }
  } catch {
    /* 快照不可用 → 本次不提供菜单项（其余菜单项照常） */
  }
  return undefined
}

async function queryStatus(path: string): Promise<{ enabled: boolean; trusted: boolean } | null> {
  try {
    const response = await fetch(`${STATUS_ROUTE}?path=${encodeURIComponent(path)}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const body = await response.json() as { enabled?: unknown; trusted?: unknown }
    return { enabled: body.enabled !== false, trusted: body.trusted === true }
  } catch {
    return null // 查询失败按「未信任」展示：点一下也只是重复写一次幂等注册表
  }
}

async function postTrust(path: string): Promise<boolean> {
  try {
    const response = await fetch(STATUS_ROUTE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    })
    if (!response.ok) return false
    const body = await response.json() as { ok?: unknown }
    return body.ok === true
  } catch {
    return false
  }
}

/** 菜单图标：盾牌（信任语义；fill currentColor 随行配色）。 */
function TrustIcon(): unknown {
  return createElement(
    'svg',
    { viewBox: '0 0 512 512', 'aria-hidden': 'true', focusable: 'false' },
    createElement('path', {
      fill: 'currentColor',
      d: 'M256 32 96 96v96c0 112 64 192 160 232 96-40 160-120 160-232V96L256 32z',
    }),
  )
}

/**
 * 注册工作区菜单「信任记忆库」项（单次尝试）。
 * @param ctx - client 根上下文（可选服务走 ctx.get，不塞 inject 数组）。
 * @returns disposer（注销菜单项与图标）；拿不到 contextMenus / effect 时返回 null
 *   （服务没到或旧宿主没有——是否重试由调用方决定，这里不猜）。
 */
export function installTrustMenu(ctx: TrustMenuHost): (() => void) | null {
  const contextMenus = ctx.get?.('contextMenus') as {
    register?: (contribution: unknown) => () => void
    notify?: (text: string, success: boolean) => void
  } | undefined
  if (contextMenus === undefined || typeof contextMenus.register !== 'function' || typeof ctx.effect !== 'function') {
    return null
  }
  let menuDispose: (() => void) | undefined
  try {
    menuDispose = ctx.effect(() => (contextMenus.register as (contribution: unknown) => () => void)({
      id: 'meow-memory.trust',
      target: 'workspace',
      order: MENU_ORDER,
      resolve: async (target: WorkspaceTarget): Promise<unknown[]> => {
        const workspaceId = typeof target.workspaceId === 'string' ? target.workspaceId : ''
        if (workspaceId.length === 0) return []
        // 旧宿主没有 target.path 时查 workspaces 快照——每次 resolve 现取：该服务也可能
        // 比本插件晚就绪，安装时固化会把「还没到」永久定格成「拿不到路径」。
        const path = (typeof target.path === 'string' && target.path.length > 0 ? target.path : undefined)
          ?? pathOfWorkspace(ctx.get?.('workspaces'), workspaceId)
        if (path === undefined) return []
        const status = await queryStatus(path)
        if (status !== null && !status.enabled) return []
        if (status?.trusted === true) {
          return [{ id: 'trusted', label: t('menu.trusted'), icon: { key: ICON_KEY }, disabled: true }]
        }
        return [{
          id: 'trust',
          label: t('menu.trust'),
          icon: { key: ICON_KEY },
          run: () => {
            void (async () => {
              const ok = await postTrust(path)
              try {
                contextMenus.notify?.(t(ok ? 'menu.trustDone' : 'menu.trustFailed'), ok)
              } catch {
                /* Toast 失败不影响信任结果 */
              }
            })()
          },
        }]
      },
    }), 'meow-memory: workspace trust menu')
  } catch (e) {
    console.warn('[meow-memory] 信任菜单注册失败（入口不可用，其余功能照常）：', e)
  }
  // 图标：keyed 槽；没有该槽的版本 slots.inject 等声明，不抛也不注册。
  let iconDispose: (() => void) | undefined
  try {
    const slots = ctx.slots
    if (slots !== undefined && typeof slots.inject === 'function' && typeof slots.register === 'function') {
      iconDispose = slots.inject('contextMenu.icon', () => (slots.register as (definition: unknown, component: unknown) => () => void)(
        { name: 'contextMenu.icon', key: ICON_KEY },
        TrustIcon,
      ))
    }
  } catch (e) {
    console.warn('[meow-memory] 信任菜单图标注册失败（菜单项无图标，不影响使用）：', e)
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
  }
}

/**
 * 启动工作区「信任记忆库」入口（分派器，#156）：宿主已有 contextMenus → 立即注册；
 * 还没有 → 先不注册，有界轮询，服务一到就补上（冷启动竞态，与「记忆参与」菜单
 * startParticipationMenu 同一套做法）。轮询到期（真·旧宿主）打一条 warn 后放弃。
 * @param ctx - client 根上下文。
 * @returns disposer（停轮询、注销已装上的菜单项与图标）。
 */
export function startTrustMenu(ctx: TrustMenuHost): () => void {
  const official = installTrustMenu(ctx)
  if (official !== null) return official
  let installed: (() => void) | null = null
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  if (typeof ctx?.get === 'function') {
    let attempts = 0
    const tick = (): void => {
      timer = undefined
      if (disposed) return
      attempts++
      try {
        installed = installTrustMenu(ctx)
      } catch (e) {
        console.warn('[meow-memory] 信任菜单注册失败（入口不可用，其余功能照常）：', e)
      }
      if (installed !== null) return
      if (attempts < menuRetryMax) {
        timer = setTimeout(tick, menuRetryMs)
        return
      }
      console.warn(`[meow-memory] 工作区信任菜单：等了 ${attempts} 次仍拿不到 contextMenus 服务，入口不注册（其余功能照常）`)
    }
    timer = setTimeout(tick, menuRetryMs)
  }
  return () => {
    disposed = true
    if (timer !== undefined) clearTimeout(timer)
    try {
      installed?.()
    } catch {
      /* 注销失败不阻塞 */
    }
    installed = null
  }
}
