/**
 * meow-memory — 出厂默认值的单一来源（纯数据模块，host 与 client 共用）。
 *
 * 两个消费者：
 *  ①host：config 解析兜底 + 设置页 base（预填层）的默认部分（index.ts）；
 *  ②client：设置页「恢复默认」按钮的写入目标 + 「已覆盖」徽章的判定基准（settings-page.ts）。
 *
 * 为什么要共用：设置页原来的「恢复默认」只做"删掉 user 层字段、显示回落 base"，
 * 而 base = 出厂默认 + patch 基线（cordis.patch.yml），于是 patch 里手编的非默认值
 * 会被当成"默认"还给用户——2026-09-10 猫猫实证踩到（3080 patch 写死的
 * zai-coding-cn/glm-5.3-flash 成了「反思/梦境换模型」的恢复默认结果）。
 * 现在语义统一为：**恢复默认 = 回到插件出厂默认**。
 *
 * 约束：本文件不得 import 任何 host 依赖（node/DB/prompts/React）——它会被打进
 * client bundle。
 */

/** rulesReviewDays 的单一默认来源：zod schema / resolveConfig 兜底 / 各运行时函数默认参数
 *  统一引用此处（dream.ts re-export）——改默认值只动这一行。 */
export const DEFAULT_RULES_REVIEW_DAYS = 2

/** 出厂默认值（设置页 base 的默认层）。promptLang 刻意缺席=未设置语义（默认 zh+首用引导）。 */
export const CONFIG_DEFAULTS = {
  enabled: true,
  projectDir: '.dsh-meow',
  hitTopK: 2,
  /** #122：命中链路停用词扩展（领域流程词）。设置页暂无列表编辑器，经 cordis.patch.yml 配置。 */
  hitStopwords: [],
  titleMax: 40,
  /** 首轮画像条数上限（soul+user 合并池按 importance→新近度截 top N；0=全量）。 */
  profileMax: 0,
  reflect: true,
  /** v0.40.0：反思轮结束后把整轮内容从模型可见上下文里遮掉（只留抬头 + 记忆工具调用），
   *  省 token。默认开，可关（关闭 = 行为回到旧版：反思轮全文照发）。 */
  maskReflect: true,
  /** #127：上下文压缩落地后是否重新注入记忆块（默认开）。关闭 = 第三方高频压缩插件
   *  的止损旋钮；代价是官方大压缩压掉记忆块后也不再补（设置页 hint 写明）。 */
  reinject: true,
  reflectTurns: 7,
  autoMigrate: true,
  /** 全局目录选择：''=默认（平台用户主目录）；预设标记或绝对路径见 home-dir.ts。
   *  恢复默认写入 ''（而非删字段）=回落平台默认目录。 */
  homeDir: '',
  dream: {
    enabled: true,
    idleMinutes: 180,
    /** #170：全局空闲门（默认关=各窗口独立判定，现状不变）。开着时除候选窗口自己和正在
     *  整理的窗口外，所有窗口都空闲满 idleMinutes 才允许自动整理。扫描链消费，热生效。 */
    requireAllIdle: false,
    suppressWindows: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }],
    suppressLeadMinutes: 15,
    checkMinutes: 15,
    timeZone: 'Asia/Shanghai',
    rulesReviewDays: DEFAULT_RULES_REVIEW_DAYS,
    /** #153：会话列表的月牙图标是否全显示（开=已整理 / 整理中 / 已跳过都画；关=只在
     *  整理进行时画呼吸灯）。纯客户端呈现，host 不消费，随 dreamed-sessions 快照下发。 */
    showIcons: true,
  },
  delegate: { model: '', effort: '' },
  /** 记忆库自动备份（#37 增量②，默认关）：开启后每次 dream 收尾把 memory.db
   *  快照轮转到 memory.db.bak（VACUUM INTO 一致性备份）。 */
  backup: { enabled: false },
  /** 工作区停用名单（#28）：列出的工作区（cwd 归一匹配）完全停用记忆——读/整理/写
   *  全部拒绝（含手动 /dream）。用于一次性任务的工作区，避免污染记忆库。 */
  disabledWorkspaces: [],
  /** 隐私倾向（默认关=记忆如实记录）：开启后 memory_remember / memory_update 的
   *  工具描述追加「不记录敏感信息」红线句（prompt 级约束，非写入闸门）。 */
  privacy: { enabled: false },
}

/** 字段形状（settings-page 的 FieldSpec 子集：sub 缺省=顶层标量，给定=dream/delegate 子键）。 */
export interface DefaultFieldSpec {
  key: string
  sub?: string
}

/**
 * 读某字段的出厂默认值：不在默认表里的字段（如 promptLang）返回 undefined
 * ——调用方据此区分"有出厂默认"与"语义=未设置"两条分支。
 */
export function factoryDefaultOf(spec: DefaultFieldSpec): unknown {
  const scope: unknown = spec.sub === undefined
    ? CONFIG_DEFAULTS as unknown
    : (CONFIG_DEFAULTS as unknown as Record<string, unknown>)[spec.sub]
  if (scope === undefined || scope === null || typeof scope !== 'object') return undefined
  return (scope as Record<string, unknown>)[spec.key]
}
