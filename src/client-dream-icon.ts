/**
 * meow-memory — 会话列表 dream 小月牙图标（client 端，用户拍板 2026-08-19）。
 *
 * 目标：左侧会话列表中，dream 整理过记忆且之后无新对话新信息的会话行显示
 * 淡黄色静态小月牙；dream 轮进行中显示白→金呼吸灯月牙（与 dsh 状态点并存，
 * 月牙居左，不与正常工作混淆）；有新活动则移除。图标放进 dsh 会话行的状态
 * 槽位（16×20 的 slot span）内状态点左侧——只追加/只移除自有节点，绝不改写
 * React 拥有的子节点：replaceChildren 会拔掉 React 渲染的状态点而虚拟 DOM
 * 仍持其引用，下一个触及该槽的 commit 在 removeChild 时抛 NotFoundError，
 * React 把错误边界内的树整体卸载（侧边栏「工作区」以下整块空白的根因，
 * 2026-09-06 修复）。
 *
 * 数据（2026-09-05 连接池修复：SSE 长连接 → 共享 60s 轮询 diff）：
 * - 挂载时 GET /meow-memory/dreamed-sessions 全量对账一次
 *   （{ sessionIds: 已整理, dreamingIds: 进行中, showIcons: 月牙显示开关（#153）}）+ GET
 *   /meow-memory/skip-dreams（{ sessionIds: 已跳过 }，v0.18.0 起；
 * - 增量经 subscribeDreamEvents（client-dream-events.ts 全页共享轮询）：dream
 *   开始推 state:'dreaming'、dream 完成推 state:'dreamed'、会话有新活动推
 *   state:'active'（去月亮）、跳过状态翻转推 'skip'/'unskip'。
 *
 * 三态优先级（v0.18.0）：呼吸灯 dreaming > 跳过 skipped > 已整理 dreamed——
 * 进行中的 dream 不打断是既有语义，所以呼吸灯最优先；跳过的会话显示灰调
 * 「月牙+斜杠」（macOS 勿扰同款：斜杠穿过月牙并留缝），取消跳过后自动回落。
 *
 * 显示开关（v0.38.0，#153）：设置 dream.showIcons 随 dreamed-sessions 快照一起下发
 * （host 侧 resolveShowIcons）——开=三态全画（默认）；关=只画「整理中」的呼吸灯，已整理 /
 * 已跳过不画。只管画不画：整理、跳过、记忆功能与图标无关，照常运行。设置页保存成功后
 * 调 notifyDreamIconSettingsChanged() 重拉快照，保存即生效、无需重载插件；别的窗口里改
 * 的设置没有广播，靠窗口重新可见时的一次重拉兜底。
 *
 * 关闭态兜底（#164）：关着开关时月牙每秒数次出现 / 消失，机制上只能是两个画手拉锯——
 * 一个还带着 showIcons=true 往槽位补月牙，另一个按 false 摘，两个 MutationObserver
 * 按 120ms 防抖无限来回。单例保护（#165）只管得住登记过的上一代，这里再兜住其余来源
 * （旧版本残留实例 / 同一页面重复装载）：
 * - <html data-meow-dream-icons="off"> + CSS !important：关闭期间页面上任何来源的
 *   「已整理 / 已跳过」月牙都不占位不显示，摘与被补回来之间的那一帧用户看不见；
 * - 上次已知开关值落 localStorage：拿到快照之前不按默认「显示」起步（冷启动 / 重拉
 *   失败时不会先把月牙画出来再摘）；
 * - 摘掉的图标不是本模块实例画的 → console.warn 一次（页面里还有第二个画手）。
 *
 * 行定位（零 dsh 改动）：dsh 会话行 DOM 没有 data-id 属性，但 React 18 在每个
 * 渲染元素上挂内部 fiber 引用（__reactFiber$ 前缀属性，DevTools 同款机制，
 * React 18/19 均稳定存在）——行元素 fiber 沿 return 链向上，第一个带字符串 key
 * 的 fiber 就是 SessionNodeItem 的 fiber，其 key = 会话 id（渲染时 key={node.id}）。
 * 找不到 fiber（未来 React 改内部结构）→ 该行跳过，静默降级不报错。
 */

import { subscribeDreamEvents } from './client-dream-events.ts'

