/**
 * Oversized transcripts must not enter dream or route recovery.
 * A compressed transcript is decompressed in full by the Host-facing paths, so
 * the guard belongs before any resume/agent lookup, not only before model input.
 *
 * Run after build: node tests/dream-transcript-oom-guard.mjs
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  DREAM_MAX_TRANSCRIPT_BYTES,
  closeAllDbs,
  dreamCommandDefinition,
  dreamSweepOnce,
  dreamTranscriptOversize,
  getDb,
  resumeAndDream,
  startWindowDream,
} from '../lib/index.js'

const root = mkdtempSync(join(tmpdir(), 'meow-dream-oom-'))
const workspace = join(root, 'workspace')
const dshHome = join(root, 'dsh-home')
const previousDshHome = process.env.DSH_HOME
const previousMeowHome = process.env.MEOW_MEMORY_HOME
process.env.DSH_HOME = dshHome
process.env.MEOW_MEMORY_HOME = join(root, 'meow-home')
mkdirSync(workspace, { recursive: true })
mkdirSync(dshHome, { recursive: true })
mkdirSync(process.env.MEOW_MEMORY_HOME, { recursive: true })

const cfg = {
  enabled: true,
  idleMinutes: 180,
  checkMinutes: 15,
  suppressWindows: [],
  suppressLeadMinutes: 15,
  timeZone: 'UTC',
  rulesReviewDays: 0,
}
const db = getDb(workspace, '.dsh-meow')
const debugLog = join(workspace, '.dsh-meow', 'dream-debug.log')
let passed = 0

async function check(name, fn) {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

function eligibleWindow(id) {
  db.touchWindow(id, workspace, Date.now() - 4 * 3600_000)
  db.insert({ level: 'fact', content: `memory for ${id}`, project: 'dsh', source_session: id, created_at: 100 })
}

function transcriptFile(id, { rootName = 'sessions', filename = 'session.v4.jsonl.zstd' } = {}) {
  const folder = join(dshHome, rootName, 'project', id)
  mkdirSync(folder, { recursive: true })
  return join(folder, filename)
}

function oversizedTranscript(id, options) {
  const file = transcriptFile(id, options)
  appendFileSync(file, Buffer.alloc(DREAM_MAX_TRANSCRIPT_BYTES + 1))
  return file
}

function assertUntouched(id) {
  const window = db.getWindow(id)
  assert.ok(window, `${id}: window row kept`)
  assert.equal(window.last_dream_time, null, `${id}: dream not marked complete`)
  assert.equal(db.getDreamLease(id), null, `${id}: no lease retained`)
  assert.ok(db.list('fact', { status: 'active' }).some(row => row.source_session === id), `${id}: active memory kept`)
}

try {
  await check('oversize check: missing transcript allowed, boundary inclusive, oversized path reported', () => {
    const id = 'guard-boundary'
    assert.equal(dreamTranscriptOversize(id), null)
    const file = transcriptFile(id)
    appendFileSync(file, Buffer.alloc(DREAM_MAX_TRANSCRIPT_BYTES))
    assert.equal(dreamTranscriptOversize(id), null)
    appendFileSync(file, Buffer.alloc(1))
    assert.deepEqual(dreamTranscriptOversize(id), { path: file, size: DREAM_MAX_TRANSCRIPT_BYTES + 1 })
    assert.deepEqual(dreamTranscriptOversize(id, 16), { path: file, size: DREAM_MAX_TRANSCRIPT_BYTES + 1 })
  })

  await check('auto sweep: oversized live window is skipped before querying its agent; no state marked', () => {
    const id = 'guard-live-1'
    eligibleWindow(id)
    const file = oversizedTranscript(id)
    let lookups = 0
    let steered = 0
    const ctx = {
      get(name) {
        if (name === 'workspaceRegistry') return undefined
        lookups++
        if (name !== 'agents') return undefined
        return {
          get(value) {
            assert.equal(value, id)
            return { session: { header: { id } }, steer() { steered++ } }
          },
        }
      },
    }
    dreamSweepOnce(ctx, cfg, '.dsh-meow', new Map([[id, workspace]]))
    assert.equal(lookups, 0)
    assert.equal(steered, 0)
    assertUntouched(id)
    assert.ok(readFileSync(debugLog, 'utf8').includes(`skip-oversize sweep sid=${id.slice(0, 8)}`))
    assert.ok(readFileSync(debugLog, 'utf8').includes(`path=${file}`))
  })

  await check('auto sweep: oversized cold window in archived-sessions is not resumed or routed', () => {
    const id = 'guard-cold-1'
    eligibleWindow(id)
    const file = oversizedTranscript(id, { rootName: 'archived-sessions', filename: 'session.jsonl.zstd' })
    let lookups = 0
    let resumed = 0
    let defaults = 0
    const ctx = {
      get(name) {
        if (name === 'workspaceRegistry') return undefined
        lookups++
        if (name === 'agents') {
          return {
            get() { return undefined },
            resume: async () => { resumed++; return { session: { header: { id } } } },
          }
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => { defaults++; return null } }
        return undefined
      },
    }
    dreamSweepOnce(ctx, cfg, '.dsh-meow', new Map([[id, workspace]]))
    assert.equal(lookups, 0)
    assert.equal(resumed, 0)
    assert.equal(defaults, 0)
    assertUntouched(id)
    assert.ok(readFileSync(debugLog, 'utf8').includes(`path=${file}`))
  })

  await check('resume entry: direct call to oversized session never touches Host services', async () => {
    const id = 'guard-resume-1'
    eligibleWindow(id)
    oversizedTranscript(id, { rootName: 'archived-sessions', filename: 'session.jsonl.zstd' })
    let lookups = 0
    const ctx = { get() { lookups++; return undefined } }
    await resumeAndDream(ctx, id, workspace, '.dsh-meow', undefined, cfg)
    await resumeAndDream(ctx, id, workspace, '.dsh-meow', undefined, cfg)
    assert.equal(lookups, 0)
    assertUntouched(id)
  })

  await check('manual start: oversized transcript returns false, does not steer, claim, or stamp', () => {
    const id = 'guard-manual-1'
    eligibleWindow(id)
    const file = oversizedTranscript(id)
    let steered = 0
    const agent = { session: { header: { id } }, steer() { steered++ } }
    const ok = startWindowDream({ get() { throw new Error('Host service lookup must not run') } }, agent, workspace, '.dsh-meow')
    assert.equal(ok, false)
    assert.equal(steered, 0)
    assertUntouched(id)
    assert.ok(readFileSync(debugLog, 'utf8').includes(`dream skip-oversize sid=${id.slice(0, 8)}`))
    assert.ok(readFileSync(debugLog, 'utf8').includes(`path=${file}`))
  })

  await check('/dream: reports the memory safeguard instead of claiming there is nothing to review', async () => {
    const id = 'guard-command-1'
    eligibleWindow(id)
    oversizedTranscript(id)
    const agent = { session: { header: { id, cwd: workspace } } }
    const command = dreamCommandDefinition({ get() { throw new Error('Host service lookup must not run') } }, '.dsh-meow')
    const result = await command.handler({ agent })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /超过 dream 读取上限/)
    assert.match(result.text, /记忆未作改动/)
    assertUntouched(id)
  })

  await check('at-limit transcript remains eligible for manual dream', () => {
    const id = 'guard-exact-1'
    eligibleWindow(id)
    const file = transcriptFile(id)
    appendFileSync(file, Buffer.alloc(DREAM_MAX_TRANSCRIPT_BYTES))
    let steered = 0
    const agent = { session: { header: { id } }, steer() { steered++ } }
    const ok = startWindowDream({ get() { return undefined } }, agent, workspace, '.dsh-meow')
    assert.equal(ok, true)
    assert.equal(steered, 1)
    assert.notEqual(db.getDreamLease(id), null)
    db.releaseDream(id)
  })

  await check('small transcript route still reaches its recorded model', async () => {
    const id = 'guard-small-1'
    eligibleWindow(id)
    const file = transcriptFile(id)
    const event = JSON.stringify({ type: 'request/header', data: { header: { config: { provider: 'recorded-provider', model: 'recorded-model' } } } }) + '\n'
    appendFileSync(file, zstdCompressSync(event))
    let received
    const ctx = {
      get(name) {
        if (name === 'agents') return { resume: async options => { received = options; return { session: { header: { id } }, steer() {} } } }
        return undefined
      },
    }
    await resumeAndDream(ctx, id, workspace, '.dsh-meow', undefined, cfg)
    assert.equal(received?.resumeSessionId, id)
    assert.deepEqual(received?.agentOptions, { provider: 'recorded-provider', model: 'recorded-model' })
    assert.notEqual(db.getDreamLease(id), null)
    db.releaseDream(id)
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