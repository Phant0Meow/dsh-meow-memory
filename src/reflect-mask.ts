/**
 * meow-memory — 反思轮遮蔽（v0.40.0）：反思轮结束（turn-stopping）时，把整轮内容从模型
 * 可见的 surface 上遮掉，只留一条简短说明（抬头 + memory_remember / memory_update 调用
 * JSON），省下整轮上下文（思考 + 发言 + 工具调用/结果）。
 *
 * 机制：宿主会话是只增的事件日志，模型看到的历史 = `session.deriveMessages()`，其只读
 * surface 节点（`session.surface.nodes`）。追加一条带 `surfaceOp: { op:'replace', ... }`
 * 的 user/message 替换事件，把本轮在 surface 上的连续节点区间顶掉——和宿主压缩摘要同一个
 * 官方机制。日志里原始事件一条不动（UI 只渲染 append 来历的节点，完整内容照旧在折叠气泡
 * 里可看），只有模型请求的边界消息被替换。
 *
 * 何时遮：反思轮自己运行期间不遮（模型每一步仍要看到完整上下文）；轮收尾（turn-stopping
 * 的 sawReflect 分支）才遮，此时所有产出已落日志、下一条 prompt 还没开始拼。旧会话不
 * 回扫：只遮「收尾那一刻」的反思轮，之前的轮次按原样发（KV 缓存命中稳定）。
 *
 * 遮哪些节点：只遮「本轮归属」的连续段——
 * - 反思指令（meow-memory 的 task 消息，含旧宿主无 source 的 steer 指令）
 * - 本轮所有 assistant/message、tool/result
 * - 本插件在本轮的其他消息（如步数上限提醒）
 * - 宿主 runtime-context 快照（遮掉后宿主检测到被替换，下一步会自动重发）
 * 不遮（且会把连续段切断）——system/message（系统提示更新）、developer/message（工具注册
 * 表变更）、别的插件注入的 user/message（agent-instructions / time-context / user-approval）、
 * 压缩摘要等替换节点。裁剪后的工具结果沿用原结果的归属，不看裁剪发生的时间。
 * **用户插话过的轮次整轮不遮**（里面混着真实问答）。
 *
 * 稳定性：替换说明只在遮蔽那一刻生成一次，之后作为事件永久落日志；以后无论重启、热重载、
 * 插件升级、改 prompt 文案，模型看到的都是同一份字节。
 *
 * 能力探测：追加时先按新版宿主形状 `{ op:'replace', startSeq, endSeq }` 尝试，失败（宿主
 * 校验在写入日志前就拒绝，日志不变）再试旧版 `{ op:'replace', start, end }`；都不行（宿主
 * 没有 replace 能力）就放弃——本次及以后的轮次保持原样上下文（降级为旧行为），绝不抛错。
 *
 * 只遮反思轮：dream 轮（多组、长任务）保持原样。
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { keyedValue, resolveSlotText } from './prompt-loader.js'
import { REFLECT_MARKER } from './reflect.js'
import { PLUGIN_SOURCE, isMeowSource, isMeowTaskMessage } from './source.js'

/** 写进「记忆已更新」清单的两个记忆工具（其余工具调用与文本全部丢弃）。 */
const REPORT_TOOL_NAMES = new Set(['memory_remember', 'memory_update'])

interface EventSourceLike {
  kind?: unknown
  plugin?: unknown
  mask?: unknown
  form?: unknown
  callId?: unknown
}

interface EventLike {
  type?: string
  seq?: number
  data?: {
    turn?: unknown
    source?: EventSourceLike | null
    content?: unknown
    message?: {
      content?: unknown
      source?: EventSourceLike | null
      toolCallId?: unknown
      isError?: unknown
    } | null
    name?: unknown
    arguments?: unknown
    isError?: unknown
  } | null
  surfaceOp?: unknown
}

/** 新旧宿主的 replace 都在原位置改写 surface，不是一次新的消息追加。 */
function replacementOf(ev: EventLike): { startSeq?: number; start?: number } | undefined {
  const op = ev.surfaceOp
  return op !== null && typeof op === 'object' ? op : undefined
}

/** user/message 的纯文本（只取 text 块）。 */
function userMessageText(ev: EventLike): string {
  const content = ev.data?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const b = block as { type?: unknown; text?: unknown }
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join(' ')
}

