/**
 * meow-memory v2 — 工具面：memory_remember / memory_search / memory_read / memory_update。
 *
 * 写规则（进 description 给模型看）：
 * - fact/lesson 一句话直陈 ≤60 字（短是关键词命中注入的前提）；
 * - 用户介绍项目设计思路/框架/决策理由的原话必须保留措辞，不转述（project/lesson）；
 * - project 必填项目名（femo / meow-memory / meow-eyes / dsh …）；
 * - topic 必填标题（对象+动作，禁宽泛名）+ 建议目标句。
 */

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { appendFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { findSimilar, search, tokenize, type RankedHit } from './bm25.js'
import { getDb, getDreamWorkspace, globalProjectMarker, isGlobalProject, projectCovers, projectLabel, projectList, relativeTime, type Level, LEVELS, type MemoryPatch, type MemoryRow, type ProjectSubcategory, PROJECT_SUBCATEGORIES } from './db.js'
import { fillTemplate, keyedValue } from './prompt-loader.js'
import { activeHomeDir, homeDirPresets, resolveHomeDir, switchHomeDir } from './home-dir.js'
import { REFLECT_MARKER } from './reflect.js'
import { DREAM_MARKER } from './dream.js'
import { isMeowTaskMessage } from './source.js'

/** tools.md 键值取用（prompt 文案外置 v0.19.0）：缺键时 keyedValue throw。 */
const T = (key: string): string => keyedValue('tools', key)
/**
 * 隐私倾向红线句（privacy.enabled=true 时拼进 memory_remember / memory_update 描述）：
 * 要求模型不把密钥/Token 等敏感信息原文写进记忆。这是 prompt 级约束（模型可能不听、
 * 认不出的凭据形态照样漏），不是写入闸门——产品取舍（默认全记 + 用户可开）由设置页
 * hint 向用户说明。文案外置但单独 try/catch：实例 prompts 覆盖层可能是老版本、没有
 * privacy.line 键（keyedValue 缺键 throw）——回退空串，绝不因文案缺失炸掉工具注册。
 */
function privacySuffix(privacy: boolean): string {
  if (!privacy) return ''
  try {
    return `\n${keyedValue('tools', 'privacy.line')}`
  } catch {
    return ''
  }
}
/** 框架词/报错文案（labels.md）：与工具描述同源，随语言包走。 */
const L = (key: string, params?: Record<string, string>): string => fillTemplate(keyedValue('labels', key), params)
import { buildProjectSectionText, markProjectQueried, markWritten, readSeen, markAccessed, markSearched, setCurrentProject } from './inject.js'

export type { Level }

// ── 记忆门控（issue #38/#28）：host 注册工具时注入判定器 ─────────────────────
// 读档 = skip_inject / disabledWorkspaces → search/read/findSimilar/project 拒绝；
// 写档 = skip_write / disabledWorkspaces → remember/update 拒绝（整理轮豁免由 host
// 侧的 refuseWrite 闭包判定——工具层不感知轮次语义）。refusal 文案随既有工具错误
// 通道（throw new Error）走，模型可直接读到原因。
export interface MemoryToolGate {
  refuseRead?: (workspace: string, sessionId: string | null) => string | null
  refuseWrite?: (workspace: string, sessionId: string | null) => string | null
}

let toolGate: MemoryToolGate | undefined
/** host 在 apply 时注入门控判定器（活配置闭包；随插件重载重建）。 */
export function setMemoryToolGate(gate: MemoryToolGate | undefined): void {
  toolGate = gate
}

/** 门控检查：拒绝时抛出带理由的 Error（工具错误的既有通道）。 */
function refuseOrThrow(kind: 'read' | 'write', exec: ToolRunContext): void {
  if (toolGate === undefined) return
  const workspace = workspaceOf(exec)
  if (workspace === undefined) return
  const sessionId = sessionIdOf(exec)
  const refusal = kind === 'read' ? toolGate.refuseRead?.(workspace, sessionId) : toolGate.refuseWrite?.(workspace, sessionId)
  if (refusal !== null && refusal !== undefined) throw new Error(refusal)
}

// ── 参数通道兜底（issue #24）────────────────────────────────────────────────
// 部分宿主/模型走 XML 参数通道时，schema 声明为 array/number/boolean 的值会以
// **字符串**形态到达 execute（用户实测：keywords 变成 '["代码审计","静态扫描"]'
// 这类 JSON 文本，50 余次调用只有 1 次成功）。旧实现只认 Array.isArray，其余一律
// 判「必填」清空 → memory_remember 在该类宿主上完全不可用，逼得用户绕过插件直接写
// sqlite。这里统一做「能救就救」的归一：形态不对但语义可解析就照收，绝不因为通道
// 差异丢参数；只有真的解析不出才报错。

/** 参数形态描述（报错文案用，帮用户/模型定位通道问题）。 */
function describeArg(value: unknown): string {
  if (typeof value === 'string') return `string("${value.slice(0, 40)}")`
  if (Array.isArray(value)) return `array(${value.length})`
  if (value === null) return 'null'
  return typeof value
}

/**
 * 关键词归一：数组 / JSON 数组文本 / 「a, b」分隔文本 → string[]（去空白、丢空串、保持顺序）。
 * 递归处理「数组里套 JSON 文本」的形态（如 ['["a","b"]']）。
 */
export function normalizeKeywords(raw: unknown): string[] {
  const out: string[] = []
  const push = (v: string): void => {
    const t = v.trim()
    if (t.length > 0) out.push(t)
  }
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const item of v) walk(item)
      return
    }
    if (typeof v !== 'string') return
    const text = v.trim()
    if (text.length === 0) return
    if (text.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(text)
        if (Array.isArray(parsed)) {
          walk(parsed)
          return
        }
      } catch { /* 非法 JSON（如 '[a, b]'）：剥掉方括号按分隔文本处理 */ }
      walk(text.replace(/^\[+|\]+$/g, ''))
      return
    }
    if (/[,，、;；\n]/.test(text)) {
      for (const part of text.split(/[,，、;；\n]+/)) push(part)
      return
    }
    push(text)
  }
  walk(raw)
  return out
}

/** 数值归一：number 原样（非有限值视为未提供）；纯数字字符串（'2' / '2.0'）→ number；其余 undefined。 */
export function coerceNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
  if (typeof raw === 'string') {
    const t = raw.trim()
    if (t.length === 0) return undefined
    const n = Number(t)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

/** 布尔归一：true / 'true' / '1' / 'yes' / 'y' / 1 → true；其余 false。 */
export function coerceBoolean(raw: unknown): boolean {
  if (raw === true) return true
  if (typeof raw === 'number') return raw === 1
  if (typeof raw === 'string') return ['true', '1', 'yes', 'y'].includes(raw.trim().toLowerCase())
  return false
}

/** 检索范围过滤（查询参数）：只按 project/status/days 过滤。
 *  已见（injected+searched）与本 session 建立的记忆不再预排除——search 先全量排名，
 *  前 5 条无脑取（不排除任何记忆），第 6 名起绕开已见补齐（用户拍板 2026-08-19）。 */
function filterSearchable(
  rows: MemoryRow[],
  opts: { project?: string[] | null; status?: string[] | null; days?: number | null },
): MemoryRow[] {
  return rows.filter((r) => {
    // project 多选（OR 语义）：任一项目覆盖即通过；"全局"/未标记天然覆盖。
    if (opts.project && opts.project.length > 0 && !opts.project.some((p) => projectCovers(r.project, p))) return false
    // status 多选（OR 语义）：'all' 表示不过滤。
    const statuses = opts.status?.filter((s) => s !== 'all') ?? []
    if (statuses.length > 0 && !statuses.includes(r.status)) return false
    if (opts.days && Date.now() - r.created_at > opts.days * 86_400_000) return false
    return true
  })
}

export function workspaceOf(exec: ToolRunContext): string | undefined {
  const cwd = exec.agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd.length > 0) return cwd
  return getDreamWorkspace() ?? undefined
}

