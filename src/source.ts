/**
 * 插件消息的生产者身份（DSH session format v4 准入契约）。
 *
 * dsh 0.1.7 起，v4 会话要求每条消息的生产者「自报家门」：退役的通用 kind
 * `plugin` 在写入（encodeCurrentEvent）与读取（行准入）两侧都会被拒，报
 * `format v4 message requires a producer-owned source kind` —— 插件的快照/通知
 * 消息一注入就整轮失败。第三方插件的规范形态是 `plugin:<包名>`，与官方迁移器
 * 对历史会话的处理一致：`{ kind: 'plugin', plugin: 'meow-memory' }` →
 * `{ kind: 'plugin:meow-memory' }`（并丢弃 plugin 字段）。
 *
 * 由此，识别端必须同时认这两种形态：当前形态来自本插件新写入的消息，
 * 退役形态来自尚未迁移的历史日志。
 */

import type { ContextFormed } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:meow-memory': {
      kind: 'plugin:meow-memory'
      /** 反思轮遮蔽的替换说明（v0.40.0）：surface `replace` 事件上带这个标记，
       *  与普通快照/通知区分（它们都是 `form` 形态，遮蔽消息没有 form）。 */
      mask?: 'reflect'
    } & ContextFormed
  }
}

/** 插件名（= 包名后半段），同时是生产者 kind 的后缀。 */
export const PLUGIN_NAME = 'meow-memory'

/** 本插件写入消息时声明的生产者 kind。 */
export const PLUGIN_KIND = `plugin:${PLUGIN_NAME}` as const

/** 本插件消息的 source 基座；带 form 的调用点在其上展开。 */
export const PLUGIN_SOURCE = { kind: PLUGIN_KIND } as const

/** 消息 source 的最小可判别形状（durable 行与客户端投影节点通用）。 */
interface SourceLike {
  kind?: unknown
  plugin?: unknown
}

/**
 * 判定一条消息是否由本插件生产。
 * @param source - 消息 source 字段（未知输入，可能是投影节点或日志行）。
 * @returns 当前形态 `plugin:meow-memory` 或退役形态 `plugin` + 插件名时为 true。
 */
export function isMeowSource(source: unknown): boolean {
  if (source === null || typeof source !== 'object') return false
  const record = source as SourceLike
  if (record.kind === PLUGIN_KIND) return true
  return record.kind === 'plugin' && record.plugin === PLUGIN_NAME
}

/**
 * 整理任务消息（反思 / Dream 指令）的形态判定（#146）。
 *
 * 插件自己发出的任务消息只有一种形态：source 是本插件的（旧宿主 agent.steer 落盘的
 * 指令帧没有 source），没有 form，正文**以**标记开头（buildReflectMessage /
 * buildDreamMessage 均为 `${MARKER} …`）。长期记忆快照 / 通知同样带本插件 source，
 * 正文却是完整的记忆条目——只要某条记忆里提到过 "[meow-memory-reflect]"（这套
 * 机制很容易被记下来），按「全文包含标记」判定就会把每个被快照注入的普通用户轮
 * 误认成整理轮：自动反思被跳过（sawReflect）、普通请求按 delegate 覆盖模型。
 * 所以统一口径：不是用户亲手发的、没有 form、trimStart 后以标记开头。
 * 标记常量由调用方传入（reflect.ts / dream.ts 各自持有，这里不反向依赖）。
 * @param source - 消息 source 字段（未知输入，可能是投影节点或日志行）。
 * @param text - 消息文本（多段可先 join；只看开头）。
 * @param markers - 允许出现在开头的标记。
 */
export function isMeowTaskMessage(source: unknown, text: string, markers: readonly string[]): boolean {
  if (source !== undefined && source !== null) {
    if (typeof source !== 'object') return false
    const record = source as SourceLike & { form?: unknown }
    if (record.kind === 'user') return false // 用户亲手发的消息绝不判标记（防引用标记文本误伤）
    if (record.form !== undefined) return false // snapshot / notice 形态
    if (!isMeowSource(source)) return false // 别的插件的消息不认
  }
  const head = text.trimStart()
  return markers.some((m) => head.startsWith(m))
}
