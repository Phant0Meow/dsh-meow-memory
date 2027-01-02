/**
 * meow-memory — 反思轮折叠 UI（client 端）。
 *
 * 目标：记忆反思/dream 轮（prompt 注入 + 后续 think/tool call/汇报）不刷屏——
 * 折叠成一条横条（默认折叠），点击横条向下展开成一个大卡片，对话记录
 * 显示在卡片里面；再点收起。原始消息流里的行始终隐藏。
 *
 * 机制（纯插件，不改 dsh 本体）：
 * - 挂 conversation.composer.dock（随宿主形态取会话快照：0.1.2- 读 session prop，
 *   0.1.3+/0.1.5 用 useChat hook，见 MemoryFoldDock）；
 * - computeFoldGroups 从快照识别 meow-memory 注入的 context 节点及其 turn 范围；
 * - DOM：chat 视图每个节点行有稳定 data-chat-flow-key 锚点，隐藏 + 原位插入
 *   横条锚点（细条 bar + 展开卡片 body）；展开时把原始行 cloneNode 进卡片
 *   （复用原渲染样式，克隆为静态快照，交互不复制）；
 * - MutationObserver 兜底：视图切换（chat↔trajectory）/元素重建后自动重新应用。
 *   防自循环：applyFoldState 只做幂等操作（属性写入/元素存在性），不重建、
 *   不碰卡片内容——卡片内容只在 toggle 时同步填充/清空。
 * - 两条入口都做相关性判断（#144）：渲染路径只在折叠相关状态变化时重放（sync），
 *   observer 路径只对可能让折叠过期的 DOM 变动重放（client-fold-observer.ts）。
 *   流式输出时两者原本每个 delta / 每次停顿都会全量重放，apply 开头的强制布局
 *   与整流扫描是 renderer CPU 的大头。
 */

import { createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ConversationSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import type { AssistantChatData, ChatNode, ToolChatData } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { blocksToText, computeFoldGroups, computeInjectionGroups, foldLabel, formatInjectionClock, memoryTurnNumbers, toolCallDetail, type FoldGroup, type InjectionGroup } from './client-fold.ts'
import {
  applyVanishDom,
  computeVanishDecision,
  SENTINEL_ATTR,
  startVanishObserver,
  type VanishDecision,
} from './client-delegate-vanish.ts'
import { applyDelegateNotices, computeDelegateNotices, startDelegateStateSync, onDelegateStateChange, type DelegateNotice } from './client-delegate-notice.ts'
import { chatFlows, flowElements } from './client-conversation-dom.ts'
import { foldMutationMatters } from './client-fold-observer.ts'
import { startDreamIconManager } from './client-dream-icon.ts'
import { startParticipationMenu } from './client-participation-menu.ts'
import { startMenuDreamFace } from './client-menu-dream.ts'
import { startTrustMenu } from './client-trust-menu.ts'
import { applySettingsPage } from './settings-page.ts'
import { installI18n, onUiLocaleChange, t } from './i18n/index.js'

/** 折叠行标记（CSS 规则隐藏）。 */
const FOLDED_ATTR = 'data-meow-memory-folded'
const ANCHOR_ATTR = 'data-meow-memory-anchor'
const BODY_ATTR = 'data-meow-memory-body'
const INJ_ANCHOR_ATTR = 'data-meow-injection-anchor'
const INJ_BODY_ATTR = 'data-meow-injection-body'
const INJ_PROMPT_ATTR = 'data-meow-injection-prompt'

const FOLD_CSS = `[${FOLDED_ATTR}="true"] { display: none !important; }
[data-meow-detail-body] {
  display: none;
  margin: 2px 0 8px 22px;
  padding: 8px 10px;
  font-size: 13px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-secondary, rgba(190,190,190,.9));
  background: rgba(127,127,127,.06);
  border: 1px solid rgba(127,127,127,.12);
  border-radius: 8px;
  font-family: ui-monospace, 'Cascadia Code', Consolas, 'Courier New', monospace;
}
[data-meow-detail-body="think"] {
  font-family: inherit;
  font-style: italic;
  opacity: .9;
}
[${INJ_BODY_ATTR}] {
  display: none;
  margin: 2px 0 8px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-secondary, rgba(190,190,190,.9));
  background: rgba(127,127,127,.05);
  border: 1px solid rgba(127,127,127,.12);
  border-radius: 8px;
  font-family: ui-monospace, 'Cascadia Code', Consolas, 'Courier New', monospace;
}
[${INJ_PROMPT_ATTR}] {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}
/* 用户 prompt 气泡：样式对齐 dsh 本体 UserStyleBubble（MessageItem.module.css
 * .userStack/.bubble）——同 token 同尺寸，主题切换自动跟随。 */
[${INJ_PROMPT_ATTR}] > [data-meow-inj-bubble] {
  max-width: min(525px, 82%);
  padding: 10px 16px;
  border-radius: 22px;
  background: var(--dsw-specific-bubble);
  color: var(--dsw-alias-label-primary);
  font-size: 16px;
  line-height: 24px;
  white-space: pre-wrap;
  word-break: break-word;
}
[data-meow-inj-actions] {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 28px;
  background: transparent;
}
[data-meow-inj-time] {
  padding-right: 12px;
  font-size: 14px;
  line-height: 24px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
  background: transparent;
}
@media (hover: hover) {
  [data-meow-inj-time] {
    opacity: 0;
    transition: opacity 80ms ease;
  }
  [${INJ_PROMPT_ATTR}]:hover [data-meow-inj-time],
  [${INJ_PROMPT_ATTR}]:focus-within [data-meow-inj-time] {
    opacity: 1;
  }
}
[data-meow-inj-copy] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 6px;
  border: none;
  border-radius: 28px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
[data-meow-inj-copy]:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}`

/** 签名属于展开卡片 DOM；不同会话/同会话的不同视图不能共享，重建后重新填充。 */
const bodySigs = new WeakMap<HTMLElement, string>()

/** 原始行当前文本签名（全文：流式补全是尾部追加，截断会漏检）。 */
function sigOf(container: HTMLElement, keys: readonly string[]): string {
  return keys.map((key) => flowRow(container, key)?.textContent ?? '').join('\u0001')
}

/** 匹配某 key 的原始节点行（key 含特殊字符时 CSS.escape）。 */
function flowRow(container: HTMLElement, key: string): HTMLElement | null {
  return flowElements(container, `[data-chat-flow-key="${CSS.escape(key)}"]`)
    .find((row) => row.closest(`[${BODY_ATTR}]`) === null) ?? null
}

/** 匹配某折叠组的横条锚点。 */
function anchorOf(container: HTMLElement, id: string): HTMLElement | null {
  return flowElements(container, `[${ANCHOR_ATTR}="${CSS.escape(id)}"]`)[0] ?? null
}

/** 折叠横条的落点行（#53/#58/#72）：锚点节点在 0.2.x 上可能不渲染——旧格式
 *  meow 注入 context 被 chat-visibility 排除出可见流，没有自己的行。回退链：
 *  组内第一个有 DOM 的节点行 → 该 turn 的第一行（宿主原生 turn-trigger 卡或
 *  用户消息所在行）。找到的都是"往它前面插横条"，不隐藏。 */
function foldAnchorRow(container: HTMLElement, group: FoldGroup): HTMLElement | null {
  const exact = flowRow(container, group.id)
  if (exact !== null) return exact
  for (const key of group.keys) {
    const row = flowRow(container, key)
    if (row !== null) return row
  }
  if (typeof group.turn === 'number') {
    const turnRow = flowElements(container, `[data-chat-turn="${group.turn}"]`).find((row) => row.closest(`[${BODY_ATTR}]`) === null) ?? null
    if (turnRow !== null) return turnRow
  }
  return null
}

/** 构建/更新一个折叠组的锚点（细条 bar + 展开卡片 body）。
 *  幂等：元素只创建一次，文本仅在变化时写入——重建/反复写文本会触发
 *  MutationObserver → 自我循环（横条被反复替换，点击必然丢失）。 */
function ensureAnchor(
  container: HTMLElement,
  group: FoldGroup,
  expanded: boolean,
  onToggle: (id: string) => void,
): void {
  let anchor = anchorOf(container, group.id)
  if (anchor === null) {
    const startRow = foldAnchorRow(container, group)
    if (startRow === null || startRow.parentElement === null) return
    anchor = document.createElement('div')
    anchor.setAttribute(ANCHOR_ATTR, group.id)
    startRow.parentElement.insertBefore(anchor, startRow)
  }
  let bar = anchor.querySelector<HTMLButtonElement>(':scope > button')
  if (bar === null) {
    bar = document.createElement('button')
    bar.type = 'button'
    bar.style.cssText = [
      'display:block;width:100%;margin:4px 0;padding:5px 12px;',
      'font-size:12px;line-height:1.6;text-align:left;cursor:pointer;',
      'color:var(--dsw-alias-label-secondary, rgba(127,127,127,.9));',
      'background:rgba(127,127,127,.07);border:1px solid rgba(127,127,127,.14);',
      'border-radius:999px;',
    ].join('')
    bar.addEventListener('click', () => onToggle(group.id))
    anchor.appendChild(bar)
  }
  const label = foldLabel(group, expanded)
  if (bar.textContent !== label) bar.textContent = label
  // 语言切换后重放：tooltip 也跟着文案走（纯 DOM 属性，同样不随 React 更新）。
  const hint = t(expanded ? 'inject.collapse' : 'inject.expand')
  if (bar.title !== hint) bar.title = hint
  let body = anchor.querySelector<HTMLElement>(`:scope > [${BODY_ATTR}]`)
  if (body === null) {
    body = document.createElement('div')
    body.setAttribute(BODY_ATTR, 'true')
    body.style.display = 'none'
    body.style.cssText = [
      'display:none;',
      'background:rgba(127,127,127,.05);',
      'border:1px solid rgba(127,127,127,.12);',
      'border-radius:12px;',
      'margin:2px 0 6px;',
      'padding:6px 10px;',
      'max-height:70vh;',
      'overflow-y:auto;',
    ].join('')
    anchor.appendChild(body)
  }
}

/**
 * 给克隆的静态行补上折叠块（Think / tool call）的展开能力。
 * 背景：dsh UI 的 DisclosureRow 展开内容（think 全文 / tool 详情）是 React 条件渲染
 * （open && children），折叠时不在 DOM 里——纯 DOM 克隆会永久丢失，且 React 事件
 * 不复制导致"点不开"。这里用快照数据把详情补进克隆 DOM，并用原生 click 切换
 * data-open + 显示/隐藏（幂等：每行只增强一次，fillBody 每次重建克隆）。
 */
function attachDisclosure(rowEl: HTMLElement, label: string, text: string): void {
  const root = rowEl.parentElement
  if (root === null) return
  if (root.querySelector(':scope > [data-meow-detail-body]') !== null) return // 已增强
  const body = document.createElement('div')
  body.setAttribute('data-meow-detail-body', label)
  body.textContent = text
  body.style.display = 'none'
  root.appendChild(body)
  rowEl.addEventListener('click', () => {
    const open = root.getAttribute('data-open') === 'true'
    root.setAttribute('data-open', open ? '' : 'true')
    body.style.display = open ? 'none' : 'block'
  })
}

/** 增强一个克隆行：按快照数据补 Think/tool/context 详情（同类块按 DOM 顺序匹配源顺序）。 */
function enhanceClone(clone: HTMLElement, node: ChatNode | undefined): void {
  if (node === undefined) return
  // 注意：assistant 节点在 ChatNodeDataMap 注册的 kind 是 'assistant-step'（dsh 源码
  // conversation-nodes/assistant.ts），不是 'assistant'——写错则 think 增强永不生效。
  if (node.kind === 'assistant-step') {
    // issue #2：异常数据缺 blocks 时按空数组处理，不让增强路径抛错。
    const blocks = (node.data as AssistantChatData).blocks ?? []
    const reasoning = blocks.filter((b): b is Extract<typeof b, { kind: 'reasoning' }> => b.kind === 'reasoning')
    const toolCalls = blocks.filter((b): b is Extract<typeof b, { kind: 'tool-call' }> => b.kind === 'tool-call')
    const thinkRows = Array.from(clone.querySelectorAll<HTMLElement>('[data-variant="think"]'))
    thinkRows.forEach((root, i) => {
      const text = reasoning[i]?.text
      const rowEl = root.querySelector<HTMLElement>('[data-disclosure-row]')
      if (text !== undefined && rowEl !== null) attachDisclosure(rowEl, 'think', text)
    })
    const toolRows = Array.from(clone.querySelectorAll<HTMLElement>('[data-disclosure-row]'))
      .filter((el) => el.closest('[data-variant="think"]') === null)
    toolRows.forEach((rowEl, i) => {
      const block = toolCalls[i]
      if (block !== undefined) attachDisclosure(rowEl, 'tool', toolCallDetail(block))
    })
  } else if (node.kind === 'tool-call') {
    const root = (node.data as ToolChatData).root
    if (root === undefined) return // issue #2：异常数据无 root 时跳过增强（与 toolNameOfBlock 同防护）
    const rowEl = clone.querySelector<HTMLElement>('[data-disclosure-row]')
    if (rowEl === null) return
    const name = 'name' in root ? root.name : (root.call?.name ?? root.callId)
    // #86-②：传整份 root，参数由 toolArgsOf 兜底链解析（argsRaw/arguments/对象参数），
    // 形状偏差降级为只显示工具名——绝不抛进 slot 渲染（会连锁拆掉整个 dock）。
    const detail = toolCallDetail({ name, root })
    const resultText = 'content' in root ? blocksToText(root.content) : ''
    attachDisclosure(rowEl, 'tool', resultText.length > 0 ? `${detail}\n\n${t('inject.result')}\n${resultText}` : detail)
  } else if (node.kind === 'context') {
    // 上下文注入行（反思/dream 指令 prompt）：补完整文本可展开查看。
    const content = (node.data as { content?: readonly { type?: string; text?: string }[] }).content
    const text = blocksToText(content ?? [])
    const rowEl = clone.querySelector<HTMLElement>('[data-disclosure-row]')
    if (rowEl !== null && text.length > 0) attachDisclosure(rowEl, 'context', text)
  }
}

/** 填充/清空一个组的展开卡片（克隆原始行，静态快照；签名记录供自愈比对）。 */
function fillBody(container: HTMLElement, id: string, visible: boolean, keys: readonly string[], session: ConversationSnapshot): void {
  const anchor = anchorOf(container, id)
  if (anchor === null) return
  const body = anchor.querySelector<HTMLElement>(`:scope > [${BODY_ATTR}]`)
  if (body === null) return
  body.replaceChildren()
  if (!visible) {
    body.style.display = 'none'
    bodySigs.delete(body)
    return
  }
  body.style.display = 'block'
  for (const key of keys) {
    const row = flowRow(container, key)
    if (row === null) continue
    const clone = row.cloneNode(true) as HTMLElement
    // 克隆去掉折叠标记与流锚点：卡片内展示，且不再被当作原始行匹配。
    clone.removeAttribute(FOLDED_ATTR)
    clone.removeAttribute('data-chat-flow-key')
    clone.removeAttribute('data-chat-anchor-key')
    clone.removeAttribute('data-chat-flow-kind')
    // #93 问题二/五：展开区只留正文。同一 assistant 步骤行里混着本轮 tool-call 块
    // （宿主卡片带「已调用工具并运行了代码」外壳 + memory_search 等调用行）——整块
    // 剔除 [data-chat-call-id]（属性是宿主渲染钩子、插件从未消费），再删掉剔除后
    // 留下的纯空白行。只作用于展开克隆体，原始行不动。
    for (const el of Array.from(clone.querySelectorAll<HTMLElement>('[data-chat-call-id]'))) {
      const host = el.parentElement
      if (host !== null && host !== clone) host.remove()
      else el.remove()
    }
    for (const child of Array.from(clone.children)) {
      if (child.textContent?.trim() === '' && child.querySelector('[data-disclosure-row], [data-chat-call-id]') === null) {
        child.remove()
      }
    }
    body.appendChild(clone)
    // #86-②：单行增强失败降级为未增强行——enhanceClone 链上一处抛错会沿
    // applyFoldState 传进 useLayoutEffect，被外壳按 slot 崩溃处理拆掉整个 dock
    // （#92 症状：折叠条整块消失），这里兜住。
    try {
      enhanceClone(clone, session.chat?.nodes.get(key))
    } catch {
      /* 该行详情缺失可接受，其余行继续 */
    }
  }
  // #100：虚拟滚动下组内所有行都不在当前 DOM（未进视口）→ 逐行 continue 后 body
  // 是个 display:block 的空卡片。给占位提示行；行挂载后 observer 触发重放，
  // sigOf 随行文本变化 → bodySigs 失配 → 重克隆吞掉提示、填入真正文（自愈）。
  if (body.childElementCount === 0) {
    const hint = document.createElement('div')
    hint.setAttribute('data-meow-memory-unloaded', 'true')
    hint.textContent = t('fold.body.unloaded')
    hint.style.color = 'var(--dsw-alias-label-secondary, inherit)'
    hint.style.fontSize = '12px'
    body.appendChild(hint)
  }
  segmentDreamGroups(body)
  bodySigs.set(body, sigOf(container, keys))
}

/** dream 组标记（AI 终稿回复首行必须携带，prompt 由 dream.ts 填入 {groupMarker}）。 */
const GROUP_MARKER_RE = /\[meow-dream-group\s+(\d+)\/(\d+)[\s·]*([^\]]*)\]/