export function sessionIdOf(exec: ToolRunContext): string | null {
  const header = (exec.agent?.session?.header ?? {}) as { id?: unknown; parentSession?: unknown; origin?: unknown }
  const id = typeof header.id === 'string' && header.id.length > 0 ? header.id : null
  // 子 agent（origin='subagent'）：source_session 继承母窗口（用户拍板：子 agent 写记忆归属父窗口）。
  // 注意：GUI fork/续写的主会话也有 parentSession 但 origin 无——不继承（它是独立主会话）。
  if (header.origin === 'subagent' && header.parentSession !== undefined) {
    const p = header.parentSession
    if (typeof p === 'string' && p.length > 0) return p
    if (p !== null && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string') {
      return (p as { id: string }).id
    }
  }
  return id
}

/** 自动提取关键词：bigram 词频 top N（去重、去纯数字）。 */
export function extractKeywords(content: string, n = 10): string[] {
  const freq = new Map<string, number>()
  for (const t of tokenize(content)) {
    if (/^[0-9]+$/.test(t)) continue
    freq.set(t, (freq.get(t) ?? 0) + 1)
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([t]) => t)
}

/** bigram Jaccard 相似度（去重用）。 */
export function similarity(a: string, b: string): number {
  const sa = new Set(tokenize(a))
  const sb = new Set(tokenize(b))
  if (sa.size === 0 || sb.size === 0) return 0
  let inter = 0
  for (const t of sa) if (sb.has(t)) inter++
  return inter / (sa.size + sb.size - inter)
}

const DEDUP_THRESHOLD = 0.8

// ── editHistory_infoFrom（建议三：编辑史/出处审计列）────────────────────────────
// #117 诊断标志：事件流不可读时每进程只响一次（console.warn + edit-diag.log）。
let editDiagLogged = false
// 每次落库写入追加一条事件，分号分隔；列由 db.upgrade 补列、老数据 null。格式：
//   场景-动作-会话短id-turn(n)        —— 随手记：写入在第 n 轮，出处=第 n 轮本身
//   场景-动作-会话短id-turnRange(a,b) —— 反思/整理：写入在第 b 轮，素材=第 a..b-1 轮
//   （b=处理轮本身，含头不含尾；a=上次同类标记所在轮+1，无标记=1）
// 场景由当前轮内的插件标记消息判定（[meow-memory-reflect] / [meow-memory-dream]；
// 只认任务消息形态 = 无 form + 以标记开头，steer 指令帧无 source 字段也按开头文本认，
// 快照正文引用标记不算——#146，与宿主端 isMeowTaskMessage 同口径）。都不匹配=jot。事件流经
// sessionEventsForEdit 兼容读取（ownEvents() 优先，宿主差异见函数注释）。会话短 id=剥 "session-" 前缀取前 8 位（dream 日志
// shortSessionId 同款惯例；uuid 首段纯十六进制，不会吃进分隔符）。每个事件自带头部
// 会话 id——跨会话编辑同一条记忆时出处不指错日志。拿不到坐标（无会话）不追加、
// 绝不影响写入；cap 10，出生事件永远保留。

/** 会话日志事件的最小形状（只认 type/source/user 文本，其他事件原样跳过）。 */
type EditEvent = { type?: string; data?: { source?: unknown; content?: Array<{ type?: string; text?: string }> } }

/** user/message 事件的可见文本（steer 指令帧无 source，按标记文本判定）。 */
function editUserTextOf(e: EditEvent): string {
  const content = e.data?.content
  if (!Array.isArray(content)) return ''
  return content.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join(' ')
}

/** #146：事件是否为插件的整理任务消息——无 form、以标记开头（用户亲手发的、
 *  快照/通知引用标记的都不算）。 */
function isEditTaskEvent(e: EditEvent, marker: string): boolean {
  return isMeowTaskMessage(e.data?.source, editUserTextOf(e), [marker])
}

/** 会话事件兼容读取（rc.2/rc.3 内核包实测）：0.2.x 移除了 events getter，rc.3 拍板的
 *  同步读 API 是 snapshotEvents()（全量含 seed，turn 计数跨 fork/恢复更正确），ownEvents()
 *  已标废弃但仍在。访问链 snapshotEvents() → ownEvents() → events，每步 try/catch——
 *  宿主 shim 可能抛、可能包一层代理。全部失败返回 []，由调用方决定降级（宁可没数据
 *  不可错数，见 editContextOf）。 */
function sessionEventsForEdit(session: { events?: unknown; ownEvents?: unknown; snapshotEvents?: unknown } | undefined | null): EditEvent[] {
  const tryCall = (fn: unknown): unknown => {
    try { return typeof fn === 'function' ? (fn as () => unknown).call(session) : undefined } catch { return undefined }
  }
  const snap = tryCall((session as { snapshotEvents?: unknown } | undefined)?.snapshotEvents)
  if (Array.isArray(snap) && snap.length > 0) return snap as EditEvent[]
  const own = tryCall((session as { ownEvents?: unknown } | undefined)?.ownEvents)
  if (Array.isArray(own) && own.length > 0) return own as EditEvent[]
  const evs = (session as { events?: unknown } | undefined)?.events
  if (Array.isArray(evs) && evs.length > 0) return evs as EditEvent[]
  return []
}

/** 会话短 id：剥 "session-" 前缀取前 8 位（与 dream 日志 shortSessionId 同款语义）。 */
function editShortIdOf(sid: string): string {
  return (sid.startsWith('session-') ? sid.slice(8) : sid).slice(0, 8)
}

/** 写入事件坐标：轮次自 session.events 数 turn/start；场景由当前轮内的标记消息判定；
 *  reflect/dream 场景再扫当前轮之前的日志取上次同类标记所在轮（+1=素材起点）。
 *  会话取 exec.agent.session.header.id（实际执行写入的会话，子代理=子代理自己的会话），
 *  不用 sessionIdOf（它按既定惯例把子代理归属父窗口，那是 source_session 的语义）。 */
function editContextOf(exec: ToolRunContext, workspace: string, dir: string): { shortId: string; turn: number; fromTurn: number | null; scenario: 'jot' | 'reflect' | 'dream' } | null {
  const header = (exec.agent as { session?: { header?: { id?: unknown } } } | undefined)?.session?.header
  const sid = typeof header?.id === 'string' && header.id.length > 0 ? header.id : null
  if (sid === null) return null
  const events = sessionEventsForEdit((exec.agent as { session?: { events?: unknown; ownEvents?: unknown; snapshotEvents?: unknown } }).session)
  if (events.length === 0) {
    // 事件流不可读 → editHistory 停止记录（宁可没数据不可错数；写入不受影响）。
    // #117 教训：静默失效只有查库才能发现——每进程一次性响诊断，带探针结果，
    // 宿主漂移（shim 改形状/换会话实现）从此可从日志直接定位。
    if (!editDiagLogged) {
      editDiagLogged = true
      const session = (exec.agent as { session?: Record<string, unknown> } | undefined)?.session
      const probe = {
        agent: exec.agent !== undefined,
        session: session !== undefined,
        headerId: typeof (session?.header as { id?: unknown } | undefined)?.id === 'string' ? 'string' : typeof session?.header?.id,
        cwd: typeof session?.header?.cwd,
        snapshotEvents: typeof session?.snapshotEvents,
        ownEvents: typeof session?.ownEvents,
        events: typeof session?.events,
      }
      const line = `[meow-memory] editHistory 停止记录：会话事件流不可读（每进程一次性诊断）probe=${JSON.stringify(probe)}`
      console.warn(line)
      try {
        if (workspace) appendFileSync(join(workspace, dir, 'edit-diag.log'), `[${new Date().toISOString()}] ${line}\n`)
      } catch { /* 日志失败不阻塞 */ }
    }
    return null
  }
  let turn = 0
  let turnStartIdx = -1
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.type === 'turn/start') { turn++; turnStartIdx = i }
  }
  // 场景：当前轮（最后一个 turn/start 之后）内的插件标记消息（dream 多组 steer 同轮）
  let scenario: 'jot' | 'reflect' | 'dream' = 'jot'
  for (let i = turnStartIdx + 1; i < events.length; i++) {
    if (isEditTaskEvent(events[i], DREAM_MARKER)) { scenario = 'dream'; break }
    if (isEditTaskEvent(events[i], REFLECT_MARKER)) { scenario = 'reflect'; break }
  }
  // reflect/dream 场景：素材起点 = 上次同类标记所在轮 + 1（无标记=1；含头不含尾）
  let fromTurn: number | null = null
  if (scenario !== 'jot') {
    const marker = scenario === 'dream' ? DREAM_MARKER : REFLECT_MARKER
    let markerTurn = 0
    let t = 0
    for (let i = 0; i < turnStartIdx; i++) {
      if (events[i]?.type === 'turn/start') { t++ }
      else if (isEditTaskEvent(events[i], marker)) markerTurn = t
    }
    fromTurn = markerTurn + 1
  }
  return { shortId: editShortIdOf(sid), turn: turn > 0 ? turn : 1, fromTurn, scenario }
}

