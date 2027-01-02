/**
 * meow-memory — 设置页「猫猫记忆」标签页（0.1.6 / 0.1.7 双版本）。
 *
 * 形态：settings.section 顶级分区（与「通用」「模型」「插件」平级），两版都有
 * 该 slot（0.1.7 官方自己的「通用」「账号」「Agent 预设」页同款注册形状）。
 * 导航图标：宿主提供 settings.section.icon slot 时，用同 id 注册 MeowSettingsIcon
 * （猫猫脸）替换外壳默认齿轮；旧宿主没有该 slot 时不注册，外壳照旧画齿轮。
 * 读写层两条腿：
 * - 0.1.6：客户端 settingsScope 服务仍在，bind({namespace}) 读写 user 层
 *   （契约照 meow-cachebilling 验证过的实现；host 半身 installSettingsSection
 *   注册同名命名空间，index.ts applyInner 最前面，base=CONFIG_DEFAULTS 预填）。
 * - 0.1.7：settingsScope 被官方移除，改用设置域基础服务 configForms——
 *   get(entryId) 按命名空间（= entry id = 'meow-memory'）取共享表单，其
 *   getSnapshot/subscribe/set/unset 与组件消费的 scope 形状同构，组件零改动。
 *   Host 侧 describe() 自动把所有带 schema 的活跃插件列为命名空间
 *   （value/base/user 三层），本插件 Config 照常声明，数据源两版同源。
 *
 * 生效语义（诚实版）：meow-memory 的 config 在 apply 时解析，保存写入 settings.yaml
 * 的 user 层后需热重载/重启插件生效——页面顶栏明示，不做静默假生效。例外只有纯客户端
 * 呈现的字段，登记在 afterSaved（#153 月牙显示开关：保存即生效）。
 * 层级：patch config（cordis.patch.yml）=装配基线；标签页 user 层字段级覆盖；
 * dream/delegate 子对象浅合并（只改一个子字段不丢其余键）。
 */

import * as React from 'react'
import { notifyDreamIconSettingsChanged } from './client-dream-icon.js'
import {
  createModelCatalogSource,
  UNAVAILABLE_MODEL_CATALOG,
  type ModelCatalogReasoningInfo,
  type ModelCatalogSnapshot,
  type ModelCatalogSource,
  type ModelCatalogValue,
} from './client-model-catalog.js'
import { factoryDefaultOf } from './defaults.js'
import { getUiLocale, onUiLocaleChange, t, UI_KEYS, type UiKey } from './i18n/index.js'

const SETTINGS_NS = 'meow-memory'
const CSS_ID = 'meow-memory-settings-css'
/** 项目仓库地址：设置页标题下的「给个小星星」链接。桌面端外壳把 target=_blank 的
 *  https 链接交给系统默认浏览器打开（官方设置页链接同款写法）。 */
const REPO_URL = 'https://github.com/Phant0Meow/dsh-meow-memory'

const CSS = `
.meowmm_set_page{color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:10px;max-width:760px;min-width:0;padding:4px 0}
.meowmm_set_title{font-size:16px;font-weight:600;margin:0}
.meowmm_set_starlink{color:var(--dsw-alias-link);font-size:12px;line-height:1.6;max-width:100%;overflow-wrap:anywhere;text-decoration:underline;text-decoration-color:color-mix(in srgb,currentColor 40%,transparent);text-underline-offset:2px;width:fit-content}
.meowmm_set_starlink:hover{text-decoration-color:currentColor}
.meowmm_set_subtitle{color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.6;margin:0;overflow-wrap:anywhere}
.meowmm_set_card{background:color-mix(in srgb,currentColor 3%,transparent);border:1px solid var(--dsw-alias-border-l3);border-radius:10px;container-type:inline-size;display:flex;flex-direction:column;gap:8px;padding:12px}
.meowmm_set_group{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;margin-top:2px}
.meowmm_set_row{align-items:flex-start;display:flex;flex-wrap:wrap;gap:6px 10px;justify-content:space-between}
.meowmm_set_rowtext{display:flex;flex-direction:column;gap:2px;min-width:0}

.meowmm_set_row>.meowmm_set_rowtext{flex:1 1 180px}
.meowmm_set_label{font-size:13px;font-weight:500;overflow-wrap:anywhere}
.meowmm_set_labelrow{align-items:center;display:flex;flex-wrap:wrap;gap:4px 8px}
.meowmm_set_hint{color:var(--dsw-alias-label-caption);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.meowmm_set_ctrl{align-items:center;display:flex;flex:0 1 auto;flex-wrap:wrap;gap:8px;max-width:100%;min-width:0;padding-top:2px}
.meowmm_set_input{background:transparent;border:1px solid var(--dsw-alias-border-l3);border-radius:6px;box-sizing:border-box;color:inherit;font-size:13px;max-width:100%;min-width:0;padding:4px 8px;width:190px}
.meowmm_set_select{background:transparent;border:1px solid var(--dsw-alias-border-l3);border-radius:6px;box-sizing:border-box;color:inherit;font-size:13px;max-width:100%;min-width:190px;padding:4px 8px;width:260px}
.meowmm_set_select:disabled{opacity:.6}
/* 原生 <select> 的弹出层：底色跟 color-scheme 走、文字跟继承色走，Chromium 不会自动保证对比度
   （2027-01-02 有界面 Chrome 实测：深色主题下不声明 dark = 白底浅字，整列模型只有高亮行看得见）。
   根元素的 color-scheme 只在页面启动时按当时的主题偏好写一次，应用内切主题不会更新，不能靠继承；
   这里按宿主的深色标记 body[data-ds-dark-theme]（0.1.3 ～ 0.4.x 各版 dsh-client-ui-theme 都有）显式声明两种主题。 */
.meowmm_set_select{color-scheme:light}
body[data-ds-dark-theme] .meowmm_set_select{color-scheme:dark}
.meowmm_set_input_err{border-color:#f43f5e}
.meowmm_set_input_time{font-family:ui-monospace,monospace;width:230px}
.meowmm_set_check{cursor:pointer;flex:none}
.meowmm_set_homedir_block{display:flex;flex-direction:column;gap:10px;min-width:0}
.meowmm_set_homedir{display:flex;flex-direction:column;gap:12px;min-width:0}
.meowmm_set_homedir_opt{cursor:pointer;display:flex;flex-direction:column;gap:3px;min-width:0}
.meowmm_set_homedir_row{align-items:center;display:flex;gap:8px}
.meowmm_set_homedir_name{color:var(--dsw-alias-label-secondary);font-size:13px}
.meowmm_set_homedir_opt_on .meowmm_set_homedir_name{color:var(--dsw-alias-label-primary);font-weight:500}
.meowmm_set_homedir_path{color:var(--dsw-alias-label-caption);font-family:ui-monospace,monospace;font-size:11px;padding-left:27px;word-break:break-all}
.meowmm_set_homedir_input{font-family:ui-monospace,monospace;margin-left:27px;max-width:calc(100% - 27px);width:320px}
.meowmm_set_badge{border-radius:999px;font-size:11px;line-height:16px;padding:0 8px;flex:none;white-space:nowrap}
.meowmm_set_badge_override{background:color-mix(in srgb,#f59e0b 18%,transparent);color:#f59e0b}
.meowmm_set_badge_prefill{background:color-mix(in srgb,#60a5fa 18%,transparent);color:#60a5fa}
.meowmm_set_reset{background:transparent;border:1px solid var(--dsw-alias-border-l3);border-radius:6px;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none;font-size:12px;padding:2px 8px;white-space:nowrap}
.meowmm_set_reset:hover{border-color:var(--dsw-alias-border-l2);color:inherit}
.meowmm_set_err{color:#f43f5e;font-size:12px;line-height:1.5;margin:0;overflow-wrap:anywhere}
.meowmm_set_mirrornote{background:color-mix(in srgb,#f59e0b 12%,transparent);border:1px solid color-mix(in srgb,#f59e0b 35%,transparent);border-radius:8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6;padding:8px 12px;overflow-wrap:anywhere}
.meowmm_set_saved{color:#34d399;font-size:12px}
.meowmm_set_muted{color:var(--dsw-alias-label-caption);font-size:12px}
/* 窄屏（手机 / 窄窗口）：卡片宽度不够横排时字段行改上下排布，输入框随剩余宽度伸缩，
   徽标与「恢复默认」自然换行，不再把左侧标签挤成一列竖排字。 */
@container (max-width:460px){
  .meowmm_set_row{align-items:stretch;flex-direction:column;gap:6px}
  .meowmm_set_row>.meowmm_set_rowtext{flex:0 0 auto}
  .meowmm_set_ctrl{flex:1 1 auto;padding-top:0;width:100%}
  .meowmm_set_ctrl .meowmm_set_input{flex:1 1 140px;width:auto}
  .meowmm_set_ctrl .meowmm_set_input_time{flex-basis:180px}
  .meowmm_set_ctrl .meowmm_set_select{flex:1 1 200px;min-width:0;width:auto}
  .meowmm_set_homedir_input{margin-left:0;max-width:100%;width:100%}
  .meowmm_set_homedir_path{padding-left:0}
}
`

