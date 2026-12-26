/** #89: use a real DOM/MutationObserver, not a selector stub that can hide cross-view writes. */
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const { outputFiles } = await build({
  stdin: {
    contents: `export { mountMemoryFoldView } from './src/client.ts';
      export { computeFoldGroups, computeInjectionGroups, memoryTurnNumbers } from './src/client-fold.ts';
      export { startDelegateStateSync } from './src/client-delegate-notice.ts';
      export { pollDreamEventsOnce } from './src/client-dream-events.ts';
      export { setUiLocaleForTest } from './src/i18n/index.ts';`,
    resolveDir: process.cwd(),
  },
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  // The controller under test is DOM-only. React hooks must never run in this test.
  plugins: [{ name: 'unused-react', setup(b) {
    b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'unused-react', sideEffects: false }))
    b.onLoad({ filter: /.*/, namespace: 'unused-react' }, () => ({ contents:
      `const unused = () => { throw new Error('Unexpected React hook in DOM controller'); };
       export { unused as createElement, unused as useCallback, unused as useEffect,
         unused as useLayoutEffect, unused as useMemo, unused as useRef, unused as useState };` }))
  } }],
})
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost' })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
  CSS: { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`) },
})
const wait = (ms = 250) => new Promise(resolve => setTimeout(resolve, ms))
const query = (root, selector) => root.querySelector(selector)
const foldBody = root => query(root, '[data-meow-memory-body]')
const injAnchor = root => query(root, '[data-meow-injection-anchor]')
const noticeLabel = root => query(root, '[data-meow-delegate-bubble]')?.textContent
const hidden = row => row.hasAttribute('data-meow-memory-folded')
let syncDispose
const panes = []
let checks = 0
function check(name, fn) { fn(); checks++; console.log(`PASS: ${name}`) }

function pane(prefix, { shared = false, fallback = false, parent = document.body, empty = false } = {}) {
  const root = document.createElement('section')
  root.setAttribute('data-conversation-scroll', '')
  parent.append(root)
  const flow = document.createElement('div')
  flow.setAttribute('data-chat-flow', '')
  root.append(flow)
  const composer = document.createElement('div')
  composer.setAttribute('data-composer-seat', '')
  composer.innerHTML = '<span data-meow-memory-dock style="display:none"></span>'
  root.append(composer)
  const nodes = new Map()
  const rows = {}
  const key = name => `${shared ? 'shared' : prefix}-${name}`
  const add = (name, turn, kind, data, text) => {
    const id = key(name)
    nodes.set(id, { key: id, kind, location: { kind: 'turn', turn: { turn } }, data })
    if (!(fallback && name === 'injection')) {
      const row = document.createElement('div')
      row.setAttribute('data-chat-flow-key', id)
      row.setAttribute('data-chat-turn', String(turn))
      row.textContent = text
      flow.append(row)
      rows[name] = row
    }
  }
  const context = (text, meta) => ({
    content: [{ type: 'text', text }], time: Date.now(),
    source: { kind: 'plugin:meow-memory', memory: meta },
  })
  if (!empty) {
    add('injection', 1, 'context', context(`${prefix} memory`, { kind: 'initial' }), `${prefix} injection`)
    add('user', 1, 'user', { source: { kind: 'user' } }, `${prefix} question`)
    add('reflect', 2, 'context', context('[meow-memory-reflect]', { kind: 'reflect' }), `${prefix} reflection`)
    add('answer', 2, 'assistant', { status: 'settled', blocks: [] }, `${prefix} answer`)
    add('notice', 3, 'context', context('【记忆整理标记】', { kind: 'dream-marker', sessionId: prefix }), `${prefix} dream`)
  }
  const nav = document.createElement('nav')
  nav.style.setProperty('--turn-rail-inset', '10px')
  nav.innerHTML = '<div style="display:flex"><button aria-label="Turn 2"></button></div>'
  root.append(nav)
  const p = { root, flow, rows, nodes, key, nav, reads: 0, expanded: new Set(), injExpanded: new Set() }
  p.read = () => {
    p.reads++
    const snapshot = { chat: { order: [...p.nodes.keys()], nodes: p.nodes } }
    return {
      snapshot, groups: api.computeFoldGroups(snapshot), injGroups: api.computeInjectionGroups(snapshot),
      memTurns: api.memoryTurnNumbers(snapshot), expanded: p.expanded, injExpanded: p.injExpanded,
      toggle(id) { p.expanded.has(id) ? p.expanded.delete(id) : p.expanded.add(id); p.view.apply() },
      toggleInj(id) { p.injExpanded.has(id) ? p.injExpanded.delete(id) : p.injExpanded.add(id); p.view.apply() },
    }
  }
  p.view = api.mountMemoryFoldView(root, p.read)
  panes.push(p)
  return p
}

try {
  api.setUiLocaleForTest('en')
  const a = pane('main')
  const b = pane('side')
  await wait()
  check('two conversations keep their own injection/fold/delegate bars', () => {
    for (const p of [a, b]) {
      assert.equal(p.flow.querySelectorAll('[data-meow-injection-anchor]').length, 1)
      assert.equal(injAnchor(p.root).getAttribute('data-meow-injection-anchor'), p.key('injection'))
      assert.ok(foldBody(p.root)); assert.match(noticeLabel(p.root), /in progress/)
    }
  })

  // #93：PTC 会话里宿主给聊天流设两级 data-chat-flow 容器（属性值空串），旧实现
  // querySelectorAll 全匹配 → 每层各插一次横条（报告者实测一份内容最多 7 份、
  // 13 个锚点只有 2 个唯一 id）。作用域化后 chatFlows 只保留最外层容器：
  // 内层零锚点、外层无重复。
  const ptc = pane('ptc')
  const innerFlow = document.createElement('div')
  innerFlow.setAttribute('data-chat-flow', '')
  innerFlow.setAttribute('data-step-process-content', '')
  ptc.flow.append(innerFlow)
  const innerFlow2 = document.createElement('div')
  innerFlow2.setAttribute('data-chat-flow', '')
  innerFlow2.setAttribute('data-step-process-content', '')
  ptc.flow.append(innerFlow2)
  await wait()
  check('nested same-view flow containers get no duplicate bars (#93)', () => {
    assert.equal(ptc.flow.querySelectorAll('[data-meow-injection-anchor]').length, 1)
    assert.equal(innerFlow.querySelectorAll('[data-meow-injection-anchor]').length, 0)
    assert.equal(innerFlow2.querySelectorAll('[data-meow-injection-anchor]').length, 0)
    assert.equal(ptc.flow.querySelectorAll('[data-meow-memory-anchor]').length, 1)
    assert.equal(innerFlow.querySelectorAll('[data-meow-memory-anchor]').length, 0)
    assert.equal(innerFlow2.querySelectorAll('[data-meow-memory-anchor]').length, 0)
  })
  let mutations = 0
  const watch = new MutationObserver(records => { mutations += records.length })
  watch.observe(document.body, { childList: true, characterData: true, subtree: true })
  await wait(400)
  check('no self-sustaining mutations after initial rendering', () => assert.equal(mutations, 0))
  watch.disconnect()
  const bReads = b.reads
  a.rows.user.append(' streaming')
  await wait()
  check('sibling streaming does not wake the other observer', () => assert.equal(b.reads, bReads))

  // #100：虚拟滚动下组内行全部未挂载 → 空卡片。修复：占位提示行 + 行挂载后自愈重填。
  const virt = pane('virtual-scroll')
  virt.flow.removeChild(virt.rows.reflect)
  virt.flow.removeChild(virt.rows.answer)
  query(virt.root, '[data-meow-memory-anchor] > button').click()
  check('empty group shows placeholder hint instead of a blank card (#100)', () => {
    const body = foldBody(virt.root)
    assert.equal(body.querySelectorAll('[data-chat-call-id]').length, 0)
    assert.ok(body.querySelector('[data-meow-memory-unloaded]'))
    assert.match(body.textContent, /not loaded yet|未加载/)
  })
  virt.flow.append(virt.rows.reflect, virt.rows.answer)
  await wait()
  check('rows mounting later self-heals the expanded card (#100)', () => {
    const body = foldBody(virt.root)
    assert.equal(body.querySelector('[data-meow-memory-unloaded]'), null)
    assert.match(body.textContent, /virtual-scroll reflection|virtual-scroll answer/)
  })

  const plain = pane('plain', { empty: true })
  plain.flow.innerHTML = '<div data-chat-turn="1">ordinary message</div>'
  const fallback = pane('fallback', { fallback: true })
  await wait()
  check('legacy turn fallback stays inside its own view and leaves user row visible', () => {
    assert.ok(injAnchor(fallback.root)); assert.equal(hidden(fallback.rows.user), false)
    assert.equal(injAnchor(plain.root), null)
    assert.equal(query(plain.nav, 'div').style.display, 'flex')
  })

  // v0.39.0：首轮也跑命中——同一轮里两条注入（首轮快照 + 关键词命中）。横条顺序 = 首轮在
  // 上、命中在下，都落在用户消息上方。两代宿主结构各验一遍：旧宿主注入块自成一行（原行
  // 隐藏、横条原位）；0.2.x 起注入块被排除出可见流（横条回退到该轮首行上方）。
  const ctxNode2 = (key, text, kind) => ({ key, kind: 'context', location: { kind: 'turn', turn: { turn: 1 } },
    data: { content: [{ type: 'text', text }], time: Date.now(), source: { kind: 'plugin:meow-memory', form: 'snapshot',
      sections: [{ name: '__meta__', text: JSON.stringify({ kind, ids: [] }) }] } } })
  const twoBars = (name, ownRows) => {
    const p = pane(name, { empty: true })
    const addRow = (node, text) => {
      const el = document.createElement('div')
      el.setAttribute('data-chat-flow-key', p.key(node))
      el.setAttribute('data-chat-turn', '1')
      el.textContent = text
      p.flow.append(el)
      p.rows[node] = el
    }
    p.nodes.set(p.key('first'), ctxNode2(p.key('first'), '===== 长期记忆 =====\n长期记忆正文', 'initial'))
    p.nodes.set(p.key('hit'), ctxNode2(p.key('hit'), '可能相关的记忆，仅供参考：\n命中正文', 'hit'))
    p.nodes.set(p.key('user'), { key: p.key('user'), kind: 'user', location: { kind: 'turn', turn: { turn: 1 } }, data: { source: { kind: 'user' } } })
    if (ownRows) { addRow('first', '长期记忆正文'); addRow('hit', '命中正文') }
    addRow('user', '第一句话')
    // 空面板挂载后才补的节点 / 行不会唤醒 observer 路径（#144）——显式走一次渲染路径
    p.view.sync()
    return p
  }
  const anchorsOf = p => [...p.flow.querySelectorAll('[data-meow-injection-anchor]')]
  const barsOf = p => anchorsOf(p).map(a => query(a, ':scope > button').textContent)
  const injBodiesOf = p => anchorsOf(p).map(a => query(a, '[data-meow-injection-body]'))
  const twoExact = twoBars('two-exact', true)
  const twoFallback = twoBars('two-fallback', false)
  await wait()
  check('same-turn first + hit bars stack in injection order (legacy host: injection rows exist)', () => {
    assert.deepEqual(barsOf(twoExact), ['▸ Memory injected (long-term)', '▸ Memory injected (keyword hits)'])
    assert.deepEqual(anchorsOf(twoExact).map(a => a.getAttribute('data-meow-injection-anchor')), [twoExact.key('first'), twoExact.key('hit')])
    const kids = [...twoExact.flow.children]
    const at = el => kids.indexOf(el)
    const [aFirst, aHit] = anchorsOf(twoExact)
    assert.ok(at(aFirst) < at(twoExact.rows.first) && at(twoExact.rows.first) < at(aHit)
      && at(aHit) < at(twoExact.rows.hit) && at(twoExact.rows.hit) < at(twoExact.rows.user))
    assert.equal(hidden(twoExact.rows.first), true); assert.equal(hidden(twoExact.rows.hit), true)
    assert.equal(hidden(twoExact.rows.user), false)
  })
  check('same-turn first + hit bars stack in injection order (0.2.x+: no injection rows)', () => {
    assert.deepEqual(barsOf(twoFallback), ['▸ Memory injected (long-term)', '▸ Memory injected (keyword hits)'])
    const [aFirst, aHit] = anchorsOf(twoFallback)
    assert.equal(aFirst.nextElementSibling, aHit)
    assert.equal(aHit.nextElementSibling, twoFallback.rows.user)
    assert.equal(hidden(twoFallback.rows.user), false)
  })
  // 两块各自展开 / 收起，互不影响
  query(anchorsOf(twoFallback)[1], ':scope > button').click()
  check('each same-turn bar expands on its own', () => {
    const [bFirst, bHit] = injBodiesOf(twoFallback)
    assert.equal(bFirst.style.display, 'none')
    assert.equal(bHit.style.display, 'block')
    assert.match(bHit.textContent, /命中正文/)
    assert.match(barsOf(twoFallback)[1], /^▾ /)
    assert.match(barsOf(twoFallback)[0], /^▸ /)
  })
  query(anchorsOf(twoFallback)[1], ':scope > button').click()
  check('collapsing the hit bar leaves the first bar untouched', () => {
    const [bFirst, bHit] = injBodiesOf(twoFallback)
    assert.equal(bFirst.style.display, 'none')
    assert.equal(bHit.style.display, 'none')
  })

  const x = pane('fork-a', { shared: true })
  const y = pane('fork-b', { shared: true })
  query(x.root, '[data-meow-memory-anchor] > button').click()
  check('expanding a shared key populates only the clicked view', () => {
    assert.match(foldBody(x.root).textContent, /fork-a answer/)
    assert.equal(foldBody(y.root).style.display, 'none')
    assert.equal(foldBody(y.root).textContent, '')
  })

  // #93 问题二/五：展开区只留正文——同一行里混着的 tool-call 块（宿主外壳 +
  // data-chat-call-id 卡片）整块剔除，剔除后的纯空白行也删掉。原始行不动。
  const junk = pane('shell-junk')
  junk.rows.answer.innerHTML =
    '<div>整理结论正文。</div>' +
    '<div><span data-chat-call-id="c1">已调用工具并运行了代码</span><span data-chat-call-id="c2">工具调用 memory_search</span></div>' +
    '<div>   </div>'
  query(junk.root, '[data-meow-memory-anchor] > button').click()
  check('expanded card strips host shell / tool-call blocks and blank rows (#93)', () => {
    const bodyText = foldBody(junk.root).textContent
    assert.match(bodyText, /整理结论正文/)
    assert.doesNotMatch(bodyText, /已调用工具并运行了代码/)
    assert.doesNotMatch(bodyText, /memory_search/)
    assert.equal(foldBody(junk.root).querySelectorAll('[data-chat-call-id]').length, 0)
    // 原始行保持原样（只清理克隆体）
    assert.ok(junk.rows.answer.querySelector('[data-chat-call-id]'))
  })
  query(y.root, '[data-meow-memory-anchor] > button').click()
  check('each view has its own clone signature and contents', () => {
    assert.match(foldBody(y.root).textContent, /fork-b answer/)
    assert.doesNotMatch(foldBody(y.root).textContent, /fork-a/)
  })
  x.rows.answer.firstChild.data = 'fork-a streaming tail'
  await wait()
  check('text-node streaming refreshes only the matching expanded card', () => {
    assert.match(foldBody(x.root).textContent, /streaming tail/)
    assert.doesNotMatch(foldBody(y.root).textContent, /streaming tail/)
  })
  query(x.root, '[data-meow-memory-anchor] > button').click()
  check('collapse does not collapse a shared key in another view', () => {
    assert.equal(foldBody(x.root).style.display, 'none')
    assert.equal(foldBody(y.root).style.display, 'block')
  })
  // A rebuilt empty card with unchanged source text must not reuse the old card's cache.
  query(y.root, '[data-meow-memory-anchor]').remove()
  await wait()
  check('recreated expanded card is repopulated even when source text is unchanged', () =>
    assert.match(foldBody(y.root).textContent, /fork-b answer/))

  // #95：dream 三组产出同条可见——按回复首行的组标记分段，段标题 + 标记剥除；
  // 无标记 → 单段不动（旧会话/忘写标记兜底）。
  const dg = pane('dream-groups')
  dg.rows.answer.innerHTML =
    '<div>[meow-dream-group 1/3 原子记忆条目]</div><div>本组整理完成。新增 2 条：端口约定、备份策略。</div>'
  const chatter = document.createElement('div')
  chatter.setAttribute('data-chat-flow-key', 'dream-groups-chatter')
  chatter.setAttribute('data-chat-turn', '2')
  chatter.textContent = '这条已归档，无需处理。'
  dg.flow.append(chatter)
  dg.nodes.set('dream-groups-chatter', { key: 'dream-groups-chatter', kind: 'assistant-step', location: { kind: 'turn', turn: { turn: 2 } }, data: { status: 'settled', blocks: [] } })
  const final2 = document.createElement('div')
  final2.setAttribute('data-chat-flow-key', 'dream-groups-final2')
  final2.setAttribute('data-chat-turn', '2')
  final2.innerHTML = '<div>[meow-dream-group 2/3 话题记忆]</div><div>本组整理完成。话题合并 3 条。</div>'
  dg.flow.append(final2)
  dg.nodes.set('dream-groups-final2', { key: 'dream-groups-final2', kind: 'assistant-step', location: { kind: 'turn', turn: { turn: 2 } }, data: { status: 'settled', blocks: [] } })
  const final3 = document.createElement('div')
  final3.setAttribute('data-chat-flow-key', 'dream-groups-final3')
  final3.setAttribute('data-chat-turn', '2')
  final3.innerHTML = '<div>[meow-dream-group 3/3 项目总结]</div><div>本组整理完成。项目总结合并为 1 条。</div>'
  dg.flow.append(final3)
  dg.nodes.set('dream-groups-final3', { key: 'dream-groups-final3', kind: 'assistant-step', location: { kind: 'turn', turn: { turn: 2 } }, data: { status: 'settled', blocks: [] } })
  query(dg.root, '[data-meow-memory-anchor] > button').click()
  check('dream groups segment by marker with section headings (#95)', () => {
    const body = foldBody(dg.root)
    const heads = body.querySelectorAll('[data-meow-dream-section]')
    assert.equal(heads.length, 3, `heads=${heads.length}`)
    assert.equal(heads[0].getAttribute('data-meow-dream-section'), '1/3')
    assert.equal(heads[1].getAttribute('data-meow-dream-section'), '2/3')
    assert.equal(heads[2].getAttribute('data-meow-dream-section'), '3/3')
    assert.match(heads[0].textContent, /原子记忆条目/)
    assert.match(heads[2].textContent, /项目总结/)
    // 三段内容都在卡里
    assert.match(body.textContent, /端口约定、备份策略/)
    assert.match(body.textContent, /话题合并 3 条/)
    assert.match(body.textContent, /项目总结合并为 1 条/)
    // 标记从展示文本中剥除
    assert.doesNotMatch(body.textContent, /\[meow-dream-group/)
  })
  // 无标记的反思轮照旧：单段、不插标题
  const nr = pane('no-marker-reflect')
  query(nr.root, '[data-meow-memory-anchor] > button').click()
  check('no-marker groups stay single-segment (#95 fallback)', () => {
    assert.equal(foldBody(nr.root).querySelectorAll('[data-meow-dream-section]').length, 0)
    assert.match(foldBody(nr.root).textContent, /no-marker-reflect answer/)
  })

  const detail = document.createElement('div')
  detail.setAttribute('data-chat-flow', '')
  detail.innerHTML = '<div data-chat-turn="1">nested thinking detail</div>'
  y.flow.append(detail)
  await wait()
  check('thinking/tool detail flows are not treated as additional conversations', () => {
    assert.equal(detail.querySelector('[data-meow-injection-anchor]'), null)
    assert.equal(detail.textContent, 'nested thinking detail')
  })

  const nested = pane('nested', { shared: true, parent: x.flow })
  await wait()
  check('nested conversation is excluded from parent flow operations', () => {
    assert.equal(nested.flow.querySelectorAll('[data-meow-injection-anchor]').length, 1)
    assert.equal(foldBody(nested.root).style.display, 'none')
    assert.equal(nested.rows.user.textContent, 'nested question')
  })
  const preserved = nested.flow.innerHTML
  x.view.dispose()
  await wait()
  check('unmount restores only its own rows, navigation and bars', () => {
    assert.equal(nested.flow.innerHTML, preserved)
    assert.equal(hidden(x.rows.reflect), false)
    assert.equal(query(x.nav, 'div').style.display, 'flex')
    assert.equal(x.rows.notice.hasAttribute('data-meow-delegate-hidden'), false)
  })

  // Empty snapshot on the same DOM represents session switching / compaction.
  a.nodes = new Map()
  a.view.apply()
  check('switching to an empty snapshot restores rows and navigation without touching others', () => {
    assert.equal(injAnchor(a.root), null)
    assert.equal(hidden(a.rows.injection), false)
    assert.equal(hidden(a.rows.reflect), false)
    assert.equal(query(a.nav, 'div').style.display, 'flex')
    assert.ok(injAnchor(b.root))
  })

  // turn 导航条隐藏 memory 轮刻度——两代宿主结构。pane() 里 turn 2 = 反思 prompt（memory 轮）；
  // turn 3 的 notice 只是整理标记横条、不是 memory prompt，不隐藏。
  const rail = pane('rail')
  await wait()
  check('legacy rail (inline --turn-rail-inset, slot-wrapped marks) hides the memory turn slot', () => {
    const slot = query(rail.nav, 'div')
    assert.equal(slot.style.display, 'none')
    assert.equal(slot.getAttribute('data-meow-memory-nav-display'), 'flex')
  })
  // rc.4 形态（装机包 dsh-client-ui-chat TurnNavigator.tsx）：nav 不带内联变量、自带 aria-label；
  // 刻度是虚拟列表——按钮直接挂在 marks 容器下、带 data-index。memory 轮只能藏按钮自身
  //（藏父节点 = 整条导航消失），布局保持固定间距。
  const nav4 = document.createElement('nav')
  nav4.className = 'ab12cd_frame'
  nav4.setAttribute('aria-label', 'Turn navigation')
  nav4.innerHTML = '<div class="ab12cd_scroller"><div class="ab12cd_marks">'
    + '<button type="button" data-index="0" aria-label="Jump to turn 1"></button>'
    + '<button type="button" data-index="1" aria-label="Jump to turn 2"></button>'
    + '<button type="button" data-index="2" aria-label="Jump to turn 3"></button>'
    + '</div></div>'
  rail.root.append(nav4)
  // 对照：同在会话滚动区内、但既无内联变量也无 aria-label 的 nav（不是 turn 导航框）不许被当成导航框
  const other = document.createElement('nav')
  other.innerHTML = '<button type="button" data-index="0" aria-label="Step 2 of 5"></button>'
  rail.root.append(other)
  await wait()
  const marks4 = () => [...nav4.querySelectorAll('button')]
  check('rc.4 rail hides exactly the memory turn marks on the buttons themselves', () => {
    assert.deepEqual(marks4().map(b => b.style.visibility), ['', 'hidden', ''])
    assert.equal(marks4()[1].hasAttribute('data-meow-memory-nav-hidden'), true)
    assert.equal(query(nav4, '.ab12cd_marks').style.display, '') // 父节点不动：整条导航仍在
    assert.equal(query(nav4, '.ab12cd_scroller').style.display, '')
    assert.equal(query(other, 'button').style.visibility, '') // 非导航框不受影响
  })
  const railNodes = rail.nodes
  rail.nodes = new Map() // 会话切换 / 压缩后快照清空：没有 memory 轮了
  rail.view.apply()
  check('rc.4 rail restores marks once the turns are no longer memory turns', () => {
    assert.deepEqual(marks4().map(b => b.style.visibility), ['', '', ''])
    assert.equal(marks4().some(b => b.hasAttribute('data-meow-memory-nav-hidden')), false)
    assert.equal(query(rail.nav, 'div').style.display, 'flex')
  })
  rail.nodes = railNodes
  rail.view.apply()
  rail.view.dispose()
  check('unmount restores both rail generations', () => {
    assert.deepEqual(marks4().map(b => b.style.visibility), ['', '', ''])
    assert.equal(query(rail.nav, 'div').style.display, 'flex')
    assert.equal(query(rail.nav, 'div').hasAttribute('data-meow-memory-nav-display'), false)
  })
  // Chat -> trajectory -> chat: the stable scroll root outlives the flow.
  b.flow.remove()
  await wait()
  b.flow = document.createElement('div')
  b.flow.setAttribute('data-chat-flow', '')
  for (const row of Object.values(b.rows)) b.flow.append(row.cloneNode(true))
  b.root.prepend(b.flow)
  await wait()
  check('replacing the message flow is detected without observing document.body', () => {
    assert.ok(injAnchor(b.root)); assert.ok(foldBody(b.root))
  })
  api.setUiLocaleForTest('zh')
  check('locale replay updates all mounted views with their own state', () => {
    assert.match(noticeLabel(b.root), /进行中/)
    assert.match(noticeLabel(y.root), /进行中/)
    assert.equal(query(x.flow, ':scope > [data-meow-delegate-anchor]'), null)
  })

  let states = { sessionIds: [], dreamingIds: ['side', 'fork-b'] }
  globalThis.fetch = async url => ({ ok: true, json: async () => url.endsWith('/skip-dreams') ? { sessionIds: [] } : states })
  syncDispose = api.startDelegateStateSync()
  await wait()
  states = { sessionIds: ['side'], dreamingIds: ['fork-b'] }
  await api.pollDreamEventsOnce()
  check('background state changes recompute each view rather than replaying the last groups', () => {
    assert.match(noticeLabel(b.root), /已完成/)
    assert.match(noticeLabel(y.root), /进行中/)
    assert.equal(injAnchor(a.root), null)
  })
  const readsBefore = x.reads
  api.setUiLocaleForTest('en')
  states = { sessionIds: ['side', 'fork-b'], dreamingIds: [] }
  await api.pollDreamEventsOnce()
  await wait()
  check('disposed view is unsubscribed from state/locale/mutation replay', () => assert.equal(x.reads, readsBefore))
  check('remaining view still receives state updates', () => assert.match(noticeLabel(y.root), /completed/))

  // ── #144：两条重放入口都做相关性判断 ─────────────────────────────────────
  // 流式期间普通行的文本 / 新挂的普通行、折叠状态下折叠组行内的文本变动，都不唤醒
  // observer 路径；渲染路径（sync）在折叠相关状态未变时也不重放。折叠自己的东西
  // 变了（行重建 / 锚点被带走 / 落点行后到 / 状态变化 / 有展开卡片）照旧重放。
  const idle = pane('idle')
  await wait()
  const row = (key, turn, text) => {
    const el = document.createElement('div')
    el.setAttribute('data-chat-flow-key', key)
    el.setAttribute('data-chat-turn', String(turn))
    el.textContent = text
    return el
  }
  const idleReads = idle.reads
  idle.view.sync()
  check('#144 render path skips while fold state is unchanged', () => assert.equal(idle.reads, idleReads + 1))
  idle.rows.user.append(' streaming tail')                       // 普通行内子树变动
  idle.rows.user.firstChild.data = 'idle question, retyped'      // 普通行 characterData
  idle.rows.answer.firstChild.data = 'idle answer, retyped'      // 折叠组行内文本（折叠状态下不影响任何输出）
  idle.flow.append(row('idle-step-9', 9, 'ordinary step'))       // 流式新步骤 / 虚拟滚动挂载的普通行
  const nestedChild = document.createElement('span')             // 折叠组行内新挂的子节点（折叠状态下无输出依赖）
  nestedChild.textContent = 'nested child'
  idle.rows.answer.appendChild(nestedChild)
  await wait()
  check('#144 irrelevant row changes do not wake the observer path', () => {
    assert.equal(idle.reads, idleReads + 1)
    assert.equal(hidden(idle.rows.user), false)
  })
  // 模拟流式：50 次 delta + 5 个新步骤行，间隔 5ms；结束后不应有待执行的重放。
  const streaming = row('idle-stream', 9, 'streaming')
  idle.flow.append(streaming)
  for (let i = 0; i < 50; i++) {
    streaming.firstChild.data = `delta ${i}`
    if (i % 10 === 9) idle.flow.append(row(`idle-step-${10 + i}`, 9, 'ordinary step'))
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  await wait()
  check('#144 a streaming burst leaves the fold view idle', () => assert.equal(idle.reads, idleReads + 1))
  idle.flow.removeChild(idle.rows.reflect)
  await wait()
  check('#144 unmounting a group row replays (group range changed)', () => assert.ok(idle.reads > idleReads + 1))
  const remount = idle.rows.reflect.cloneNode(true)
  remount.removeAttribute('data-meow-memory-folded')
  idle.flow.append(remount)
  await wait()
  check('#144 remounted group row is folded again', () => assert.equal(hidden(remount), true))
  injAnchor(idle.root).remove()
  await wait()
  check('#144 anchor carried away by a rebuild is restored', () => assert.ok(injAnchor(idle.root)))
  await wait()
  // 折叠相关状态变化（新反思轮进入快照）：行先到不重放，渲染路径应用后才折叠。
  const second = row('idle-reflect-2', 5, 'idle second reflection')
  idle.flow.append(second)
  idle.nodes.set('idle-reflect-2', { key: 'idle-reflect-2', kind: 'context', location: { kind: 'turn', turn: { turn: 5 } },
    data: { content: [{ type: 'text', text: '[meow-memory-reflect]' }], time: Date.now(), source: { kind: 'plugin:meow-memory', memory: { kind: 'reflect' } } } })
  await wait()
  const beforeSync = idle.reads
  check('#144 new group row stays unfolded until the render path applies', () => assert.equal(hidden(second), false))
  idle.view.sync()
  // 重放时读两次：sync 判定读一次，apply 读一次。
  check('#144 render path replays when fold state changed', () => {
    assert.equal(idle.reads, beforeSync + 2)
    assert.equal(hidden(second), true)
    assert.equal(idle.root.querySelectorAll('[data-meow-memory-anchor]').length, 2)
  })
  // 展开的卡片是原始行的克隆：渲染路径不省，继续跟着行内容同步。
  query(idle.root, '[data-meow-memory-anchor] > button').click()
  await wait()
  idle.rows.answer.firstChild.data = 'idle answer streaming'
  const expandedReads = idle.reads
  idle.view.sync()
  check('#144 expanded card keeps syncing on render', () => {
    assert.equal(idle.reads, expandedReads + 2)
    assert.match(foldBody(idle.root).textContent, /idle answer streaming/)
  })
  idle.nodes = new Map()
  idle.view.sync()
  check('#144 render path restores rows and bars on session switch', () => {
    assert.equal(injAnchor(idle.root), null)
    assert.equal(hidden(second), false)
  })
  // 锚点等落点行：注入组先到、该 turn 的行后挂载 → 落点行挂载时 observer 路径补横条；
  // 期间别的 turn 挂载行不算相关。
  const waiting = pane('late', { empty: true })
  await wait()
  const lateReads = waiting.reads
  waiting.nodes.set('late-injection', { key: 'late-injection', kind: 'context', location: { kind: 'turn', turn: { turn: 4 } },
    data: { content: [{ type: 'text', text: 'late memory' }], time: Date.now(), source: { kind: 'plugin:meow-memory', memory: { kind: 'initial' } } } })
  waiting.view.sync()
  const waitingReads = waiting.reads
  check('#144 injection without a landing row applies but has no bar yet', () => {
    assert.equal(waitingReads, lateReads + 2)
    assert.equal(injAnchor(waiting.root), null)
  })
  waiting.flow.append(row('late-other', 7, 'another turn'))
  await wait()
  check('#144 mounting a row of another turn does not replay', () => {
    assert.equal(waiting.reads, waitingReads)
    assert.equal(injAnchor(waiting.root), null)
  })
  const landing = row('late-user', 4, 'landing row')
  waiting.flow.append(landing)
  await wait()
  check('#144 mounting the landing row places the bar', () => {
    assert.ok(waiting.reads > waitingReads)
    assert.equal(injAnchor(waiting.root)?.nextSibling, landing)
  })

  // Final idle period includes open cards, nested panes and background replay.
  mutations = 0
  watch.observe(document.body, { childList: true, characterData: true, subtree: true })
  await wait(400)
  check('all replay paths converge to an idle DOM', () => assert.equal(mutations, 0))
  watch.disconnect()
  console.log(`\nALL ${checks} MULTIVIEW CHECKS PASSED`)
} finally {
  syncDispose?.()
  for (const p of panes) p.view.dispose()
  dom.window.close()
}