/** 事件串：场景-动作-会话短id-位置。 */
function editEventOf(ctx: NonNullable<ReturnType<typeof editContextOf>>, action: 'remember' | 'update' | 'archive' | 'stale'): string {
  const loc = ctx.fromTurn !== null ? `turnRange(${ctx.fromTurn},${ctx.turn})` : `turn(${ctx.turn})`
  return `${ctx.scenario}-${action}-${ctx.shortId}-${loc}`
}

/** 追加事件并 cap：超过 10 条时保留第 0 条（出生事件）+ 最近 9 条。 */
function appendEditEvent(existing: string | null | undefined, event: string): string {
  const events = typeof existing === 'string' && existing.trim().length > 0 ? existing.split('; ') : []
  events.push(event)
  if (events.length > 10) return [events[0], ...events.slice(-9)].join('; ')
  return events.join('; ')
}

function rememberTool(dir: string, privacy: boolean): ToolDefinition {
  return {
    name: 'memory_remember',
    description: T('memory_remember.description') + privacySuffix(privacy),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['content', 'project', 'importance'],
      properties: {
        content: { type: 'string', description: T('memory_remember.param.content') },
        level: {
          type: 'string',
          enum: [...LEVELS],
          default: 'fact',
          description: T('memory_remember.param.level'),
        },
        project: { type: 'string', description: T('memory_remember.param.project') },
        subcategory: { type: 'string', enum: [...PROJECT_SUBCATEGORIES], description: T('memory_remember.param.subcategory') },
        goal: { type: 'string', description: T('memory_remember.param.goal') },
        importance: { type: 'integer', default: 1, description: T('memory_remember.param.importance') },
        corrected: { type: 'boolean', default: false, description: T('memory_remember.param.corrected') },
        // #124：keywords 不再 required（缺失时 execute 自动 bigram 提取），且类型放宽
        // anyOf [array, string]——deepseek-v4.1-flash 实测 9 次调用 0 次写出合法数组
        //（5 次裸逗号列表/4 次逗号串），逗号串形态 normalizeKeywords 本就支持，schema
        // 却只允许数组（实现宽容、schema 严格），参数在宿主 JSON.parse/校验阶段就判死。
        // 注：裸逗号列表（非法 JSON）死在宿主解析层，schema 修不到——本放宽对它是
        // 间接引导（string 合法 → 模型更可能写出带引号的合法形态）。
        keywords: {
          anyOf: [
            { type: 'array', items: { type: 'string' } },
            { type: 'string' },
          ],
          description: T('memory_remember.param.keywords'),
        },
        // #140：写入时顺手作废旧条目（「纠正只是又多了一条 active」的机制缺口）。
        // 形状宽容同 keywords：数组或逗号串都收（模型常写逗号串）。
        replaces: {
          anyOf: [
            { type: 'array', items: { type: 'string' } },
            { type: 'string' },
          ],
          description: T('memory_remember.param.replaces'),
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          level: { type: 'string' },
          merged: { type: 'boolean' },
          keywords: { type: 'array', items: { type: 'string' }, description: T('memory_remember.out.keywords') },
          project: { type: 'string', description: T('memory_remember.out.project') },
          dfHint: { type: 'string', description: '高频词提醒（#126 写入侧）：关键词在活跃库中占比过高时的改词建议' },
          archived: { type: 'array', items: { type: 'string' }, description: T('memory_remember.out.archived') },
          replacesMissing: { type: 'array', items: { type: 'string' }, description: T('memory_remember.out.replacesMissing') },
        },
      },
      render: (_args, value) => {
        const v = value as { level?: unknown; merged?: unknown; id?: unknown; keywords?: unknown; project?: unknown; dfHint?: unknown; archived?: unknown; replacesMissing?: unknown }
        const kw = Array.isArray(v.keywords) && v.keywords.length > 0 ? `关键词：${v.keywords.join(' / ')}。` : ''
        const proj = typeof v.project === 'string' ? `项目：${v.project}。` : ''
        const hint = typeof v.dfHint === 'string' ? ` ${v.dfHint}` : ''
        const arch = Array.isArray(v.archived) && v.archived.length > 0 ? `已归档被取代的记忆：${v.archived.join(' / ')}。` : ''
        const miss = Array.isArray(v.replacesMissing) && v.replacesMissing.length > 0
          ? `这些 replaces id 没找到或命中多条（未归档，请用完整 id 重试）：${v.replacesMissing.join(' / ')}。`
          : ''
        const head = v.merged ? '✅ 已合并到已有条目' : '✅ 记忆已写入'
        return [{
          type: 'text' as const,
          text: `${head}（${String(v.level ?? 'fact')}${typeof v.id === 'string' ? `，id=${v.id}` : ''}）。${proj}${kw}无需重复调用本工具。${hint}${arch}${miss}`,
        }]
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      refuseOrThrow('write', exec)
      const parsed = args as { content?: unknown; level?: unknown; project?: unknown; subcategory?: unknown; goal?: unknown; importance?: unknown; corrected?: unknown; keywords?: unknown; replaces?: unknown }
      const content = typeof parsed.content === 'string' ? parsed.content.trim() : ''
      // 四必填：缺失逐个报错并引导重填（用户拍板 2026-08-19）。
      if (content.length === 0) throw new Error(L('remember.error.content'))
      const project = typeof parsed.project === 'string' && parsed.project.trim() ? parsed.project.trim() : null
      if (project === null) throw new Error(L('remember.error.project', { global: globalProjectMarker() }))
      let keywords = normalizeKeywords(parsed.keywords)
      if (keywords.length === 0) {
        // 区分「压根没传」与「传了但解析不出任何关键词」（issue #24）：旧实现两者都
        // 报「必填」，用户明明带了 8-13 个关键词却被告知没填，排查方向被带偏。
        // #124：「压根没传」改为自动 bigram 提取兜底（tools.md 描述「不传则自动
        // bigram 提取」此前与实现不符——实现是抛错；现在让文档成真，消掉这个模型
        // 最容易写错的必填字段）；兜底也提不出（content 过短/无内容词）才报必填。
        // 「传了但归一为空」（如 "、"）→ 保留 keywordsEmpty 报错引导（issue #24 语义不动）。
        const missing = parsed.keywords === undefined || parsed.keywords === null
          || (typeof parsed.keywords === 'string' && parsed.keywords.trim() === '')
          || (Array.isArray(parsed.keywords) && parsed.keywords.length === 0)
        if (missing) {
          const auto = extractKeywords(content)
          if (auto.length === 0) throw new Error(L('remember.error.keywords'))
          keywords = auto
        } else {
          throw new Error(L('remember.error.keywordsEmpty', { received: describeArg(parsed.keywords) }))
        }
      }
      const importanceRaw = coerceNumber(parsed.importance)
      if (importanceRaw === undefined) throw new Error(L('remember.error.importance'))
      const level: Level = typeof parsed.level === 'string' && (LEVELS as readonly string[]).includes(parsed.level)
        ? (parsed.level as Level)
        : 'fact'
      const importance = Math.round(importanceRaw)
      const subcategory =
        level === 'project' && typeof parsed.subcategory === 'string' && (PROJECT_SUBCATEGORIES as readonly string[]).includes(parsed.subcategory)
          ? (parsed.subcategory as ProjectSubcategory)
          : null
      const goal = typeof parsed.goal === 'string' && parsed.goal.trim() ? parsed.goal.trim() : null
      const corrected = coerceBoolean(parsed.corrected) ? 1 : 0

      const workspace = workspaceOf(exec)
      if (!workspace) throw new Error('memory_remember: 无法确定工作区（会话无 cwd）——记忆工具需在有工作区 cwd 的会话内调用，外部/无会话调用链不受支持（#94）')
      const db = getDb(workspace, dir)
      const source_session = sessionIdOf(exec)
      // 锚定当前 project：带 project 参数的 memory 调用更新会话状态（命中检索用它）；"全局"与多项目（逗号分隔）不锚定。
      if (project && !isGlobalProject(project) && !project.includes(',')) setCurrentProject(workspace, source_session ?? 'unknown', project, dir)

      // #126 写入侧：高频词做关键词会让该记忆「任何相关话题都蹭得到」（token 面铺得
      // 开），读侧门槛拦不住（#126 第 6 节：过滤式之后仍留下的无关注入全是这类）——
      // 写入时按库内 df 提醒，从源头掐。阈值 3%：报告人实测「测试」6.8%/「交接」5.3%
      // 均无关、「重启」2.9% 沾边；小库（<50 条）df 噪音大，不提示。fail-open。
      let dfHint = ''
      try {
        const total = db.activeSearchableCount()
        if (total >= 50) {
          const hot = keywords
            .map((k) => ({ k, df: db.keywordDf(k) }))
            .filter((x) => x.df / total >= 0.03)
            .sort((a, b) => b.df - a.df)
          if (hot.length > 0) {
            dfHint = `⚠️ 关键词「${hot.slice(0, 3).map((x) => `${x.k}（库内 ${Math.round((x.df / total) * 100)}%）`).join('、')}」过于通用，命中注入容易字面撞车，建议改用更具体的词。`
          }
        }
      } catch { /* 提示失败不阻塞写入 */ }

      // 去重：同 level 找相似条目 → 合并更新。只认 active（#99）：archived/stale 是
      // 被 dream/用户有意降档的条目，新内容合进去会继承隐藏状态、注入检索都不可见
      // （=新记忆被吞）；想复活归档条目走 memory_update 显式操作。
      const editCtx = editContextOf(exec, workspace, dir)
      // #140（报告人建议一）：写入时顺手作废旧条目。「纠正只是又多了一条 active，旧条目
      // 从未终止」的机制缺口不在状态本身（archived 就是失效，读层三处都只取 active），
      // 而在没有任何动作在纠正时替 AI 归档旧条——全靠它记得再调一次 memory_update。
      // replaces 把这一步并进写入：id 唯一命中 → 置 archived（走既有 update 审计链，
      // 内容不删，memory_update({status:'active'}) 可恢复）；找不到/命中多条 → 不猜，
      // 原名回执让模型用完整 id 重试。
      const replacesRaw = normalizeKeywords(parsed.replaces)
      // 反向指针（v0.35.0，#140）：归档旧条目时顺手记下「被哪条取代」——逗号分隔、去重、cap 20。
      const appendRefuted = (prev: string | null, id: string): string => {
        const list = (prev ?? '').split(',').map((s) => s.trim()).filter(Boolean)
        if (!list.includes(id)) list.push(id)
        return list.slice(-20).join(',')
      }
      const applyReplaces = (selfId: string): { archived: string[]; replacesMissing: string[] } => {
        const archived: string[] = []
        const replacesMissing: string[] = []
        for (const token of replacesRaw) {
          const matches = db.findByIdAll(token)
          if (matches.length !== 1) {
            replacesMissing.push(token) // 0 条=没找到；>1 条=短 id 歧义（#62/#123 不猜）
            continue
          }
          const target = matches[0]
          if (target.row.id === selfId) continue // 指向刚写入/刚合并的这条：无意义
          if (target.row.status === 'archived') {
            // 幂等：已是 archived，但若还没记反向指针就补上（只动 refuted_by，不碰内容/时间戳）
            if (!(target.row.refuted_by ?? '').split(',').includes(selfId)) {
              db.update(target.level, target.row.id, { refuted_by: appendRefuted(target.row.refuted_by, selfId) })
            }
            archived.push(target.row.id)
            continue
          }
          const ok = db.update(target.level, target.row.id, {
            status: 'archived',
            refuted_by: appendRefuted(target.row.refuted_by, selfId),
            ...(editCtx ? { editHistory: appendEditEvent(target.row.editHistory_infoFrom, editEventOf(editCtx, 'remember')) } : {}),
          })
          if (ok) archived.push(target.row.id)
          else replacesMissing.push(token)
        }
        return { archived, replacesMissing }
      }
      const existing = db.list(level, { status: 'active' })
      let merged: MemoryRow | undefined
      for (const r of existing) {
        if (similarity(r.content, content) >= DEDUP_THRESHOLD) {
          merged = r
          break
        }
      }
      if (merged) {
        const patch: MemoryPatch = {
          content,
          importance: Math.max(merged.importance, importance),
        }
        if (project && (level === 'project' || level === 'fact' || level === 'lesson' || level === 'topic' || level === 'rules')) patch.project = project
        if (subcategory && level === 'project') patch.subcategory = subcategory
        if (goal && level === 'topic') patch.goal = goal
        if (level === 'lesson' && corrected) patch.corrected = 1
        patch.keywords = keywords // 显式关键词才覆盖合并目标（能走到这里说明关键词非空）
        // editHistory（建议三）：合并=内容被本会话本轮的话改写，出处事件追加进历史
        if (editCtx) patch.editHistory = appendEditEvent(merged.editHistory_infoFrom, editEventOf(editCtx, 'remember'))
        db.update(level, merged.id, patch)
        // 写痕迹（v0.23.0）：合并落库也记入 written——压缩重注入第三块回放本会话写过的记忆。
        markWritten(workspace, source_session ?? 'unknown', [merged.id], dir)
        // 读回合并后的实际存储结果（关键词等），让模型知道最终落库形态。
        const after = db.findById(merged.id)?.row
        return {
          ok: true,
          id: merged.id,
          level,
          merged: true,
          keywords: after?.keywords ?? merged.keywords,
          ...(dfHint ? { dfHint } : {}),
          ...(after?.project ? { project: after.project } : {}),
          ...(replacesRaw.length > 0 ? applyReplaces(merged.id) : {}),
        }
      }

      const row = db.insert({
        level,
        content,
        project,
        subcategory,
        goal,
        importance,
        corrected,
        keywords,
        source_session,
        // editHistory（建议三）：出生事件（拿不到坐标则整列 null）
        ...(editCtx ? { editHistory_infoFrom: editEventOf(editCtx, 'remember') } : {}),
      })
      // 写痕迹（v0.23.0）：新建落库记入 written——压缩重注入第三块回放本会话写过的记忆。
      markWritten(workspace, source_session ?? 'unknown', [row.id], dir)
      return {
        ok: true,
        id: row.id,
        level,
        merged: false,
        keywords: row.keywords,
        ...(dfHint ? { dfHint } : {}),
        ...(row.project ? { project: row.project } : {}),
        ...(replacesRaw.length > 0 ? applyReplaces(row.id) : {}),
      }
    },
    presentCall(args: unknown): { card: 'generic'; title: string; kind: 'write' } {
      const parsed = args as { content?: unknown }
      const preview = typeof parsed.content === 'string' ? parsed.content.slice(0, 40) : ''
      return { card: 'generic', title: `memory_remember: ${preview}`, kind: 'write' }
    },
  }
}