/** 静态淡黄月牙标记（CSS 选择器 + 幂等锚点）。 */
export const DREAM_ICON_ATTR = 'data-meow-dreamed'
/** 呼吸灯月牙标记（dream 进行中）。 */
export const DREAMING_ATTR = 'data-meow-dreaming'
/** 灰调「月牙+斜杠」标记（自动整理已关——反思与梦境都不跑，用户拍板 2026-10-07：
 *  划线月 ⟺ 跳过整理，其余状态一律正常月亮）。 */
export const SKIPPED_ATTR = 'data-meow-skip-dream'

/** 图标三态：dreamed（淡黄月牙）/ dreaming（呼吸灯）/ skipped（月牙+斜杠）。 */
export type DreamIconState = 'dreamed' | 'dreaming' | 'skipped'

/** 月牙 SVG（Lucide moon 路径，viewBox 24 缩放到 10px——矢量缩放，小尺寸也清晰）。 */
export const MOON_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'

/** 「月牙+斜杠」的月牙路径（与 MOON_SVG 同源）与斜杠路径。 */
const SKIP_MOON_PATH = 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z'
const SKIP_SLASH_PATH = 'M2.5 2.5l19 19'

/**
 * 造一个「月牙+斜杠」SVG（macOS 勿扰图标同款：实心月牙被斜杠穿过、
 * 斜杠周围留一圈缝隙——mask 挖缝保证单色下斜杠在月牙上依然可读，
 * 比 outline 版小尺寸更清晰）。每次调用生成随机 mask id：
 * 会话列表会同时存在多个该图标，共享 id 会互相污染遮罩。
 */
export function makeSkipMoonSvg(): string {
  const id = `meow-skip-${Math.random().toString(36).slice(2, 10)}`
  return `<svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true">`
    + `<defs><mask id="${id}"><rect width="24" height="24" fill="#fff"/>`
    + `<path d="${SKIP_SLASH_PATH}" fill="none" stroke="#000" stroke-width="4.4" stroke-linecap="round"/></mask></defs>`
    + `<g mask="url(#${id})"><path fill="currentColor" d="${SKIP_MOON_PATH}"/></g>`
    + `<path d="${SKIP_SLASH_PATH}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>`
    + `</svg>`
}

/** <html> 上的月牙模式标记（#164）：off = 开关关闭期间，任何来源的「已整理 / 已跳过」月牙按 CSS 按死。 */
export const ICONS_MODE_ATTR = 'data-meow-dream-icons'
/** 图标上的模块实例标记（#164 诊断）：摘图标时据此认出「不是本实例画的」。 */
export const ICON_INSTANCE_ATTR = 'data-meow-dream-inst'
const MODULE_INSTANCE_ID = Math.random().toString(36).slice(2, 10)
/** 上次已知开关值的落盘键（#164）：拿到快照之前按它起步。 */
const SHOW_ICONS_STORE_KEY = 'meow-memory:dream.showIcons'

const ICON_CSS = `[${DREAM_ICON_ATTR}],
[${DREAMING_ATTR}],
[${SKIPPED_ATTR}] {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 10px;
  height: 10px;
  margin-right: 4px; /* 槽位内居状态点左侧 / flat 行首内联：与右侧内容保持间距 */
}
[${DREAM_ICON_ATTR}] { color: #e9c46a; opacity: 0.9; } /* 淡黄停驻 */
[${DREAMING_ATTR}] {
  color: #f2c14e;
  animation: meow-dream-breathe 2.4s ease-in-out infinite;
}
@keyframes meow-dream-breathe {
  0%, 100% { color: #fff8e6; opacity: 0.55; }
  50% { color: #f2c14e; opacity: 1; }
}
[${SKIPPED_ATTR}] { color: #94a3b8; opacity: 0.85; } /* 静音灰：这扇窗不做梦 */
/* #164：开关关闭期间，任何来源（旧实例 / 重复装载）插进来的「已整理 / 已跳过」月牙一律
   不占位不显示——管理器照旧摘，摘与被补回来之间那一帧不外露。整理中的呼吸灯两种模式
   都画，不在按死范围内。 */
html[${ICONS_MODE_ATTR}="off"] [${DREAM_ICON_ATTR}],
html[${ICONS_MODE_ATTR}="off"] [${SKIPPED_ATTR}] { display: none !important; }
`

