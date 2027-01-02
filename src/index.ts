/**
 * meow-memory v2 — 喵版跨会话记忆插件（host 端）。
 *
 * 设计（2026-08-15 与用户拍板）：
 * - SQLite 结构化存储（node:sqlite，宿主同款），每 level 一表：
 *   soul / user / project / fact / lesson / topic / rules；id=时间前缀（排序=创建顺序）。
 * - 注入：会话开头 soul/user 全量 + 记忆导引（project/topic 标题列表，正文自取）
 *   + 第一条用户消息关键词命中 fact/lesson 短条目；无每轮注入。
 * - 去重：.dsh-meow/sessions/<sessionId>.json 记录本会话注入过的 memory id。
 * - 工具：memory_remember / memory_search / memory_read / memory_update
 *   + memory_dream（手动整理本窗口）。
 * - 反思：干过活的 turn 结束后引导模型记忆——【一】新记忆（project 列表/纠正/偏好）、
 *   【二】更新判断（含关键词不准反推）、【三】通用要求（subcategory/关键词 8-13/importance）；
 *   topic 归 dream 轮处理（用户拍板 2026-08-19）。
 * - dream：按窗口空闲整理（用户拍板 2026-08-19：空闲 ≥3h 即允许，替代原夜间窗口；
 *   北京时间峰时 09:00–12:00 / 14:00–18:00 及前 15 分钟抑制不触发）——每个窗口由
 *   自己的主 agent 整理自己建立/提取过的记忆，分轮处理（原子记忆 project/fact/lesson
 *   → topic 记忆 → 项目总结，2026-08-22 加第三轮），project 小标题分段；
 *   复查过的条目打「上次确认」（last_verified_at），updated_at 只随内容改写前进；串行；旧窗口不碰。
 * - 迁移：首次打开库时把旧 PROJECT.md 导入 SQLite，文件改名 .imported 留底。
 */

import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { backupMemoryDb, closeAllDbs, DB_IDLE_TTL_MS, getDb, memoryDbPath, sweepIdleDbs, withTempDb } from './db.js'
import { parseModelSpec, REFLECT_DELEGATE_MARKER, REFLECT_DONE_DELEGATE_MARKER, DREAM_DELEGATE_MARKER, type AgentOptionsSpec } from './delegate.js'
import { CONFIG_DEFAULTS } from './defaults.js'
import { activeHomeDir, homeDirPresets, resolveHomeDir, switchHomeDir } from './home-dir.js'
import { purgeInheritedMemoryTasks } from './inherited-tasks.js'
import { ensureV0SessionsMigrated } from './migrate-v0.js'

import {
  abortDream,
  advanceDream,
  DEFAULT_RULES_REVIEW_DAYS,
  DREAM_LEASE_MS,
  DREAM_MARKER,
  dreamCommandDefinition,
  dreamTool,
  disposeDreamHeartbeats,
  handleMemoryTurnFailure,
  sealDreamForHostRejection,
  getLiveAgent,
  noteActivity,
  registerLiveAgent,
  scheduleDream,
  sendMemoryTurn,
  shortSessionId,
  type DreamConfig,
} from './dream.js'
import { buildHitInjection, buildInjection, buildReinjection, clearReinjectPending, isReinjectPending, markAccessed, markMaskedReflectTurn, markReinjectPending, markSearched, readMaskedReflectTurns, readProjectQueried, readSeen, readInjected, releaseSeen } from './inject.js'
import { migrateLegacy } from './migrate.js'
import { buildReflectMessage, consecutiveToolSteps, PLUGIN_SOURCE, REFLECT_MARKER, scanTurn } from './reflect.js'
import { isReflectMaskEvent, maskReflectTurn, maskedReflectTurnsOf } from './reflect-mask.js'
import { isMeowSource, isMeowTaskMessage } from './source.js'
import { registerMemoryTools, setMemoryToolGate } from './tools.js'
import { authGateLazy } from './auth-gate.js'
import { resolveSlotText, setPromptLang } from './prompt-loader.js'
import {
  enableWorkspaceTrust,
  hasExternalNoticeShown,
  isTrustedWorkspace,
  isUntrustedMemoryWorkspace,
  markExternalNoticeShown,
  normalizeWorkspacePath,
  seedTrustedWorkspaces,
  trustGateEnabled,
  trustWorkspace,
} from './trust.js'

/** 首次欢迎引导的 seen 记账 id（accessed 通道，非真实记忆 id；releaseSeen 不清除）。 */
const WELCOME_GUIDE_SEEN_ID = '__welcomeGuide__'
/** 首建提示的 accessed 哨兵（issue #37 增量①；per-session 至多一次）。 */
const FIRST_CREATE_NOTICE_SEEN_ID = '__firstCreateNotice__'
import { collectDreamStates, collectMemoryScopes, headerOf, DreamStateBroadcast, invalidateDreamSnapshot, invalidateScopeSnapshot, type PersistedSessionLike } from './dream-signal.js'

export const name = 'meow-memory'
export const inject = ['tools']

/** 记忆来源机器元数据，供前端与下游消费，解耦于自然语言文本。 */
export interface MemorySourceMeta {
  kind: 'initial' | 'hit' | 'reinjection' | 'welcome'
  ids?: string[]
}

/** v0 会话格式兼容：MemorySourceMeta 编码为 sections 的保留节 __meta__。 */
const META_SECTION_NAME = '__meta__'

function encodeMetaSection(meta: MemorySourceMeta): { name: string; text: string } {
  return { name: META_SECTION_NAME, text: JSON.stringify(meta) }
}

/** 把动态记忆作为独立上下文消息交给模型，不改写人类 user 消息。 */
function createMemorySnapshotMessage(text: string, meta: MemorySourceMeta): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      ...PLUGIN_SOURCE,
      form: 'snapshot',
      sections: [encodeMetaSection(meta), { name: '长期记忆', text }],
    },
  })
}

/** 构造独立的插件通知消息（如首次语言引导），不改写人类 user 消息。
 *  notice form 按 dsh-llm ContextFormed 契约带 summary（折叠行一行摘要，≤120 字符）；
 *  不复用 source.memory 顶层字段（v0.24- 遗留形态，新消息只用 ContextFormed 声明的键），
 *  welcome 类一次性通知的元数据本就无消费者。 */
function createMemoryNoticeMessage(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      ...PLUGIN_SOURCE,
      form: 'notice',
      summary: boundContextSummary(text.replace(/\s+/g, ' ').trim()),
    },
  })
}

/**
 * 记忆系统静态手册 —— 挂进 system prompt（order 130 = 工具指南区间末尾，
 * 紧随各 tool:* 说明（100–116）之后，与工具说明列在一起）。
 * 文本恒定、不随会话变化 → 前缀稳定，KV 缓存友好；动态记忆内容（soul/user/
 * 导引/命中）仍走首条消息注入。文案与 tools.ts 的工具 schema 保持一致。
 */
/** system prompt 手册（文案外置 v0.19.0）：prompts/zh/system-guide.md，运行时读取——
 *  改 md 文件下一次 apply / 热重载后生效，无需改代码。文本恒定、不随会话变化 →
 *  前缀稳定，KV 缓存友好；动态记忆内容（soul/user/导引/命中）仍走首条消息注入。
 *  文案与 tools.md 的工具 schema 保持一致。
 */
export function getMemoryGuide(): string {
  return resolveSlotText('system-guide')
}

// ── 性能诊断（perf.log，全局目录 activeHomeDir()；卡死时查数据） ─────────────
// 模块级计数器：模块只初始化一次；apply 每次执行 +1——若日志里 apply 编号异常
// 跳跃/重复，说明 apply 被多次调用（handler 叠加）。事件计数看事件吞吐。
let applyCount = 0
let evtCount = 0
let perfBoot = Date.now()
let lastPerfLog = Date.now()
function perf(msg: string): void {
  try {
    const file = join(activeHomeDir(), 'perf.log') // 动态取：全局目录热切换后下一笔即落新目录
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `[${new Date().toISOString()}] ${msg}\n`)
  } catch {
    /* 日志失败不阻塞 */
  }
}
/** 事件吞吐统计：每 5 秒落一条（同步追加，不阻塞）。 */
function perfEvent(): void {
  evtCount++
  const now = Date.now()
  if (now - lastPerfLog >= 5000) {
    const elapsed = (now - perfBoot) / 1000
    perf(`evt total=${evtCount} elapsed=${elapsed.toFixed(1)}s rate=${(evtCount / Math.max(elapsed, 0.001)).toFixed(1)}/s`)
    lastPerfLog = now
  }
}

// ── 主目录日志清扫（48h 保留 + perf.log 大小轮转；用户拍板 2026-09-24） ──────
// 白名单精确点名，绝不 glob 目录——~/.dsh-meow 下还住着 window-index.json、
// migrate-v0-state.json(.bak)、prompts/ 等非日志住户。判定用文件 mtime（append
// 天然维护，恒等于最后一行的时刻，零解析）；双实例共享本目录时，活跃实例持续
// 刷新 mtime，天然防误删活日志。单文件失败（占用/权限）静默跳过，下次启动再试。
const LOG_RETENTION_MS = 48 * 60 * 60 * 1000
const PERF_LOG_ROTATE_BYTES = 5 * 1024 * 1024
const HOME_LOGS = ['perf.log', 'perf.log.old', 'settings-register-error.log', 'apply-error.log']

/** 启动清扫：白名单日志距上次写入超 48h 的删除；perf.log 超 5MB 轮转成 .old
 *  （覆盖上一代，历史保一代）。只在 apply（启动/热重载）时跑——废弃日志只有
 *  进程都停了才会变老，下次启动清扫即完备；disabled 时不跑。dir/now 参数化供
 *  测试隔离（测试绝不触真实全局目录）。返回值交调用方落 perf，自身零副作用日志。 */
export function sweepHomeLogs(dir = activeHomeDir(), now = Date.now()): { swept: string[]; rotated: boolean } {
  const swept: string[] = []
  const cutoff = now - LOG_RETENTION_MS
  for (const name of HOME_LOGS) {
    if (!name.endsWith('.log')) continue // 防御断言：名单误配也只可能是 .log
    try {
      const file = join(dir, name)
      if (statSync(file).mtimeMs < cutoff) {
        unlinkSync(file)
        swept.push(name)
      }
    } catch {
      /* 不存在/占用/权限：跳过 */
    }
  }
  let rotated = false
  try {
    const cur = join(dir, 'perf.log')
    if (statSync(cur).size > PERF_LOG_ROTATE_BYTES) {
      renameSync(cur, join(dir, 'perf.log.old')) // 覆盖上一代（MOVEFILE_REPLACE_EXISTING）
      rotated = true
    }
  } catch {
    /* 不存在（刚被 48h 清掉）/被另一实例占用：跳过，下次启动再轮转 */
  }
  return { swept, rotated }
}

/** homeDirPresets 的启动期快照（模块加载时取一次；异常回空表——meta 缺席只损失
 *  设置页 radio 旁的预设路径显示，绝不弄崩插件加载）。 */
function homeDirPresetsDefault(): Record<string, string> {
  try {
    return homeDirPresets()
  } catch {
    return {}
  }
}

const config = z.object({
  /** 总开关：false 时注入、反思、工具全部停用。 */
  enabled: z.boolean().default(true),
  /** 记忆目录（相对工作区）。 */
  projectDir: z.string().default('.dsh-meow'),
  /** 全局目录（实例级数据家：日志/window-index/prompts 覆盖层/migrate 状态）。
   *  'default'=平台用户主目录 | 'dsh-storage'=<DSH home>/storages/meow-memory |
   *  'plugin-root'=<插件根>/storage | 绝对路径=自定义。''/缺省=默认。
   *  变更即自动迁移旧目录内容（同盘移动/跨盘复制，旧目录绝不自动删）。 */
  homeDir: z.string().required(false),
  /** homeDirPresets（只读 meta，非配置）：三个全局目录预设的实际落点，设置页
   *  radio 旁显示。0.1.7 的 base 视图 = 宿主 resolveConfig(inherited) 后按 schema
   *  键投影——不在 schema 声明的键宿主永远剥掉，cordis.patch.yml 通道也走不通
   * （patch config 会撞设置写入的全等比对死锁，2026-09-25 实证），所以只能住进
   *  schema 默认值，由官方深填机带进 base/value 两视图。默认值在 schema 构建时
   *  取一次：预设落点因机器/安装位置而异、进程内不变（热切换只改 active，不改
   *  预设定义）。不进 CONFIG_DEFAULTS——「恢复默认」绝不能把它当字段写进 user 层；
   *  它也不是设置页 FieldSpec，页面与 resolveConfig 都不读它。 */
  homeDirPresets: z.dict(z.string()).default(homeDirPresetsDefault()),
  /** 关键词命中条数上限（fact/lesson/rules/topic 短条目，每条用户消息命中注入）。 */
  hitTopK: z.number().min(0).max(10).default(2),
  /** #122：命中链路停用词扩展——内置中文功能词表之外，用户可追加领域流程词
   *  （如「拍板」「测试」这类高频但无检索意义的词）。仅作用于命中注入链路，
   *  memory_search/find_similar 检索不受影响。 */
  hitStopwords: z.array(z.string().min(1)).max(200).default([]),
  /** 导引标题截断长度。 */
  titleMax: z.number().min(10).max(200).default(40),
  /** 首轮画像条数上限（soul+user 合并池按 importance 降序、同重要性按更新时间新→旧
   *  截 top N；0=全量默认，现状不变）。只作用于画像层：rules 区不受影响（已有
   *  全局+importance≥2 双门槛）。被截条目仍可用 memory_search 显式 level 检索。 */
  profileMax: z.number().min(0).max(500).default(0),
  /** 是否在 ReAct 任务结束后自动注入反思。 */
  reflect: z.boolean().default(true),
  /** v0.40.0：反思轮结束后是否把整轮内容从模型可见上下文里遮掉（只留简短说明 +
   *  memory_remember/memory_update 调用 JSON），省 token。默认开；关闭 = 旧行为。 */
  maskReflect: z.boolean().default(true),
  /** 单任务内连续工具 step 达到该值才在结束时触发反思（用户拍板：react ≥7 轮）。
   *  #149：上限 50 → 500。现场开发环境一个 turn 动辄上百次工具调用，50 顶格时仍有
   *  三成多的 turn 会触发反思；只放宽可配范围，默认值 7 不变。 */
  reflectTurns: z.number().min(1).max(500).default(7),
  /** #127：上下文压缩（compaction）落地后是否重新注入长期记忆块。默认开；关闭 = 压缩
   *  后不再补注入——第三方高频压缩插件（少量多次切刀，每刀都触发一次全量重注入）的
   *  止损旋钮。代价：官方大压缩把已注入记忆块压掉后也不会再补（#113 的反面），设置页
   *  hint 已写明。 */
  reinject: z.boolean().default(true),
  /** 首次打开库时自动迁移旧 PROJECT.md。 */
  autoMigrate: z.boolean().default(true),
  /** prompt 语言（prompts/<lang>/ 语言包目录名）：决定注入/反思/dream 文案、工具
   *  描述与 BM25 分词的语言。**首次使用建议显式配置**——记忆条目语言必须与 BM25
   *  关键词语言一致，否则检索匹配率崩（详见 README）。zh=内置默认；en 等社区语言包
   *  放 lib/prompts/（随包）或 homedir/.dsh-meow/prompts/（实例覆盖，可只覆盖部分槽位）。
   *  不设置（undefined）：运行时按 zh 跑，且插件生效后的第一条真实用户消息会注入
   *  「首次设置」引导任务（AI 判断用户语言并完成配置，每会话至多提醒一次）。 */
  promptLang: z.string().required(false),
  /** 空闲整理（dream）。 */
  dream: z
    .object({
      enabled: z.boolean().default(true),
      /** 窗口空闲多少分钟后允许 dream（用户拍板 2026-08-19：3 小时）。 */
      idleMinutes: z.number().min(1).default(180),
      /** #170：全局空闲门（默认关）——开着时除候选窗口自己和正在 dream 的窗口外，所有
       *  窗口都得空闲满 idleMinutes 才放行自动 dream。扫描链消费，热生效；必须在 schema
       *  里声明（没声明的键会被宿主设置视图剥掉，#142/#153 同款坑）。 */
      requireAllIdle: z.boolean().default(false),
      /** 抑制时段（目标时区，"HH:MM" 起止）：这些时段内不触发 dream。 */
      suppressWindows: z
        .array(z.object({ start: z.string(), end: z.string() }))
        .default([{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]),
      /** 每个抑制时段开始前追加的不触发分钟数（峰时前 15 分钟也不触发）。 */
      suppressLeadMinutes: z.number().min(0).max(120).default(15),
      checkMinutes: z.number().min(1).default(15),
      // 用户系统是美区时间（隐私设置），抑制时段按中国时区计算
      timeZone: z.string().default('Asia/Shanghai'),
      /** rules 防 churn（测评 2026-08-25）：内容超该天数没改过的稳定准则不进 dream 第 1 轮清单；0=不过滤。 */
      rulesReviewDays: z.number().min(0).default(DEFAULT_RULES_REVIEW_DAYS),
      /** #153：会话列表的月牙图标是否全显示（关=只在整理进行时显示呼吸灯，已整理 /
       *  已跳过不画）。纯客户端呈现，保存即生效；必须在这里声明——宿主按 schema 键
       *  投影设置视图，没声明的键会被剥掉（#142 同款坑）。 */
      showIcons: z.boolean().default(true),
    })
    .default({}),
  /** 记忆停用工作区名单（#28）：cwd 精确匹配（路径归一：斜杠统一 + 去尾斜杠 + 大小写
   *  不敏感）。命中的工作区完全停用记忆（读/整理/写全拒，含手动 /dream）——一次性
   *  任务的工作区不污染记忆库。 */
  disabledWorkspaces: z.array(z.string()).default([]),
  /** 记忆库自动备份（#37，默认关）：每次 dream 收尾把 memory.db 快照轮转到
   *  memory.db.bak（VACUUM INTO 一致性备份，mtime 判增量）。注册期消费，改动需重载。 */
  backup: z
    .object({
      enabled: z.boolean().default(false),
    })
    .default({}),
  /** 隐私倾向（默认关=记忆如实记录）：开启后在 memory_remember / memory_update 的
   *  工具描述中追加红线句，要求模型不记录密钥/Token 等敏感信息原文。prompt 级约束
   *  （模型可能不听、认不出的凭据形态照样漏），不是写入闸门——取舍由设置页 hint 向
   *  用户说明。注册期消费，改动需重载。 */
  privacy: z
    .object({
      enabled: z.boolean().default(false),
    })
    .default({}),
  /** 整理任务的模型（可选换模型）。反思/梦境永远在主窗口执行（steer）——配置了
   *  model 时仅在这两类轮的请求上经 agent/request waterfall 覆盖 provider/model，
   *  轮次结束自动换回主模型；不再提供"独立执行"开关（v0.24 移除）。 */
  delegate: z
    .object({
      /** 反思/梦境轮换用模型：留空 = 全程主模型；'provider/model'（dsh route 格式）
       *  指定 provider+model，'model' 只换 model（provider 继承主会话）。 */
      model: z.string().required(false),
      /** 换用模型的思考档位（'inherit' = 沿用主会话；显式值 = 整理轮用该档位）。
       *  #142：这一项此前只存在于前端默认值里、宿主 schema 未声明——设置页保存的
       *  effort 会被 schema 丢弃（用户表现为「改完思考强度会被初始化」），而运行时
       *  解析又明明读它。两类模型档位不同（主 Medium / 整理 Low）时必须可持久化。 */
      effort: z.string().required(false),
    })
    .default({}),
})

// DSH settings requires a volatile root schema. Legacy parsers return a plain
// object; current Hosts provide a get() reference. Config merging and the live
// reader accept both shapes and track replacement values behind the reference.
Object.assign(config.meta, { volatile: true })

export { config as Config }

// ── 设置页（猫猫记忆标签页）的数据底座 ──────────────────────────────────────────
//
// installSettingsSection(ctx, SETTINGS_NS, ...) 在 applyInner 最前面调用；标签页
// （client/settings-page.ts）经 settingsScope.bind({namespace}) 读写 user 层，
// applyInner 解析配置时把 user 层字段级合并进 patch config（用户改过的字段以
// 设置页为准）。生效时机=config 在 apply 时解析 → 设置页保存后需热重载/重启插件。

export const SETTINGS_NS = 'meow-memory'

/** 出厂默认值定义已抽到 defaults.ts（host/client 共用，理由见该文件头注释）；
 *  设置页 base（预填层）=出厂默认 + patch 基线，promptLang 刻意缺席=未设置语义。 */
export { CONFIG_DEFAULTS, factoryDefaultOf } from './defaults.js'

/** 单个时间点（suppressWindows 的 start/end）。 */
const TIME_OF_DAY_RE = /^\d{1,2}:\d{2}$/

/**
 * 设置页 user 层的字段级类型校验（RPC 写入走这里，编不过拒写）。
 * 手编 settings.yaml 不经此路径，由 merge 后 resolveConfig 的兜底解析防御。
 */
export function validateConfigUserLayer(value: unknown): void {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('配置必须是对象')
  }
  const v = value as Record<string, unknown>
  const reqBool = (k: string): void => {
    if (v[k] !== undefined && typeof v[k] !== 'boolean') throw new Error(`${k} 必须是布尔`)
  }
  const reqStr = (k: string): void => {
    if (v[k] !== undefined && typeof v[k] !== 'string') throw new Error(`${k} 必须是字符串`)
  }
  const reqNum = (k: string): void => {
    if (v[k] === undefined) return
    if (typeof v[k] !== 'number' || !Number.isFinite(v[k] as number)) throw new Error(`${k} 必须是数字`)
  }
  reqBool('enabled')
  reqStr('projectDir')
  reqStr('homeDir')
  reqNum('hitTopK')
  reqNum('titleMax')
  reqNum('profileMax')
  reqBool('reflect')
  reqBool('maskReflect')
  reqBool('reinject')
  reqNum('reflectTurns')
  reqBool('autoMigrate')
  reqStr('promptLang')
  const d = v.dream
  if (d !== undefined) {
    if (d === null || typeof d !== 'object' || Array.isArray(d)) throw new Error('dream 必须是对象')
    const dd = d as Record<string, unknown>
    if (dd.enabled !== undefined && typeof dd.enabled !== 'boolean') throw new Error('dream.enabled 必须是布尔')
    if (dd.showIcons !== undefined && typeof dd.showIcons !== 'boolean') throw new Error('dream.showIcons 必须是布尔')
    reqNum('dream.idleMinutes') // 顶层校验器只认顶层键，dream 子键在此手查
    if (dd.idleMinutes !== undefined && (typeof dd.idleMinutes !== 'number' || !Number.isFinite(dd.idleMinutes))) throw new Error('dream.idleMinutes 必须是数字')
    if (dd.requireAllIdle !== undefined && typeof dd.requireAllIdle !== 'boolean') throw new Error('dream.requireAllIdle 必须是布尔')
    for (const k of ['suppressLeadMinutes', 'checkMinutes', 'rulesReviewDays'] as const) {
      if (dd[k] !== undefined && (typeof dd[k] !== 'number' || !Number.isFinite(dd[k]))) throw new Error(`dream.${k} 必须是数字`)
    }
    if (dd.timeZone !== undefined && typeof dd.timeZone !== 'string') throw new Error('dream.timeZone 必须是字符串')
    if (dd.suppressWindows !== undefined) {
      if (!Array.isArray(dd.suppressWindows)) throw new Error('dream.suppressWindows 必须是数组')
      for (const w of dd.suppressWindows as unknown[]) {
        const win = w as { start?: unknown; end?: unknown }
        if (typeof win !== 'object' || win === null || typeof win.start !== 'string' || typeof win.end !== 'string' || !TIME_OF_DAY_RE.test(win.start) || !TIME_OF_DAY_RE.test(win.end)) {
          throw new Error('dream.suppressWindows 每项必须是 { start: "HH:MM", end: "HH:MM" }')
        }
      }
    }
  }
  const dg = v.delegate
  if (dg !== undefined) {
    if (dg === null || typeof dg !== 'object' || Array.isArray(dg)) throw new Error('delegate 必须是对象')
    const ddg = dg as Record<string, unknown>
    // v0.24 移除 delegate.reflect/dream（独立执行不再可选）；历史 settings.yaml
    // user 层里残留的这两个键只忽略不报错（手编配置宽容，读取方不再消费）。
    if (ddg.model !== undefined && typeof ddg.model !== 'string') throw new Error('delegate.model 必须是字符串')
    // #98：effort 控制 delegate 轮的 reasoningEffort——''（默认）/ 'inherit' / 任意非空值原样下发
    if (ddg.effort !== undefined && typeof ddg.effort !== 'string') throw new Error('delegate.effort 必须是字符串')
  }
  const pv = v.privacy
  if (pv !== undefined) {
    if (pv === null || typeof pv !== 'object' || Array.isArray(pv)) throw new Error('privacy 必须是对象')
    const pvp = pv as Record<string, unknown>
    if (pvp.enabled !== undefined && typeof pvp.enabled !== 'boolean') throw new Error('privacy.enabled 必须是布尔值')
  }
  if (v.projectDir !== undefined) {
    if (v.projectDir === null || typeof v.projectDir !== 'string') throw new Error('projectDir 必须是字符串')
    // #102：Windows 的 path.join 不会让绝对段覆盖前缀，绝对路径 projectDir 会拼出
    // "D:\ws\C:\Users\..." 非法路径，报错只有难自查的 ENOENT。记忆库按工作区隔离
    //（每工作区 <ws>/<projectDir>/memory.db）是设计内行为，跨工作区共享目前无机制
    //（homeDir 只管日志/window-index/prompts 覆盖层，不重定向 memory.db）。
    if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(v.projectDir.trim())) {
      throw new Error('projectDir 必须是相对工作区的路径（如 .dsh-meow）——记忆库按工作区隔离是设计内行为，跨工作区共享记忆暂无支持')
    }
  }
  if (v.disabledWorkspaces !== undefined) {
    if (!Array.isArray(v.disabledWorkspaces)) throw new Error('disabledWorkspaces 必须是字符串数组')
    for (const p of v.disabledWorkspaces) {
      if (typeof p !== 'string' || p.trim().length === 0) throw new Error('disabledWorkspaces 每项必须是非空字符串')
    }
  }
  if (v.backup !== undefined) {
    if (v.backup === null || typeof v.backup !== 'object' || Array.isArray(v.backup)) throw new Error('backup 必须是对象')
    const bkv = v.backup as Record<string, unknown>
    if (bkv.enabled !== undefined && typeof bkv.enabled !== 'boolean') throw new Error('backup.enabled 必须是布尔值')
  }
}

