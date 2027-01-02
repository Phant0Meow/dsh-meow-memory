/**
 * meow-memory — 设置页的模型目录桥（client 端）。
 *
 * 设置页的「反思/梦境换模型」与「换用模型的思考档位」原先都是手填文本框。
 * 新版宿主（DSH 0.4.x 实测）在客户端提供 `modelDirectories` 服务：
 * - `catalogState` 是可订阅快照（{ value, status, error }），value.groups 按
 *   provider 分组列出每个模型，以及该模型声明的 reasoning.efforts；
 * - `readCatalog()` 加入/触发当前加载，`pickerGroups()` 给官方选择器用的分组。
 *
 * 这里只做一层薄桥：把 `catalogState` 转成 React 可直接 useSyncExternalStore 的
 * source，并处理服务晚到（冷启动竞态，有界轮询）与旧宿主（没有该服务 → 状态
 * unavailable，设置页回退成原来的文本框手填）。
 *
 * 展示分组再过一遍宿主的 `pickerGroups()`（0.4.x 起提供，官方 README 约定插件设置
 * 用它）：与 composer / `/model` 同一份 provider 顺序和本地化分组名（账号分组显示为
 * 「DeepSeek 账号」这类名字而不是 `deepseek-account`）。旧宿主没有这个方法，本地镜像
 * 同一规则。
 *
 * 约束：本文件只依赖浏览器/React 运行时，不 import 任何宿主包（client bundle
 * 以 react 为 external 单独打包）。
 */
import { getUiLocale, onUiLocaleChange, t } from './i18n/index.js'

/** 宿主目录里的单个思考档位（只取设置页展示需要的字段）。 */
export interface ModelCatalogEffortInfo {
  id: string
  name?: string
  description?: string
}

/** 单个模型声明的思考档位集合。 */
export interface ModelCatalogReasoningInfo {
  efforts?: readonly ModelCatalogEffortInfo[]
  defaultEffort?: string
}

/** 宿主目录里的单个模型。 */
export interface ModelCatalogModelInfo {
  id: string
  name?: string
  reasoning?: ModelCatalogReasoningInfo
}

/** 宿主目录里的 provider 分组。 */
export interface ModelProviderGroupInfo {
  id: string
  name?: string
  models?: readonly ModelCatalogModelInfo[]
}

/** `modelDirectories.catalogState.getSnapshot().value` 的最小结构。 */
export interface ModelCatalogValue {
  groups?: readonly ModelProviderGroupInfo[]
  default?: { provider?: string; model?: string }
  failures?: readonly unknown[]
}

/** 设置页消费的目录快照（status 额外含本地降级态 unavailable）。 */
export interface ModelCatalogSnapshot {
  status: 'idle' | 'loading' | 'ready' | 'error' | 'unavailable'
  value: ModelCatalogValue | null
  error: string | null
}

/** 可订阅的模型目录 source（形状对齐 React useSyncExternalStore）。 */
export interface ModelCatalogSource {
  getSnapshot(): ModelCatalogSnapshot
  subscribe(listener: () => void): () => void
  dispose(): void
}

/** 旧宿主 / 服务不可用时的初始快照（设置页据此回退文本框）。 */
export const UNAVAILABLE_MODEL_CATALOG: ModelCatalogSnapshot = Object.freeze({
  status: 'unavailable',
  value: null,
  error: null,
})

/** 服务晚到时的重试参数（生产 1s × 30；测试可缩）。 */
export interface ModelCatalogSourceOptions {
  retryMs?: number
  retryMax?: number
}

/** 取宿主 modelDirectories 服务：只认设置页真正会用的三个成员。 */
function catalogServiceOf(ctx: any): any {
  if (ctx === null || ctx === undefined) return undefined
  let svc: any
  try {
    svc = typeof ctx.get === 'function' ? ctx.get('modelDirectories') : ctx.modelDirectories
  } catch {
    return undefined
  }
  if (svc === undefined || svc === null) return undefined
  const store = svc.catalogState
  if (store === undefined || store === null) return undefined
  if (typeof svc.readCatalog !== 'function') return undefined
  if (typeof store.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return undefined
  return svc
}

function normalizeSnapshot(raw: any): ModelCatalogSnapshot | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const status = typeof raw.status === 'string' ? raw.status : 'error'
  if (status !== 'idle' && status !== 'loading' && status !== 'ready' && status !== 'error') return undefined
  const value = raw.value !== null && raw.value !== undefined && typeof raw.value === 'object'
    ? (raw.value as ModelCatalogValue)
    : null
  const error = typeof raw.error === 'string' ? raw.error : null
  return { status, value, error }
}

/** 官方选择器的 provider 顺序：账号第一、API Key 第二，其余保持目录顺序（镜像宿主 provider-order.ts）。 */
function providerPriority(id: string): number {
  if (id === 'deepseek-account') return 0
  if (id === 'deepseek-official') return 1
  return 2
}

/**
 * 旧宿主（没有 `modelDirectories.pickerGroups`，0.4.0 之前）的本地镜像：
 * 与 composer 相同的排序，账号分组改用插件自己的文案；其余分组与模型原样保留。
 */
function localPickerGroups(groups: readonly ModelProviderGroupInfo[], accountName: string): ModelProviderGroupInfo[] {
  const valid = groups.filter((group) => group !== null && typeof group === 'object' && typeof group.id === 'string')
  return [...valid]
    .sort((a, b) => providerPriority(a.id) - providerPriority(b.id))
    .map((group) => (group.id === 'deepseek-account' ? { ...group, name: accountName } : group))
}

