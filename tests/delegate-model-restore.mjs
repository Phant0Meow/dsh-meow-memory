/**
 * delegate.model / delegate.effort「换模型后自动切回主模型」回归测试。
 *
 * 时序严格按 DSH 0.3/0.4 dsh-agent-loop 源码建模（不是简化假时序）：
 *   turn/start
 *   → 每步 preStep():
 *       inbox.claim()          —— 同步逐个 emit agent/inbox/claimed({ agent, message, turn })
 *       selection = model.current()  —— 在 claim 之后、agent/pre-step 之前拍快照，本步固定
 *       agent/pre-step waterfall     —— 此时 claimed 的 user/message 尚未落 session 事件流！
 *                                      （压缩等插件可在 waterfall 内写 compaction/* 事件）
 *   → step():
 *       step/start 落盘
 *       把 decision.messages append 成 user/message
 *       prepareRequest / buildRequest：request/header.config = { ...selection, ...maxTokens }
 *       assistant/message（可带 tool-call）→ step/end
 *   → 满足收尾条件时 agent/turn-stopping（turn/end 之前）→ finally 落 turn/end → session/event
 *   → inbox.hasPending 时立刻进入下一 turn，否则 agent/status: idle。
 *
 * modelSelection 投影按 @deepseek-ai/dsh-agent model-selection.js 的
 *   pending / lastUsed / sameModelSelection 退休规则实现。
 *
 * 用法：npm run build && node tests/delegate-model-restore.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  closeAllDbs,
  disableWorkspaceTrust,
} from '../lib/index.js'

const home = mkdtempSync(join(tmpdir(), 'meow-delegate-restore-'))
process.env.MEOW_MEMORY_HOME = home
process.env.DSH_HOME = join(home, 'dsh-home')
process.env.DSH_PROFILE_DIR = join(home, 'profile')

let failures = 0
let total = 0
function check(name, cond, detail) {
  total++
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}${cond || detail === undefined ? '' : ` — ${detail}`}`)
  if (!cond) failures++
}

function sameModelSelection(a, b) {
  if (a === b) return true
  if (a == null || b == null) return false
  return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}

function toSelection(s) {
  return {
    provider: s.provider,
    model: s.model,
    ...(s.reasoningEffort === undefined ? {} : { reasoningEffort: s.reasoningEffort }),
  }
}

function selectionOfHeader(header) {
  const cfg = header?.config ?? {}
  return toSelection({
    provider: cfg.provider,
    model: cfg.model,
    ...(header?.adapterDefaults?.reasoningEffort === true ? {} : { reasoningEffort: cfg.reasoningEffort }),
  })
}

function makeHost(config, opts = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'meow-del-ws-'))
  const evs = []
  const listeners = new Map()
  let selState = { lastUsed: null, pending: null }
  const inbox = { nextTurn: [], nextStep: [] }
  const mainInitial = opts.mainModel ?? { provider: 'main-prov', model: 'main-model' }
  selState.lastUsed = { ...mainInitial }

  const applyProjection = (ev) => {
    if (ev.type === 'model/selection') {
      if (!sameModelSelection(selState.pending, ev.data)) selState = { ...selState, pending: ev.data }
      return
    }
    if (ev.type !== 'request/header') return
    const lastUsed = selectionOfHeader(ev.data.header)
    const pending = sameModelSelection(selState.pending, lastUsed) ? null : selState.pending
    selState = { lastUsed, pending }
  }

  const session = {
    header: { id: opts.sid ?? 's-del-restore', cwd: ws },
    events: evs,
    ownEvents: () => evs,
  }

  const emitEventListeners = (ev) => {
    for (const fn of listeners.get('session/event') ?? []) fn(session, ev)
  }

  const append = (type, data) => {
    const ev = { type, seq: evs.length + 1, time: Date.now(), data }
    evs.push(ev)
    applyProjection(ev)
    emitEventListeners(ev)
    return ev
  }

  const recordedSelection = () => selState.pending ?? selState.lastUsed
  let agent
  agent = {
    session,
    inbox,
    model: {
      current: () => {
        const r = recordedSelection()
        return r ? { ...r } : { ...mainInitial }
      },
      select: (s) => {
        if (sameModelSelection(recordedSelection(), toSelection(s))) return
        append('model/selection', toSelection(s))
      },
    },
    followup: (msg) => {
      inbox.nextTurn.push(msg)
    },
    steer: (msg) => {
      inbox.nextStep.push(msg)
    },
  }
  // 旧宿主无 model.select 时测试 legacy waterfall
  if (opts.legacyNoSelect) delete agent.model.select

  const handlers = listeners
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: console.error },
    tools: { register: () => {} },
    on: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    effect: (fn) => {
      const d = fn?.()
      return typeof d === 'function' ? d : () => {}
    },
    get: () => undefined,
    subagents: { start: () => { throw new Error('subagents not expected') } },
  }

  const runWaterfall = async (name, payload, terminal) => {
    const fns = (listeners.get(name) ?? []).slice()
    let idx = -1
    const next = async () => {
      idx++
      if (idx < fns.length) return fns[idx](payload, next)
      if (idx > fns.length) throw new Error(`next() called twice in ${name}`)
      return terminal()
    }
    return next()
  }

  const claim = (target, turn) => {
    const claimed = inbox.nextStep.splice(0, inbox.nextStep.length)
    if (target === 'next-turn' && inbox.nextTurn.length > 0) claimed.push(inbox.nextTurn.shift())
    append('agent/inbox/spliced', {
      target, start: 0,
      ...(claimed.length > 0 ? { removedCount: claimed.length } : {}),
      inserted: [],
    })
    for (const message of claimed) {
      for (const fn of listeners.get('agent/inbox/claimed') ?? []) fn({ agent, message, turn })
    }
    return claimed
  }

  const textMsg = (text, source = { kind: 'user' }) => ({ role: 'user', content: [{ type: 'text', text }], source })

  /**
   * 跑一个 turn。返回本 turn 所有 request/header 的 config 列表。
   * planStep(stepIndex) 可返回：
   *  - 'end'：本步跑完即结束本 turn（无 tool call）
   *  - 'tool'：本步产生一次 tool call，继续下一步
   *  - { afterStep?: () => void }：step 结束后的附加动作（如用户 steer 插话）
   */
  const runTurn = async (turnNum, planStep) => {
    append('turn/start', { turn: turnNum })
    const configs = []
    let step = 0
    let turnEnds = false
    while (true) {
      step++
      const target = step === 1 ? 'next-turn' : 'next-step'
      const claimed = claim(target, turnNum)
      const selection = agent.model.current()
      const decision = await runWaterfall('agent/pre-step', {
        agent,
        messages: claimed,
        turn: turnNum,
        step,
        modelSelection: selection,
        signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages: claimed }))

      if (decision?.kind === 'reject') {
        turnEnds = true
      } else {
        append('step/start', { turn: turnNum, step })
        const mode = planStep(step) ?? 'end'
        const isTool = mode === 'tool' || (typeof mode === 'object' && mode.mode === 'tool')
        // 与宿主 prepareRequest 一致：先跑 agent/request waterfall（入参为 preStep 拍下的
        // selection + maxTokens），此时尚未 append 本步 user/message。
        const seedConfig = { ...(selection ?? {}), maxTokens: 131072 }
        const proposed = await runWaterfall('agent/request', {
          agent, turn: turnNum, step, signal: new AbortController().signal,
        }, async () => seedConfig)
        for (const m of decision.messages ?? []) {
          append('user/message', { role: 'user', content: m.content, source: m.source })
        }
        const cfg = proposed
        append('request/header', { header: { config: cfg, adapterDefaults: { maxTokens: true } } })
        configs.push(cfg)
        append('assistant/message', {
          turn: turnNum,
          step,
          message: {
            role: 'assistant',
            content: isTool
              ? [{ type: 'tool-call', id: `c-${turnNum}-${step}`, name: 'bash', arguments: '{}' }]
              : [{ type: 'text', text: `reply t${turnNum} s${step}` }],
          },
        })
        append('step/end', { turn: turnNum, step })
        if (!isTool) turnEnds = true
        if (typeof mode === 'object' && typeof mode.afterStep === 'function') mode.afterStep()
      }

      if (turnEnds && inbox.nextStep.length === 0) {
        for (const fn of listeners.get('agent/turn-stopping') ?? []) {
          await fn({ agent, turn: turnNum, signal: new AbortController().signal })
        }
      }
      if (turnEnds && inbox.nextStep.length === 0) break
      // 防御死循环
      if (step > 40) throw new Error(`turn ${turnNum} exceeded 40 steps`)
    }
    append('turn/end', { turn: turnNum, reason: { kind: 'completed' } })
    const hasPending = inbox.nextTurn.length > 0 || inbox.nextStep.length > 0
    if (!hasPending) {
      for (const fn of listeners.get('agent/status') ?? []) fn({ agent, status: 'idle' })
    }
    return configs
  }

  return { ctx, agent, evs, listeners, runTurn, textMsg, ws, append }
}

async function applyPlugin(ctx, cfg) {
  try {
    await apply(ctx, cfg)
  } finally {
    disableWorkspaceTrust()
  }
}

// ── 场景 1：标准反思轮（2 步工具调用）→ 结束后下一条用户消息回到主模型 ──
for (const mainEffort of [undefined, 'low']) {
  const mainModel = { provider: 'main-prov', model: 'main-model', ...(mainEffort ? { reasoningEffort: mainEffort } : {}) }
  const h = makeHost({}, { mainModel, sid: `s-basic-${String(mainEffort)}` })
  await applyPlugin(h.ctx, {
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
  await applyPlugin(h.ctx, {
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
  await applyPlugin(h.ctx, {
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
  await applyPlugin(h.ctx, {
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
  await applyPlugin(h.ctx, {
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
