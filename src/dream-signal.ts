/**
 * meow-memory — dream 状态信号（host 端）。
 *
 * 会话列表"已 dream"小月牙图标的数据面（用户拍板 2026-08-19）：
 * - 全量快照：GET /meow-memory/dreamed-sessions → { sessionIds, dreamingIds }
 *   （client 挂载/重连时拉一次）；
 * - 增量信号：/meow-memory/dream-events 是 SSE 长连接，dream 开始推 dreaming、
 *   dream 完成推 dreamed、会话有新活动推 active——事件驱动，无轮询。
 *
 * 判定：
 * - dreaming = windows 表存在活跃租约（dream_progress_at 在 DREAM_LEASE_MS 内）；
 * - dreamed = last_dream_time 非空 且 (last_event_time ?? 0) <= last_dream_time
 *   （dream 轮不刷新 last_event_time，dream 之后无新活动即成立）且无活跃租约。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { memoryDbPath, withTempDb } from './db.js'
import { DREAM_LEASE_MS } from './dream.js'

/** #139：GUI 每 60 秒轮询一次快照；每次都把所有历史工作区的库开一遍会让句柄常驻
 *  （Windows 上项目文件夹删不掉）。这里按工作区缓存窗口快照 60 秒，未命中才开库，
 *  且开库走 withTempDb（读完即关，不常驻句柄）。状态变化经 SSE 即时推送，缓存只影响
 *  「兜底对账」的最坏延迟；任何一次广播都会失效对应工作区的快照（invalidate...），
 *  所以缓存不会把旧状态盖回客户端。 */
export const DREAM_SNAPSHOT_TTL_MS = 60_000

interface WindowSnapshot {
  session_id: string
  last_event_time: number | null
  last_dream_time: number | null
  /** 读取时是否已有活跃租约（快照内部已按 DREAM_LEASE_MS 判定过）。 */
  dreaming: boolean
}

const dreamSnapshots = new Map<string, { at: number; rows: WindowSnapshot[] }>()

/** 失效某工作区（或全部）的窗口快照；广播状态变化的一方必须调它。 */
export function invalidateDreamSnapshot(workspace?: string): void {
  if (workspace === undefined) dreamSnapshots.clear()
  else {
    for (const key of [...dreamSnapshots.keys()]) {
      if (key.startsWith(`${workspace}\u0000`)) dreamSnapshots.delete(key)
    }
  }
}

/** 读一个工作区的窗口快照（带 60s 缓存；未命中才开库，读完即关）。 */
function workspaceSnapshot(workspace: string, dir: string, now = Date.now()): WindowSnapshot[] {
  const key = `${workspace}\u0000${dir}`
  const hit = dreamSnapshots.get(key)
  if (hit !== undefined && now - hit.at <= DREAM_SNAPSHOT_TTL_MS) return hit.rows
  const rows: WindowSnapshot[] = []
  if (existsSync(memoryDbPath(workspace, dir))) {
    // 单工作区库损坏：跳过该工作区，不炸路由（图标功能静默降级）。
    try {
      withTempDb(workspace, dir, (db) => {
        for (const w of db.listWindows()) {
          const lease = db.getDreamLease(w.session_id)
          rows.push({
            session_id: w.session_id,
            last_event_time: w.last_event_time ?? null,
            last_dream_time: w.last_dream_time ?? null,
            dreaming: lease !== null && now - lease.progress_at <= DREAM_LEASE_MS,
          })
        }
      })
    } catch {
      rows.length = 0
    }
  }
  dreamSnapshots.set(key, { at: now, rows })
  return rows
}

/** sessionPersistence.list() 元素的双版本形状（2026-09-10）：
 *  - dsh 0.1.2 及以下旧宿主：返回扁平 SessionHeader[]（id/cwd 直接在元素上）；
 *  - dsh 0.1.3+ 新宿主：返回 SessionPersistenceSnapshot[]（id/cwd 包在 header 里，
 *    另有 revision/eventCount/sizeBytes）。
 *  兼容方式与 settings 注册（installSettingsSectionCompat）同思路：按形状探测分流，
 *  不依赖宿主版本号——两版各取各的字段，互不干扰。 */
