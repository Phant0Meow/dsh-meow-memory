/**
 * 分支会话继承来的记忆任务清理（#154）。
 *
 * 问题：反思 / 手动 dream 的任务消息是在 `agent/turn-stopping` 里 followup 进
 * `next-turn` 的，早于本轮的 `turn/end` 落盘。宿主的分支恰好切在 `turn/end`：
 * 母会话到这个位置的事件前缀被原样复制，收件箱投影重放后，子会话的队列里就留下
 * 一条「待发送」的 `[meow-memory-reflect]`——入队事件在切点内，消费事件（下一条
 * `agent/inbox/spliced`）和整个整理轮都在切点外。母会话里任务早已消费完成，子会话
 * 的模型却看不到那次整理，下一次发送时把它当新任务再跑一遍（白烧一次模型调用）。
 *
 * 修法（用户拍板 2026-12-26）：子会话一就绪就清账——在 `agent/created` 里把「由
 * 继承前缀里的事件插入、且此刻仍待发送」的记忆任务从收件箱移除。宿主在这个事件的
 * 全部监听器结束之前不会放行排队中的输入，所以清理一定赶在任务被认领之前；
 * 这时会话已过 announce、可以写入。入队路径（turn-stopping → followup）一行不动。
 *
 * 判定「继承来的」不靠消息内容，靠插入它的 splice 事件的序号：宿主自己也是这么划的
 * （复制来的输入不算子会话的新请求）。子会话建立之后自己入队的任务（序号 ≥
 * inheritedEventCount）一律保留——恢复一个用过的分支时，它自己排队、还没跑的任务照常运行。
 * 顺带的效果：本修复之前建出来、残留便条的旧分支，重新打开时也会被清掉。
 *
 * 只动任务消息（反思 / dream 标记、无 form）。用户自己排队的话、快照 / 通知类注入
 * 不归这里管。`subagent_fork` 建的子代理会话同样是 seeded，走同一条规则——子代理本就
 * 不参与记忆任务。
 *
 * 兼容：逐步能力探测，缺任何一环都保持原状、绝不抛（`agent/created` 的监听器一抛，
 * 宿主会判定整个 agent 创建失败）。`agent/created`、`inbox.remove`、`isSeeded` /
 * `inheritedEventCount`、`snapshotEvents()` / `ownEvents()` 在 0.1.5-rc.3、0.2.2-rc.5、
 * 0.3.0-rc.2 / rc.4 / rc.5 的 npm 包里核对过都有，所以这个清理事实上全版本生效；异步读
 * 接口 `readEvents()` 是 0.2.3 才加的（0.2.2-rc.5 还没有）。旧宿主上这个事件是「发完
 * 不等」的模式，返回的 promise 没人等，所以同步读的那条路径不留任何 await——清理就在
 * 监听器被调用的当下完成，不依赖宿主等不等。
 */

import { DREAM_MARKER } from './dream.js'
import { REFLECT_MARKER } from './reflect.js'
import { isMeowSource, isMeowTaskMessage } from './source.js'

/** 本函数用到的会话最小形状（宿主 Session 的子集；字段逐个探测）。 */
interface SeededSessionLike {
  header?: { isSeeded?: unknown }
  inheritedEventCount?: unknown
  readEvents?: (fromSeq?: number) => Promise<unknown>
  ownEvents?: () => unknown
  snapshotEvents?: (fromSeq?: number) => unknown
}

/** 宿主 Inbox 的最小形状。 */
interface InboxLike {
  nextTurn?: unknown
  nextStep?: unknown
  remove?: (messageId: unknown) => boolean
}

interface AgentLike {
  session?: SeededSessionLike
  inbox?: InboxLike
}

interface PendingMessageLike {
  id?: unknown
  source?: unknown
  content?: unknown
}

/** 待发送消息的正文（多段 text 拼接；判定只看开头）。 */
function textOf(message: PendingMessageLike): string {
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((b) => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => (b as { text: string }).text)
    .join(' ')
}

/**
 * 一条待发送消息是否为本插件的记忆任务（反思 / dream）。id 不是字符串就无从移除，不算。
 * 比 isMeowTaskMessage 多一道「source 必须是本插件的」：那个判定为了兼容旧宿主落盘的
 * 无 source 指令帧，允许 source 缺席；这里是要**删**消息，判错的代价不一样——拿不出
 * 生产者身份的一律不动。
 */
function isMemoryTask(message: unknown): message is PendingMessageLike {
  if (typeof message !== 'object' || message === null) return false
  const m = message as PendingMessageLike
  return typeof m.id === 'string' && isMeowSource(m.source) && isMeowTaskMessage(m.source, textOf(m), [REFLECT_MARKER, DREAM_MARKER])
}

/** 子会话自己的 splice 事件插入过的消息 id。 */
function ownInsertedIds(events: readonly unknown[]): Set<string> {
  const ids = new Set<string>()
  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    const e = event as { type?: unknown; data?: { inserted?: unknown } }
    if (e.type !== 'agent/inbox/spliced' || !Array.isArray(e.data?.inserted)) continue
    for (const message of e.data.inserted) {
      const id = (message as { id?: unknown } | null | undefined)?.id
      if (typeof id === 'string') ids.add(id)
    }
  }
  return ids
}

/**
 * 移除分支会话从母会话继承来、此刻仍待发送的记忆任务。
 * @param agent - `agent/created` 载荷里的 agent。
 * @param signal - 宿主的创建取消信号；已取消就不写（这次创建反正会回滚）。
 * @returns 移除的条数；宿主有异步读接口 `readEvents()` 时是 Promise，否则同步返回。
 *   任何一环不具备（更老的宿主 / 非分支 / 读不到事件）都是 0。
 */
export function purgeInheritedMemoryTasks(agent: unknown, signal?: { aborted?: boolean }): number | Promise<number> {
  if (signal?.aborted === true) return 0
  const a = (typeof agent === 'object' && agent !== null ? agent : {}) as AgentLike
  const session = a.session
  if (session?.header?.isSeeded !== true) return 0
  const inherited = session.inheritedEventCount
  if (typeof inherited !== 'number' || !Number.isSafeInteger(inherited) || inherited <= 0) return 0
  const inbox = a.inbox
  if (typeof inbox?.remove !== 'function') return 0
  const remove = inbox.remove // 取成局部变量：闭包里对属性的收窄会丢
  // 先看队列里有没有本插件的任务：没有就不读事件（普通分支会话零开销）。
  const pending: PendingMessageLike[] = []
  for (const queue of [inbox.nextTurn, inbox.nextStep]) {
    if (!Array.isArray(queue)) continue
    for (const message of queue) if (isMemoryTask(message)) pending.push(message)
  }
  if (pending.length === 0) return 0

  /** 读到了子会话自己的事件之后的部分：继承来的移除，自己入队的保留。 */
  const settle = (events: unknown): number => {
    if (!Array.isArray(events) || signal?.aborted === true) return 0 // 读不到就分不清继承与自发：保持原状
    const own = ownInsertedIds(events)
    let removed = 0
    for (const message of pending) {
      if (own.has(message.id as string)) continue // 子会话自己入队的，保留
      if (remove(message.id)) removed++
    }
    return removed
  }
  // 0.2.3+：异步读；其余两条同步读路径不留 await（见文件头注释）。
  if (typeof session.readEvents === 'function') return session.readEvents(inherited).then(settle)
  if (typeof session.ownEvents === 'function') return settle(session.ownEvents())
  if (typeof session.snapshotEvents === 'function') return settle(session.snapshotEvents(inherited))
  return 0
}