/** 从克隆体的文本节点里剥掉第一处组标记（标题已单独展示，正文不再显示原始标记）。 */
function stripGroupMarker(el: HTMLElement): void {
  const walker = document.createTreeWalker(el, window.NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const data = node.nodeValue ?? ''
    if (GROUP_MARKER_RE.test(data)) {
      node.nodeValue = data.replace(GROUP_MARKER_RE, '').replace(/^\s+/, '')
      return
    }
  }
}

/** #95：dream 三组产出同条可见。同一轮的行全部克隆进卡片后，按回复首行的组标记
 *  （[meow-dream-group N/M 标签]）切段，每段插一个小标题；标记文本从展示中剥掉。
 *  首个标记之前的行（prompt/过程行）保持原位不归段；没有任何标记 → 一行都不动
 *  （现状单段，兼容旧会话与 AI 忘写标记的兜底）。 */
function segmentDreamGroups(body: HTMLElement): void {
  const children = Array.from(body.children) as HTMLElement[]
  const first = children.findIndex((c) => GROUP_MARKER_RE.test(c.textContent ?? ''))
  if (first === -1) return
  const heading = (n: string, total: string, label: string): HTMLElement => {
    const h = document.createElement('div')
    h.setAttribute('data-meow-dream-section', `${n}/${total}`)
    h.textContent = `${n}/${total} · ${label}`
    h.style.color = 'var(--dsw-alias-label-secondary, inherit)'
    h.style.fontSize = '12px'
    h.style.fontWeight = '600'
    h.style.margin = '10px 0 4px'
    h.style.paddingTop = '8px'
    h.style.borderTop = '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,.25))'
    return h
  }
  const rebuild = document.createDocumentFragment()
  for (const child of children.slice(0, first)) rebuild.appendChild(child) // 首标记前的行原样保留
  let current: HTMLElement | null = null
  for (const child of children.slice(first)) {
    const m = (child.textContent ?? '').match(GROUP_MARKER_RE)
    if (m !== null) {
      current = heading(m[1], m[2], m[3])
      rebuild.appendChild(current)
      stripGroupMarker(child)
    }
    rebuild.appendChild(child)
  }
  body.replaceChildren(rebuild)
}

/** 复制/已复制图标（与 dsh 本体 IconCopyOutline16 / IconCheckOutline16 同 path，
 *  ui-primitives src/icons/index.tsx；fill currentColor 跟随按钮颜色）。 */
const COPY_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6.14929 4.02032C7.11197 4.02032 7.87983 4.02016 8.49597 4.07598C9.12128 4.13269 9.65792 4.25188 10.1415 4.53106C10.7202 4.8653 11.2008 5.3459 11.535 5.92462C11.8142 6.40818 11.9334 6.94481 11.9901 7.57012C12.0459 8.18625 12.0458 8.95419 12.0458 9.9168C12.0458 10.8795 12.0459 11.6473 11.9901 12.2635C11.9334 12.8888 11.8142 13.4254 11.535 13.909C11.2008 14.4877 10.7202 14.9683 10.1415 15.3025C9.65792 15.5817 9.12128 15.7009 8.49597 15.7576C7.87984 15.8134 7.11196 15.8133 6.14929 15.8133C5.18667 15.8133 4.41874 15.8134 3.80261 15.7576C3.1773 15.7009 2.64067 15.5817 2.1571 15.3025C1.5784 14.9683 1.09778 14.4877 0.76355 13.909C0.484366 13.4254 0.365184 12.8888 0.308472 12.2635C0.252649 11.6473 0.252808 10.8795 0.252808 9.9168C0.252808 8.95418 0.252664 8.18625 0.308472 7.57012C0.365184 6.94481 0.484366 6.40818 0.76355 5.92462C1.09777 5.34589 1.57839 4.86529 2.1571 4.53106C2.64067 4.25188 3.1773 4.13269 3.80261 4.07598C4.41874 4.02017 5.18666 4.02032 6.14929 4.02032ZM6.14929 5.37774C5.16181 5.37774 4.46634 5.37761 3.92566 5.42657C3.39434 5.47472 3.07859 5.56574 2.83582 5.70587C2.4632 5.92106 2.15354 6.2307 1.93835 6.60333C1.79823 6.8461 1.70721 7.16185 1.65906 7.69317C1.6101 8.23385 1.61023 8.92933 1.61023 9.9168C1.61023 10.9043 1.61009 11.5998 1.65906 12.1404C1.70721 12.6717 1.79823 12.9875 1.93835 13.2303C2.15356 13.6029 2.46321 13.9126 2.83582 14.1277C3.07859 14.2679 3.39434 14.3589 3.92566 14.407C4.46634 14.456 5.16182 14.4559 6.14929 14.4559C7.13682 14.4559 7.83224 14.456 8.37292 14.407C8.90425 14.3589 9.21999 14.2679 9.46277 14.1277C9.83535 13.9126 10.145 13.6029 10.3602 13.2303C10.5004 12.9875 10.5914 12.6717 10.6395 12.1404C10.6885 11.5998 10.6884 10.9043 10.6884 9.9168C10.6884 8.92934 10.6885 8.23384 10.6395 7.69317C10.5914 7.16185 10.5004 6.8461 10.3602 6.60333C10.1451 6.23071 9.83536 5.92107 9.46277 5.70587C9.21999 5.56574 8.90424 5.47472 8.37292 5.42657C7.83224 5.3776 7.13682 5.37774 6.14929 5.37774ZM9.80164 0.367975C10.7638 0.367975 11.5314 0.36788 12.1473 0.423639C12.7726 0.480307 13.3093 0.598759 13.7928 0.877741C14.3717 1.21192 14.8521 1.69355 15.1864 2.27227C15.4655 2.75574 15.5857 3.29164 15.6425 3.9168C15.6983 4.53301 15.6971 5.3016 15.6971 6.26446V7.82989C15.6971 8.29264 15.6989 8.58993 15.6649 8.84844C15.4668 10.3525 14.401 11.5738 12.9833 11.9988V10.5467C13.6973 10.1903 14.2105 9.49662 14.3192 8.67169C14.3387 8.52347 14.3407 8.3358 14.3407 7.82989V6.26446C14.3407 5.27706 14.3398 4.58149 14.2909 4.04083C14.2428 3.50968 14.1526 3.19372 14.0126 2.95098C13.7974 2.57849 13.4876 2.26869 13.1151 2.05352C12.8724 1.91347 12.5564 1.82237 12.0253 1.77423C11.4847 1.72528 10.7888 1.7254 9.80164 1.7254H7.71472C6.7562 1.72558 5.92665 2.27697 5.52332 3.07891H4.07019C4.54221 1.51132 5.9932 0.368186 7.71472 0.367975H9.80164Z" fill="currentColor"/></svg>'
const CHECK_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M15.0498 3.92579L8.49512 12.3818C8.25774 12.6881 8.04517 12.9645 7.84668 13.1689C7.63957 13.3823 7.38732 13.5841 7.04492 13.6719C6.86373 13.7183 6.6757 13.7346 6.48926 13.7197C6.13666 13.6915 5.8528 13.5355 5.6123 13.3604C5.38201 13.1926 5.12573 12.9567 4.83984 12.6953L1.03125 9.21289L1.96875 8.1875L5.77734 11.6699C6.08684 11.9529 6.27773 12.1249 6.43066 12.2363C6.50183 12.2882 6.54699 12.3135 6.57324 12.3252C6.58525 12.3305 6.59269 12.3322 6.5957 12.333C6.59802 12.3336 6.59961 12.334 6.59961 12.334C6.63317 12.3367 6.66758 12.3335 6.7002 12.3252C6.7002 12.3252 6.70211 12.3251 6.7041 12.3242C6.70698 12.3229 6.71348 12.319 6.72461 12.3115C6.74849 12.2956 6.78843 12.2642 6.84961 12.2012C6.98138 12.0654 7.13957 11.8628 7.39648 11.5313L13.9502 3.07422L15.0498 3.92579Z" fill="currentColor"/></svg>'