export interface PersistedSessionLike {
  id?: string
  cwd?: string
  header?: { id?: string; cwd?: string }
}

/** 取会话 id/cwd：0.1.3+ 快照读 header，0.1.2 及以下扁平结构直读。 */
export function headerOf(s: PersistedSessionLike): { id: string; cwd?: string } {
  const h = s.header
  if (h !== null && typeof h === 'object') {
    return { id: typeof h.id === 'string' ? h.id : '', cwd: typeof h.cwd === 'string' && h.cwd.length > 0 ? h.cwd : undefined }
  }
  return { id: typeof s.id === 'string' ? s.id : '', cwd: typeof s.cwd === 'string' && s.cwd.length > 0 ? s.cwd : undefined }
}

/** 一个会话的 dream 状态：'dreamed'=整理完成且无新活动；'dreaming'=dream 轮进行中。 */
export type DreamState = 'dreamed' | 'dreaming'

/**
 * 收集全部会话的 dream 状态（全量快照用）。
 * 按 cwd 去重打开记忆库；某工作区没有记忆库（.dsh-meow/memory.db 不存在）直接跳过，
 * 绝不新建空库；单个工作区库损坏只跳过该工作区，不抛。
 * @param sessions - 全部会话（sessionPersistence.list() 结果；0.1.2- 扁平 / 0.1.3+ 快照两种形状都收）。
 * @param dir - 记忆库目录名（默认 .dsh-meow）。
 * @returns { dreamed, dreaming } 两个会话 id 数组（可能包含传入列表之外的 id——
 *   windows 表记录过该工作区所有会话；client 按行实际 id 比对，多余的自动忽略）。
 */
export function collectDreamStates(sessions: ReadonlyArray<PersistedSessionLike>, dir = '.dsh-meow'): { dreamed: string[]; dreaming: string[] } {
  const dreamed: string[] = []
  const dreaming: string[] = []
  const opened = new Set<string>()
  for (const s of sessions) {
    const { cwd } = headerOf(s)
    if (typeof cwd !== 'string' || cwd.length === 0 || opened.has(cwd)) continue
    opened.add(cwd)
    // #139：走带 60s 缓存的快照（未命中才 withTempDb 读一次，读完即关）。
    for (const w of workspaceSnapshot(cwd, dir)) {
      if (w.dreaming) {
        dreaming.push(w.session_id) // 活跃租约：dream 进行中（优先于 dreamed）
      } else if (w.last_dream_time !== null && (w.last_event_time ?? 0) <= w.last_dream_time) {
        dreamed.push(w.session_id)
      }
    }
  }
  return { dreamed, dreaming }
}

/** 与会话无关的门控快照（GET /skip-dreams 用）：按工作区缓存 60s，未命中才开库
 *  读一次并立即关闭（#139 同源）。写路径（POST）仍走 getDb 的常驻句柄。 */
export interface ScopeSnapshot { session_id: string; dream: boolean; inject: boolean; write: boolean }

const scopeSnapshots = new Map<string, { at: number; rows: ScopeSnapshot[] }>()

/** 失效某工作区（或全部）的门控快照。 */
export function invalidateScopeSnapshot(workspace?: string): void {
  if (workspace === undefined) scopeSnapshots.clear()
  else {
    for (const key of [...scopeSnapshots.keys()]) {
      if (key.startsWith(`${workspace}\u0000`)) scopeSnapshots.delete(key)
    }
  }
}

/** 合并已知工作区的门控明细（带 60s 缓存；无库的工作区跳过，绝不建库）。 */
export function collectMemoryScopes(workspaces: Iterable<string>, dir = '.dsh-meow', now = Date.now()): ScopeSnapshot[] {
  const rows: ScopeSnapshot[] = []
  for (const workspace of workspaces) {
    if (typeof workspace !== 'string' || workspace.length === 0) continue
    const key = `${workspace}\u0000${dir}`
    const hit = scopeSnapshots.get(key)
    if (hit !== undefined && now - hit.at <= DREAM_SNAPSHOT_TTL_MS) {
      rows.push(...hit.rows)
      continue
    }
    const fresh: ScopeSnapshot[] = []
    if (existsSync(memoryDbPath(workspace, dir))) {
      try {
        withTempDb(workspace, dir, (db) => {
          for (const sc of db.listMemoryScopes()) {
            fresh.push({ session_id: sc.session_id, dream: sc.dream, inject: sc.inject, write: sc.write })
          }
        })
      } catch {
        fresh.length = 0 // 单工作区库损坏：跳过
      }
    }
    scopeSnapshots.set(key, { at: now, rows: fresh })
    rows.push(...fresh)
  }
  return rows
}