function searchTool(dir: string): ToolDefinition {
  return {
    name: 'memory_search',
    description: T('memory_search.description'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: T('memory_search.param.query') },
        level: { type: 'string', description: T('memory_search.param.level') },
        project: { type: 'string', description: T('memory_search.param.project') },
        status: { type: 'string', description: T('memory_search.param.status') },
        days: { type: 'integer', minimum: 1, maximum: 3650, description: T('memory_search.param.days') },
        k: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: T('memory_search.param.k') },
        content_max: { type: 'integer', minimum: 0, maximum: 5000, default: 300, description: T('memory_search.param.content_max') },
        explain: { type: 'boolean', default: false, description: T('memory_search.param.explain') },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['note', 'hits'],
        properties: {
          note: { type: 'string', description: T('memory_search.out.note') },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'level'],
              properties: {
                id: { type: 'string', description: T('memory_search.out.hits.id') },
                level: { type: 'string' },
                title: { type: 'string' },
                content: { type: 'string' },
                keywords: { type: 'array', items: { type: 'string' }, description: T('memory_search.out.hits.keywords') },
                project: { type: 'string', description: T('memory_search.out.hits.project') },
                score: { type: 'number' },
                updated_at: { type: 'number', description: T('memory_search.out.hits.updated_at') },
                refuted_by: { type: 'string', description: T('memory_search.out.hits.refuted_by') },
                explain: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['bm25', 'importance', 'recencyWeight', 'status'],
                  properties: {
                    bm25: { type: 'number', description: T('memory_search.out.hits.explain') },
                    importance: { type: 'number' },
                    recencyWeight: { type: 'number' },
                    status: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const v = value as { note?: string; hits?: Array<{ id?: string; level?: string; content?: string; keywords?: unknown; project?: string | null; updated_at?: number | null; refuted_by?: string; score?: number; explain?: { bm25?: number; importance?: number; recencyWeight?: number; status?: string } }> }
        const lines = [String(v.note ?? '')]
        for (const h of v.hits ?? []) {
          // 检索元数据视图：归属 + id + 相对时间 + 关键词（无关键词回退原文开头）；原文内容不显示。
          const kw = (Array.isArray(h.keywords) ? h.keywords : []).filter((x): x is string => typeof x === 'string' && x.length > 0)
          const about = kw.length > 0 ? kw.join(', ') : `${String(h.content ?? '').slice(0, 40)}…`
          // 归属显示：'全局'=真全局；null=未标记（可能是数据 bug）；多值 join '/'（如 dsh/femo）。
          const proj = `${projectLabel(h.project)} : ${String(h.level ?? '')}`
          const rel = relativeTime(h.updated_at ?? null)
          // 反向指针（v0.35.0）：归档条目被"明确否决过"时点出来，区别于"只是没人用"。
          const ref = h.refuted_by ? `（已被 ${h.refuted_by} 取代）` : ''
          lines.push(`[${proj}] [${String(h.id ?? '')}] [${rel}] 关于：${about}${ref}`)
          // explain=true（#51/#79）：分项得分追加一行。宿主把 render 产物作为工具结果
          // content 喂给模型（dsh-tools createSuccessResult）——只进结构化字段不渲染
          // 等于对模型不可见（#79 的报告即因此误判功能缺失）。
          const ex = h.explain
          if (ex !== undefined) {
            lines.push(`  bm25=${String(ex.bm25 ?? 0)} importance=${String(ex.importance ?? 0)} recencyWeight=${String(ex.recencyWeight ?? 1)} status=${String(ex.status ?? 'active')} score=${String(h.score ?? 0)}`)
          }
        }
        return lines.map((t) => ({ type: 'text' as const, text: t }))
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      refuseOrThrow('read', exec)
      const parsed = args as { query?: unknown; level?: unknown; project?: unknown; status?: unknown; days?: unknown; k?: unknown; content_max?: unknown; explain?: unknown }
      const explain = parsed.explain === true
      const query = typeof parsed.query === 'string' ? parsed.query.trim() : ''
      if (!query) throw new Error('memory_search: query 必填且不能为空（例：{"query": "关键词"}）；浏览项目全貌请用 memory_project')
      const workspace = workspaceOf(exec)
      if (!workspace) throw new Error('memory_search: 无法确定工作区（会话无 cwd）——记忆工具需在有工作区 cwd 的会话内调用，外部/无会话调用链不受支持（#94）')
      const db = getDb(workspace, dir)
      const sessionId = sessionIdOf(exec)
      const seen = readSeen(workspace, sessionId ?? 'unknown', dir)
      // project/status 支持逗号多选（OR 语义，用户拍板 2026-08-19）。
      const projectList = typeof parsed.project === 'string' && parsed.project.trim()
        ? parsed.project.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
        : []
      const project = projectList.length > 0 ? projectList : null
      // 锚定当前 project（命中检索限定"全局+当前项目"）；单值才锚定，"全局"不锚定。
      if (projectList.length === 1 && !isGlobalProject(projectList[0])) setCurrentProject(workspace, sessionId ?? 'unknown', projectList[0], dir)
      const statusList = typeof parsed.status === 'string' && parsed.status.trim()
        ? parsed.status.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
        : []
      const status = statusList.length > 0 ? statusList : null
      const daysRaw = coerceNumber(parsed.days)
      const days = daysRaw !== undefined && daysRaw > 0 ? daysRaw : null
      const kRaw = coerceNumber(parsed.k)
      const k = kRaw !== undefined ? Math.max(1, Math.min(50, Math.round(kRaw))) : 10
      const cmRaw = coerceNumber(parsed.content_max)
      const contentMax = cmRaw !== undefined ? Math.max(0, Math.min(5000, Math.round(cmRaw))) : 300

      const levels: Level[] = typeof parsed.level === 'string' && parsed.level.trim()
        ? parsed.level.split(',').map((s) => s.trim()).filter((s): s is Level => (LEVELS as readonly string[]).includes(s))
        : (['fact', 'lesson', 'topic', 'rules'] as Level[])
      const rows = levels.flatMap((lv) => {
        // 'all' = 不过滤 → 全量直出（#68：listSearchable 只出 active+todo-stale，
        // archived 在 db 层就被滤掉，"all" 名不符实）。单一非默认 status → db 层过滤；
        // 多选 → 全量取出后 filterSearchable 过滤；默认 active（+todo stale）。
        if (statusList.includes('all')) return db.list(lv)
        if (statusList.length === 1 && statusList[0] !== 'active') return db.list(lv, { status: statusList[0] as MemoryRow['status'] })
        if (statusList.length > 1) return db.list(lv)
        return db.listSearchable(lv)
      })
      // 查询参数过滤（project/status/days）；不再预排除已见/本 session 建立的记忆。
      const filtered = filterSearchable(rows, { project, status, days })
      const byId = new Map(filtered.map((r) => [r.id, r]))
      const docs = filtered.map((r) => ({
        id: r.id,
        level: r.level,
        title: r.title,
        content: r.content,
        keywords: r.keywords,
        importance: r.importance,
        created_at: r.created_at,
        updated_at: r.updated_at,
        last_accessed_at: r.last_accessed_at, // #91：衰减按最后使用时间
      }))
      // 全量排名（分高到低）后分段选取（用户拍板 2026-08-19）：
      //   前 5 条无脑取（不排除任何记忆，含已见/本 session 建立的）；
      //   第 6 名起逐个往下，绕开已见（injected+searched）的记忆补足，保证新信息。
      const ranked = search(query, docs, { k: docs.length, explain })
      const blindCount = Math.min(5, k)
      const blind = ranked.slice(0, blindCount)
      const fresh: RankedHit[] = []
      for (const h of ranked.slice(blindCount)) {
        if (fresh.length >= k - blindCount) break
        if (seen.has(h.id)) continue
        fresh.push(h)
      }
      const hits = [...blind, ...fresh]
      for (const h of hits) db.bumpHit(h.level as Level, h.id)
      markSearched(workspace, sessionId ?? 'unknown', hits.map((h) => h.id), dir)
      // 按记忆时间戳（updated_at=最后更新时间）重排：旧→新；null 视为最旧（从未更新过）。
      const reordered = [...hits].sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0))
      const BASE_NOTE = '如果两条冲突：先判断哪条已过时（时间只作参考，别默认新的就对）；判断不了就把两条都摆出来问用户。时间戳较旧的条目可作为事情发展过程的参考。如果你确实需要更多细节，可以直接去聊天记录里搜索相关关键词。'
      // 零命中 + 未显式传 level（#79 顺带）：默认范围不含 soul/user（它们每会话首轮
      // 全量注入、不参与关键词检索）——现场极易误判成"库是空的"，补一句排查指引。
      const explicitLevels = typeof parsed.level === 'string' && parsed.level.trim().length > 0
      const note = hits.length === 0 && !explicitLevels
        ? `${BASE_NOTE}本次零命中：默认检索范围是 fact/lesson/topic/rules，soul 与 user 层不参与关键词检索（要查它们请显式传 level，如 {"level":"soul,user"}）；若记忆库刚启用，也可能确实还没有可检索的记忆。`
        : BASE_NOTE
      return {
        note,
        hits: reordered.map((h) => {
          const row = byId.get(h.id)
          return {
            id: h.id,
            level: h.level,
            title: h.title ?? '',
            content: contentMax > 0 ? h.content.slice(0, contentMax) : h.content,
            keywords: row?.keywords ?? [],
            project: row?.project ?? '',
            score: Math.round(h.score * 100) / 100,
            updated_at: h.updated_at ?? 0,
            ...(row?.refuted_by ? { refuted_by: row.refuted_by } : {}), // 反向指针（v0.35.0）
            // 可解释检索（#51）：explain=true 时附分项得分。状态过滤是检索前的二值
            // 过滤、不进打分——这里补 status 字段让分解完整。
            ...(explain
              ? {
                  explain: {
                    bm25: h.explain?.bm25 ?? 0,
                    importance: row?.importance ?? 0,
                    recencyWeight: h.explain?.recencyWeight ?? 1,
                    status: row?.status ?? 'active',
                  },
                }
              : {}),
          }
        }),
      }
    },
    presentCall(args: unknown): { card: 'generic'; title: string; kind: 'read' } {
      const parsed = args as { query?: unknown }
      return { card: 'generic', title: `memory_search: ${String(parsed.query ?? '').slice(0, 40)}`, kind: 'read' }
    },
  }
}