/** React fiber 内部属性前缀（React 17+ 稳定约定：__reactFiber$ + 随机后缀）。 */
const FIBER_KEY_RE = /^__reactFiber\$/

/**
 * 从会话行 DOM 元素读 session id：找行元素上的 React fiber 引用，
 * 沿 return 链向上最多 8 层，取第一个带非空字符串 key 的 fiber 的 key。
 * @param row - 会话行元素（ui-workspace 的 SessionNodeItem 行）。
 * @returns 会话 id；找不到返回 null。
 */
export function readSessionId(row: HTMLElement): string | null {
  let fiber: unknown = null
  for (const key of Object.keys(row)) {
    if (FIBER_KEY_RE.test(key)) {
      fiber = (row as unknown as Record<string, unknown>)[key]
      break
    }
  }
  let cur = fiber
  for (let depth = 0; depth < 8 && cur !== null && cur !== undefined; depth++) {
    const f = cur as { key?: unknown; return?: unknown }
    if (typeof f.key === 'string' && f.key.length > 0) return f.key
    cur = f.return
  }
  return null
}

/** 会话行最小视图（可测试：真机传 DOM 行，测试传 fake 行）。 */
export interface DreamRowLike {
  querySelector(selector: string): HTMLElement | null
  insertBefore(node: HTMLElement, reference: Node | null): void
  firstChild: Node | null
}

/** 造一个图标元素（状态决定标记属性与 SVG）；带本模块实例标记（#164 诊断）。 */
function makeIcon(state: DreamIconState): HTMLElement {
  const icon = document.createElement('span')
  icon.setAttribute(attrForState(state) ?? DREAM_ICON_ATTR, 'true')
  icon.setAttribute('aria-hidden', 'true')
  icon.setAttribute(ICON_INSTANCE_ATTR, MODULE_INSTANCE_ID)
  icon.innerHTML = state === 'skipped' ? makeSkipMoonSvg() : MOON_SVG
  return icon
}

/** 当前状态对应标记属性；无状态返回 null。 */
function attrForState(state: DreamIconState | undefined): string | null {
  if (state === 'dreaming') return DREAMING_ATTR
  if (state === 'dreamed') return DREAM_ICON_ATTR
  if (state === 'skipped') return SKIPPED_ATTR
  return null
}

/** 图标属性选择器（查询已有图标用）。 */
const ANY_ICON_SEL = `[${DREAM_ICON_ATTR}], [${DREAMING_ATTR}], [${SKIPPED_ATTR}]`

/** 会话行默认扫描选择器。必须子串匹配：行类按 clsx 顺序拼接（sessionRow,
 *  selected, menuOpen…），结尾匹配会让选中/菜单打开中的行失配丢图标。 */
export const SESSION_ROWS_SEL = 'div[role="treeitem"][class*="_sessionRow"]'

/**
 * 合并 dream 状态与整理门控为展示态（纯函数，便于测试）：
 * dreaming > skipped > dreamed——进行中的 dream 不被打断，呼吸灯最优先；
 * 跳过整理（划线月）压过已整理月牙；皆无 → undefined（移除图标）。
 */
export function mergeIconStates(
  dreamStates: ReadonlyMap<string, 'dreamed' | 'dreaming'>,
  skippedIds: ReadonlySet<string>,
): Map<string, DreamIconState> {
  const merged = new Map<string, DreamIconState>()
  for (const [id, state] of dreamStates) merged.set(id, state)
  for (const id of skippedIds) {
    if (merged.get(id) !== 'dreaming') merged.set(id, 'skipped')
  }
  return merged
}

/**
 * 按「显示月牙」设置裁剪状态表（#153，纯函数便于测试）：开着=原样返回；关着=只留
 * 整理中的呼吸灯（进行中的整理是实时状态，两种模式下都画），已整理 / 已跳过不画。
 * 只裁剪展示，不碰 dreamStates / skippedIds 两张数据表——开关翻回来时原样恢复。
 */
export function filterIconStates(
  states: ReadonlyMap<string, DreamIconState>,
  showIcons: boolean,
): ReadonlyMap<string, DreamIconState> {
  if (showIcons) return states
  const visible = new Map<string, DreamIconState>()
  for (const [id, state] of states) {
    if (state === 'dreaming') visible.set(id, state)
  }
  return visible
}

