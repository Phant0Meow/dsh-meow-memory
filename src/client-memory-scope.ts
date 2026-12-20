/**
 * meow-memory — 记忆参与门控的客户端状态源（v0.38.0 从 client-dream-skip.ts 抽出）。
 *
 * 「记忆参与」现在有两个界面（选哪个见 client-participation-menu.ts 的分派器）：
 *   - 官方子菜单（宿主有 contextMenus 服务）：菜单项由宿主 React 渲染，每次打开 /
 *     每次状态变化都重新 resolve，插件不持有 DOM；
 *   - DOM 注入 + 浮层（旧宿主降级，client-dream-skip.ts）：原位改写宿主菜单项的文本。
 * 两个界面读写的必须是同一份门控缓存，所以把「缓存 + 启动对账 + 共享轮询增量」抽到
 * 本模块：任一界面改了状态，另一方（以及同页其它订阅者）立刻看到。
 *
 * 数据面不变：挂载时 GET /meow-memory/skip-dreams 全量对账 + 订阅共享轮询的 scope
 * 事件（同实例多标签页即时同步；跨实例浏览器标签靠重连对账补齐）。
 * 本模块零 DOM 依赖，可单测。
 */

import { subscribeDreamEvents } from './client-dream-events.ts'
import { t } from './i18n/index.js'
import type { UiKey } from './i18n/index.js'

/** 宿主门控路由（GET 全量快照 / POST 写档）。 */
export const SCOPE_ROUTE = '/meow-memory/skip-dreams'

/** 三档门控：dream=跳过整理 / inject=停止读入 / write=停止写入（true = 该能力已停用）。 */
export interface MemoryScope {
  dream: boolean
  inject: boolean
  write: boolean
}

/** 窗口门控汇总：两开关（自动注入/自动整理）的 4 种组合全部命名。
 *  写档（skip_write）不参与命名——菜单不露出，仅工作区停用与存量数据仍生效。 */
export type ParticipationState = 'active' | 'writeonly' | 'readonly' | 'exited'

/** 子菜单里的模式顺序（全开 → 逐项关 → 全关）。 */
export const PARTICIPATION_STATES: readonly ParticipationState[] = ['active', 'writeonly', 'readonly', 'exited']

const PART_STATE_KEYS: Record<ParticipationState, UiKey> = {
  active: 'part.state.active',
  writeonly: 'part.state.writeonly',
  readonly: 'part.state.readonly',
  exited: 'part.state.exited',
}

/** 各参与模式对应的两个自动档取值（true = 该能力已停用）。写档不参与命名，切模式不碰它。 */
export const PARTICIPATION_GATES: Readonly<Record<ParticipationState, { readonly inject: boolean; readonly dream: boolean }>> = {
  active: { inject: false, dream: false },
  writeonly: { inject: true, dream: false }, // 停止读入 + 照常整理：只往库里写，不被记忆影响
  readonly: { inject: false, dream: true }, // 照常读入 + 跳过整理：用记忆但不再整理
  exited: { inject: true, dream: true },
}

export function participationState(scope: MemoryScope): ParticipationState {
  const { dream, inject } = scope
  if (!inject && !dream) return 'active'
  if (inject && !dream) return 'writeonly'
  if (!inject && dream) return 'readonly'
  return 'exited'
}

/** 模式名（三语）。 */
export function participationStateLabel(state: ParticipationState): string {
  return t(PART_STATE_KEYS[state])
}

/** 菜单项文案：主文案 + 状态后缀（四态全命名，含默认态「功能全开」）。 */
export function participationLabel(scope: MemoryScope): string {
  return `${t('part.menu')} · ${participationStateLabel(participationState(scope))}`
}

// ── 门控缓存（模块内可变）───────────────────────────────────────────────────
const scopes = new Map<string, MemoryScope>()
type ScopeListener = (sessionId: string) => void
const listeners = new Set<ScopeListener>()
/** 首次对账是否已落定（成功或失败都算：路由不可用的宿主不能让菜单一直等）。 */
let synced = false
let firstSync: Promise<void> | null = null

function notify(sessionId: string): void {
  for (const listener of [...listeners]) {
    try {
      listener(sessionId)
    } catch (error) {
      console.error('[meow-memory] 门控状态订阅者异常：', error)
    }
  }
}

export function readScope(sessionId: string): MemoryScope {
  return scopes.get(sessionId) ?? { dream: false, inject: false, write: false }
}

