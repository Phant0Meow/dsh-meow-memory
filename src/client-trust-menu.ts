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
 * 路径来源：ctx.workspaces.list 快照的 WorkspaceView.path（canonical host
 * directory path），客户端不自己拼；宿主侧再校验目录真实存在才写注册表。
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

/** 宿主菜单 target（工作区行）的最小结构。 */
interface WorkspaceTarget {
  workspaceId?: unknown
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
 * 注册工作区菜单「信任记忆库」项。
 * @param ctx - client 根上下文（可选服务走 ctx.get，不塞 inject 数组）。
 * @returns disposer（注销菜单项与图标）。
 */
export function installTrustMenu(ctx: {
  get?: (name: string) => unknown
  effect?: (fn: () => () => void, label?: string) => () => void
  slots?: { inject?: (name: string, fn: () => () => void) => () => void; register?: (definition: unknown, component: unknown) => () => void }
}): () => void {
  const contextMenus = ctx.get?.('contextMenus') as {
    register?: (contribution: unknown) => () => void
    notify?: (text: string, success: boolean) => void
  } | undefined
  if (contextMenus === undefined || typeof contextMenus.register !== 'function' || typeof ctx.effect !== 'function') {
    return () => {}
  }
  const workspaces = ctx.get?.('workspaces')
  let menuDispose: (() => void) | undefined
  try {
    menuDispose = ctx.effect(() => (contextMenus.register as (contribution: unknown) => () => void)({
      id: 'meow-memory.trust',
      target: 'workspace',
      order: MENU_ORDER,
      resolve: async (target: WorkspaceTarget): Promise<unknown[]> => {
        const workspaceId = typeof target.workspaceId === 'string' ? target.workspaceId : ''
        if (workspaceId.length === 0) return []
        const path = pathOfWorkspace(workspaces, workspaceId)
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