/** 写剪贴板并给出「已复制」反馈（图标切对勾 1s，对齐本体 MessageIconActions）。
 *  复制的是用户 prompt 原文——本体按钮的文本闭包含注入前缀，不能复用。
 *  clipboard API 失败（非安全上下文等）回退 execCommand。 */
async function copyInjectionText(button: HTMLButtonElement, text: string): Promise<void> {
  let ok = false
  try {
    await navigator.clipboard.writeText(text)
    ok = true
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    textarea.remove()
  }
  if (!ok || button.dataset.meowInjState === 'copied') return
  button.dataset.meowInjState = 'copied'
  button.title = t('inject.copied')
  button.innerHTML = CHECK_ICON_SVG
  window.setTimeout(() => {
    button.dataset.meowInjState = 'copy'
    button.title = t('inject.copy')
    button.innerHTML = COPY_ICON_SVG
  }, 1000)
}

/** 注入横条的落点行（#53/#58/#72）。旧宿主把注入块渲染成独立行 → 直接用节点
 *  自身的行；dsh 0.2.x 起注入 context 不再单独成行（被 chat-visibility 排除出
 *  可见流，宿主把内容合并进用户消息）——回退为该 turn 的第一行，横条落在用户
 *  消息上方，展开仍显示注入全文（全文来自快照，不依赖 DOM 行）。 */
function injectionRow(
  container: HTMLElement,
  group: { id: string; turn?: number },
): { row: HTMLElement; exact: boolean } | null {
  const exact = flowRow(container, group.id)
  if (exact !== null) return { row: exact, exact: true }
  if (typeof group.turn === 'number') {
    const turnRow = flowElements(container, `[data-chat-turn="${group.turn}"]`).find((row) => row.closest(`[${BODY_ATTR}]`) === null) ?? null
    if (turnRow !== null) return { row: turnRow, exact: false }
  }
  return null
}

/** 应用一次注入折叠（首轮长期记忆/关键词命中）：原行隐藏，原位插入
 *  「已注入记忆」横条（点开显示注入全文）+ 用户 prompt 气泡 + 操作行
 *  （复制按钮写 userText 原文 + hover 显隐时钟），样式与本体 UserStyleBubble
 *  对齐（同 token 同尺寸）。幂等：只做元素存在性/文本写入；事件只挂一次。 */
function applyInjectionFold(
  containers: readonly HTMLElement[],
  groups: readonly InjectionGroup[],
  expanded: ReadonlySet<string>,
  onToggle: (id: string) => void,
): void {
  if (containers.length === 0) return
  const liveIds = new Set(groups.map((g) => g.id))
  for (const container of containers) {
    for (const stale of flowElements(container, `[${INJ_ANCHOR_ATTR}]`)) {
      if (!liveIds.has(stale.getAttribute(INJ_ANCHOR_ATTR) ?? '')) stale.remove()
    }
    for (const group of groups) {
      const start = injectionRow(container, group)
      if (start === null || start.row.parentElement === null) continue
      // 原行隐藏仅限"注入块自己的行"（旧宿主独立行）。0.2.x 回退行是用户消息/
      // turn 首行——绝不能藏，否则用户消息会整行消失（#72 描述与实现的矛盾处修正）。
      if (start.exact) start.row.setAttribute(FOLDED_ATTR, 'true')
      const anchorSlot = start.row
      let anchor = flowElements(container, `[${INJ_ANCHOR_ATTR}="${CSS.escape(group.id)}"]`)[0] ?? null
      if (anchor === null) {
        anchor = document.createElement('div')
        anchor.setAttribute(INJ_ANCHOR_ATTR, group.id)
        anchorSlot.parentElement.insertBefore(anchor, anchorSlot)
      }
      let bar = anchor.querySelector<HTMLButtonElement>(':scope > button')
      if (bar === null) {
        bar = document.createElement('button')
        bar.type = 'button'
        // 右对齐 + 与用户气泡同宽（max-width 82%）——横条视觉归属用户消息。
        bar.style.cssText = [
          'display:block;margin:4px 0 4px auto;max-width:82%;padding:5px 12px;',
          'font-size:12px;line-height:1.6;text-align:left;cursor:pointer;',
          'color:var(--dsw-alias-label-secondary, rgba(127,127,127,.9));',
          'background:rgba(127,127,127,.07);border:1px solid rgba(127,127,127,.14);',
          'border-radius:999px;',
        ].join('')
        bar.addEventListener('click', () => onToggle(group.id))
        anchor.appendChild(bar)
      }
      const kindLabel = t(group.kind === 'first' ? 'inject.kind.first' : 'inject.kind.hit')
      const label = `${expanded.has(group.id) ? '▾' : '▸'} ${t('inject.bar')}${kindLabel}`
      if (bar.textContent !== label) bar.textContent = label
      let body = anchor.querySelector<HTMLElement>(`:scope > [${INJ_BODY_ATTR}]`)
      if (body === null) {
        body = document.createElement('div')
        body.setAttribute(INJ_BODY_ATTR, 'true')
        anchor.appendChild(body)
      }
      if (expanded.has(group.id)) {
        if (body.textContent !== group.injectedText) body.textContent = group.injectedText
        body.style.display = 'block'
      } else {
        body.style.display = 'none'
      }
      // 旧格式把记忆和 prompt 粘在同一 user 消息里，需重建纯净 prompt 气泡。
      // 新格式只隐藏独立 plugin 行，真实 user 行由 DSH 原生渲染。
      let prompt = anchor.querySelector<HTMLElement>(`:scope > [${INJ_PROMPT_ATTR}]`)
      if (group.userText === undefined) {
        prompt?.remove()
        continue
      }
      if (prompt === null) {
        prompt = document.createElement('div')
        prompt.setAttribute(INJ_PROMPT_ATTR, 'true')
        const bubble = document.createElement('div')
        bubble.dataset.meowInjBubble = 'true'
        prompt.appendChild(bubble)
        const actions = document.createElement('div')
        actions.dataset.meowInjActions = 'true'
        const timeLabel = document.createElement('span')
        timeLabel.dataset.meowInjTime = 'true'
        actions.appendChild(timeLabel)
        const copyButton = document.createElement('button')
        copyButton.type = 'button'
        copyButton.dataset.meowInjCopy = 'true'
        copyButton.title = t('inject.copy')
        copyButton.setAttribute('aria-label', t('inject.copy'))
        copyButton.innerHTML = COPY_ICON_SVG
        copyButton.addEventListener('click', () => {
          if (group.userText !== undefined) {
            void copyInjectionText(copyButton, group.userText)
          }
        })
        actions.appendChild(copyButton)
        prompt.appendChild(actions)
        anchor.appendChild(prompt)
      }
      const bubble = prompt.querySelector<HTMLElement>(':scope > [data-meow-inj-bubble]')
      if (bubble !== null && bubble.textContent !== group.userText) bubble.textContent = group.userText
      const timeLabel = prompt.querySelector<HTMLElement>(':scope > [data-meow-inj-actions] > [data-meow-inj-time]')
      if (timeLabel !== null) {
        const label = group.time === undefined ? '' : formatInjectionClock(group.time)
        if (timeLabel.textContent !== label) timeLabel.textContent = label
        if (label === '') timeLabel.style.display = 'none'
        else if (timeLabel.style.display !== '') timeLabel.style.display = ''
      }
    }
  }
}