function findSimilarTool(dir: string): ToolDefinition {
  return {
    name: 'memory_find_similar',
    description: T('memory_find_similar.description'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: T('memory_find_similar.param.id') },
        k: { type: 'integer', minimum: 1, maximum: 20, default: 5, description: T('memory_find_similar.param.k') },
        content_max: { type: 'integer', minimum: 0, maximum: 5000, default: 200, description: T('memory_find_similar.param.content_max') },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['hits'],
        properties: {
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'level', 'similarity'],
              properties: {
                id: { type: 'string' },
                level: { type: 'string' },
                title: { type: 'string' },
                content: { type: 'string' },
                similarity: { type: 'number', description: T('memory_find_similar.out.hits.similarity') },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const v = value as { hits?: Array<{ id?: string; level?: string; title?: string; content?: string; similarity?: number }> }
        return (v.hits ?? []).map((h) => ({
          type: 'text' as const,
          text: `[${String(h.level ?? '')} ${String(h.id ?? '')}] 相似度 ${Number(h.similarity ?? 0).toFixed(3)} ${String(h.title ?? '')} ${String(h.content ?? '').slice(0, 80)}`,
        }))
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      refuseOrThrow('read', exec)
      const parsed = args as { id?: unknown; k?: unknown; content_max?: unknown }
      const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
      if (!id) throw new Error('memory_find_similar: id 不能为空')
      const workspace = workspaceOf(exec)
      if (!workspace) throw new Error('memory_find_similar: 无法确定工作区（会话无 cwd）——记忆工具需在有工作区 cwd 的会话内调用，外部/无会话调用链不受支持（#94）')
      const db = getDb(workspace, dir)
      // #123：读路径歧义守卫（与 memory_update 同语义）——findById 前缀碰撞静默取
      // 首条（fact 排在 lesson 前，实测读错且不报错）。多命中 → 报错列全部候选完整 id。
      const matches = db.findByIdAll(id)
      if (matches.length === 0) throw new Error(`memory_find_similar: 未找到记忆 ${id.slice(0, 12)}`)
      if (matches.length > 1) {
        throw new Error(`memory_find_similar: 短 id "${id}" 唯一性不足，命中 ${matches.length} 条（${matches.map((m) => `${m.level}:${m.row.id}`).join('；')}），请改用完整 id`)
      }
      const found = matches[0]
      const sessionId = sessionIdOf(exec)
      const seen = readSeen(workspace, sessionId ?? 'unknown', dir)
      const kRaw = coerceNumber(parsed.k)
      const k = kRaw !== undefined ? Math.max(1, Math.min(20, Math.round(kRaw))) : 5
      const cmRaw = coerceNumber(parsed.content_max)
      const contentMax = cmRaw !== undefined ? Math.max(0, Math.min(5000, Math.round(cmRaw))) : 200

      const rows = LEVELS.flatMap((lv) => (lv === 'soul' || lv === 'user' ? [] : db.listSearchable(lv)))
      const candidates = rows.filter((r) => r.id !== found.row.id && !seen.has(r.id) && r.source_session !== sessionId)
      const docs = candidates.map((r) => ({
        id: r.id,
        level: r.level,
        title: r.title,
        content: r.content,
        keywords: r.keywords,
        importance: r.importance,
        created_at: r.created_at,
        updated_at: r.updated_at,
        last_accessed_at: r.last_accessed_at, // #91：衰减按最后使用时间
      }))
      const hits = findSimilar(found.row.content, docs, k)
      markSearched(workspace, sessionId ?? 'unknown', hits.map((h) => h.id), dir)
      return {
        hits: hits.map((h) => ({
          id: h.id,
          level: h.level,
          title: h.title ?? '',
          content: contentMax > 0 ? h.content.slice(0, contentMax) : h.content,
          similarity: h.similarity,
        })),
      }
    },
    presentCall(args: unknown): { card: 'generic'; title: string; kind: 'read' } {
      const parsed = args as { id?: unknown }
      return { card: 'generic', title: `memory_find_similar: ${String(parsed.id ?? '').slice(0, 12)}`, kind: 'read' }
    },
  }
}