/**
 * 为设置页创建一个模型目录 source。
 *
 * - 服务已在：立即订阅 catalogState 并加入加载；服务刷新时自动通知 React。
 * - 服务还没到（冷启动）：先返回 unavailable；等设置页真正订阅时开始有界轮询
 *   （1s × 30），服务一到就接上，过期没有就保持 unavailable（回退文本框）。
 * - 构造函数本身不做轮询：没人打开设置页时不会空转定时器。
 *
 * @param ctx - 客户端根上下文（可选服务走 ctx.get，不进 inject 清单）。
 * @param opts - 测试用的重试节奏覆盖。
 */
export function createModelCatalogSource(ctx: any, opts: ModelCatalogSourceOptions = {}): ModelCatalogSource {
  const retryMs = opts.retryMs ?? 1000
  const retryMax = opts.retryMax ?? 30
  let snapshot: ModelCatalogSnapshot = UNAVAILABLE_MODEL_CATALOG
  const listeners = new Set<() => void>()
  let attached: any
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let attempts = 0
  let disposed = false
  // 展示分组缓存：同一份原始目录 + 同一界面语言只排一次，引用稳定——publish 按引用去重，
  // React 也靠 getSnapshot 的引用稳定判断是否重渲染。
  let pickedRaw: ModelCatalogValue | undefined
  let pickedLocale: string | undefined
  let pickedValue: ModelCatalogValue | undefined

  const publish = (next: ModelCatalogSnapshot): void => {
    if (disposed) return
    if (snapshot.status === next.status && snapshot.value === next.value && snapshot.error === next.error) return
    snapshot = next
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        /* 单个订阅者抛错不阻断其它订阅者 */
      }
    }
  }

  /** 把宿主 pickerGroups 应用到快照的 groups（见文件头）；目录为空 / 不是数组时原样返回。 */
  const withPickerGroups = (next: ModelCatalogSnapshot): ModelCatalogSnapshot => {
    const raw = next.value
    if (raw === null || !Array.isArray(raw.groups) || raw.groups.length === 0) return next
    const locale = getUiLocale()
    if (pickedRaw === raw && pickedLocale === locale && pickedValue !== undefined) return { ...next, value: pickedValue }
    let groups: readonly ModelProviderGroupInfo[] = raw.groups
    if (attached !== undefined && typeof attached.pickerGroups === 'function') {
      try {
        const picked = attached.pickerGroups(raw.groups)
        if (Array.isArray(picked)) groups = picked
      } catch {
        /* 宿主方法抛错（目录里有它没料到的形状）：退回本地镜像 */
      }
    }
    if (groups === raw.groups) groups = localPickerGroups(raw.groups, t('settings.delegateModel.accountProvider'))
    pickedRaw = raw
    pickedLocale = locale
    pickedValue = groups === raw.groups ? raw : { ...raw, groups }
    return { ...next, value: pickedValue }
  }

  /** 从已挂接的 catalogState 读一次当前快照并发布。 */
  const refresh = (): void => {
    if (disposed || attached === undefined) return
    let raw: any
    try {
      raw = attached.catalogState.getSnapshot()
    } catch {
      publish({ status: 'error', value: null, error: 'model catalog snapshot unavailable' })
      return
    }
    const next = normalizeSnapshot(raw)
    if (next === undefined) {
      publish({ status: 'error', value: null, error: 'model catalog snapshot unavailable' })
      return
    }
    publish(withPickerGroups(next))
  }

  const attach = (svc: any): boolean => {
    attached = svc
    try {
      const off = svc.catalogState.subscribe(refresh)
      unsubscribe = typeof off === 'function' ? off : undefined
    } catch {
      unsubscribe = undefined
    }
    refresh()
    try {
      const pending = svc.readCatalog()
      if (pending !== null && pending !== undefined && typeof pending.then === 'function') {
        void pending.then(refresh, refresh)
      }
    } catch {
      /* 读取失败：catalogState 自己的 error 态会通过 refresh/订阅反映 */
    }
    return true
  }

  const tryAttach = (): boolean => {
    if (attached !== undefined) return true
    const svc = catalogServiceOf(ctx)
    if (svc === undefined) return false
    return attach(svc)
  }

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const startTimer = (): void => {
    if (disposed || timer !== undefined || attached !== undefined) return
    attempts = 0
    timer = setInterval(() => {
      attempts += 1
      if (tryAttach()) {
        stopTimer()
        return
      }
      if (attempts >= retryMax) stopTimer()
    }, retryMs)
  }

  // 创建时试一次；拿不到先保持 unavailable，等有人订阅设置页再开始轮询。
  tryAttach()
  // 分组名随界面语言变（宿主 pickerGroups 按当前 locale 取账号名）：语言一变重读一次，
  // 原始目录没变时只是换个分组名，publish 会按引用判断是否需要通知。
  const unsubscribeLocale = onUiLocaleChange(() => refresh())

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      if (disposed) return () => {}
      listeners.add(listener)
      if (attached === undefined && !tryAttach()) startTimer()
      return () => {
        listeners.delete(listener)
      }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      listeners.clear()
      stopTimer()
      unsubscribeLocale()
      if (unsubscribe !== undefined) {
        try {
          unsubscribe()
        } catch {
          /* 清理失败不阻塞 */
        }
        unsubscribe = undefined
      }
      attached = undefined
    },
  }
}