/**
 * 是否本插件的反思轮遮蔽替换事件（source 带 `mask: 'reflect'` 且是 surface replace 节点）。
 * 供 route 按会话算「哪些 turn 已遮蔽」、session/event 链跳过活跃度记账。
 */
export function isReflectMaskEvent(event: unknown): boolean {
  const ev = event as EventLike | null | undefined
  if (ev === null || ev === undefined || ev.type !== 'user/message') return false
  const source = ev.data?.source
  if (!isMeowSource(source)) return false
  if (source?.mask !== 'reflect') return false
  return replacementOf(ev) !== undefined
}

/** 本轮归属节点（可被遮蔽）。外来节点返回 false（既不遮也切断连续段）。 */
function isOwnedReflectNode(ev: EventLike, owned: ReadonlySet<number>): boolean {
  const replacement = replacementOf(ev)
  if (replacement !== undefined) {
    // 宿主只允许 tool/result 改写一个既有结果的内容。即使多次裁剪，仍和原调用同属一轮。
    const target = replacement.startSeq ?? replacement.start
    return ev.type === 'tool/result' && target !== undefined && owned.has(target)
  }
  if (ev.type === 'assistant/message' || ev.type === 'tool/result') return true
  if (ev.type !== 'user/message') return false
  const source = ev.data?.source
  if (source?.kind === 'user') return false // 真实用户消息（整轮跳过由调用方先判）
  if (isMeowSource(source)) return true // 反思指令 / 本轮其他本插件消息
  if (source?.kind === 'runtime-context') return true // 宿主运行时上下文快照（下一步自动重发）
  // 旧宿主 steer 落盘的指令消息没有 source：按标记开头识别（#146 同口径）
  return isMeowTaskMessage(source, userMessageText(ev), [REFLECT_MARKER])
}

/** 一段可替换的连续 surface 节点区间。 */
export interface ReflectMaskSegment {
  /** 段首 surface 节点 seq（新版 replace 的 startSeq / 旧版 start）。 */
  startSeq: number
  /** 段尾 surface 节点 seq（新版 replace 的 endSeq / 旧版 end）。 */
  endSeq: number
  /** 段内全部 surface 节点 seq（sourceEventSeqs 必须覆盖全部被遮节点）。 */
  seqs: number[]
}

/** 一条保留进简短说明的记忆工具调用。 */
export interface MemoryCallRecord {
  name: string
  /** 调用参数 JSON 文本（顶层 tool-call 的原始字符串 / PTC 归一化参数的 JSON）。 */
  argumentsText: string
}

/** 一份反思轮遮蔽计划。 */
export interface ReflectMaskPlan {
  /** 当前 turn 号（事件里 turn/start 携带）。 */
  turn: number | undefined
  segments: ReflectMaskSegment[]
  calls: MemoryCallRecord[]
}

function argsTextOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  try {
    const out = JSON.stringify(value)
    return typeof out === 'string' ? out : ''
  } catch {
    return ''
  }
}

function toolResultCallId(ev: EventLike): string {
  const source = ev.data?.message?.source
  if (typeof source?.callId === 'string') return source.callId
  const toolCallId = ev.data?.message?.toolCallId
  return typeof toolCallId === 'string' ? toolCallId : ''
}

function toolResultFailed(ev: EventLike): boolean {
  const message = ev.data?.message
  if (message?.isError === true) return true
  const content = message?.content
  if (!Array.isArray(content)) return false
  const first = content[0] as { isError?: unknown } | undefined
  return first?.isError === true
}

/**
 * 收集本轮成功的 memory_remember / memory_update 调用（按事件顺序）。
 * 两种形态都认：
 * - 顶层工具调用：assistant/message 的 tool-call 块（arguments 原始 JSON 串）+ tool/result 判失败；
 * - PTC 子调用：tool/ptc-dispatch 落定事件（name/arguments/isError 齐全；子调用不进 surface）。
 * 失败（isError）的调用不进清单——没写进去的记忆不能出现在「已更新」里。
 */