/** Read a legacy config object or the current Host's root volatile reference. */
function readConfigRoot(value: unknown): unknown {
  const ref = value as { get?: () => unknown } | null | undefined
  return ref !== null && typeof ref === 'object' && typeof ref.get === 'function' ? ref.get() : value
}

/**
 * 设置页 user 层字段级覆盖 patch config（装配配置=基线）。
 * dream/delegate 子对象做浅合并：用户只改一个子字段不丢 patch 里的其余键。
 */
export function mergeConfigLayer(patch: unknown, user: Record<string, unknown> | undefined): unknown {
  patch = readConfigRoot(patch)
  user = readConfigRoot(user) as Record<string, unknown> | undefined
  // user === null：YAML 里写成空段（`meow-memory:` 后面没内容）会解析成 null，而
  // typeof null === 'object' 会漏过下面这行，随后 Object.entries(null) 抛 TypeError
  // 直接崩掉 applyInner（插件整块不启动）。防御式直通 patch 层。
  if (user === undefined || user === null || typeof user !== 'object') return patch
  const base = (typeof patch === 'object' && patch !== null ? { ...(patch as Record<string, unknown>) } : {}) as Record<string, unknown>
  for (const [key, value] of Object.entries(user)) {
    if (key === 'dream' || key === 'delegate') {
      // 子对象浅合并：用户只改一个子字段不丢 patch 里的其余键
      const pv = (base[key] ?? {}) as Record<string, unknown>
      const uv = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
      base[key] = { ...pv, ...uv }
    } else {
      base[key] = value
    }
  }
  return base
}

interface ResolvedConfig {
  enabled: boolean
  projectDir: string
  /** 原样透传（'default'|'dsh-storage'|'plugin-root'|绝对路径|undefined）；绝对路径化在 resolveHomeDir。 */
  homeDir: string | undefined
  hitTopK: number
  /** #122：命中链路停用词扩展（领域流程词）。注入期消费（buildHitInjection）。 */
  hitStopwords: string[]
  titleMax: number
  /** 首轮画像条数上限（soul+user 合并池截 top N；0=全量）。注入期消费（首轮+重注入）。 */
  profileMax: number
  reflect: boolean
  /** v0.40.0：反思轮结束后是否遮蔽整轮内容（默认开）。turn-stopping 消费；热生效。 */
  maskReflect: boolean
  /** #127：compaction 落地后是否重注入（默认开）。compaction/end 门控消费；热生效。 */
  reinject: boolean
  reflectTurns: number
  autoMigrate: boolean
  /** undefined = 用户未配置（首次设置引导的触发信号）；运行时语言兜底 zh。 */
  promptLang: string | undefined
  dream: DreamConfig
  delegate: { modelSpec: AgentOptionsSpec | undefined; effort: string | undefined }
  /** 记忆库自动备份（#37）：注册期消费（dream 收尾信号侧）。 */
  backup: { enabled: boolean }
  /** 隐私倾向：注册期消费（工具描述拼接）。 */
  privacy: { enabled: boolean }
  /** 工作区停用名单（#28）：原样保留，判定时路径归一。 */
  disabledWorkspaces: string[]
}

function resolveConfig(config: unknown): ResolvedConfig {
  const c = (config ?? {}) as Partial<ResolvedConfig>
  const d = (c.dream ?? {}) as Partial<DreamConfig>
  const dg = (c.delegate ?? {}) as { reflect?: boolean; model?: string; effort?: string }
  const bk = (c.backup ?? {}) as { enabled?: boolean }
  const pv = (c.privacy ?? {}) as { enabled?: boolean }
  return {
    enabled: c.enabled ?? true,
    projectDir: c.projectDir ?? '.dsh-meow',
    homeDir: typeof c.homeDir === 'string' ? c.homeDir : undefined,
    hitTopK: c.hitTopK ?? 2,
    hitStopwords: c.hitStopwords ?? [],
    titleMax: c.titleMax ?? 40,
    // 手编 settings.yaml 不经 zod/设置页校验——这里兜底防御（非有限数字/负数回落全量）。
    profileMax: typeof c.profileMax === 'number' && Number.isFinite(c.profileMax)
      ? Math.max(0, Math.round(c.profileMax))
      : 0,
    reflect: c.reflect ?? true,
    maskReflect: c.maskReflect ?? true,
    reinject: c.reinject ?? true,
    reflectTurns: c.reflectTurns ?? 7,
    autoMigrate: c.autoMigrate ?? true,
    promptLang: typeof c.promptLang === 'string' && c.promptLang.trim() ? c.promptLang.trim() : undefined,
    dream: {
      enabled: d.enabled ?? true,
      idleMinutes: d.idleMinutes ?? 180,
      // #170：只有显式的 true 才开（手编 YAML 写成 "true" 字符串之类一律按关——默认态）。
      requireAllIdle: d.requireAllIdle === true,
      suppressWindows: d.suppressWindows ?? [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }],
      suppressLeadMinutes: d.suppressLeadMinutes ?? 15,
      checkMinutes: d.checkMinutes ?? 15,
      timeZone: d.timeZone ?? 'Asia/Shanghai',
      rulesReviewDays: d.rulesReviewDays ?? DEFAULT_RULES_REVIEW_DAYS,
      // 只有显式的 false 才关（手编 YAML 写成 "false" 字符串之类一律按显示——默认态）。
      showIcons: d.showIcons !== false,
    },
    delegate: (() => {
      // 反思/梦境永远 steer（主窗口执行，v0.24 拍板）；modelSpec 仅供 agent/request
      // waterfall 在插件轮请求上覆盖模型（轮次结束自动换回主模型）。
      // #98：effort——undefined（'' 默认）= 覆盖时剥离主会话的 reasoningEffort
      // （目标模型能力未知，带着 effort 会在发出前被宿主 UNSUPPORTED_REASONING_EFFORT
      // 拒掉，dream 同组反复投递直到预算耗尽）；'inherit' = 透传主会话 effort（旧行为）；
      // 其余非空值 = 原样下发（用户确认 delegate 模型支持时手动填，如 'high'）。
      const effortRaw = typeof dg.effort === 'string' ? dg.effort.trim() : ''
      return { modelSpec: parseModelSpec(dg.model), effort: effortRaw === '' ? undefined : effortRaw }
    })(),
    disabledWorkspaces: Array.isArray(c.disabledWorkspaces)
      ? c.disabledWorkspaces.map((p) => String(p).trim()).filter((p) => p.length > 0)
      : [],
    backup: {
      enabled: bk.enabled ?? false,
    },
    privacy: {
      enabled: pv.enabled ?? false,
    },
  }
}

interface SessionHeaderLike {
  cwd?: string
  id?: string
  parentSession?: unknown
  /** 子代理权威标记（dsh：origin === 'subagent'）；GUI fork 的会话只有 parentSession 无 origin。 */
  origin?: unknown
}

// #71：agent/request 解析结果与要还原的模型路由（effort 只保留显式值）。
interface ModelRoute {
  provider?: string
  model?: string
  reasoningEffort?: string
}

/** #142：只解析所需能力（model.current/select + 会话头）的 agent 视图。 */
interface EffortAgentLike {
  model?: { current?: () => ModelRoute | undefined; select?: (selection: ModelRoute) => void }
  session?: { header?: SessionHeaderLike }
}

/** 工作区 = 会话 cwd（项目根）；目录名 projectDir 单独下传给各模块（防双拼）。 */
function workspaceOfAgent(agent: { session?: { header?: SessionHeaderLike } }): string | null {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null
}

function sessionIdOfAgent(agent: { session?: { header?: SessionHeaderLike } }): string {
  const id = agent?.session?.header?.id
  return typeof id === 'string' && id.length > 0 ? id : 'unknown'
}

/**
 * 双版本会话事件读取：dsh 0.1.2-alpha.4 重构移除 Session.events 属性，
 * 改为 ownEvents() 方法（返回剔除 fork 继承前缀的本会话事件，与旧版
 * events 语义等价）；旧版仍是数组属性。探测函数形态优先，回退属性，
 * 两者都缺返回空数组（fail-closed：绝不抛 events is not iterable）。
 */
export function sessionEventsOf(session: { events?: readonly unknown[]; ownEvents?: () => readonly unknown[] } | undefined | null): readonly unknown[] {
  if (typeof session?.ownEvents === 'function') {
    const evs = session.ownEvents()
    return Array.isArray(evs) ? evs : []
  }
  const evs = session?.events
  return Array.isArray(evs) ? evs : []
}

/**
 * #171 自愈回扫用：会话**全量**事件（含 fork 继承前缀）。0.3 宿主提供 snapshotEvents()
 * （缓存快照、到下一次 append 前复用）；旧宿主没有就退回 sessionEventsOf（ownEvents / events）。
 * 探测函数形态优先，两者都缺返回空数组（fail-closed，绝不抛）。
 */
function sessionAllEvents(session: unknown): readonly unknown[] {
  const s = session as { snapshotEvents?: unknown } | undefined | null
  if (typeof s?.snapshotEvents === 'function') {
    try {
      const evs = (s.snapshotEvents as () => unknown)()
      if (Array.isArray(evs)) return evs
    } catch { /* 回落 */}
  }
  return sessionEventsOf(session as Parameters<typeof sessionEventsOf>[0])
}

/** 本 turn 是否为 dream 轮（事件流里存在 meow-memory 的 dream 指令消息）。
 *  #146：只认任务消息形态（无 form + 以标记开头），快照正文引用标记不算。 */
function wasDreamTurn(events: readonly unknown[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; data?: { source?: { kind?: string; plugin?: string }; content?: Array<{ type?: string; text?: string }> } }
    if (e?.type === 'turn/start') break
    if (e?.type === 'user/message' && isMeowSource(e.data?.source)) {
      if ((e.data.content ?? []).some((b) => b.type === 'text' && typeof b.text === 'string' && isMeowTaskMessage(e.data?.source, b.text, [DREAM_MARKER]))) return true
    }
  }
  return false
}

/**
 * 当前 turn 是否为 meow-memory 的反思/梦境轮（换模型覆盖判定，agent/request 用）。
 * 判定口径与事件链的插件消息识别一致：最后一个 turn/start 之后的 user/message 帧，
 * source.kind !== 'user'（用户亲手发的消息绝不判 marker，防引用标记文本误伤）且
 * 文本以 [meow-memory-reflect] / [meow-memory-dream] 开头（#146：此前是「全文包含」，
 * 长期记忆快照正文引用标记就会把普通用户轮误判成整理轮——自动反思被跳过、普通请求
 * 被 delegate 覆盖；快照/通知带 form，任务消息没有，见 isMeowTaskMessage）。
 * steer 指令消息在请求发出前
 * 已落 log（agent-loop：pre-step decision → append user/message → step/buildRequest），
 * 因此请求时判定读到的数据完备；轮次结束不再 steer，下个 turn 无 marker → 自动
 * 换回主模型，无需任何状态清理。
 */
export function isMemoryTaskTurn(events: readonly unknown[]): boolean {
  let startIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if ((events[i] as { type?: string })?.type === 'turn/start') {
      startIdx = i
      break
    }
  }
  if (startIdx < 0) return false
  for (let i = startIdx; i < events.length; i++) {
    const e = events[i] as { type?: string; data?: { source?: unknown; content?: Array<{ type?: string; text?: string }> } }
    if (e?.type !== 'user/message') continue
    const text = (e.data?.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text ?? '')
      .join(' ')
    if (isMeowTaskMessage(e.data?.source, text, [REFLECT_MARKER, DREAM_MARKER])) return true
  }
  return false
}

/** 请求解析结果 → 主模型路由（#71 还原用）。 */
function mainRouteOf(config: ModelRoute): ModelRoute {
  return { provider: config.provider, model: config.model, ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: String(config.reasoningEffort) }) }
}

/** 仅 legacy `agent/request` waterfall 路径（宿主无 model.select、插件从不写 model/selection）使用：
 *  覆盖之后用户是否亲手选过模型？宿主用户选模型会 append model/selection。
 *  注意：不能在 modern select 路径用——那条路径的覆盖本身就靠 agent.model.select 落 model/selection，
 *  回扫必撞到插件自己写的那条而误判为用户选择（本 bug 根因之一）。 */
function userSelectedAfterOverride(events: readonly unknown[], route: ModelRoute): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; data?: { header?: { config?: ModelRoute } } } | undefined
    if (e?.type === 'model/selection') return true
    if (e?.type === 'request/header') {
      const c = e.data?.header?.config
      if (c?.provider !== route.provider || c?.model !== route.model) return false
    }
  }
  return false
}

/** 最近一个 turn/end 的 reason.kind（aborted/interrupted 表示用户停止，不反思不推进）。 */
function lastTurnEndReason(events: readonly unknown[]): string | null {
  for (let i = events.length - 1; i >=0; i--) {
    const e = events[i] as { type?: string; data?: { reason?: { kind?: string } } }
    if (e?.type === 'turn/start') break
    if (e?.type === 'turn/end' && typeof e.data?.reason?.kind === 'string') return e.data.reason.kind
  }
  return null
}

/** 当前 turn 的 turn/end error 详情（code/message）。turn-stopping 事件不携带错误详情，
 *  turn-stopping 的 dream error 分支要用它做 #118 分类（从日志回扫，同 lastTurnEndReason 口径）。 */
function lastTurnErrorInfo(events: readonly unknown[]): { code: string; message: string } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; data?: { reason?: { kind?: string; error?: { code?: unknown; message?: unknown } } } }
    if (e?.type === 'turn/start') break
    if (e?.type === 'turn/end' && e.data?.reason?.kind === 'error') {
      return {
        code: String(e.data.reason.error?.code ?? ''),
        message: String(e.data.reason.error?.message ?? ''),
      }
    }
  }
  return null
}

/** #118：context-window / egress-fuse 类失败——delegate 小窗口模型 + 长会话的**确定性**
 *  失败（重试必然复现）。形态：code=CONTEXT_WINDOW_EXCEEDED（litellm，#110），或文案
 *  含 context window / egress_window_fuse / "the body ITSELF exceeds the window"
 *  （billion-context ACP egress fuse，#118 实测）。 */
function isContextWindowError(code: string, message: string): boolean {
  return code === 'CONTEXT_WINDOW_EXCEEDED'
    || /contextwindow|context window|egress_window_fuse|body itself exceeds|outbound body measures/i.test(message)
}

/** #148：工具结果是否为「宿主环境在**执行前**拒绝」——auto-review 审查器自己超窗。
 *  形状（dsh 0.3.0-rc.4 实读：dsh-tools BatchSettlement.commit 把 pre-execute 的 deny 落成
 *  tool/result，dsh-experimental-auto-review 的 failed() 填 info）：
 *    data.error  = { name: 'AutoReviewFailedError', code: 'AUTO_REVIEW_FAILED' }
 *    data.message.content[].text = `Error: Auto review of tool "X" failed; its body was not
 *                                  executed: auto-review: reviewer ended with error CONTEXT_WINDOW_EXCEEDED: …`
 *  与 #118 同源（主上下文太大 → 审查请求必然越窗），模型换什么参数重试都必然复现。
 *  审查器的其他失败（限流/超时等瞬态）与正常的「审查拒绝」不在内：前者重试可能成功，
 *  后者是审查器的判断。旧宿主若把完整 error { message, info } 落进 data.error 也认。 */
