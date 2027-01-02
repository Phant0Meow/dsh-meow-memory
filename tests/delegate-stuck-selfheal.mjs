/**
 * #171「整理后主会话停留在辅助模型」——配对丢失后的自愈回归测试。
 *
 * 背景：AgentModel.select 是持久化的（append model/selection），而「切回去」的配对表
 * （delegateRestore）只在内存里。于是凡是切过去之后配对丢了，会话就永久停在 delegate：
 *   ① 0.44 及更早版本已经卡住的会话（升级后没有配对可还原）；
 *   ② 整理轮进行中插件热重载 / 宿主重启；
 *   ③ 还原时 select 抛错、配对被顺手清掉。
 * 修法：从会话日志认出「插件自己写过的切换」并切回（见 index.ts stuckDelegateRoute），
 * 同时还原成功才清账。本文件覆盖这三条 + 绝不误伤用户亲手选模型的反例。
 *
 * 宿主模拟器见 ./sim-host.mjs。用法：npm run build && node tests/delegate-stuck-selfheal.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 必须先设环境变量、再加载插件模块：home-dir.ts 在模块求值时就把 active 定为
// fallbackHomeDir()（读 MEOW_MEMORY_HOME）。静态 import 会被提升到 env 赋值之前，
// active 锁成真实 ~/.dsh-meow；随后 apply 里的 switchHomeDir（回落链读 env = 空的
// 临时目录）会把真实全局目录整体 rename 进这里，末尾 rmSync(home) 连带删掉。
const home = mkdtempSync(join(tmpdir(), 'meow-delegate-selfheal-'))
process.env.MEOW_MEMORY_HOME = home
process.env.DSH_HOME = join(home, 'dsh-home')
process.env.DSH_PROFILE_DIR = join(home, 'profile')

const { closeAllDbs, sendMemoryTurn } = await import('../lib/index.js')
const { makeHost } = await import('./sim-host.mjs')

let failures = 0
let total = 0
function check(name, cond, detail) {
  total++
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}${cond || detail === undefined ? '' : ` — ${detail}`}`)
  if (!cond) failures++
}

const DELEGATE = { provider: 'other-prov', model: 'other-model' }
const cfg = (extra = {}) => ({
  enabled: true,
  projectDir: '.dsh-meow',
  promptLang: 'zh',
  reflectTurns: 2,
  dream: { enabled: false },
  delegate: { model: `${DELEGATE.provider}/${DELEGATE.model}`, effort: 'max' },
  ...extra,
})
const noReflect = cfg({ reflect: false })
const route = (c) => `${c.provider}/${c.model}${c.reasoningEffort === undefined ? '' : `@${c.reasoningEffort}`}`
const cleanup = (h) => {
  closeAllDbs()
  rmSync(h.ws, { recursive: true, force: true })
}

/**
 * 按 0.44 的日志形状造一个「已经卡住」的会话：0.44 在入队那一刻就 select 了 delegate，之后
 * 整理轮跑完也没切回来。插件实例是升级后的新版——没有配对可还原。
 *   placement = 'in-turn'：反思流程——select 发生在上一轮的收尾里（turn/end 之前，turn 内）；
 *   placement = 'idle'：空闲 dream 流程——定时器在会话空闲时发起，select 落在两条 turn 之间
 *                      （与用户在面板里选模型的位置相同，靠「真正的路由切换 + 紧跟任务消息」认）。
 * 返回整理轮的 config 列表。
 */
async function makeStuck44(h, { placement = 'in-turn', text = '[meow-memory-reflect] 请反思本轮并记忆' } = {}) {
  const selectDelegate = () => h.agent.model.select(DELEGATE)
  h.agent.followup(h.textMsg('先做一轮任务'))
  await h.runTurn(1, (s) => (s <= 2 ? 'tool' : { mode: 'end', ...(placement === 'in-turn' ? { afterStep: selectDelegate } : {}) }))
  if (placement === 'idle') selectDelegate()
  sendMemoryTurn(h.agent, h.taskMsg(text), h.ws, '.dsh-meow', 'test-reflect')
  return h.runTurn(2, (s) => (s < 2 ? 'tool' : 'end'))
}