const el = React.createElement

/**
 * 字段元数据：sub 缺省=顶层标量；sub 给定=dream/delegate 子键。
 * label/hint/placeholder 存的是 i18n 键（不是文案本身）：渲染时才查表，语言切换
 * 自动跟随（设置页订阅 onUiLocaleChange 重渲染）。加语言只动字典，不动这张表。
 */
interface FieldSpec {
  key: string
  sub?: string
  label: UiKey
  type: 'bool' | 'num' | 'str' | 'homeDir' | 'catalogModel' | 'catalogEffort'
  hint?: UiKey
  placeholder?: string
}

interface GroupSpec {
  title: UiKey
  fields: FieldSpec[]
}

const FIELDS: GroupSpec[] = [
  {
    title: 'settings.group.base',
    fields: [
      { key: 'enabled', label: 'settings.field.enabled.label', type: 'bool', hint: 'settings.field.enabled.hint' },
    ],
  },
  {
    title: 'settings.group.inject',
    fields: [
      { key: 'hitTopK', label: 'settings.field.hitTopK.label', type: 'num', hint: 'settings.field.hitTopK.hint' },
      { key: 'titleMax', label: 'settings.field.titleMax.label', type: 'num', hint: 'settings.field.titleMax.hint' },
      { key: 'profileMax', label: 'settings.field.profileMax.label', type: 'num', hint: 'settings.field.profileMax.hint' },
    ],
  },
  {
    title: 'settings.group.reflect',
    fields: [
      { key: 'reflect', label: 'settings.field.reflect.label', type: 'bool', hint: 'settings.field.reflect.hint' },
      { key: 'maskReflect', label: 'settings.field.maskReflect.label', type: 'bool', hint: 'settings.field.maskReflect.hint' },
      { key: 'reinject', label: 'settings.field.reinject.label', type: 'bool', hint: 'settings.field.reinject.hint' },
      { key: 'reflectTurns', label: 'settings.field.reflectTurns.label', type: 'num', hint: 'settings.field.reflectTurns.hint' },
    ],
  },
  {
    title: 'settings.group.privacy',
    fields: [
      { key: 'enabled', sub: 'privacy', label: 'settings.field.privacyEnabled.label', type: 'bool', hint: 'settings.field.privacyEnabled.hint' },
    ],
  },
  {
    title: 'settings.group.delegate',
    fields: [
      { key: 'model', sub: 'delegate', label: 'settings.field.delegateModel.label', type: 'catalogModel', hint: 'settings.field.delegateModel.hint', placeholder: 'settings.field.delegateModel.placeholder' },
      { key: 'effort', sub: 'delegate', label: 'settings.field.delegateEffort.label', type: 'catalogEffort', hint: 'settings.field.delegateEffort.hint', placeholder: 'settings.field.delegateEffort.placeholder' },
    ],
  },
  {
    title: 'settings.group.dream',
    fields: [
      { key: 'enabled', sub: 'dream', label: 'settings.field.dreamEnabled.label', type: 'bool' },
      { key: 'idleMinutes', sub: 'dream', label: 'settings.field.dream.idleMinutes.label', type: 'num', hint: 'settings.field.dream.idleMinutes.hint' },
      // #170：全局空闲门——开着时别的窗口还在活动就不自动整理（host 侧扫描链消费，热生效）。
      { key: 'requireAllIdle', sub: 'dream', label: 'settings.field.dream.requireAllIdle.label', type: 'bool', hint: 'settings.field.dream.requireAllIdle.hint' },
      { key: 'suppressWindows', sub: 'dream', label: 'settings.field.dream.suppressWindows.label', type: 'str', hint: 'settings.field.dream.suppressWindows.hint', placeholder: '09:00-12:00, 14:00-18:00' },
      { key: 'suppressLeadMinutes', sub: 'dream', label: 'settings.field.dream.suppressLeadMinutes.label', type: 'num' },
      { key: 'checkMinutes', sub: 'dream', label: 'settings.field.dream.checkMinutes.label', type: 'num' },
      { key: 'timeZone', sub: 'dream', label: 'settings.field.dream.timeZone.label', type: 'str', hint: 'settings.field.dream.timeZone.hint' },
      { key: 'rulesReviewDays', sub: 'dream', label: 'settings.field.dream.rulesReviewDays.label', type: 'num', hint: 'settings.field.dream.rulesReviewDays.hint' },
      // #153：会话列表月牙的显示开关——纯客户端呈现，保存即生效（见 afterSaved），不走「重载插件」。
      { key: 'showIcons', sub: 'dream', label: 'settings.field.dream.showIcons.label', type: 'bool', hint: 'settings.field.dream.showIcons.hint' },
    ],
  },
  {
    title: 'settings.group.language',
    fields: [
      { key: 'promptLang', label: 'settings.field.promptLang.label', type: 'str', hint: 'settings.field.promptLang.hint', placeholder: 'settings.field.promptLang.placeholder' },
    ],
  },
  {
    title: 'settings.group.storage',
    fields: [
      { key: 'projectDir', label: 'settings.field.projectDir.label', type: 'str', hint: 'settings.field.projectDir.hint', placeholder: '.dsh-meow' },
      { key: 'homeDir', label: 'settings.field.homeDir.label', type: 'homeDir', hint: 'settings.field.homeDir.hint', placeholder: 'D:\\data\\meow-memory' },
      { key: 'autoMigrate', label: 'settings.field.autoMigrate.label', type: 'bool', hint: 'settings.field.autoMigrate.hint' },
    ],
  },
]

/** 占位符既可为字面量（'.dsh-meow'）也可为 i18n 键：是已知键则翻译，否则原样。 */
function placeholderOf(spec: FieldSpec): string | undefined {
  if (spec.placeholder === undefined) return undefined
  return (UI_KEYS as readonly string[]).includes(spec.placeholder)
    ? t(spec.placeholder as UiKey)
    : spec.placeholder
}

const SUPPRESS_RE = /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/