/** 写某会话的某档；值没变不通知。@returns 是否发生了变化。 */
export function writeScopeField(sessionId: string, field: keyof MemoryScope, value: boolean): boolean {
  return applyScopePatch(sessionId, { [field]: value })
}

/** 一次写多档（切模式 = 同时改 inject + dream）；没有任何一档变化不通知。@returns 是否发生了变化。 */
export function applyScopePatch(sessionId: string, patch: Partial<MemoryScope>): boolean {
  const cur = readScope(sessionId)
  const next: MemoryScope = {
    dream: patch.dream ?? cur.dream,
    inject: patch.inject ?? cur.inject,
    write: patch.write ?? cur.write,
  }
  if (next.dream === cur.dream && next.inject === cur.inject && next.write === cur.write) return false
  scopes.set(sessionId, next)
  notify(sessionId)
  return true
}

/** 订阅门控变化（启动对账的增量 + 事件 + 本页写入都走这里）。@returns 取消订阅。 */
export function subscribeScopeChanges(listener: ScopeListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function scopesSynced(): boolean {
  return synced
}

/**
 * 全量对账：GET 合并快照重建缓存。只对「值真的变了」的会话发通知——首轮把库里几百
 * 个存量门控当增量广播是纯冗余（各界面挂载时各自读缓存即可）。
 */
export function refreshScopes(): Promise<void> {
  const run = (async (): Promise<void> => {
    try {
      const response = await fetch(SCOPE_ROUTE, { cache: 'no-store' })
      if (!response.ok) return
      const data = await response.json() as { sessionIds?: unknown; scopes?: unknown }
      const next = new Map<string, MemoryScope>()
      if (Array.isArray(data.scopes)) {
        for (const sc of data.scopes as Array<{ sessionId?: unknown; dream?: unknown; inject?: unknown; write?: unknown }>) {
          if (typeof sc.sessionId !== 'string') continue
          next.set(sc.sessionId, { dream: sc.dream === true, inject: sc.inject === true, write: sc.write === true })
        }
      } else if (Array.isArray(data.sessionIds)) {
        // 旧形态兜底（不应发生：client/host 同版本发布）
        for (const id of data.sessionIds) {
          if (typeof id === 'string') next.set(id, { dream: true, inject: false, write: false })
        }
      }
      const changed = new Set<string>()
      for (const [sessionId, scope] of next) {
        const cur = readScope(sessionId)
        if (scope.dream === cur.dream && scope.inject === cur.inject && scope.write === cur.write) continue
        scopes.set(sessionId, scope)
        changed.add(sessionId)
      }
      for (const sessionId of [...scopes.keys()]) {
        if (next.has(sessionId)) continue
        scopes.delete(sessionId)
        changed.add(sessionId)
      }
      for (const sessionId of changed) notify(sessionId)
    } catch {
      // 路由不可用（旧版本 host / webServer 缺失）：静默降级，写入会失败回滚——
      // 比整个功能消失更可诊断。
    } finally {
      synced = true
    }
  })()
  firstSync ??= run
  return run
}

/**
 * 等首次对账落定（菜单第一次打开、而启动对账还没回来时用）：对账完成 / 超时 /
 * 菜单被关（signal 中止）三者先到先 settle，永不 reject。
 */
export function whenScopesSynced(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (synced) return Promise.resolve()
  const pending = firstSync ?? refreshScopes()
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    signal?.addEventListener('abort', finish, { once: true })
    if (signal?.aborted === true) finish()
    void pending.then(finish, finish)
  })
}

/**
 * 启动门控同步：立即全量对账 + 订阅共享轮询的 scope 事件（dream 档变化同时会收到旧
 * skip/unskip，幂等忽略）；旧 skip/unskip 也处理（防只有旧通道的场景）。
 * @returns 清理函数（取消订阅；共享轮询在最后一个订阅者离开时自停）。
 */
export function startScopeSync(): () => void {
  void refreshScopes()
  return subscribeDreamEvents((event) => {
    const { sessionId, state } = event
    if (state === 'scope' && (event.field === 'dream' || event.field === 'inject' || event.field === 'write')) {
      writeScopeField(sessionId, event.field, event.value === true)
    } else if (state === 'skip') {
      writeScopeField(sessionId, 'dream', true)
    } else if (state === 'unskip') {
      writeScopeField(sessionId, 'dream', false)
    }
  })
}