/** dreamed-sessions 快照里的显示开关：只有显式的 false 才算关（字段缺席 / 形状不对=显示，即默认态）。 */
export function showIconsOf(data: unknown): boolean {
  return (data as { showIcons?: unknown } | null | undefined)?.showIcons !== false
}

/** 上次快照带来的开关值（#164）：读到才算；localStorage 不可用 / 没记录过 → undefined（按默认显示）。 */
function readRememberedShowIcons(): boolean | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(SHOW_ICONS_STORE_KEY)
    return raw === '0' ? false : raw === '1' ? true : undefined
  } catch {
    return undefined
  }
}

/** 把开关现值落盘（#164）：下次冷启动拿到快照之前按它起步；存不下不影响显示。 */
function rememberShowIcons(value: boolean): void {
  try {
    globalThis.localStorage?.setItem(SHOW_ICONS_STORE_KEY, value ? '1' : '0')
  } catch {
    /* 隐私模式 / 配额满：只是少一层起步兜底 */
  }
}

/** 在跑的管理器登记的「设置已保存」回调（见 notifyDreamIconSettingsChanged）；同一时刻至多一个。 */
let settingsSavedListener: (() => void) | null = null

/**
 * #153：设置页成功保存 `dream.showIcons` 后调用——在跑的图标管理器重拉一次快照，开关
 * 立即生效（不必重载插件）。没有管理器在跑时是空操作；重拉出错只吞掉，不影响保存。
 */
export function notifyDreamIconSettingsChanged(): void {
  try {
    settingsSavedListener?.()
  } catch {
    /* 重拉失败不影响保存 */
  }
}

/** applyDreamIcons 的可选钩子（#164 诊断）：要摘掉的图标不是本模块实例画的时回调 onForeignIcon。 */
export interface ApplyDreamIconsHooks {
  onForeignIcon?: (icon: HTMLElement) => void
}

/**
 * 重放一轮图标：扫描全部会话行，对照状态表放置/更新/移除小月牙。
 * 幂等：状态一致时不动元素；插入/移除动作触发 MutationObserver → 防抖重扫 → 已一致跳过，
 * 无自循环（client-fold 同款模式）。
 * 位置：优先放进会话行的状态槽位（`[class$="_slot"]`）内状态点左侧——只追加/
 * 只移除自有图标节点，绝不 replaceChildren：React 拥有的状态点被拔掉后其虚拟
 * DOM 仍持引用，下一个触及该槽的 commit 抛 NotFoundError（侧边栏整块空白的
 * 根因）；无槽位（flat 无状态视图）时退化为行首内联（占 14px，可接受）。
 * @param states - 当前状态表：session id → 'dreamed' | 'dreaming' | 'skipped'
 *   （管理器先用 mergeIconStates 合并两路数据再传入）。
 * @param rows - 会话行集合；缺省时按 dsh 会话行选择器查询（CSS Modules 类名
 *   `[hash]_[local]`，后缀匹配 local 名，dsh 升级 hash 变化仍稳定）。
 * @param hooks - 见 ApplyDreamIconsHooks；缺省不回调。
 */