export function collectMemoryCalls(turnEvents: readonly unknown[]): MemoryCallRecord[] {
  interface Pending {
    name: string
    argumentsText: string
    failed: boolean
  }
  const out: Pending[] = []
  const byCallId = new Map<string, Pending>()
  for (const raw of turnEvents) {
    const ev = raw as EventLike
    if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content
      if (!Array.isArray(content)) continue
      for (const blockRaw of content) {
        const block = blockRaw as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }
        if (block?.type !== 'tool-call' || typeof block.name !== 'string' || !REPORT_TOOL_NAMES.has(block.name)) continue
        const callId = typeof block.id === 'string' ? block.id : ''
        if (callId.length > 0 && byCallId.has(callId)) continue
        const rec: Pending = { name: block.name, argumentsText: argsTextOf(block.arguments), failed: false }
        out.push(rec)
        if (callId.length > 0) byCallId.set(callId, rec)
      }
    } else if (ev.type === 'tool/result') {
      const callId = toolResultCallId(ev)
      const rec = callId.length > 0 ? byCallId.get(callId) : undefined
      if (rec !== undefined && toolResultFailed(ev)) rec.failed = true
    } else if (ev.type === 'tool/ptc-dispatch') {
      const name = ev.data?.name
      if (typeof name !== 'string' || !REPORT_TOOL_NAMES.has(name)) continue
      out.push({ name, argumentsText: argsTextOf(ev.data?.arguments), failed: ev.data?.isError === true })
    }
  }
  return out.filter((rec) => !rec.failed).map((rec) => ({ name: rec.name, argumentsText: rec.argumentsText }))
}

/**
 * 计算本 turn 的遮蔽计划。返回 null = 不该遮 / 不能遮（不是反思轮、用户插话过、
 * 已遮过、没有可替换的连续节点段、缺 turn/start 等）。
 * @param events - 会话事件（自己/全量均可；按 seq 对齐 surface）。
 * @param surfaceNodes - 当前 surface 节点 seq（模型可见顺序，`session.surface.nodes`）。
 */
export function planReflectMask(events: readonly unknown[], surfaceNodes: readonly number[]): ReflectMaskPlan | null {
  const evs = events as EventLike[]
  let startIdx = -1
  for (let i = evs.length - 1; i >= 0; i--) {
    if (evs[i]?.type === 'turn/start') {
      startIdx = i
      break
    }
  }
  if (startIdx < 0) return null
  const turnStart = evs[startIdx] as EventLike
  const turnStartSeq = typeof turnStart.seq === 'number' ? turnStart.seq : undefined
  if (turnStartSeq === undefined) return null
  const turnEvents = evs.slice(startIdx)
  const authored = turnEvents.filter((ev) => replacementOf(ev) === undefined)

  // 用户插话过的整理轮不参与遮蔽（原样上下文发给模型）
  for (const ev of authored) {
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') return null
  }
  // 本 turn 已遮过（幂等；turn-stopping 一轮内可能触发多次）
  if (turnEvents.some((ev) => isReflectMaskEvent(ev))) return null
  // 必须确实是反思轮：turn 内有反思任务指令
  const hasInstruction = authored.some((ev) => ev.type === 'user/message'
    && isMeowTaskMessage(ev.data?.source, userMessageText(ev), [REFLECT_MARKER]))
  if (!hasInstruction) return null

  const owned = new Set<number>()
  for (const ev of turnEvents) {
    if (typeof ev.seq === 'number' && isOwnedReflectNode(ev, owned)) owned.add(ev.seq)
  }

  // 按当前 surface 顺序扫描：本轮归属节点必须连续成段才能 replace；中间夹的外来节点
  // （system/developer/别的插件注入/压缩摘要）不遮并切断当前段。
  // 本轮消息从末尾追加，原位改写不会跨过仍幸存的旧节点。只扫最后一个旧节点之后的尾部；
  // 尾部也可能全是本轮才写入的旧裁剪副本，因此仍要按归属判断，不能对 seq 二分。
  let tail = surfaceNodes.length
  while (tail > 0) {
    const seq = surfaceNodes[tail - 1]
    if (typeof seq === 'number' && seq <= turnStartSeq) break
    tail--
  }
  const runs: number[][] = []
  let current: number[] | null = null
  for (let i = tail; i < surfaceNodes.length; i++) {
    const seq = surfaceNodes[i]
    if (typeof seq !== 'number') continue
    if (owned.has(seq)) {
      if (current === null) {
        current = []
        runs.push(current)
      }
      current.push(seq)
    } else {
      current = null
    }
  }
  if (runs.length === 0) return null

  return {
    turn: typeof turnStart.data?.turn === 'number' ? turnStart.data.turn : undefined,
    segments: runs.map((seqs): ReflectMaskSegment => ({
      startSeq: seqs[0] as number,
      endSeq: seqs[seqs.length - 1] as number,
      seqs,
    })),
    calls: collectMemoryCalls(authored),
  }
}

