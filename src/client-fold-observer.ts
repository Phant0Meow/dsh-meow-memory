/**
 * meow-memory — 折叠视图 observer 的相关性过滤（#144）。
 *
 * 背景：mountMemoryFoldView 用 MutationObserver(childList+characterData, subtree)
 * 兜底「视图重建 / 虚拟滚动挂载行」，80ms 防抖后全量 apply()。流式输出时每个
 * delta 都会改动会话流，防抖在停顿间隙反复放行——而绝大多数变动（普通行的
 * 文本、新挂的普通步骤行）与折叠毫无关系，apply 里的整流扫描（querySelectorAll）
 * 纯属空转（0.36 实测流式段 ~8.6% 主线程）。
 *
 * 这里只回答一个问题：这批变动**有没有可能**让折叠视图的 DOM 工作过期。判据从
 * 「apply 写了什么、什么时候会失效」倒推，逐类列全（宁可信其相关，不可漏）：
 * - 折叠组 / 注入 / 委打点的行（key 命中）：行被 React 重建后，行上的隐藏标记
 *   要重打；
 * - 锚点还没落到 DOM 的组所在的 turn：横条要插在落点行（回退链：组内第一个有
 *   DOM 的行 → 该 turn 第一行）前面，行未挂载时插不了——这些 turn 的行挂载后
 *   才能补，期间要重放；
 * - 行外的结构变动：会话流容器（视图切换 / 整段重建）、turn 导航框（刻度重建后
 *   重新隐藏）、插件自己插在行间的锚点（被整段重建带走后要补回）；
 * - 有展开卡片时一律相关：卡片是原始行的克隆，要跟着行内容同步。
 * 行内的文本 / 子树变动在折叠状态下不影响任何输出（折叠只认行元素上的属性，
 * 横条文案只随快照变），不重放。判定过程抛错一律按相关处理。
 */

export interface FoldMutationScope {
  /** 一律相关：有展开卡片，或上次应用尚未完成（范围未知）。 */
  all: boolean
  /** 本视图的滚动区（导航框归属判定用）。 */
  root: Element
  /** 要盯的行 key：折叠组的行与锚点行、注入行、委打点行。 */
  keys: ReadonlySet<string>
  /** 锚点不在 DOM 里的组所在 turn（字符串形式）。null = 未知，任何行都算相关。 */
  pendingTurns: ReadonlySet<string> | null
}

const ROW_SEL = '[data-chat-flow-key]'
/** 折叠视图插在行之间的三类锚点（横条 / 注入条 / 委打点气泡都挂在里面）。 */
const OWN_SEL = '[data-meow-memory-anchor], [data-meow-injection-anchor], [data-meow-delegate-anchor]'

export function foldMutationMatters(records: readonly MutationRecord[], scope: FoldMutationScope): boolean {
  if (scope.all) return true
  try {
    for (const record of records) {
      // 导航框里的任何变动都算：刻度是宿主虚拟列表，重建后要重新隐藏 memory 轮。
      const holder = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement
      const rail = holder?.closest('nav') ?? null
      if (rail !== null && rail.closest('[data-conversation-scroll]') === scope.root) return true
      if (nodesMatter(record.removedNodes, scope) || nodesMatter(record.addedNodes, scope)) return true
    }
    return false
  } catch {
    return true
  }
}

function nodesMatter(nodes: NodeList, scope: FoldMutationScope): boolean {
  for (const node of nodes) {
    if (node.nodeType === 1 && elementMatters(node as Element, scope)) return true
  }
  return false
}

function elementMatters(el: Element, scope: FoldMutationScope): boolean {
  // 行自身被挂载 / 卸载：按 key / 待落地的 turn 判。
  if (el.matches(ROW_SEL)) return rowMatters(el, scope)
  // 行内的子树：折叠状态下不影响任何输出（隐藏标记在行元素上，横条文案只随快照变）。
  if (el.closest(ROW_SEL) !== null) return false
  // 行外：会话流 / 导航框 / 插件锚点，或者带着这些（或带着要盯的行）的新挂子树。
  if (el.matches('[data-chat-flow], nav') || el.querySelector(`[data-chat-flow], nav, ${OWN_SEL}`) !== null) return true
  const attrs = el.attributes
  for (let i = 0; i < attrs.length; i++) {
    if (attrs[i].name.startsWith('data-meow-')) return true
  }
  for (const inner of el.querySelectorAll(ROW_SEL)) {
    if (rowMatters(inner, scope)) return true
  }
  return false
}

function rowMatters(row: Element, scope: FoldMutationScope): boolean {
  if (scope.keys.has(row.getAttribute('data-chat-flow-key') ?? '')) return true
  return scope.pendingTurns === null || scope.pendingTurns.has(row.getAttribute('data-chat-turn') ?? '')
}