export function applyDreamIcons(
  states: ReadonlyMap<string, DreamIconState>,
  rows?: Iterable<DreamRowLike>,
  hooks?: ApplyDreamIconsHooks,
): void {
  // 摘一枚图标：不是本模块实例画的（旧版本不留标记 / 同页另一份实例）先知会一声——
  // 开关关着还有人在补月牙，就是页面上有第二个画手在拉锯（#164）。
  const retire = (icon: HTMLElement): void => {
    if (hooks?.onForeignIcon !== undefined && icon.getAttribute(ICON_INSTANCE_ATTR) !== MODULE_INSTANCE_ID) {
      hooks.onForeignIcon(icon)
    }
    icon.remove()
  }
  const all = rows ?? document.querySelectorAll<HTMLElement>(SESSION_ROWS_SEL)
  for (const row of all) {
    const id = readSessionId(row as HTMLElement)
    const state = id !== null ? states.get(id) : undefined
    const wantAttr = attrForState(state)
    const slot = row.querySelector('[class$="_slot"]')
    if (slot !== null) {
      // 状态槽位：只追加/只移除自有节点——ANY_ICON_SEL 只会命中我们 data-meow-*
      // 图标，dsh 状态点（React 所有）原样保留；改写 React 子节点会令其虚拟 DOM
      // 失同步（removeChild NotFoundError → 错误边界整树卸载，侧边栏空白）。
      const cur = slot.querySelector(ANY_ICON_SEL)
      const consistent = cur !== null && wantAttr !== null && cur.getAttribute(wantAttr) === 'true'
      if (state !== undefined && !consistent) {
        if (cur !== null) retire(cur)
        slot.insertBefore(makeIcon(state), slot.firstChild)
      } else if (state === undefined && cur !== null) {
        retire(cur)
      }
    } else if (state !== undefined) {
      // 无状态槽位（flat 无状态视图）：行首内联。
      const cur = row.querySelector(ANY_ICON_SEL)
      const consistent = cur !== null && cur.getAttribute(wantAttr ?? '') === 'true'
      if (!consistent) {
        if (cur !== null) retire(cur)
        const icon = makeIcon(state)
        icon.setAttribute('data-meow-inline-icon', 'true')
        row.insertBefore(icon, row.firstChild)
      }
    } else {
      const cur = row.querySelector(ANY_ICON_SEL)
      if (cur !== null) retire(cur)
    }
  }
}

/**
 * 会话行的公共祖先（#144）：行都挂在同一个列表子树里，首尾两行的最近公共祖先就是
 * 列表根。零行 → null。纯遍历 parentElement，不触发布局。
 */
export function sessionListRootOf(rows: readonly HTMLElement[]): HTMLElement | null {
  if (rows.length === 0) return null
  const last = rows[rows.length - 1]
  let node: HTMLElement | null = rows[0].parentElement
  while (node !== null && !node.contains(last)) node = node.parentElement
  return node
}

/**
 * 一批 DOM 变动是否可能与会话列表里的图标有关（#144，纯函数便于测试）。
 * 图标只可能挂在会话行上：列表根已知且仍连在文档上时，只有变动目标落在列表子树内
 * （含列表根自身——行的增删）才算相关；其余（流式输出时聊天区的变动等）一律跳过。
 * 列表根未知 / 已被视图切换重建移除 → 一律相关（冷启动、行还没渲染出来的阶段）。
 */
export function mutationsTouchSessionList(
  records: readonly { target?: Node | null }[],
  listRoot: { isConnected: boolean; contains: (node: Node | null) => boolean } | null,
): boolean {
  if (listRoot === null || !listRoot.isConnected) return true
  return records.some((r) => listRoot.contains(r.target ?? null))
}

const ACTIVE_DREAM_ICON_MANAGER_KEY = '__meowDreamIconManagerDispose'

/** 停掉仍在跑的上一代图标管理器（可能来自热重载前的模块实例，见 #164）。 */
function disposeActiveDreamIconManager(): void {
  const holder = globalThis as unknown as Record<string, unknown>
  const previous = holder[ACTIVE_DREAM_ICON_MANAGER_KEY]
  if (typeof previous !== 'function') return
  try {
    ;(previous as () => void)()
  } catch {
    /* 旧管理器清理失败不挡新管理器启动 */
  }
}

/**
 * 启动会话列表 dream 图标管理器：注入常驻 CSS + 全量对账 + SSE 增量 + DOM 兜底重放。
 * 月牙显示开关（#153）随快照到达：关着时只画「整理中」，设置页保存后经
 * notifyDreamIconSettingsChanged 重拉即生效。
 * @returns 清理函数（插件卸载时调用：断开连接、移除 observer 与已注入图标）。
 */