function readTool(dir: string): ToolDefinition {
  return {
    name: 'memory_read',
    description: T('memory_read.description'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: T('memory_read.param.id') },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found'],
        properties: {
          found: { type: 'boolean' },
          ambiguous: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'level'],
              properties: {
                id: { type: 'string' },
                level: { type: 'string' },
                title: { type: 'string' },
              },
            },
          },
          id: { type: 'string' },
          level: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          importance: { type: 'number' },
          status: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } },
          project: { type: 'string' },
          goal: { type: 'string' },
          corrected: { type: 'boolean' },
          created_at: { type: 'number' },
          updated_at: { type: 'number' },
          last_verified_at: { type: 'number' },
          refuted_by: { type: 'string' },
          editHistory_infoFrom: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const v = value as { found?: boolean; ambiguous?: Array<{ id?: string; level?: string; title?: string }>; level?: unknown; title?: unknown; content?: unknown; status?: unknown; project?: unknown; goal?: unknown; refuted_by?: unknown; editHistory_infoFrom?: unknown }
        const hint = '如果你确实需要更多细节，可以直接去聊天记录里搜索相关关键词。'
        if (!v.found) return [{ type: 'text' as const, text: `未找到该记忆。${hint}` }]
        if (Array.isArray(v.ambiguous) && v.ambiguous.length > 0) {
          // #123：短 id 前缀碰撞时不猜内容（读错且不报错是本次最危险的一点）——只回
          // 全部候选完整 id，模型改用完整 id 重读（不必再跑 search）。
          return [{ type: 'text' as const, text: `短 id 命中 ${v.ambiguous.length} 条记忆（前缀碰撞），本回执不含猜测内容——请改用以下完整 id 重读：${v.ambiguous.map((a) => `[${String(a.level ?? '')}:${String(a.id ?? '')}]`).join('、')}` }]
        }
        const parts = [`[${String(v.level ?? '')}] ${String(v.title ?? '')}（${String(v.status ?? '')}）`]
        if (v.project) parts.push(`项目：${String(v.project)}`)
        if (v.goal) parts.push(`目标：${String(v.goal)}`)
        if (typeof v.refuted_by === 'string' && v.refuted_by.length > 0) parts.push(`已被取代：${v.refuted_by}`)
        if (typeof v.editHistory_infoFrom === 'string' && v.editHistory_infoFrom.length > 0) parts.push(`editHistory: ${v.editHistory_infoFrom}`)
        parts.push(String(v.content ?? ''))
        parts.push(hint)
        return [{ type: 'text' as const, text: parts.join('\n') }]
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      refuseOrThrow('read', exec)
      const parsed = args as { id?: unknown }
      const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
      if (!id) throw new Error('memory_read: id 不能为空')
      const workspace = workspaceOf(exec)
      if (!workspace) throw new Error('memory_read: 无法确定工作区（会话无 cwd）——记忆工具需在有工作区 cwd 的会话内调用，外部/无会话调用链不受支持（#94）')
      const db = getDb(workspace, dir)
      // #123 读路径歧义处理：findById 前缀碰撞静默取首条（fact 排在 lesson 前，实测
      // 读错且不报错）是 #123 最危险的一点。多命中 → 不猜内容：只回全部候选完整 id
      //（模型改用完整 id 重读，不必再跑 search）；单命中/完整 id → 原样返回。
      const matches = db.findByIdAll(id)
      if (matches.length === 0) return { found: false }
      if (matches.length > 1) {
        return {
          found: true,
          ambiguous: matches.map((m) => ({ id: m.row.id, level: m.level, title: m.row.title ?? '' })),
        }
      }
      const { row } = matches[0]
      // 查阅留痕（v0.17.0）：dream 第一轮清单的"查阅过"源（memory_project 全景不标记，第三轮专门复查）。
      markAccessed(workspace, sessionIdOf(exec) ?? 'unknown', [row.id], dir)
      return {
        found: true,
        id: row.id,
        level: row.level,
        title: row.title ?? '',
        content: row.content,
        importance: row.importance,
        status: row.status,
        keywords: row.keywords,
        project: row.project ?? '',
        goal: row.goal ?? '',
        corrected: row.corrected === 1,
        created_at: row.created_at,
        updated_at: row.updated_at,
        ...(row.last_verified_at ? { last_verified_at: row.last_verified_at } : {}),
        ...(row.refuted_by ? { refuted_by: row.refuted_by } : {}),
        ...(row.editHistory_infoFrom ? { editHistory_infoFrom: row.editHistory_infoFrom } : {}),
      }
    },
    presentCall(args: unknown): { card: 'generic'; title: string; kind: 'read' } {
      const parsed = args as { id?: unknown }
      return { card: 'generic', title: `memory_read: ${String(parsed.id ?? '').slice(0, 16)}`, kind: 'read' }
    },
  }
}