/** 峰时文本 → 结构化数组（解析失败返回错误文案，文案经 i18n 层）。 */
export function parseSuppressWindows(text: string): { value?: Array<{ start: string; end: string }>; error?: string } {
  const trimmed = text.trim()
  if (trimmed === '') return { value: [] }
  const out: Array<{ start: string; end: string }> = []
  for (const part of trimmed.split(/[,，]/)) {
    const seg = part.trim()
    if (!seg) continue
    const m = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(seg)
    if (!m) return { error: t('settings.suppress.format', { value: seg }) }
    out.push({ start: m[1], end: m[2] })
  }
  if (out.length === 0) return { error: t('settings.suppress.atLeastOne') }
  return { value: out }
}

/** 结构化数组 → 文本（编辑回显）。 */
export function serializeSuppressWindows(w: Array<{ start: string; end: string }> | undefined): string {
  return (w ?? []).map((x) => `${x.start}-${x.end}`).join(', ')
}

// ── 整理任务模型：目录 → 下拉选项 ────────────────────────────────────────────

interface ModelChoiceGroup {
  id: string
  name: string
  options: Array<{ value: string; label: string }>
}

interface EffortChoice {
  value: string
  label: string
  disabled?: boolean
}

/** 宿主模型目录 → 原生 select 的分组选项；value 固定 `provider/model`（delegate.model 的 dsh route 格式）。 */
function modelChoiceGroups(catalog: ModelCatalogValue | null): ModelChoiceGroup[] {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const out: ModelChoiceGroup[] = []
  for (const group of groups) {
    if (group === null || typeof group !== 'object' || typeof group.id !== 'string' || group.id === '') continue
    const models = Array.isArray(group.models) ? group.models : []
    const options: Array<{ value: string; label: string }> = []
    for (const model of models) {
      if (model === null || typeof model !== 'object' || typeof model.id !== 'string' || model.id === '') continue
      const name = typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id
      options.push({
        value: `${group.id}/${model.id}`,
        label: name === model.id ? model.id : `${name} (${model.id})`,
      })
    }
    if (options.length === 0) continue
    out.push({
      id: group.id,
      name: typeof group.name === 'string' && group.name.length > 0 ? group.name : group.id,
      options,
    })
  }
  return out
}

/**
 * 找 delegate 模型声明的思考档位：
 * - 已选 delegate 模型 → 按 `provider/model` 精确查目录（model id 里可以再含 `/`，只切第一个）；
 * - 留空（= 主会话模型）→ 用目录的 default 模型兜底，给档位下拉一个合理的候选集；
 *   主会话实际模型可能是别的，但 inherit / 剥离两项永远可选，显式档位仅作提示。
 */
function reasoningForDelegate(catalog: ModelCatalogValue | null, delegateModel: string): ModelCatalogReasoningInfo | undefined {
  if (catalog === null) return undefined
  const groups = Array.isArray(catalog.groups) ? catalog.groups : []
  let provider: string | undefined
  let modelId: string | undefined
  if (delegateModel === '') {
    const def = catalog.default
    if (def !== null && typeof def === 'object') {
      provider = typeof def.provider === 'string' ? def.provider : undefined
      modelId = typeof def.model === 'string' ? def.model : undefined
    }
  } else {
    const slash = delegateModel.indexOf('/')
    if (slash > 0 && slash < delegateModel.length - 1) {
      provider = delegateModel.slice(0, slash)
      modelId = delegateModel.slice(slash + 1)
    }
  }
  if (provider === undefined || modelId === undefined) return undefined
  const group = groups.find((g) => g !== null && typeof g === 'object' && g.id === provider)
  const models = Array.isArray(group?.models) ? group.models : []
  const model = models.find((m) => m !== null && typeof m === 'object' && m.id === modelId)
  return model?.reasoning
}

/** 思考档位下拉：剥离（空串，默认）+ inherit + 目标模型声明的 efforts；当前值不合法时保留为禁用项。 */
function effortChoicesOf(reasoning: ModelCatalogReasoningInfo | undefined, current: string): EffortChoice[] {
  const choices: EffortChoice[] = [
    { value: '', label: t('settings.delegateEffort.strip') },
    { value: 'inherit', label: t('settings.delegateEffort.inherit') },
  ]
  const efforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
  for (const effort of efforts) {
    if (effort === null || typeof effort !== 'object' || typeof effort.id !== 'string' || effort.id === '') continue
    if (choices.some((c) => c.value === effort.id)) continue
    const name = typeof effort.name === 'string' && effort.name.length > 0 ? effort.name : effort.id
    choices.push({ value: effort.id, label: name === effort.id ? effort.id : `${name} (${effort.id})` })
  }
  if (!choices.some((c) => c.value === current)) {
    choices.push({
      value: current,
      label: t('settings.delegateEffort.unavailable', { value: current }),
      disabled: true,
    })
  }
  return choices
}

/** 读某字段的当前合成值（顶层或子键）。 */
function fieldValue(value: Record<string, unknown> | undefined, spec: FieldSpec): unknown {
  if (spec.sub === undefined) return value?.[spec.key]
  const parent = value?.[spec.sub] as Record<string, unknown> | undefined
  return parent?.[spec.key]
}

/** 是否在 user 层（=已覆盖，可恢复预填）。 */
function inUserLayer(user: Record<string, unknown> | undefined, spec: FieldSpec): boolean {
  if (user === undefined) return false
  if (spec.sub === undefined) return spec.key in user
  const parent = user[spec.sub] as Record<string, unknown> | undefined
  return parent !== undefined && spec.key in parent
}

/** 本地草稿键：含 sub 前缀——顶层 enabled 与 dream.enabled、reflect 与 delegate.reflect 同名，裸 key 会串草稿。 */
function draftKey(spec: FieldSpec): string {
  return spec.sub === undefined ? spec.key : `${spec.sub}.${spec.key}`
}

