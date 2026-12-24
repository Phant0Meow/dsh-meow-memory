/**
 * Prevent dream prompts from growing without bound as a window accumulates memories:
 * - automatic sweeps never cold-resume an inactive session;
 * - large review lists are delivered as individually bounded UTF-8 batches;
 * - every planned round still runs, and small reviews keep their original shape.
 *
 * Run after build: node tests/dream-bounded-prevention.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DREAM_MAX_MESSAGE_BYTES,
  advanceDream,
  buildDreamMessage,
  closeAllDbs,
  collectDreamRounds,
  dreamSweepOnce,
  getDb,
  startWindowDream,
} from '../lib/index.js'

const root = mkdtempSync(join(tmpdir(), 'meow-dream-bounded-'))
const workspace = join(root, 'workspace')
const dshHome = join(root, 'dsh-home')
const previousDshHome = process.env.DSH_HOME
const previousMeowHome = process.env.MEOW_MEMORY_HOME
process.env.DSH_HOME = dshHome
process.env.MEOW_MEMORY_HOME = join(root, 'meow-home')
mkdirSync(workspace, { recursive: true })
mkdirSync(dshHome, { recursive: true })
mkdirSync(process.env.MEOW_MEMORY_HOME, { recursive: true })

const dir = '.dsh-meow'
const now = Date.now()
const db = getDb(workspace, dir)
const cfg = {
  enabled: true,
  idleMinutes: 180,
  checkMinutes: 15,
  suppressWindows: [],
  suppressLeadMinutes: 15,
  timeZone: 'UTC',
  rulesReviewDays: 0,
}
let passed = 0
async function check(name, fn) {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}
function textOf(message) {
  return message.content.map(block => block.type === 'text' ? block.text : '').join('')
}
function eligibleWindow(id) {
  db.touchWindow(id, workspace, now - 4 * 3600_000)
}
function assertUntouched(id) {
  const window = db.getWindow(id)
  assert.ok(window, `${id}: window row kept`)
  assert.equal(window.last_dream_time, null, `${id}: dream not marked complete`)
  assert.equal(db.getDreamLease(id), null, `${id}: no lease retained`)
}

try {
  await check('auto sweep: cold eligible session is skipped without resume, routing, steering, or state changes', () => {
    const id = 'bounded-cold'
    eligibleWindow(id)
    db.insert({ level: 'fact', content: 'cold eligible memory', project: 'dsh', source_session: id })
    let agentsLookedUp = 0
    let resumed = 0
    let controllers = 0
    const ctx = {
      get(name) {
        if (name === 'workspaceRegistry') return undefined
        if (name === 'agents') {
          agentsLookedUp++
          return {
            get: () => undefined,
            resume: async () => { resumed++; return { session: { header: { id } } } },
          }
        }
        if (name === 'sessionController') controllers++
        return undefined
      },
    }
    dreamSweepOnce(ctx, cfg, dir, new Map([[id, workspace]]))
    assert.equal(agentsLookedUp, 1)
    assert.equal(resumed, 0)
    assert.equal(controllers, 0)
    assertUntouched(id)
  })

  await check('admin API resumeAndDream remains explicitly available (not removed)', async () => {
    const exported = await import('../lib/index.js')
    assert.equal(typeof exported.resumeAndDream, 'function')
  })

  await check('legacy small review keeps three rounds and no batching metadata', () => {
    const id = 'bounded-small'
    eligibleWindow(id)
    for (let i = 0; i < 3; i++) db.insert({ level: 'fact', content: `small fact ${i}`, project: 'alpha', source_session: id })
    db.insert({ level: 'topic', content: 'small topic', project: 'alpha', source_session: id })
    const rounds = collectDreamRounds(db, id, workspace, dir, 0)
    assert.deepEqual(rounds.map(round => round.kind), ['atomic', 'topic', 'project-summary'])
    assert.ok(rounds.every(round => round.batch === undefined))
    const text = textOf(buildDreamMessage(db, id, now, rounds, 0))
    assert.ok(!text.includes('分批整理'))
    assert.ok(text.includes('small fact 0') && text.includes('small fact 2'))
  })

  await check('large review splits into bounded complete UTF-8 batches; every round fits the message budget', () => {
    const id = 'bounded-large'
    eligibleWindow(id)
    const created = []
    for (let i = 0; i < 45; i++) {
      const row = db.insert({
        level: i % 3 === 0 ? 'lesson' : (i % 3 === 1 ? 'fact' : 'project'),
        subcategory: i % 3 === 2 ? 'overview' : undefined,
        // Many surrogate pairs and mixed-width text expose byte- vs code-unit slicing errors.
        content: `条目${String(i).padStart(2, '0')}🧠｜` + '记忆很长🙂é'.repeat(650),
        project: i % 5 === 0 ? 'alpha' : 'beta',
        keywords: ['回归', '边界'],
        source_session: id,
      })
      created.push(row)
    }
    const rounds = collectDreamRounds(db, id, workspace, dir, 0)
    const atomic = rounds.filter(round => round.kind === 'atomic')
    assert.ok(atomic.length > 1, 'large atomic review must be batched')
    assert.ok(atomic.every(round => round.batch && round.batch.total === atomic.length))
    assert.deepEqual(atomic.map(round => round.batch.index), atomic.map((_, i) => i))
    assert.equal(rounds.filter(round => round.kind === 'project-summary').length, 1)
    assert.equal(rounds.filter(round => round.kind === 'topic' && !round.batch).length, 1, 'empty topic round is preserved')
    assert.equal(rounds.at(-1).kind, 'project-summary', 'summary is always last')

    const allText = []
    for (let i = 0; i < rounds.length; i++) {
      const text = textOf(buildDreamMessage(db, id, now, rounds, i))
      assert.ok(Buffer.byteLength(text, 'utf8') <= DREAM_MAX_MESSAGE_BYTES, `round ${i} exceeds message budget`)
      assert.ok(!text.includes('\uFFFD'), `round ${i} split a Unicode value`)
      allText.push(text)
    }
    const atomicText = allText.slice(0, atomic.length).join('\n')
    for (const row of created) assert.equal(atomicText.split(row.id).length - 1, 1, `${row.id}: appears once across atomic batches`)
    for (let i = 0; i < atomic.length; i++) {
      assert.ok(allText[i].includes(`第 ${i + 1}/${atomic.length} 批`), `batch ${i + 1} has indexed instruction`)
    }
    for (const text of atomic) {
      const ids = text.groups.flatMap(group => group.rows.map(row => row.id))
      assert.ok(ids.length > 0)
    }
    const groupsAcross = atomic.flatMap(round => round.groups)
    assert.ok(groupsAcross.some(group => group.name === 'alpha'))
    assert.ok(groupsAcross.some(group => group.name === 'beta'))
    assert.ok(groupsAcross.every(group => group.rows.every(row => created.some(entry => entry.id === row.id))))
    assert.ok(allText.slice(atomic.length).some(text => text.includes('项目总结')))
  })

  await check('single pathological entry is truncated at a valid UTF-8 boundary; id and read hint survive', () => {
    const id = 'bounded-row'
    eligibleWindow(id)
    const row = db.insert({ level: 'fact', content: '开头🙂' + '长'.repeat(120000), project: 'pathology', source_session: id })
    const rounds = collectDreamRounds(db, id, workspace, dir, 0)
    const atomic = rounds.find(round => round.kind === 'atomic')
    const visible = atomic.groups[0].rows[0]
    assert.equal(visible.id, row.id)
    assert.ok(visible.content.startsWith('开头🙂'))
    const message = textOf(buildDreamMessage(db, id, now, rounds, 0))
    assert.ok(Buffer.byteLength(message, 'utf8') <= DREAM_MAX_MESSAGE_BYTES)
    assert.ok(Buffer.byteLength(message, 'utf8') < row.content.length, 'oversized display is truncated, not copied in full')
    assert.ok(message.includes(row.id))
    assert.match(message, /截断显示|truncated/i)
    assert.ok(!message.includes('\uFFFD'))
    assert.equal(db.findById(row.id).row.content.length, row.content.length, 'truncation is display-only')
  })

  await check('long project names are bounded in headings and summary without losing entries', () => {
    const id = 'bounded-names'
    eligibleWindow(id)
    const name = '超长项目名🙂'.repeat(250)
    for (let i = 0; i < 12; i++) db.insert({ level: 'fact', content: `name fact ${i}`, project: `${name}${i % 2}`, source_session: id })
    const rounds = collectDreamRounds(db, id, workspace, dir, 0)
    for (let i = 0; i < rounds.length; i++) {
      const text = textOf(buildDreamMessage(db, id, now, rounds, i))
      assert.ok(Buffer.byteLength(text, 'utf8') <= DREAM_MAX_MESSAGE_BYTES, `round ${i} exceeds budget with long names`)
      assert.ok(!text.includes('\uFFFD'))
    }
  })

  await check('automatic round driver completes every batch and then the summary, releasing its lease', () => {
    const id = 'bounded-drive'
    eligibleWindow(id)
    for (let i = 0; i < 18; i++) db.insert({ level: 'fact', content: `driver ${i} ` + '内容🙂'.repeat(1600), project: 'driver', source_session: id })
    const rounds = collectDreamRounds(db, id, workspace, dir, 0)
    assert.ok(rounds.filter(round => round.kind === 'atomic').length > 1)
    let steered = 0
    const agent = { session: { header: { id, cwd: workspace } }, steer() { steered++ } }
    assert.equal(startWindowDream({ get() { return undefined } }, agent, workspace, dir), true)
    assert.notEqual(db.getDreamLease(id), null)
    for (let i = 0; i < rounds.length + 2 && db.getDreamLease(id) !== null; i++) advanceDream(agent, dir)
    assert.equal(db.getDreamLease(id), null, 'lease finalized after last planned round')
    assert.notEqual(db.getWindow(id).last_dream_time, null)
    assert.equal(steered, rounds.length, 'every planned round was delivered exactly once')
  })
} finally {
  closeAllDbs()
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  if (previousMeowHome === undefined) delete process.env.MEOW_MEMORY_HOME
  else process.env.MEOW_MEMORY_HOME = previousMeowHome
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, 0 failed`)