/** 应用一次折叠状态（幂等；对每个 chat 流容器独立处理）。
 *  只做：行隐藏 + 锚点/细条存在性与文本——不重建；展开组的卡片在
 *  原始行内容变化（流式补全/产物到达/视图重建）时按签名自愈重克隆。 */
function applyFoldState(
  containers: readonly HTMLElement[],
  groups: readonly FoldGroup[],
  expanded: ReadonlySet<string>,
  onToggle: (id: string) => void,
  session: ConversationSnapshot,
): void {
  if (containers.length === 0) return
  const liveIds = new Set(groups.map((group) => group.id))
  for (const container of containers) {
    // 清理已不存在的组的锚点。
    for (const stale of flowElements(container, `[${ANCHOR_ATTR}]`)) {
      if (!liveIds.has(stale.getAttribute(ANCHOR_ATTR) ?? '')) stale.remove()
    }
    for (const group of groups) {
      // 原始行始终隐藏（对话记录只在展开卡片里展示）。
      for (const key of group.keys) {
        const row = flowRow(container, key)
        if (row === null) continue
        row.setAttribute(FOLDED_ATTR, 'true')
      }
      ensureAnchor(container, group, expanded.has(group.id), onToggle)
      if (expanded.has(group.id)) {
        // 自愈：克隆快照落后于原始行（点击时行未完整/之后被更新）→ 重克隆收敛。
        const sig = sigOf(container, group.keys)
        const body = anchorOf(container, group.id)?.querySelector<HTMLElement>(`:scope > [${BODY_ATTR}]`)
        if (body && bodySigs.get(body) !== sig) fillBody(container, group.id, true, group.keys, session)
      } else {
        const body = anchorOf(container, group.id)?.querySelector<HTMLElement>(`:scope > [${BODY_ATTR}]`)
        if (body && body.style.display !== 'none') fillBody(container, group.id, false, [], session)
      }
    }
  }
}

/** 0.1.5 右侧 turn 导航框的内联变量（frameStyle 设置；语义命名非哈希，每个会话独立）。 */
const TURN_NAV_FRAME_VAR = '--turn-rail-inset'
/** rc.4 形态下被我们隐藏的刻度按钮标记（恢复时只动带标记的）。 */
const NAV_HIDDEN_ATTR = 'data-meow-memory-nav-hidden'

/** 隐藏 turn 导航条上的 memory 轮刻度（2026-09-10 用户拍板：反思/梦境独立成轮后
 *  会在 0.1.5 右侧导航多出刻度，很困扰）。两代宿主结构：
 *  - 旧（0.1.5–0.2.x）：导航框是唯一带 --turn-rail-inset 内联变量的 nav（类名是内容
 *    哈希不可依赖，aria-label 文案随语言变）；每个刻度按钮外包一层 slot，隐藏 slot
 *    （刻度绝对定位，隐藏后留一小段空隙）；hover 预览与跳转随刻度一起消失。
 *  - 新（0.3.0-rc.4，装机包 dsh-client-ui-chat `TurnNavigator.tsx` 实证）：导航框不再带
 *    内联变量，旧定位静默失配 → memory 轮刻度重新露出来；且刻度改成虚拟列表（固定间距
 *    + transform 定位，按钮是 marks 容器的直接子节点）——再隐藏「母节点」等于把整条
 *    导航藏掉。新形态定位 = 带 aria-label 的 nav + `button[data-index][aria-label]`
 *    刻度（不依赖类名哈希），隐藏改为给刻度按钮自身 visibility:hidden（布局中性，
 *    不破坏虚拟列表的固定间距），hover 预览/聚焦/跳转同样失效。
 *  刻度按钮的 aria-label 内插 turn 号（数字不随语言变），取其中最后一个整数比对
 *  memory turn 集合。两代结构都不存在的宿主（0.1.2– 没有导航条）：查询为空，纯 no-op。 */
function applyTurnNavHiding(root: HTMLElement, memoryTurns: ReadonlySet<number>): void {
  for (const nav of root.querySelectorAll<HTMLElement>('nav')) {
    if (nav.closest('[data-conversation-scroll]') !== root) continue
    const legacy = nav.style.getPropertyValue(TURN_NAV_FRAME_VAR) !== ''
    if (!legacy && !nav.hasAttribute('aria-label')) continue // 新形态导航框自带 aria-label
    const marks = nav.querySelectorAll<HTMLElement>(legacy ? 'button[aria-label]' : 'button[data-index][aria-label]')
    if (marks.length === 0) continue
    for (const btn of marks) {
      const nums = (btn.getAttribute('aria-label') ?? '').match(/\d+/g)
      if (nums === null) continue
      const turn = Number(nums[nums.length - 1])
      const isMemory = Number.isInteger(turn) && memoryTurns.has(turn)
      if (legacy) {
        const slot = btn.parentElement
        if (slot === null) continue
        if (isMemory) {
          if (!slot.hasAttribute('data-meow-memory-nav-display')) {
            slot.setAttribute('data-meow-memory-nav-display', slot.style.display)
          }
          slot.style.display = 'none'
        } else if (slot.hasAttribute('data-meow-memory-nav-display')) {
          slot.style.display = slot.getAttribute('data-meow-memory-nav-display') ?? ''
          slot.removeAttribute('data-meow-memory-nav-display')
        }
      } else if (isMemory) {
        if (!btn.hasAttribute(NAV_HIDDEN_ATTR)) btn.setAttribute(NAV_HIDDEN_ATTR, btn.style.visibility) // 记下原内联值，恢复时原样还回
        if (btn.style.visibility !== 'hidden') btn.style.visibility = 'hidden'
      } else if (btn.hasAttribute(NAV_HIDDEN_ATTR)) {
        btn.style.visibility = btn.getAttribute(NAV_HIDDEN_ATTR) ?? ''
        btn.removeAttribute(NAV_HIDDEN_ATTR)
      }
    }
  }
}

/** 所有重放入口共享同一会话范围；数据从当前 React 快照读取，不能缓存上一会话。 */
interface FoldViewState {
  groups: readonly FoldGroup[]
  injGroups: readonly InjectionGroup[]
  expanded: ReadonlySet<string>
  injExpanded: ReadonlySet<string>
  toggle: (id: string) => void
  toggleInj: (id: string) => void
  snapshot: ConversationSnapshot
  memTurns: ReadonlySet<number>
}

const sameValues = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i])

/** 折叠相关状态是否一致（#144 渲染路径去重）。只比 apply 真正消费的派生结果：流式
 *  期间快照每个 delta 都换新对象，但组 / 注入 / turn / 展开集合绝大多数时候没变。 */