/** JSON 数据结构相等：镜像值是冻结快照的深拷贝，引用必不同，只能按结构比。 */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => jsonEqual(entry, b[i]))
  }
  const ka = Object.keys(a as Record<string, unknown>)
  const kb = Object.keys(b as Record<string, unknown>)
  return ka.length === kb.length
    && ka.every((k) => k in (b as Record<string, unknown>) && jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

/**
 * 保存成功后的字段级联动。本页绝大多数字段在 host 侧 apply 时才解析（需重载插件），
 * 这里只登记例外：月牙显示开关（#153）是纯客户端呈现——通知图标管理器重拉快照即生效。
 */
function afterSaved(spec: FieldSpec): void {
  if (spec.sub === 'dream' && spec.key === 'showIcons') notifyDreamIconSettingsChanged()
}

// ── 页面 ────────────────────────────────────────────────────────────────────

/** 订阅界面语言：语言一变就用新字典重渲染本页（页面文案全部在渲染时查表）。 */
function useUiLocale(): string {
  const subscribe = React.useCallback((cb: () => void) => onUiLocaleChange(() => cb()), [])
  return React.useSyncExternalStore(subscribe, getUiLocale, getUiLocale)
}

/** 设置页主体（导出供测试渲染：createElement 树可直接断言文案）。 */
export function MemorySettingsSection(props: { scope: any; modelCatalog?: ModelCatalogSnapshot }): any {
  const scope = props.scope
  // 模型目录（新版宿主 modelDirectories 服务）：有目录且加载完成 → 模型/档位下拉；
  // 加载中 → 禁用的下拉占位；旧宿主没有该服务 / 读取失败 → 回退原文本框手填。
  const catalogSnapshot = props.modelCatalog
  const catalogState = catalogSnapshot?.status ?? 'unavailable'
  const catalogValue = catalogState === 'ready' ? (catalogSnapshot?.value ?? null) : null
  const catalogGroups = modelChoiceGroups(catalogValue)
  const catalogPending = catalogState === 'idle' || catalogState === 'loading'
  const catalogReady = catalogState === 'ready' && catalogValue !== null && catalogGroups.length > 0
  useUiLocale()
  const subscribe = React.useCallback((cb: () => void) => scope.subscribe(cb), [scope])
  const getSnapshot = React.useCallback(() => scope.getSnapshot(), [scope])
  const snap: {
    status: string
    value: Record<string, unknown> | undefined
    base: Record<string, unknown> | undefined
    user: Record<string, unknown> | undefined
    writable: boolean
    mode: string
  } = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const [savedAt, setSavedAt] = React.useState(0)
  const [error, setError] = React.useState<string | null>(null)
  const [suppressText, setSuppressText] = React.useState<string | null>(null) // null=非编辑态
  // 本地草稿（键=spec.key）：受控输入必须先写本地态再异步落库——直接把 mirror 值绑
  // value/checked 而保存走异步 RPC，会在往返延迟里被 React 回滚输入（"只显示改不了"
  // 的根因 2026-09-02）。成功清草稿回落 mirror 值；失败保留草稿+错误提示。
  const [drafts, setDrafts] = React.useState<Record<string, string | boolean>>({})

  const flashSaved = (): void => {
    setSavedAt(Date.now())
    window.setTimeout(() => setSavedAt((t) => (t === 0 ? 0 : t)), 4000)
  }

  const clearDraft = (spec: FieldSpec): void => {
    const key = draftKey(spec)
    setDrafts((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  /** 写一个字段。scope.set 的 path 是单层键名（client 实现写死 path:[field]），所以：
   *  顶层=直接 set 该键；子字段=基于「user 层母对象」合成 patch 后整体 set 母键——
   *  不基于合成值合成（那会把 base 预填值整个搬进 user 层，徽章全变"已覆盖"），
   *  也不取 mergedValue[key]（那取的是顶层同名键/undefined，正是 2026-09-03 弹回 bug 的根因）。
   *  另：scope.set 永不 reject——校验被拒时 client 静默 recover 重载镜像，
   *  所以成功与否只能回读 user 层判定，不能看返回值。
   *  @returns 是否写入成功（调用方据此清/留本地草稿）。 */
  const apply = async (spec: FieldSpec, newValue: unknown): Promise<boolean> => {
    setError(null)
    // 只读镜像（dsh 0.1.7 非 loopback 连接）：configForms persistence=memory，
    // set 会在客户端本地丢弃、根本不达宿主——提前亮牌并精准报错，不再走
    // 「保存未生效」的误导文案（用户实证 2026-09-25）。
    if (snap.mode === 'memory') {
      setError(t('settings.mirrorReadonly'))
      return false
    }
    let setOk: boolean | undefined
    try {
      if (spec.sub === undefined) {
        setOk = await scope.set(spec.key, newValue)
      } else {
        // 读取用 getSnapshot()（镜像 acceptView 同步生效）而非渲染闭包里的 snap——
        // 连续改同一子对象的两个字段时，闭包快照可能滞后导致第二次 patch 丢掉第一次的写入。
        const user = scope.getSnapshot().user as Record<string, unknown> | undefined
        const parent = { ...((user?.[spec.sub] as Record<string, unknown>) ?? {}) }
        parent[spec.key] = newValue
        setOk = await scope.set(spec.sub, parent)
      }
    } catch (e) {
      setError(t('settings.saveFailed', { error: e instanceof Error ? e.message : String(e) }))
      return false
    }
    // 诊断留痕（0.1.7 宿主对被拒写入静默、无服务端日志可查）：mode/返回值/回读值
    // 一次看全——configForms.set 的 boolean=false 即宿主拒收（含 revision 围栏）。
    console.info('[meow-memory] settings write', spec.key, {
      mode: snap.mode,
      setReturned: setOk,
      userNow: (scope.getSnapshot().user as Record<string, unknown> | undefined)?.[spec.sub === undefined ? spec.key : `${String(spec.sub)}.${String(spec.key)}`],
    })
    const landed = (): boolean => {
      const v = scope.getSnapshot().user as Record<string, unknown> | undefined
      const cur = spec.sub === undefined
        ? v?.[spec.key]
        : (v?.[spec.sub] as Record<string, unknown> | undefined)?.[spec.key]
      return jsonEqual(cur, newValue)
    }
    if (landed()) {
      flashSaved()
      afterSaved(spec)
      return true
    }
    // 写入被后续写排队 supersede 时镜像尚未 publish，给一点追赶时间再复查。
    await new Promise((resolve) => window.setTimeout(resolve, 300))
    if (landed()) {
      flashSaved()
      afterSaved(spec)
      return true
    }
    // 失败：清草稿真正回落到服务器值（镜像已被 client recover 重载），
    // 与错误文案「已恢复显示服务器当前值」保持一致。
    clearDraft(spec)
    setError(t('settings.saveNotApplied'))
    // 探针：直发同 ops 拿服务端拒因 envelope 打到 console（configForms 自身只回
    // false、把错误详情吞掉——0.1.7 宿主拒写又零服务端日志，此处是唯一取证口）。
    if (spec.sub === undefined) void probeMutationRejection(spec.key, newValue)
    return false
  }

  /**
   * 「恢复默认」= 回到插件出厂默认（defaults.ts 的 CONFIG_DEFAULTS）。
   *
   * 不能只做"删掉 user 层字段、显示回落 base"：base = 出厂默认 + patch 基线
   * （cordis.patch.yml），patch 里手编的非默认值会被当成"默认"还给用户——
   * 2026-09-10 猫猫实证踩到：patch 写死的 zai-coding-cn/glm-5.3-flash 成了
   * 「反思/梦境换模型」的恢复默认结果，而他期望这里为空（=主模型）。
   * 所以有出厂默认的字段直接写入出厂默认值；出厂默认缺席的字段
   * （promptLang，语义=未设置）才沿用删键回落 base。
   */
  const reset = async (spec: FieldSpec): Promise<void> => {
    setError(null)
    const def = factoryDefaultOf(spec)
    try {
      if (def === undefined) {
        if (spec.sub === undefined) {
          await scope.unset(spec.key)
        } else {
          // scope.unset 同样只认单层键：unset 母键会连坐整个子对象。
          // 「恢复未设置」= set 回去掉该字段的 user 层母对象；母对象空了才 unset 母键。
          const user = scope.getSnapshot().user as Record<string, unknown> | undefined
          const parent = { ...((user?.[spec.sub] as Record<string, unknown>) ?? {}) }
          delete parent[spec.key]
          if (Object.keys(parent).length === 0) await scope.unset(spec.sub)
          else await scope.set(spec.sub, parent)
        }
      } else {
        // 深拷贝一份：suppressWindows 是数组，别把默认常量本身写进设置镜像。
        const value = JSON.parse(JSON.stringify(def))
        if (spec.sub === undefined) {
          await scope.set(spec.key, value)
        } else {
          const user = scope.getSnapshot().user as Record<string, unknown> | undefined
          const parent = { ...((user?.[spec.sub] as Record<string, unknown>) ?? {}) }
          parent[spec.key] = value
          await scope.set(spec.sub, parent)
        }
      }
      const landed = (): boolean => {
        const user = scope.getSnapshot().user as Record<string, unknown> | undefined
        if (def === undefined) {
          const cur = spec.sub === undefined
            ? user?.[spec.key]
            : (user?.[spec.sub] as Record<string, unknown> | undefined)?.[spec.key]
          return cur === undefined
        }
        return jsonEqual(fieldValue(user, spec), def)
      }
      if (!landed()) await new Promise((resolve) => window.setTimeout(resolve, 300))
      if (landed()) {
        flashSaved()
        afterSaved(spec)
      } else {
        setError(t('settings.resetNotApplied'))
      }
    } catch (e) {
      setError(t('settings.resetFailed', { error: e instanceof Error ? e.message : String(e) }))
    }
  }

  if (snap.status === 'loading') {
    return el('div', { className: 'meowmm_set_page' }, el('span', { className: 'meowmm_set_muted' }, t('settings.loading')))
  }
  if (snap.status === 'unavailable') {
    return el('div', { className: 'meowmm_set_page' }, el('span', { className: 'meowmm_set_muted' }, t('settings.unavailable')))
  }

  const renderField = (spec: FieldSpec): any => {
    const raw = fieldValue(snap.value, spec)
    // 「已覆盖」判定：有出厂默认的字段看"当前生效值 ≠ 出厂默认"（patch 基线的非默认值
    // 同样算覆盖，与 reset 写入出厂默认的语义对齐）；无出厂默认的字段（promptLang，
    // 语义=未设置）沿用"user 层有该键即已覆盖"。
    const def = factoryDefaultOf(spec)
    // #132：delegate.model/effort 出厂默认是 ""，宿主 resolveConfig 归一化把空串读成
    // undefined——字面比较恒不等 → 徽标恒「已覆盖」，「恢复默认」写回 "" 又被归一化
    // 吃掉，死循环。resolved 视图缺字段=未设置=出厂默认，raw 缺席时按默认值参与比较。
    const eqRaw = raw === undefined || raw === null ? def : raw
    const overridden = def === undefined ? inUserLayer(snap.user, spec) : !jsonEqual(eqRaw, def)
    const isSuppress = spec.sub === 'dream' && spec.key === 'suppressWindows'
    const editingSuppress = isSuppress && suppressText !== null
    const mirrorText = typeof raw === 'string' ? raw : (spec.type === 'num' && typeof raw === 'number' ? String(raw) : '')
    const draft = drafts[draftKey(spec)]
    let control: any = null
    if (spec.type === 'homeDir') {
      // 全局目录：三预设 radio（旁显实际落点，来自 base 的 homeDirPresets 只读 meta）
      // + 自定义绝对路径。预设落库语义标记（挪 dsh/插件目录不失效），自定义落库路径。
      // 保存后插件自动迁移旧目录内容并热切换（见 home-dir.ts；跨盘复制时旧目录保留，
      // 由日志提示手动删——绝不在代码里删目录）。
      const presets = (snap.base as Record<string, unknown> | undefined)?.homeDirPresets as Record<string, string> | undefined
      // 选中态只认「已保存的值」（raw/user 层）——草稿只管输入框文本，绝不钉住
      // radio（2026-09-25 闪回修复：残留草稿曾把选中态钉死在旧位置）。
      const saved = typeof raw === 'string' && raw !== '' ? raw : 'default'
      const isCustomSaved = saved !== 'default' && saved !== 'dsh-storage' && saved !== 'plugin-root'
      const draftText = typeof draft === 'string' ? draft : undefined
      const radio = (value: string, labelKey: UiKey, realPath?: string) =>
        el('label', { key: value, className: 'meowmm_set_homedir_opt' + (!isCustomSaved && saved === value ? ' meowmm_set_homedir_opt_on' : '') },
          el('span', { className: 'meowmm_set_homedir_row' },
            el('input', {
              type: 'radio',
              name: draftKey(spec),
              checked: !isCustomSaved && saved === value,
              disabled: !snap.writable,
              onChange: () => {
                void apply(spec, value)
              },
            }),
            el('span', { className: 'meowmm_set_homedir_name' }, t(labelKey)),
          ),
          realPath !== undefined
            ? el('span', { className: 'meowmm_set_homedir_path' }, realPath)
            : null,
        )
      control = el('div', { className: 'meowmm_set_homedir' },
        radio('default', 'settings.field.homeDir.preset.default', presets?.default),
        radio('dsh-storage', 'settings.field.homeDir.preset.dshStorage', presets?.['dsh-storage']),
        radio('plugin-root', 'settings.field.homeDir.preset.pluginRoot', presets?.['plugin-root']),
        // 自定义行：radio 只反映「已保存的自定义路径」；输入框常驻，blur 保存
        //（空值不切换）。draft 只影响输入框文本，不碰选中态。
        el('div', { key: 'custom', className: 'meowmm_set_homedir_opt' + (isCustomSaved ? ' meowmm_set_homedir_opt_on' : '') },
          el('span', { className: 'meowmm_set_homedir_row' },
            el('input', {
              type: 'radio',
              name: draftKey(spec),
              checked: isCustomSaved,
              disabled: !snap.writable,
              onChange: () => { /* 自定义经下方输入框 blur 保存；radio 只反映已保存状态 */ },
            }),
            el('span', { className: 'meowmm_set_homedir_name' }, t('settings.field.homeDir.preset.custom')),
          ),
          el('input', {
            key: 'custom-path',
            className: 'meowmm_set_input meowmm_set_homedir_input',
            type: 'text',
            value: draftText !== undefined ? draftText : (isCustomSaved ? saved : ''),
            placeholder: placeholderOf(spec),
            disabled: !snap.writable,
            onClick: (e: any) => e.stopPropagation(),
            onChange: (e: any) => setDrafts((prev) => ({ ...prev, [draftKey(spec)]: e.target.value })),
            onBlur: (e: any) => {
              const next = e.target.value.trim()
              if (next === saved || next === '') {
                clearDraft(spec)
                return
              }
              void apply(spec, next)
            },
          }),
        ),
      )
    } else if (spec.type === 'bool') {
      // checkbox：本地草稿立即反映点击，落库成功后清草稿（mirror 已含新值，无视觉跳变）；
      // 失败由 apply 清草稿回落 + 错误提示（视觉=点了没反应，红字解释）。
      const checked = typeof draft === 'boolean' ? draft : raw === true
      control = el('input', {
        className: 'meowmm_set_check',
        type: 'checkbox',
        checked,
        disabled: !snap.writable,
        onChange: (e: any) => {
          const next = e.target.checked
          // 保存成功后保留 draft（值与新 mirror 一致，渲染稳定）：立即清除会在
          // 宿主镜像确认前回落旧值，造成「保存成功却闪回旧值」的视觉抖动。
          void apply(spec, next)
        },
      })
    } else if (spec.type === 'num') {
      // number：输入写本地草稿（允许中间态），blur 校验+保存；非法/未变则清草稿回退。
      const text = typeof draft === 'string' ? draft : mirrorText
      control = el('input', {
        className: 'meowmm_set_input',
        type: 'number',
        value: text,
        disabled: !snap.writable,
        onChange: (e: any) => setDrafts((prev) => ({ ...prev, [draftKey(spec)]: e.target.value })),
        onBlur: (e: any) => {
          const v = e.target.value
          const num = Number(v)
          if (v.trim() === '' || !Number.isFinite(num) || num === raw) {
            clearDraft(spec)
            return
          }
          // 保存成功后保留 draft：镜像追上前值一致，显示无跳变（同上）
          void apply(spec, num)
        },
      })
    } else if (spec.type === 'catalogModel' && (catalogReady || catalogPending)) {
      // 「反思/梦境换模型」：模型列表来自宿主目录（按 provider 分组），value 用
      // `provider/model`（dsh route 格式）。留空 = 跟随主会话（出厂默认）。
      const selected = typeof draft === 'string' ? draft : mirrorText
      if (!catalogReady) {
        const label = selected === ''
          ? t('settings.delegateModel.loading')
          : `${selected} · ${t('settings.delegateModel.loading')}`
        control = el('select', {
          className: 'meowmm_set_select',
          value: selected,
          disabled: true,
          'aria-label': t(spec.label),
          'data-meow-field': draftKey(spec),
          onChange: () => {},
        }, el('option', { value: selected }, label))
      } else {
        const known = selected === '' || catalogGroups.some((group) => group.options.some((option) => option.value === selected))
        control = el('select', {
          className: 'meowmm_set_select',
          value: selected,
          disabled: !snap.writable,
          'aria-label': t(spec.label),
          'data-meow-field': draftKey(spec),
          onChange: (e: any) => {
            const next = String(e.target.value)
            if (next === mirrorText) {
              clearDraft(spec)
              return
            }
            // 下拉保存即落库（不像文本框等 blur）；草稿先反映所选值，失败由 apply 清回。
            setDrafts((prev) => ({ ...prev, [draftKey(spec)]: next }))
            void apply(spec, next)
          },
        },
          el('option', { value: '' }, t('settings.delegateModel.followMain')),
          ...catalogGroups.map((group) =>
            el('optgroup', { key: `group:${group.id}`, label: group.name },
              ...group.options.map((option) => el('option', { key: option.value, value: option.value }, option.label)))),
          // 已保存值不在目录里（旧版手填的裸模型名 / provider 暂时不可用）：保留显示，
          // 不能让下拉把现值悄悄显示成别的；用户仍可改选任一列表模型或恢复默认。
          !known ? el('option', { value: selected, disabled: true }, t('settings.delegateModel.unavailable', { value: selected })) : null,
        )
      }
    } else if (spec.type === 'catalogEffort' && (catalogReady || catalogPending)) {
      // 「换用模型的思考档位」：剥离（空串，默认）+ inherit + 所选 delegate 模型声明的
      // efforts 动态生成；留空 delegate.model 时用目录 default 模型兜底给候选。
      const selected = typeof draft === 'string' ? draft : mirrorText
      if (!catalogReady) {
        const label = selected === ''
          ? t('settings.delegateEffort.loading')
          : `${selected} · ${t('settings.delegateEffort.loading')}`
        control = el('select', {
          className: 'meowmm_set_select',
          value: selected,
          disabled: true,
          'aria-label': t(spec.label),
          'data-meow-field': draftKey(spec),
          onChange: () => {},
        }, el('option', { value: selected }, label))
      } else {
        const delegateValue = (snap.value?.delegate as Record<string, unknown> | undefined)?.model
        const delegateModel = typeof delegateValue === 'string' ? delegateValue.trim() : ''
        const choices = effortChoicesOf(reasoningForDelegate(catalogValue, delegateModel), selected)
        control = el('select', {
          className: 'meowmm_set_select',
          value: selected,
          disabled: !snap.writable,
          'aria-label': t(spec.label),
          'data-meow-field': draftKey(spec),
          onChange: (e: any) => {
            const next = String(e.target.value)
            if (next === mirrorText) {
              clearDraft(spec)
              return
            }
            setDrafts((prev) => ({ ...prev, [draftKey(spec)]: next }))
            void apply(spec, next)
          },
        }, ...choices.map((choice) =>
          el('option', { key: `effort:${choice.value}`, value: choice.value, disabled: choice.disabled === true }, choice.label)))
      }
    } else if (isSuppress) {
      const text = editingSuppress ? suppressText! : serializeSuppressWindows(raw as Array<{ start: string; end: string }> | undefined)
      const parsed = parseSuppressWindows(text)
      control = el('input', {
        className: 'meowmm_set_input meowmm_set_input_time' + (editingSuppress && parsed.error ? ' meowmm_set_input_err' : ''),
        value: text,
        disabled: !snap.writable,
        placeholder: "09:00-12:00, 14:00-18:00",
        onChange: (e: any) => setSuppressText(e.target.value),
        onBlur: () => {
          if (!editingSuppress) return
          const res = parseSuppressWindows(suppressText!)
          setSuppressText(null)
          if (res.error !== undefined || res.value === undefined) return
          void apply(spec, res.value)
        },
      })
    } else {
      // text：输入写本地草稿，blur 时与 mirror 值比对（变了才落库）。
      const text = typeof draft === 'string' ? draft : mirrorText
      control = el('input', {
        className: 'meowmm_set_input',
        type: 'text',
        value: text,
        placeholder: placeholderOf(spec),
        disabled: !snap.writable,
        onChange: (e: any) => setDrafts((prev) => ({ ...prev, [draftKey(spec)]: e.target.value })),
        onBlur: (e: any) => {
          const next = e.target.value
          if (next === mirrorText) {
            clearDraft(spec)
            return
          }
          // 保存成功后保留 draft：镜像追上前值一致，显示无跳变（同上）
          void apply(spec, next)
        },
      })
    }
    if (spec.type === 'homeDir') {
      // 整行铺满布局（用户拍板 2026-09-25）：标题+说明独占一行自然排布，radio 组
      // 另起一行——左右两列会把长说明挤成窄条竖排。
      return el(
        'div',
        { key: spec.key, className: 'meowmm_set_homedir_block' },
        el(
          'div',
          { className: 'meowmm_set_rowtext' },
          el(
            'span',
            { className: 'meowmm_set_label meowmm_set_labelrow' },
            t(spec.label),
            el('span', { className: `meowmm_set_badge ${overridden ? 'meowmm_set_badge_override' : 'meowmm_set_badge_prefill'}` }, t(overridden ? 'settings.badge.override' : 'settings.badge.default')),
            overridden && snap.writable ? el('button', { className: 'meowmm_set_reset', onClick: () => { clearDraft(spec); setSuppressText(null); void reset(spec) } }, t('settings.reset')) : null,
          ),
          spec.hint !== undefined ? el('span', { className: 'meowmm_set_hint' }, t(spec.hint)) : null,
        ),
        control,
      )
    }
    return el(
      'div',
      { key: spec.key, className: 'meowmm_set_row' },
      el(
        'div',
        { className: 'meowmm_set_rowtext' },
        el('span', { className: 'meowmm_set_label' }, t(spec.label)),
        spec.hint !== undefined ? el('span', { className: 'meowmm_set_hint' }, t(spec.hint)) : null,
        editingSuppress && parseSuppressWindows(suppressText!).error !== undefined
          ? el('span', { className: 'meowmm_set_err' }, parseSuppressWindows(suppressText!).error)
          : null,
      ),
      el(
        'div',
        { className: 'meowmm_set_ctrl' },
        control,
        el('span', { className: `meowmm_set_badge ${overridden ? 'meowmm_set_badge_override' : 'meowmm_set_badge_prefill'}` }, t(overridden ? 'settings.badge.override' : 'settings.badge.default')),
        overridden && snap.writable ? el('button', { className: 'meowmm_set_reset', onClick: () => { clearDraft(spec); setSuppressText(null); void reset(spec) } }, t('settings.reset')) : null,
      ),
    )
  }

  return el(
    'div',
    { className: 'meowmm_set_page' },
    el('h2', { className: 'meowmm_set_title' }, t('settings.title')),
    el(
      'a',
      { className: 'meowmm_set_starlink', href: REPO_URL, target: '_blank', rel: 'noopener noreferrer' },
      t('settings.starLink'),
    ),
    el('p', { className: 'meowmm_set_subtitle' }, t('settings.summary')),
    // 只读镜像横幅（用户实证 2026-09-25）：dsh 0.1.7 非 loopback 连接下 configForms
    // persistence='memory'——所有写入在客户端本地丢弃、根本不达宿主（describe 却仍
    // 报 writable=true）。以 snap.mode 为准提前亮牌，不再让用户点了才收到误导报错。
    snap.mode === 'memory' ? el('div', { className: 'meowmm_set_mirrornote' }, t('settings.mirrorReadonly')) : null,
    !snap.writable ? el('span', { className: 'meowmm_set_muted' }, t('settings.readonly')) : null,
    savedAt > 0 ? el('span', { className: 'meowmm_set_saved' }, t('settings.saved')) : null,
    error !== null ? el('div', { className: 'meowmm_set_err' }, error) : null,
    ...FIELDS.map((group) =>
      el(
        'div',
        { key: group.title, className: 'meowmm_set_card' },
        el('div', { className: 'meowmm_set_group' }, t(group.title)),
        ...group.fields.map(renderField),
      ),
    ),
  )
}

// ── 导航图标 ────────────────────────────────────────────────────────────────

/**
 * 设置页导航图标（宿主提供 settings.section.icon slot 时生效）：
 * 与官方 outline 图标同款规格——16×16 画布、1.3 描边、currentColor 随主题、
 * 非缩放描边——画一只眯眼猫猫脸（宿主自带图标集里没有猫，也没有大脑）。
 * 组件的 label 选项不被外壳显示，所以不传；active 由外壳传入，本图标不区分选中态
 * （与外壳自带的齿轮等图标一致）。
 */
export function MeowSettingsIcon(props: { size?: number; active?: boolean }): any {
  const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
  const stroke = { vectorEffect: 'non-scaling-stroke' }
  return el(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    // 头部轮廓 + 两只耳朵
    el('path', {
      ...stroke,
      d: 'M8 13.45C5.08 13.45 2.9 11.7 2.9 9.05C2.9 8.15 3.18 7.35 3.65 6.7L3.18 3.1C3.13 2.76 3.51 2.55 3.79 2.75L6.47 4.68C6.96 4.55 7.47 4.48 8 4.48C8.53 4.48 9.04 4.55 9.53 4.68L12.21 2.75C12.49 2.55 12.87 2.76 12.82 3.1L12.35 6.7C12.82 7.35 13.1 8.15 13.1 9.05C13.1 11.7 10.92 13.45 8 13.45Z',
    }),
    // 眯眼（弯弧）
    el('path', {
      ...stroke,
      d: 'M5 8.1C5.35 7.65 5.85 7.65 6.2 8.1M9.8 8.1C10.15 7.65 10.65 7.65 11 8.1',
    }),
    // 三角鼻
    el('path', {
      ...stroke,
      d: 'M7.45 9.2H8.55L8 10.05Z',
      fill: 'currentColor',
    }),
    // 嘴（人字形）
    el('path', {
      ...stroke,
      d: 'M8 10.05V10.45M8 10.45C7.7 10.8 7.35 10.85 7.05 10.75M8 10.45C8.3 10.8 8.65 10.85 8.95 10.75',
    }),
  )
}

/**
 * 设置页包装：订阅宿主模型目录（modelDirectories 服务）并把快照传给
 * MemorySettingsSection。没有该服务的旧宿主保持 unavailable → 原文本框手填。
 * 订阅时 source 才开始模型目录晚到的有界轮询（没人打开设置页不空转）。
 */
function ModelCatalogSettingsSection(props: { scope: any; modelCatalog?: ModelCatalogSource }): any {
  const source = props.modelCatalog
  const subscribe = React.useCallback(
    (cb: () => void) => (source === undefined ? () => {} : source.subscribe(cb)),
    [source],
  )
  const getSnapshot = React.useCallback(
    () => (source === undefined ? UNAVAILABLE_MODEL_CATALOG : source.getSnapshot()),
    [source],
  )
  const modelCatalog = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return el(MemorySettingsSection, { scope: props.scope, modelCatalog })
}

// ── 挂载 ────────────────────────────────────────────────────────────────────

/** 可选服务软取：cordis 对未声明服务的属性访问直接抛 rejectGuard（可选链防不住），
 *  ctx.get 不抛（缺服务返回 undefined）；无 ctx.get 的环境（含测试 mock）退回
 *  属性读取并用 try/catch 兜住。 */
function softService(ctx: any, name: string): any {
  if (typeof ctx?.get === 'function') return ctx.get(name)
  try { return ctx?.[name] } catch { return undefined }
}

/** 挂载时的客户端 ctx（供写入失败探针直调 remote.settings；见 probeMutationRejection）。 */
let probeCtx: any = null

/**
 * 写入被拒后的探针（0.1.7 configForms 腿把服务端错误 envelope 整个吞掉只回 false，
 * 拒因原文外界永远看不到——2026-09-25 排查实证）。用 describe 取最新 revision 后
 * 以同 ops 直发一次 mutate，把服务端 envelope 原样打到 console：
 * - ok=true  → 之前拒因=revision 围栏（换新 revision 即过）
 * - ok=false → envelope.error 即真拒因（volatile/entry/…）
 * 只在 host 模式写入失败时发一次，零副作用（成功的那次本身就是用户想要的写入）。
 */
export async function probeMutationRejection(field: string, value: unknown): Promise<void> {
  try {
    // cordis rejectGuard：未声明服务的属性访问（ctx.remote）直接抛 "without inject"，
    // 必须经 ctx.get 软取（softService，get 不抛）——femo 插件同款坑（2026-09-25 复验）。
    const remote = softService(probeCtx, 'remote')?.settings
    if (typeof remote?.describe !== 'function' || typeof remote?.mutate !== 'function') {
      console.info('[meow-memory] probe: remote.settings unavailable', {
        hasCtx: probeCtx !== null,
        hasGet: typeof probeCtx?.get === 'function',
      })
      return
    }
    const describe = await remote.describe()
    // typert 信封形状：{ok, value:{namespaces,...}}（configForms 同款读法 response.value）——
    // 直读 .namespaces 恒 undefined=假阴性（2026-09-25 首版探针的坑）。
    const view = (describe as any)?.ok === true ? (describe as any).value : describe
    const ns = view?.namespaces?.find((row: any) => row?.ns === 'meow-memory')
    console.info('[meow-memory] probe describe:', JSON.stringify({
      ok: (describe as any)?.ok,
      nsListed: ns !== undefined,
      all: view?.namespaces?.map((row: any) => row?.ns),
      revision: ns?.revision,
      writable: view?.writable,
    }))
    if (ns === undefined) return
    const response = await remote.mutate('meow-memory', [{ op: 'set', path: [field], value }], ns.revision)
    console.info('[meow-memory] probe mutate envelope:', JSON.stringify(response))
    const err = (response as any)?.error as any
    if (err) {
      // typert 信封的 message/cause 常是非枚举属性，JSON.stringify 不显——必须显式读
      console.info('[meow-memory] probe mutate error fields:', JSON.stringify({
        code: err.code,
        message: err.message ?? null,
        details: err.details ?? null,
        causeMessage: err.cause instanceof Error ? err.cause.message : err.cause?.message ?? err.cause ?? null,
      }))
    }
    if ((response as any)?.ok !== true) {
      // 二分实验：mutate（逐字段 op+路径白名单）失败 → 换 update（整体 patch 合并，
      // 跳过路径校验）。若 update ok=true → 拒因锁死在 mutate 专属段，且写入已补上；
      // 若 update 仍拒 → 拒因在公共准入段（entry/schema/edit），拿 update envelope 对比。
      const upd = await remote.update('meow-memory', { [field]: value }, ns.revision)
      console.info('[meow-memory] probe update envelope:', JSON.stringify(upd))
      const uerr = (upd as any)?.error as any
      if (uerr) {
        console.info('[meow-memory] probe update error fields:', JSON.stringify({
          code: uerr.code,
          message: uerr.message ?? null,
          causeMessage: uerr.cause instanceof Error ? uerr.cause.message : uerr.cause?.message ?? null,
        }))
      }
    }
  } catch (e) {
    console.info('[meow-memory] probe threw:', e instanceof Error ? e.message : String(e))
  }
}

/** 注入设置页 CSS（幂等：同名 data-plugin-css 只挂一份）。 */
function injectSettingsCss(): void {
  if (typeof document === 'undefined') return
  // upsert 而非按 id 跳过：client bundle 热更新后旧标签若常驻（页面没整刷），
  // 按 id 幂等会让新样式永远进不了样式表、新控件裸奔（2026-09-25 实证踩坑）。
  // 每次挂载都重写 textContent，样式恒与当前 bundle 同步。
  let tag = document.querySelector(`style[data-plugin-css="${CSS_ID}"]`) as HTMLStyleElement | null
  if (tag === null) {
    tag = document.createElement('style')
    tag.dataset.plugin = 'meow-memory-settings'
    tag.dataset.pluginCss = CSS_ID
    document.head.appendChild(tag)
  }
  tag.textContent = CSS
}

/** 轮询参数（测试可注入短周期；生产默认 400ms × 75 ≈ 30s 后放弃并留日志）。 */
export interface SettingsPageMountOptions {
  pollMs?: number
  maxPollAttempts?: number
}

/**
 * 挂设置页（双版本两条腿，settings.section 注册形状两版共用）。
 *
 * - 0.1.6 腿：settingsScope 服务存在 → bind({namespace}) 得 scope（原链路不变）。
 * - 0.1.7 腿：settingsScope 缺席 → configForms.get(entryId) 取共享表单直接当
 *   scope（接口同构：getSnapshot 的 status/value/base/user/writable/mode、
 *   subscribe、单层键 set/unset；被拒写入静默 recover 重载镜像——成功与否照旧
 *   回读 user 层判定）。共享表单由 configForms 提供方持有并随其卸载，这里**不
 *   dispose**：dispose 后 forms 表仍缓存该实例，热重载再 get 会拿到死表单。
 *
 * 时序说明：configForms 不进 inject 清单（0.1.6 没有该服务，写进清单会让整个
 * 插件 pending），而客户端组合顺序不保证提供方先起——短轮询等它就绪再挂页；
 * 等不到（异常宿主）只留一行日志，不影响插件其余功能。
 */
export function applySettingsPage(ctx: any, opts?: SettingsPageMountOptions): () => void {
  probeCtx = ctx // 写入失败探针用（见 probeMutationRejection）
  const pollMs = opts?.pollMs ?? 400
  const maxPollAttempts = opts?.maxPollAttempts ?? 75

  // 顶级分区（与「通用」「模型」「插件」平级）：list slot 契约 = id + order + label。
  // label 是「注册者本地化」的文案：外壳不订阅 locale 状态，注册者要在语言切换时
  // 用新文案重注册（官方契约原话），所以这里保存注册 disposer，语言一变就重注册。
  const mountWithScope = (scope: any): () => void => {
    injectSettingsCss()
    // 模型目录服务不进 inject（旧宿主没有它，写进去会让整个插件 pending）：
    // 创建 source 时软取，拿不到就等设置页真正打开时再短轮询，过期保持 unavailable。
    const modelCatalog = createModelCatalogSource(ctx)
    let disposeEntry: (() => void) | null = null
    // #86-①：外壳 ui-settings 挂载前，sidebar.settings 的 children 表还没声明
    // settings.section——onUiLocaleChange 订阅即同步回调一次，那时注册必抛
    // （"slot settings.section is not declared"），每次加载刷一条 error。以 inject
    // 回调作就绪信号：外壳真正渲染该 slot 时才会调用，此前的语言回调一律跳过
    // （真渲染会用当前语言注册，不丢文案）；就绪后的注册失败降级 info（slot 拆除
    // 期间的竞态不该以 error 面目示人），dispose 后置空避免失败路径残留旧 disposer。
    let slotReady = false
    const registerSection = (): void => {
      try {
        disposeEntry?.()
      } catch {
        /* 旧条目已在卸载：继续注册新条目 */
      }
      disposeEntry = null
      try {
        disposeEntry = ctx.slots.register(
          {
            name: 'settings.section',
            id: SETTINGS_NS,
            order: 35,
            label: () => t('settings.title'),
            inject: (): unknown => ({ scope, modelCatalog }),
          },
          ModelCatalogSettingsSection,
        )
      } catch (error) {
        console.info('[meow-memory] settings.section 尚未声明，跳过本次注册（插槽就绪后由 inject 回调补挂）：',
          error instanceof Error ? error.message : String(error))
      }
    }
    const disposeInjection = ctx.slots.inject('settings.section', () => {
      slotReady = true
      registerSection()
    })
    // 导航图标：宿主提供 settings.section.icon（新版外壳）时，与 settings.section 同 id
    // 即替换外壳默认齿轮。旧宿主没有该 slot——inject 只是挂起等待声明，不抛错、
    // 不刷日志，外壳照旧画默认图标。图标注册失败也不影响设置页本体。
    let disposeIconInjection: (() => void) | null = null
    try {
      disposeIconInjection = ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register(
          {
            name: 'settings.section.icon',
            id: SETTINGS_NS,
          },
          MeowSettingsIcon,
        ))
    } catch (error) {
      console.info('[meow-memory] settings.section.icon 注册失败（外壳使用默认图标）：',
        error instanceof Error ? error.message : String(error))
    }
    const unsubscribeLocale = onUiLocaleChange(() => {
      if (!slotReady) return
      registerSection()
    })
    return () => {
      unsubscribeLocale()
      try {
        disposeIconInjection?.()
      } catch {
        /* 清理失败不阻塞 */
      }
      try {
        disposeInjection()
      } catch {
        /* 清理失败不阻塞 */
      }
      try {
        disposeEntry?.()
      } catch {
        /* 清理失败不阻塞 */
      }
      modelCatalog.dispose()
    }
  }

  // ── 0.1.6 腿：settingsScope 在，原样走旧链路 ──────────────────────────────
  const settingsScope = softService(ctx, 'settingsScope')
  if (settingsScope !== undefined) return mountWithScope(settingsScope.bind({ namespace: SETTINGS_NS }))

  // ── 0.1.7 腿：settingsScope 被移除，等 configForms 提供方就绪 ─────────────
  let mountDisposer: (() => void) | null = null
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let attempts = 0
  const stopPoll = (): void => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
  }
  const attach = (): void => {
    if (mountDisposer !== null) return
    const configForms = softService(ctx, 'configForms')
    if (configForms === undefined || typeof configForms.get !== 'function') return
    mountDisposer = mountWithScope(configForms.get(SETTINGS_NS))
    stopPoll()
  }
  attach()
  if (mountDisposer === null) {
    pollTimer = setInterval(() => {
      attach()
      attempts += 1
      if (mountDisposer === null && attempts >= maxPollAttempts) {
        stopPoll()
        console.info('[meow-memory] configForms 服务未就绪（0.1.7 设置页未注册；插件其余功能不受影响）')
      }
    }, pollMs)
  }
  return () => {
    stopPoll()
    if (mountDisposer !== null) {
      try {
        mountDisposer()
      } catch {
        /* 清理失败不阻塞 */
      }
      mountDisposer = null
    }
  }
}
