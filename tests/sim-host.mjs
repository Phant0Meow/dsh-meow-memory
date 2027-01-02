/**
 * dsh-agent-loop 宿主模拟器（delegate 模型切换相关回归测试共用）。
 *
 * 时序严格按 DSH 0.3 dsh-agent-loop / dsh-agent 源码建模（不是简化假时序）：
 *   turn/start
 *   → 每步 preStep():
 *       inbox.claim()          —— 同步逐个 emit agent/inbox/claimed({ agent, message, turn })
 *       selection = model.current()  —— 在 claim 之后、agent/pre-step 之前拍快照，本步固定
 *       agent/pre-step waterfall     —— 此时 claimed 的 user/message 尚未落 session 事件流！
 *                                      （压缩等插件可在 waterfall 内写 compaction/* 事件）
 *   → step():
 *       step/start 落盘
 *       agent/request waterfall → request/header（step 内、user/message 之前）
 *       把 decision.messages append 成 user/message
 *       assistant/message（可带 tool-call）→ step/end
 *       抛错 / 中止：finally 里照样落 step/end，**不发 turn-stopping**，
 *       turn/end 的 reason.kind 为 error / aborted（dsh-agent-loop turn() 的 catch/finally）
 *   → 满足收尾条件时 agent/turn-stopping（turn/end 之前）→ finally 落 turn/end → session/event
 *   → inbox.hasPending 时立刻进入下一 turn，否则 agent/status: idle。
 *
 * modelSelection 投影按 @deepseek-ai/dsh-agent model-selection 的
 *   pending / lastUsed / sameModelSelection 退休规则实现；AgentModel.select 是持久化的
 *   （append model/selection），这正是「配对丢了会话就永久停在 delegate」的根源。
 *
 * 用法：import { makeHost } from './sim-host.mjs'
 *   const h = makeHost({}, { mainModel: { provider, model }, sid })
 *   await h.load(cfg)          // apply 插件（收集 disposer）
 *   await h.reload(cfg)        // 卸载上一实例再 apply——模拟插件热重载：内存态（配对表）全丢
 *   await h.runTurn(n, plan)   // plan(step) → 'end' | 'tool' | { mode, afterStep }
 *   h.emitCreated()            // emit agent/created（会话打开 / 恢复时宿主发的）
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  disableWorkspaceTrust,
} from '../lib/index.js'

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

export function makeHost(config, opts = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'meow-del-ws-'))
  const evs = []
  const listeners = new Map()
  const disposers = []
  /** 让接下来 N 次 model.select 抛错（模拟会话暂不可写），每次自减。 */
  const failures = { select: 0 }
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
    // 0.3 宿主：全量快照（含 fork 继承前缀），缓存到下一次 append；旧宿主没有这个方法
    ...(opts.noSnapshotEvents ? {} : { snapshotEvents: () => evs }),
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
        if (failures.select > 0) {
          failures.select--
          throw new Error('session not writable')
        }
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
      const dispose = () => {
        const arr = listeners.get(name)
        const i = arr?.indexOf(fn) ?? -1
        if (i >= 0) arr.splice(i, 1)
      }
      disposers.push(dispose)
      return dispose
    },
    effect: (fn) => {
      const d = fn?.()
      const dispose = typeof d === 'function' ? d : () => {}
      disposers.push(dispose)
      return dispose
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
  const taskMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'plugin:meow-memory' } })

  /**
   * 跑一个 turn。返回本 turn 所有 request/header 的 config 列表。
   * planStep(stepIndex) 可返回：
   *  - 'end'：本步跑完即结束本 turn（无 tool call）
   *  - 'tool'：本步产生一次 tool call，继续下一步
   *  - { mode: 'tool' | 'end' | 'throw' | 'abort', afterStep?: () => void }
   *    throw / abort = 本步模型调用失败 / 用户按停止（不发 turn-stopping）；afterStep 在 step 结束后执行
   */
  const runTurn = async (turnNum, planStep) => {
    append('turn/start', { turn: turnNum })
    const configs = []
    let step = 0
    let turnEnds = false
    let endReason = { kind: 'completed' }
    try {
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
          endReason = { kind: 'blocked' }
        } else {
          append('step/start', { turn: turnNum, step })
          const mode = planStep(step) ?? 'end'
          const isTool = mode === 'tool' || (typeof mode === 'object' && mode.mode === 'tool')
          const failing = typeof mode === 'object' && (mode.mode === 'throw' || mode.mode === 'abort')
          try {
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
            append('request/header', { header: { config: cfg, adapterDefaults: { maxTokens: true } }, reason: 'step' })
            configs.push(cfg)
            if (failing) {
              const err = new Error(mode.mode === 'abort' ? 'aborted' : 'model call failed')
              err.code = mode.mode === 'abort' ? 'ABORTED' : 'TRANSPORT'
              throw err
            }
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
          } finally {
            append('step/end', { turn: turnNum, step })
          }
          if (!isTool) turnEnds = true
          if (typeof mode === 'object' && typeof mode.afterStep === 'function') await mode.afterStep()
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
    } catch (error) {
      endReason = { kind: error.message === 'aborted' ? 'aborted' : 'error', error: { code: error.code ?? 'UNKNOWN', message: error.message } }
    } finally {
      append('turn/end', { turn: turnNum, reason: endReason })
      const hasPending = inbox.nextTurn.length > 0 || inbox.nextStep.length > 0
      if (!hasPending) {
        for (const fn of listeners.get('agent/status') ?? []) fn({ agent, status: 'idle' })
      }
    }
    return configs
  }

  /** apply 插件；测试 harness 不跑信任门。 */
  const load = async (cfg) => {
    try {
      await apply(ctx, cfg)
    } finally {
      disableWorkspaceTrust()
    }
  }
  /** 卸载当前插件实例（跑掉全部 disposer：监听器、定时器）。 */
  const unload = () => {
    for (const d of disposers.splice(0).reverse()) {
      try { d() } catch { /* dispose 失败不影响测试 */}
    }
  }
  /** 模拟插件热重载 / 宿主重启后的新实例：旧监听器全部退场，内存态（配对表）归零。 */
  const reload = async (cfg) => {
    unload()
    await load(cfg)
  }
  /** 宿主在会话被创建 / 恢复成 agent 时 emit agent/created({ agent, signal })。 */
  const emitCreated = async () => {
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn({ agent, signal: new AbortController().signal })
    }
  }

  return { ctx, agent, evs, listeners, runTurn, textMsg, taskMsg, ws, append, load, unload, reload, emitCreated, failures }
}
