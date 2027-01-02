/**
 * delegate.model / delegate.effort「换模型后自动切回主模型」回归测试。
 *
 * 宿主模拟器与时序说明见 ./sim-host.mjs（严格按 dsh-agent-loop 源码建模）。
 *
 * 用法：npm run build && node tests/delegate-model-restore.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 必须先设环境变量、再加载插件模块：home-dir.ts 在模块求值时就把 active 定为
// fallbackHomeDir()（读 MEOW_MEMORY_HOME）。静态 import 会被提升到 env 赋值之前，
// active 锁成真实 ~/.dsh-meow；随后 apply 里的 switchHomeDir（回落链读 env = 空的
// 临时目录）会把真实全局目录整体 rename 进这里，末尾 rmSync(home) 连带删掉。
const home = mkdtempSync(join(tmpdir(), 'meow-delegate-restore-'))
process.env.MEOW_MEMORY_HOME = home
process.env.DSH_HOME = join(home, 'dsh-home')
process.env.DSH_PROFILE_DIR = join(home, 'profile')

const { closeAllDbs } = await import('../lib/index.js')
const { makeHost } = await import('./sim-host.mjs')

let failures = 0
let total = 0
function check(name, cond, detail) {
  total++
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}${cond || detail === undefined ? '' : ` — ${detail}`}`)
  if (!cond) failures++
}

// ── 场景 1：标准反思轮（2 步工具调用）→ 结束后下一条用户消息回到主模型 ──
for (const mainEffort of [undefined, 'low']) {
  const mainModel = { provider: 'main-prov', model: 'main-model', ...(mainEffort ? { reasoningEffort: mainEffort } : {}) }
  const h = makeHost({}, { mainModel, sid: `s-basic-${String(mainEffort)}` })
  await h.load({
    enabled: true,
    projectDir: '.dsh-meow',
    promptLang: 'zh',
    reflectTurns: 2,
    dream: { enabled: false },
    delegate: { model: 'other-prov/other-model', effort: 'max' },
  })
  try {
    // Turn 1：用户任务，2 次工具调用后结束；turn-stopping 触发真实自动反思（由 meow-memory 自己入队并切模型）
    h.agent.followup(h.textMsg('请完成坤宁宫优化任务'))
    // 注：测试文本用通用任务描述，但保持普通中文任务句；触发自动反思
    const t1 = await h.runTurn(1, (s) => (s <= 2 ? 'tool' : 'end'))
    check(`[t1 effort=${mainEffort}] 主任务全程用主模型`, t1.length === 3 && t1.every((c) => c.provider === 'main-prov' && c.model === 'main-model'), JSON.stringify(t1.map((c) => c.provider + '/' + c.model)))
    const reflectMsgQueued = h.agent.inbox.nextTurn.some((m) => m.content?.some?.((b) => b.text?.startsWith?.('[meow-memory-reflect]')))
    check(`[t1 effort=${mainEffort}] turn 1 收尾自动排入反思轮`, reflectMsgQueued === true)

    // Turn 2：反思轮跑 2 步（第 1 步 memory_search 工具调用，第 2 步纯文本收尾）
    const t2 = await h.runTurn(2, (s) => (s < 2 ? 'tool' : 'end'))
    check(
      `[t2 effort=${mainEffort}] 反思轮第 1、2 步全部用 delegate 模型 + max 档位`,
      t2.length === 2 && t2.every((c) => c.provider === 'other-prov' && c.model === 'other-model' && c.reasoningEffort === 'max'),
      JSON.stringify(t2),
    )

    // Turn 3：用户随后发来的普通消息（正是用户反馈「在 QQ 上发了一条消息后模型切走了」的轮次）
    h.agent.followup(h.textMsg('你看这效果正常么', { kind: 'user' }))
    const t3 = await h.runTurn(3, () => 'end')
    check(
      `[t3 effort=${mainEffort}] 用户下一条消息切回主模型（provider/model/effort 完整还原）`,
      t3.length === 1 && t3[0].provider === 'main-prov' && t3[0].model === 'main-model' && t3[0].reasoningEffort === mainEffort,
      JSON.stringify(t3),
    )
  } finally {
    closeAllDbs()
    rmSync(h.ws, { recursive: true, force: true })
  }
}

// ── 场景 2：反思轮开头在 agent/pre-step 内发生自动压缩（compaction/* 先于 user/message 落盘） ──
{
  const mainModel = { provider: 'main-prov', model: 'main-model' }
  const h = makeHost({}, { mainModel, sid: 's-compact' })
  await h.load({
    enabled: true,
    projectDir: '.dsh-meow',
    promptLang: 'zh',
    reflectTurns: 2,
    dream: { enabled: false },
    delegate: { model: 'other-prov/other-model', effort: 'max' },
  })
  // 注册在插件之后，包在 waterfall 外层：在 pre-step 里模拟压缩写 checkpoint
  h.listeners.get('agent/pre-step').unshift(async (payload, next) => {
    if (payload.turn === 2 && payload.step === 1) {
      h.append('compaction/start', { compactionId: 'c-test', turn: 2 })
      h.append('compaction/summary', { compactionId: 'c-test', summary: [{ type: 'text', text: '摘要' }] })
      h.append('compaction/end', { compactionId: 'c-test', turn: 2 })
    }
    return next()
  })
  try {
    h.agent.followup(h.textMsg('先做一轮长任务'))
    await h.runTurn(1, (s) => (s <= 2 ? 'tool' : 'end'))
    const t2 = await h.runTurn(2, (s) => (s < 2 ? 'tool' : 'end'))
    check('压缩插入反思轮开头：反思轮仍用 delegate 模型', t2.length === 2 && t2.every((c) => c.provider === 'other-prov' && c.model === 'other-model'), JSON.stringify(t2.map((c) => c.model)))
    h.agent.followup(h.textMsg('用户后续消息'))
    const t3 = await h.runTurn(3, () => 'end')
    check('压缩插入反思轮开头：下一轮用户消息回到主模型', t3.length === 1 && t3[0].provider === 'main-prov' && t3[0].model === 'main-model', JSON.stringify(t3))
  } finally {
    closeAllDbs()
    rmSync(h.ws, { recursive: true, force: true })
  }
}

// ── 场景 3：整理轮执行中用户 steer 插话（next-step 普通消息被 claim）→ 该步起回到主模型 ──
{
  const mainModel = { provider: 'main-prov', model: 'main-model' }
  const h = makeHost({}, { mainModel, sid: 's-steer' })
  await h.load({
    enabled: true,
    projectDir: '.dsh-meow',
    promptLang: 'zh',
    reflect: false,
    dream: { enabled: false },
    delegate: { model: 'other-prov/other-model', effort: 'max' },
  })
  const { sendMemoryTurn } = await import('../lib/index.js')
  try {
    sendMemoryTurn(
      h.agent,
      { role: 'user', content: [{ type: 'text', text: '[meow-memory-dream] 请整理记忆' }], source: { kind: 'plugin:meow-memory' } },
      h.ws,
      '.dsh-meow',
      'test-dream',
    )
    const t1 = await h.runTurn(1, (s) => {
      if (s === 1) return { mode: 'tool', afterStep: () => h.agent.steer(h.textMsg('等等，先处理我这个新需求')) }
      return 'end'
    })
    check(
      '用户 steer 插话进整理轮：插话所在的下一步立即用主模型',
      t1.length === 2 && t1[0].model === 'other-model' && t1[1].provider === 'main-prov' && t1[1].model === 'main-model',
      JSON.stringify(t1),
    )
    h.agent.followup(h.textMsg('继续说刚才的需求'))
    const t2 = await h.runTurn(2, () => 'end')
    check('steer 插话后下一轮仍是主模型', t2.length === 1 && t2[0].model === 'main-model', JSON.stringify(t2))
  } finally {
    closeAllDbs()
    rmSync(h.ws, { recursive: true, force: true })
  }
}

// ── 场景 4：用户在整理轮内手动切了别的模型 → 还原逻辑绝不覆盖用户选择 ──
{
  const mainModel = { provider: 'main-prov', model: 'main-model' }
  const h = makeHost({}, { mainModel, sid: 's-user-pick' })
  await h.load({
    enabled: true,
    projectDir: '.dsh-meow',
    promptLang: 'zh',
    reflect: false,
    dream: { enabled: false },
    delegate: { model: 'other-prov/other-model', effort: 'max' },
  })
  const { sendMemoryTurn } = await import('../lib/index.js')
  try {
    sendMemoryTurn(
      h.agent,
      { role: 'user', content: [{ type: 'text', text: '[meow-memory-dream] 请整理记忆' }], source: { kind: 'plugin:meow-memory' } },
      h.ws,
      '.dsh-meow',
      'test-dream',
    )
    const t1 = await h.runTurn(1, (s) => {
      if (s === 1) {
        return {
          mode: 'tool',
          afterStep: () => h.agent.model.select({ provider: 'third-prov', model: 'user-chosen' }),
        }
      }
      return 'end'
    })
    h.agent.followup(h.textMsg('下一轮'))
    const t2 = await h.runTurn(2, () => 'end')
    check(
      '用户整理轮内手动改选模型不被还原覆盖',
      t1[0].model === 'other-model' && t2.length === 1 && t2[0].provider === 'third-prov' && t2[0].model === 'user-chosen',
      JSON.stringify({ t1: t1.map((c) => c.model), t2 }),
    )
  } finally {
    closeAllDbs()
    rmSync(h.ws, { recursive: true, force: true })
  }
}

// ── 场景 5：旧宿主无 model.select（走 agent/request waterfall）→ 首步也能委托且下一轮还原 ──
{
  const mainModel = { provider: 'main-prov', model: 'main-model' }
  const h = makeHost({}, { mainModel, sid: 's-legacy', legacyNoSelect: true })
  await h.load({
    enabled: true,
    projectDir: '.dsh-meow',
    promptLang: 'zh',
    reflectTurns: 2,
    dream: { enabled: false },
    delegate: { model: 'other-prov/other-model', effort: 'max' },
  })
  try {
    h.agent.followup(h.textMsg('先做任务'))
    const t1 = await h.runTurn(1, (s) => (s <= 2 ? 'tool' : 'end'))
    check('legacy waterfall：主任务用主模型', t1.every((c) => c.model === 'main-model'), JSON.stringify(t1))
    const t2 = await h.runTurn(2, (s) => (s < 2 ? 'tool' : 'end'))
    check(
      'legacy waterfall：反思轮第 1、2 步（含 user/message 落盘前）都用 delegate 模型',
      t2.length === 2 && t2.every((c) => c.provider === 'other-prov' && c.model === 'other-model' && c.reasoningEffort === 'max'),
      JSON.stringify(t2),
    )
    h.agent.followup(h.textMsg('用户消息'))
    const t3 = await h.runTurn(3, () => 'end')
    check('legacy waterfall：下一轮用户消息回到主模型', t3.length === 1 && t3[0].provider === 'main-prov' && t3[0].model === 'main-model', JSON.stringify(t3))
  } finally {
    closeAllDbs()
    rmSync(h.ws, { recursive: true, force: true })
  }
}

closeAllDbs()
rmSync(home, { recursive: true, force: true })
console.log(`\n${total - failures}/${total} passed`)
process.exit(failures > 0 ? 1 : 0)