// ── 场景 1：0.44 遗留的卡死会话 → 升级后第一条用户消息就回到主模型（含档位）──────────
for (const [mainEffort, placement] of [[undefined, 'in-turn'], ['low', 'in-turn'], [undefined, 'idle']]) {
  const mainModel = { provider: 'main-prov', model: 'main-model', ...(mainEffort ? { reasoningEffort: mainEffort } : {}) }
  const h = makeHost({}, { mainModel, sid: `s-stuck44-${String(mainEffort)}-${placement}` })
  await h.load(noReflect)
  try {
    const t2 = await makeStuck44(h, { placement, ...(placement === 'idle' ? { text: '[meow-memory-dream] 整理记忆' } : {}) })
    const tag = `[0.44 卡死 ${placement} effort=${mainEffort}]`
    check(`${tag} 整理轮确实跑在 delegate 上`, t2.length === 2 && t2.every((c) => c.model === DELEGATE.model), JSON.stringify(t2.map(route)))
    check(`${tag} 会话此刻停在 delegate`, h.agent.model.current().model === DELEGATE.model)
    h.agent.followup(h.textMsg('继续刚才的事'))
    const t3 = await h.runTurn(3, () => 'end')
    check(
      `${tag} 下一条用户消息自动回到主模型（provider/model/档位完整还原）`,
      t3.length === 1 && route(t3[0]) === route(mainModel),
      JSON.stringify({ got: t3.map(route), want: route(mainModel) }),
    )
    h.agent.followup(h.textMsg('再发一条'))
    const t4 = await h.runTurn(4, () => 'end')
    check(`${tag} 之后一直是主模型`, t4.length === 1 && route(t4[0]) === route(mainModel), JSON.stringify(t4.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 2：整理轮进行中插件热重载（配对丢失）→ 下一条用户消息回到主模型 ──────────────
{
  const h = makeHost({}, { sid: 's-reload-midturn' })
  await h.load(cfg())
  try {
    h.agent.followup(h.textMsg('先做任务'))
    await h.runTurn(1, (s) => (s <= 2 ? 'tool' : 'end'))
    const t2 = await h.runTurn(2, (s) => (s === 1 ? { mode: 'tool', afterStep: () => h.reload(cfg()) } : 'end'))
    check('热重载：反思轮两步都在 delegate 上', t2.length === 2 && t2.every((c) => c.model === DELEGATE.model), JSON.stringify(t2.map(route)))
    check('热重载：新实例没有配对，会话停在 delegate', h.agent.model.current().model === DELEGATE.model)
    h.agent.followup(h.textMsg('用户下一条'))
    const t3 = await h.runTurn(3, () => 'end')
    check('热重载：下一条用户消息自动回到主模型', t3.length === 1 && t3[0].model === 'main-model', JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 3：卡死会话在宿主重启后被重新打开（agent/created）→ 不等发消息就切回来 ────────
{
  const h = makeHost({}, { mainModel: { provider: 'main-prov', model: 'main-model', reasoningEffort: 'high' }, sid: 's-created' })
  await h.load(noReflect)
  try {
    await makeStuck44(h)
    await h.reload(noReflect) // 宿主重启 = 全新实例
    check('重启后、会话打开前：仍是 delegate', h.agent.model.current().model === DELEGATE.model)
    await h.emitCreated()
    check('agent/created：会话一打开就回到主模型（设置面板随之显示正确）', route(h.agent.model.current()) === 'main-prov/main-model@high', route(h.agent.model.current()))
  } finally {
    cleanup(h)
  }
}

// ── 场景 4 / 5：整理轮模型调用抛错 / 用户按停止（不发 turn-stopping）→ 下一条用户消息回到主模型 ──
for (const mode of ['throw', 'abort']) {
  const h = makeHost({}, { sid: `s-${mode}` })
  await h.load(cfg())
  try {
    h.agent.followup(h.textMsg('先做任务'))
    await h.runTurn(1, (s) => (s <= 2 ? 'tool' : 'end'))
    const t2 = await h.runTurn(2, (s) => (s === 1 ? { mode } : 'end'))
    check(`[${mode}] 反思轮第 1 步在 delegate 上`, t2.length === 1 && t2[0].model === DELEGATE.model, JSON.stringify(t2.map(route)))
    check(`[${mode}] 轮末已切回主模型（turn/end 路径）`, h.agent.model.current().model === 'main-model', route(h.agent.model.current()))
    h.agent.followup(h.textMsg('用户下一条'))
    const t3 = await h.runTurn(3, () => 'end')
    check(`[${mode}] 下一条用户消息用主模型`, t3.length === 1 && t3[0].model === 'main-model', JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 6：还原时 select 连续抛错（turn-stopping、turn/end 各失败一次）→ idle 再试直到成功 ──
{
  const h = makeHost({}, { sid: 's-select-fails' })
  await h.load(cfg())
  try {
    h.agent.followup(h.textMsg('先做任务'))
    await h.runTurn(1, (s) => (s <= 2 ? 'tool' : 'end'))
    const t2 = await h.runTurn(2, (s) => (s === 1 ? { mode: 'tool', afterStep: () => { h.failures.select = 2 } } : 'end'))
    check('[select 抛错] 反思轮在 delegate 上', t2.length === 2 && t2.every((c) => c.model === DELEGATE.model), JSON.stringify(t2.map(route)))
    check('[select 抛错] 两个还原点失败后 idle 兜底仍切回主模型（配对没被清掉）', h.agent.model.current().model === 'main-model', route(h.agent.model.current()))
  } finally {
    cleanup(h)
  }
}

// ── 场景 7：反例——用户的主模型就是 delegate 同款 → 绝不被「自愈」改掉 ────────────────
{
  const h = makeHost({}, { mainModel: { ...DELEGATE }, sid: 's-main-is-delegate' })
  await h.load(noReflect)
  try {
    h.agent.followup(h.textMsg('平时就用这个模型聊天'))
    const t1 = await h.runTurn(1, () => 'end')
    sendMemoryTurn(h.agent, h.taskMsg('[meow-memory-dream] 整理记忆'), h.ws, '.dsh-meow', 'test-dream')
    await h.runTurn(2, (s) => (s < 2 ? 'tool' : 'end'))
    h.agent.followup(h.textMsg('再来一条'))
    const t3 = await h.runTurn(3, () => 'end')
    check('主模型 = delegate 同款：全程不变', t1.length === 1 && t3.length === 1 && t1[0].model === DELEGATE.model && t3[0].model === DELEGATE.model, JSON.stringify({ t1: t1.map(route), t3: t3.map(route) }))
  } finally {
    cleanup(h)
  }
}

// ── 场景 8：反例——用户亲手在面板里选了 delegate 同款模型 → 之后一直是它 ──────────────
{
  const h = makeHost({}, { sid: 's-user-picks-delegate' })
  await h.load(noReflect)
  try {
    h.agent.followup(h.textMsg('第一条'))
    await h.runTurn(1, () => 'end')
    h.agent.model.select(DELEGATE) // 用户在面板里选的
    h.agent.followup(h.textMsg('我就是要用这个模型'))
    await h.runTurn(2, () => 'end')
    h.agent.followup(h.textMsg('继续'))
    const t3 = await h.runTurn(3, () => 'end')
    check('用户亲手选 delegate 同款：下一条消息不被改回', t3.length === 1 && t3[0].model === DELEGATE.model, JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 9：反例——卡死会话里用户自己改选了第三个模型 → 尊重用户，不再「自愈」──────────
{
  const h = makeHost({}, { sid: 's-user-picks-third' })
  await h.load(noReflect)
  try {
    await makeStuck44(h)
    h.agent.model.select({ provider: 'third-prov', model: 'user-chosen' })
    h.agent.followup(h.textMsg('我自己换了模型'))
    const t3 = await h.runTurn(3, () => 'end')
    check('用户已改选第三个模型：保持用户的选择', t3.length === 1 && t3[0].model === 'user-chosen', JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 10：旧宿主没有 snapshotEvents（只有 ownEvents）→ 自愈照常 ───────────────────
{
  const h = makeHost({}, { sid: 's-no-snapshot', noSnapshotEvents: true })
  await h.load(noReflect)
  try {
    await makeStuck44(h)
    h.agent.followup(h.textMsg('继续'))
    const t3 = await h.runTurn(3, () => 'end')
    check('旧宿主（无 snapshotEvents）：下一条用户消息回到主模型', t3.length === 1 && t3[0].model === 'main-model', JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 11：健康流程不受影响——正常反思轮后最后一条 model/selection 是主模型的还原 ────
{
  const h = makeHost({}, { sid: 's-healthy-untouched' })
  await h.load(cfg())
  try {
    h.agent.followup(h.textMsg('先做任务'))
    await h.runTurn(1, (s) => (s <= 2 ? 'tool' : 'end'))
    await h.runTurn(2, (s) => (s < 2 ? 'tool' : 'end'))
    const sels = h.evs.filter((e) => e.type === 'model/selection').map((e) => route(e.data))
    check('健康流程：日志里只有「切过去 + 切回来」两条 model/selection', sels.length === 2 && sels[0] === 'other-prov/other-model@max' && sels[1] === 'main-prov/main-model', JSON.stringify(sels))
    h.agent.followup(h.textMsg('用户下一条'))
    const t3 = await h.runTurn(3, () => 'end')
    check('健康流程：下一条用户消息仍是主模型，且不多写 model/selection', t3.length === 1 && t3[0].model === 'main-model' && h.evs.filter((e) => e.type === 'model/selection').length === 2, JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 12：同模型只换档位（#142）——用户在空闲时改过档位，随后跑了一轮整理 ────────────
//   这个模式里 delegate 路由 == 主模型路由，用户改档位写的 selection 路由天然等于 delegate 路由，
//   自愈绝不能把用户选的档位当成卡死改回去；但整理轮中途热重载丢配对、停在整理档位上的要救。
for (const reloadMidTurn of [false, true]) {
  const h = makeHost({}, { mainModel: { provider: 'main-prov', model: 'main-model', reasoningEffort: 'high' }, sid: `s-effort-only-${reloadMidTurn}` })
  const effortOnlyCfg = cfg({ reflect: false, delegate: { model: 'main-prov/main-model', effort: 'low' } })
  await h.load(effortOnlyCfg)
  try {
    h.agent.followup(h.textMsg('第一条'))
    await h.runTurn(1, () => 'end')
    h.agent.model.select({ provider: 'main-prov', model: 'main-model', reasoningEffort: 'medium' }) // 用户在面板里改档位（空闲时）
    sendMemoryTurn(h.agent, h.taskMsg('[meow-memory-reflect] 反思'), h.ws, '.dsh-meow', 'test-reflect')
    const t2 = await h.runTurn(2, (s) => (s === 1 ? { mode: 'tool', ...(reloadMidTurn ? { afterStep: () => h.reload(effortOnlyCfg) } : {}) } : 'end'))
    check(`[只换档位 reload=${reloadMidTurn}] 整理轮用整理档位 low`, t2.length === 2 && t2.every((c) => c.reasoningEffort === 'low'), JSON.stringify(t2.map(route)))
    if (reloadMidTurn) check('[只换档位 reload=true] 新实例没有配对，会话停在整理档位 low', h.agent.model.current().reasoningEffort === 'low', route(h.agent.model.current()))
    h.agent.followup(h.textMsg('用户下一条'))
    const t3 = await h.runTurn(3, () => 'end')
    check(
      `[只换档位 reload=${reloadMidTurn}] 下一条用户消息用的是用户选的档位 medium（不是整理档位，也不是更早的 high）`,
      t3.length === 1 && route(t3[0]) === 'main-prov/main-model@medium',
      JSON.stringify(t3.map(route)),
    )
  } finally {
    cleanup(h)
  }
}

// ── 场景 13：反例——用户空闲时亲手把主模型改成 delegate 同款、之后照常聊天 → 绝不被改回 ────
{
  const h = makeHost({}, { sid: 's-idle-pick-then-chat' })
  await h.load(noReflect)
  try {
    h.agent.followup(h.textMsg('第一条'))
    await h.runTurn(1, () => 'end')
    h.agent.model.select(DELEGATE) // 空闲时在面板里选的，位置与 0.44 空闲 dream 的 select 相同
    h.agent.followup(h.textMsg('我就要用这个模型聊'))
    await h.runTurn(2, () => 'end')
    h.agent.followup(h.textMsg('继续'))
    const t3 = await h.runTurn(3, () => 'end')
    check('用户空闲时选 delegate 同款后照常聊天：保持用户的选择', t3.length === 1 && t3[0].model === DELEGATE.model, JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

// ── 场景 14：卡住之后用户改过 delegate.effort 配置 → 仍要自愈（不能拿「当前档位 ≠ 配置档位」提前退出）──
{
  const h = makeHost({}, { mainModel: { provider: 'main-prov', model: 'main-model', reasoningEffort: 'high' }, sid: 's-effort-config-changed' })
  await h.load(cfg({ reflect: false })) // effort: max
  try {
    await makeStuck44(h) // 轮末 finishEffort 写回的是不带档位的 {D}
    await h.reload(cfg({ reflect: false, delegate: { model: `${DELEGATE.provider}/${DELEGATE.model}`, effort: 'low' } })) // 用户把整理档位改成 low
    check('改配置后：会话停在 delegate 且不带档位', route(h.agent.model.current()) === 'other-prov/other-model', route(h.agent.model.current()))
    h.agent.followup(h.textMsg('继续'))
    const t3 = await h.runTurn(3, () => 'end')
    check('改过 delegate.effort 后卡死会话仍自愈（模型 + 档位）', t3.length === 1 && route(t3[0]) === 'main-prov/main-model@high', JSON.stringify(t3.map(route)))
  } finally {
    cleanup(h)
  }
}

closeAllDbs()
rmSync(home, { recursive: true, force: true })
console.log(`\n${total - failures}/${total} passed`)
process.exit(failures > 0 ? 1 : 0)