export function isReviewOverflowResult(data: unknown): boolean {
  if (data === null || typeof data !== 'object') return false
  const d = data as { error?: unknown; message?: { content?: Array<{ type?: string; text?: unknown }> } }
  const err = d.error
  const info = (err !== null && typeof err === 'object' && 'info' in err ? (err as { info?: unknown }).info : err) as { code?: unknown; name?: unknown } | null | undefined
  const code = typeof info?.code === 'string' ? info.code : typeof info?.name === 'string' ? info.name : ''
  if (code !== 'AUTO_REVIEW_FAILED' && code !== 'AutoReviewFailedError') return false
  const text = (d.message?.content ?? [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join(' ')
  return /auto-review/i.test(text) && (isContextWindowError('', text) || /CONTEXT_WINDOW_EXCEEDED/i.test(text))
}

/** #145：反思欠账最多拖多久——常驻/挂死的子代理不至于让这个会话从此不自动反思。 */
export const REFLECT_DEFER_MAX_MS = 30 * 60_000

/** #145：欠账是否已拖过上限（纯函数便于测试）。 */
export function reflectDeferExpired(deferredAt: number, now: number, maxMs: number = REFLECT_DEFER_MAX_MS): boolean {
  return now - deferredAt > maxMs
}

/** apply 包装：错误落盘（homedir/.dsh-meow/apply-error.log），排查 fiber 启动失败。 */
export async function apply(ctx: Context, config: unknown): Promise<void> {
  try {
    return await applyInner(ctx, config)
  } catch (e) {
    try {
      const errFile = join(activeHomeDir(), 'apply-error.log')
      mkdirSync(dirname(errFile), { recursive: true })
      appendFileSync(errFile, `[${new Date().toISOString()}] ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
    } catch {
      /* 日志失败忽略 */
    }
    throw e
  }
}

/** dsh-settings 服务最小形态（新旧两版公共面并集）。 */
interface SettingsScopeLike {
  get: () => unknown
  watch: (cb: () => void) => unknown
}
interface SettingsServiceLike {
  /** dsh 0.1.3+ 服务方法；0.1.2 及以下不存在。 */
  installSection?: (owner: Context, ns: string, schema: unknown, entry: unknown, hooks: Record<string, unknown>) => void
  /** 两版都有：底层命名空间注册（旧 installSettingsSection 内部即调它）。 */
  register?: (ns: string, schema: unknown, options: { base: unknown; validate?: (value: unknown) => void }) => SettingsScopeLike
}

/**
 * 双版本设置区注册：dsh 0.1.2 及以下旧版把 installSettingsSection 作为
 * dsh-settings 的自由函数提供（0.1.5 起已移除，故本插件不能静态 import 它——
 * ESM 缺导出会在模块加载期直接报错）。按「settings 服务是否暴露 installSection
 * 方法」分流，它正好是两版的能力分界：0.1.3+ 有 installSection（走新 API）；
 * 0.1.2 及以下没有（回退，复刻旧 installSettingsSection 的 register 行为）。
 */
function installSettingsSectionCompat(
  settingsCtx: unknown,
  ownerCtx: Context,
  ns: string,
  schema: unknown,
  entry: unknown,
  hooks: {
    validate?: (value: unknown) => void
    setSource: (get: () => unknown) => void
    onChange: () => void
  },
): void {
  const sctx = settingsCtx as {
    settings: SettingsServiceLike
    effect: (fn: () => () => void) => unknown
  }
  const settings = sctx.settings

  // 新版（dsh 0.1.3+）：官方服务方法 installSection。
  if (typeof settings.installSection === 'function') {
    settings.installSection(ownerCtx, ns, schema, entry, hooks as unknown as Record<string, unknown>)
    return
  }

  // 旧版（dsh 0.1.2 及以下）：复刻 installSettingsSection 的 register + effect + watch。
  const register = settings.register
  if (typeof register !== 'function') {
    // 0.1.7+：SettingsForms 已删 installSection/register，设置页由 Config schema 的
    // describe 自动表单渲染，值读写走上方 describe/write 兼容腿——本函数无可注册项，
    // 静默跳过。其余未知宿主：设置页本就不可用，warn 留痕（与注册失败 catch 路径同
    // 口径）。原实现在此 throw，但它落在 inject 回调里、外层 catch 接不住，只会每轮
    // 装配刷一条误导性 error（issue #34：功能其实全部正常），故一律不再抛。
    const proto = Object.getPrototypeOf(settings) as { describe?: unknown } | null
    if (proto !== null && typeof proto.describe === 'function') return
    ownerCtx.logger.warn('meow-memory: settings 服务无 installSection/register（非 0.1.7+ 形态），跳过设置区注册（配置走 patch 层）')
    return
  }
  const scope = register.call(settings, ns, schema, {
    base: entry,
    ...(hooks.validate === undefined ? {} : { validate: hooks.validate }),
  })
  hooks.setSource(() => scope.get())
  sctx.effect(() => () => {
    // fiber 收尾中（值镜像 cordis FiberState：4=DISPOSED / 5=UNLOADING）不再回填。
    const state = (ownerCtx as unknown as { fiber?: { state?: number } }).fiber?.state
    if (state === 4 || state === 5) return
    hooks.setSource(() => entry)
    hooks.onChange()
  })
  hooks.onChange()
  scope.watch(() => {
    const state = (ownerCtx as unknown as { fiber?: { state?: number } }).fiber?.state
    if (state === 4 || state === 5) return
    hooks.onChange()
  })
}

/** 等设置源就绪的上限（issue #21）。真机上 inject 回调最快一个微任务就会跑，
 *  这里给足余量；仅当 settings 服务异常/注册回调始终不回填时才真的等满。 */
const SETTINGS_SOURCE_WAIT_MS = 250

// ── 活配置（issue #26）────────────────────────────────────────────────────────
// 250ms 有界等待在重 profile 上必输（实测 settings 命名空间晚 5.5s 就绪），输掉后
// settingsGet 恒 undefined、resolved 全按出厂默认跑满进程生命周期——onChange 只热切
// homeDir，meta.volatile 在 cordis 中无实现（死标记），「重载后生效」对绝大多数字段
// 不成立。修法不重排 40+ 消费点：在 apply 解析出的 resolved 对象上，把「运行时被
// 反复读取」的热字段换成 getter，背后接按引用相等做变更检测的缓存读取器。
// 引用相等的前提：0.1.3+ installSection 作用域在写入提交前返回同一 frozen 对象
// （commit 时才换引用），引用没变即未变，读取近乎零成本；0.1.7 describe 壳每次
// 调用全量重建（引用恒新）→ 毫秒级节流兜底最坏路径。
// ⚠️ 接线坑（#26 报告人 v1 实机踩坑）：settingsGet 本身是个函数（()=>scope.get()），
// 外层必须再包一层 thunk 捕获 applyInner 作用域里那个稍后才赋值的 let——把函数本体
// 当源传进去，引用恒定 → 缓存永不失效 → 单测全绿而实机仍按启动默认值跑。
// 注册期消费的字段（projectDir/homeDir/enabled/delegate.modelSpec + setPromptLang 的
// 启动调用）保持冻结：热改需要 dispose+重入，设置页按「需重载」语义对待（#26 同口径）。

const LIVE_CONFIG_KEYS = ['hitTopK', 'hitStopwords', 'titleMax', 'reflect', 'maskReflect', 'reinject', 'reflectTurns', 'autoMigrate', 'promptLang', 'disabledWorkspaces'] as const
const LIVE_DREAM_KEYS = ['enabled', 'idleMinutes', 'requireAllIdle', 'suppressWindows', 'suppressLeadMinutes', 'checkMinutes', 'timeZone', 'rulesReviewDays', 'showIcons'] as const

/** 工作区是否在停用名单（归一后精确匹配）。导出供测试直调。 */
export function workspaceDisabledMatch(list: readonly string[], ws: string): boolean {
  const n = normalizeWorkspacePath(ws)
  return list.some((p) => normalizeWorkspacePath(p) === n)
}

/** 门控档位补丁：一次写多档时各档的目标值（缺省的档不动）。 */
export type ScopePatch = Partial<Record<'dream' | 'inject' | 'write', boolean>>

/**
 * 校验 POST /meow-memory/skip-dreams 的 { scope } 形态（v0.38.0 子菜单切模式：两档
 * 一次写完）：必须是对象，各档取值必须是布尔，且至少给一档。
 * @returns 通过校验的补丁；形状不对返回 null（调用方回 400）。导出供测试直调。
 */
export function parseScopePatch(scope: unknown): ScopePatch | null {
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) return null
  const patch: ScopePatch = {}
  for (const field of ['dream', 'inject', 'write'] as const) {
    const value = (scope as Record<string, unknown>)[field]
    if (value === undefined) continue
    if (typeof value !== 'boolean') return null
    patch[field] = value
  }
  return Object.keys(patch).length === 0 ? null : patch
}

/** 活配置读取器：源引用变化（或首次读取/节流窗口过后）才重新 resolveConfig，
 *  其余读取返回同一缓存对象（引用稳定，调用方可做 identity 比较）。导出供测试直调。 */
export function liveConfigReader(patch: unknown, getSource: () => Record<string, unknown> | undefined, minIntervalMs: number): () => ResolvedConfig {
  let lastSource: Record<string, unknown> | undefined
  let lastPatch: unknown
  let lastAt = Number.NEGATIVE_INFINITY
  let cached: ResolvedConfig | undefined
  return (): ResolvedConfig => {
    const now = Date.now()
    if (cached !== undefined && now - lastAt < minIntervalMs) return cached
    let source: Record<string, unknown> | undefined
    try {
      source = readConfigRoot(getSource()) as Record<string, unknown> | undefined
    } catch {
      source = undefined // 源读失败按「无 user 层」处理（patch 层兜底），绝不抛进事件链
    }
    const currentPatch = readConfigRoot(patch)
    if (cached === undefined || source !== lastSource || currentPatch !== lastPatch) {
      lastSource = source
      lastPatch = currentPatch
      cached = resolveConfig(mergeConfigLayer(currentPatch, source))
    }
    lastAt = now
    return cached
  }
}

/** 把 resolved 上的热字段替换为 getter（背后走活读取器）。dream 子对象整体换成
 *  一个属性全 getter 的视图——引用稳定，scheduleDream 捕获它不会丢活性。
 *  ⚠️ resolved 必须是独立于读取器缓存的对象（生产=resolveConfig(merged) 的新实例）：
 *  若误传读取器自身缓存，getter 读回同一对象会无限递归——defineLive 对此有防御
 *  （回退 defineProperty 前的原值），但防御态下热字段在下次源变化前不再更新。
 *  导出供测试直调。 */
export function applyLiveConfig(resolved: ResolvedConfig, readLiveConfig: () => ResolvedConfig): ResolvedConfig {
  const defineLive = <O extends object, K extends keyof O>(obj: O, key: K, live: () => O): void => {
    const fallback = obj[key]
    Object.defineProperty(obj, key, {
      configurable: true,
      enumerable: true,
      get: () => {
        const cur = live()
        return cur === obj ? fallback : cur[key]
      },
    })
  }
  for (const key of LIVE_CONFIG_KEYS) defineLive(resolved, key, readLiveConfig)
  const dreamView = {} as DreamConfig
  for (const key of LIVE_DREAM_KEYS) defineLive(dreamView, key, (): DreamConfig => readLiveConfig().dream)
  Object.defineProperty(resolved, 'dream', { configurable: true, enumerable: true, get: () => dreamView })
  return resolved
}

/**
 * 会话列表月牙显示开关（`dream.showIcons`，#153）的现值，dreamed-sessions 快照路由每次
 * 请求现算。不借主活读取器：它有 SETTINGS_SOURCE_WAIT_MS 的节流窗口，设置页保存后客户端
 * 立刻回拉，撞进窗口就会拿到上一次的旧值（开关看起来「没生效」）。源读取抛错时回落
 * 调用方给的兜底值（主读取器的值，最坏晚一个窗口），不让图标数据路由跟着 500。
 * 导出供测试直调。
 */
export function resolveShowIcons(patch: unknown, getUser: () => unknown, fallback: () => boolean): boolean {
  try {
    return resolveConfig(mergeConfigLayer(patch, getUser() as Record<string, unknown> | undefined)).dream.showIcons
  } catch {
    return fallback()
  }
}

/** 全局目录切换结果落日志（apply 与设置页 onChange 共用口径；跨盘复制带多实例提醒）。 */
function logHomeDirSwitch(ctx: Context, sw: ReturnType<typeof switchHomeDir>): void {
  if (sw.mode === 'copy') {
    ctx.logger.warn(`meow-memory: 全局目录已切换为 ${sw.to}（自 ${sw.from} 复制 ${sw.files} 项）。旧目录保留未删，确认无误后可手动删除；若多个 dsh 实例共享旧目录，请同步修改其他实例的设置`)
  } else if (sw.migrated) {
    ctx.logger.info(`meow-memory: 全局目录已切换为 ${sw.to}（自 ${sw.from} 移动 ${sw.files} 项）`)
  } else if (sw.changed) {
    ctx.logger.info(`meow-memory: 全局目录切换为 ${sw.to}（目标已有内容，直接启用未覆盖）`)
  } else if (sw.mode === 'failed') {
    ctx.logger.warn(`meow-memory: 全局目录切换失败（${sw.error}），继续使用 ${sw.from}`)
  }
}

/** 设置页保存后的全局目录热切换（fire-and-forget，用户拍板 2026-09-24）：搬移可能
 *  跨盘复制（秒级），异步执行不阻塞保存链路；窗口期日志仍落旧目录（毫秒级），无碍。
 *  搬完把新目录的 window-index 账本 merge 进内存。切换失败只留日志，绝不影响保存。 */
function hotSwitchHomeDir(ctx: Context, config: unknown, get: (() => unknown) | undefined): void {
  try {
    const merged = mergeConfigLayer(config, get?.() as Record<string, unknown> | undefined)
    const resolved = resolveConfig(merged)
    const target = resolveHomeDir(resolved.homeDir)
    if (target === activeHomeDir()) return
    void Promise.resolve().then(() => {
      try {
        const sw = switchHomeDir(target)
        logHomeDirSwitch(ctx, sw)
        if (sw.changed) {
          loadWindowIndex(resolved.projectDir ?? '.dsh-meow')
          // 信任注册表跟着全局目录走（#64）：新目录重新启用 + 播种。新 home 里没有
          // window-index.json 时播种为空——既有信任以新目录注册表为准（用户主动
          // 迁目录 = 重新建立信任面，与 window-index 同语义）。
          enableWorkspaceTrust()
          seedTrustedWorkspaces()
        }
      } catch {
        /* 热切换失败不影响配置保存 */
      }
    })
  } catch {
    /* 解析失败不打扰保存 */
  }
}

async function applyInner(ctx: Context, config: unknown): Promise<void> {
  // ── 设置页命名空间（猫猫记忆标签页的数据底座）──
  // installSettingsSection 必须先于 resolveConfig，但「先注册」≠「注册时同步回填」——
  // inject 回调是异步的（见下），所以 resolve 之前必须显式等 source 就绪。
  // 三层模型：CONFIG_DEFAULTS（默认）< patch config（0.1.6 手编层，config 参数里已
  // 合成）< 设置页 user 层（标签页改动，字段级覆盖）。
  // 0.1.6 腿：settingsBase 显式合成 CONFIG_DEFAULTS⊕config，作为 register 的 base——
  // patch 手编的值（如 delegate/model）不在 base 里的话标签页显示为空，用户会以为
  // 配置丢了（2026-09-02 实测踩坑）。附加 homeDirPresets（只读 meta）同因：0.1.6 的
  // base 通道只认 register 显式传参。
  // 0.1.7 腿：register 已被宿主删除，base 视图改由宿主拿 Config schema 深填默认值
  // （resolveConfig(inherited)）——预填全部声明进 schema（含 homeDirPresets），这里
  // 不再需要任何手动注入。patch config 段已随全等比对死锁退役（2026-09-25）。
  const settingsBase = { ...mergeConfigLayer(CONFIG_DEFAULTS, config), homeDirPresets: homeDirPresets() } as Record<string, unknown>
  let settingsGet: (() => unknown) | undefined
  // 设置源就绪信号（issue #21）：ctx.inject(deps, cb) 的回调**永远不会同步执行**——它
  // 等价于 ctx.plugin({ inject, apply })，插件体跑在异步启动的子 fiber 里（cordis
  // lib/index.js:1599），依赖是否已就绪都一样。原实现「注册完紧接着下一行读 setSource
  // 回填的 getter」因此必然拿到 undefined：settings.yaml / 设置页的 user 层从未进过
  // resolve，设置页对「影响行为」的字段等于纯展示，连"重启后生效"也不成立。
  // 现在：注册后等 source 就绪再 resolve（等待有界，见 SETTINGS_SOURCE_WAIT_MS）。
  let markSourceReady: (() => void) | undefined
  const sourceReady = new Promise<void>((resolve) => { markSourceReady = resolve })
  let sourceWaitArmed = false
  // 活配置的 promptLang 热刷新出口（issue #26）：onChange / 0.1.7 写入壳回调。两者都
  // 可能在 resolved 初始化之前同步触发（0.1.6 旧路径 installSettingsSectionCompat 的
  // register 分支注册期就调一次 onChange）——holder 未置入时静默跳过，绝不能在
  // inject 回调里踩 TDZ 把设置区注册炸掉。
  let resolvedView: ResolvedConfig | undefined
  const refreshPromptLang = (): void => {
    if (resolvedView === undefined) return
    setPromptLang(resolvedView.promptLang ?? 'zh')
  }
  try {
    // 双版本设置区注册（0.1.2 及以下旧版 / 0.1.3+ 新版）分流见 installSettingsSectionCompat：
    // 新版走 settings.installSection；旧版回退 settings.register 复刻旧自由函数行为。
    // 注册失败（比如 settings 服务未装配）不影响插件本体：
    // 下面 catch 会降级为只走 patch 层配置，设置页标签不可用。
    ctx.inject(['settings'], (settingsCtx: {
      settings: SettingsServiceLike
      effect: (fn: () => () => void) => unknown
    }) => {
      // 服务端 write 取证壳（0.1.7 写入排障 2026-09-25）：settings 服务就绪回调里
      // 实例必然在手——给 write 原型包装取证壳，宿主拒写的原始异常（含 message/栈，
      // 栈定位 configEditor 内具体抛点）落盘 settings-diag.log。仅加日志不改行为。
      // 必须在 installSectionCompat 之前装配：0.1.7 的服务无 installSection/register，
      // compat 会抛「neither」被 cordis 静默吞掉——那本身就是关键诊断信号，也要留痕。
      try {
        const svc = settingsCtx.settings as unknown as Record<string, unknown>
        const proto = Object.getPrototypeOf(svc) as { write?: (...args: unknown[]) => unknown; __writeProbe?: boolean }
        if (proto !== undefined && typeof proto.write === 'function' && proto.__writeProbe !== true) {
          proto.__writeProbe = true
          const rawWrite = proto.write.bind(svc)
          proto.write = (...args: unknown[]) => {
            const result = rawWrite(...args)
            if (result instanceof Promise) {
              return result.catch((e: unknown) => {
                try {
                  const diagFile = join(activeHomeDir(), 'settings-diag.log')
                  mkdirSync(dirname(diagFile), { recursive: true })
                  appendFileSync(diagFile, `[${new Date().toISOString()}] write(ns=${String(args[0])}) rejected: ${e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)}\n`)
                } catch {
                  /* 取证失败忽略 */
                }
                throw e
              })
            }
            return result
          }
        }
      } catch {
        /* 取证壳装配失败忽略 */
      }
      // 宿主 configEditor 侧直接取证（write 的第一道门）：entries 的真实清单
      try {
        const ce = (svc as unknown as { ownerContext?: { configEditor?: { entries?: () => Array<Record<string, unknown>> } } }).ownerContext?.configEditor
        if (ce && typeof ce.entries === 'function') {
          const rows = ce.entries().map((entry) => {
            const o = entry as Record<string, any>
            return {
              id: o.options?.id,
              state: o.fiber?.state,
              parent: o.parent?.tree?.ctx?.fiber?.entry?.id ?? null,
              hasRuntimeConfig: o.fiber?.runtime !== undefined && 'Config' in (o.fiber.runtime as object),
              configRaw: o.options?.config ?? null,
            }
          })
          const diagFile2 = join(activeHomeDir(), 'settings-diag.log')
          mkdirSync(dirname(diagFile2), { recursive: true })
          appendFileSync(diagFile2, `[${new Date().toISOString()}] configEditor entries: ${JSON.stringify(rows)}\n`)
        }
        // edit 取证壳：overridden 拒绝时复算 next/读取 raw 落盘——与合并结果对比差异键
        if (typeof ce.edit === 'function' && (ce as unknown as { __editProbe?: boolean }).__editProbe !== true) {
          ;(ce as unknown as { __editProbe?: boolean }).__editProbe = true
          const origEdit = ce.edit.bind(ce)
          ce.edit = async function (entry: Record<string, any>, change: (raw: any, inherited: any) => unknown) {
            // 成功/失败双向取证：成功 dump 写盘的 next；失败 dump 原始异常（含栈）
            const result = await origEdit(entry, change).catch((e: unknown) => {
              try {
                const f = join(activeHomeDir(), 'settings-diag.log')
                mkdirSync(dirname(f), { recursive: true })
                appendFileSync(f, `[${new Date().toISOString()}] edit THREW ns=${String(entry?.options?.id)}: ${e instanceof Error ? `${e.message}\n${String(e.stack).split('\n').slice(1, 4).join('\n')}` : String(e)}\n`)
              } catch { /* 忽略 */ }
              throw e
            })
            try {
              const f = join(activeHomeDir(), 'settings-diag.log')
              mkdirSync(dirname(f), { recursive: true })
              appendFileSync(f, `[${new Date().toISOString()}] edit OK ns=${String(entry?.options?.id)}\n`)
            } catch { /* 忽略 */ }
            return result
          }
        }
      } catch {
        /* configEditor 不可达：跳过 */
      }
      // 宿主视角的三层配置 dump：SettingsForms.describe 的 meow-memory 视图
      // （value=最终生效 / base=出厂+patch / user=设置页层）。describe 无副作用，
      // 启动即采一次 + 5 秒后再采一次（等 entry 激活）。
      try {
        const svcAny = settingsCtx.settings as unknown as { describe?: () => unknown }
        if (typeof svcAny.describe === 'function') {
          const dumpDescribe = (): void => {
            try {
              const view = svcAny.describe()
              const diagFile = join(activeHomeDir(), 'settings-diag.log')
              mkdirSync(dirname(diagFile), { recursive: true })
              const info = {
                isArray: Array.isArray(view),
                keys: view && typeof view === 'object' && !Array.isArray(view) ? Object.keys(view) : null,
                length: Array.isArray(view) ? view.length : null,
                nsList: Array.isArray(view) ? view.map((row: any) => row?.ns) : null,
              }
              appendFileSync(diagFile, `[${new Date().toISOString()}] describe shape: ${JSON.stringify(info)}\n`)
              const meowRow = Array.isArray(view) ? view.find((row: any) => row?.ns === 'meow-memory') : undefined
              if (meowRow !== undefined) {
                appendFileSync(diagFile, `[${new Date().toISOString()}] meow view: ${JSON.stringify({
                  revision: meowRow.revision,
                  value: meowRow.value,
                  base: meowRow.base,
                  user: meowRow.user,
                })}\n`)
                // volatile 表单认可的字段集=写入白名单的根；homeDir 在不在一看便知
                const schemaObj = meowRow.schema as Record<string, unknown> | undefined
                const schemaKeys = schemaObj && typeof schemaObj === 'object' ? Object.keys(schemaObj) : null
                appendFileSync(diagFile, `[${new Date().toISOString()}] meow schema: ${JSON.stringify({
                  schemaKeys,
                  homeDirDeclared: schemaKeys !== null && schemaKeys.includes('homeDir'),
                  schemaFull: JSON.stringify(schemaObj).slice(0, 3000),
                })}\n`)
              }
            } catch (e) {
              try {
                appendFileSync(join(activeHomeDir(), 'settings-diag.log'), `describe dump err: ${String(e)}\n`)
              } catch {
                /* 忽略 */
              }
            }
          }
          dumpDescribe()
          setTimeout(dumpDescribe, 5000)
        }
      } catch {
        /* dump 失败忽略 */
      }
      // ── 0.1.7 宿主盲区补丁（2026-09-25 radio 冻结案）────────────────────────
      // 0.1.7 的 SettingsForms（无 installSection/register）有三处盲区：
      // ① write 只落盘+发 document-updated，**从不重载 entry**——describe 的 value
      //    恒为 entry 启动时的解析值（entry.fiber.config），user 层（override）却是
      //    新鲜的。设置页 radio（只认已保存镜像值）因此永远停在旧位置；bool/num/str
      //    靠「保存后保留 draft」掩盖了同一冻结（实车 value=user=plugin-root vs
      //    user=default 分裂实证）。→ describe 壳：meow 行现场重算 value=base⊕user。
      // ② installSection 缺席 → base 没有 homeDirPresets，radio 旁看不到实际路径。
      //    → describe 壳顺手注入（只进 base 不进 value：client 只从 base 读预设，
      //    value 要过 configForms 的 schema decode，未知键有 decode 失败风险）。
      // ③ scope.watch 缺席 → onChange 热切换不触发，改 homeDir 只落库不切换。
      //    → write 壳：meow-memory 写入成功后补跑 hotSwitchHomeDir（与 0.1.6
      //    onChange 同语义；get 走 describe 壳的现场合并值，天然含最新 user 层）。
      // 0.1.6（installSection 在）三条原生链路全在，一概不装。壳只动 meow 行、
      // 其他命名空间原样透传；revision/raw 指纹不碰（edit 的写入围栏还要读它）。
      // 壳装配失败退回现状（value 冻结但不崩）。
      if (typeof settingsCtx.settings.installSection !== 'function') {
        try {
          const svcAny = settingsCtx.settings as unknown as Record<string, unknown>
          const proto = Object.getPrototypeOf(svcAny) as Record<string, unknown>
          if (proto !== null && typeof proto.describe === 'function' && proto.__meowValueRefresh !== true) {
            proto.__meowValueRefresh = true
            const rawDescribe = (proto.describe as (...args: unknown[]) => unknown).bind(svcAny)
            proto.describe = (...args: unknown[]): unknown => {
              const rows = rawDescribe(...args) as Array<Record<string, unknown>>
              try {
                if (Array.isArray(rows)) {
                  const row = rows.find((r) => r?.ns === SETTINGS_NS) as
                    | { base?: Record<string, unknown>; user?: Record<string, unknown>; value?: unknown }
                    | undefined
                  if (row !== undefined && row.base !== undefined && row.base !== null && typeof row.base === 'object') {
                    // 幂等：行对象跨多次 describe 复用，必须先剥掉上次注入的 presets
                    // 再合成，否则第二轮 value 就带上了未知键（decode 失败风险）。
                    const cleanBase = { ...row.base }
                    delete cleanBase.homeDirPresets
                    row.base = { ...cleanBase, homeDirPresets: homeDirPresets() }
                    row.value = mergeConfigLayer(cleanBase, row.user as Record<string, unknown> | undefined)
                  }
                }
              } catch {
                /* 修正失败退回宿主原值（冻结但不崩） */
              }
              return rows
            }
            // 0.1.7 的设置源 = describe 壳的现场合并值（base⊕user，含最新 user 层）：
            // resolveConfig 等待与热切换都从这读，等价 0.1.6 的 scope.get()。
            settingsGet = (): unknown => {
              const rows = (svcAny.describe as (...args: unknown[]) => unknown)() as Array<Record<string, unknown>>
              const row = Array.isArray(rows) ? rows.find((r) => r?.ns === SETTINGS_NS) : undefined
              return row?.value
            }
            markSourceReady?.()
          }
          if (proto !== null && typeof proto.write === 'function' && proto.__meowWriteHook !== true) {
            proto.__meowWriteHook = true
            const rawWriteHooked = (proto.write as (...args: unknown[]) => unknown).bind(svcAny)
            proto.write = (...args: unknown[]): unknown => {
              const result = rawWriteHooked(...args)
              if (result instanceof Promise) {
                return result.then((v: unknown) => {
                  if (String(args[0]) === SETTINGS_NS) {
                    ctx.logger.info('meow-memory: 配置已通过设置页更新（重载/重启插件后生效）')
                    hotSwitchHomeDir(ctx, config, settingsGet)
                    // promptLang 热字段刷新（issue #26）——0.1.7 无 installSection，
                    // 这层 write 壳就是 onChange 的等位出口。
                    refreshPromptLang()
                  }
                  return v
                })
              }
              return result
            }
          }
        } catch {
          /* 盲区补丁装配失败：退回现状（value 冻结），不影响插件启动 */
        }
      }
      installSettingsSectionCompat(settingsCtx, ctx, SETTINGS_NS, z.dict(z.any()), settingsBase, {
        validate: (value: unknown): void => {
          validateConfigUserLayer(value)
        },
        setSource: (get: () => unknown): void => {
          settingsGet = get
          markSourceReady?.() // 回填即就绪：唤醒下面的有界等待
        },
        onChange: (): void => {
          ctx.logger.info('meow-memory: 配置已通过设置页更新（重载/重启插件后生效）')
          // homeDir 热切换（用户拍板 2026-09-24：保存后立即生效，无需重启）——
          // 全局目录消费点全是轻量读写（日志追加/小 JSON/按需读覆盖层），切模块级
          // 状态口即可，dsh 主进程不重启、插件不重载、在跑会话无感知。
          hotSwitchHomeDir(ctx, config, settingsGet)
          // promptLang 热字段刷新（issue #26）：运行时 T() 文案随活配置切换；工具
          // 描述与 system prompt 手册段在注册期定型，保持启动语言直到重载。
          refreshPromptLang()
        },
      })
    })
    sourceWaitArmed = true // inject 已受理才值得等；ctx.inject 不存在时走 catch，不必等
  } catch (e) {
    // 设置服务未装配（别的 profile）不挡插件本体：config 退回 patch 层。
    const msg = `meow-memory: 设置命名空间注册失败（标签页不可用，配置走 patch 层）：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`
    ctx.logger.warn(msg)
    try {
      const regErrFile = join(activeHomeDir(), 'settings-register-error.log')
      mkdirSync(dirname(regErrFile), { recursive: true })
      appendFileSync(regErrFile, `[${new Date().toISOString()}] ${msg}\n`)
    } catch {
      /* 留痕失败忽略 */
    }
  }
  // ── 服务端设置域诊断（0.1.7 写入排障，2026-09-25）：0.1.7 宿主对拒写静默、
  // typert 信封剥 message——从宿主 configEditor 侧直接取证：entries 的 id/归属
  // 节点/fiber 状态/Config 挂载，落 settings-diag.log。0.1.6 无此服务 → inject
  // 挂起不回调，天然跳过。诊断失败绝不影响插件启动。
  try {
    ctx.inject(['configEditor'], (ce: {
      entries: () => Array<{ options?: { id?: unknown }; fiber?: { state?: unknown; runtime?: unknown }; parent?: { tree?: { ctx?: { fiber?: { entry?: { id?: unknown } } } } } }>
    }) => {
      try {
        const rows = ce.entries().map((entry) => ({
          id: entry.options?.id,
          state: entry.fiber?.state,
          parent: entry.parent?.tree?.ctx?.fiber?.entry?.id ?? null,
          hasConfig: entry.fiber?.runtime !== undefined && 'Config' in (entry.fiber.runtime as object),
        }))
        const diagFile = join(activeHomeDir(), 'settings-diag.log')
        mkdirSync(dirname(diagFile), { recursive: true })
        appendFileSync(diagFile, `[${new Date().toISOString()}] configEditor entries: ${JSON.stringify(rows)}\n`)
      } catch {
        /* 诊断失败忽略 */
      }
    })
  } catch {
    /* 无 configEditor 服务（0.1.6）：跳过 */
  }
  // ── 宿主 write 异常落盘（同上排障）：0.1.7 的 settings 服务（SettingsForms）对
  // write 抛错只回 code 不回 message——在同进程内给原型方法包一层取证壳，把原始
  // 异常（含 message/栈，栈可定位 configEditor 内具体抛点）原样落盘。仅加日志不改
  // 行为；settings 服务不存在（0.1.6 老链/未装配）时静默跳过。
  try {
    const settingsSvc = (ctx as unknown as { get?: (name: string) => unknown }).get?.('settings') as
      | { write?: (...args: unknown[]) => unknown }
      | undefined
    const proto = settingsSvc !== undefined ? Object.getPrototypeOf(settingsSvc) as { write?: (...args: unknown[]) => unknown; __writeProbe?: boolean } : undefined
    if (proto !== undefined && typeof proto.write === 'function' && proto.__writeProbe !== true) {
      proto.__writeProbe = true
      const rawWrite = proto.write.bind(settingsSvc)
      proto.write = (...args: unknown[]) => {
        const result = rawWrite(...args)
        if (result instanceof Promise) {
          return result.catch((e: unknown) => {
            try {
              const diagFile = join(activeHomeDir(), 'settings-diag.log')
              mkdirSync(dirname(diagFile), { recursive: true })
              appendFileSync(diagFile, `[${new Date().toISOString()}] write(ns=${String(args[0])}) rejected: ${e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)}\n`)
            } catch {
              /* 取证失败忽略 */
            }
            throw e
          })
        }
        return result
      }
    }
  } catch {
    /* 探针装配失败不影响启动 */
  }
  // 有界等待设置源就绪（issue #21）：真机上回调一个微任务内就跑完，不会真的等到上限；
  // 服务缺失/注册失败时最多等 SETTINGS_SOURCE_WAIT_MS 就继续，绝不挂起。
  if (sourceWaitArmed) {
    await Promise.race([
      sourceReady,
      new Promise<void>((resolve) => { setTimeout(resolve, SETTINGS_SOURCE_WAIT_MS) }),
    ])
  }
  const merged = mergeConfigLayer(config, settingsGet?.() as Record<string, unknown> | undefined)
  // 活配置（issue #26）：热字段 getter 化——settings 命名空间晚于有界等待就绪时，
  // 注册期字段（projectDir/homeDir/enabled/delegate）按 patch 层默认值生效（本次
  // 启动内不纠正），运行时反复读取的热字段（注入/反思/dream 全系）在命名空间就绪
  // 后的下一次读取自动纠正，不再需要重启。
  const readLiveConfig = liveConfigReader(config, () => settingsGet?.() as Record<string, unknown> | undefined, SETTINGS_SOURCE_WAIT_MS)
  const resolved = applyLiveConfig(resolveConfig(merged), readLiveConfig)
  resolvedView = resolved
  if (sourceWaitArmed && settingsGet === undefined) {
    ctx.logger.warn('meow-memory: settings 服务在有界等待内未就绪——注册期字段本次启动按 patch 层默认值生效（需重载纠正）；热字段（注入/反思/dream）会在命名空间就绪后自动纠正（issue #26）')
  }
  // ── 记忆门控（issue #38/#28）───────────────────────────────────────────────
  // 工作区停用（#28）：disabledWorkspaces 名单（cwd 归一匹配）= 硬开关，读/整理/写
  // 全拒（含手动 /dream）。窗口级三档（#38）写 dream_skip 表：skip_dream（跳过整理）
  // / skip_inject（停止读入）/ skip_write（停止写入，整理轮豁免——写入档只管普通轮）。
  const workspaceDisabled = (ws: string): boolean => workspaceDisabledMatch(readLiveConfig().disabledWorkspaces, ws)
  const memoryReadOff = (ws: string, sid: string): boolean => {
    if (workspaceDisabled(ws)) return true
    if (!existsSync(memoryDbPath(ws, resolved.projectDir))) return false
    try {
      return getDb(ws, resolved.projectDir).getMemoryScope(sid).inject
    } catch {
      return false // 库损坏按未停用处理：fail-open 与其余路径同风格
    }
  }
  // ── 全局目录解析+切换（含首迁/回迁）：必须先于 sweep/loadWindowIndex——它们吃新目录。
  // disabled 检查之前执行：插件停用时配置变更也要生效（switchHomeDir 幂等，重复启动无害）。
  logHomeDirSwitch(ctx, switchHomeDir(resolveHomeDir(resolved.homeDir)))
  // 诊断（issue #26）：把「设置源是否赶上」与关键解析值落到启动日志——配置不生效类
  // 报告先看这一行：sourceReady=否 即冷启动竞态（settings 服务晚于等待上限就绪）。
  ctx.logger.info(`meow-memory: config resolved (sourceReady=${settingsGet !== undefined}, enabled=${resolved.enabled}, dream.enabled=${resolved.dream?.enabled ?? 'default'}, promptLang=${resolved.promptLang ?? 'zh'}, projectDir=${resolved.projectDir ?? '.dsh-meow'})`)
  if (!resolved.enabled) {
    ctx.logger.info('meow-memory: disabled by config')
    return
  }
  // prompt 语言（实例常量）：setPromptLang 一次，loader/bm25 内部取用——链路零透传。
  // 必须先于工具注册（tools.md 描述也吃这个语言）。未配置时运行时兜底 zh。
  setPromptLang(resolved.promptLang ?? 'zh')
  applyCount++
  perf(`apply #${applyCount} pid=${process.pid}`)
  const sweptHome = sweepHomeLogs()
  if (sweptHome.swept.length > 0 || sweptHome.rotated) {
    perf(`home-log sweep: ${sweptHome.swept.join(',') || '-'}${sweptHome.rotated ? ' +perf.log->old' : ''}`)
  }
  loadWindowIndex(resolved.projectDir) // 恢复窗口索引（热重载/重启后旧窗口不失联）

  // 工作区记忆库信任门（#64）：注册表住在全局目录（仓库作者碰不到）。先播种
  // window-index.json 里出现过的工作区（升级前本机实际打开过 = 已知可信，老用户
  // 零摩擦），再启用门——此后新遇到的「非本机创建 .dsh-meow」一律未信任（注入/
  // 检索/整理/写入全停，判据与登记时机见 src/trust.ts），用户点工作区「…」菜单
  // 「信任此工作区的记忆库」恢复。建库
  // 时刻的登记在 getDb（db.ts）；loadWindowIndex 只打开已存在的库、不会误建库。
  enableWorkspaceTrust()
  const seededTrust = seedTrustedWorkspaces()
  if (seededTrust.listed > 0) {
    ctx.logger.info(`meow-memory: workspace trust gate on (seeded ${seededTrust.trusted}/${seededTrust.listed} from window-index)`)
  }

  // v0 会话一次性迁移（issue #13）：标记未迁移时体检全部会话并把 source.memory 搬进
  // sections.__meta__，完成后置位 .dsh-meow/migrate-v0-state.json，此后启动直接跳过。
  // fire-and-forget：绝不阻塞 dsh 启动；单文件失败只记日志（用户拍板 2026-09-10）。
  void ensureV0SessionsMigrated(resolved.projectDir, (m) => ctx.logger.info(m)).catch((e: unknown) => {
    ctx.logger.warn(`meow-memory: migrate-v0 failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`)
  })
  perf(`window-index restored ${windowIndex.size} windows`)

  // 工具注册 + disposer 收集：热重载/重启时旧 fiber 的工具必须注销，
  // 否则新 apply 重复注册同名工具会抛异常 → apply 中断 → 工具/手册/pre-step 全失效
  // （真机踩坑 2026-08-17：04:35 配置变更触发的 reload 后首轮注入消失）。
  const toolDisposers: Array<() => void> = []
  // 记忆门控判定器（issue #38/#28）：工具层经 setMemoryToolGate 读取（活配置闭包）。
  // 写档的整理轮豁免 = isPluginTurn（dream/reflect 指令轮的标记，本文件事件链维护）。
  setMemoryToolGate({
    refuseRead: (ws, sid) => {
      if (workspaceDisabled(ws)) return '记忆对该工作区已停用（disabledWorkspaces 名单）：memory 工具不可用，请更换工作区或调整配置。'
      if (isUntrustedMemoryWorkspace(ws)) return '此工作区自带未信任的外部记忆库（.dsh-meow 非本机创建，#64）：memory 工具已暂停。确认这是自己的项目，请让用户点工作区行的「…」菜单 →「信任此工作区的记忆库」恢复。'
      if (sid === null || !existsSync(memoryDbPath(ws, resolved.projectDir))) return null
      return getDb(ws, resolved.projectDir).getMemoryScope(sid).inject ? '此窗口已停止读入记忆（记忆参与开关）：注入与检索均已关闭。' : null
    },
    refuseWrite: (ws, sid) => {
      if (workspaceDisabled(ws)) return '记忆对该工作区已停用（disabledWorkspaces 名单）：写入被拒绝。'
      if (isUntrustedMemoryWorkspace(ws)) return '此工作区自带未信任的外部记忆库（.dsh-meow 非本机创建，#64）：写入被拒绝。确认这是自己的项目，请让用户点工作区行的「…」菜单 →「信任此工作区的记忆库」恢复。'
      if (sid === null || !existsSync(memoryDbPath(ws, resolved.projectDir))) return null
      if (isPluginTurn.get(sid) === true) return null // 整理轮豁免：整理轮写入跟随整理档（#38 联动）
      return getDb(ws, resolved.projectDir).getMemoryScope(sid).write ? '此窗口已停止写入记忆（记忆参与开关）。' : null
    },
  })
  // #141：工具名撞车不能让整个插件 failed。宿主 dsh-tools 的全局工具层同名即抛
  // （"tool X is already registered …"），此前一个 register 抛错就整段 apply 中断 →
  // plugin.failed → 注入/检索/反思/dream 全停摆。实际撞名来源通常是别的插件先占了
  // 同名全局工具，或本插件被 profile 装了多份（同进程 apply 两次）。按「各扫门前雪」：
  // 不替对方改名/适配，只保证自己降级得体——放弃撞名那一个工具、把是谁记清楚，
  // 其余工具与全部记忆功能照常工作。
  const toolRegFailures: string[] = []
  const registerTool = (t: Parameters<typeof ctx.tools.register>[0]): (() => void) | undefined => {
    try {
      const dispose = ctx.tools.register(t)
      return typeof dispose === 'function' ? dispose : undefined
    } catch (error: unknown) {
      const text = error instanceof Error ? error.message : String(error)
      toolRegFailures.push(`${t.name}（${text}）`)
      ctx.logger.warn(`[meow-memory] 工具 ${t.name} 注册失败，已跳过该工具、插件其余功能照常：${text}`)
      return undefined
    }
  }
  registerMemoryTools((t) => {
    const dispose = registerTool(t)
    if (typeof dispose === 'function') toolDisposers.push(dispose)
  }, resolved.projectDir, { privacy: resolved.privacy.enabled })
  // 会话列表"已 dream"小月牙信号（用户拍板 2026-08-19）：dream 开始推 dreaming、
  // 完成推 dreamed、有新活动推 active。
  // #139：广播时顺手失效该会话所在工作区的状态快照（否则下一轮 GUI 轮询可能拿
  // 60 秒前的旧快照把刚落地的状态盖回去）；解析器吃 windowIndex（sid → workspace）。
  const broadcast = new DreamStateBroadcast(ctx.logger, (sid) => windowIndex.get(sid))
  // dream 收尾钩子（#37 增量②）：开启备份时把 memory.db 快照轮转到 .bak（mtime 判
  // 增量幂等；VACUUM INTO 失败静默——备份是兜底措施，绝不影响主流程）。
  const signalDreamState = (sessionId: string, state: 'dreaming' | 'dreamed' | 'active'): void => {
    broadcast.broadcast(sessionId, state)
    if (state === 'dreamed' && resolved.backup.enabled) {
      const wsB = windowIndex.get(sessionId)
      if (wsB !== undefined) {
        try {
          if (backupMemoryDb(wsB, resolved.projectDir)) ctx.logger.info(`meow-memory: memory.db 已备份（dream 收尾触发，${shortSessionId(sessionId)}）`)
        } catch { /* 备份失败不影响主流程 */ }
      }
    }
  }
  const disposeDreamTool = registerTool(dreamTool(ctx, resolved.projectDir, signalDreamState, () => resolved.dream.rulesReviewDays, workspaceDisabled, isUntrustedMemoryWorkspace))
  if (typeof disposeDreamTool === 'function') toolDisposers.push(disposeDreamTool)
  if (toolRegFailures.length > 0) {
    ctx.logger.error(`[meow-memory] ${toolRegFailures.length} 个工具注册失败（多为别的插件占用同名全局工具，或本插件被装了多份）：${toolRegFailures.join('；')}。记忆注入/检索/反思/dream 不受影响；请停用重复插件或调整配置后重启。`)
  } else {
    ctx.logger.info('meow-memory: memory_remember/search/read/update + memory_dream registered')
  }

  // 记忆系统手册挂进 system prompt（静态文本 → KV 缓存友好；order 130 = 工具指南区间末尾，
  // 与各 tool:* 说明（100–116）列在一起，不独占开头）。
  // systemPrompt 是可选服务（别的 profile 可能没加载 dsh-system-prompt），且 fiber 并发
  // 启动时可能晚于本插件就绪（与 webServer 路由同款竞态）→ 立即试；未就绪每 1s 重试
  // （最多 20 次，同 tryRegisterDreamCommand 模式）。
  // disposer 必须接住（0.1.2 / 0.1.3+ 的 section() 都返回 cordis effect disposer）：
  // 热重载时 fiber dispose 先注销旧段，否则同名重复 insert 抛错会打断整个 apply。
  // 双版本兼容：不假设返回值形状，typeof 校验后才登记（对旧版零影响）。
  let guideRegistered = false
  let guideTimer = 0
  const tryRegisterGuideSection = (attempt: number): void => {
    if (guideRegistered) return
    const svc = (ctx as { get?: (name: string) => unknown }).get?.('systemPrompt') as
      | { section?: (section: { name: string; order: number; text: string }) => unknown }
      | undefined
    if (svc === undefined || typeof svc.section !== 'function') {
      if (attempt < 20) {
        guideTimer = setTimeout(() => tryRegisterGuideSection(attempt + 1), 1000) as unknown as number
      } else {
        ctx.logger.warn('meow-memory: systemPrompt 服务 20s 内未就绪，记忆手册未挂进 system prompt（memory_* 工具不受影响）')
      }
      return
    }
    try {
      const dispose = svc.section({ name: 'meow-memory:guide', order: 130, text: getMemoryGuide() })
      guideRegistered = true
      if (typeof dispose === 'function') toolDisposers.push(dispose)
      ctx.logger.info('meow-memory: guide section registered into system prompt')
    } catch (e) {
      // 重复名冲突等注册错误：重试无意义（旧代未 dispose 时再试还是撞），记日志放弃。
      ctx.logger.warn(`meow-memory: guide section 注册失败（记忆手册缺失，不影响其余功能）: ${e instanceof Error ? e.message : String(e)}`)
      guideRegistered = true
    }
  }
  tryRegisterGuideSection(0)
  toolDisposers.push(() => clearTimeout(guideTimer))

  // 窗口表：只处理低频事件类型（流式 assistant/chunk 每块一个事件，绝不逐块写库）。
  // 节流：同一窗口 5 秒内最多落库一次（内存记 lastWrite，事件循环零阻塞）。
  // 插件注入轮（反思/dream 的 steer 消息轮）内的事件不刷新 last_event_time：
  // dream 轮自身事件会推后窗口活跃度 → 收尾后 last_dream_time < last_event_time
  // → 窗口永远"需要 dream"，配合中断/多进程场景造成反复 dream。
  const lastWindowWrite = new Map<string, number>()
  const isPluginTurn = new Map<string, boolean>() // sid -> 本 turn 是否为 meow-memory 插件轮
  const turnHadMessage = new Map<string, boolean>() // sid -> 本 turn 是否出现过任何 user/message（#36 裸轮判定：dream 任务被 claim 后未及落盘就装配崩溃的轮，全程零消息）
  // #138：本 turn 是否出现过**真用户**消息。真用户一旦插话，这一轮就不再是「插件轮」——
  // 步数上限只该约束没人接管的整理轮。否则用户在整理/反思轮中途插话，接着干的长任务
  // 会被当成模型退化循环：第 31 步被塞「立即收尾」、第 37 步直接 throw 熔断用户任务。
  const turnRealUser = new Map<string, boolean>()

  // ── #120 整理轮步数硬上限 ──────────────────────────────────────────────────
  // 模型退化循环（#120：单 turn 6632 步 / 同一 memory_update 重复 5627 次，心跳盲续租
  // 6h 才被租约过期拦下）——宿主 agent-loop 没有步数上限，唯一止损点在本插件。闸门语义：
  // - 计数挂 isPluginTurn（dream/reflect 指令轮才计数），每步请求前 +1；
  // - 每条 marker 指令消息落盘时清零 = **每组重置预算**（组边界重置，不误伤合法大组：
  //   合规模型收到超限提醒即优雅收尾，下一组拿到全新预算，dream 照常推进）；
  // - 超限第 1 步（cap+1）：request-scoped 注入「立即收尾」指令给合规模型台阶（不落
  //   会话日志、不计失败）；
  // - 再超 GRACE 步仍持续调用工具：拒绝执行该步（pre-step 抛错 = turn error 收尾），
  //   并按插件轮失败计入封存预算（handleMemoryTurnFailure，3 次止损，#120 建议一）。
  const PLUGIN_TURN_STEP_CAP = 30
  const PLUGIN_TURN_STEP_CAP_GRACE = 6
  const pluginTurnSteps = new Map<string, number>() // sid -> 本组已计步数（超限不删，等 marker/turn-start 重置）
  const pluginTurnCapAbort = new Map<string, boolean>() // sid -> 本组已硬熔断（日志去重用）
  // ── #148 宿主环境拒绝止损闩 ─────────────────────────────────────────────────
  // 整理轮里工具被宿主在执行前整批拒绝（auto-review 审查器自身超窗，见
  // isReviewOverflowResult）：把失败当普通结果交还模型，它只会换着法子重试（报告人
  // 现场 99 次调用零执行、每组 30 步、三组 ≈ 10 分钟）。首次命中即置闩：租约当场封存
  //（不推进下一组）、下一个 pre-step 直接拒绝本步。闩随 turn/start / 真用户插话解除。
  const pluginEnvAbort = new Map<string, boolean>() // sid -> 本轮工具已被宿主环境拒绝，止损中
  ctx.on('session/event', (session: { id?: string; header?: SessionHeaderLike }, event: { time?: number; type?: string; data?: unknown }) => {
    perfEvent()
    noteActivity()
    // #142：同模型档位隔离的状态清理（状态在下方 delegate 段声明；未配置 delegate 时
    // 两个容器恒空，这里只做一次 Map/Set 查询）。放在本监听内而不是另注册一个
    // session/event —— 同一事件单监听便于沿用现有测试 harness（handlers 单槽）。
    noteEffortEvent(session, event)
    const t = event?.type
    const sid = session?.id
    const cwd = session?.header?.cwd
    // 压缩信号：会话历史被压缩（内容已不在上下文）→ 释放本会话已见记录，
    // 允许之前注入/检索过的记忆被再次命中提取。
    if (t === 'compaction/summary' || t === 'compaction/start') {
      if (typeof sid === 'string' && typeof cwd === 'string') {
        releaseSeen(cwd, sid, resolved.projectDir)
        ctx.logger.info(`meow-memory: compaction signal, released seen memory for session ${shortSessionId(sid)}`)
      }
      return
    }
    // 压缩成功落地（compaction/end 无 error = 表层已替换，v0.21.0）：置重注入待办——
    // 下一个含真实用户消息的 pre-step 重新注入「长期记忆快照 + 本会话查阅过的项目全景」。
    // /compact 手动压缩与 token 压力自动压缩走同一生命周期，都覆盖。
    // 带 error 的 end = 压缩失败、表层未变（原上下文还在），不打标记。
    if (t === 'compaction/end') {
      const err = (event.data as { error?: unknown } | undefined)?.error
      // #127：reinject 开关（默认开，热生效）——关闭后压缩不再武装重注入，第三方高频
      // 压缩插件的止损旋钮。上方 compaction/summary|start 分支的 releaseSeen（检索再
      // 命中机制，本身不注 token）不受此开关影响。
      if (resolved.reinject && (err === undefined || err === null || err === '') && typeof sid === 'string' && typeof cwd === 'string') {
        markReinjectPending(cwd, sid, resolved.projectDir)
        ctx.logger.info(`meow-memory: compaction finished, memory re-injection armed for session ${shortSessionId(sid)}`)
      }
      return
    }
    if (typeof sid === 'string') {
      if (t === 'turn/start') {
        isPluginTurn.set(sid, false) // 新轮重置
        turnHadMessage.set(sid, false) // 新轮重置（#36 裸轮判定基线）
        turnRealUser.delete(sid) // #138：新轮重置「真用户插话」标记
        pluginTurnSteps.delete(sid) // #120：新轮步数预算重置
        pluginTurnCapAbort.delete(sid)
        pluginEnvAbort.delete(sid) // #148：新轮重置环境拒绝闩
        return
      }
      if (t === 'user/message') {
        turnHadMessage.set(sid, true) // 任何来源的消息都算（裸轮 = 全程零消息）
        const data = event.data as {
          source?: { kind?: string; plugin?: string; form?: string }
          content?: Array<{ type?: string; text?: string }>
        } | undefined
        const src = data?.source
        // v0.40.0 反思轮遮蔽替换说明（surface replace 的 meow 消息）：不是任务消息、
        // 不刷新窗口活跃度、不参与任何门控记账（turnHadMessage 已在上一行记过，无碍）。
        if (isMeowSource(src) && (src as { mask?: unknown } | undefined)?.mask === 'reflect') return
        // #138：真用户插话 = 本轮归属权交还用户。立刻解除插件轮身份、清步数与熔断
        // 状态：此后这一步之后的所有工具步都属于用户任务，不该按整理轮的预算熔断。
        if (src?.kind === 'user') {
          turnRealUser.set(sid, true)
          isPluginTurn.set(sid, false)
          pluginTurnSteps.delete(sid)
          pluginTurnCapAbort.delete(sid)
          pluginEnvAbort.delete(sid) // #148：用户接手的轮不中止
        }
        // 插件自身消息识别（2026-09-05 扩大：原只认 source.kind='plugin'，漏掉两类——
        // ①steer 模式 dream/reflect 指令消息（agent.steer 的 user 帧无 source，含
        // [meow-memory-dream]/[meow-memory-reflect]）；②delegate 打点（session.append
        // ('user/message') 无 source，含【记忆整理标记】等）——实证打点会 touchWindow
        // 把 last_event_time 顶成 dream 时刻：掩盖真实活跃度，且 error 重试窗口被
        // 反复刷新永不超 24h。用户亲手发的消息（source.kind='user'）绝不判 marker，
        // 防引用标记文本误伤。命中 → 指令/打点：不 touchWindow 不刷新活跃度。
        if (src?.kind !== 'user') {
          const msgText = (data?.content ?? [])
            .filter((b) => b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text ?? '')
            .join(' ')
          // #146：整理任务消息只认「无 form + 以标记开头」——快照/通知的正文是完整记忆
          // 条目，引用标记时不得把普通用户轮拉成「插件轮」。旧 delegate 打点（无 source
          // 的【记忆整理标记】等）不是任务消息，保持原全文匹配口径，但同样排除带 form 的。
          const noForm = src?.form === undefined
          const isTaskMessage = noForm && isMeowTaskMessage(src, msgText, [REFLECT_MARKER, DREAM_MARKER])
          const isDelegateMark = noForm && (
            msgText.includes(REFLECT_DELEGATE_MARKER) ||
            msgText.includes(DREAM_DELEGATE_MARKER) ||
            msgText.includes(REFLECT_DONE_DELEGATE_MARKER)
          )
          if (isTaskMessage || isDelegateMark) {
            // #138：本 turn 已被真用户接管 → 后续组推进的 marker 不再把这一轮拉回
            // 「插件轮」（否则用户的活又被计入整理轮预算）。marker 照旧不刷新活跃度。
            if (turnRealUser.get(sid) !== true) {
              isPluginTurn.set(sid, true) // 反思/dream 指令轮或打点
              pluginTurnSteps.delete(sid) // #120：marker 指令消息落盘 = 组边界 → 步数预算重置
              pluginTurnCapAbort.delete(sid)
            }
            return // 不刷新活跃度
          }
        }
      }
      // #148：整理轮里工具被宿主环境在执行前整批拒绝（auto-review 审查器自身超窗）→
      // 首次命中即止损：封存租约（不计数、不推进下一组）、还原主模型、置闩让下一个
      // pre-step 拒绝本步（见 agent/pre-step 顶部）。只管没人接手的插件轮：普通用户轮
      // 的同类报错原样交给模型/用户（#138 同口径）。
      if (t === 'tool/result' && pluginEnvAbort.get(sid) !== true && isPluginTurn.get(sid) === true && turnRealUser.get(sid) !== true && isReviewOverflowResult(event.data)) {
        pluginEnvAbort.set(sid, true)
        let outcome: 'sealed' | 'none' = 'none'
        let restored = false
        if (typeof cwd === 'string' && existsSync(memoryDbPath(cwd, resolved.projectDir))) {
          try {
            outcome = sealDreamForHostRejection(getDb(cwd, resolved.projectDir), sid, cwd, resolved.projectDir)
          } catch {
            /* 封存失败不阻塞止损：租约仍有 30min 过期自愈 */
          }
          restored = restoreMainModelFor(sid)
          try {
            appendFileSync(join(cwd, resolved.projectDir, 'dream-debug.log'), `[${new Date().toISOString()}] dream host-reject abort sid=${shortSessionId(sid)} outcome=${outcome} restored=${restored} (#148)\n`)
          } catch { /* 日志失败不阻塞 */ }
          if (outcome !== 'none') broadcast.broadcast(sid, 'active') // 摘掉 dreaming 呼吸灯
        }
        ctx.logger.warn(`[meow-memory] 整理轮的工具被宿主在执行前拒绝（auto-review 审查器超窗），提前中止本轮、不推进下一组 (#148) sid=${shortSessionId(sid)} outcome=${outcome}`)
      }
      // dream 轮失败即时处理（issue #36 建议二）：宿主的 agent/turn-stopping 只在
      // 「某个 step 成功完成后」发射（dsh-agent-loop turn 循环内唯一发射点，且发射时
      // 本轮 turn/end 还没落日志），首个 step 之前的失败（空 options 装配抛错、
      // pre-step reject 等）永远走不到那里——turn-stopping 的 error 分支对这类失败是
      // 死代码，租约只能等 6h 心跳封顶后被盖章（静默丢记忆）。turn/end 事件在宿主
      // catch/finally 里必然落盘，用在这里兜底：
      // ① 插件轮 error（消息标记已落盘的 dream/reflect 轮）→ handleMemoryTurnFailure；
      // ② 「裸轮」error（本 turn 全程零 user/message）且有活跃 dream 租约 → 同样处理
      //    （dream 任务被 claim 后未及落盘就装配崩溃的形状；窗口此刻非活跃使用场景，
      //    误判代价仅为提前重试一次）。
      if (t === 'turn/end' && (event.data as { reason?: { kind?: string; error?: { code?: unknown; message?: unknown } } | undefined })?.reason?.kind === 'error') {
        const pluginTurn = isPluginTurn.get(sid) === true
        const nakedTurn = turnHadMessage.get(sid) === false // turn/start 已见、其后零消息
        if ((pluginTurn || nakedTurn) && typeof cwd === 'string' && existsSync(memoryDbPath(cwd, resolved.projectDir))) {
          // #106：TRANSPORT（断网/睡眠唤醒补发）是环境性失败，不该烧语义性重试预算
          //（3 次封存）——释放租约不计数，下个 sweep 自动重试（与 dream 轮
          // endReason==='error' 分支的 releaseDream 同语义，v0.26.0 断网教训）。
          // 宿主 dsh-llm-pi-ai 的 classifyPiAiError 把网络类失败统一归码 TRANSPORT；
          // message 正则兜底老宿主可能不填 code 的形状。
          const errCode = String((event.data as { reason?: { error?: { code?: unknown } } })?.reason?.error?.code ?? '')
          const errMsg = String((event.data as { reason?: { error?: { message?: unknown } } })?.reason?.error?.message ?? '')
          const cwFail = isContextWindowError(errCode, errMsg)
          if (errCode === 'TRANSPORT' || (!cwFail && /transport|network|connection|ECONN/i.test(errMsg))) {
            // TRANSPORT/网络类（#106）：瞬态——释放租约不计数，下个 sweep 自动重试
            try {
              getDb(cwd, resolved.projectDir).releaseDream(sid)
              appendFileSync(join(cwd, resolved.projectDir, 'dream-debug.log'), `[${new Date().toISOString()}] dream transport-fail sid=${shortSessionId(sid)} -> released (not counted, #106)\n`)
            } catch { /* 释放失败不阻塞 */ }
            broadcast.broadcast(sid, 'active')
          } else if (cwFail) {
            // #118：context-window/egress-fuse = 持续性环境失败（重试必然复现）。
            // #110 曾定「释放不计数」，#118 实测那是无限重试循环 + 会话卡死在 delegate
            // 模型上——改为计入封存预算（DREAM_MAX_ATTEMPTS 次止损封存），并立即还原
            // 主模型（不还原则普通轮全部 413，「原地卡死」）。
            const restored = restoreMainModelFor(sid)
            const outcome = handleMemoryTurnFailure(getDb(cwd, resolved.projectDir), sid, cwd, resolved.projectDir)
            try {
              appendFileSync(join(cwd, resolved.projectDir, 'dream-debug.log'), `[${new Date().toISOString()}] dream context-window-fail sid=${shortSessionId(sid)} restored=${restored} outcome=${outcome} (#118)\n`)
            } catch { /* 日志失败不阻塞 */ }
            broadcast.broadcast(sid, 'active')
          } else {
            const outcome = handleMemoryTurnFailure(getDb(cwd, resolved.projectDir), sid, cwd, resolved.projectDir)
            if (outcome !== 'none') broadcast.broadcast(sid, 'active') // 摘掉 dreaming 呼吸灯（重试/封存状态由后续 sweep 表达）
          }
        }
      }
      if (isPluginTurn.get(sid)) return // 插件轮内：不 touchWindow
    }
    if (t !== 'user/message' && t !== 'turn/end' && t !== 'assistant/message' && t !== 'tool/result') return
    // 子代理会话不进窗口表/windowIndex：origin==='subagent'（dsh 权威标记，与注入链
    // 同口径）。子代理的记忆活动按归属语义记母窗口名下，自身不是 dream 目标——否则
    // dream fork 出的子代理会话也成待 dream 窗口，dream→再进表→再 dream 递归套娃
    // （2026-09-05 真机实证 8fbc5d59→2f47c15b→63dad87b，depth 无限增长）。
    // 压缩信号处理在上方，不受此 return 影响。
    if (session?.header?.origin === 'subagent') return
    if (typeof sid !== 'string' || typeof cwd !== 'string' || typeof event?.time !== 'number') return
    const now = Date.now()
    const last = lastWindowWrite.get(sid) ?? 0
    if (now - last < 5000) return // 节流：5 秒内同窗口只写一次
    lastWindowWrite.set(sid, now)
    const db = getDb(cwd, resolved.projectDir)
    db.touchWindow(sid, cwd, event.time)
    // dream 状态信号：该会话有新活动 → 若曾 dream 过，推 active（去月亮；client 幂等忽略）。
    const win = db.getWindow(sid)
    if (win !== undefined && win.last_dream_time !== null) broadcast.broadcast(sid, 'active')
    windowIndex.set(sid, cwd)
    persistWindowIndex() // 窗口索引落盘（热重载/重启后恢复）
  })

  // 1) 注入：首轮快照（soul/user/设计原则/导引，仅一次）+ 命中链路（每条真实用户消息都跑）。
  // 首轮判定（真机踩坑 2026-08-16）：不能看 decision.messages[0]——首条用户消息可能与
  // 插件通知消息同批到达（如 user-approval 的 policy 变更通知，source.kind='plugin'），
  // messages[0] 未必是用户消息。正确判定 = 本会话日志里还没有任何 user/message
  // （harness 在 pre-step 之后才 append 当前消息，首条消息时日志必为空）+ 消息列表里
  // 存在真实用户消息（source.kind === 'user'）。
  // 首条消息：先插长期记忆快照，再对同一条消息跑命中链路、命中块跟在快照之后（v0.39.0
  // 起首轮不再豁免命中）。两块都锚在第一条真实用户消息之前——插件通知消息不算数。
  // 进程重启后恢复的会话：日志已有 user/message → 视为首轮已注入，只走命中链路。
  const firstUserHandled = new Set<string>()
  // 热路径 fail-open（2026-09-10）：pre-step 是 async 监听器，插件逻辑抛错会沿
  // agent-loop 传播改变宿主 turn 的错误语义。包装器单独持有 next()——宿主 step
  // 自身的错误原样上抛（abort 语义在内），只有本插件自己的注入/检索失败才吞掉
  // （放弃本轮注入、放行原始 decision，与本插件其余路径的 fail-open 同风格）。
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    // ── #148 环境拒绝止损闩（先于 #120 闸门与 next()：本步请求不发生）──────────
    // 整理轮里工具已被宿主在执行前整批拒绝（session/event 的 tool/result 分支置闩）：
    // 把失败再交还模型只会让它换着法子重试。租约此刻已封存；turn 以 error 收尾后
    // turn/end error 分支再调 handleMemoryTurnFailure 得 'none'，幂等。
    const envHeader = (agent as { session?: { header?: { id?: string; origin?: string } } } | undefined)?.session?.header
    if (typeof envHeader?.id === 'string' && envHeader?.origin !== 'subagent' && pluginEnvAbort.get(envHeader.id) === true) {
      throw new Error('[meow-memory] 整理轮的工具被宿主在执行前拒绝（auto-review 审查器超窗），提前中止本轮、不再重试 (#148)')
    }
    // ── #120 整理轮步数闸门（先于 next()：本步尚未执行）─────────────────────
    // 注入链 fail-open 吞错不影响这里——熔断必须穿透 fail-open，所以闸门放在包装器
    // 顶层、try/catch 之外。熔断时 next() 不调：本步请求不发生，turn 以 error 收尾。
    const capSid = (agent as { session?: { header?: { id?: string } } } | undefined)?.session?.header?.id
    const capWs = typeof capSid === 'string' ? workspaceOfAgent(agent) : null
    const capActive = typeof capSid === 'string'
      && signal?.aborted !== true
      && (agent as { session?: { header?: { origin?: string } } } | undefined)?.session?.header?.origin !== 'subagent'
      && isPluginTurn.get(capSid) === true
      && turnRealUser.get(capSid) !== true // #138：真用户插话过的轮不设上限
    let capN = 0
    if (capActive) {
      // 熔断闩：本组已硬熔断后（宿主理论上会因抛错结束 turn）若 pre-step 再次到达，
      // 继续拒绝每一步，不给退化循环重启预算的机会（重置只走 marker/turn-start）。
      if (pluginTurnCapAbort.get(capSid) === true) {
        throw new Error(`[meow-memory] 整理轮步数硬上限触发（${PLUGIN_TURN_STEP_CAP}+${PLUGIN_TURN_STEP_CAP_GRACE} 步）——提醒收尾后仍持续调用工具，判定模型退化循环，熔断本轮 (#120)`)
      }
      capN = (pluginTurnSteps.get(capSid) ?? 0) + 1
      pluginTurnSteps.set(capSid, capN)
      if (capN > PLUGIN_TURN_STEP_CAP + PLUGIN_TURN_STEP_CAP_GRACE) {
        // 硬熔断：第 cap+1 步已 request-scoped 提醒收尾，再超 GRACE 步仍持续调用工具
        // → 拒绝执行本步（turn error 收尾）。失败计数走 handleMemoryTurnFailure
        //（3 次止损封存）；抛错后宿主 turn/end error 分支会再调一次，无租约时 'none' 幂等。
        pluginTurnSteps.delete(capSid)
        pluginTurnCapAbort.set(capSid, true)
        let outcome: string = 'none'
        if (typeof capWs === 'string' && capWs.length > 0) {
          try { outcome = handleMemoryTurnFailure(getDb(capWs, resolved.projectDir), capSid, capWs, resolved.projectDir) } catch { /* 计数失败不阻塞熔断 */ }
          try {
            appendFileSync(join(capWs, resolved.projectDir, 'dream-debug.log'),
              `[${new Date().toISOString()}] dream step-cap abort sid=${shortSessionId(capSid)} steps=${PLUGIN_TURN_STEP_CAP}+${PLUGIN_TURN_STEP_CAP_GRACE} outcome=${outcome} (#120)\n`)
          } catch { /* 日志失败不阻塞 */ }
          broadcast.broadcast(capSid, 'active') // 摘掉 dreaming 呼吸灯（封存/重试状态由后续 sweep 表达）
        }
        ctx.logger.warn(`[meow-memory] 整理轮步数硬上限触发（${PLUGIN_TURN_STEP_CAP}+${PLUGIN_TURN_STEP_CAP_GRACE} 步）——提醒收尾后仍持续调用工具，判定模型退化循环，熔断本轮 (#120)`)
        throw new Error(`[meow-memory] 整理轮步数硬上限触发（${PLUGIN_TURN_STEP_CAP}+${PLUGIN_TURN_STEP_CAP_GRACE} 步）——提醒收尾后仍持续调用工具，判定模型退化循环，熔断本轮 (#120)`)
      }
    }
    const decision = await next()
    if (capActive && capN === PLUGIN_TURN_STEP_CAP + 1) {
      // 超限提醒（只在恰好第 cap+1 步注入一次；marker 重置后新组可再次触发）：
      // request-scoped 注入「立即收尾」指令（不落会话日志、不落库、不动计数）。
      // 合规模型本步即收尾 → dream 正常推进下一组；退化模型无视提醒 → GRACE 步后硬熔断。
      try {
        if (typeof capWs === 'string' && capWs.length > 0) {
          appendFileSync(join(capWs, resolved.projectDir, 'dream-debug.log'),
            `[${new Date().toISOString()}] dream step-cap steer sid=${shortSessionId(capSid)} step=${PLUGIN_TURN_STEP_CAP + 1}\n`)
        }
      } catch { /* 日志失败不阻塞 */ }
      if (decision?.kind === 'enter' && Array.isArray(decision.messages)) {
        const wrapUp = createUserMessage({
          content: [{ type: 'text', text: `（meow-memory 整理轮已达 ${PLUGIN_TURN_STEP_CAP} 步上限：请立即停止调用工具，直接给出一句简短收尾文本并结束本轮。）` }],
          source: PLUGIN_SOURCE,
        })
        return { ...decision, messages: [...decision.messages, wrapUp] } as typeof decision
      }
    }
    try {
      // preStepInject 内部把 decision 当透传黑盒（any）；出口 cast 回宿主形状。
      return (await preStepInject({ agent, signal }, decision)) as typeof decision
    } catch (e) {
      try {
        ctx.logger.warn(`meow-memory: pre-step 注入失败（fail-open 放行原始消息）: ${e instanceof Error ? e.message : String(e)}`)
      } catch { /* 日志失败不阻塞 */ }
      return decision
    }
  })

  /** 用户消息的纯文本（只取 text 块）：首轮与命中链路的检索词都从这里来。 */
  const userTextOf = (msg: { content?: readonly { type?: string; text?: string }[] }): string => (msg.content ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text ?? '')
    .join(' ')

  /** 关键词命中链路（首轮 / 压缩重注入轮 / 每条消息三条链路共用，v0.39.0 抽出）：对一条
   *  真实用户消息的文本跑命中检索，返回命中注入块；无命中返回 null。
   *  stage 只写进 dream-debug.log 行尾（区分是哪条链路触发的），省略 = 每条消息链路。 */
  const runHitChain = (ws: string, sid: string, text: string, stage?: string): { text: string; injectedIds: string[] } | null => {
    const db = getDb(ws, resolved.projectDir)
    const hit = buildHitInjection(db, ws, sid, text, {
      hitTopK: resolved.hitTopK,
      hitStopwords: resolved.hitStopwords,
      titleMax: resolved.titleMax,
    }, resolved.projectDir)
    try {
      appendFileSync(join(ws, resolved.projectDir, 'dream-debug.log'), `[${new Date().toISOString()}] hit-chain pid=${process.pid} sid=${shortSessionId(sid)} textLen=${text.length} hit=${hit === null ? 'null' : 'yes'}${stage === undefined ? '' : ` stage=${stage}`}\n`)
    } catch { /* 日志失败不阻塞 */ }
    return hit
  }

  // decision 形状来自宿主事件映射，这里透传不重塑（内部只做 kind/messages 只读访问）。
  const preStepInject = async ({ agent, signal }: { agent: any; signal: { aborted: boolean } }, decision: any): Promise<unknown> => {
    const t0 = Date.now()
    if (decision === undefined || decision.kind !== 'enter' || signal.aborted) return decision
    if (decision.messages.length === 0) return decision
    // 子代理不注入（origin === 'subagent'，dsh 权威标记）：它们的 prompt 由母代理提供
    // （如 dsh-femo 的角色上下文）。注意不能只看 parentSession——GUI fork/续写的
    // 主会话也有 parentSession（真机踩坑 2026-08-17：fca10feb 被误判为子代理导致注入全失效）。
    if (agent.session.header.origin === 'subagent') return decision
    registerLiveAgent(agent)
    const sid = sessionIdOfAgent(agent)
    const ws = workspaceOfAgent(agent)

    // 真实用户消息（跳过插件通知等，source.kind='plugin' 的进不来）。
    const userMsgs = decision.messages.filter((m: { source?: { kind?: string } }) => m.source?.kind === 'user')
    if (userMsgs.length === 0) return decision // 工具轮/纯插件消息：不注入

    // 外部记忆库信任门（#64）：.dsh-meow 非本机创建且未信任 → 全部记忆路径暂停
    //（下方重注入/首轮快照/命中链都不会走到）。首个用户消息前插一次性说明（不
    // 读库、不算注入），给出菜单恢复方式（工作区「…」→「信任此工作区的记忆库」）。
    // 信任是活检查：信任后
    // 下一轮即恢复正常注入，无需重启。提示记账在全局注册表（工作区文件可预置，
    // 不能当标记）。
    // #121：目录完全不存在 = 无任何可预置内容，信任门无意义——直接放行（后续
    // getDb 懒建库 → registerCreatedWorkspace 写 created-empty 信任），避免全新
    // 工作区首条消息先误报「外部记忆库」再 14ms 后建库自愈的顺序错位。只判
    // memory.db 不够：「只预置 PROJECT.md、无库」的恶意目录仍须触发信任门（#64
    // 设计意图：建库时目录须为空才给 created-empty）——判目录存在兼顾两者。
    if (ws !== null && isUntrustedMemoryWorkspace(ws) && existsSync(join(ws, resolved.projectDir))) {
      if (!hasExternalNoticeShown(ws)) {
        markExternalNoticeShown(ws)
        try {
          const notice = resolveSlotText('external-memory-notice')
          const rewritten = [...decision.messages]
          rewritten.splice(rewritten.indexOf(userMsgs[0]), 0, createMemoryNoticeMessage(notice))
          ctx.logger.info('meow-memory: external memory library detected — paused until the workspace menu trust action')
          return { ...decision, messages: rewritten }
        } catch {
          /* 提示失败不阻塞：按无提示停用处理 */
        }
      }
      return decision
    }

    // 记忆门控（issue #38/#28）：本窗口「停止读入」或工作区被配置停用 → 跳过全部
    // 注入路径（重注入/首轮快照/引导/命中链）。读的入口统一在此封口。
    if (ws !== null && memoryReadOff(ws, sid)) return decision

    // 压缩重注入（v0.21.0）：compaction/end 成功后置位的待办——下一个含真实用户
    // 消息的请求在消息前注入「长期记忆快照 + 本会话此前查阅过的项目全景」，然后清待办。
    // v0.39.0 起本轮与首轮同款：重注入块之后接着对这条消息跑命中链路，命中块跟在后
    // 面。重注入块先记账（块内已有的条目命中不重复）；压缩释放过 seen，此前命中过的
    // 条目可以再进上下文。待办置位但无可注入内容（库空且项目全空）也一并清除，避免
    // 每个用户消息轮空转重查。
    if (ws && isReinjectPending(ws, sid, resolved.projectDir)) {
      const lastUser = userMsgs[userMsgs.length - 1]
      const db = getDb(ws, resolved.projectDir)
      const reinj = buildReinjection(db, ws, sid, readProjectQueried(ws, sid, resolved.projectDir), {
        hitTopK: resolved.hitTopK,
        titleMax: resolved.titleMax,
        profileMax: resolved.profileMax,
      }, resolved.projectDir)
      clearReinjectPending(ws, sid, resolved.projectDir)
      const hit = runHitChain(ws, sid, userTextOf(lastUser), 'reinject')
      if (reinj !== null || hit !== null) {
        const inserts: ReturnType<typeof createUserMessage>[] = []
        if (reinj !== null) inserts.push(createMemorySnapshotMessage(reinj.text, { kind: 'reinjection', ids: reinj.injectedIds }))
        if (hit !== null) inserts.push(createMemorySnapshotMessage(hit.text, { kind: 'hit', ids: hit.injectedIds }))
        const rewritten = [...decision.messages]
        rewritten.splice(rewritten.indexOf(lastUser), 0, ...inserts)
        if (reinj !== null) ctx.logger.info(`meow-memory: post-compaction memory re-injected (${reinj.text.length} chars)`)
        if (hit !== null) ctx.logger.info(`meow-memory: post-compaction keyword hit injected (${hit.injectedIds.length} entries)`)
        return { ...decision, messages: rewritten }
      }
      return decision
    }

    // 首条用户消息（本进程内每个会话只判定一次）。
    if (!firstUserHandled.has(sid)) {
      firstUserHandled.add(sid)
      let priorUser = 0
      for (const e of sessionEventsOf(agent.session)) {
        const evt = e as { type?: string; data?: { source?: { kind?: string } } }
        if (evt?.type === 'user/message' && evt.data?.source?.kind === 'user') priorUser++
      }
      if (ws) {
        try {
          appendFileSync(join(ws, resolved.projectDir, 'dream-debug.log'), `[${new Date().toISOString()}] pre-step first pid=${process.pid} sid=${shortSessionId(sid)} priorUser=${priorUser} userMsgs=${userMsgs.length}\n`)
        } catch { /* 日志失败不阻塞 */ }
      }
      if (priorUser === 0) {
        // 会话首条消息：先注入长期记忆快照，再对同一条消息跑命中链路（v0.39.0 起首轮不再
        // 豁免命中）。顺序固定 = 快照在前、命中在后，都插在第一条真实用户消息之前（插件
        // 通知消息不算数）；快照先记账，命中检索据此排除快照里已有的全局 rules，同一条
        // 不会注入两遍。
        if (ws) {
          const firstUser = userMsgs[0]
          const db = getDb(ws, resolved.projectDir)
          if (resolved.autoMigrate && existsSync(join(ws, resolved.projectDir, 'PROJECT.md'))) {
            const n = migrateLegacy(db, ws, resolved.projectDir)
            if (n !== null) ctx.logger.info(`meow-memory: migrated legacy PROJECT.md → SQLite (${n} entries)`)
          }
          const firstText = userTextOf(firstUser)
          const injected = buildInjection(db, ws, sid, firstText, {
            hitTopK: resolved.hitTopK,
            titleMax: resolved.titleMax,
            profileMax: resolved.profileMax,
          }, resolved.projectDir)
          // 首建提示（issue #37 增量①）：记忆库还是空的（≈刚创建，没有快照可注入）时，随首轮
          // 注入一条独立通知——库在工作区隐藏目录、误删不 recover，memory_home 可迁出、backup
          // 可兜底。记账 = accessed 痕迹（per-session 至多一次；库有 soul 后 isFresh=false
          // 永久短路）。fail-open：任何失败只跳过提示。
          // 发提示的那一轮不跑命中链路——与下方首次引导同款：一次性提示优先，命中让路
          //（之后的每条消息照常命中）。
          let notice: string | null = null
          if (injected === null) {
            try {
              if (db.isFresh() && !readSeen(ws, sid, resolved.projectDir).has(FIRST_CREATE_NOTICE_SEEN_ID)) {
                markAccessed(ws, sid, [FIRST_CREATE_NOTICE_SEEN_ID], resolved.projectDir)
                notice = resolveSlotText('first-create-notice', { dbPath: join(ws, resolved.projectDir, 'memory.db'), homePath: homedir() })
              }
            } catch {
              notice = null /* 提示失败不阻塞注入链 */
            }
          }
          const hit = notice === null ? runHitChain(ws, sid, firstText, 'first') : null
          if (injected !== null || notice !== null || hit !== null) {
            const inserts: ReturnType<typeof createUserMessage>[] = []
            if (injected !== null) inserts.push(createMemorySnapshotMessage(injected.text, { kind: 'initial', ids: injected.injectedIds }))
            if (notice !== null) inserts.push(createMemoryNoticeMessage(notice))
            if (hit !== null) inserts.push(createMemorySnapshotMessage(hit.text, { kind: 'hit', ids: hit.injectedIds }))
            const rewritten = [...decision.messages]
            rewritten.splice(rewritten.indexOf(firstUser), 0, ...inserts)
            if (injected !== null) ctx.logger.info(`meow-memory: inserted memory snapshot (${injected.text.length} chars) before first user message`)
            if (notice !== null) ctx.logger.info('meow-memory: first-create notice injected (fresh memory.db)')
            if (hit !== null) ctx.logger.info(`meow-memory: first-turn keyword hit injected (${hit.injectedIds.length} entries) before first user message`)
            return { ...decision, messages: rewritten }
          }
        }
        // 首条消息到此为止：不进下方的首次引导（首轮用户往往还没好好说话，判断语言不可靠）
        // 与逐消息命中链路（上面已经跑过）。
        return decision
      }
      // 恢复的会话（日志已有历史消息）：首轮快照由上个进程注入过，只走命中链路。
    }

    // 首次设置引导（v0.19.0）：promptLang 未配置时，在插件生效后的第一条含真实用户
    // 消息的请求前注入设置任务（AI 只依据用户消息判断语言 → 改 patch → 热重载）。
    // 记账 = sessions/<id>.json 的 accessed 痕迹 '__welcomeGuide__'（per-session 至多一次；
    // accessed 不被 releaseSeen 清除，上下文压缩后不会重注入；配置生效后 promptLang
    // 有值 → 本分支永久短路）。首轮消息不进这里（首轮分支上方已 return——装插件场景
    // 会话早已过首轮，且首轮用户往往还没好好说话，判断语言不可靠）。
    // 作为独立的插件通知消息注入，不改写人类 user 消息。
    if (resolved.promptLang === undefined && ws) {
      const seen = readSeen(ws, sid, resolved.projectDir)
      if (!seen.has(WELCOME_GUIDE_SEEN_ID)) {
        const lastUser = [...decision.messages].reverse().find((m: { source?: { kind?: string } }) => m.source?.kind === 'user')
        if (lastUser !== undefined) {
          markAccessed(ws, sid, [WELCOME_GUIDE_SEEN_ID], resolved.projectDir)
          const guide = resolveSlotText('welcome-guide', { homePath: homedir() })
          const rewritten = [...decision.messages]
          rewritten.splice(rewritten.indexOf(lastUser), 0, createMemoryNoticeMessage(guide))
          ctx.logger.info('meow-memory: first-run lang guide injected as independent notice (promptLang unset)')
          return { ...decision, messages: rewritten }
        }
      }
    }

    // 命中链路（每条消息）：每条含真实用户消息的请求都跑关键词检索命中（top-K）——首轮
    // 与压缩重注入轮在上方各自的分支里已经跑过并 return，这里是其余的每一轮。
    // 工具轮/子步骤的请求消息不含真实用户消息 → 不触发；命中 id 记入已见，不再重复。
    if (ws) {
      const lastUser = [...decision.messages].reverse().find((m: { source?: { kind?: string } }) => m.source?.kind === 'user')
      if (lastUser !== undefined) {
        const hit = runHitChain(ws, sid, userTextOf(lastUser))
        if (hit !== null) {
          const rewritten = [...decision.messages]
          rewritten.splice(rewritten.indexOf(lastUser), 0, createMemorySnapshotMessage(hit.text, { kind: 'hit', ids: hit.injectedIds }))
          return { ...decision, messages: rewritten }
        }
      }
      if (Date.now() - t0 > 10) perf(`pre-step hit ${Date.now() - t0}ms sid=${shortSessionId(sid)}`) // 热路径超 10ms 有鬼
    }
    return decision
  }

  // 2) turn 结束：dream 轮推进 / 自动反思。
  // 同 pre-step 的 fail-open：同步监听器里抛错（如 advanceDream→steer、DB 读）不允许
  // 改变宿主 turn 收尾语义，吞掉记日志（dream 租约有过期自愈兜底，不会因此卡死）。
  // 反思排队判重（issue #19）：sendMemoryTurn 走 followup 把反思排进「下一轮」，它不在
  // 本 turn 的事件流里，于是 scanTurn().sawReflect 在本 turn 收尾期间恒为 false。0.26.0
  // 起 turn-stopping 在一次收尾窗口内会触发多次（每个 step 收尾、被其它插件 steer 续命
  // 后再触发），每次都再排一条，排 N 条就被后面 N 个 turn 依次消费——真机实测同一反思
  // 连发 4 次，每次都要模型回一句「无需记忆」，白烧 token。
  // 判重键取宿主事件载荷里的 turn（agent/turn-stopping: { agent, turn, signal }）：同一
  // turn 只排一条；反思轮真正跑起来后 sawReflect=true 自然清账；换 turn 键值不同自动放行
  // ——不会像布尔闩那样在「排了却没跑」时永久卡死。载荷无 turn 的宿主退回旧行为。
  const reflectQueuedTurn = new Map<string, number>()
  const MAX_REFLECT_TRACKED = 512
  // #145：子代理树还在跑时不起反思，改记一笔「欠一次」。DSH 的 subagent / subagent_fork
  // 工具立即返回：主轮先结束并触发 turn-stopping，子代理在后台继续——此时排出来的反思
  // 轮会与还在工作的子代理交错，而且只看到半截任务（报告人 5 天 17 次自动反思有 10 次
  // 如此）。欠账在之后每个主轮结束时复核：子代理树已空 → 立即补做（不再要求重新凑满
  // reflectTurns）；仍忙 → 继续挂着；拖过 REFLECT_DEFER_MAX_MS 仍忙 → 照付。
  // 值 = 欠账记下的时刻（ms），只记一次不累加。读不到 subagents 服务的宿主走旧逻辑。
  const reflectDeferred = new Map<string, number>()
  /** 子代理树里还没结算的成员数（启动中 / 在跑 / 在停 / 带未处理输入的驻留；根不占名额，
   *  结算即归还——rc.4 dsh-subagent `manager.capacityOf` 实证）。读不到服务 / 抛错（如
   *  agent 不是活体）→ null，调用方按旧逻辑放行。 */
  const subagentTreeRunning = (agent: unknown): number | null => {
    try {
      const svc = typeof ctx.get === 'function' ? (ctx.get('subagents') as { capacityOf?: unknown } | undefined) : undefined
      if (typeof svc?.capacityOf !== 'function') return null
      const running = Number((svc as { capacityOf: (caller: unknown) => { running?: unknown } }).capacityOf(agent)?.running)
      return Number.isFinite(running) && running > 0 ? running : 0
    } catch {
      return null // fail-open：按旧逻辑（不看子代理）
    }
  }

  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    try {
      turnStoppingCore(agent, turn)
    } catch (e) {
      try {
        ctx.logger.warn(`meow-memory: turn-stopping 处理失败（已忽略）: ${e instanceof Error ? e.message : String(e)}`)
      } catch { /* 日志失败不阻塞 */ }
    }
  })

  // #154：分支会话一就绪，先把从母会话继承来、还没被消费的记忆任务（反思 / dream）
  // 从收件箱移除——入队事件落在分支切点内、消费事件在切点外，子会话会把早已完成的任务
  // 再跑一遍。宿主在 agent/created 的监听器全部结束前不放行排队中的输入，清理必然赶在
  // 任务被认领之前（见 inherited-tasks.ts）。监听器绝不抛：这个事件一抛，宿主会判定
  // 整个 agent 创建失败。
  // #171：同一时机顺手把「卡在 delegate 路由」的会话切回主模型（设置面板一打开就显示正确，
  // 不用等用户先发一条消息）。实现在下方 delegate 段（要用到 spec 与配对表），未配
  // delegate.model 时保持 undefined。
  let healDelegateOnCreated: ((agent: EffortAgentLike) => void) | undefined
  ctx.on('agent/created', async (payload: { agent?: unknown; signal?: AbortSignal }) => {
    try {
      const removed = await purgeInheritedMemoryTasks(payload?.agent, payload?.signal)
      if (removed > 0) {
        const sid154 = sessionIdOfAgent((payload?.agent ?? {}) as { session?: { header?: SessionHeaderLike } })
        ctx.logger.info(`meow-memory: removed ${removed} inherited memory task(s) from forked session ${shortSessionId(sid154)} (#154)`)
      }
      if (healDelegateOnCreated !== undefined && payload?.agent !== undefined) {
        const created = payload.agent as EffortAgentLike
        if (created.session?.header?.origin !== 'subagent') healDelegateOnCreated(created)
      }
    } catch (e) {
      try {
        ctx.logger.warn(`meow-memory: inherited memory task cleanup failed（已忽略）: ${e instanceof Error ? e.message : String(e)}`)
      } catch { /* 日志失败不阻塞 */ }
    }
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- agent 形状来自宿主事件映射，透传不重塑
  const turnStoppingCore = (agent: any, turn?: number): void => {
    const t0 = Date.now()
    if (agent.session.header.origin === 'subagent') return // 子代理不参与（origin 权威判定）
    registerLiveAgent(agent)
    const sidTs = sessionIdOfAgent(agent)
    // #110 复测问题 3 的根治之一：memory 任务轮**收尾时**就把主模型 select 回去——
    // 下一轮第 1 步的 current() 读到主模型，恢复不再晚一步（此前恢复只在下一个
    // 普通请求的 pre-step 里发生）。用户在轮内改选过模型（current ≠ delegate 路由）
    // 则不动，配对留给 pre-step 路径按 #71 守卫判断放行。
    if (delegateRestore.has(sidTs) && typeof (agent as { model?: { select?: unknown } }).model?.select === 'function') {
      try {
        const remembered = delegateRestore.get(sidTs)!
        const cur = mainRouteOf((agent as unknown as { model: { current: () => ModelRoute | undefined } }).model.current() ?? {})
        if (cur.provider === remembered.route.provider && cur.model === remembered.route.model) {
          ;(agent as unknown as { model: { select: (s: ModelRoute) => void } }).model.select({
            provider: remembered.main.provider,
            model: remembered.main.model,
            ...(remembered.main.reasoningEffort === undefined ? {} : { reasoningEffort: remembered.main.reasoningEffort }),
          })
          delegateRestore.delete(sidTs)
          ctx.logger.info(`meow-memory: restore main model ${remembered.main.provider}/${remembered.main.model} at memory turn end (#110)`)
        }
        // cur ≠ delegate 路由 = 用户轮内改选：不还原、配对保留，pre-step 路径按 #71 放行
      } catch { /* select 不可用：pre-step 路径兜底 */ }
    }
    const endReason = lastTurnEndReason(sessionEventsOf(agent.session))
    const dreamTurn = wasDreamTurn(sessionEventsOf(agent.session))
    const wsTs = workspaceOfAgent(agent)
    if (wsTs) {
      try {
        appendFileSync(join(wsTs, resolved.projectDir, 'dream-debug.log'), `[${new Date().toISOString()}] turn-stopping pid=${process.pid} sid=${shortSessionId(sidTs)} reason=${endReason ?? 'none'} wasDream=${dreamTurn}\n`)
      } catch { /* 日志失败不阻塞 */ }
    }
    // 用户按停止（aborted/interrupted）：不反思、不推进下一组；但 dream 轮必须立即收尾，
    // 否则 DB 租约残留，窗口要等租约过期（30min）才能再 dream。
    if (endReason === 'aborted' || endReason === 'interrupted') {
      if (dreamTurn) abortDream(agent, resolved.projectDir, signalDreamState)
      return
    }
    if (dreamTurn) {
      if (endReason === 'error') {
        // steer 模式 dream 轮执行失败，按错误类别分流（#118）：
        // - TRANSPORT/网络类 = 瞬态：释放租约不计数，下个 sweep 自动重试（#106，
        //   2026-09-05 教训：断网封存会让一次故障永久吞掉窗口的 dream）；
        // - context-window/egress-fuse 类 = 持续性环境失败：计入封存预算（3 次止损），
        //   与 session/event error 分支同口径——双路径谁先到谁计数，另一方租约已放
        //   返回 'none'，恰好计一次。主模型还原在上方 #110 收尾块已完成。
        const err = lastTurnErrorInfo(sessionEventsOf(agent.session))
        if (wsTs && sidTs && err !== null && isContextWindowError(err.code, err.message)) {
          try { handleMemoryTurnFailure(getDb(wsTs, resolved.projectDir), sidTs, wsTs, resolved.projectDir) } catch { /* 兜底 */ }
          return
        }
        try {
          if (wsTs && sidTs) getDb(wsTs, resolved.projectDir).releaseDream(sidTs)
        } catch { /* 释放失败不阻塞（租约 30min 过期自愈兜底） */ }
        return
      }
      advanceDream(agent, resolved.projectDir, signalDreamState, resolved.dream.rulesReviewDays) // dream 轮：推进下一组或收尾（含孤儿收尾）
      return
    }

    // 窗口/工作区整理门控（issue #38/#28）：「跳过整理」或工作区停用 → 自动反思一并
    // 挡下（手动 /dream 不受限，手动=明确意愿）。dream 轮推进在上方分支已处理，不受此守卫影响。
    // 外部记忆库信任门（#64）：未信任的工作区连库都不该读——自动反思同挡。
    if (wsTs !== null) {
      try {
        if (isUntrustedMemoryWorkspace(wsTs) || workspaceDisabled(wsTs) || (existsSync(memoryDbPath(wsTs, resolved.projectDir)) && getDb(wsTs, resolved.projectDir).getMemoryScope(sidTs).dream)) return
      } catch {
        /* 门控读失败：放行（fail-open 同风格） */
      }
    }
    if (!resolved.reflect) return
    const ws = workspaceOfAgent(agent)
    if (!ws) return
    const { sawToolCall, lastToolName, sawReflect, turnText } = scanTurn(sessionEventsOf(agent.session))
    if (sawReflect) {
      reflectQueuedTurn.delete(sidTs) // 本 turn 已反思过（含反思轮自身结束）：排队痕迹用完即清
      reflectDeferred.delete(sidTs) // 欠的反思真跑过了：清账（#145）
      // v0.40.0 反思轮遮蔽：收尾这一拍（所有产出已落日志、下一条 prompt 还没开始拼）
      // 把整轮内容从模型可见 surface 遮掉，只留简短说明（抬头 + 记忆工具调用）。
      // 只遮反思轮（dream 分支在上方已处理）。开关默认开、热读；失败/旧宿主降级为现状。
      if (resolved.maskReflect) {
        try {
          const outcome = maskReflectTurn(agent.session)
          if (outcome.masked) {
            ctx.logger.info(`meow-memory: reflect turn masked sid=${shortSessionId(sidTs)} turn=${outcome.turn ?? '?'} segments=${outcome.segments}`)
            if (outcome.turn !== undefined) {
              try {
                markMaskedReflectTurn(ws, sidTs, outcome.turn, resolved.projectDir)
              } catch { /* 落盘失败只影响横条提示，不阻塞 */ }
            }
          }
        } catch (e) {
          try {
            ctx.logger.warn(`meow-memory: reflect mask failed（已忽略）: ${e instanceof Error ? e.message : String(e)}`)
          } catch { /* 日志失败不阻塞 */ }
        }
      }
      return
    }
    // 本 turn 已经排过一条（followup 排在 next-turn，事件流里还看不见）→ 不再重复排（issue #19）
    if (turn !== undefined && reflectQueuedTurn.get(sidTs) === turn) return
    const volunteered = lastToolName !== undefined && lastToolName.startsWith('memory_')
    const deferredAt = reflectDeferred.get(sidTs)
    if (deferredAt === undefined) {
      if (!sawToolCall) return // 纯聊天轮，不反思
      if (volunteered) return // 已主动记忆
      if (consecutiveToolSteps(sessionEventsOf(agent.session)) < resolved.reflectTurns) return // 单任务内连续工具 step 不足
    } else if (volunteered) {
      reflectDeferred.delete(sidTs) // 补做轮里 AI 已主动记忆 → 欠账视作已还（#145）
      return
    }
    // #145：子代理树还有没结算的成员 → 本轮不排反思。欠账只在首次达标时记一笔（不累加），
    // 已有欠账的轮不再要求凑满 reflectTurns；欠账拖过上限仍忙 → 照付，免得常驻/挂死的
    // 子代理把这个会话的自动反思长期挡掉。
    const running = subagentTreeRunning(agent)
    if (running !== null && running > 0 && (deferredAt === undefined || !reflectDeferExpired(deferredAt, Date.now()))) {
      if (deferredAt === undefined) {
        reflectDeferred.set(sidTs, Date.now())
        // 进程级 Map 兜底上限：只保最近 MAX_REFLECT_TRACKED 个会话（Map 保留插入序）。
        while (reflectDeferred.size > MAX_REFLECT_TRACKED) {
          const oldest = reflectDeferred.keys().next().value
          if (oldest === undefined) break
          reflectDeferred.delete(oldest)
        }
        ctx.logger.info(`meow-memory: reflect deferred: subagent tree busy (running=${running}) sid=${shortSessionId(sidTs)} (#145)`)
        try { appendFileSync(join(ws, resolved.projectDir, 'dream-debug.log'), `[${new Date().toISOString()}] reflect defer sid=${shortSessionId(sidTs)} running=${running} turn=${turn ?? 'none'} (#145)\n`) } catch { /* 日志失败不阻塞 */ }
      }
      return
    }
    const message = buildReflectMessage(ws, turnText, resolved.projectDir)
    // 反思任务送主会话独立新轮（v0.24 拍板进主会话；2026-09-10 起走 followup 另起
    // 一轮——steer 延续同 turn 会把 AI 的工作汇报顶成中间步骤，见 sendMemoryTurn）。
    // 换模型由下方 agent/request waterfall 承接——本 turn 带 REFLECT_MARKER 时自动覆盖模型。
    if (sendMemoryTurn(agent, message, ws, resolved.projectDir, `reflect sid=${shortSessionId(sidTs)}`)) {
      if (deferredAt !== undefined) reflectDeferred.delete(sidTs) // 欠账已付（发送成功才算）
      if (turn !== undefined) {
        reflectQueuedTurn.set(sidTs, turn)
        // 进程级 Map 兜底上限：只保最近 MAX_REFLECT_TRACKED 个会话（Map 保留插入序）。
        while (reflectQueuedTurn.size > MAX_REFLECT_TRACKED) {
          const oldest = reflectQueuedTurn.keys().next().value
          if (oldest === undefined) break
          reflectQueuedTurn.delete(oldest)
        }
      }
      ctx.logger.info(deferredAt === undefined
        ? `meow-memory: reflect sent as standalone turn after ${resolved.reflectTurns}+ tool turns`
        : `meow-memory: reflect sent as deferred turn sid=${shortSessionId(sidTs)} running=${running ?? 'n/a'} waited=${Math.round((Date.now() - deferredAt) / 1000)}s (#145)`)
    } else {
      ctx.logger.warn('meow-memory: reflect 发送失败（本轮不反思，下轮重试）')
    }
    if (Date.now() - t0 > 20) perf(`turn-stopping slow ${Date.now() - t0}ms`)
  }

  // 2.5) 整理任务换模型（agent/request waterfall，dsh 官方单请求模型覆盖扩展点）：
  //   配置了 delegate.model 时，本会话「反思轮/梦境轮」的请求把 provider/model 覆盖为
  //   配置值，其余请求（正常对话/工具轮）原样放行——领取时换上、轮次结束自动换回。
  // 真机时序（dsh-agent-loop preStep / turn / step，DSH 0.3–0.4 源码核对）：
  //   inbox.claim() 同步逐个 emit agent/inbox/claimed({ agent, message, turn })
  //   → model.current() 拍本步 selection 快照（pre-step 里再 select 改不了本步 selection）
  //   → agent/pre-step waterfall（此刻 claimed 的 user/message 尚未写进 session 事件流；
  //     prepareRequest 的 agent/request 也早于 user/message 落盘；压缩可在 waterfall 内
  //     先写 compaction/* 事件）→ step() 落 user/message + request/header。
  // 旧实现的三个错位因此叠加成「反思轮后永久卡在 delegate 模型」：
  //   1) 入队即 select 发生在上一轮 turn-stopping，往上一轮末尾写了一条 delegate 的
  //      model/selection，userSelectedAfterOverride 回扫必把它误判成「用户手动改选」；
  //   2) 整理轮第 1 步 pre-step 时反思指令 user/message 还没落盘，isMemoryTaskTurn(events)
  //      判 false → 走进恢复分支并提前 delete(delegateRestore)；
  //   3) 第 2 步 isMemoryTaskTurn 变 true 时重新 rememberOverride，把当前已是 delegate 的
  //      current() 当成 main 记下 → 轮末 select(main) 变成「恢复成 delegate 自己」的 no-op。
  // 正解（与 #142 档位隔离同架构）：
  //   - 切模型只放 agent/inbox/claimed（claim 内、model.current() 之前）；
  //   - 是否整理轮按「本 turn claim 到的消息类别」记录（`${sid}:${turn}` → memory/ordinary），
  //     同轮出现普通消息立即按普通轮处理并当场还原；
  //   - 还原放 turn-stopping / turn/end / idle / 普通消息 claim，守卫统一为 current() 仍等于
  //     delegate 路由才 select 回 main（用户中途手动改选绝不覆盖）。
  // 配对只在内存里，而 select 写下的 model/selection 是持久化的：配对一丢（0.44 遗留 / 整理轮
  // 中途热重载或重启，#114）会话就永久停在 delegate。#171 起下一条普通消息被 claim 时（以及
  // 会话被 agent/created 打开时）按日志回扫自愈，见 stuckDelegateRoute。
  // 无 model.select 的旧宿主走下方 agent/request。
  // #71：sid → 主模型路由 + 我们写下的 delegate 路由（配对保存，避免把 delegate 当主模型）。
  const delegateRestore = new Map<string, { main: ModelRoute; route: ModelRoute; agent?: EffortAgentLike }>()
  const MAX_DELEGATE_TRACKED = 512
  const rememberOverride = (sid: string, main: ModelRoute, route: ModelRoute, agent?: EffortAgentLike): void => {
    if (sid === 'unknown') {
      // #114 场景二：无会话 id 时配对记不了，恢复无从谈起——至少留一条可自查的日志
      ctx.logger.info('meow-memory: delegate override skipped (session id unknown) — restore pairing not recorded (#114)')
      return
    }
    const prev = delegateRestore.get(sid)
    if (prev === undefined) {
      delegateRestore.set(sid, { main, route, ...(agent === undefined ? {} : { agent }) })
    } else {
      // 「首个完整者为准」：首次覆盖前记下的 main 才是真主模型；后续 current() 已是 delegate
      // 路由，绝不能覆盖 prev.main。仅当 prev.main 不完整时才用新的补全。
      const complete = (r: ModelRoute): boolean => r.provider !== undefined && r.model !== undefined
      delegateRestore.set(sid, {
        main: complete(prev.main) ? prev.main : complete(main) ? main : prev.main,
        route: prev.route,
        ...(prev.agent !== undefined ? { agent: prev.agent } : agent !== undefined ? { agent } : {}),
      })
    }
    while (delegateRestore.size > MAX_DELEGATE_TRACKED) {
      const oldest = delegateRestore.keys().next().value
      if (oldest === undefined) break
      delegateRestore.delete(oldest)
    }
  }
  /** #118：把会话从 delegate 路由还原回主模型（工具拒绝/超窗止损分支调用）。守卫同轮末还原：
   *  仅 current() 仍为 delegate 路由时 select 回 main；agent 句柄优先取 live agent，回落到记录时的引用。 */
  const restoreMainModelFor = (sid: string): boolean => {
    const remembered = delegateRestore.get(sid)
    if (remembered === undefined) return false
    const live = getLiveAgent(sid) as EffortAgentLike | undefined
    const agent = live ?? remembered.agent
    if (agent === undefined || typeof agent.model?.select !== 'function' || typeof agent.model?.current !== 'function') return false
    try {
      const cur = mainRouteOf(agent.model.current() ?? {})
      if (cur.provider === remembered.route.provider && cur.model === remembered.route.model) {
        agent.model.select({
          provider: remembered.main.provider,
          model: remembered.main.model,
          ...(remembered.main.reasoningEffort === undefined ? {} : { reasoningEffort: remembered.main.reasoningEffort }),
        })
        delegateRestore.delete(sid)
        ctx.logger.info(`meow-memory: restore main model ${remembered.main.provider}/${remembered.main.model} after memory-turn failure (#118)`)
        return true
      }
      return false
    } catch { return false }
  }
  // ── 按 turn 记录 claim 到的消息类别（整理任务消息 vs 普通消息）──────────────────────
  const turnClaims = new Map<string, { memory: boolean; ordinary: boolean }>()
  const turnClaimKey = (sid: string, turn: number): string => `${sid}:${turn}`
  const noteTurnClaim = (sid: string, turn: number | undefined, memory: boolean): void => {
    if (typeof turn !== 'number' || !Number.isFinite(turn) || sid === 'unknown') return
    const key = turnClaimKey(sid, turn)
    const prev = turnClaims.get(key)
    const next = { memory: (prev?.memory ?? false) || memory, ordinary: (prev?.ordinary ?? false) || !memory }
    turnClaims.delete(key)
    turnClaims.set(key, next)
    while (turnClaims.size > MAX_DELEGATE_TRACKED * 4) {
      const oldest = turnClaims.keys().next().value
      if (oldest === undefined) break
      turnClaims.delete(oldest)
    }
  }
  /** 本 turn 已知 claim 内容时返回是否纯整理轮；无 claim 记录（或 payload 无 turn）返回 undefined。 */
  const claimedMemoryTurnOf = (sid: string, turn: number | undefined): boolean | undefined => {
    if (typeof turn !== 'number' || !Number.isFinite(turn)) return undefined
    const e = turnClaims.get(turnClaimKey(sid, turn))
    return e === undefined ? undefined : e.memory && !e.ordinary
  }
  const clearTurnClaimsForSession = (sid: string): void => {
    const prefix = `${sid}:`
    for (const k of turnClaims.keys()) {
      if (k.startsWith(prefix)) turnClaims.delete(k)
    }
  }

  // ── #142：同模型「只换思考档位」的隔离 + delegate 路由的公共还原收尾 ──
  const pendingEffort = new Map<string, { agent: EffortAgentLike; main: ModelRoute }>()
  const ordinaryBatch = new Set<string>()
  const finishEffort = (sid: string): void => {
    const saved = pendingEffort.get(sid)
    if (saved === undefined) return
    const current = saved.agent.model?.current?.()
    // 用户在整理期间自己改过档位 → 以用户为准，不覆盖
    if (
      current !== undefined &&
      current.provider === saved.main.provider &&
      current.model === saved.main.model &&
      current.reasoningEffort === resolved.delegate.effort
    ) {
      saved.agent.model?.select?.(saved.main)
    }
    pendingEffort.delete(sid)
  }
  /** 还原 delegate 路由（turn-stopping / turn/end / idle / 普通消息 claim 调用）。
   *  current() 不在 delegate 路由（用户已手动改选）时不写 select、照常清账；
   *  select 抛错（会话暂不可写等）则**配对保留**，留给下一个还原点重试——先清账再 select
   *  的话一次失败就把配对丢了，会话永久停在 delegate（#171）。 */
  const finishDelegateRoute = (sid: string): void => {
    const saved = delegateRestore.get(sid)
    if (saved === undefined) return
    // legacy waterfall 宿主（无 model.select）：覆盖未持久化到会话选择，但 request/header 的
    // lastUsed 会变成 delegate 路由，留给下一轮非整理轮的 agent/request 对照 config 还原并清账。
    if (saved.agent !== undefined && (saved.agent.model?.select === undefined || saved.agent.model.current === undefined)) return
    const agent = saved.agent
    if (agent?.model?.current === undefined || agent.model.select === undefined) return
    try {
      const cur = agent.model.current()
      if (cur !== undefined && cur.provider === saved.route.provider && cur.model === saved.route.model) {
        agent.model.select({
          provider: saved.main.provider,
          model: saved.main.model,
          ...(saved.main.reasoningEffort === undefined ? {} : { reasoningEffort: saved.main.reasoningEffort }),
        })
        ctx.logger.info(`meow-memory: restore main model ${saved.main.provider}/${saved.main.model} after memory task turn`)
      }
    } catch { return /* select 失败：配对保留，turn/end / idle / 下一条普通消息再试 */}
    delegateRestore.delete(sid)
  }
  /** #171：会话是否「卡在 delegate 路由」且配对已丢——0.44 及更早版本遗留的卡死会话（升级后
   *  没有配对可还原），或整理轮进行中插件热重载 / 宿主重启（内存配对全丢，而 select 写下的
   *  model/selection 是持久化的）。只看会话日志：
   *  1. 日志里最后一条 model/selection 必须就是 delegate 路由——之后用户改选过任何别的模型都以
   *     用户为准，直接不算；
   *  2. 从它往前一条一条 selection 收拢同为 delegate 路由的（升级后再跑整理轮，0.45 的「只换
   *     档位」分支会在轮末再写一条同路由的 selection，不能只看最后一条），遇到「用户亲手写的」
   *     就停在它之前。用户亲手写的 = 写在空闲窗口里（紧挨着 turn/end）、刚结束的不是整理轮
   *     （插件自己的收尾还原永远紧挨着整理轮的 turn/end）、且与之前的 request/header 同路由
   *     （不是真正换模型——0.44 的空闲 dream 是定时器在会话空闲时发起的，也写在空闲窗口，但
   *     它是真正的换模型）；
   *  3. 收拢出的串首（最初那次切换）要过两条，缺一不认：
   *     ① 落在某个 turn 内部（前面最近的边界是 turn/start），或者是一次真正的路由切换。插件只在
   *        整理任务被 claim 的那一刻切模型（0.45 在 turn/start 之后、消息落盘之前；0.44 反思在
   *        上一轮收尾里、turn/end 之前；0.44 空闲 dream 落在两条 turn 之间）。同模型只换档位的
   *        模式例外不成立：用户随手改档位写的 selection 路由天然等于 delegate 路由；
   *     ② 它之后第一条真正的用户消息是本插件的整理任务消息（无 form、以标记开头）——用户亲手
   *        把主模型改成 delegate 同款、之后照常聊天的，后面跟的是普通消息。
   *  还原目标：串首之前紧挨着的那条 selection 若是用户亲手写的，就是它（用户最近一次明确的选择，
   *  可能比任何 request/header 都新）；否则取串首之前最近一次 request/header（显式 effort 一并
   *  还原；adapter 默认的 effort 按宿主规则省略）。返回 null = 不像卡死 / 目标不可知，不动。 */
  const stuckDelegateRoute = (agent: EffortAgentLike): { stuck: ModelRoute; main: ModelRoute } | null => {
    // 配置在下方 delegate 段解析；这里只取路由（modelSpec 为空 = 没配 delegate.model，调用方不会进来）
    const spec = resolved.delegate.modelSpec
    if (spec === undefined || spec.model === undefined) return null
    try {
      const events = sessionAllEvents(agent.session)
      type SelEvent = { type?: string; data?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } }
      type MsgEvent = { type?: string; data?: { source?: { kind?: unknown; form?: unknown; mask?: unknown } | undefined; content?: Array<{ type?: string; text?: unknown }> | undefined } }
      const typeAt = (i: number): string | undefined => (events[i] as { type?: string } | undefined)?.type
      const selectionAt = (i: number): ModelRoute | null => {
        const sel = (events[i] as SelEvent | undefined)?.data
        return typeAt(i) === 'model/selection' && typeof sel?.provider === 'string' && typeof sel.model === 'string'
          ? mainRouteOf(sel as ModelRoute)
          : null
      }
      const isDelegateRoute = (r: ModelRoute): boolean => r.model === spec.model && (spec.provider === undefined || r.provider === spec.provider)
      /** i 之前（不含）最近一条 model/selection 的下标。 */
      const prevSelection = (i: number): number => {
        for (let j = i; j >= 0; j--) if (typeAt(j) === 'model/selection') return j
        return -1
      }
      /** i 之前（不含）最近一次 request/header 的路由。 */
      const headerBefore = (i: number): ModelRoute | null => {
        for (let j = i; j >= 0; j--) {
          if (typeAt(j) !== 'request/header') continue
          const cfg = (events[j] as { data?: { header?: { config?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown }; adapterDefaults?: { reasoningEffort?: unknown } } } })?.data?.header
          if (typeof cfg?.config.provider !== 'string' || typeof cfg.config.model !== 'string') return null
          const effort = cfg.adapterDefaults?.reasoningEffort === true ? undefined : cfg.config.reasoningEffort
          return mainRouteOf({ provider: cfg.config.provider, model: cfg.config.model, ...(effort === undefined ? {} : { reasoningEffort: String(effort) }) })
        }
        return null
      }
      /** (from, to) 内第一条「真正的」用户消息的下标（跳过快照 / 通知 / 换模型提示 / 遮蔽说明）；没有返回 -1。 */
      const firstRealMessage = (from: number, to: number): number => {
        for (let i = from; i < to; i++) {
          if (typeAt(i) !== 'user/message') continue
          const src = (events[i] as MsgEvent | undefined)?.data?.source
          if (src !== undefined && src !== null && typeof src === 'object' && (src.form !== undefined || src.mask !== undefined)) continue
          return i
        }
        return -1
      }
      const isTaskMessage = (i: number): boolean => {
        const e = events[i] as MsgEvent | undefined
        const text = (e?.data?.content ?? [])
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text as string)
          .join(' ')
        return isMeowTaskMessage(e?.data?.source, text, [REFLECT_MARKER, DREAM_MARKER])
      }
      /** i 是否在空闲窗口里（前面最近的边界是 turn/end，或者前面还没有任何 turn）。 */
      const inIdleWindow = (i: number): boolean => {
        for (let j = i - 1; j >= 0; j--) {
          const t = typeAt(j)
          if (t === 'turn/end') return true
          if (t === 'turn/start') return false
        }
        return true
      }
      /** 紧挨在 i 之前结束的那一轮是否整理轮（i 不在空闲窗口时无意义，返回 false）。 */
      const taskTurnBefore = (i: number): boolean => {
        let turnEnd = -1
        for (let j = i - 1; j >= 0; j--) {
          const t = typeAt(j)
          if (t === 'turn/end') { turnEnd = j; break }
          if (t === 'turn/start') return false
        }
        if (turnEnd < 0) return false
        let turnStart = -1
        for (let j = turnEnd - 1; j >= 0; j--) {
          if (typeAt(j) === 'turn/start') { turnStart = j; break }
        }
        const msg = firstRealMessage(turnStart + 1, turnEnd)
        return msg >= 0 && isTaskMessage(msg)
      }
      /** 第 i 条 selection 是否「用户亲手写的」：空闲时、普通轮之后、同路由（只是改档位）。 */
      const userWritten = (i: number): boolean => {
        const sel = selectionAt(i)
        if (sel === null || !inIdleWindow(i) || taskTurnBefore(i)) return false
        const before = headerBefore(i)
        return before === null || (before.provider === sel.provider && before.model === sel.model)
      }
      // 1. 最后一条 selection 必须是 delegate 路由
      const last = prevSelection(events.length - 1)
      const sel = last < 0 ? null : selectionAt(last)
      if (sel === null || !isDelegateRoute(sel)) return null
      // 2. 往前收拢到用户亲手写的那条之前
      let first = last
      for (let p = prevSelection(first - 1); p >= 0; p = prevSelection(first - 1)) {
        const r = selectionAt(p)
        if (r === null || !isDelegateRoute(r) || userWritten(p)) break
        first = p
      }
      const start = selectionAt(first) as ModelRoute
      // 还原目标
      const boundary = prevSelection(first - 1)
      const main = boundary >= 0 && userWritten(boundary) ? selectionAt(boundary) : headerBefore(first)
      if (main === null) return null
      // 3.① turn 内部，或真正的路由切换
      const insideTurn = !inIdleWindow(first)
      const realSwitch = main.provider !== start.provider || main.model !== start.model
      if (!insideTurn && !realSwitch) return null
      // 3.② 之后第一条真正的用户消息必须是整理任务消息
      const nextMsg = firstRealMessage(first + 1, events.length)
      if (nextMsg < 0 || !isTaskMessage(nextMsg)) return null
      return { stuck: start, main }
    } catch { return null }
  }
  /** #171：把卡在 delegate 路由、配对又丢了的会话切回主模型。配对还在时返回 false（走正常
   *  还原）；日志不像「插件自己切的」、current() 已不在 delegate 路由上、或要还原的就是现状
   *  （同模型只换档位的健康流程，收尾后本来就等于目标）一律不动。先看 current() 再回扫日志：
   *  换模型的健康流程里会话本来就停在主模型上，普通消息在这里就直接返回，不碰日志。注意不能
   *  按「当前档位 ≠ delegate.effort」提前退出——那会把 0.44 写下不带档位的 selection、之后用户
   *  又改过 delegate.effort 的卡死会话漏掉。 */
  const healStuckDelegate = (sid: string, agent: EffortAgentLike, where: string): boolean => {
    if (sid === 'unknown' || delegateRestore.has(sid)) return false
    if (typeof agent.model?.select !== 'function' || typeof agent.model?.current !== 'function') return false
    try {
      const cur = agent.model.current()
      const spec = resolved.delegate.modelSpec
      if (cur === undefined || spec === undefined || spec.model === undefined) return false
      // 不在配置的整理模型路由上 → 没什么可还原
      if (cur.model !== spec.model || (spec.provider !== undefined && cur.provider !== spec.provider)) return false
      const hit = stuckDelegateRoute(agent)
      if (hit === null) return false
      if (cur.provider !== hit.stuck.provider || cur.model !== hit.stuck.model) return false
      if (cur.provider === hit.main.provider && cur.model === hit.main.model && cur.reasoningEffort === hit.main.reasoningEffort) return false
      agent.model.select(hit.main)
      ctx.logger.info(`meow-memory: restore main model ${hit.main.provider}/${hit.main.model} for a session left on the delegate model (${where}, #171)`)
      return true
    } catch { return false }
  }
  healDelegateOnCreated = (agent) => { healStuckDelegate(sessionIdOfAgent(agent as never), agent, 'agent created') }
  /** 由上面的 session/event 监听调用：整理轮结束或新步骤开始即清批次标记并还原。 */
  const noteEffortEvent = (session: { id?: string; header?: SessionHeaderLike }, event: { type?: string; data?: unknown }): void => {
    if (pendingEffort.size === 0 && ordinaryBatch.size === 0 && delegateRestore.size === 0 && turnClaims.size === 0) return
    const sid = session?.header?.id ?? session?.id
    if (typeof sid !== 'string') return
    if (event?.type === 'step/start' || event?.type === 'turn/end') ordinaryBatch.delete(sid)
    if (event?.type === 'turn/end') {
      finishEffort(sid)
      finishDelegateRoute(sid)
      const endedTurn = (event.data as { turn?: unknown } | undefined)?.turn
      if (typeof endedTurn === 'number') turnClaims.delete(turnClaimKey(sid, endedTurn))
    }
  }
  if (resolved.delegate.modelSpec !== undefined) {
    const spec = resolved.delegate.modelSpec
    const delegateEffort = resolved.delegate.effort
    // #142：同模型 + 显式 effort（非 'inherit'）= 只换档位；否则换路由（可同时换档位）。
    const sameRoute = (r: ModelRoute): boolean =>
      r.model !== undefined && (spec.provider ?? r.provider) === r.provider && (spec.model ?? r.model) === r.model
    const effortOnly = (r: ModelRoute | undefined): boolean =>
      delegateEffort !== undefined && delegateEffort !== 'inherit' && r !== undefined && sameRoute(r)
    const selectForDelegate = (route: ModelRoute, mainEffort: string | undefined): ModelRoute =>
      delegateEffort === 'inherit' && mainEffort !== undefined
        ? { provider: route.provider, model: route.model, reasoningEffort: String(mainEffort) }
        : delegateEffort !== undefined && delegateEffort !== 'inherit'
          ? { provider: route.provider, model: route.model, reasoningEffort: delegateEffort }
          : { provider: route.provider, model: route.model }

    ctx.on('agent/inbox/claimed', (payload: { agent?: EffortAgentLike; message?: { source?: unknown; content?: unknown }; turn?: number }) => {
      const agent = payload?.agent
      if (agent === undefined) return
      if (agent.session?.header?.origin === 'subagent') return
      const sid = sessionIdOfAgent(agent as never)
      if (sid === 'unknown') return
      const turnNum = typeof payload.turn === 'number' ? payload.turn : undefined
      const content = Array.isArray(payload.message?.content) ? (payload.message.content as Array<{ type?: unknown; text?: unknown }>) : []
      // #146：只认任务消息形态（无 form + 以标记开头），与其余整理轮判定同口径
      const memory = content.some((b) => b.type === 'text' && typeof b.text === 'string' && isMeowTaskMessage(payload.message?.source, b.text, [DREAM_MARKER, REFLECT_MARKER]))
      noteTurnClaim(sid, turnNum, memory)

      const canSelect = typeof agent.model?.select === 'function' && typeof agent.model?.current === 'function'
      if (!memory) {
        ordinaryBatch.add(sid)
        // 普通消息被领取：立刻还原路由与档位（发生在随后的 model.current() 之前）；
        // 配对已丢（#171：0.44 遗留 / 热重载）的会话按日志自愈，同样赶在本步快照之前
        if (canSelect) {
          finishDelegateRoute(sid)
          healStuckDelegate(sid, agent, 'next ordinary message')
        }
        finishEffort(sid)
        return
      }
      if (!canSelect) return
      const pureMemoryTurn = claimedMemoryTurnOf(sid, turnNum)
      const ordinaryInThisTurn = pureMemoryTurn === false || (turnNum === undefined && ordinaryBatch.has(sid))
      if (ordinaryInThisTurn) {
        // 同批/同轮先领了普通消息 → 沿用主模型；若本条之前已切，当场还原
        finishDelegateRoute(sid)
        finishEffort(sid)
        return
      }
      if (pendingEffort.has(sid) || delegateRestore.has(sid)) return
      const main = mainRouteOf(agent.model.current() ?? {})
      if (effortOnly(main)) {
        pendingEffort.set(sid, { agent, main })
        if (main.reasoningEffort !== delegateEffort) agent.model!.select!({ ...main, reasoningEffort: delegateEffort })
        ctx.logger.info(`meow-memory: memory turn → effort override ${String(delegateEffort)} on ${main.provider}/${main.model} (#142)`)
        return
      }
      const route: ModelRoute = { provider: spec.provider ?? main.provider, model: spec.model ?? main.model }
      // 路由未变且档位无需覆盖：无需 select，也不必记 delegateRestore
      if (route.provider === main.provider && route.model === main.model && (delegateEffort === undefined || delegateEffort === 'inherit')) return
      rememberOverride(sid, main, route, agent)
      agent.model!.select!(selectForDelegate(route, main.reasoningEffort))
      ctx.logger.info(`meow-memory: memory task turn → model override at claim ${route.provider}/${route.model}`)
    })
    // 未收到 turn/end 时，idle 兜底还原。
    ctx.on('agent/status', (payload: { agent?: EffortAgentLike; status?: string }) => {
      if (payload?.status !== 'idle') return
      const agent = payload.agent
      if (agent === undefined) return
      const sid = sessionIdOfAgent(agent as never)
      ordinaryBatch.delete(sid)
      finishDelegateRoute(sid)
      finishEffort(sid)
      clearTurnClaimsForSession(sid)
    })
    // 旧宿主兜底（无 model.select 时）：waterfall 内只改本次 config，不写 model/selection。
    // 判定优先用 claim 时按 turn 记录的标记——agent/request 跑在 user/message 落盘之前，
    // 第 1 步靠 isMemoryTaskTurn(session.events) 会漏判，claim 记录不会漏。
    ctx.on('agent/request', async (payload: { agent?: EffortAgentLike; turn?: number }, next: () => Promise<unknown>) => {
      const config = await next() as ModelRoute
      const agent = payload?.agent
      if (agent === undefined || typeof agent.model?.select === 'function') return config
      if (agent.session?.header?.origin === 'subagent') return config
      const sid = sessionIdOfAgent(agent)
      const claimedVerdict = claimedMemoryTurnOf(sid, payload.turn)
      const isMem = claimedVerdict ?? isMemoryTaskTurn(sessionEventsOf(agent.session))
      if (isMem) {
        const route: ModelRoute = { provider: spec.provider ?? config.provider, model: spec.model ?? config.model }
        rememberOverride(sid, mainRouteOf(config), route, agent)
        ctx.logger.info(`meow-memory: memory task turn → model override ${route.provider}/${route.model}${delegateEffort === undefined ? ' (effort stripped)' : ` (effort ${delegateEffort})`}`)
        const { reasoningEffort: _mainEffort, ...rest } = config
        return {
          ...rest,
          ...(spec.provider !== undefined ? { provider: spec.provider } : {}),
          ...(spec.model !== undefined ? { model: spec.model } : {}),
          ...(delegateEffort !== undefined && delegateEffort !== 'inherit' ? { reasoningEffort: delegateEffort } : delegateEffort === 'inherit' && _mainEffort !== undefined ? { reasoningEffort: String(_mainEffort) } : {}),
        }
      }
      // 非整理轮（legacy）：若 config 仍是 delegate 路由（lastUsed 回落固化，#71），改回主模型并剥离 delegate 档位
      const remembered = delegateRestore.get(sid)
      if (remembered === undefined) return config
      delegateRestore.delete(sid)
      if (userSelectedAfterOverride(sessionEventsOf(agent.session), remembered.route)) return config
      if (config.provider !== remembered.route.provider || config.model !== remembered.route.model) return config
      const { reasoningEffort: _inherited, ...rest } = config
      return {
        ...rest,
        provider: remembered.main.provider,
        model: remembered.main.model,
        ...(remembered.main.reasoningEffort === undefined ? {} : { reasoningEffort: remembered.main.reasoningEffort }),
      }
    })
    ctx.logger.info(`meow-memory: model override armed for reflect/dream turns (${spec.provider ?? '(inherit)'}/${spec.model ?? ''}, effort ${resolved.delegate.effort ?? 'stripped'} — #98: target model with undeclared reasoning efforts fails UNSUPPORTED_REASONING_EFFORT unless stripped; set delegate.effort to override)`)
  }

  // 3) 空闲整理（按窗口；windowIndex 记录 sessionId → workspace）。
  // dream 扫描的门控回调：停用名单 ∨ 未信任（#64）都不进 sweep（静默跳过，同
  // disabledWorkspaces 待遇；用户可见的拦截文案在工具/命令层各自给出）。
  const dreamSweepBlocked = (ws: string): boolean => workspaceDisabled(ws) || isUntrustedMemoryWorkspace(ws)
  const stopDream = scheduleDream(ctx, resolved.dream, resolved.projectDir, windowIndex, signalDreamState, dreamSweepBlocked)
  ctx.logger.info(
    `meow-memory: dream scheduled (idle ${resolved.dream.idleMinutes}m, suppress ${resolved.dream.suppressWindows.map((w) => `${w.start}-${w.end}`).join(' ')} lead ${resolved.dream.suppressLeadMinutes}m, every ${resolved.dream.checkMinutes}m, tz ${resolved.dream.timeZone}, rules review ${resolved.dream.rulesReviewDays}d${resolved.dream.requireAllIdle ? ', require-all-idle (#170)' : ''})`,
  )

  // 3.5) 空闲库回收（#139）：读路径改成「读完即关」后，常驻句柄只剩真正在用的工作区；
  // 这里再兜一道 TTL——切走项目后 10 分钟内没被碰过的库自动关闭，Windows 上项目文件夹
  // 恢复可删/可挪。有活跃 dream 租约的库不关（心跳/推进还要用）。
  // 定时器在宿主定时器里跑：整体 try/catch（插件不得杀宿主），dispose 时清掉。
  const dbSweepTimer = setInterval(() => {
    try {
      const closed = sweepIdleDbs(undefined, DREAM_LEASE_MS)
      if (closed > 0) ctx.logger.info(`meow-memory: 关闭 ${closed} 个空闲记忆库句柄（#139，空闲 ${Math.round(DB_IDLE_TTL_MS / 60_000)} 分钟）`)
    } catch (error: unknown) {
      // 定时器里的未捕获异常会带走宿主进程：只记日志
      try { ctx.logger.warn(`meow-memory: 空闲库回收失败（忽略）: ${error instanceof Error ? error.message : String(error)}`) } catch { /* 连 logger 都不可用 */ }
    }
  }, 5 * 60_000)
  if (typeof dbSweepTimer === 'object' && dbSweepTimer !== null && typeof dbSweepTimer.unref === 'function') dbSweepTimer.unref()
  ctx.effect(() => () => clearInterval(dbSweepTimer))

  // 4) 会话列表"已 dream"图标数据面（仿 meow-eyes describe 路由，webServer 可选服务）：
  //    - GET /meow-memory/dreamed-sessions：全量快照（client 挂载/重连时拉一次）+ 月牙显示开关（#153）；
  //    - GET /meow-memory/dream-events：SSE 长连接，dream 完成/新活动时推送增量信号（事件驱动，无轮询）。
  // webServer 服务可能晚于本插件就绪（fiber 并发启动竞态——实测 3080 重启后 apply 时
  // webServer 未注册 → 路由缺失、SPA fallback 接管；热重载时代服务早已就绪无此问题）。
  // 修复：立即尝试；未就绪则每 1s 重试（最多 20 次）；dispose 时清理定时器。
  // 注册挂 ctx.effect：fiber dispose 时自动注销（super-injector 热重载契约——裸注册在
  // 热重载时残留路由 → 下次 apply duplicate 报错）。
  // #153：会话列表月牙的显示开关（dream.showIcons）随 dreamed-sessions 快照一起下发——
  // client 图标管理器本来就是靠这个响应才有图标，值和数据同一次到达，关着开关的用户
  // 启动时不会先闪一下月牙再消失；设置页保存后客户端重拉一次即是热生效（现算、不走
  // 节流，理由见 resolveShowIcons）。
  const routeDisposers: Array<() => void> = []
  let routeTimer = 0
  const tryRegisterDreamRoutes = (attempt: number): void => {
    const ws = (ctx as { get?: (name: string) => unknown }).get?.('webServer') as
      | { register?: (route: { kind: 'exact'; path: string; handler: (req: unknown, res: unknown) => void }) => () => void }
      | undefined
    if (ws !== undefined && typeof ws.register === 'function') {
      // #57：动态路由全部过鉴权闸（与官方 /api 同闸）——webServer.register 不经过
      // dsh-client-connection 的鉴权层，裸注册曾跨站可读可写。#78 起 connection
      // 改懒解析（0.2.x 宿主对插件 ctx 结构性不可见，注册时捕获一次=永久 503）：
      // 每请求现取，取到走官方闸/旧版 fence，取不到降级环回 fence（跨站仍全挡），
      // 并打一次 warn。静态资源型路由（本插件无）保持开放。
      const gated = <R,>(handler: (req: unknown, res: R) => void): ((req: unknown, res: R) => void) =>
        authGateLazy<R>(ctx, handler, {
          onDegraded: () => {
            ctx.logger.warn('meow-memory: connection 服务不可用，/meow-memory/* 路由降级为环回 fence（#78：无 cookie 认证，跨站读写仍全挡）')
          },
        })
      const registerOne = (route: { kind: 'exact'; path: string; handler: (req: unknown, res: unknown) => void }): void => {
        try {
          routeDisposers.push(ctx.effect(() => ws.register(route)))
        } catch (e) {
          ctx.logger.warn(`meow-memory: route ${route.path} 注册失败: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      registerOne({
        kind: 'exact',
        path: '/meow-memory/dreamed-sessions',
        handler: gated((_req, res) => {
          void (async () => {
            try {
              const sessionPersistence = (ctx as { get?: (name: string) => unknown }).get?.('sessionPersistence') as
                | { list?: () => Promise<ReadonlyArray<PersistedSessionLike>> }
                | undefined
              const sessions = typeof sessionPersistence?.list === 'function' ? await sessionPersistence.list() : []
              const states = collectDreamStates(sessions, resolved.projectDir)
              writeJson(res, 200, { sessionIds: states.dreamed, dreamingIds: states.dreaming, showIcons: resolveShowIcons(config, () => settingsGet?.(), () => resolved.dream.showIcons) })
            } catch (e) {
              writeJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
            }
          })()
        }),
      })
      registerOne({
        kind: 'exact',
        path: '/meow-memory/dream-events',
        handler: gated((req, res) => broadcast.handle(req as never, res as never)),
      })
      // 记忆参与门控（v0.16.0 跳过 dream → v0.30.0 三档门控，issue #38 的数据面）：
      //    - GET  /meow-memory/skip-dreams → { sessionIds, scopes }（全部已知工作区
      //      合并；scopes = 每窗口三档明细，sessionIds 保留旧客户端的 dream 档子集）；
      //    - POST /meow-memory/skip-dreams { sessionId, scope: { inject?, dream?, write? } }
      //      （v0.38.0 会话菜单子菜单：切模式两档一次写完，原子；响应带写后的
      //      scope，客户端据此识别新路由）或
      //      { sessionId, field, value }（三档任一，v0.30.0 面板）或
      //      { sessionId, skip }（旧形态 = dream 档），写库后经既有事件通道推
      //      skip/unskip（dream 档，图标旧通道兼容）+ scope 明细（面板/新客户端）；
      //      同实例多标签页即时同步，跨实例靠重连对账补齐——与 dream 图标同一限制）。
      registerOne({
        kind: 'exact',
        path: '/meow-memory/skip-dreams',
        handler: gated((req, res) => {
          void (async () => {
            try {
              if ((req as { method?: string }).method === 'POST') {
                const body = await readJsonBody(req) as { sessionId?: unknown; skip?: unknown; field?: unknown; value?: unknown; scope?: unknown }
                const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
                if (sessionId.length === 0) return writeJson(res, 400, { ok: false, error: 'sessionId required' })
                const ws = await resolveWorkspaceForSession(ctx, sessionId)
                if (ws === null) return writeJson(res, 404, { ok: false, error: 'unknown session (no workspace)' })
                const db = getDb(ws, resolved.projectDir)
                // v0.38.0 子菜单切模式：{ sessionId, scope } 多档一次写完。响应带写后的
                // 完整 scope（客户端用它的存在与否区分新宿主 / 只认 field 的旧宿主）。
                if (body.scope !== undefined) {
                  const patch = parseScopePatch(body.scope)
                  if (patch === null) return writeJson(res, 400, { ok: false, error: 'scope must be an object of boolean dream|inject|write fields' })
                  const before = db.getMemoryScope(sessionId)
                  for (const field of ['dream', 'inject', 'write'] as const) {
                    if (patch[field] !== undefined) db.setMemoryScopeField(sessionId, field, patch[field])
                  }
                  const after = db.getMemoryScope(sessionId)
                  for (const field of ['dream', 'inject', 'write'] as const) {
                    if (after[field] === before[field]) continue
                    if (field === 'dream') broadcast.broadcast(sessionId, after[field] ? 'skip' : 'unskip') // dream 图标旧通道
                    broadcast.broadcastScope(sessionId, field, after[field]) // 面板/新客户端通道
                  }
                  ctx.logger.info(`meow-memory: memory scope patch ${JSON.stringify(patch)} for ${shortSessionId(sessionId)}`)
                  return writeJson(res, 200, { ok: true, scope: after })
                }
                // 旧形态：{ sessionId, skip }（v0.16.0 旧客户端）= dream 档；
                // { sessionId, field, value }（v0.30.0 面板）= 三档任一。
                let field: 'dream' | 'inject' | 'write' = 'dream'
                let value = body.skip === true
                if (body.field !== undefined) {
                  if (body.field !== 'dream' && body.field !== 'inject' && body.field !== 'write') {
                    return writeJson(res, 400, { ok: false, error: 'field must be dream|inject|write' })
                  }
                  field = body.field
                  value = body.value === true
                }
                db.setMemoryScopeField(sessionId, field, value)
                if (field === 'dream') broadcast.broadcast(sessionId, value ? 'skip' : 'unskip') // dream 图标旧通道
                broadcast.broadcastScope(sessionId, field, value) // 面板/新客户端通道
                ctx.logger.info(`meow-memory: memory scope ${field}=${value ? 'on' : 'off'} for ${shortSessionId(sessionId)}`)
                return writeJson(res, 200, { ok: true, field, value })
              }
              const workspaces = new Set<string>()
              for (const [, w] of windowIndex) {
                if (typeof w === 'string' && w.length > 0) workspaces.add(w)
              }
              const ids = new Set<string>()
              const scopes: Array<{ sessionId: string; dream: boolean; inject: boolean; write: boolean }> = []
              // #139：走带 60s 缓存的快照（未命中才开库、读完即关）——GUI 每 60 秒
              // 轮询一次，不该把每个历史工作区的库开成常驻句柄。
              for (const sc of collectMemoryScopes(workspaces, resolved.projectDir)) {
                scopes.push({ sessionId: sc.session_id, dream: sc.dream, inject: sc.inject, write: sc.write })
                if (sc.dream) ids.add(sc.session_id) // 旧客户端字段（dream 档子集）
              }
              writeJson(res, 200, { sessionIds: [...ids], scopes })
            } catch (e) {
              writeJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
            }
          })()
        }),
      })
      // #64 信任门手动入口（2026-12-14 从斜杠命令 /meow-trust 迁到工作区「…」
      // 菜单，客户端 src/client-trust-menu.ts 调用）：GET ?path= 查状态，POST
      // { path } 写注册表。写入只接受真实存在的目录；门未启用时明确拒绝
      // （正常不会发生：apply 装配期已启用）。
      registerOne({
        kind: 'exact',
        path: '/meow-memory/trust-status',
        handler: gated((req, res) => {
          void (async () => {
            try {
              const isDirectory = (p: string): boolean => {
                try {
                  return existsSync(p) && statSync(p).isDirectory()
                } catch {
                  return false
                }
              }
              if ((req as { method?: string }).method === 'POST') {
                if (!trustGateEnabled()) return writeJson(res, 409, { ok: false, error: 'trust gate not enabled' })
                const body = await readJsonBody(req) as { path?: unknown }
                const target = typeof body.path === 'string' ? body.path.trim() : ''
                if (target.length === 0) return writeJson(res, 400, { ok: false, error: 'path required' })
                if (!isDirectory(target)) return writeJson(res, 400, { ok: false, error: 'path is not an existing directory' })
                if (!trustWorkspace(target, 'meow-trust')) {
                  return writeJson(res, 500, { ok: false, error: 'write trust registry failed' })
                }
                ctx.logger.info(`meow-memory: workspace memory library trusted via workspace menu: ${target}`)
                return writeJson(res, 200, { ok: true, trusted: true })
              }
              let target = ''
              const rawUrl = (req as { url?: unknown }).url
              try {
                target = new URL(typeof rawUrl === 'string' ? rawUrl : '', 'http://localhost').searchParams.get('path') ?? ''
              } catch {
                target = ''
              }
              const valid = target.length > 0 && isDirectory(target)
              return writeJson(res, 200, {
                enabled: trustGateEnabled(),
                trusted: valid ? isTrustedWorkspace(target) : false,
              })
            } catch (e) {
              writeJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
            }
          })()
        }),
      })
      // v0.40.0 反思轮遮蔽：按会话返回已遮蔽的 turn 号（折叠横条提示「为了省Token，
      // 反思轮文本不发给模型」的数据源）。优先从活会话日志现算（权威，重启/热重载后
      // 同样成立）；会话不在内存时回落读 sessions/<id>.json 的落盘记录（遮蔽时记的）。
      registerOne({
        kind: 'exact',
        path: '/meow-memory/masked-reflects',
        handler: gated((req, res) => {
          void (async () => {
            try {
              let sessionId = ''
              const rawUrl = (req as { url?: unknown }).url
              try {
                sessionId = new URL(typeof rawUrl === 'string' ? rawUrl : '', 'http://localhost').searchParams.get('sessionId') ?? ''
              } catch {
                sessionId = ''
              }
              if (sessionId.length === 0) return writeJson(res, 400, { ok: false, error: 'sessionId required' })
              let turns: number[] = []
              try {
                const sessionsSvc = (ctx as { get?: (name: string) => unknown }).get?.('sessions') as { get?: (id: string) => unknown } | undefined
                const live = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
                if (live !== undefined && live !== null) {
                  const evs = sessionEventsOf(live as never)
                  if (evs.length > 0) turns = maskedReflectTurnsOf(evs)
                } else {
                  const liveAgent = getLiveAgent(sessionId) as { session?: unknown } | undefined
                  if (liveAgent?.session !== undefined && liveAgent.session !== null) {
                    const evs = sessionEventsOf(liveAgent.session as never)
                    if (evs.length > 0) turns = maskedReflectTurnsOf(evs)
                  }
                }
              } catch { /* 落到文件兜底 */ }
              if (turns.length === 0) {
                try {
                  const ws = await resolveWorkspaceForSession(ctx, sessionId)
                  if (ws !== null) turns = readMaskedReflectTurns(ws, sessionId, resolved.projectDir)
                } catch { /* 读文件失败按无遮蔽处理 */ }
              }
              return writeJson(res, 200, { turns })
            } catch (e) {
              writeJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
            }
          })()
        }),
      })
      ctx.logger.info('meow-memory: dreamed-sessions snapshot + dream-events SSE + skip-dreams + masked-reflects routes registered (behind auth gate)')
      return
    }
    if (attempt < 20) {
      routeTimer = setTimeout(() => tryRegisterDreamRoutes(attempt + 1), 1000) as unknown as number
    } else {
      ctx.logger.warn('meow-memory: webServer 服务 20s 内未就绪，会话列表 dream 图标数据路由未注册')
    }
  }
  tryRegisterDreamRoutes(0)

  // 5) 用户命令 /dream（dsh 命令平面，可选服务）：输入框敲 /dream 手动唤起本窗口
  //    dream，斜杠菜单经 commands.list 自动列出（零客户端改动）。commands 服务可能
  //    晚于本插件就绪（fiber 并发启动竞态，同 webServer 路由）→ 立即尝试 + 每 1s
  //    重试（最多 20 次）；注册挂 ctx.effect：热重载/dispose 自动注销（裸注册在
  //    热重载时残留 → 下次 apply duplicate 报错）。
  const commandDisposers: Array<() => void> = []
  let commandTimer = 0
  const tryRegisterDreamCommand = (attempt: number): void => {
    const commands = (ctx as { get?: (name: string) => unknown }).get?.('commands') as
      | { register?: (definition: unknown) => unknown }
      | undefined
    if (commands !== undefined && typeof commands.register === 'function') {
      try {
        commandDisposers.push(ctx.effect(() => commands.register(dreamCommandDefinition(ctx, resolved.projectDir, signalDreamState, () => resolved.dream.rulesReviewDays, workspaceDisabled, isUntrustedMemoryWorkspace))))
        ctx.logger.info('meow-memory: /dream user command registered')
      } catch (e) {
        ctx.logger.warn(`meow-memory: /dream 命令注册失败: ${e instanceof Error ? e.message : String(e)}`)
      }
      return
    }
    if (attempt < 20) {
      commandTimer = setTimeout(() => tryRegisterDreamCommand(attempt + 1), 1000) as unknown as number
    } else {
      ctx.logger.warn('meow-memory: commands 服务 20s 内未就绪，/dream 用户命令未注册（memory_dream 工具不受影响）')
    }
  }
  tryRegisterDreamCommand(0)

  // #116 Bug1：插件禁用/热重载时**注销必须发生**——ctx.on('dispose') 在 rc.3
  // plugin_manager 的 disable→enable 路径上不保证触发（实测：禁用后工具残留注册、
  // 再启用撞 "already registered" 整插件 fiber failed，重启才能恢复）。ctx.effect 的
  // 解卷与 fiber 生命周期绑定（route/command 注册早已用同款契约），不受事件时序竞态
  // 影响。两处都保留：注销幂等，谁先触发谁生效。
  const drainLifecycleDisposers = (): void => {
    for (const dispose of toolDisposers) {
      try {
        dispose()
      } catch { /* 注销失败不阻塞 */ }
    }
    for (const dispose of routeDisposers) {
      try {
        dispose()
      } catch { /* 注销失败不阻塞 */ }
    }
    for (const dispose of commandDisposers) {
      try {
        dispose()
      } catch { /* 注销失败不阻塞 */ }
    }
  }
  ctx.effect(() => drainLifecycleDisposers)
  ctx.on('dispose', () => {
    drainLifecycleDisposers()
    clearTimeout(routeTimer)
    clearTimeout(commandTimer)
    stopDream()
    disposeDreamHeartbeats() // 热重载不残留 dream 租约心跳定时器
    pluginTurnSteps.clear() // #120：热重载不残留整理轮步数计数/熔断闩（新实例重新计数）
    pluginTurnCapAbort.clear()
    pluginEnvAbort.clear() // #148：热重载不残留环境拒绝闩
    broadcast.dispose()
    // #139：状态快照缓存跟着 dispose 清空（热重载后旧缓存不能继续供数）。
    invalidateDreamSnapshot()
    invalidateScopeSnapshot()
    try {
      closeAllDbs()
    } catch {
      /* 关库失败不阻塞清理链 */
    }
  })
}

/** 统一 JSON 响应（路由用）。 */
function writeJson(res: unknown, status: number, body: unknown): void {
  try {
    const r = res as { writeHead?: (code: number, headers: Record<string, string>) => void; end?: (chunk?: string) => void }
    r.writeHead?.(status, { 'content-type': 'application/json' })
    r.end?.(JSON.stringify(body))
  } catch {
    /* 响应失败不抛 */
  }
}

/** 读 POST JSON body（64KB 上限；空 body = {}）。 */
function readJsonBody(req: unknown, maxBytes = 65_536): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const r = req as { on?: (ev: string, cb: (chunk?: unknown) => void) => void }
    const chunks: Buffer[] = []
    let size = 0
    r.on?.('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buf.length
      if (size > maxBytes) {
        reject(new Error('request body too large'))
        return
      }
      chunks.push(buf)
    })
    r.on?.('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
    r.on?.('error', (e: unknown) => reject(e instanceof Error ? e : new Error(String(e))))
  })
}

/**
 * 解析会话 → 工作区：先查 windowIndex（模块级 sid→cwd 索引，apply 时已从
 * 文件+windows 表恢复）；查不到再用 sessionPersistence.list() 按 cwd 兜底
 * （覆盖从未产生过事件的全新会话），命中顺手回填索引。
 * 都找不到返回 null（该会话不属于任何已知工作区，无法定位其记忆库）。
 */
async function resolveWorkspaceForSession(ctx: Context, sessionId: string): Promise<string | null> {
  const direct = windowIndex.get(sessionId)
  if (typeof direct === 'string' && direct.length > 0) return direct
  try {
    const sp = (ctx as { get?: (name: string) => unknown }).get?.('sessionPersistence') as
      | { list?: () => Promise<ReadonlyArray<PersistedSessionLike>> }
      | undefined
    const sessions = typeof sp?.list === 'function' ? await sp.list() : []
    // 双版本形状（2026-09-10）：0.1.2- 扁平 SessionHeader / 0.1.3+ Snapshot{header}，headerOf 统一取。
    const hit = sessions.map(headerOf).find((h) => h.id === sessionId)
    if (hit && typeof hit.cwd === 'string' && hit.cwd.length > 0) {
      windowIndex.set(sessionId, hit.cwd)
      persistWindowIndex()
      return hit.cwd
    }
  } catch {
    /* sessionPersistence 不可用 */
  }
  return null
}

// ── 模块级窗口索引（sessionId → workspace） ────────────────────────────────
// 持久化到全局目录（activeHomeDir()）/window-index.json：热重载/重启会重置模块级
// Map，若不恢复则旧窗口（reload 后无新事件）从 dream 检查中失联——有记忆也不 dream。
// 恢复后 agent 经 ctx.agents（AgentRegistry，harness 进程级）获取，不受插件 reload 影响。

const windowIndex = new Map<string, string>()

/** apply 时恢复窗口索引：①文件（上次落盘）→ workspace 集合；②每个已知 workspace
 *  的 windows 表（DB 持久化，含 reload 前全部窗口）补全——旧窗口（reload 后无新
 *  事件、文件里没有）也能恢复，不会从 dream 检查中失联。indexFile 缺省动态取当前
 *  全局目录——热切换目录后重调本函数即可把新目录的账本 merge 进内存。 */
export function loadWindowIndex(dir = '.dsh-meow', indexFile = join(activeHomeDir(), 'window-index.json')): void {
  const workspaces = new Set<string>()
  try {
    const merged = JSON.parse(readFileSync(indexFile, 'utf8')) as Record<string, unknown>
    for (const [sid, ws] of Object.entries(merged)) {
      if (typeof ws === 'string' && ws.length > 0) {
        windowIndex.set(sid, ws)
        workspaces.add(ws)
      }
    }
  } catch {
    /* 无文件/损坏 */
  }
  for (const ws of workspaces) {
    // 已删除的工作区不复活（issue #27）：目录没了、或从未建过库的，一律跳过——
    // 绝不为「恢复索引」新建目录或空库（collectDreamStates / skip-dreams 同款守卫）。
    // json 里的 sid→workspace 映射不受影响（上面已恢复），只是不去打开它的库。
    if (!existsSync(ws) || !existsSync(memoryDbPath(ws, dir))) continue
    try {
      // #139：读完即关（withTempDb），启动扫描不给每个历史工作区留常驻句柄。
      withTempDb(ws, dir, (db) => {
        for (const w of db.listWindows()) {
          if (typeof w.workspace === 'string' && w.workspace.length > 0) windowIndex.set(w.session_id, w.workspace)
        }
      })
    } catch {
      /* 该 workspace 库不可用：跳过 */
    }
  }
}

/** 窗口索引落盘（读-合并-写，低频事件驱动；失败不阻塞）。 */
function persistWindowIndex(): void {
  const indexFile = join(activeHomeDir(), 'window-index.json')
  try {
    mkdirSync(dirname(indexFile), { recursive: true })
    let merged: Record<string, string> = {}
    try {
      merged = JSON.parse(readFileSync(indexFile, 'utf8')) as Record<string, string>
    } catch {
      /* 首次写入 */
    }
    for (const [sid, ws] of windowIndex) merged[sid] = ws
    writeFileSync(indexFile, JSON.stringify(merged), 'utf8')
  } catch {
    /* 持久化失败不阻塞 */
  }
}

// re-export 供测试/调试/其他插件
export { PLUGIN_SOURCE, REFLECT_MARKER, isMeowTaskMessage }
export { parseModelSpec, REFLECT_DELEGATE_MARKER, REFLECT_DONE_DELEGATE_MARKER, DREAM_DELEGATE_MARKER } from './delegate.js'
export { collectDreamStates, collectMemoryScopes, invalidateDreamSnapshot, invalidateScopeSnapshot, headerOf, DreamStateBroadcast, type PersistedSessionLike } from './dream-signal.js'
export { MemoryDb, memoryDbPath, getDb, closeAllDbs, backupMemoryDb, DB_IDLE_TTL_MS, sweepIdleDbs, withTempDb, openDbCount, LEVELS, newId, PROJECT_SUBCATEGORIES, projectList, projectCovers, projectLabel, relativeTime, isGlobalProject, isGlobalScope, globalProjectMarker, GLOBAL_PROJECT_CANON, GLOBAL_PROJECT_CANON_EN } from './db.js'
export { migrateLegacy } from './migrate.js'
export { buildHitInjection, buildInjection, buildReinjection, buildProjectSectionText, readSeen, markSearched, markAccessed, readInjected, markInjected, markProjectQueried, readProjectQueried, markWritten, readWritten, markReinjectPending, clearReinjectPending, isReinjectPending, markMaskedReflectTurn, readMaskedReflectTurns, MAX_REINJECT_PROJECTS, MAX_REINJECT_WRITTEN, sessionsFile, getCurrentProject, setCurrentProject, releaseSeen } from './inject.js'
export { buildReflectMessage, consecutiveToolSteps, scanTurn } from './reflect.js'
export { isReflectMaskEvent, planReflectMask, collectMemoryCalls, buildReflectMaskText, maskReflectTurn, maskedReflectTurnsOf } from './reflect-mask.js'
export { tokenize, stemEn, search, findSimilar, topicDrift, recencyWeight, decayWeight, ACCESS_WEIGHT } from './bm25.js'
export { fillTemplate, keyedValue, resolveSlotText, setPromptLang, getPromptLang, DEFAULT_LANG, SLOTS } from './prompt-loader.js'
export { DEFAULT_HOME_DIR, activeHomeDir, setActiveHomeDir, dshHomeDir, pluginRootDir, homeDirPresets, resolveHomeDir, switchHomeDir, type HomeDirSwitch } from './home-dir.js'
export { setMemoryToolGate, registerMemoryTools } from './tools.js'
export { purgeInheritedMemoryTasks } from './inherited-tasks.js'
export { authGate, authGateLazy, connectionAuthOf } from './auth-gate.js'
// 信任门（#64）：normalizeWorkspacePath 原定义在本文件（#28 口径），移入 trust.ts
// 后在此 re-export 保持既有导出面不变；其余为信任注册表 API（测试直调）。
export { normalizeWorkspacePath, isTrustedWorkspace, isUntrustedMemoryWorkspace, trustWorkspace, registerCreatedWorkspace, hasExternalNoticeShown, markExternalNoticeShown, enableWorkspaceTrust, disableWorkspaceTrust, seedTrustedWorkspaces, trustGateEnabled } from './trust.js'
export { collectDreamRounds, buildDreamMessage, windowNeedsDream, DREAM_MARKER, DREAM_LEASE_MS, noteActivity, hourInTimeZone, minutesInTimeZone, isDreamSuppressed, startWindowDream, resumeAndDream, advanceDream, abortDream, recoverInterruptedDream, handleMemoryTurnFailure, sealDreamForHostRejection, dreamSweepTick, dreamCommandDefinition, isSubagentAgent, dreamSweepOnce, sendMemoryTurn, setMemoryTurnEnqueuedHookForTest, readGlobalIdleGate, type DreamConfig, type GlobalIdleGate, type IdleGateBlocker } from './dream.js'