function sameFoldState(a: FoldViewState, b: FoldViewState): boolean {
  if (a.groups.length !== b.groups.length || a.injGroups.length !== b.injGroups.length) return false
  for (let i = 0; i < a.groups.length; i++) {
    const x = a.groups[i]
    const y = b.groups[i]
    if (x.id !== y.id || x.variant !== y.variant || x.status !== y.status || x.rememberCount !== y.rememberCount
      || x.updateCount !== y.updateCount || x.turn !== y.turn || (x.masked === true) !== (y.masked === true)
      || !sameValues(x.keys, y.keys)) return false
  }
  for (let i = 0; i < a.injGroups.length; i++) {
    const x = a.injGroups[i]
    const y = b.injGroups[i]
    if (x.id !== y.id || x.kind !== y.kind || x.turn !== y.turn || x.time !== y.time
      || x.injectedText !== y.injectedText || x.userText !== y.userText) return false
  }
  return sameValues([...a.expanded], [...b.expanded]) && sameValues([...a.injExpanded], [...b.injExpanded])
    && sameValues([...a.memTurns], [...b.memTurns])
}

/** 委打点气泡是否一致。running / interrupted 含时间窗判定（30 分钟），调用方按
 *  当前时刻重算后再比——跨过时间窗的那次渲染仍会重放。 */
function sameDelegateNotices(a: readonly DelegateNotice[], b: readonly DelegateNotice[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.id !== y.id || x.variant !== y.variant || x.running !== y.running
      || (x.interrupted === true) !== (y.interrupted === true) || x.sessionId !== y.sessionId) return false
  }
  return true
}

/** 一个 composer 对应一个 scroll 区域（DSH 0.1.1+）；不回退到 document。
 *  两个重放入口：apply 无条件全量重放；sync 供渲染路径调用，折叠相关状态没变就跳过。 */
export function mountMemoryFoldView(root: HTMLElement, read: () => FoldViewState): { apply: () => void; sync: () => void; dispose: () => void } {
  const toggle = (id: string): void => read().toggle(id)
  const toggleInj = (id: string): void => read().toggleInj(id)
  let disposed = false
  /** 上次成功应用时的状态（#144）：渲染路径去重的依据；派生出的 watchKeys /
   *  pendingTurns 是 observer 过滤的输入。 */
  let lastApplied: FoldViewState | null = null
  let lastNotices: readonly DelegateNotice[] = []
  let watchKeys: ReadonlySet<string> = new Set()
  let pendingTurns: ReadonlySet<string> | null = null
  const apply = (): void => {
    if (disposed) return
    const state = read()
    // 本次应用完成前范围未知：observer 把任何行的挂载都当作相关（宁可多重放）。
    pendingTurns = null
    // #109：折叠把行 display:none 后容器高度骤减，但滚动区不重算 scrollHeight——
    // 折叠时用户贴底的话视口留在原 scrollTop，下方留一整片空白（刷新才恢复）。
    // 前后各读一次 scrollHeight（读属性本身逼浏览器重排），变矮且折叠前贴底（距底
    // 160px 内）→ 视口贴回真正底部；用户不在底部 → 不动视口。
    const before = root.scrollHeight
    const nearBottom = before - root.clientHeight - root.scrollTop <= 160
    const containers = chatFlows(root)
    // 会话切换/压缩后恢复不再属于折叠组的行；只清理本视图的标记。
    const hiddenKeys = new Set([...state.groups.flatMap((g) => g.keys), ...state.injGroups.map((g) => g.id)])
    for (const container of containers) {
      for (const row of flowElements(container, `[${FOLDED_ATTR}]`)) {
        if (!hiddenKeys.has(row.getAttribute('data-chat-flow-key') ?? '')) row.removeAttribute(FOLDED_ATTR)
      }
    }
    applyFoldState(containers, state.groups, state.expanded, toggle, state.snapshot)
    applyInjectionFold(containers, state.injGroups, state.injExpanded, toggleInj)
    // 状态同步后重新计算，避免重放上次已计算的 running 值。
    const notices = computeDelegateNotices(state.snapshot)
    applyDelegateNotices(containers, notices)
    applyTurnNavHiding(root, state.memTurns)
    const after = root.scrollHeight
    if (after < before && nearBottom) root.scrollTop = root.scrollHeight
    // #144：给 observer 过滤记账（判据见 client-fold-observer.ts）——要盯的行 key，
    // 以及锚点还没落到 DOM 的组所在 turn（落点行未挂载，挂载后要补横条）。
    const placed = new Set<string>()
    for (const container of containers) {
      for (const anchor of flowElements(container, `[${ANCHOR_ATTR}]`)) placed.add(anchor.getAttribute(ANCHOR_ATTR) ?? '')
      for (const anchor of flowElements(container, `[${INJ_ANCHOR_ATTR}]`)) placed.add(anchor.getAttribute(INJ_ANCHOR_ATTR) ?? '')
    }
    const keys = new Set<string>()
    const waiting = new Set<string>()
    for (const group of state.groups) {
      keys.add(group.id)
      for (const key of group.keys) keys.add(key)
      if (!placed.has(group.id) && typeof group.turn === 'number') waiting.add(String(group.turn))
    }
    for (const group of state.injGroups) {
      keys.add(group.id)
      if (!placed.has(group.id) && typeof group.turn === 'number') waiting.add(String(group.turn))
    }
    for (const notice of notices) keys.add(notice.id)
    watchKeys = keys
    pendingTurns = waiting
    // 展开集合存副本：测试宿主会原地改同一个 Set，按值比才可靠。
    lastApplied = { ...state, expanded: new Set(state.expanded) }
    lastNotices = notices
  }
  /** 渲染路径入口（#144）：dock 每个 delta 都会重渲染，而 apply 开头的 scrollHeight
   *  读发生在 React 提交阶段——宿主刚改完 DOM、样式 / 布局全是脏的，这一读等于把
   *  整个会话的 Recalculate style + Layout 就地强制算一遍（0.36 实测占流式段主线程
   *  ~29%）。折叠相关状态没变就不重放；DOM 侧的变动由 observer 路径兜底。 */
  const sync = (): void => {
    if (disposed) return
    const state = read()
    // 展开的卡片是原始行的克隆，要跟着行内容走——有展开时不省（与旧版行为一致）。
    if (lastApplied !== null && lastApplied.expanded.size === 0 && state.expanded.size === 0
      && sameFoldState(lastApplied, state)
      && sameDelegateNotices(lastNotices, computeDelegateNotices(state.snapshot))) return
    apply()
  }
  let timer = 0
  const observer = new MutationObserver((records) => {
    if (disposed) return
    // #144：与折叠无关的变动（普通行的文本 / 新挂的普通行）不重放。展开状态取自上次
    // 应用：展开必经渲染路径先重放，observer 回调晚于同一次提交。
    if (!foldMutationMatters(records, {
      all: lastApplied === null || lastApplied.expanded.size > 0,
      root,
      keys: watchKeys,
      pendingTurns,
    })) return
    window.clearTimeout(timer)
    timer = window.setTimeout(apply, 80)
  })
  observer.observe(root, { childList: true, subtree: true, characterData: true })
  const offLocale = onUiLocaleChange(apply)
  const offState = onDelegateStateChange(apply)
  apply()
  return {
    apply,
    sync,
    dispose: () => {
      disposed = true
      window.clearTimeout(timer)
      observer.disconnect()
      offLocale()
      offState()
      for (const container of chatFlows(root)) {
        for (const anchor of flowElements(container, `[${ANCHOR_ATTR}], [${INJ_ANCHOR_ATTR}]`)) anchor.remove()
        for (const row of flowElements(container, `[${FOLDED_ATTR}]`)) row.removeAttribute(FOLDED_ATTR)
      }
      applyDelegateNotices(chatFlows(root), [])
      applyTurnNavHiding(root, new Set())
    },
  }
}