/**
 * 生成替换说明文本（prompt 槽位 reflect-mask，三语外置）：抬头 + 「记忆已更新如下：」
 * + 每条调用一行 `- memory_remember {json}`。没有成功调用时填 labels 的 reflect.maskNone。
 */
export function buildReflectMaskText(calls: readonly MemoryCallRecord[], lang?: string): string {
  const callsText = calls.length === 0
    ? keyedValue('labels', 'reflect.maskNone', lang)
    : calls.map((call) => (call.argumentsText.length > 0 ? `- ${call.name} ${call.argumentsText}` : `- ${call.name}`)).join('\n')
  return resolveSlotText('reflect-mask', { calls: callsText }, lang)
}

/** 遮蔽结果（供调用方记日志/落盘已遮蔽的 turn 号）。 */
export interface ReflectMaskOutcome {
  masked: boolean
  turn?: number
  segments: number
}

interface AppendableSession {
  surface?: { nodes?: unknown }
  append?: (type: string, message: unknown, opts?: unknown) => unknown
  ownEvents?: () => unknown
  events?: unknown
}

function eventsOf(session: AppendableSession): unknown[] {
  if (typeof session.ownEvents === 'function') {
    try {
      const evs = session.ownEvents()
      if (Array.isArray(evs)) return evs
    } catch {
      /* 落到 events */
    }
  }
  return Array.isArray(session.events) ? session.events : []
}

/** 追加一条替换事件：先试新版宿主形状（startSeq/endSeq），再试旧版（start/end）。 */
function appendMaskReplacement(session: AppendableSession, text: string, seg: ReflectMaskSegment): boolean {
  if (typeof session.append !== 'function') return false
  const shapes = [
    { op: 'replace', startSeq: seg.startSeq, endSeq: seg.endSeq },
    { op: 'replace', start: seg.startSeq, end: seg.endSeq },
  ]
  for (const surfaceOp of shapes) {
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      source: { ...PLUGIN_SOURCE, mask: 'reflect' },
    })
    try {
      // 宿主校验在写入日志前就拒绝错误形状（append 抛错但日志不变），
      // 所以可以安全地按新旧两种形状依次尝试；都不行 = 宿主无 replace 能力 → 降级。
      session.append.call(session, 'user/message', message, { surfaceOp, sourceEventSeqs: [...seg.seqs] })
      return true
    } catch {
      /* 试下一种形状 */
    }
  }
  return false
}

/**
 * 在反思轮收尾时调用：把本轮内容从模型可见 surface 上遮掉，只留简短说明。
 * 绝不抛错（宿主 turn-stopping 监听器里失败只会吞掉，这里显式兜住并返回 masked:false）。
 * @param session - 宿主会话对象（`agent.session`）；缺 surface / append 的旧宿主自动降级。
 */
export function maskReflectTurn(session: unknown): ReflectMaskOutcome {
  try {
    const s = session as AppendableSession | null | undefined
    if (s === null || s === undefined || typeof s.append !== 'function') return { masked: false, segments: 0 }
    const nodes = s.surface?.nodes
    if (!Array.isArray(nodes) || !nodes.length) return { masked: false, segments: 0 }
    const plan = planReflectMask(eventsOf(s), nodes)
    if (plan === null) return { masked: false, segments: 0 }
    const text = buildReflectMaskText(plan.calls)
    let count = 0
    for (const seg of plan.segments) {
      if (!appendMaskReplacement(s, text, seg)) break
      count++
    }
    return { masked: count > 0, ...(plan.turn === undefined ? {} : { turn: plan.turn }), segments: count }
  } catch {
    return { masked: false, segments: 0 }
  }
}

/**
 * 从事件日志算出「哪些 turn 已被遮蔽」（横条提示用）。替换事件是在反思轮收尾时、
 * turn/end 之前追加的，所以它落在该 turn 的区间内 → 记当前 turn 号。
 */
export function maskedReflectTurnsOf(events: readonly unknown[]): number[] {
  const turns: number[] = []
  const seen = new Set<number>()
  let turn: number | undefined
  for (const raw of events) {
    const ev = raw as EventLike
    if (ev?.type === 'turn/start') {
      const t = ev.data?.turn
      turn = typeof t === 'number' ? t : undefined
      continue
    }
    if (turn === undefined || seen.has(turn)) continue
    if (isReflectMaskEvent(ev)) {
      seen.add(turn)
      turns.push(turn)
    }
  }
  return turns
}