function updateTool(dir: string, privacy: boolean): ToolDefinition {
  return {
    name: 'memory_update',
    description: T('memory_update.description') + privacySuffix(privacy),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: T('memory_update.param.id') },
        content: { type: 'string', description: T('memory_update.param.content') },
        status: { type: 'string', enum: ['active', 'archived', 'stale'], description: T('memory_update.param.status') },
        importance: { type: 'integer', description: T('memory_update.param.importance') },
        goal: { type: 'string', description: T('memory_update.param.goal') },
        project: { type: 'string', description: T('memory_update.param.project') },
        keywords: {
          anyOf: [
            { type: 'array', items: { type: 'string' } },
            { type: 'string' },
          ],
          description: T('memory_update.param.keywords'),
        },
        refuted_by: { type: 'string', description: T('memory_update.param.refuted_by') },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          level: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const v = value as { ok?: boolean; level?: unknown; id?: unknown }
        return [{ type: 'text' as const, text: v.ok ? `✅ 已更新（${String(v.level ?? '')} ${String(v.id ?? '')}）。` : '更新失败：未找到该记忆。' }]
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      refuseOrThrow('write', exec)
      const parsed = args as { id?: unknown; content?: unknown; status?: unknown; importance?: unknown; goal?: unknown; project?: unknown; keywords?: unknown; refuted_by?: unknown }
      const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
      if (!id) throw new Error('memory_update: id 不能为空')
      const workspace = workspaceOf(exec)
      if (!workspace) throw new Error('memory_update: 无法确定工作区（会话无 cwd）——记忆工具需在有工作区 cwd 的会话内调用，外部/无会话调用链不受支持（#94）')
      const db = getDb(workspace, dir)
      const sessionId = sessionIdOf(exec)
      // 写路径必须歧义拒绝（#62）：findById 取首条 + 拿解析出的全 id 去 update，
      // 会绕过 db.update 内部的 LIKE 歧义守卫、静默改错条目。多命中 → 报错列候选。
      const matches = db.findByIdAll(id)
      if (matches.length > 1) {
        const list = matches
          .map((m) => `${m.level}:${m.row.id} ${m.row.title || m.row.content.slice(0, 40)}`)
          .join('；')
        throw new Error(`memory_update: 短 id "${id}" 命中 ${matches.length} 条（${list}），请改用完整 id`)
      }
      const found = matches[0]
      if (!found) return { ok: false, id, level: '' }
      const patch: MemoryPatch = {}
      if (typeof parsed.content === 'string' && parsed.content.trim()) patch.content = parsed.content.trim()
      if (typeof parsed.status === 'string' && ['active', 'archived', 'stale'].includes(parsed.status)) patch.status = parsed.status as MemoryPatch['status']
      const importanceRaw = coerceNumber(parsed.importance)
      if (importanceRaw !== undefined) patch.importance = Math.round(importanceRaw)
      if (typeof parsed.goal === 'string' && parsed.goal.trim() && found.level === 'topic') patch.goal = parsed.goal.trim()
      if (typeof parsed.project === 'string' && (found.level === 'project' || found.level === 'fact' || found.level === 'lesson' || found.level === 'rules' || found.level === 'topic')) {
        const cleared = parsed.project.trim() === ''
        patch.project = cleared ? null : parsed.project.trim()
        // 锚定当前 project（命中检索限定"全局+当前项目"）；"全局"、清空归属、多项目（逗号分隔）不锚定。
        if (!cleared && !isGlobalProject(String(patch.project)) && !String(patch.project).includes(',')) setCurrentProject(workspace, sessionId ?? 'unknown', patch.project, dir)
      }
      {
        // 空数组 / 未提供 = 不更新（用户拍板：防 AI 幻觉"不想改关键词"却传 [] 把关键词全清空）；
        // 字符串形态经通道兜底归一后同样接受（issue #24）。
        const kw = normalizeKeywords(parsed.keywords)
        if (kw.length > 0) patch.keywords = kw
      }
      // 反向指针（v0.35.0，#140）：事后否决时用 refuted_by 指向"取代/推翻它的那条"。
      // 空串 = 清空（解除否决）；短 id 必须唯一命中，歧义不猜（#62/#123 同款纪律）。
      if (typeof parsed.refuted_by === 'string') {
        const raw = parsed.refuted_by.trim()
        if (raw === '') {
          patch.refuted_by = null
        } else {
          const target = db.findByIdAll(raw)
          if (target.length !== 1) {
            throw new Error(`memory_update: refuted_by "${raw}" ${target.length === 0 ? '没有匹配的记忆' : `命中 ${target.length} 条（歧义）`}，请用完整 id 指向取代它的那条记忆`)
          }
          if (target[0].row.id === found.row.id) throw new Error('memory_update: refuted_by 不能指向自己')
          patch.refuted_by = target[0].row.id // 存完整 id，读的时候不用再解前缀
        }
      }
      // editHistory（建议三）：patch 非空才追加事件；动作=status 变更（archive/stale）
      // 或字段 patch（update），由 patch 内容判定；空 patch（"不更新"语义）无事件。
      const editCtx = editContextOf(exec, workspace, dir)
      if (editCtx && Object.keys(patch).length > 0) {
        const action = patch.status === 'archived' ? 'archive' : patch.status === 'stale' ? 'stale' : 'update'
        patch.editHistory = appendEditEvent(found.row.editHistory_infoFrom, editEventOf(editCtx, action))
      }
      // 记忆时间戳 = 最后更新时间：db.update 内部只在**内容**（正文/标题/目标句/状态）
      // 变了才刷新 updated_at；只改关键词/重要度/归属等检索属性不刷新（v0.34.0 用户拍板）。
      // patch 为空（如只想传 keywords:[] 表达"不更新"）→ 视为调用成功、无字段变化。
      const ok = Object.keys(patch).length > 0 ? db.update(found.level, found.row.id, patch) : true
      // 写痕迹（v0.23.0）：实际落库（patch 非空且 update 成功）才记——空 patch 无字段变化不算写。
      if (ok && Object.keys(patch).length > 0) markWritten(workspace, sessionId ?? 'unknown', [found.row.id], dir)
      return { ok, id: found.row.id, level: found.level }
    },
    presentCall(args: unknown): { card: 'generic'; title: string; kind: 'write' } {
      const parsed = args as { id?: unknown; status?: unknown }
      return { card: 'generic', title: `memory_update: ${String(parsed.id ?? '').slice(0, 12)}${parsed.status ? ` → ${String(parsed.status)}` : ''}`, kind: 'write' }
    },
  }
}