/**
 * 隐形 dock 条目：不渲染可见 UI（横条直接进消息流 DOM），只随快照驱动折叠。
 *
 * 双版本 props（2026-09-10）：
 * - dsh 0.1.2 及以下：`{ session: ConversationSnapshot, input }`——session 即含
 *   `.chat` 的会话快照；
 * - dsh 0.1.3+/0.1.5：dock 条目改发 hooks（与第一方 StatsPills 同款契约）——
 *   `useChat(selector)` 响应式取 chat 快照，`session` 缺席或只剩生命周期字段。
 * 取快照一律能力探测：有 useChat 走 hooks，否则回退 props.session——旧宿主
 * 行为逐字节不变。两版都拿不到 chat（异常宿主）时 fail-closed 不折叠。
 */
const chatIdentity = (chat: unknown): unknown => chat

export function MemoryFoldDock(props: {
  /** 旧宿主（0.1.2-）：含 .chat 的会话快照；新宿主上缺席或为纯生命周期快照。 */
  session?: unknown
  /** 新宿主（0.1.3+）：响应式 chat 快照 hook（useChat(selector) → ChatSnapshot）。 */
  useChat?: (selector: (chat: unknown) => unknown) => unknown
}): ReturnType<typeof createElement> {
  const sentinelRef = useRef<HTMLElement | null>(null)
  const viewRef = useRef<ReturnType<typeof mountMemoryFoldView> | null>(null)
  const useChat = props?.useChat
  // hooks 顺序按宿主形态固定（同一宿主内 useChat 要么恒在要么恒缺），不违反规则。
  const chatViaHook = typeof useChat === 'function' ? useChat(chatIdentity) : undefined
  const legacySession = props?.session as { chat?: unknown } | undefined
  const snapshot: unknown = chatViaHook !== undefined
    ? { chat: chatViaHook }
    : (legacySession !== null && typeof legacySession === 'object' && legacySession.chat !== undefined
        ? legacySession
        : undefined)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [injExpanded, setInjExpanded] = useState<ReadonlySet<string>>(() => new Set())
  // v0.40.0：已遮蔽的反思轮 turn 号（host `/meow-memory/masked-reflects` 返回）——
  // 只给横条加「为了省Token，反思轮文本不发给模型」提示，不改折叠范围。
  const [maskedTurns, setMaskedTurns] = useState<ReadonlySet<number>>(() => new Set())
  const groups = useMemo(() => computeFoldGroups(snapshot as never, maskedTurns), [snapshot, maskedTurns])
  const injGroups = useMemo(() => computeInjectionGroups(snapshot as never), [snapshot])
  const memTurns = useMemo(() => memoryTurnNumbers(snapshot as never), [snapshot])
  const maskedRef = useRef(maskedTurns)
  maskedRef.current = maskedTurns
  const maskSidRef = useRef<string | null>(null)
  const maskLookup = useRef<{ turn: number; attempts: number; timer: number | undefined }>({ turn: -1, attempts: 0, timer: undefined })
  // 只在「最新一个反思轮不是进行中、且还不知道它已遮蔽」时向 host 查一次（失败有界重试）。
  // 会话 id 取祖先 DOM 的 data-conversation-session（旧宿主没有该属性则静默不显示提示）。
  useEffect(() => {
    if (typeof fetch !== 'function') return
    const reflectGroups = groups.filter((g) => g.variant === 'reflect' && typeof g.turn === 'number')
    if (reflectGroups.length === 0) return
    const latest = reflectGroups.reduce((a, b) => ((b.turn as number) > (a.turn as number) ? b : a))
    const turn = latest.turn as number
    if (latest.status === 'running') return
    const root = sentinelRef.current?.closest<HTMLElement>('[data-conversation-scroll]')
    const sid = root?.closest('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? null
    if (sid === null || sid.length === 0) return
    const sameSession = maskSidRef.current === sid
    if (!sameSession) {
      maskSidRef.current = sid
      maskLookup.current = { turn: -1, attempts: 0, timer: undefined }
      if (maskedRef.current.size > 0) setMaskedTurns(new Set())
    }
    const known = sameSession ? maskedRef.current : new Set<number>()
    if (known.has(turn)) return
    const lookup = maskLookup.current
    if (lookup.turn !== turn) {
      lookup.turn = turn
      lookup.attempts = 0
    }
    if (lookup.attempts >= 3) return
    let cancelled = false
    const run = (): void => {
      lookup.attempts += 1
      void (async () => {
        try {
          const response = await fetch(`/meow-memory/masked-reflects?sessionId=${encodeURIComponent(sid)}`, { cache: 'no-store' })
          if (!response.ok || cancelled) return
          const data = await response.json() as { turns?: unknown }
          const turns = Array.isArray(data.turns) ? data.turns.filter((t): t is number => typeof t === 'number') : []
          if (turns.length > 0) {
            setMaskedTurns((prev) => {
              let changed = false
              const next = new Set(prev)
              for (const t of turns) if (!next.has(t)) { next.add(t); changed = true }
              return changed ? next : prev
            })
            return
          }
        } catch { /* 路由不可用（旧宿主/未就绪）：不显示提示，不影响折叠 */ }
        if (!cancelled && lookup.attempts < 3) {
          lookup.timer = window.setTimeout(run, 1500)
        }
      })()
    }
    if (lookup.timer !== undefined) window.clearTimeout(lookup.timer)
    lookup.timer = window.setTimeout(run, 400)
    return () => {
      cancelled = true
      if (lookup.timer !== undefined) {
        window.clearTimeout(lookup.timer)
        lookup.timer = undefined
      }
    }
    // 依赖只有快照：group 由 snapshot+maskedTurns 备忘推导，状态更新无需重查。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot])
  const toggle = useCallback((id: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      const willExpand = !next.has(id)
      if (willExpand) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])
  const toggleInj = useCallback((id: string): void => {
    setInjExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const state: FoldViewState = { groups, expanded, toggle, snapshot: snapshot as ConversationSnapshot, injGroups, injExpanded, toggleInj, memTurns }
  const latest = useRef(state)
  latest.current = state
  // 隐形 span 定位自身会话，兼容没有 data-conversation-session 的旧宿主。
  // Chat/trajectory 切换只替换 scroll 区内的消息视图，observer 仍可发现新 flow。
  useLayoutEffect(() => {
    const root = sentinelRef.current?.closest<HTMLElement>('[data-conversation-scroll]')
    if (!root) return
    const view = mountMemoryFoldView(root, () => latest.current)
    viewRef.current = view
    return () => {
      viewRef.current = null
      view.dispose()
    }
  }, [])
  useLayoutEffect(() => { viewRef.current?.sync() })

  return createElement('span', { ref: sentinelRef, 'data-meow-memory-dock': '', style: { display: 'none' } })
}

/**
 * header 子代理列表隐身哨兵（client-delegate-vanish 链路的 React 壳）：
 * 挂 conversation.session.header.actions 叠加槽（lineage 是 single 槽：官方
 * SubagentHeaderLineage 独占，同槽注册抛错、顶替则毁掉官方 UI）——useSessions
 * 只读订阅官方 sessions store，复刻官方 count 公式做 trigger 决策；行隐藏与
 * 自愈 observer 在纯逻辑模块里。
 * 零视觉输出（display:none 哨兵作 DOM 定位锚点）；useSessions 不可用时
 * fail-open（不订阅、不动 DOM）。
 * @param useSessions - renderer standardProps 注入的官方 store hook。
 * @param refreshSubagents - sessions face 的 catalog 刷新（apply 闭包注入；
 *   缺省时目录未加载则决策 fail-open，等官方 UI 自行加载后收敛）。
 */
function makeDelegateVanishDock(
  refreshSubagents: ((parentSessionId: string) => unknown) | undefined,
): (props: { useSessions?: (selector: (state: any) => any) => any }) => any {
  return function DelegateVanishDock({ useSessions }: { useSessions?: (selector: (state: any) => any) => any }): any {
    // 三个独立 selector：各自返回 store 内部稳定引用（新对象会破坏
    // useSyncExternalStore 语义导致死循环），任一变化即重渲染。
    const current: string | undefined = useSessions?.((state: any) => state?.current)
    const byId = useSessions?.((state: any) => state?.byId)
    const catalogs = useSessions?.((state: any) => state?.subagentsByParent)
    const sentinelRef = useRef<HTMLElement | null>(null)
    const decision: VanishDecision = useMemo(
      () => computeVanishDecision({ current, byId, subagentsByParent: catalogs }),
      [current, byId, catalogs],
    )
    const latest = useRef<{ decision: VanishDecision }>({ decision })
    latest.current = { decision }

    // 数据驱动：决策变化 → 立即应用（行 + trigger）。
    useLayoutEffect(() => {
      applyVanishDom(decision, sentinelRef.current)
    }, [decision])

    useEffect(() => {
      // 目录尚未被官方 UI 请求时主动拉一次（manager 幂等去重；失败静默，
      // 决策退化为 fail-open，等官方 trigger/菜单加载后自然收敛）。
      if (current !== undefined && typeof refreshSubagents === 'function') {
        try {
          refreshSubagents(current)
        } catch {
          /* catalog 拉取失败不打扰用户 */
        }
      }
      // 兜底：菜单 portal 渲染 / React 重渲染 / trigger 重建后自愈。
      return startVanishObserver(() => ({ decision: latest.current.decision, sentinel: sentinelRef.current }))
    }, [current])

    return createElement('span', {
      [SENTINEL_ATTR]: '1',
      style: { display: 'none' },
      ref: sentinelRef,
    })
  }
}

/**
 * 浏览器端插件体：注入折叠 CSS（常驻，防多会话/卸载时折叠失效），
 * 并注册 composer.dock 隐形条目驱动折叠、header 隐身哨兵（挂 header.actions 叠加槽）。
 * @param ctx - client 根上下文（slots / sessions 服务）。
 */
// settingsScope / configForms 都不进强制 inject：两者都是可选服务（0.1.6 只有
// settingsScope，0.1.7 只有 configForms），写进清单会让缺它的那一版整个插件
// pending（"waiting for service: …"）。官方纪律=只 inject 必需服务，可选服务走
// ctx 软取——applySettingsPage 双腿软取（0.1.6 走 settingsScope.bind，0.1.7 短
// 轮询等 configForms 提供方就绪后 get(entryId) 当 scope），缺服务只降级不阻断。
// remote.settings 进清单（2026-09-25）：设置写入失败探针要直调 remote.settings
// 拿宿主拒因原文——cordis rejectGuard 按「remote.settings」复合键守卫，不声明
// 则属性访问直接抛（ctx.get('remote') 能过、.settings 仍拦，实证）。两版宿主的
// api-settings-controller 都提供该服务，无 pending 风险。
export const inject = ['slots', 'sessions', 'remote.settings']

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function apply(ctx: any): () => void {
  const disposers: Array<() => void> = []
  // UI 文案层（v0.27.0）：跟随 DSH 语言设置（zh/en/pt-br），并向 locale 服务注册
  // 本插件的语言与字典。必须在设置页/折叠/气泡读取文案之前装好；无 locale 服务
  // 的老宿主自动降级（浏览器语言 + 内置字典），失败只告警不阻断插件。
  try {
    installI18n(ctx)
  } catch (e) {
    console.warn('[meow-memory] 文案层初始化失败（UI 退回默认语言）：', e)
  }
  // 以下四个客户端子系统各自独立降级（#105）：宿主对 entry 激活失败的处理是
  // 「web boot 致命错误、应用打不开」——任何一处抛错都会连带整个应用。每个
  // 包 try/catch，失败只丢对应功能，绝不阻断 entry 激活。
  const safePush = (name: string, start: () => () => void): void => {
    try {
      disposers.push(start())
    } catch (e) {
      console.warn(`[meow-memory] ${name} 初始化失败（该功能降级，其余不受影响）：`, e)
    }
  }
  // 会话列表"已 dream"小月牙：独立于 slots，直接启动（host 路由不可用时静默降级）。
  safePush('dream 图标', startDreamIconManager)
  // delegate 打点气泡的 dream 状态同步（SSE）：dream 完成时气泡「处理中…」→「已完成 ✓」。
  safePush('delegate 气泡同步', startDelegateStateSync)
  // 会话行「…」菜单「记忆参与」：宿主有 contextMenus 时是官方子菜单（四态单选，
  // 带向右箭头），没有时退回 DOM 注入 + 面板（v0.16.0 起的降级面）。
  safePush('记忆参与菜单', () => startParticipationMenu(ctx))
  // 指令菜单 dream 行换官方脸（0.1.7 菜单 DOM 装饰；0.1.6 菜单结构不同天然不命中）。
  safePush('菜单 dream 脸', startMenuDreamFace)
  // 工作区行「…」菜单「信任记忆库」（#64 信任门唯一手动入口；contextMenus 官方菜单
  // 服务）。服务可能比本插件晚就绪（#156 冷启动竞态）：拿不到先不注册、有界轮询，
  // 服务一到就补上；真·旧宿主轮询到期后放弃。
  safePush('工作区信任菜单', () => startTrustMenu(ctx))
  // 设置页「猫猫记忆」标签页（settings.section 顶级分区，0.1.6/0.1.7 双版本）：
  // 服务缺失、轮询超时或注册失败只警告，不影响折叠/图标。
  try {
    disposers.push(applySettingsPage(ctx))
  } catch (e) {
    console.warn('[meow-memory] 设置页注册失败（不影响折叠与图标）：', e)
  }
  // CSS 常驻全局（不随组件卸载移除：折叠行的隐藏由 data 属性驱动，规则在即生效）。
  // 热重载时 dispose 不删 style，直接 append 会堆积多代规则——旧代规则（如假气泡
  // 时代的 `[data-meow-injection-prompt] > div` 背景）会以同等/更高特异性命中新 DOM
  // （操作行灰底就是这么来的）。注入前先移除本插件旧 style：任意时刻只有一份最新规则。
  for (const stale of Array.from(document.querySelectorAll('style[data-meow-memory-css]'))) {
    stale.remove()
  }
  const style = document.createElement('style')
  style.dataset.meowMemoryCss = 'true'
  // 0.1.6 加载器认领无主 <style> 并在其他插件热替换时连坐删除——必须自报家门。
  style.dataset.plugin = 'meow-memory'
  style.textContent = FOLD_CSS
  document.head.appendChild(style)
  const slots = ctx?.slots
  if (slots === undefined || typeof slots.inject !== 'function') {
    console.warn('[meow-memory] slots service unavailable; reflection folding disabled')
  } else {
    disposers.push(slots.inject('conversation.composer.dock', () => slots.register(
      {
        name: 'conversation.composer.dock',
        id: 'meow-memory',
        order: 90,
      },
      MemoryFoldDock,
    )))
    // header 子代理列表隐身（delegate fork 子代理全程不出现在 header）：
    // conversation.session.header.lineage 是 single 槽，官方 SubagentHeaderLineage
    // 已以 priority 0 独占——同槽再注册直接抛错，顶替则会毁掉官方 UI；哨兵改挂
    // 同 header 的叠加 actions 槽（list），隐形 span 落在 header 里即作 DOM 锚点。
    // sessions face 拿不到时 refresh 传 undefined，决策退化 fail-open。
    const sessions = ctx?.sessions
    const refreshSubagents = typeof sessions?.refreshSubagents === 'function'
      ? (id: string) => sessions.refreshSubagents(id)
      : undefined
    disposers.push(slots.inject('conversation.session.header.actions', () => slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'meow-memory',
        order: 200,
      },
      makeDelegateVanishDock(refreshSubagents),
    )))
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 清理失败不阻塞 */
      }
    }
  }
}