/**
 * SSE 广播器：持有当前连接集合，向所有连接广播 dream 状态变化。
 * 同一 GUI 的多个标签页/设备各持一条连接，全部收到。
 */
export class DreamStateBroadcast {
  private readonly clients = new Set<ServerResponse>()

  /**
   * @param logger - 宿主 logger（写连接数等诊断）。
   * @param resolveWorkspace - #139：sessionId → workspace 的解析器（由 index.ts 用
   *   windowIndex 提供）。广播状态变化时顺手失效该工作区的快照缓存，保证下一次
   *   GUI 轮询不会拿旧快照把刚落地的状态盖回去；解析不到就不失效（该会话本来
   *   就没在索引里，也没有对应状态变化）。
   */
  constructor(private readonly logger?: { info: (m: string) => void }, private readonly resolveWorkspace?: (sessionId: string) => string | undefined) {}

  /**
   * SSE 连接入口（路由 handler）：应答 200 text/event-stream 并挂起连接。
   * 连接关闭（客户端断开/服务端 res.end）时自动从集合移除。
   */
  handle(_req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': connected\n\n')
    this.clients.add(res)
    const drop = (): void => { this.clients.delete(res) }
    res.on('close', drop)
  }

  /**
   * 广播一个状态变化事件：'dreamed'=整理完成加月亮、'dreaming'=dream 开始呼吸灯、
   * 'active'=有新活动去月亮、'skip'/'unskip'=用户切换跳过自动 dream 标记
   * （v0.16.0；dream-icon 端按未知状态幂等忽略，dream-skip 端据此同步本地集合）。
   */
  broadcast(sessionId: string, state: 'dreamed' | 'dreaming' | 'active' | 'skip' | 'unskip'): void {
    this.invalidate(sessionId)
    this.write(sessionId, state)
  }

  /**
   * 广播一次门控变化（issue #38：state='scope' + field/value 明细）。
   * dream 档变化时 host 会同时广播旧 'skip'/'unskip'（dream-icon 旧通道兼容），
   * inject/write 档只有 scope 事件——面板与行图标的新变体消费它。
   */
  broadcastScope(sessionId: string, field: 'dream' | 'inject' | 'write', value: boolean): void {
    this.invalidate(sessionId)
    this.write(sessionId, 'scope', { field, value })
  }

  /** #139：广播前失效该会话所属工作区的快照缓存（状态变了，缓存必须作废）。 */
  private invalidate(sessionId: string): void {
    try {
      const ws = this.resolveWorkspace?.(sessionId)
      if (ws !== undefined) {
        invalidateDreamSnapshot(ws)
        invalidateScopeSnapshot(ws)
      } else {
        // 解析不到工作区（会话不在索引里）：状态变化面未知，整体失效更稳妥。
        invalidateDreamSnapshot()
        invalidateScopeSnapshot()
      }
    } catch {
      /* 解析器异常不影响广播本身 */
    }
  }

  private write(sessionId: string, state: string, detail?: { field: string; value: boolean }): void {
    const data = JSON.stringify(detail === undefined ? { sessionId, state } : { sessionId, state, ...detail })
    for (const res of this.clients) {
      try {
        res.write(`event: dream\nid: ${Date.now()}\ndata: ${data}\n\n`)
      } catch {
        this.clients.delete(res)
      }
    }
  }

  /** 关闭全部连接（插件卸载时调用）。 */
  dispose(): void {
    for (const res of this.clients) {
      try { res.end() } catch { /* 连接已死 */ }
    }
    this.clients.clear()
  }
}