export function startDreamIconManager(): () => void {
  // #164：同一页面只允许一个图标管理器。宿主重复 apply / 热重载未跑旧 cleanup 时，
  // 旧管理器会带着旧的 showIcons=true 留在后台：新管理器（拿到 showIcons=false）刚把
  // 月牙摘掉，旧管理器的 MutationObserver 120ms 后又补回来，两个 observer 来回拉锯，
  // 表现为月牙每秒数次闪烁。新管理器启动前先停掉上一代（跨模块实例存在 globalThis，
  // 热重载后模块重求值也能找到旧管理器）。
  disposeActiveDreamIconManager()
  // 两张数据表都整体替换（refresh 末尾一步换入，中途不出现「空表」——await 期间被
  // dream 事件 / DOM 兜底触发的重放不会把在显示的图标闪掉）；事件回调读的是变量
  // 本身，换表后自然读到新表。
  let dreamStates = new Map<string, 'dreamed' | 'dreaming'>()
  let skippedIds = new Set<string>()
  /** #153：月牙显示开关的现值，随快照更新；拿到第一个快照之前按上次已知值起步（没记录过 = 显示）。 */
  let showIcons = readRememberedShowIcons() ?? true
  /** 对账轮次：await 期间又发起了新一轮（连续切换开关 / 反复切回窗口）时，旧轮作废。 */
  let refreshSeq = 0
  let disposed = false
  let timer = 0
  let listRoot: HTMLElement | null = null
  let foreignWarned = false

  /** 把开关现值写到 <html> 上（CSS 按死规则的开关，#164）；拿快照前就先按起步值写上。 */
  const publishIconsMode = (): void => {
    document.documentElement?.setAttribute(ICONS_MODE_ATTR, showIcons ? 'on' : 'off')
  }
  publishIconsMode()

  /** #164 诊断：开关关着还在摘「别的实例」画的月牙 = 页面上有第二个画手，只提示一次。 */
  const onForeignIcon = (): void => {
    if (foreignWarned) return
    foreignWarned = true
    console.warn('[meow-memory] 会话列表里出现了不是本实例画的月牙图标——页面上还有另一个 meow-memory 实例在往会话行补月牙（已按样式隐藏并摘除，不影响使用）。如果关闭「会话列表显示月牙图标」后仍在闪烁，请把这一行连同 meow-memory / DSH 版本反馈到 issue #164。')
  }

  /** 合并两路状态、按显示开关裁剪后重放一轮图标；顺带记下会话列表根（observer 的相关性过滤用）。 */
  const replay = (): void => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>(SESSION_ROWS_SEL))
    listRoot = sessionListRootOf(rows)
    applyDreamIcons(filterIconStates(mergeIconStates(dreamStates, skippedIds), showIcons), rows, { onForeignIcon })
  }

  /** 拉跳过集合快照（路由不可用时返回 null：保持现状）。 */
  const fetchSkips = async (): Promise<Set<string> | null> => {
    try {
      const response = await fetch('/meow-memory/skip-dreams', { cache: 'no-store' })
      if (!response.ok) return null
      const data = await response.json() as { sessionIds?: unknown; scopes?: unknown }
      const next = new Set<string>()
      if (Array.isArray(data.scopes)) {
        // v0.30.0 门控明细：图标只关心整理档（用户拍板：划线月 ⟺ 跳过整理）
        for (const sc of data.scopes as Array<{ sessionId?: unknown; dream?: unknown }>) {
          if (typeof sc.sessionId !== 'string') continue
          if (sc.dream === true) next.add(sc.sessionId)
        }
      } else if (Array.isArray(data.sessionIds)) {
        for (const id of data.sessionIds) {
          if (typeof id === 'string') next.add(id)
        }
      }
      return next
    } catch {
      return null // 路由不可用（旧版本 host）：静默降级，无跳过图标不报错。
    }
  }

  /** 全量对账（挂载 / 设置保存 / 窗口重新可见时）：拉 dreamed-sessions + skip-dreams 快照并重放。 */
  const refresh = async (): Promise<void> => {
    const seq = ++refreshSeq
    try {
      const response = await fetch('/meow-memory/dreamed-sessions', { cache: 'no-store' })
      if (!response.ok) return
      const data = await response.json() as { sessionIds?: unknown; dreamingIds?: unknown; showIcons?: unknown }
      const nextStates = new Map<string, 'dreamed' | 'dreaming'>()
      if (Array.isArray(data.sessionIds)) {
        for (const id of data.sessionIds) {
          if (typeof id === 'string') nextStates.set(id, 'dreamed')
        }
      }
      if (Array.isArray(data.dreamingIds)) {
        for (const id of data.dreamingIds) {
          if (typeof id === 'string') nextStates.set(id, 'dreaming')
        }
      }
      const nextSkips = await fetchSkips()
      if (disposed || seq !== refreshSeq) return // 已卸载 / 已有更新的一轮：本轮结果不落地
      dreamStates = nextStates
      if (nextSkips !== null) skippedIds = nextSkips
      showIcons = showIconsOf(data)
      rememberShowIcons(showIcons) // #164：下次冷启动拿快照前按这个值起步
      publishIconsMode()
      replay()
    } catch {
      // 路由不可用（webServer 缺失/旧版本）：静默降级，无图标不报错。
    }
  }

  // 增量订阅（共享 60s 轮询 diff，替代原每页一条的 EventSource——连接池饥饿
  // 修复，见 client-dream-events.ts 头注）。事件语义与旧 SSE 'dream' 帧一致。
  const unsubscribeDreamEvents = subscribeDreamEvents((event) => {
    const { sessionId, state } = event
    if (state === 'scope') return // 门控明细与图标无关（整理档变化经旧 skip/unskip 到达）
    if (state === 'dreamed' || state === 'dreaming') dreamStates.set(sessionId, state)
    else if (state === 'skip') skippedIds.add(sessionId)
    else if (state === 'unskip') skippedIds.delete(sessionId)
    else dreamStates.delete(sessionId) // 'active'（有新活动）或未知状态：去月亮
    replay()
  })

  // 样式常驻全局（图标由 data 属性驱动，规则在即生效；与折叠 UI 的 CSS 同策略）。
  // 热重载 dispose 不删 style——注入前先移除本插件旧 style，防多代规则堆积污染
  // （同 client.ts apply 的处理）。
  for (const stale of Array.from(document.querySelectorAll('style[data-meow-dream-icon-css]'))) {
    stale.remove()
  }
  const style = document.createElement('style')
  style.dataset.meowDreamIconCss = 'true'
  // 0.1.6 加载器认领无主 <style> 并在其他插件热替换时连坐删除——必须自报家门。
  style.dataset.plugin = 'meow-memory'
  style.textContent = ICON_CSS
  document.head.appendChild(style)

  // DOM 兜底：React 重渲染/视图切换重建行时防抖重放（含 slot 内容被 React 恢复后的自愈）。
  // #144：observer 仍盯 document.body（列表根随视图切换重建，盯子树要反复重挂），但
  // 回调先做相关性过滤——流式输出时聊天区每秒几十次 DOM 变动，以前每次都触发
  // 「全量扫行 + 逐行翻 React fiber」（报告人 trace：占流式段 renderer CPU 22%），
  // 而图标只可能挂在会话行上。变动目标不在列表子树内 → 直接返回，不排重放。
  const observer = new MutationObserver((records) => {
    if (!mutationsTouchSessionList(records, listRoot)) return
    window.clearTimeout(timer)
    timer = window.setTimeout(replay, 120)
  })
  observer.observe(document.body, { childList: true, subtree: true })

  // #153：设置在别的窗口里改过、或上一次重拉没成——切回本窗口时重拉一次对账。同一窗口
  // 里改设置走 notifyDreamIconSettingsChanged；跨窗口没有广播，靠这里兜底。
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') void refresh()
  }
  document.addEventListener('visibilitychange', onVisible)
  const onSettingsSaved = (): void => {
    void refresh()
  }
  settingsSavedListener = onSettingsSaved

  void refresh()

  const stop = (): void => {
    if (disposed) return
    disposed = true // 在途的 refresh 回来后不再重放（热重载时不与新管理器抢 DOM）
    observer.disconnect()
    window.clearTimeout(timer)
    unsubscribeDreamEvents()
    style.remove()
    document.documentElement?.removeAttribute(ICONS_MODE_ATTR) // 按死规则随管理器一起退场
    document.removeEventListener('visibilitychange', onVisible)
    if (settingsSavedListener === onSettingsSaved) settingsSavedListener = null
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(`[${DREAM_ICON_ATTR}], [${DREAMING_ATTR}], [${SKIPPED_ATTR}]`))) el.remove()
    const holder = globalThis as unknown as Record<string, unknown>
    if (holder[ACTIVE_DREAM_ICON_MANAGER_KEY] === stop) delete holder[ACTIVE_DREAM_ICON_MANAGER_KEY]
  }
  ;(globalThis as unknown as Record<string, unknown>)[ACTIVE_DREAM_ICON_MANAGER_KEY] = stop
  return stop
}