/**
 * memory_project：取回某项目的完整注入段落（用户拍板规格）。
 * - 非 todo 子标签：active 条目全部；
 * - todo 子标签：active 全部为「To do list：」+ stale（已完成）按 updated_at 取最近 5 条为「已完成：」；
 * - 组内按记忆时间戳旧→新；只拼 content 纯文本，不写复杂格式。
 * 段落构造与压缩重注入共用 buildProjectSectionText（v0.21.0，inject.ts）。
 */
function projectTool(dir: string): ToolDefinition {
  return {
    name: 'memory_project',
    description: T('memory_project.description'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['project'],
      properties: {
        project: { type: 'string', description: T('memory_project.param.project') },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['project', 'text'],
        properties: {
          project: { type: 'string' },
          text: { type: 'string', description: T('memory_project.out.text') },
        },
      },
      render: (_args, value) => {
        const v = value as { text?: unknown }
        return [{ type: 'text' as const, text: String(v.text ?? '') }]
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      refuseOrThrow('read', exec)
      const parsed = args as { project?: unknown }
      const project = typeof parsed.project === 'string' ? parsed.project.trim() : ''
      if (!project) throw new Error('memory_project: project 不能为空')
      const workspace = workspaceOf(exec)
      if (!workspace) throw new Error('memory_project: 无法确定工作区（会话无 cwd）——记忆工具需在有工作区 cwd 的会话内调用，外部/无会话调用链不受支持（#94）')
      const db = getDb(workspace, dir)
      // 锚定当前 project：用户话题切到某项目时 AI 调 memory_project → 命中检索立即跟进；"全局"与多项目不锚定。
      const sessionId = sessionIdOf(exec)
      if (!isGlobalProject(project) && !project.includes(',')) setCurrentProject(workspace, sessionId ?? 'unknown', project, dir)
      // 查阅留痕（v0.21.0）：本会话查阅过的项目记入 sessions/<id>.json——会话压缩成功后
      // 按此清单重注入项目全景。全局标记不记（markProjectQueried 内部过滤，全局层走快照）；
      // 多项目参数按逗号拆开逐个记（重注入按单项目段落拼装）。
      markProjectQueried(workspace, sessionId ?? 'unknown', project, dir)
      const text = buildProjectSectionText(db, workspace, project, dir)
      if (text === null) {
        return { project, text: L('project.empty', { name: project }) }
      }
      return { project, text }
    },
    presentCall(args: unknown): { card: 'generic'; title: string; kind: 'read' } {
      const parsed = args as { project?: unknown }
      return { card: 'generic', title: `memory_project: ${String(parsed.project ?? '').slice(0, 24)}`, kind: 'read' }
    },
  }
}

/** 全局数据目录查看/切换（用户拍板 2026-09-25）：对用户=说一句话即可换目录，
 *  零代码零重启——不依赖 dsh 0.1.7 设置页写入链（其真机写入被拒、拒因静默）。
 *  切换=插件内部 switchHomeDir（同盘移动/跨盘复制+旧目录绝不自动删+失败留原地）。 */
function homeTool(): ToolDefinition {
  return {
    name: 'memory_home',
    description: T('memory_home.description'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', description: T('memory_home.param.target') },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['note'],
        properties: { note: { type: 'string', description: T('memory_home.out.note') } },
      },
      render: (_args, value) => {
        const v = value as { note?: string }
        return [{ type: 'text' as const, text: String(v.note ?? '') }]
      },
    },
    async execute(args: unknown) {
      const parsed = args as { target?: unknown }
      const presets = homeDirPresets()
      const raw = typeof parsed.target === 'string' ? parsed.target.trim() : ''
      if (raw === '') {
        return { note: [
          `当前全局数据目录：${activeHomeDir()}`,
          `预设 default（系统用户主目录）：${presets.default}`,
          `预设 dsh-storage（DSH 根目录 Storage）：${presets['dsh-storage']}`,
          `预设 plugin-root（插件本体根目录）：${presets['plugin-root']}`,
          `不修改则不传 target；要切换请传预设标记或绝对路径。`,
        ].join('\n') }
      }
      const LEGAL = ['default', 'dsh-storage', 'plugin-root']
      const target = resolveHomeDir(raw)
      // 非法输入防误切：resolveHomeDir 会把非法值回落默认——这里识别出来直接报错
      const downgraded = target === resolveHomeDir(undefined) && !LEGAL.includes(raw)
      if (downgraded) {
        return { note: `无法识别的 target："${raw}"（可用预设标记或绝对路径）。当前目录未变：${activeHomeDir()}` }
      }
      const sw = switchHomeDir(target)
      if (sw.mode === 'same') return { note: `全局数据目录本就是 ${sw.to}，未变更。` }
      if (sw.mode === 'failed') return { note: `切换失败：${sw.error}。仍使用 ${sw.from}，数据未受影响，可稍后重试。` }
      if (sw.mode === 'reused-nonempty') return { note: `已切换为 ${sw.to}（目标目录已有内容，直接启用、未覆盖）。旧目录 ${sw.from} 原样保留。` }
      if (sw.mode === 'rename') return { note: `已切换为 ${sw.to}：自 ${sw.from} 移动 ${sw.files} 项完成（同盘移动）。如本机有多个 dsh 实例共享旧目录，请同步修改它们的设置。` }
      return { note: `已切换为 ${sw.to}：自 ${sw.from} 复制 ${sw.files} 项（跨盘复制为快照）。旧目录 ${sw.from} 保留未删，确认无误后可手动删除；若多个 dsh 实例共享旧目录，请同步修改其他实例的设置。` }
    },
  }
}

export function registerMemoryTools(
  register: (t: ToolDefinition) => void,
  dir = '.dsh-meow',
  opts: { privacy?: boolean } = {},
): void {
  // 门控判定器经 setMemoryToolGate 注入（apply 期设置；工具工厂签名保持不变）。
  register(rememberTool(dir, opts.privacy === true))
  register(searchTool(dir))
  register(findSimilarTool(dir))
  register(readTool(dir))
  register(updateTool(dir, opts.privacy === true))
  register(projectTool(dir))
  register(homeTool())
}
