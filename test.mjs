/**
 * meow-memory v2 测试（无 LLM、无 harness）。
 * 部分 1：模块级（db / migrate / inject / reflect / bm25）。
 * 部分 2：apply 级（mock ctx：工具注册、pre-step 注入、turn-stopping 反思、disabled）。
 * 用法：node test.mjs（先 build）
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, utimesSync, renameSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'

// ── 信任门测试隔离（#64）─────────────────────────────────────────────────────
// apply() 会启用工作区信任门并在 activeHomeDir 写注册表；applyInner 无 homeDir 配置
// 时 switchHomeDir 的回落链读 MEOW_MEMORY_HOME / DSH_HOME——全部指向临时目录，测试
// 绝不触真实 ~/.dsh-meow（历史教训：首次接入时 apply 用例把 seed 标记写进了真实
// 全局目录）。memory_home 的两块用例自行管理 env 并断言「env 缺席时回落平台默认」，
// 进出那些块时由块内暂存/恢复（见各块注释）。
// 必须先设 env、再加载插件模块：home-dir.ts 在模块求值时就把 active 定为
// fallbackHomeDir()（读 MEOW_MEMORY_HOME）。静态 import 会被提升到 env 赋值之前，
// active 先锁成真实 ~/.dsh-meow，apply 里 switchHomeDir 之前的设置注册日志
//（settings-register-error.log）就会漏写进真实全局目录（2027-01-02 实测）。
const savedTestEnvHome = process.env.MEOW_MEMORY_HOME
const savedTestDshHome = process.env.DSH_HOME
const meowTestHome = mkdtempSync(join(tmpdir(), 'meow-test-home-'))
process.env.MEOW_MEMORY_HOME = meowTestHome
process.env.DSH_HOME = join(meowTestHome, 'dsh-home')
mkdirSync(process.env.DSH_HOME, { recursive: true })

// 动态 import：env 已设好才求值插件模块（test.mjs 是 ESM，顶层 await 可用）。
const {
  apply,
  fillTemplate,
  getMemoryGuide,
  getPromptLang,
  keyedValue,
  resolveSlotText,
  setPromptLang,
  MemoryDb,
  memoryDbPath,
  getDb,
  closeAllDbs,
  loadWindowIndex,
  migrateLegacy,
  buildInjection,
  buildHitInjection,
  buildReinjection,
  buildReflectMessage,
  markProjectQueried,
  readProjectQueried,
  isReinjectPending,
  MAX_REINJECT_WRITTEN,
  newId,
  projectCovers,
  projectLabel,
  projectList,
  isGlobalProject,
  isGlobalScope,
  globalProjectMarker,
  relativeTime,
  collectDreamRounds,
  buildDreamMessage,
  windowNeedsDream,
  startWindowDream,
  resumeAndDream,
  dreamSweepOnce,
  readGlobalIdleGate,
  isSubagentAgent,
  advanceDream,
  abortDream,
  recoverInterruptedDream,
  handleMemoryTurnFailure,
  dreamSweepTick,
  dreamCommandDefinition,
  findSimilar,
  markInjected,
  markSearched,
  markAccessed,
  markWritten,
  releaseSeen,
  readSeen,
  readInjected,
  readWritten,
  sessionsFile,
  buildProjectSectionText,
  getCurrentProject,
  setCurrentProject,
  backupMemoryDb,
  liveConfigReader,
  applyLiveConfig,
  setMemoryToolGate,
  normalizeWorkspacePath,
  workspaceDisabledMatch,
  parseScopePatch,
  hourInTimeZone,
  minutesInTimeZone,
  isDreamSuppressed,
  collectDreamStates,
  invalidateDreamSnapshot,
  DreamStateBroadcast,
  openDbCount,
  sweepIdleDbs,
  DB_IDLE_TTL_MS,
  DREAM_LEASE_MS,
  sessionEventsOf,
  sweepHomeLogs,
  DEFAULT_HOME_DIR,
  activeHomeDir,
  setActiveHomeDir,
  dshHomeDir,
  homeDirPresets,
  resolveHomeDir,
  switchHomeDir,
  authGate,
  authGateLazy,
  connectionAuthOf,
  disableWorkspaceTrust,
  enableWorkspaceTrust,
  trustWorkspace,
} = await import('./lib/index.js')

// test.mjs 的既有用例都在临时工作区上直接建库（不经 getDb 的创建登记），信任门一开
// 全被拦。信任门自身的行为由 tests/trust.mjs 专测；这里每次 apply 后即关掉，
// 互不干扰（finally：apply 半途抛错也不把门留在开的状态）。
const applyGateOff = async (c, cfg) => {
  try {
    await apply(c, cfg)
  } finally {
    disableWorkspaceTrust()
  }
}

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`) }
  else { failed++; console.log(`FAIL  ${name} ${detail}`) }
}

// ═══════════════════════ 部分 1：模块级 ═══════════════════════

const ws = mkdtempSync(join(tmpdir(), 'mm-test-'))
const db = new MemoryDb(memoryDbPath(ws))

// db CRUD
const s1 = db.insert({ level: 'soul', content: '我是用户的长期协作伙伴，重事实轻客套。', importance: 3 })
check('soul insert uuid', s1.id.length === 36)
db.insert({ level: 'user', content: '用户偏好中文交流，先备份再改代码。' })
db.insert({ level: 'project', content: 'femGen 集成 dsh 插件的设计定稿', project: 'femo', title: 'femGen 集成' })
db.insert({ level: 'fact', content: 'Node v22 自带 node:sqlite 可用', project: 'dsh' })
db.insert({ level: 'lesson', content: '每轮注入没意义，模型能看见上下文', corrected: 1 })
db.insert({ level: 'topic', content: '【起因】重构记忆插件【经过】设计讨论【结果】未定', title: 'meow-memory 重构', goal: '让记忆插件 v2 上线' })
check('six levels insert', db.count('soul') === 1 && db.count('user') === 1 && db.count('project') === 1 &&
  db.count('fact') === 1 && db.count('lesson') === 1 && db.count('topic') === 1 && db.count('rules') === 0)
const found = db.findById(s1.id)
check('findById cross-table', found?.level === 'soul' && found.row.content.includes('长期协作'))
check('lesson corrected flag', db.list('lesson')[0].corrected === 1)
check('topic goal stored', db.list('topic')[0].goal === '让记忆插件 v2 上线')
check('project name stored', db.list('project')[0].project === 'femo')
check('update status', db.update('topic', db.list('topic')[0].id, { status: 'stale' }) &&
  db.list('topic', { status: 'stale' }).length === 1)
check('findById miss', db.findById('nope') === undefined)
const byPrefix = db.findById(s1.id.slice(0, 8))
check('findById prefix match', byPrefix?.level === 'soul' && byPrefix.row.id === s1.id)
const topicId = db.list('topic')[0].id
check('update by prefix', db.update('topic', topicId.slice(0, 8), { status: 'active' }) &&
  db.list('topic', { status: 'active' }).length === 1)

// ── 短 id 前缀歧义拒绝（#23 复盘顺带加固）：唯一前缀命中照常更新（精确化），多行命中拒绝 ──
{
  const ambA = db.insert({ level: 'fact', content: '歧义前缀甲' })
  const ambB = db.insert({ level: 'fact', content: '歧义前缀乙' })
  // 手工改成共享前缀（绕开 newId 的时间戳前缀天然唯一）
  db.db.prepare('UPDATE fact SET id = ? WHERE id = ?').run('ambig-111111', ambA.id)
  db.db.prepare('UPDATE fact SET id = ? WHERE id = ?').run('ambig-222222', ambB.id)
  check('update: ambiguous short prefix refused', db.update('fact', 'ambig', { content: '被误改' }) === false)
  check('update: ambiguous refusal changed nothing',
    db.findById('ambig-111111')?.row.content === '歧义前缀甲' && db.findById('ambig-222222')?.row.content === '歧义前缀乙')
  check('update: unique short prefix still works (exact upgrade)',
    db.update('fact', 'ambig-1', { content: '精确命中' }) === true && db.findById('ambig-111111')?.row.content === '精确命中')
  check('update: unique prefix left sibling untouched', db.findById('ambig-222222')?.row.content === '歧义前缀乙')
  check('update: prefix with zero matches misses', db.update('fact', 'nomatch', { content: 'x' }) === false)
}

// ── 记忆参与门控（issue #38/#28）：db 三档 + 工具门 + 工作区停用 ───────────────
{
  // db：三档读写 / 全关删行 / listMemoryScopes / setDreamSkip 兼容委派
  const wsG = mkdtempSync(join(tmpdir(), 'mm-scope-'))
  const dbG = new MemoryDb(memoryDbPath(wsG))
  check('scope: default all off', (() => { const sc = dbG.getMemoryScope('win-g1'); return !sc.dream && !sc.inject && !sc.write })())
  dbG.setMemoryScopeField('win-g1', 'inject', true)
  check('scope: inject on', (() => { const sc = dbG.getMemoryScope('win-g1'); return sc.inject && !sc.dream && !sc.write })())
  dbG.setMemoryScopeField('win-g1', 'dream', true)
  check('scope: dream+inject', (() => { const sc = dbG.getMemoryScope('win-g1'); return sc.inject && sc.dream })())
  check('scope: listMemoryScopes returns detail', (() => {
    const rows = dbG.listMemoryScopes()
    return rows.length === 1 && rows[0].session_id === 'win-g1' && rows[0].dream === true && rows[0].inject === true && rows[0].write === false
  })())
  dbG.setMemoryScopeField('win-g1', 'dream', false)
  dbG.setMemoryScopeField('win-g1', 'inject', false)
  check('scope: all off removes row', dbG.getMemoryScope('win-g1').dream === false && dbG.listMemoryScopes().length === 0)
  dbG.setDreamSkip('win-g2', true)
  check('scope: setDreamSkip delegates to dream field', dbG.getMemoryScope('win-g2').dream === true && dbG.isDreamSkipped('win-g2') === true && dbG.listDreamSkips().join() === 'win-g2')
  dbG.close()

  // 工作区停用匹配（#28）：归一（斜杠/尾斜杠/大小写）+ 精确（非前缀）
  check('ws-match: backslash+case+trailing slash normalize', workspaceDisabledMatch(['D:\\Repos\\FemO\\'], 'd:/repos/femo') === true)
  check('ws-match: exact only (no prefix)', workspaceDisabledMatch(['d:/repos'], 'd:/repos/femo') === false)
  check('ws-match: empty list never matches', workspaceDisabledMatch([], 'd:/repos') === false)
  check('ws-norm: self-consistent', normalizeWorkspacePath('C:\\A\\B\\') === normalizeWorkspacePath('c:/a/b'))

  // v0.38.0 子菜单切模式：POST { scope } 多档补丁校验（原子两档一次写完）
  check('scope-patch: both gates accepted', (() => {
    const p = parseScopePatch({ inject: true, dream: false })
    return p !== null && p.inject === true && p.dream === false && p.write === undefined
  })())
  check('scope-patch: partial patch leaves others untouched', (() => {
    const p = parseScopePatch({ dream: true })
    return p !== null && p.dream === true && p.inject === undefined
  })())
  check('scope-patch: non-boolean rejected', parseScopePatch({ inject: 1 }) === null && parseScopePatch({ dream: 'yes' }) === null)
  check('scope-patch: non-object / empty rejected', parseScopePatch(null) === null && parseScopePatch([]) === null &&
    parseScopePatch('x') === null && parseScopePatch({}) === null && parseScopePatch({ other: true }) === null)
}

// ── 工具门（#38）：读档/写档拒绝 + 整理轮豁免（判定在 host 闭包，桩测工具侧通道）──
{
  const wsT = mkdtempSync(join(tmpdir(), 'mm-toolgate-'))
  const dbT = new MemoryDb(memoryDbPath(wsT))
  setMemoryToolGate({
    refuseRead: (ws, sid) => (sid === 'win-ro' ? '此窗口已停止读入记忆' : null),
    refuseWrite: (ws, sid) => (sid === 'win-ro' && sid !== 'plugin-turn' ? '此窗口已停止写入记忆' : null),
  })
  // 直接构造 ToolRunContext 形状走真实工具的 execute：门在校验之前，读档命中时
  // 不应看到「content 必填」这类后置报错。registerMemoryTools 从 lib 导入收集工具。
  const mod = await import('./lib/index.js')
  const registered = []
  mod.registerMemoryTools((t) => registered.push(t), '.dsh-meow')
  const byName = Object.fromEntries(registered.map((t) => [t.name, t]))
  const exec = (sid) => ({ agent: { session: { header: { id: sid ?? 'win-normal', cwd: wsT } } } })
  const searchErr = await byName.memory_search.execute({ query: 'x' }, exec('win-ro')).then(() => null, (e) => e)
  check('toolgate: read refused on gated window', searchErr !== null && String(searchErr.message).includes('停止读入'))
  const rememberErr = await byName.memory_remember.execute({ content: 'c', project: 'p', keywords: ['k'] }, exec('win-ro')).then(() => null, (e) => e)
  check('toolgate: write refused on gated window', rememberErr !== null && String(rememberErr.message).includes('停止写入'))
  const searchOk = await byName.memory_search.execute({ query: 'x' }, exec('win-normal')).then(() => true, (e) => (String(e.message).includes('停止') ? false : true))
  check('toolgate: ungated window passes gate (search runs or unrelated error)', searchOk === true)
  setMemoryToolGate(undefined)
  const searchAfter = await byName.memory_search.execute({ query: 'x' }, exec('win-ro')).then(() => true, (e) => !String(e.message).includes('停止'))
  check('toolgate: clearing gate restores pass', searchAfter === true)
  dbT.close()
  closeAllDbs() // 工具内部 getDb 的缓存连接一并关掉（Windows 文件锁）
  rmSync(wsT, { recursive: true, force: true })
}

// ── #140：replaces —— 写入时顺手把被取代的旧条目归档（失效）───────────────
// 报告人的真实缺口：纠正一个旧结论时，工具没有任何动作替你把旧条目失效，纠正
// 只是「又加了一条 active」，旧条目照样参与注入与检索（全靠 AI 记得再调一次
// memory_update）。replaces 把这一步并进写入：opt-in，不传则行为完全不变。
{
  const wsSup = mkdtempSync(join(tmpdir(), 'mm-supersede-'))
  const modSup = await import('./lib/index.js')
  const toolsSup = []
  modSup.registerMemoryTools((t) => toolsSup.push(t), '.dsh-meow')
  const byNameSup = Object.fromEntries(toolsSup.map((t) => [t.name, t]))
  const execSup = () => ({ agent: { session: { header: { id: 'win-sup', cwd: wsSup } } } })

  const oldSup = await byNameSup.memory_remember.execute({ content: '旧结论：配置文件在插件包根目录', project: 'p', keywords: ['配置'], importance: 2 }, execSup())
  check('#140 前置：旧条目写入为 active', getDb(wsSup, '.dsh-meow').findById(oldSup.id)?.row.status === 'active')

  const newSup = await byNameSup.memory_remember.execute({
    content: '纠正：配置实际在 profile 的 cordis.patch.yml，包根那份是旧版遗留',
    project: 'p',
    keywords: ['配置'],
    importance: 2,
    replaces: [oldSup.id],
  }, execSup())
  const dbSup = getDb(wsSup, '.dsh-meow')
  check('#140 replaces 把旧条目置为 archived', dbSup.findById(oldSup.id)?.row.status === 'archived')
  check('#140 回执回传归档的 id', Array.isArray(newSup.archived) && newSup.archived.includes(oldSup.id), JSON.stringify(newSup.archived))
  check('#140 新条目本身仍是 active', dbSup.findById(newSup.id)?.row.status === 'active')
  check('#140 归档后退出可检索集合（默认只搜 active）', !dbSup.listSearchable('fact').some((r) => r.id === oldSup.id))
  const renderSup = byNameSup.memory_remember.output.render([], newSup)
  check('#140 回执渲染写明已归档', String(renderSup[0]?.text ?? '').includes('已归档'))

  const plainSup = await byNameSup.memory_remember.execute({ content: '一条普通记忆（不传 replaces）', project: 'p', keywords: ['普通'], importance: 1 }, execSup())
  check('#140 不传 replaces 时回执不含归档字段（向后兼容）', plainSup.archived === undefined && plainSup.replacesMissing === undefined)

  const missSup = await byNameSup.memory_remember.execute({ content: '带垃圾 id 的条目', project: 'p', keywords: ['垃圾'], importance: 1, replaces: 'zzzzzzzzz-doesnotexist' }, execSup())
  check('#140 找不到的 id 不猜、进 replacesMissing', Array.isArray(missSup.replacesMissing) && missSup.replacesMissing.length === 1 && (missSup.archived ?? []).length === 0)

  // ── v0.35.0 反向指针（refuted_by）：replaces 归档时自动写；memory_update 可事后写/清 ──
  check('#140 replaces 自动写反向指针（旧条 refuted_by = 新条 id）', dbSup.findById(oldSup.id)?.row.refuted_by === newSup.id)
  const readOldSup = await byNameSup.memory_read.execute({ id: oldSup.id }, execSup())
  check('#140 memory_read 回传 refuted_by', readOldSup.refuted_by === newSup.id)
  check('#140 memory_read 渲染点出被取代', String(byNameSup.memory_read.output.render([], readOldSup)[0]?.text ?? '').includes('已被取代'))
  const old2 = await byNameSup.memory_remember.execute({ content: '旧结论二：端口改用 8080', project: 'p', keywords: ['端口', '8080'], importance: 2 }, execSup())
  const upd2 = await byNameSup.memory_update.execute({ id: old2.id, status: 'archived', refuted_by: newSup.id.slice(0, 12) }, execSup())
  check('#140 memory_update 事后否决写入反向指针（短 id 归一为完整 id）', upd2.ok === true && dbSup.findById(old2.id)?.row.refuted_by === newSup.id)
  const searchAll = await byNameSup.memory_search.execute({ query: '端口 8080', status: 'all', k: 10 }, execSup())
  const hitOld2 = (searchAll.hits ?? []).find((h) => h.id === old2.id)
  check('#140 检索 status:all 带出 refuted_by', hitOld2?.refuted_by === newSup.id, JSON.stringify(hitOld2?.refuted_by))
  check('#140 检索渲染点出「已被…取代」', byNameSup.memory_search.output.render([], searchAll).some((t) => String(t.text).includes('已被')))
  const upd3 = await byNameSup.memory_update.execute({ id: old2.id, refuted_by: '' }, execSup())
  check('#140 refuted_by 空串 = 解除否决（清空）', upd3.ok === true && dbSup.findById(old2.id)?.row.refuted_by === null)
  let refErr = ''
  try { await byNameSup.memory_update.execute({ id: old2.id, refuted_by: 'zzzzzzzzz-doesnotexist' }, execSup()) } catch (e) { refErr = String(e?.message ?? e) }
  check('#140 refuted_by 找不到 → 报错不猜', refErr.includes('没有匹配'))
  let selfErr = ''
  try { await byNameSup.memory_update.execute({ id: old2.id, refuted_by: old2.id }, execSup()) } catch (e) { selfErr = String(e?.message ?? e) }
  check('#140 refuted_by 指向自己 → 报错', selfErr.includes('不能指向自己'))

  closeAllDbs()
  rmSync(wsSup, { recursive: true, force: true })
}

// ── v0.35.0：反向指针列迁移（纯新增、无回填；老数据 NULL）+ 写入不刷新 updated_at ──
{
  const wsRB = mkdtempSync(join(tmpdir(), 'mm-refutedby-'))
  const pathRB = memoryDbPath(wsRB)
  let idRB
  {
    const db = new MemoryDb(pathRB)
    idRB = db.insert({ level: 'fact', content: '迁移前的条目', source_session: 's-old' }).id
    for (const lv of ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']) {
      db.db.exec(`ALTER TABLE ${lv} DROP COLUMN refuted_by`)
    }
    db.close()
  }
  const dbRB = new MemoryDb(pathRB)
  const beforeRB = dbRB.findById(idRB).row
  check('refuted_by 迁移：补列且老数据为 null（= 从未被否决）', beforeRB.refuted_by === null && beforeRB.content === '迁移前的条目')
  check('refuted_by 写入可用', dbRB.update('fact', idRB, { refuted_by: '0abc' }) === true && dbRB.findById(idRB).row.refuted_by === '0abc')
  check('refuted_by 不是内容：写入不刷新 updated_at', dbRB.findById(idRB).row.updated_at === beforeRB.updated_at)
  dbRB.close()
  rmSync(wsRB, { recursive: true, force: true })
}

// ── 隐私倾向：privacy.enabled=true 时 memory_remember / memory_update 描述追加红线句；
//    默认（false/不传 opts）不追加，描述与既有行为逐字节一致 ──
{
  const mod = await import('./lib/index.js')
  const withPrivacy = []
  mod.registerMemoryTools((t) => withPrivacy.push(t), '.dsh-meow', { privacy: true })
  const rememberOn = withPrivacy.find((t) => t.name === 'memory_remember')
  const updateOn = withPrivacy.find((t) => t.name === 'memory_update')
  const redLine = String(rememberOn?.description ?? '').includes('隐私红线')
  check('privacy: on → remember 描述含红线句', redLine)
  check('privacy: on → update 描述含红线句', String(updateOn?.description ?? '').includes('隐私红线'))
  check('privacy: on → 红线句为独立一行（描述尾部 \\n 拼接）', String(rememberOn?.description ?? '').endsWith('其余照常记录。') && String(rememberOn?.description ?? '').includes('\n隐私红线'))
  const without = []
  mod.registerMemoryTools((t) => without.push(t), '.dsh-meow')
  const rememberOff = without.find((t) => t.name === 'memory_remember')
  check('privacy: off（默认）→ 描述不含红线句', !String(rememberOff?.description ?? '').includes('隐私红线'))
  check('privacy: off → 工具注册数不变（opts 兼容旧两参调用）', without.length === 7)
}

// ── dream v2 数据层：时间前缀 id / 新列 / status 检索语义 / windows ────────
check('newId time-prefixed', /^[0-9a-z]{9}-/.test(newId()) && newId().length === 36)
const early = newId(Date.now() - 1000)
const late = newId(Date.now())
check('newId order = creation order', early < late)
const p1 = db.insert({ level: 'project', content: '项目目标概述', project: 'femo', subcategory: 'overview' })
check('subcategory stored', db.findById(p1.id)?.row.subcategory === 'overview')
check('updated_at default now', db.findById(p1.id)?.row.updated_at !== null)
const beforeUp = db.findById(p1.id)?.row.updated_at ?? 0
db.update('project', p1.id, { importance: 2 })
check('update refreshes updated_at', (db.findById(p1.id)?.row.updated_at ?? 0) >= beforeUp)
const todo = db.insert({ level: 'project', content: '待办事项', project: 'femo', subcategory: 'todo' })
db.update('project', todo.id, { status: 'stale' })
check('todo stale NOT in active list', db.list('project', { status: 'active' }).some((r) => r.id === todo.id) === false)
check('todo stale IS searchable (done)', db.listSearchable('project').some((r) => r.id === todo.id))
const factStale = db.insert({ level: 'fact', content: '过时事实', project: 'dsh' })
db.update('fact', factStale.id, { status: 'stale' })
check('non-todo stale NOT searchable', db.listSearchable('fact').some((r) => r.id === factStale.id) === false)

// 旧 UUID 升级重排 + dream_at 列迁移（并入 updated_at 后删除）
const wsUp = mkdtempSync(join(tmpdir(), 'mm-up-'))
const dbUp = new MemoryDb(memoryDbPath(wsUp))
const legacyId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
dbUp.db.exec('ALTER TABLE fact ADD COLUMN dream_at INTEGER')
dbUp.db.prepare(`INSERT INTO fact (id, title, content, importance, keywords, status, source_session, hit_count, created_at, updated_at, last_accessed_at, dream_at, project) VALUES (?, NULL, '旧条目', 1, '[]', 'active', NULL, 0, 1000, 1000, NULL, 5000, 'dsh')`).run(legacyId)
dbUp.close()
const dbUp2 = new MemoryDb(memoryDbPath(wsUp)) // 重新打开触发 upgrade
const upgraded = dbUp2.db.prepare('SELECT id, updated_at FROM fact').get()
check('legacy id re-ordered', upgraded.id !== legacyId && /^[0-9a-z]{9}-/.test(upgraded.id))
check('dream_at merged into updated_at', upgraded.updated_at === 5000)
const dreamCols = dbUp2.db.prepare('PRAGMA table_info(fact)').all().map((c) => c.name)
check('dream_at column dropped', !dreamCols.includes('dream_at'))
const tcols = dbUp2.db.prepare('PRAGMA table_info(topic)').all().map((c) => c.name)
check('topic.project column added', tcols.includes('project'))
check('topic insert with project', dbUp2.insert({ level: 'topic', content: '话题', title: 't', project: 'femo' }).project === 'femo')
dbUp2.close()

// windows 表
const dbW = new MemoryDb(memoryDbPath(ws))
dbW.touchWindow('win-1', ws, 1000)
dbW.touchWindow('win-1', ws, 2000)
check('window touch max time', dbW.getWindow('win-1')?.last_event_time === 2000)
check('window needs dream (no dream yet)', windowNeedsDream({ last_event_time: Date.now(), last_dream_time: null }))
// 冷却期（2026-09-05）：dream 收尾后 6h 内即使有新活动也不重复自动 dream
// （防"标记失败/意外刷新 last_event_time"类 bug 重复烧钱；error 重试不受影响——
// releaseDream 不写 last_dream_time，走 last_dream_time=null 路径）
check('window no dream (cooldown: new chat within 6h after dream)', windowNeedsDream({ last_event_time: Date.now(), last_dream_time: Date.now() - 1000 }) === false)
check('window needs dream (cooldown expired: new chat 7h after dream)', windowNeedsDream({ last_event_time: Date.now() - 1000, last_dream_time: Date.now() - 7 * 3600_000 }))
check('window no dream (dream after chat)', windowNeedsDream({ last_event_time: Date.now(), last_dream_time: Date.now() + 1000 }) === false)
check('window no dream (older than 24h)', windowNeedsDream({ last_event_time: Date.now() - 25 * 3600_000, last_dream_time: null }) === false)

// dream_skip 跳过表（v0.16.0：会话菜单「跳过梦境整理记忆」toggle 的持久层）
check('dreamSkip off by default', dbW.isDreamSkipped('win-1') === false && dbW.listDreamSkips().length === 0)
dbW.setDreamSkip('win-1', true)
dbW.setDreamSkip('win-2', true)
check('dreamSkip set + list', dbW.isDreamSkipped('win-1') === true && dbW.isDreamSkipped('win-2') === true &&
  dbW.listDreamSkips().sort().join(',') === 'win-1,win-2')
dbW.setDreamSkip('win-1', true) // 幂等重复 set
check('dreamSkip idempotent set', dbW.listDreamSkips().length === 2)
dbW.setDreamSkip('win-1', false)
check('dreamSkip clear', dbW.isDreamSkipped('win-1') === false && dbW.listDreamSkips().join(',') === 'win-2')
dbW.setDreamSkip('win-absent', false) // 对未标记会话清除不抛
check('dreamSkip clear absent no-op', dbW.listDreamSkips().join(',') === 'win-2')
dbW.setDreamSkip('win-2', false)

// dream 抢占与收尾（租约：防重复 dream，跨进程/重启后状态一致）
const LEASE = 60_000
check('claimDream succeeds first', dbW.claimDream('win-1', 'o1', 1000, LEASE) === true)
check('claimDream second fails (active lease)', dbW.claimDream('win-1', 'o2', 1000, LEASE) === false)
check('isDreamPending true', dbW.isDreamPending('win-1') === true)
check('getDreamLease reads owner/idx/T', (() => { const l = dbW.getDreamLease('win-1'); return l !== null && l.owner === 'o1' && l.group_idx === 0 && l.T === 1000 })())
dbW.finishDream('win-1', 3000)
check('finishDream clears lease', dbW.isDreamPending('win-1') === false && dbW.getDreamLease('win-1') === null)
check('finishDream sets last_dream_time', dbW.getWindow('win-1')?.last_dream_time === 3000)
check('claimDream succeeds after finish', dbW.claimDream('win-1', 'o3', 1000, LEASE) === true)
check('claim on missing window creates row', dbW.claimDream('win-missing', 'o4', 1000, LEASE) === true &&
  dbW.getDreamLease('win-missing')?.owner === 'o4')
dbW.finishDream('win-missing', 0)
dbW.finishDream('win-1', 0)
// 租约过期后可被重新抢占（模拟主人死亡）
dbW.claimDream('win-1', 'o5', 1000, LEASE)
dbW.db.prepare('UPDATE windows SET dream_progress_at = ? WHERE session_id = ?').run(Date.now() - 2 * LEASE, 'win-1')
check('claimDream reclaims expired lease', dbW.claimDream('win-1', 'o6', 2000, LEASE) === true)
check('getDreamLease reads reclaimed owner/T', (() => { const l = dbW.getDreamLease('win-1'); return l !== null && l.owner === 'o6' && l.T === 2000 })())
// releaseDream（2026-09-05 error 重试语义）：只清租约，last_dream_time 不动
dbW.finishDream('win-1', 5000)
dbW.claimDream('win-1', 'o7', 1000, LEASE)
dbW.releaseDream('win-1')
check('releaseDream clears lease', dbW.isDreamPending('win-1') === false && dbW.getDreamLease('win-1') === null)
check('releaseDream keeps last_dream_time', dbW.getWindow('win-1')?.last_dream_time === 5000)
dbW.finishDream('win-1', 0)
// 轮内心跳（2026-09-10）：touch 只刷 progress_at，不动 group_idx/T；租约清掉后返回 false
// ——心跳据此自动停表，僵尸 dream 不会被续命。
dbW.claimDream('win-hb', 'o-hb', 1000, LEASE)
const beforeTouch = dbW.getDreamLease('win-hb')
check('touchDreamLease refreshes active lease', dbW.touchDreamLease('win-hb') === true)
const afterTouch = dbW.getDreamLease('win-hb')
check('touchDreamLease keeps group_idx/T', afterTouch !== null && beforeTouch !== null && afterTouch.group_idx === beforeTouch.group_idx && afterTouch.T === beforeTouch.T && afterTouch.progress_at >= beforeTouch.progress_at)
dbW.releaseDream('win-hb')
check('touchDreamLease false after lease cleared', dbW.touchDreamLease('win-hb') === false)
check('touchDreamLease false for unknown window', dbW.touchDreamLease('win-never') === false)

// 全局检查门：minIntervalMs 内只有一个调用方通过（防多实例/多定时器叠加重复检查）
check('check gate passes first', dbW.claimCheckGate(0) === true)
check('check gate blocks within interval', dbW.claimCheckGate(86_400_000) === false)
check('check gate passes after interval', dbW.claimCheckGate(0) === true)

// ── 记忆库备份（issue #37 增量②）：VACUUM INTO 快照轮转 + mtime 增量判定 ──
{
  const wsBk = mkdtempSync(join(tmpdir(), 'mm-backup-'))
  const dbBk = new MemoryDb(memoryDbPath(wsBk))
  check('backup: fresh db without data', backupMemoryDb(wsBk) === true)
  const fsBak = await import('node:fs')
  check('backup: .bak exists after first run', fsBak.existsSync(memoryDbPath(wsBk) + '.bak'))
  // 快照内容可开且含 schema：直接用 node:sqlite 打开 .bak 查 soul 表
  const { DatabaseSync } = await import('node:sqlite')
  const probe = new DatabaseSync(memoryDbPath(wsBk) + '.bak')
  check('backup: snapshot has schema', probe.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='soul'`).get() !== undefined)
  probe.close()
  // 无新写入：mtime 不变 → 第二次跳过（mtime 粒度可能同毫秒，人为 sleep 5ms 保险）
  await new Promise((r) => setTimeout(r, 5))
  check('backup: unchanged db skipped (mtime)', backupMemoryDb(wsBk) === false)
  // 新写入后再备份成功，且新数据在快照里
  dbBk.insert({ level: 'fact', content: '备份前写入的记忆' })
  await new Promise((r) => setTimeout(r, 5))
  check('backup: after write runs again', backupMemoryDb(wsBk) === true)
  const probe2 = new DatabaseSync(memoryDbPath(wsBk) + '.bak')
  check('backup: snapshot contains new row', probe2.prepare('SELECT COUNT(*) AS n FROM fact').get().n === 1)
  probe2.close()
  dbBk.close()
  closeAllDbs()
  rmSync(wsBk, { recursive: true, force: true })
}

// v0.23.1：进程重启后 agent-missing 窗口从 persistence 恢复 agent → dream 自动触发（不需要人碰窗口）
{
  const cfgR = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'Asia/Shanghai', rulesReviewDays: 2 }
  const wsR = mkdtempSync(join(tmpdir(), 'mm-resume-'))
  const dbR = getDb(wsR, '.dsh-meow')
  const widR = 'win-resume-1'
  dbR.touchWindow(widR, wsR, Date.now() - 4 * 3600_000) // 空闲 4h，need=true
  dbR.insert({ level: 'fact', content: '恢复后要整理的记忆', project: 'dsh', source_session: widR, created_at: 100 })
  const steered = []
  const resumedAgent = { session: { header: { id: widR } }, steer: (m) => steered.push(m) }
  // Resolve through the ordinary-session owner, never the raw Agent factory.
  let rawResumes = 0
  let resolvedId
  const ctxR = { get: (name) => {
    if (name === 'agents') return { resume: async () => { rawResumes++; throw new Error('raw resume must not run') } }
    if (name === 'sessionController') return { resolveAgent: async (id) => { resolvedId = id; return { agent: resumedAgent } } }
    return undefined
  } }
  await resumeAndDream(ctxR, widR, wsR, '.dsh-meow', undefined, cfgR)
  check('resume: agent restored → dream started (steered + lease)', steered.length === 1 && dbR.getDreamLease(widR) !== null)
  check('resume: ordinary-session owner receives the exact id', resolvedId === widR)
  check('resume: raw factory is never called', rawResumes === 0)
  const unavailableId = 'win-resume-no-owner'
  dbR.touchWindow(unavailableId, wsR, Date.now() - 4 * 3600_000)
  await resumeAndDream({ get: () => undefined }, unavailableId, wsR, '.dsh-meow', undefined, cfgR)
  check('resume: missing controller and agents service skips safely', rawResumes === 0 && dbR.getDreamLease(unavailableId) === null)

  const wsR2 = mkdtempSync(join(tmpdir(), 'mm-resume-fail-'))
  const dbR2 = getDb(wsR2, '.dsh-meow')
  const widR2 = 'win-resume-2'
  dbR2.touchWindow(widR2, wsR2, Date.now() - 4 * 3600_000)
  dbR2.insert({ level: 'fact', content: '恢复失败窗口的记忆', project: 'dsh', source_session: widR2, created_at: 100 })
  const ctxR2 = { get: (name) => (name === 'sessionController' ? { resolveAgent: async () => ({ error: { message: 'session file gone' } }) } : undefined) }
  await resumeAndDream(ctxR2, widR2, wsR2, '.dsh-meow', undefined, cfgR)
  check('resume: failure degrades silently (no lease, no throw)', dbR2.getDreamLease(widR2) === null)

  const wsR3 = mkdtempSync(join(tmpdir(), 'mm-resume-dedup-'))
  const dbR3 = getDb(wsR3, '.dsh-meow')
  const widR3 = 'win-resume-3'
  dbR3.touchWindow(widR3, wsR3, Date.now() - 4 * 3600_000)
  dbR3.insert({ level: 'fact', content: '防重入窗口的记忆', project: 'dsh', source_session: widR3, created_at: 100 })
  let resumeCalls = 0
  let releaseResume
  const gate = new Promise((r) => { releaseResume = r })
  const ctxR3 = { get: (name) => (name === 'sessionController' ? { resolveAgent: async () => { resumeCalls++; await gate; return { agent: resumedAgent } } } : undefined) }
  const p1 = resumeAndDream(ctxR3, widR3, wsR3, '.dsh-meow', undefined, cfgR)
  const p2 = resumeAndDream(ctxR3, widR3, wsR3, '.dsh-meow', undefined, cfgR)
  releaseResume()
  await Promise.all([p1, p2])
  check('resume: in-flight dedup (single resume call)', resumeCalls === 1)

  // not-found 退避（2026-09-05）：跨实例/已删除窗口的 resume 永久失败，6h 内不再重试
  const wsR4 = mkdtempSync(join(tmpdir(), 'mm-resume-backoff-'))
  const dbR4 = getDb(wsR4, '.dsh-meow')
  const widR4 = 'win-resume-backoff-1'
  dbR4.touchWindow(widR4, wsR4, Date.now() - 4 * 3600_000)
  dbR4.insert({ level: 'fact', content: 'not-found 退避窗口的记忆', project: 'dsh', source_session: widR4, created_at: 100 })
  let resumeCalls4 = 0
  const ctxR4 = { get: (name) => (name === 'sessionController' ? { resolveAgent: async () => { resumeCalls4++; return { error: { message: 'session "win-resume-backoff-1" not found' } } } } : undefined) }
  await resumeAndDream(ctxR4, widR4, wsR4, '.dsh-meow', undefined, cfgR)
  check('resume: not-found degrades silently (no lease)', dbR4.getDreamLease(widR4) === null && resumeCalls4 === 1)
  await resumeAndDream(ctxR4, widR4, wsR4, '.dsh-meow', undefined, cfgR)
  check('resume: not-found backed off (no retry within window)', resumeCalls4 === 1)
  dbR4.close()
  rmSync(wsR4, { recursive: true, force: true })
}

// #155: a sweep starts at most one dream from cold windows, across workspaces; failed resumes don't use up the turn
{
  const roots = [mkdtempSync(join(tmpdir(), 'mm-sweep-cold-a-')), mkdtempSync(join(tmpdir(), 'mm-sweep-cold-b-'))]
  const ids = ['win-cold-broken', 'win-cold-2', 'win-cold-3']
  const home = [roots[0], roots[0], roots[1]]
  ids.forEach((id, i) => {
    const db = getDb(home[i], '.dsh-meow')
    db.touchWindow(id, home[i], Date.now() - 4 * 3600_000)
    db.insert({ level: 'fact', content: 'cold window memory', project: 'dsh', source_session: id, created_at: 100 })
  })
  const calls = []
  const dreams = []
  const ctx = { get: (name) => (name === 'sessionController' ? { resolveAgent: async (id) => {
    calls.push(id)
    if (id === ids[0]) throw new Error('corrupt session log')
    return { agent: { session: { header: { id } }, steer: () => { dreams.push(id) } } }
  } } : undefined) }
  const cfg = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'UTC', rulesReviewDays: 2 }
  const index = new Map(ids.map((id, i) => [id, home[i]]))
  const sweep = async () => { dreamSweepOnce(ctx, cfg, '.dsh-meow', index); await new Promise((r) => setTimeout(r, 20)) }
  await sweep()
  check('sweep cold: one dream per sweep (#155)', dreams.join() === ids[1], `dreams=${dreams.join()}`)
  check('sweep cold: a failed resume moves on, windows after the started one are left alone', calls.join() === ids.slice(0, 2).join(), `calls=${calls.join()}`)
  await sweep()
  check('sweep cold: the next window gets the next sweep', dreams.join() === ids.slice(1).join(), `dreams=${dreams.join()}`)
  closeAllDbs()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

// #160: 已从磁盘删除的工作区（window-index 里的映射还在）不被 dream 扫描 / 检查门重新建出来
{
  // 目录名让已删除的排在字典序首位：检查门原先落在「排序首个」工作区上
  const parent = mkdtempSync(join(tmpdir(), 'mm-gone-'))
  const goneA = join(parent, 'a-deleted')
  const goneB = join(parent, 'b-deleted-untouched')
  const liveC = join(parent, 'c-live')
  const cfg = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'UTC', rulesReviewDays: 2 }
  const dbC = getDb(liveC, '.dsh-meow')
  dbC.touchWindow('win-gone-c', liveC, Date.now()) // 刚有活动：不空闲，扫描只读判定、不进 resume 链
  dbC.insert({ level: 'fact', content: '还在的工作区', project: 'dsh', source_session: 'win-gone-c', created_at: 100 })
  const index = new Map([['win-gone-a', goneA], ['win-gone-b', goneB], ['win-gone-c', liveC]])
  dreamSweepOnce({ get: () => undefined }, cfg, '.dsh-meow', index)
  check('sweep: workspace without memory.db is not recreated (#160)', !existsSync(goneA) && !existsSync(goneB))
  dreamSweepTick({}, cfg, '.dsh-meow', index)
  check('tick: check gate skips deleted workspaces, nothing recreated (#160)', !existsSync(goneA) && !existsSync(goneB))
  const gate = dbC.db.prepare(`SELECT value FROM dream_meta WHERE key = 'last_check'`).get()?.value
  check('tick: gate claimed on the first workspace that has a db', typeof gate === 'number' && gate > 0)
  dreamSweepTick({}, cfg, '.dsh-meow', new Map([['win-gone-a', goneA]]))
  check('tick: only deleted workspaces → no gate to claim, no db (#160)', !existsSync(goneA))
  closeAllDbs()
  rmSync(parent, { recursive: true, force: true })
}

// Legacy Hosts expose agents.resume but no ordinary-session controller.
{
  const ws = mkdtempSync(join(tmpdir(), 'mm-legacy-resume-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(ws, 'host-home')
  const db = getDb(ws, '.dsh-meow')
  const cfg = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'UTC', rulesReviewDays: 2 }
  const options = []
  const steered = []
  const agent = id => ({ session: { header: { id } }, steer: message => steered.push(message) })
  const window = id => {
    db.touchWindow(id, ws, Date.now() - 4 * 3600_000)
    db.insert({ level: 'fact', content: 'legacy resume memory', project: 'legacy', source_session: id, created_at: 100 })
  }
  const legacyCtx = (resume, selection) => ({ get: name => name === 'agents' ? { resume } : name === 'agentDefaultModel' && selection ? { currentSelection: selection } : undefined })
  try {
    const defaultId = 'legacy-default-route'
    window(defaultId)
    await resumeAndDream(legacyCtx(async value => { options.push(value); return { agent: agent(defaultId), dispose() {} } }, () => ({ provider: 'deepseek-official', model: 'deepseek-flash' })), defaultId, ws, '.dsh-meow', undefined, cfg)
    check('legacy resume: exact session id and default route passed to agents service', options[0].resumeSessionId === defaultId && options[0].agentOptions?.provider === 'deepseek-official' && options[0].agentOptions?.model === 'deepseek-flash')
    check('legacy resume: handle unwrapped and cold dream started', steered.length === 1 && db.getDreamLease(defaultId) !== null)

    const { zstdCompressSync } = await import('node:zlib')
    for (const [root, filename] of [['sessions', 'session.v4.jsonl.zstd'], ['archived-sessions', 'session.jsonl.zstd']]) {
      const id = root === 'sessions' ? 'legacy-log-route' : 'legacy-archive-route'
      window(id)
      const folder = join(process.env.DSH_HOME, root, 'project', id)
      mkdirSync(folder, { recursive: true })
      const event = model => JSON.stringify({ type: 'request/header', data: { header: { config: { provider: 'recorded-provider', model } } } }) + '\n'
      // Separate zstd frames match the persisted append-only session container.
      writeFileSync(join(folder, filename), Buffer.concat([zstdCompressSync(event('older-model')), zstdCompressSync(event('latest-model') + '{"type":"request/header"}\n')]))
      let received
      await resumeAndDream(legacyCtx(async value => { received = value; return agent(id) }, () => { throw new Error('default selection must not run for a recorded route') }), id, ws, '.dsh-meow', undefined, cfg)
      check(`legacy resume: ${root} uses last valid recorded route before defaults`, received?.agentOptions?.provider === 'recorded-provider' && received?.agentOptions?.model === 'latest-model')
      check(`legacy resume: ${root} direct agent starts dream`, db.getDreamLease(id) !== null)
    }

    const noRouteId = 'legacy-no-route'
    window(noRouteId)
    let noRouteOptions
    await resumeAndDream(legacyCtx(async value => { noRouteOptions = value; return agent(noRouteId) }), noRouteId, ws, '.dsh-meow', undefined, cfg)
    check('legacy resume: no route preserves prior bare resume behavior', noRouteOptions?.resumeSessionId === noRouteId && !('agentOptions' in noRouteOptions) && db.getDreamLease(noRouteId) !== null)

    const failedId = 'legacy-not-found'
    window(failedId)
    let failedCalls = 0
    const failingCtx = legacyCtx(async () => { failedCalls++; throw new Error('session not found') })
    await resumeAndDream(failingCtx, failedId, ws, '.dsh-meow', undefined, cfg)
    await resumeAndDream(failingCtx, failedId, ws, '.dsh-meow', undefined, cfg)
    check('legacy resume: not-found keeps backoff and no dream lease', failedCalls === 1 && db.getDreamLease(failedId) === null)

    const dedupId = 'legacy-inflight'
    window(dedupId)
    let release
    const gate = new Promise(resolve => { release = resolve })
    let calls = 0
    const dedupCtx = legacyCtx(async () => { calls++; await gate; return agent(dedupId) })
    const first = resumeAndDream(dedupCtx, dedupId, ws, '.dsh-meow', undefined, cfg)
    const second = resumeAndDream(dedupCtx, dedupId, ws, '.dsh-meow', undefined, cfg)
    release()
    await Promise.all([first, second])
    check('legacy resume: in-flight dedup preserves one resume and dream', calls === 1 && db.getDreamLease(dedupId) !== null)

    const subagentId = 'legacy-subagent'
    window(subagentId)
    await resumeAndDream(legacyCtx(async () => ({ agent: { session: { header: { id: subagentId, origin: 'subagent' } } } })), subagentId, ws, '.dsh-meow', undefined, cfg)
    check('legacy resume: subagents remain excluded from automatic dream', db.getDreamLease(subagentId) === null)

    for (const throws of [false, true]) {
      const id = `controller-error-${throws}`
      window(id)
      let fallbacks = 0
      const ctx = { get: name => name === 'sessionController' ? { resolveAgent: async () => { if (throws) throw new Error('owner unavailable'); return { error: { message: 'owner unavailable' } } } } : name === 'agents' ? { resume: async () => { fallbacks++; return agent(id) } } : undefined }
      await resumeAndDream(ctx, id, ws, '.dsh-meow', undefined, cfg)
      check(`resume: controller ${throws ? 'throw' : 'error result'} never invokes legacy fallback`, fallbacks === 0 && db.getDreamLease(id) === null)
    }
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    closeAllDbs()
    rmSync(ws, { recursive: true, force: true })
  }
}

// ── #59 跟进：resolveAgent 返回形状守卫——不认识的形状本周期跳过、不进永久跳过表
//（下个 sweep 重试）；认识但不可用（{agent:undefined}）仍安全无租约 ──
{
  const ws = mkdtempSync(join(tmpdir(), 'mm-shape-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(ws, 'host-home')
  const db = getDb(ws, '.dsh-meow')
  const cfg = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'UTC', rulesReviewDays: 2 }
  const window = (id) => {
    db.touchWindow(id, ws, Date.now() - 4 * 3600_000)
    db.insert({ level: 'fact', content: 'shape guard memory', project: 'dsh', source_session: id, created_at: 100 })
  }
  try {
    const junkId = 'win-shape-junk'
    window(junkId)
    let junkCalls = 0
    const junkCtx = { get: (name) => (name === 'sessionController' ? { resolveAgent: async () => { junkCalls++; return { totally: 'unknown' } } } : undefined) }
    await resumeAndDream(junkCtx, junkId, ws, '.dsh-meow', undefined, cfg)
    await resumeAndDream(junkCtx, junkId, ws, '.dsh-meow', undefined, cfg)
    check('unrecognized shape: no lease, no dream', db.getDreamLease(junkId) === null)
    check('unrecognized shape: retried next sweep (not permanently skipped)', junkCalls === 2, `calls=${junkCalls}`)

    const undefId = 'win-shape-undef'
    window(undefId)
    const undefCtx = { get: (name) => (name === 'sessionController' ? { resolveAgent: async () => ({ agent: undefined }) } : undefined) }
    await resumeAndDream(undefCtx, undefId, ws, '.dsh-meow', undefined, cfg)
    check('recognized unusable agent: no lease', db.getDreamLease(undefId) === null)
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    closeAllDbs()
    rmSync(ws, { recursive: true, force: true })
  }
}

// ── issue #36：dream 失败处理——零进展中断不静默封存、连续上限才止损、turn-failed 即时处理 ──
{
  const wsF = mkdtempSync(join(tmpdir(), 'mm-dream-fail-'))
  const dbF = getDb(wsF, '.dsh-meow')
  const widF = 'win-fail-1'
  dbF.touchWindow(widF, wsF, Date.now() - 4 * 3600_000)
  dbF.insert({ level: 'fact', content: '失败窗口的记忆', project: 'dsh', source_session: widF, created_at: 100 })

  // 失败计数：同 T 累加 / T 变化重计 / 显式清零
  dbF.recordDreamFailure(widF, 1000)
  check('recordDreamFailure accumulates per T', dbF.recordDreamFailure(widF, 1000) === 2)
  check('recordDreamFailure resets on T change', dbF.recordDreamFailure(widF, 2000) === 1)
  dbF.clearDreamFailure(widF)
  check('clearDreamFailure resets count', dbF.recordDreamFailure(widF, 2000) === 1)
  dbF.clearDreamFailure(widF)

  // 零进展中断：释放待重试（旧 bug：一次中断就盖章，整窗记忆静默消失且永不重试）
  dbF.claimDream(widF, 'o-f1', 1000, LEASE)
  check('recover zero-progress releases (attempt 1)', recoverInterruptedDream(dbF, widF, wsF, '.dsh-meow') === 0 &&
    dbF.getDreamLease(widF) === null && dbF.getWindow(widF)?.last_dream_time === null)
  dbF.claimDream(widF, 'o-f2', 1000, LEASE)
  check('recover zero-progress releases (attempt 2)', recoverInterruptedDream(dbF, widF, wsF, '.dsh-meow') === 0 &&
    dbF.getDreamLease(widF) === null && dbF.getWindow(widF)?.last_dream_time === null)
  // 第 3 次：达上限 → 封存止损（不再无限重试）
  dbF.claimDream(widF, 'o-f3', 1000, LEASE)
  const leaseF3 = dbF.getDreamLease(widF)
  const preUpdFail = dbF.list('fact')[0].updated_at
  const retF3 = recoverInterruptedDream(dbF, widF, wsF, '.dsh-meow')
  console.log('DBG leaseT=', leaseF3?.T, 'ret=', retF3, 'meta=', JSON.stringify(dbF.db.prepare("SELECT key, value FROM dream_meta WHERE key LIKE 'dreamfail%' ORDER BY key").all()), 'last_dream=', dbF.getWindow(widF)?.last_dream_time)
  check('recover zero-progress seals at cap', dbF.getWindow(widF)?.last_dream_time !== null && dbF.getDreamLease(widF) === null)
  // v0.34.0：中断/失败封存=复查没跑完，不盖章；内容时间戳也不许被整理刷新
  check('seal does not stamp last_verified_at (review not completed)', dbF.list('fact')[0].last_verified_at === null)
  check('seal leaves updated_at untouched', dbF.list('fact')[0].updated_at === preUpdFail)
  // 封存即收尾：计数清零（下一轮从 1 重计，不继承旧失败）
  check('failure counter cleared after seal', dbF.recordDreamFailure(widF, 1000) === 1)
  dbF.clearDreamFailure(widF)
  dbF.releaseDream(widF)

  // turn/end error 的即时处理：无租约 → none；有租约 → 释放；连续达上限 → 封存
  const widF2 = 'win-fail-2'
  dbF.touchWindow(widF2, wsF, Date.now() - 4 * 3600_000)
  check('turn-failure without lease is none', handleMemoryTurnFailure(dbF, widF2, wsF, '.dsh-meow') === 'none')
  dbF.claimDream(widF2, 'o-t1', 1000, LEASE)
  check('turn-failure releases active lease', handleMemoryTurnFailure(dbF, widF2, wsF, '.dsh-meow') === 'released' && dbF.getDreamLease(widF2) === null)
  dbF.claimDream(widF2, 'o-t2', 1000, LEASE)
  check('turn-failure accumulates (attempt 2 released)', handleMemoryTurnFailure(dbF, widF2, wsF, '.dsh-meow') === 'released')
  dbF.claimDream(widF2, 'o-t3', 1000, LEASE)
  check('turn-failure seals at cap', handleMemoryTurnFailure(dbF, widF2, wsF, '.dsh-meow') === 'sealed' && dbF.getWindow(widF2)?.last_dream_time !== null)
  dbF.close()
  rmSync(wsF, { recursive: true, force: true })
}

// ── #102/#103/#104/#106 回归：配置校验 / tokenize 碎片 / 连接重连 / TRANSPORT 免计 ──
{
  // #102：绝对路径 projectDir 给可读报错（引导 homeDir），不再 ENOENT 硬崩
  const { validateConfigUserLayer } = await import('./lib/index.js')
  for (const bad of ['C:/shared/meow', 'C:\\shared\\meow', '\\\\nas\\share', '/opt/meow']) {
    let msg = ''
    try { validateConfigUserLayer({ projectDir: bad }) } catch (e) { msg = String(e?.message ?? e) }
    check(`#102 absolute projectDir rejected readably (${bad})`, msg.includes('相对') && !msg.includes('homeDir'), msg)
  }
  let okRelative = true
  try { validateConfigUserLayer({ projectDir: '.dsh-meow' }) } catch { okRelative = false }
  check('#102 relative projectDir still accepted', okRelative)

  // #104：连接失效 → 重连重放；非瞬态错误照常冒出
  const ws104 = mkdtempSync(join(tmpdir(), 'mm-reconn-'))
  const d104 = new MemoryDb(memoryDbPath(ws104))
  d104.insert({ level: 'fact', content: 'reconnect probe', project: null, keywords: [], importance: 1 })
  const realDb = d104.db
  let thrown = false
  d104.db = { prepare: (sql) => { if (!thrown) { thrown = true; throw new Error('disk I/O error') } return realDb.prepare(sql) }, close: () => { try { realDb.close() } catch { /* 已关 */ } } }
  // 先执行查询（重连发生在这里），再断言——反过来的 && 短路会在执行前就判 false
  let rows104 = -1
  try { rows104 = d104.list('fact').length } catch { /* 保持 -1 */ }
  check('#104 transient disk I/O reconnects and replays', thrown === true && rows104 === 1, `thrown=${thrown} rows=${rows104}`)
  const reopened = d104.db // 立即捕获重连句柄（下面第二个桩会覆盖 this.db）
  let propagated = false
  try { d104.db = { prepare: () => { throw new Error('syntax error in SQL') } }; d104.list('fact') } catch (e) { propagated = /syntax error/.test(String(e?.message ?? e)) }
  check('#104 non-transient error propagates without reconnect', propagated)
  d104.db = reopened
  d104.close()
  rmSync(ws104, { recursive: true, force: true })

  // #103：URL/版本号碎片不再把无关记忆撞进命中注入
  const ws103 = mkdtempSync(join(tmpdir(), 'mm-url-'))
  const db103 = new MemoryDb(memoryDbPath(ws103))
  db103.insert({ level: 'fact', content: 'ABBrobot 10.11 版本升级说明', project: null, keywords: ['ABBrobot', '10.11', '版本', '升级'], importance: 1 })
  const inj103a = buildHitInjection(db103, ws103, 's-url', '看看这个视频 https://www.bilibili.com/video/B1xx?spm_id_from=333.1391.0.0', { hitTopK: 3 }, '.dsh-meow')
  check('#103 URL-bearing message does not hit version memory', inj103a === null, JSON.stringify(inj103a))
  const inj103b = buildHitInjection(db103, ws103, 's-url2', 'ABBrobot 版本升级到哪一步了', { hitTopK: 3 }, '.dsh-meow')
  check('#103 topical query still hits', inj103b !== null && inj103b.injectedIds.length === 1)
  db103.close()
  rmSync(ws103, { recursive: true, force: true })

  // #106：TRANSPORT 失败释放租约且不烧封存预算
  const ws106 = mkdtempSync(join(tmpdir(), 'mm-tsp-'))
  const d106 = getDb(ws106, '.dsh-meow')
  const wid106 = 'win-106'
  d106.touchWindow(wid106, ws106, Date.now() - 4 * 3600_000)
  d106.claimDream(wid106, 'o-106', 1000, LEASE)
  const d106b = makeCtx()
  await applyGateOff(d106b.ctx, { enabled: true, projectDir: '.dsh-meow' })
  await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/start', time: Date.now() })
  await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } } })
  check('#106 transport failure releases lease', d106.getDreamLease(wid106) === null)
  check('#106 transport failure burns no budget (counter still 0)', d106.recordDreamFailure(wid106, 1000) === 1)
  d106.clearDreamFailure(wid106)
  // 非 TRANSPORT 错误照常计数：普通 error → handleMemoryTurnFailure 记入 lease.T=1000 桶
  d106.claimDream(wid106, 'o-106b', 1000, LEASE)
  await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/start', time: Date.now() })
  await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error: { code: 'OTHER', message: 'boom' } } } })
  check('#106 non-transport failure still counts', d106.getDreamLease(wid106) === null && d106.recordDreamFailure(wid106, 1000) === 2)
  d106.clearDreamFailure(wid106)
  // #118：egress fuse（billion-context ACP）= context-window 类 → 计入封存预算 + 日志，
  // 不再「释放不计数」无限重试（#110 旧语义被 #118 实测证伪）
  d106.claimDream(wid106, 'o-118', 1000, LEASE)
  await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/start', time: Date.now() })
  await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: 'outbound body measures ~1,894,659 tokens ... the body ITSELF exceeds the window ... 错误码 egress_window_fuse' } } } })
  check('#118 egress-fuse failure counts toward seal budget', d106.getDreamLease(wid106) === null && d106.recordDreamFailure(wid106, 1000) === 2)
  d106.clearDreamFailure(wid106)
  // #118：三次 egress-fuse 连续失败 → 止损封存（last_dream_time 落章）
  d106.claimDream(wid106, 'o-118b', 1000, LEASE)
  for (let i = 0; i < 3; i++) {
    await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/start', time: Date.now() })
    await d106b.handlers['session/event']({ id: wid106, header: { cwd: ws106 } }, { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: 'outbound body measures ... egress_window_fuse' } } } })
    if (i < 2) d106.claimDream(wid106, 'o-118b', 1000, LEASE) // 每次失败后下个 sweep 重抢
  }
  check('#118 egress-fuse seals after 3 strikes (stop-loss)', d106.getWindow(wid106)?.last_dream_time !== null && d106.getDreamLease(wid106) === null, JSON.stringify(d106.getWindow(wid106)))
  d106.close()
  rmSync(ws106, { recursive: true, force: true })
}

// The ordinary-session owner, not the memory plugin, resolves the model and preset.
{
  const cfgR2 = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'Asia/Shanghai', rulesReviewDays: 2 }
  const wsS2 = mkdtempSync(join(tmpdir(), 'mm-resume-route-'))
  const dbS2 = getDb(wsS2, '.dsh-meow')
  const widS2 = 'win-route-1'
  dbS2.touchWindow(widS2, wsS2, Date.now() - 4 * 3600_000)
  dbS2.insert({ level: 'fact', content: '带路由恢复的记忆', project: 'dsh', source_session: widS2, created_at: 100 })
  const resumedWith = []
  const agentS2 = { session: { header: { id: widS2 } }, steer: () => {} }
  const ctxS2 = {
    get: (name) => name === 'sessionController'
      ? { resolveAgent: async (id) => { resumedWith.push(id); return { agent: agentS2 } } }
      : name === 'agentDefaultModel'
        ? { currentSelection: () => { throw new Error('Model selection belongs to the session owner') } }
        : undefined,
  }
  await resumeAndDream(ctxS2, widS2, wsS2, '.dsh-meow', undefined, cfgR2)
  check('resume: model selection delegated to the ordinary-session owner', resumedWith.length === 1 && resumedWith[0] === widS2)
  check('resume: dream started with route', dbS2.getDreamLease(widS2) !== null)
  dbS2.close()
  rmSync(wsS2, { recursive: true, force: true })
}

// ── issue #26：活配置——热字段 getter 化 + 引用相等缓存 + 检查 tick 活读 ──
{
  // liveConfigReader：thunk 语义回归（源函数引用恒定、返回值换新对象时 live 值必须
  // 跟着变——#26 报告人 v1 踩坑：把函数本体当源，引用恒定 → 缓存永不失效）+
  // 同源引用缓存（identity 稳定）+ 缺源回落出厂默认。
  const box = { current: undefined }
  const read = liveConfigReader({ enabled: true }, () => box.current, 0)
  const r1 = read()
  check('liveConfig: missing source → factory defaults', r1.hitTopK === 2 && r1.dream.enabled === true)
  check('liveConfig: same source → cached identity', read() === r1)
  box.current = { hitTopK: 5 }
  const r2 = read()
  check('liveConfig: new source object → re-resolved', r2 !== r1 && r2.hitTopK === 5)
  check('liveConfig: stable ref again → cached', read() === r2)

  // applyLiveConfig：resolved 热字段 getter 化——快照对象上的读取穿透到最新源；
  // dream 视图引用稳定、属性活；注册期字段（projectDir）保持冻结。
  // 接线对齐生产（applyLiveConfig(resolveConfig(merged), reader)）：传入对象必须是
  // 独立于读取器缓存的快照（structuredClone），误传缓存对象会触发 defineLive 的
  // 防御回退（见 index.ts 注释）。
  const resolvedLive = applyLiveConfig(structuredClone(read()), read)
  check('applyLiveConfig: hot key reads live', resolvedLive.hitTopK === 5)
  box.current = { hitTopK: 7, dream: { enabled: false } }
  check('applyLiveConfig: hot key follows source change', resolvedLive.hitTopK === 7)
  const dreamView1 = resolvedLive.dream
  check('applyLiveConfig: dream view reads live', resolvedLive.dream.enabled === false)
  box.current = { dream: { enabled: true, checkMinutes: 9 } }
  check('applyLiveConfig: dream view live after change', resolvedLive.dream.enabled === true && resolvedLive.dream.checkMinutes === 9)
  check('applyLiveConfig: dream view reference stable', resolvedLive.dream === dreamView1)
  box.current = { projectDir: '.other' }
  check('applyLiveConfig: registration-time fields stay frozen', resolvedLive.projectDir === '.dsh-meow')

  // dreamSweepTick：enabled=false / 抑制时段在任何 DB 操作（含 60s 检查门的 SQLite
  // 往返）之前短路——用检查门 last_check 是否被写做可观测判定（去 #26 报告人指出的
  // 观测盲点）；getter 抛错不炸 sweep 链。
  const wsT = mkdtempSync(join(tmpdir(), 'mm-tick-'))
  const dbT = getDb(wsT, '.dsh-meow')
  const gateValue = () => dbT.db.prepare(`SELECT value FROM dream_meta WHERE key = 'last_check'`).get()?.value
  const cfgOf = (over) => ({ enabled: true, idleMinutes: 180, suppressWindows: [], suppressLeadMinutes: 15, checkMinutes: 15, timeZone: 'Asia/Shanghai', rulesReviewDays: 2, ...over })
  const winIndexT = new Map([['win-tick', wsT]])
  dreamSweepTick({}, cfgOf({}), '.dsh-meow', winIndexT)
  const v1 = gateValue()
  check('tick: enabled → check gate claimed', typeof v1 === 'number' && v1 > 0)
  dreamSweepTick({}, cfgOf({ enabled: false }), '.dsh-meow', winIndexT)
  check('tick: disabled short-circuits before gate', gateValue() === v1)
  dreamSweepTick({}, cfgOf({ suppressWindows: [{ start: '00:00', end: '23:59' }] }), '.dsh-meow', winIndexT)
  check('tick: suppressed short-circuits before gate', gateValue() === v1)
  dreamSweepTick({}, cfgOf({}), '.dsh-meow', winIndexT)
  check('tick: gate blocks re-entry within 60s', gateValue() === v1)
  dreamSweepTick({}, () => { throw new Error('cfg getter boom') }, '.dsh-meow', winIndexT)
  check('tick: throwing getter survives', gateValue() === v1)
  dbT.close()
  rmSync(wsT, { recursive: true, force: true })
}

// 递归 dream 修复（2026-09-05 猫猫拍板）：delegate fork 的子代理会话会进 windows 表，
// 但 dream 只归主窗口——dream 子代理→再进表→再被 dream，depth 无限套娃（真机实证
// 8fbc5d59→2f47c15b→63dad87b）。自动扫描跳过 origin=subagent；手动路径不受影响。
{
  // 判定函数口径（与 index.ts 注入链同源）：origin 权威 + depth 双保险；parentSession 不参与
  check('isSubagentAgent: origin=subagent → true', isSubagentAgent({ session: { header: { origin: 'subagent' } } }) === true)
  check('isSubagentAgent: depth>0 without origin → true', isSubagentAgent({ session: { header: { delegationDepth: 2 } } }) === true)
  check('isSubagentAgent: main session (no origin/depth) → false', isSubagentAgent({ session: { header: { id: 'x' } } }) === false)
  check('isSubagentAgent: GUI fork main session (parentSession only) → false', isSubagentAgent({ session: { header: { id: 'x', parentSession: 'p' } } }) === false)
  check('isSubagentAgent: missing header → false', isSubagentAgent({}) === false)

  const cfgS = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'Asia/Shanghai', rulesReviewDays: 2 }
  const wsS = mkdtempSync(join(tmpdir(), 'mm-subagent-'))
  const dbS = getDb(wsS, '.dsh-meow')
  const widS = 'win-subagent-1'
  dbS.touchWindow(widS, wsS, Date.now() - 4 * 3600_000) // 空闲 4h，need=true
  dbS.insert({ level: 'fact', content: '子代理窗口的记忆', project: 'dsh', source_session: widS, created_at: 100 })

  // ① sweep 单轮：live agent 是子代理 → 不 start，且窗口进缓存（下轮连 agent 都不取）
  const subAgent = { session: { header: { id: widS, origin: 'subagent', delegationDepth: 1 } }, steer: () => {} }
  let getS = 0
  const ctxS = { get: (name) => (name === 'agents' ? { get: () => { getS++; return subAgent } } : undefined) }
  const winIndexS = new Map([[widS, wsS]])
  dreamSweepOnce(ctxS, cfgS, '.dsh-meow', winIndexS)
  check('sweep: subagent window not dreamed (no lease)', dbS.getDreamLease(widS) === null)
  // ② 缓存命中：第二轮不再取 agent（无 resume/无重复判定开销）
  dreamSweepOnce(ctxS, cfgS, '.dsh-meow', winIndexS)
  check('sweep: subagent cache hit (agent fetched only once)', getS === 1)

  // ③ resume 链：resume 成功但 header.origin=subagent → 不 start
  const widS2 = 'win-subagent-2'
  dbS.touchWindow(widS2, wsS, Date.now() - 4 * 3600_000)
  dbS.insert({ level: 'fact', content: '子代理恢复窗口的记忆', project: 'dsh', source_session: widS2, created_at: 100 })
  const ctxS2 = { get: (name) => (name === 'sessionController' ? { resolveAgent: async () => ({ agent: { session: { header: { id: widS2, origin: 'subagent' } } } }) } : undefined) }
  await resumeAndDream(ctxS2, widS2, wsS, '.dsh-meow', undefined, cfgS)
  check('resume: subagent restored but not dreamed (no lease)', dbS.getDreamLease(widS2) === null)

  // ③b resume 链：resume resolve 但 agent 无可用 header（真机实测=子代理会话的 resume
  // 行为，主会话恒返回完整 agent）→ 不 start 且标缓存，下轮 sweep 直接跳过
  const widS2b = 'win-subagent-2b'
  dbS.touchWindow(widS2b, wsS, Date.now() - 4 * 3600_000)
  dbS.insert({ level: 'fact', content: '不可恢复句柄窗口的记忆', project: 'dsh', source_session: widS2b, created_at: 100 })
  let resumeCalls2b = 0
  const ctxS2b = { get: (name) => (name === 'sessionController' ? { resolveAgent: async () => { resumeCalls2b++; return { agent: undefined } } } : undefined) }
  await resumeAndDream(ctxS2b, widS2b, wsS, '.dsh-meow', undefined, cfgS)
  check('resume: unusable agent not dreamed (no lease)', dbS.getDreamLease(widS2b) === null)
  const winIndexS2b = new Map([[widS2b, wsS]])
  dreamSweepOnce(ctxS, cfgS, '.dsh-meow', winIndexS2b)
  check('resume: unusable agent cached (sweep skips without resume)', resumeCalls2b === 1)

  // ④ 主窗口不受影响：同库主窗口 agent（无 origin）正常 start
  const widS3 = 'win-main-1'
  dbS.touchWindow(widS3, wsS, Date.now() - 4 * 3600_000)
  dbS.insert({ level: 'fact', content: '主窗口的记忆', project: 'dsh', source_session: widS3, created_at: 100 })
  const mainAgent = { session: { header: { id: widS3 } }, steer: () => {} }
  dreamSweepOnce({ get: (name) => (name === 'agents' ? { get: () => mainAgent } : undefined) }, cfgS, '.dsh-meow', new Map([[widS3, wsS]]))
  check('sweep: main window still dreamed (lease held)', dbS.getDreamLease(widS3) !== null)

  // ⑤ 手动路径豁免：startWindowDream 直呼（/dream、memory_dream 走这里）不被判定拦截
  const steeredS = []
  const manualAgent = { session: { header: { id: widS, origin: 'subagent' } }, steer: (m) => steeredS.push(m) }
  startWindowDream({ get: () => undefined }, manualAgent, wsS, '.dsh-meow')
  check('manual startWindowDream not blocked for subagent', steeredS.length === 1)

  dbS.close()
  rmSync(wsS, { recursive: true, force: true })
}

// dream 分轮结构：原子（project/fact/lesson）/ topic / 项目总结；本窗口建立 ∪ 提取过的记忆；project 小标题
const wsD = mkdtempSync(join(tmpdir(), 'mm-dream-'))
const dbD = new MemoryDb(memoryDbPath(wsD))
const wid = 'win-dream-1'
dbD.insert({ level: 'project', content: '概述', project: 'dsh', subcategory: 'overview', source_session: wid, created_at: 100 })
dbD.insert({ level: 'lesson', content: '坑1', project: 'dsh', source_session: wid, created_at: 300 })
dbD.insert({ level: 'fact', content: '事实1', project: 'dsh', source_session: wid, created_at: 200, keywords: ['事实', '测试'] })
dbD.insert({ level: 'topic', content: '话题内容', title: '话题X', project: 'dsh', source_session: wid, created_at: 150 })
dbD.insert({ level: 'fact', content: '无项目事实', source_session: wid, created_at: 400 })
dbD.insert({ level: 'project', content: '其他项目条目', project: 'femo', source_session: wid, created_at: 50 })
dbD.insert({ level: 'soul', content: 'soul 条目', source_session: wid, created_at: 1 })
dbD.insert({ level: 'user', content: 'user 条目', source_session: wid, created_at: 2 })
dbD.insert({ level: 'rules', content: '项目规则', project: 'dsh', source_session: wid, created_at: 350 })
// 其他窗口建立、本窗口提取过的 → 应纳入；本窗口没提取过的其他窗口记忆 → 不应出现
const otherFact = dbD.insert({ level: 'fact', content: '提取过的事实', project: 'dsh', source_session: 'win-other', created_at: 500 })
const otherTopic = dbD.insert({ level: 'topic', content: '提取过的话题', title: '外来话题', project: 'femo', source_session: 'win-other', created_at: 600 })
dbD.insert({ level: 'fact', content: '没提取过的', project: 'meow-eyes', source_session: 'win-other2', created_at: 700 })
markInjected(wsD, wid, [otherFact.id, otherTopic.id], '.dsh-meow') // 模拟本窗口提取记录（injected）
const rounds = collectDreamRounds(dbD, wid, wsD, '.dsh-meow')
check('dream rounds: 3 (atomic + topic + project-summary)', rounds.length === 3 && rounds[0].kind === 'atomic' && rounds[1].kind === 'topic' && rounds[2].kind === 'project-summary', `got ${JSON.stringify(rounds.map((r) => r.kind))}`)
check('project-summary round lists window projects sorted', JSON.stringify(rounds[2].projects) === JSON.stringify(['dsh', 'femo']), `got ${JSON.stringify(rounds[2].projects)}`)
check('atomic groups: dsh, femo, unlabeled last', rounds[0].groups.map((g) => g.name).join(',') === 'dsh,femo,', `got ${rounds[0].groups.map((g) => g.name).join(',')}`)
const dshGroup = rounds[0].groups.find((g) => g.name === 'dsh')
check('atomic level order project→fact→lesson→rules', dshGroup !== undefined && dshGroup.rows.map((r) => r.level).join(',') === 'project,fact,fact,lesson,rules')
check('atomic time order within level', dshGroup !== undefined && dshGroup.rows.filter((r) => r.level === 'fact').map((r) => r.content).join(',') === '事实1,提取过的事实')
check('atomic excludes topic', rounds[0].groups.every((g) => g.rows.every((r) => r.level !== 'topic')))
check('soul/user/rules included in atomic round', rounds[0].groups.some((g) => g.rows.some((r) => r.level === 'soul')) && rounds[0].groups.some((g) => g.rows.some((r) => r.level === 'user')) && rounds[0].groups.some((g) => g.rows.some((r) => r.level === 'rules')) && rounds[0].groups.some((g) => g.rows.some((r) => r.level === 'rules' && r.project === 'dsh')))
check('seen rows included, unseen other-window rows excluded', rounds[0].groups.some((g) => g.rows.some((r) => r.content === '提取过的事实')) && !rounds.some((rd) => rd.groups.some((g) => g.rows.some((r) => r.content === '没提取过的'))))
check('topic round: only topic, own + seen included', rounds[1].groups.every((g) => g.rows.every((r) => r.level === 'topic')) && rounds[1].groups.some((g) => g.rows.some((r) => r.title === '话题X')) && rounds[1].groups.some((g) => g.rows.some((r) => r.title === '外来话题')))
const dreamMsg0 = buildDreamMessage(dbD, wid, 5000, rounds, 0)
const d0 = dreamMsg0.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
check('dream round0 marker + title', d0.includes('[meow-memory-dream]') && d0.includes('第 1/3 组 - 原子记忆条目'))
check('dream round0 project headings', d0.includes('【project：dsh】') && d0.includes('【project：femo】') && d0.includes('【project：无项目 - 全局信息，或缺少项目标签】'))
check('dream round0 T label + timestamp rule', d0.includes('本窗口记忆封存时间戳：1970-01-01 00:00') && d0.includes('时间戳规则') && d0.includes('「最后更新」') && d0.includes('「上次确认」'))
check('dream round0 judgement + rules', d0.includes('如何判断该更新') && d0.includes('project标签是否准确') && d0.includes('importance') && d0.includes('拆分成多条') && d0.includes('本组整理完成'))
check('dream round0 row full id + absolute timestamps', /\[fact [a-z0-9]{9}-[a-z0-9]{26} 最后更新 \d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/.test(d0))
check('dream round0 rows carry keywords line', d0.includes('关键词: 事实, 测试') && d0.includes('关键词: （无）'))
check('dream round0 excludes topic rows', !d0.includes('话题X') && !d0.includes('外来话题'))
// v0.34.0：两个时间戳分开。updated_at=最后更新（只有内容改写才前进）；
// last_verified_at=上次确认（只由整理收尾写，不碰 updated_at）
const tsFact = dbD.insert({ level: 'fact', content: '时间戳语义测试', project: 'dsh', source_session: wid, created_at: 1200 })
dbD.db.prepare('UPDATE fact SET updated_at = ? WHERE id = ?').run(1000, tsFact.id) // 固定起点便于断言
dbD.update('fact', tsFact.id, { keywords: ['甲', '乙'], importance: 3, project: 'femo' })
check('updated_at unchanged by retrieval-only edits (keywords/importance/project)', dbD.findById(tsFact.id).row.updated_at === 1000)
check('retrieval-only edits still applied', dbD.findById(tsFact.id).row.importance === 3 && dbD.findById(tsFact.id).row.project === 'femo')
dbD.update('fact', tsFact.id, { content: '时间戳语义测试（改）' })
const tsAfterContent = dbD.findById(tsFact.id).row
check('updated_at bumped by content edit', tsAfterContent.updated_at > 1000)
check('content edit does not touch last_verified_at', tsAfterContent.last_verified_at === null)
const tsVerified0 = dbD.stampVerified([{ level: 'fact', id: tsFact.id }], 5000)
const tsAfterVerify = dbD.findById(tsFact.id).row
check('stampVerified writes last_verified_at', tsVerified0 === 1 && tsAfterVerify.last_verified_at === 5000)
check('stampVerified leaves updated_at alone', tsAfterVerify.updated_at === tsAfterContent.updated_at)
dbD.stampVerified([{ level: 'fact', id: tsFact.id }], 4000)
check('stampVerified never moves backwards', dbD.findById(tsFact.id).row.last_verified_at === 5000)
// 状态变更算内容变更（「已完成」列表按它排序）；纯审计字段（editHistory）不算
dbD.update('fact', tsFact.id, { editHistory: 'jot-remember-win-dream-turn(1)' })
check('audit-only edit does not bump updated_at', dbD.findById(tsFact.id).row.updated_at === tsAfterContent.updated_at)
dbD.update('fact', tsFact.id, { status: 'archived' })
check('status change bumps updated_at', dbD.findById(tsFact.id).row.updated_at > tsAfterContent.updated_at)
dbD.update('fact', tsFact.id, { status: 'active' })

// v0.17.0：accessed（memory_read 查阅留痕）进第一轮清单；rules 防 churn 时间过滤
const readFact = dbD.insert({ level: 'fact', content: '查阅过的事实', project: 'dsh', source_session: 'win-other3', created_at: 800 })
markAccessed(wsD, wid, [readFact.id], '.dsh-meow')
const roundsAcc = collectDreamRounds(dbD, wid, wsD, '.dsh-meow')
check('accessed rows included in round1', roundsAcc[0].groups.some((g) => g.rows.some((r) => r.content === '查阅过的事实')))
check('seen set = injected(2)+accessed(1), nothing else tracked', readSeen(wsD, wid, '.dsh-meow').size === 3)
const oldRule = dbD.insert({ level: 'rules', content: '陈年旧规则', project: 'dsh', source_session: wid })
dbD.db.prepare('UPDATE rules SET updated_at = ? WHERE id = ?').run(Date.now() - 3 * 86_400_000, oldRule.id)
dbD.insert({ level: 'rules', content: '新鲜规则', project: 'dsh', source_session: wid })
const roundsFiltered = collectDreamRounds(dbD, wid, wsD, '.dsh-meow') // 默认 rulesReviewDays=2
check('stale rule excluded by default 2d filter', !roundsFiltered[0].groups.some((g) => g.rows.some((r) => r.content === '陈年旧规则')))
check('fresh rule still included', roundsFiltered[0].groups.some((g) => g.rows.some((r) => r.content === '新鲜规则')))
const roundsNoFilter = collectDreamRounds(dbD, wid, wsD, '.dsh-meow', 0)
check('rules filter off with 0', roundsNoFilter[0].groups.some((g) => g.rows.some((r) => r.content === '陈年旧规则')))
// #134：archived/stale 不再进 dream 清单（此前 db.list 不筛状态，死条目全文重读白烧输入 token）
const deadFact = dbD.insert({ level: 'fact', content: '归档死条目甲 独特词', project: 'dsh', source_session: wid, created_at: 900 })
dbD.update('fact', deadFact.id, { status: 'archived' })
const staleTopic = dbD.insert({ level: 'topic', content: '完结话题甲 独特词', title: '完结话题甲', project: 'dsh', source_session: wid, created_at: 950 })
dbD.update('topic', staleTopic.id, { status: 'stale' })
const rounds134 = collectDreamRounds(dbD, wid, wsD, '.dsh-meow')
check('#134 archived/stale excluded from dream rounds', !rounds134.some((rd) => rd.groups.some((g) => g.rows.some((r) => r.id === deadFact.id || r.id === staleTopic.id))))
check('#134 active rows unaffected by status filter', rounds134[0].groups.some((g) => g.rows.some((r) => r.content === '事实1')))
const dreamMsg1 = buildDreamMessage(dbD, wid, 5000, rounds, 1)
const d1 = dreamMsg1.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
check('dream round1 topic title + guide', d1.includes('第 2/3 组 - topic记忆条目') && d1.includes('topic记忆更新指导') && d1.includes('拆分') && d1.includes('本组整理完成'))
check('dream round1 has topic rows, no atomic', d1.includes('话题X') && d1.includes('外来话题') && !d1.includes('事实1'))
// 第 3 轮=项目总结（用户拍板 2026-08-22）：不带条目列表，AI 自己调 memory_project 复查并精简
const dreamMsg2 = buildDreamMessage(dbD, wid, 5000, rounds, 2)
const d2 = dreamMsg2.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
check('dream round2 summary title + projects', d2.includes('第 3/3 组 - 项目总结') && d2.includes('本组涉及的项目：dsh、femo'))
check('dream round2 memory_project flow + rules', d2.includes('请再次使用 memory_project 工具') && d2.includes('长期记忆') && d2.includes('每一条里面只讲一个要点') && d2.includes('已被你的新总结取代') && d2.includes('status=archived') && d2.includes('本组整理完成'))
check('dream round2 has no entry list', !d2.includes('【本组记忆】') && !d2.includes('事实1'))
// #95：每组 prompt 携带组标记（客户端按它分段，三组产出同条可见）
check('#95 group marker in round1 prompt', d1.includes('[meow-dream-group 2/3 topic记忆条目]'), d1.slice(0, 300))
check('#95 group marker in round2 prompt', d2.includes('[meow-dream-group 3/3 项目总结]'))
check('#95 group marker instruction present', d1.includes('第一行必须原样包含组标记') && d2.includes('第一行必须原样包含组标记'))
dbD.close()

// topic 轮默认触发：窗口无任何记忆也发（空 topic 轮提示 AI 回顾建新 topic）
const wsE = mkdtempSync(join(tmpdir(), 'mm-drem-'))
const dbE = new MemoryDb(memoryDbPath(wsE))
const eRounds = collectDreamRounds(dbE, 'win-e', wsE, '.dsh-meow')
check('empty window still gets topic round', eRounds.length === 1 && eRounds[0].kind === 'topic' && eRounds[0].groups.length === 0)
const eMsg = buildDreamMessage(dbE, 'win-e', 5000, eRounds, 0)
const et = eMsg.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
check('empty topic round hints new topic creation', et.includes('第 1/1 组 - topic记忆条目') && et.includes('很可能就是一个新topic'))
dbE.close()

// startWindowDream 抢占 + advanceDream 收尾 + 补收尾 + abortDream（租约链路）
const wsClaim = mkdtempSync(join(tmpdir(), 'mm-claim-'))
const dbClaim = new MemoryDb(memoryDbPath(wsClaim))
dbClaim.touchWindow('win-claim', wsClaim, Date.now())
const agentClaim = { session: { header: { id: 'win-claim', cwd: wsClaim } }, steer: () => {} }
// topic 轮默认触发：无记忆窗口也启动（空 topic 轮让 AI 回顾建新 topic）
check('startWindowDream: no memories still starts (topic round)', startWindowDream({}, agentClaim, wsClaim, '.dsh-meow') === true)
check('lease set while running', dbClaim.getDreamLease('win-claim') !== null)
advanceDream(agentClaim, '.dsh-meow') // 仅 topic 轮 → 收尾
check('advanceDream finishes (only topic round)', dbClaim.getDreamLease('win-claim') === null)
check('advanceDream sets last_dream_time', dbClaim.getWindow('win-claim')?.last_dream_time !== null)
dbClaim.insert({ level: 'fact', content: '待整理的记忆', source_session: 'win-claim' })
const preUpdClaim = dbClaim.list('fact').find((r) => r.content === '待整理的记忆')?.updated_at
check('startWindowDream: ok', startWindowDream({}, agentClaim, wsClaim, '.dsh-meow') === true)
check('startWindowDream: second rejected while running', startWindowDream({}, agentClaim, wsClaim, '.dsh-meow') === false)
check('lease set while running', dbClaim.getDreamLease('win-claim') !== null)
advanceDream(agentClaim, '.dsh-meow') // 原子轮完成 → 推进到 topic 轮
check('advanceDream advances to topic round', dbClaim.getDreamLease('win-claim')?.group_idx === 1)
advanceDream(agentClaim, '.dsh-meow') // topic 轮完成 → 收尾
check('advanceDream finishes after topic round', dbClaim.getDreamLease('win-claim') === null)
check('advanceDream sets last_dream_time', dbClaim.getWindow('win-claim')?.last_dream_time !== null)
{
  // v0.34.0：整理收尾只给本轮复查过的条目盖「上次确认」，绝不动 updated_at（内容时间）
  const reviewedClaim = dbClaim.list('fact').find((r) => r.content === '待整理的记忆')
  check('dream finalize stamps last_verified_at', typeof reviewedClaim?.last_verified_at === 'number' && reviewedClaim.last_verified_at > 0)
  check('dream finalize leaves updated_at untouched', reviewedClaim?.updated_at === preUpdClaim, `before=${preUpdClaim} after=${reviewedClaim?.updated_at}`)
}

// 双版本投递契约（2026-09-10）：第 0 组 followup（另起轮），后续组 steer（连着同轮
// ——dream 多组不分轮，一个任务一个 turn）。有 followup 也必须走 steer 推进。
{
  const wsDual = mkdtempSync(join(tmpdir(), 'mm-dual-'))
  const dbDual = new MemoryDb(memoryDbPath(wsDual))
  dbDual.touchWindow('win-dual', wsDual, Date.now())
  dbDual.insert({ level: 'fact', content: '双模式投递的待整理记忆', source_session: 'win-dual' })
  const fuCalled = []
  const stCalled = []
  const agentDual = {
    session: { header: { id: 'win-dual', cwd: wsDual } },
    followup: (m) => fuCalled.push(m),
    steer: (m) => stCalled.push(m),
  }
  check('startWindowDream uses followup (standalone turn)', startWindowDream({}, agentDual, wsDual, '.dsh-meow') === true && fuCalled.length === 1 && stCalled.length === 0)
  advanceDream(agentDual, '.dsh-meow') // 原子轮完成 → 推进到 topic 轮
  check('advanceDream uses steer (rounds stay in one turn)', fuCalled.length === 1 && stCalled.length === 1 && dbDual.getDreamLease('win-dual')?.group_idx === 1)
  advanceDream(agentDual, '.dsh-meow') // topic 轮完成 → 收尾
  check('advanceDream finishes dual-mode dream (heartbeat stopped too)', dbDual.getDreamLease('win-dual') === null && stCalled.length === 1)
  dbDual.close()
}
check('startWindowDream: ok again after finish', startWindowDream({}, agentClaim, wsClaim, '.dsh-meow') === true)
// 模拟中断：start 后不 advance（如同进程崩溃/重载），租约过期后补收尾恢复
dbClaim.db.prepare('UPDATE windows SET dream_progress_at = ? WHERE session_id = ?').run(Date.now() - 2 * 30 * 60_000, 'win-claim')
const nRecover = recoverInterruptedDream(dbClaim, 'win-claim', wsClaim, '.dsh-meow')
check('recoverInterruptedDream clears lease', dbClaim.getDreamLease('win-claim') === null && dbClaim.getWindow('win-claim')?.last_dream_time !== null && nRecover >= 0)
// abortDream 立即收尾（用户中止）
dbClaim.insert({ level: 'fact', content: '中止用记忆', source_session: 'win-claim' })
dbClaim.touchWindow('win-claim', wsClaim, Date.now())
startWindowDream({}, agentClaim, wsClaim, '.dsh-meow')
abortDream(agentClaim, '.dsh-meow')
check('abortDream finalizes immediately', dbClaim.getDreamLease('win-claim') === null && dbClaim.getWindow('win-claim')?.last_dream_time !== null)
check('abortDream does not stamp last_verified_at (user stopped it)', dbClaim.list('fact').find((r) => r.content === '中止用记忆')?.last_verified_at === null)
dbClaim.close()

// steer 抛错兜底（2026-09-10，dsh 0.1.5 实测事故回归）：0.1.5 起 agent 的 inbox
// 从内存对象改成 session projection，投影未激活时 steer 直接抛
// "cannot read inbox state: its projection registration is not active"；
// dream 调用点在 setInterval 里，未捕获异常会把整个 dsh 进程带走。
// 修复=safeSteer 兜底 + 释放租约 + 返回 false（下个周期自然重试）。
const wsSteerFail = mkdtempSync(join(tmpdir(), 'mm-steer-fail-'))
const dbSteerFail = new MemoryDb(memoryDbPath(wsSteerFail))
dbSteerFail.touchWindow('win-steer-fail', wsSteerFail, Date.now())
dbSteerFail.insert({ level: 'fact', content: 'steer 兜底用例', source_session: 'win-steer-fail' })
const agentThrows = {
  session: { header: { id: 'win-steer-fail', cwd: wsSteerFail } },
  steer: () => {
    throw new Error('agent "win-steer-fail" cannot read inbox state: its projection registration is not active')
  },
}
check('startWindowDream: steer throw → returns false, does not crash', startWindowDream({}, agentThrows, wsSteerFail, '.dsh-meow') === false)
check('startWindowDream: steer throw → lease released for retry', dbSteerFail.getDreamLease('win-steer-fail') === null)
const steeredSteerOk = []
const agentSteerOk = { session: { header: { id: 'win-steer-fail', cwd: wsSteerFail } }, steer: (m) => steeredSteerOk.push(m) }
check(
  'startWindowDream: normal steer still starts after a failed attempt',
  startWindowDream({}, agentSteerOk, wsSteerFail, '.dsh-meow') === true && steeredSteerOk.length === 1,
)
dbSteerFail.close()

// #135 脏时间戳（报告人库里 updated_at 是 'YYYY-MM-DD HH:MM:SS' 文本，来源是旧
// dream_at 合并时 SQLite 的 MAX() 取文本，或外部导入）：
// ① 重开库时规范化成毫秒整数（根因修复，历史脏数据一次性治好）；
// ② 即便规范化漏掉（开库后又被外部改成文本），建消息也不许抛——formatTime 只认
//    number，非法值降级为「—」；
// ③ 以前这里抛 RangeError 后 releaseDream 不执行，租约留在库里，本窗口此后所有
//    /dream 都回「已有任务在进行中」且重启不解。现在必须能正常起、也正常放。
{
  const wsBad = mkdtempSync(join(tmpdir(), 'mm-bad-ts-'))
  const badText = '2026-11-13 14:31:55'
  const badMillis = Date.UTC(2026, 10, 13, 14, 31, 55)
  const dbBad = new MemoryDb(memoryDbPath(wsBad))
  dbBad.touchWindow('win-bad-ts', wsBad, Date.now())
  const recBad = dbBad.insert({ level: 'fact', content: '脏时间戳用例', source_session: 'win-bad-ts' })
  dbBad.db.prepare('UPDATE fact SET updated_at = ? WHERE id = ?').run(badText, recBad.id)
  dbBad.db.prepare('UPDATE windows SET last_dream_time = ? WHERE session_id = ?').run(badText, 'win-bad-ts')
  dbBad.close()

  const dbBad2 = new MemoryDb(memoryDbPath(wsBad)) // 重开 = 升级/规范化入口
  const rep = dbBad2.db.prepare('SELECT updated_at, typeof(updated_at) AS t FROM fact WHERE id = ?').get(recBad.id)
  check('#135: 重开库把文本 updated_at 规范化为毫秒整数', rep.t === 'integer' && rep.updated_at === badMillis, JSON.stringify(rep))
  const repWin = dbBad2.db.prepare("SELECT last_dream_time AS v, typeof(last_dream_time) AS t FROM windows WHERE session_id = 'win-bad-ts'").get()
  check('#135: windows.last_dream_time 同样规范化', repWin.t === 'integer' && repWin.v === badMillis, JSON.stringify(repWin))

  // ② 模拟「开库后才脏」（外部改库）：建消息不许崩，时间显示降级
  dbBad2.db.prepare('UPDATE fact SET updated_at = ? WHERE id = ?').run(badText, recBad.id)
  let badMsg = ''
  let badThrew = false
  try {
    const msg = buildDreamMessage(dbBad2, 'win-bad-ts', Date.now(), collectDreamRounds(dbBad2, 'win-bad-ts', wsBad, '.dsh-meow'), 0)
    badMsg = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
  } catch {
    badThrew = true
  }
  check('#135: 文本时间戳下 buildDreamMessage 不抛（formatTime 降级）', badThrew === false)
  check('#135: 非法时间显示为占位符「—」', badThrew === false && badMsg.includes('—'))

  // ③ 修复前：抛错 + 租约泄漏；现在：正常起、正常放
  const steeredBad = []
  const agentBad = { session: { header: { id: 'win-bad-ts', cwd: wsBad } }, steer: (m) => steeredBad.push(m) }
  check('#135: 规范化后可正常起 dream（不再抛 + 租约不泄漏）', startWindowDream({}, agentBad, wsBad, '.dsh-meow') === true && steeredBad.length === 1)
  check('#135: dream 起后租约存在', getDb(wsBad, '.dsh-meow').getDreamLease('win-bad-ts') !== null)
  abortDream(agentBad, '.dsh-meow')
  check('#135: abort 后租约释放', getDb(wsBad, '.dsh-meow').getDreamLease('win-bad-ts') === null)
  dbBad2.close()
  closeAllDbs()
}

// 跨实例推进（原「孤儿收尾」）：状态在 DB 租约，任何实例的 turn-stopping 都能推进/收尾
const wsOrphan = mkdtempSync(join(tmpdir(), 'mm-orphan-'))
const dbOrphan = new MemoryDb(memoryDbPath(wsOrphan))
dbOrphan.touchWindow('win-orphan', wsOrphan, Date.now())
dbOrphan.insert({ level: 'fact', content: '孤儿窗口的记忆', source_session: 'win-orphan' })
dbOrphan.claimDream('win-orphan', 'residual-fiber', Date.now(), 60_000) // 模拟残留 fiber start 写了租约
advanceDream({ session: { header: { id: 'win-orphan', cwd: wsOrphan } } }, '.dsh-meow') // 原子轮 → topic 轮
advanceDream({ session: { header: { id: 'win-orphan', cwd: wsOrphan } } }, '.dsh-meow') // topic 轮 → 收尾
check('orphan dream finalized by advanceDream', dbOrphan.getDreamLease('win-orphan') === null &&
  dbOrphan.getWindow('win-orphan')?.last_dream_time !== null)
// 多轮推进：原子轮 → topic 轮 → 项目总结轮——advanceDream 逐轮 steer，最后一轮收尾
dbOrphan.insert({ level: 'fact', content: '第二组记忆', source_session: 'win-orphan', project: 'p2' })
dbOrphan.insert({ level: 'topic', content: '孤儿话题内容', title: '孤儿T', source_session: 'win-orphan' })
dbOrphan.touchWindow('win-orphan', wsOrphan, Date.now())
let steeredMsg = null
const agent2 = { session: { header: { id: 'win-orphan', cwd: wsOrphan } }, steer: (m) => { steeredMsg = m } }
startWindowDream({}, agent2, wsOrphan, '.dsh-meow')
check('lease group_idx 0 after start', dbOrphan.getDreamLease('win-orphan')?.group_idx === 0)
advanceDream(agent2, '.dsh-meow')
check('advanceDream advances to topic round + steers', dbOrphan.getDreamLease('win-orphan')?.group_idx === 1 && steeredMsg !== null)
advanceDream(agent2, '.dsh-meow')
const steeredText = steeredMsg !== null && Array.isArray(steeredMsg?.content) ? steeredMsg.content.map((b) => (b.type === 'text' ? b.text : '')).join('') : ''
check('advanceDream advances to project-summary round (p2)', dbOrphan.getDreamLease('win-orphan')?.group_idx === 2 && steeredText.includes('本组涉及的项目：p2'))
advanceDream(agent2, '.dsh-meow')
check('advanceDream finalizes after last round', dbOrphan.getDreamLease('win-orphan') === null)
dbOrphan.close()

// #69：轮次计划 start 快照——整理中新建记忆不再让位置索引漂移（重复 topic / 跳过 atomic）
{
  const wsPlan = mkdtempSync(join(tmpdir(), 'mm-plan-'))
  const dbPlan = new MemoryDb(memoryDbPath(wsPlan))
  dbPlan.touchWindow('win-plan', wsPlan, Date.now())
  dbPlan.insert({ level: 'topic', content: '计划漂移话题', title: '漂移T', source_session: 'win-plan' })
  // start 时 atomic 为空 → 计划 = [topic]
  const steeredPlan = []
  const agentPlan = { session: { header: { id: 'win-plan', cwd: wsPlan } }, steer: (m) => steeredPlan.push(m) }
  check('plan: startWindowDream starts', startWindowDream({}, agentPlan, wsPlan, '.dsh-meow') === true)
  check('plan: rounds snapshot stored at start (#69)', typeof dbPlan.getDreamMeta('dreamplan:win-plan') === 'string' && JSON.parse(dbPlan.getDreamMeta('dreamplan:win-plan')).length === 1)
  // dream 进行中新建 atomic 记忆：旧代码下轮重算会把计划撑长、group_idx 漂移 → 重复 topic
  // （steeredPlan[0] 是 start 时第 0 轮本身——sendMemoryTurn 经 steer 下发）
  dbPlan.insert({ level: 'fact', content: '整理中新建的原子记忆', source_session: 'win-plan' })
  advanceDream(agentPlan, '.dsh-meow')
  check('plan: no index drift — finishes instead of duplicating a round (#69)',
    dbPlan.getDreamLease('win-plan') === null && steeredPlan.length === 1, `steered=${steeredPlan.length}`)
  check('plan: snapshot cleaned on finish (#69)', dbPlan.getDreamMeta('dreamplan:win-plan') === undefined)
  dbPlan.close()
  closeAllDbs() // startWindowDream/advanceDream 内部 getDb 的缓存实例还开着（Windows 文件锁）
  rmSync(wsPlan, { recursive: true, force: true })
}


// ── recall 增强：find_similar / seen 排除 ───────────────────────────────────
const wsR = mkdtempSync(join(tmpdir(), 'mm-recall-'))
const dbR = new MemoryDb(memoryDbPath(wsR))
dbR.insert({ level: 'fact', content: '3081 端口是喵版 dsh 的 web 服务', project: 'dsh', source_session: 'win-a' })
dbR.insert({ level: 'fact', content: '3081 端口运行喵版 dsh web 服务', project: 'dsh', source_session: 'win-b' })
dbR.insert({ level: 'fact', content: '今天天气不错适合散步', project: 'dsh', source_session: 'win-c' })
dbR.insert({ level: 'fact', content: '本窗口自己写的事实', project: 'dsh', source_session: 'win-a' })
const sims = findSimilar('3081 端口是喵版 dsh 的 web 服务', [
  { id: 'b', level: 'fact', title: null, content: '3081 端口运行喵版 dsh web 服务', keywords: [], importance: 1, created_at: Date.now() },
  { id: 'c', level: 'fact', title: null, content: '今天天气不错适合散步', keywords: [], importance: 1, created_at: Date.now() },
], 5)
check('findSimilar ranks duplicate higher', sims.length === 1 && sims[0].id === 'b', `got ${JSON.stringify(sims)}`)
check('findSimilar similarity > 0.5 for near-duplicate', sims[0].similarity > 0.5, `got ${sims[0].similarity}`)

// seen 记录：markSearched 后 readSeen 合并 injected+searched
markSearched(wsR, 'win-a', ['seen-id-1'], '.dsh-meow')
const seenSet = readSeen(wsR, 'win-a', '.dsh-meow')
check('readSeen after markSearched', seenSet.has('seen-id-1'))
check('readSeen empty for other session', readSeen(wsR, 'win-b', '.dsh-meow').size === 0)

// accessed（v0.17.0）：memory_read 查阅留痕——进 dream 清单；压缩释放保留 accessed
markInjected(wsR, 'win-a', ['inj-id-1'], '.dsh-meow')
markAccessed(wsR, 'win-a', ['read-id-1'], '.dsh-meow')
check('readSeen includes accessed', readSeen(wsR, 'win-a', '.dsh-meow').has('read-id-1'))
releaseSeen(wsR, 'win-a', '.dsh-meow')
const released = JSON.parse(readFileSync(join(wsR, '.dsh-meow', 'sessions', 'win-a.json'), 'utf8'))
check('releaseSeen keeps accessed, clears injected/searched',
  released.accessed.includes('read-id-1') && released.injected.length === 0 && released.searched.length === 0 &&
  !readSeen(wsR, 'win-a', '.dsh-meow').has('inj-id-1') && !readSeen(wsR, 'win-a', '.dsh-meow').has('seen-id-1') &&
  readSeen(wsR, 'win-a', '.dsh-meow').has('read-id-1'))
dbR.close()

// ── 会话列表 dream 图标：collectDreamStates 全量判定（dreamed / dreaming 双态） ─
const wsIcon = mkdtempSync(join(tmpdir(), 'mm-icon-'))
const dbIcon = new MemoryDb(memoryDbPath(wsIcon))
dbIcon.touchWindow('s-dreamed', wsIcon, Date.now() - 1000)
dbIcon.finishDream('s-dreamed', Date.now() - 500) // dream 过且之后无活动
dbIcon.touchWindow('s-active', wsIcon, Date.now() - 3000)
dbIcon.finishDream('s-active', Date.now() - 2000)
dbIcon.touchWindow('s-active', wsIcon, Date.now() - 1000) // dream 后有新活动
dbIcon.touchWindow('s-nodream', wsIcon, Date.now()) // 从未 dream
dbIcon.touchWindow('s-dreaming', wsIcon, Date.now() - 4000)
dbIcon.claimDream('s-dreaming', 'owner-test', Date.now() - 3000, 30 * 60_000) // dream 进行中（活跃租约）
// 双版本形状（2026-09-10 修复 P0：sessionPersistence.list() 契约随宿主版本变了）：
// dsh 0.1.2 及以下返回扁平 SessionHeader[]（{id, cwd}）；
// dsh 0.1.3+ 返回 SessionPersistenceSnapshot[]（{header:{id,cwd}, revision,...}）。
// 两种形状都必须能判定——旧版假数据曾把「只认扁平」的错误契约固化进测试。
const iconStatesFlat = collectDreamStates([{ id: 'any', cwd: wsIcon }]) // 旧宿主（0.1.2-）形状
check('dream-states: flat shape (dsh<=0.1.2) dreamed/dreaming split', JSON.stringify(iconStatesFlat) === JSON.stringify({ dreamed: ['s-dreamed'], dreaming: ['s-dreaming'] }), JSON.stringify(iconStatesFlat))
const iconStates = collectDreamStates([{ header: { id: 'any', cwd: wsIcon }, revision: 'r1' }]) // 新宿主（0.1.3+）形状
check('dream-states: snapshot shape (dsh>=0.1.3) dreamed/dreaming split', JSON.stringify(iconStates) === JSON.stringify({ dreamed: ['s-dreamed'], dreaming: ['s-dreaming'] }), JSON.stringify(iconStates))
const wsNoDb = mkdtempSync(join(tmpdir(), 'mm-nodb-'))
const iconStates2 = collectDreamStates([{ header: { id: 'any', cwd: wsNoDb }, revision: 'r1' }])
check('dream-states: workspace without memory db skipped (no db created)', iconStates2.dreamed.length === 0 && iconStates2.dreaming.length === 0 && !existsSync(join(wsNoDb, '.dsh-meow', 'memory.db')))
dbIcon.close()

// ── #139：历史工作区库句柄不常驻（读完即关 + 60s 快照缓存 + 空闲回收）────────────
// 现场：dsh web 长期运行时，启动扫描 / GUI 每 60s 轮询 / dream 扫描都会把每个历史
// 工作区的 memory.db 打开并一直持有 → Windows 上项目文件夹删不掉、挪不动。
{
  // ① 空闲回收：getDb 建常驻句柄，超 TTL 且无活跃 dream 租约 → 关库，目录可改名
  const wsIdle = mkdtempSync(join(tmpdir(), 'mm-idle-db-'))
  const _dbIdle = getDb(wsIdle, '.dsh-meow')
  const beforeIdle = openDbCount()
  check('#139 getDb 建常驻缓存句柄', beforeIdle >= 1)
  const closedIdle = sweepIdleDbs(DB_IDLE_TTL_MS, DREAM_LEASE_MS, Date.now() + DB_IDLE_TTL_MS + 1)
  check('#139 超时且无 dream 租约的库被回收', closedIdle >= 1 && openDbCount() < beforeIdle, `closed=${closedIdle}`)
  let renameOk = true
  try {
    renameSync(join(wsIdle, '.dsh-meow', 'memory.db'), join(wsIdle, '.dsh-meow', 'memory.db.renamed'))
  } catch {
    renameOk = false
  }
  check('#139 回收后库文件句柄已释放（可改名，Windows 同款判据）', renameOk === true)

  // ② 有活跃 dream 租约的库不被回收（心跳/推进要用）
  const wsLease = mkdtempSync(join(tmpdir(), 'mm-idle-lease-'))
  const dbLease = getDb(wsLease, '.dsh-meow')
  dbLease.touchWindow('s-lease', wsLease, Date.now())
  dbLease.claimDream('s-lease', 'idle-test-owner', Date.now(), DREAM_LEASE_MS)
  check('#139 活跃租约能被识别', dbLease.hasActiveDreamLease(DREAM_LEASE_MS) === true)
  const beforeLease = openDbCount()
  sweepIdleDbs(0, DREAM_LEASE_MS)
  check('#139 有活跃 dream 租约的库不被回收', openDbCount() === beforeLease)
  dbLease.releaseDream('s-lease')
  sweepIdleDbs(0, DREAM_LEASE_MS)
  check('#139 租约释放后可回收', openDbCount() < beforeLease)

  // ③ GUI 快照：60s 缓存命中不重开库；失效后立刻读到真状态
  const wsSnap = mkdtempSync(join(tmpdir(), 'mm-snap-'))
  const dbSnap = new MemoryDb(memoryDbPath(wsSnap))
  dbSnap.touchWindow('s-snap', wsSnap, Date.now() - 1000)
  dbSnap.finishDream('s-snap', Date.now() - 500)
  check('#139 快照首次读到 dreamed', collectDreamStates([{ id: 'x', cwd: wsSnap }]).dreamed.includes('s-snap'))
  dbSnap.touchWindow('s-snap', wsSnap, Date.now()) // 有新活动 → 不该再算 dreamed
  check('#139 60 秒内复用快照（不重复开库）', collectDreamStates([{ id: 'x', cwd: wsSnap }]).dreamed.includes('s-snap'))
  invalidateDreamSnapshot(wsSnap)
  check('#139 失效后重读快照（状态即时更新）', collectDreamStates([{ id: 'x', cwd: wsSnap }]).dreamed.length === 0)
  dbSnap.finishDream('s-snap', Date.now()) // 回到 dreamed
  check('#139 再缓存期内仍读旧快照', collectDreamStates([{ id: 'x', cwd: wsSnap }]).dreamed.length === 0)
  const snapBroadcast = new DreamStateBroadcast(undefined, () => wsSnap)
  snapBroadcast.broadcast('s-snap', 'dreamed')
  check('#139 广播状态变化后快照失效（不会被旧快照盖回去）', collectDreamStates([{ id: 'x', cwd: wsSnap }]).dreamed.includes('s-snap'))
  dbSnap.close()

  // ④ dream 扫描：读完即关，不常驻句柄（窗口已 dream 过 = 不需要启动，纯读判定）
  const cfg139 = { enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'Asia/Shanghai', rulesReviewDays: 2 }
  const wsSweep = mkdtempSync(join(tmpdir(), 'mm-sweep-temp-'))
  const dbSweep = new MemoryDb(memoryDbPath(wsSweep))
  dbSweep.touchWindow('s-sweep', wsSweep, Date.now() - 1000)
  dbSweep.finishDream('s-sweep', Date.now() - 500)
  dbSweep.close()
  const beforeSweep = openDbCount()
  dreamSweepOnce({ get: () => undefined }, cfg139, '.dsh-meow', new Map([['s-sweep', wsSweep]]))
  check('#139 dream 扫描读完即关（不常驻句柄）', openDbCount() === beforeSweep)

  // ⑤ 启动窗口索引扫描：同样不常驻句柄
  const wsIdx = mkdtempSync(join(tmpdir(), 'mm-idx-temp-'))
  const dbIdx = new MemoryDb(memoryDbPath(wsIdx))
  dbIdx.touchWindow('s-idx', wsIdx, Date.now())
  dbIdx.close()
  const idxFile = join(mkdtempSync(join(tmpdir(), 'mm-idx-home-')), 'window-index.json')
  writeFileSync(idxFile, JSON.stringify({ 's-idx': wsIdx }), 'utf8')
  const beforeIdx = openDbCount()
  loadWindowIndex('.dsh-meow', idxFile)
  check('#139 启动索引扫描读完即关（不常驻句柄）', openDbCount() === beforeIdx)
}

// ── dream 时区（用户系统是美区时间，抑制时段必须按 Asia/Shanghai 算） ───────
const midnightUtc = new Date('2026-08-15T00:00:00.000Z')
check('hourInTimeZone Shanghai at UTC midnight = 8', hourInTimeZone('Asia/Shanghai', midnightUtc) === 8)
check('hourInTimeZone UTC at UTC midnight = 0', hourInTimeZone('UTC', midnightUtc) === 0)
check('minutesInTimeZone Shanghai at UTC midnight = 480', minutesInTimeZone('Asia/Shanghai', midnightUtc) === 480)
check('minutesInTimeZone Shanghai 09:23 = 563', minutesInTimeZone('Asia/Shanghai', new Date('2026-08-15T01:23:00.000Z')) === 563)

// ── dream 峰时抑制（用户拍板 2026-08-19：空闲≥3h 允许触发；北京时间
//    09:00–12:00 / 14:00–18:00（API 峰谷电价峰时）及各自前 15 分钟不触发） ──
const suppressCfg = {
  enabled: true,
  idleMinutes: 180,
  checkMinutes: 15,
  suppressWindows: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }],
  suppressLeadMinutes: 15,
  timeZone: 'Asia/Shanghai',
}
const sup = (iso) => isDreamSuppressed(suppressCfg, new Date(iso))
check('suppress: 08:44 allowed (before lead)', sup('2026-08-15T00:44:00.000Z') === false)
check('suppress: 08:45 blocked (15min lead)', sup('2026-08-15T00:45:00.000Z') === true)
check('suppress: 09:00 blocked (peak start)', sup('2026-08-15T01:00:00.000Z') === true)
check('suppress: 11:59 blocked (peak end-1min)', sup('2026-08-15T03:59:00.000Z') === true)
check('suppress: 12:00 allowed (peak over)', sup('2026-08-15T04:00:00.000Z') === false)
check('suppress: 13:44 allowed (before lead)', sup('2026-08-15T05:44:00.000Z') === false)
check('suppress: 13:45 blocked (15min lead)', sup('2026-08-15T05:45:00.000Z') === true)
check('suppress: 17:59 blocked (peak end-1min)', sup('2026-08-15T09:59:00.000Z') === true)
check('suppress: 18:00 allowed (peak over)', sup('2026-08-15T10:00:00.000Z') === false)
check('suppress: 00:00 allowed (midnight)', sup('2026-08-15T16:00:00.000Z') === false)
check('suppress: lead 0 disables lead-in', isDreamSuppressed({ ...suppressCfg, suppressLeadMinutes: 0 }, new Date('2026-08-15T00:45:00.000Z')) === false)
check('suppress: invalid window skipped', isDreamSuppressed({ ...suppressCfg, suppressWindows: [{ start: 'xx', end: 'yy' }] }, new Date('2026-08-15T01:00:00.000Z')) === false)

// migrate
const ws2 = mkdtempSync(join(tmpdir(), 'mm-mig-'))
mkdirSync(join(ws2, '.dsh-meow'), { recursive: true })
const legacy = [
  '# PROJECT.md — 项目记忆',
  '',
  '> 说明头',
  '',
  '**用户 GitHub：Phant0Meow，就是 femo 作者本人（meow@example.com）**',
  '作为长期协作伙伴，我应该重事实轻客套，先计划后动手。',
  '',
  '## 重要事实与决定 (fact)',
  '- 3081 已于 2026-08-14 重启（DSH_HOME=dsh-home）',
  '- 另一个事实',
  '',
  '## 纠错与教训 (mistake)',
  '- 被用户纠正：每轮注入没意义',
  '',
  '## 用户原话 (user_said)',
  '- "用户说：femGen 是可视化生成剧本的，重点是画图→生成剧本"',
  '',
  '## 关键细节 (detail)',
  '- dsh 子 agent API：ctx.subagents.start(spawn)',
  '',
  '## 用户偏好 (preference)',
  '- 改 dsh 原文前先备份',
].join('\n')
writeFileSync(join(ws2, '.dsh-meow', 'PROJECT.md'), legacy, 'utf8')
const db2 = new MemoryDb(memoryDbPath(ws2))
const n = migrateLegacy(db2, ws2)
check('migrate count', n === 8, `got ${n}`)
check('migrate renames file', existsSync(join(ws2, '.dsh-meow', 'PROJECT.md.imported')))
check('migrate original gone', !existsSync(join(ws2, '.dsh-meow', 'PROJECT.md')))
check('core ai line → soul', db2.list('soul').length === 1 && db2.list('soul')[0].content.includes('长期协作伙伴'))
check('core user info → user', db2.list('user').some((u) => u.content.includes('Phant0Meow')))
check('preference → user', db2.list('user').some((u) => u.content.includes('先备份')))
check('mistake → lesson corrected', db2.list('lesson').length === 1 && db2.list('lesson')[0].corrected === 1)
check('user_said → project femo', db2.list('project').some((p) => p.project === 'femo' && p.content.includes('femGen')))
check('detail → project dsh', db2.list('project').some((p) => p.project === 'dsh' && p.content.includes('subagents')))
check('plain fact → fact', db2.list('fact').length === 2 && db2.list('fact').some((f) => f.content.includes('3081')))
check('migrate idempotent', migrateLegacy(db2, ws2) === null)

// inject + sessions/ 去重（命中检索按新语义：未锚定只搜全局；这里先锚定 dsh 模拟干活中的会话）
setCurrentProject(ws2, 'test-session-1', 'dsh', '.dsh-meow')
db2.insert({ level: 'fact', content: '3081 端口是喵版 dsh', project: 'dsh', created_at: Date.now() })
db2.insert({ level: 'soul', content: '我是用户的长期协作伙伴。', created_at: Date.now() })
// listProjectNames：四表 project 列并集（只挂 fact 的项目名也出现）
db2.insert({ level: 'fact', content: '猫眼视觉服务', project: 'meow-eyes', created_at: Date.now() })
check('project names union includes fact-only project', db2.listProjectNames().includes('meow-eyes'))
check('project names sorted', JSON.stringify(db2.listProjectNames()) === JSON.stringify(['dsh', 'femo', 'meow-eyes']))
db2.insert({ level: 'fact', content: '全局标记条目', project: '全局', created_at: Date.now() })
check('project names exclude 全局 marker', !db2.listProjectNames().includes('全局'))
db2.insert({ level: 'fact', content: '多项目条目', project: 'meow-fold,meow-smooth', created_at: Date.now() })
check('project names expand multi-value', db2.listProjectNames().includes('meow-fold') && db2.listProjectNames().includes('meow-smooth'))
// 导引 topic 带 project 归属
db2.insert({ level: 'topic', content: '【起因】x【经过】y【结果】z', title: '记忆插件重构', project: 'meow-memory', created_at: Date.now() })
const inj = buildInjection(db2, ws2, 'test-session-1', '3081 现在什么状态？', { hitTopK: 3 }, '.dsh-meow')
check('injection produced', inj !== null)
if (inj) {
  check('injection blocks', inj.text.includes('===== 长期记忆 =====') && inj.text.includes('【关于user】') &&
    inj.text.includes('【记忆导引】'))
  check('injection first line flush-left', inj.text.startsWith('===== 长期记忆 ====='))
  check('injection guide three lines', inj.text.includes('需要时用 memory_search 检索（必须传 query 检索词，不能空查）、memory_read 读取。') &&
    inj.text.includes('当有项目相关任务时，应先用 memory_project 查项目全景（记得带上项目名，不能空参）') &&
    inj.text.includes('用户的所有 project：'))
  check('injection no topic/project title list', !inj.text.includes('- topic:') && !inj.text.includes('- project:'))
  // #115：结束分隔回归 + 边界声明（模型把记忆块与用户消息连读的真机事故）；旧「本轮用户prompt：」尾巴仍不回归
  check('injection ends with boundary (#115)', inj.text.includes('===== 长期记忆结束 =====') && inj.text.includes('非本轮指令') && !inj.text.includes('本轮用户prompt：'))
  check('injection tool name fixed', !inj.text.includes('memory_recall') && inj.text.includes('memory_search'))
  check('sessions file written', readFileSync(join(ws2, '.dsh-meow', 'sessions', 'test-session-1.json'), 'utf8').includes(inj.injectedIds[0]))
}
const inj2 = buildInjection(db2, ws2, 'test-session-1', '3081 又怎么了？', { hitTopK: 3 }, '.dsh-meow')
check('dedup same session', inj2 === null || !inj2.text.includes('3081 端口是喵版 dsh'))
// 命中链路（buildHitInjection）与首轮快照是各自独立的块；v0.39.0 起首轮也跑（见 apply 级用例）
setCurrentProject(ws2, 'test-session-2', 'dsh', '.dsh-meow')
const inj3 = buildHitInjection(db2, ws2, 'test-session-2', '3081 又怎么了？', { hitTopK: 3 }, '.dsh-meow')
check('new session gets hits', inj3 !== null && inj3.text.includes('3081 端口是喵版 dsh'))
// #67：已注入先排除再截断——top-K 被旧命中占满时本轮补位下一名，而不是颗粒无收
{
  const wsH = mkdtempSync(join(tmpdir(), 'mm-hitorder-'))
  const dbH = new MemoryDb(memoryDbPath(wsH))
  dbH.insert({ level: 'fact', content: '喵版端口约定 3080 甲', project: null, created_at: Date.now() })
  dbH.insert({ level: 'fact', content: '喵版端口约定 3081 乙', project: null, created_at: Date.now() })
  const h1 = buildHitInjection(dbH, wsH, 's-hit', '喵版端口是多少', { hitTopK: 1 }, '.dsh-meow')
  check('hit truncation: first round top-1', h1 !== null && h1.injectedIds.length === 1, JSON.stringify(h1))
  const h2 = buildHitInjection(dbH, wsH, 's-hit', '喵版端口是多少', { hitTopK: 1 }, '.dsh-meow')
  check('hit truncation: second round fills next candidate (#67)', h2 !== null && h2.injectedIds.length === 1 && h2.injectedIds[0] !== h1.injectedIds[0], JSON.stringify(h2))
  const h3 = buildHitInjection(dbH, wsH, 's-hit', '喵版端口是多少', { hitTopK: 1 }, '.dsh-meow')
  check('hit truncation: exhausted → null', h3 === null)
  dbH.close()
  rmSync(wsH, { recursive: true, force: true })
}
// ── #140-③：标识符关键词（型号7 / X7）整词命中，短数字「7」仍拦 ─────────────
// 实测背景（2026-12-12）：tokenize('型号7') = ['型号','7']，命中链路把「7」当纯数字
// 滤掉、只剩「型号」，单关键词单 token 过不了准入门槛 → 「型号7」永远命中不了。
// 修法：含 ASCII 字母/数字的关键词整词出现在消息里（左右非字母数字）即强信号放行；
// 1-2 位纯数字与纯中文关键词仍按 #122/#126 的结论处理。
{
  const wsKw = mkdtempSync(join(tmpdir(), 'mm-kw-ident-'))
  const dbKw = new MemoryDb(memoryDbPath(wsKw))
  const insKw = (content, keywords) => dbKw.insert({ level: 'fact', content, keywords, project: null, created_at: 1000 })
  insKw('型号7 的接线方式', ['型号7'])
  insKw('7 号端口的默认值', ['7'])
  insKw('X7 的固件版本', ['X7'])
  insKw('压力测试的结论', ['测试'])
  const hitHasKw = (sid, q, needle) => {
    const inj = buildHitInjection(dbKw, wsKw, sid, q, { hitTopK: 5 }, '.dsh-meow')
    return inj !== null && inj.text.includes(needle)
  }
  check('#140 标识符关键词「型号7」整词命中', hitHasKw('kw1', '型号7 怎么接线', '型号7 的接线'))
  check('#140 纯数字「7」仍被拦（不匹配一切）', !hitHasKw('kw2', '7 号端口怎么配', '7 号端口的默认值'))
  check('#140 短标识符「X7」整词命中', hitHasKw('kw3', 'X7 怎么刷', 'X7 的固件版本'))
  check('#140 边界：X70 不命中 X7（左右须非字母数字）', !hitHasKw('kw4', 'X70 怎么刷', 'X7 的固件版本'))
  check('#140 纯中文关键词不被子串蹭（#126 结论保持）', !hitHasKw('kw5', '压力测试怎么做', '压力测试的结论'))
  dbKw.close()
  closeAllDbs()
  rmSync(wsKw, { recursive: true, force: true })
}
// ── #91：注入=使用。buildHitInjection 后 hit_count/last_accessed_at 要刷新 ──
{
  const wsU = mkdtempSync(join(tmpdir(), 'mm-usage-'))
  const dbU = new MemoryDb(memoryDbPath(wsU))
  const rowU = dbU.insert({ level: 'fact', content: '喵版端口约定 3099 丙', project: null, created_at: Date.now() - 90 * 86_400_000 })
  check('#91 pre: entry never accessed', dbU.findById(rowU.id)?.row.hit_count === 0 && dbU.findById(rowU.id)?.row.last_accessed_at === null)
  const injU = buildHitInjection(dbU, wsU, 's-usage', '喵版端口是多少', { hitTopK: 1 }, '.dsh-meow')
  check('#91 hit injection happened', injU !== null && injU.injectedIds.includes(rowU.id))
  const after = dbU.findById(rowU.id)?.row
  check('#91 injection bumps hit_count and last_accessed_at', after?.hit_count === 1 && typeof after?.last_accessed_at === 'number' && after.last_accessed_at > 0, JSON.stringify({ hc: after?.hit_count, la: after?.last_accessed_at }))
  // 衰减权重换轨（#140，v0.34.0）：内容年龄占 75%、使用年龄占 25%。
  // 被搜到仍加分，但不再"命中即回满 1.0"——老条目没法靠被反复挖出来长期钉在头部。
  // 需要第二个文档压住 raw≥0.85×max 的"超级匹配豁免"——单文档检索永不衰减。
  const { search, recencyWeight, decayWeight } = await import('./lib/index.js')
  const now = Date.now()
  const strong = { id: 'strong', level: 'fact', title: null, content: '端口约定 端口约定 端口约定', keywords: [], importance: 3, created_at: 0, updated_at: now }
  const target = (la, upd = now - 90 * 86_400_000) => ({ id: 't', level: 'fact', title: null, content: '端口约定 备注说明', keywords: [], importance: 1, created_at: 0, updated_at: upd, ...(la === undefined ? {} : { last_accessed_at: la }) })
  const wOf = (la, upd) => search('端口约定', [strong, target(la, upd)], { now, k: 5, explain: true }).find((h) => h.id === 't').explain.recencyWeight
  const wUsed = wOf(now - 3_600_000) // 90 天前写的，1 小时前刚被用过
  const wNever = wOf(undefined) // 从未被用 → 使用年龄回退内容年龄
  const wOld = wOf(now - 90 * 86_400_000) // 90 天前用过一次
  const wFreshContentUsed = wOf(now - 3_600_000, now - 3 * 86_400_000) // 3 天前写的、刚被用过
  check('#140 decay = 内容年龄(75%) + 使用年龄(25%)：老内容+刚用过 = 0.3625', Math.abs(decayWeight(now, now - 90 * 86_400_000, now - 3_600_000) - 0.3625) < 1e-9, String(wUsed))
  check('#140 explain 显示四舍五入 3 位（0.3625 → 0.363）', wUsed === 0.363, String(wUsed))
  check('#140 never-used falls back to content age (90d → 0.15)', Math.abs(wNever - 0.15) < 1e-9 && wNever < 1, String(wNever))
  check('#140 使用年龄与内容年龄一样旧时无加成 (90d → 0.15)', Math.abs(wOld - 0.15) < 1e-9, String(wOld))
  check('#140 命中不再回满：老内容即使刚被用也远低于 1', wUsed < 0.5, String(wUsed))
  check('#140 使用加成有上限 (≤ 25%)', wUsed - wNever <= 0.25 + 1e-9, String(wUsed - wNever))
  check('#140 新内容+刚用过 = 0.75×0.8+0.25×1 = 0.85', Math.abs(wFreshContentUsed - 0.85) < 1e-9, String(wFreshContentUsed))
  check('#91 recencyWeight tier sanity', recencyWeight(90 * 86_400_000) === 0.15)
  dbU.close()
  rmSync(wsU, { recursive: true, force: true })
}
// #56：会话 id 含冒号（Windows 非法文件名字符）→ 文件名百分号编码，seen 读写不再 ENOENT
{
  const wsC = mkdtempSync(join(tmpdir(), 'mm-colon-'))
  const colonSid = 'lark-link:dm:8ab:0'
  const colonFile = sessionsFile(wsC, colonSid, '.dsh-meow')
  const colonBase = colonFile.split(/[\\/]/).pop()
  check('sessionsFile: colon id sanitized (#56)', !colonBase.includes(':') && colonBase.includes('%3A'), colonFile)
  markInjected(wsC, colonSid, ['cid-1'], '.dsh-meow')
  check('seen file colon id roundtrip (#56)', readInjected(wsC, colonSid, '.dsh-meow').includes('cid-1'))
  rmSync(wsC, { recursive: true, force: true })
}
// reflect 消息（独立库：topic 归 dream，反思不含 topic 规则）
const ws3 = mkdtempSync(join(tmpdir(), 'mm-reflect-'))
const db3 = new MemoryDb(memoryDbPath(ws3))
db3.insert({ level: 'topic', content: '【起因】重构记忆插件【经过】设计讨论【结果】未定', title: 'meow-memory 重构', goal: '让记忆插件 v2 上线' })
const msg = buildReflectMessage(ws3, '我们讨论一下猫眼插件的模型部署', '.dsh-meow')
const txt = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
check('reflect message sections', txt.includes('记忆反思任务') && txt.includes('【一】') && txt.includes('【二】') && txt.includes('【三】'))
check('reflect update rules', txt.includes('信息已经过时') && txt.includes('标 stale') && txt.includes('关键词不准'))
check('reflect project list + new project check', txt.includes('已有的 project') && txt.includes('请添加新 project 的记忆'))
check('reflect keywords 8-13 + guidance', txt.includes('8-13') && txt.includes('反向思考') && txt.includes('level和标签'))
check('reflect no topic rules (topic moved to dream)', !txt.includes('目标句') && !txt.includes('相关话题底稿') && !txt.includes('宽泛名'))

// 空库 → 注入 null
const ws4 = mkdtempSync(join(tmpdir(), 'mm-empty-'))
const db4 = new MemoryDb(memoryDbPath(ws4))
check('no memory → null', buildInjection(db4, ws4, 'x', 'hi') === null)

// ── profileMax：首轮画像条数上限（soul+user 合并 importance→updated_at→created_at 降序
//    截 top N；rules 区不受影响；被截条目不记 injected；重注入同策略）──
{
  const wsP = mkdtempSync(join(tmpdir(), 'mm-profilemax-'))
  const dbP = new MemoryDb(memoryDbPath(wsP))
  dbP.insert({ level: 'rules', content: '全局准则（imp2）', project: '全局', importance: 2, created_at: 1000, updated_at: 1000 })
  const u3 = dbP.insert({ level: 'user', content: 'U-imp3', importance: 3, created_at: 2000, updated_at: 2000 })
  dbP.insert({ level: 'user', content: 'U-imp2-new', importance: 2, created_at: 4000, updated_at: 4000 })
  dbP.insert({ level: 'user', content: 'U-imp2-old', importance: 2, created_at: 3000, updated_at: 3000 })
  dbP.insert({ level: 'user', content: 'U-imp1', importance: 1, created_at: 5000, updated_at: 5000 })
  const s4 = dbP.insert({ level: 'soul', content: 'S-imp4', importance: 4, created_at: 6000, updated_at: 6000 })
  const s3 = dbP.insert({ level: 'soul', content: 'S-imp3-new', importance: 3, created_at: 7000, updated_at: 7000 })
  // 合并排序：S-imp4 → U-imp3 → S-imp3-new → U-imp2-new → U-imp2-old → U-imp1
  const cap3 = buildInjection(dbP, wsP, 's-pm', 'hi', { profileMax: 3 }, '.dsh-meow')
  check('profileMax: capped injection produced', cap3 !== null)
  if (cap3) {
    check('profileMax: keeps top-3 by importance', cap3.text.includes('S-imp4') && cap3.text.includes('U-imp3') && cap3.text.includes('S-imp3-new'))
    check('profileMax: trims the rest', !cap3.text.includes('U-imp2-new') && !cap3.text.includes('U-imp2-old') && !cap3.text.includes('U-imp1'))
    check('profileMax: rules section unaffected', cap3.text.includes('全局准则（imp2）'))
    check('profileMax: injectedIds = survivors + rules only', cap3.injectedIds.length === 4 && cap3.injectedIds.includes(s4.id) && cap3.injectedIds.includes(u3.id) && cap3.injectedIds.includes(s3.id) && !cap3.injectedIds.includes(dbP.list('user').find((r) => r.content === 'U-imp2-new')?.id ?? ''))
  }
  // 同重要性 updated_at 新→旧：cap=4 时第 4 名是 U-imp2-new（比 U-imp2-old 新），U-imp2-old 被截
  const cap4 = buildInjection(dbP, wsP, 's-pm4', 'hi', { profileMax: 4 }, '.dsh-meow')
  check('profileMax: tie broken by updated_at desc', cap4 !== null && cap4.text.includes('U-imp2-new') && !cap4.text.includes('U-imp2-old') && !cap4.text.includes('U-imp1'))
  // 默认（不传 opts → profileMax=0）= 全量：六条画像 + 准则全在
  const full = buildInjection(dbP, wsP, 's-pmfull', 'hi', {}, '.dsh-meow')
  check('profileMax: default (0) injects all', full !== null && full.text.includes('U-imp1') && full.text.includes('S-imp4'))
  // 重注入共用 buildInjectionBody：同策略
  const reinj = buildReinjection(dbP, wsP, 's-pmr', [], { profileMax: 3 }, '.dsh-meow')
  check('profileMax: reinjection shares the cap', reinj !== null && reinj.text.includes('S-imp4') && !reinj.text.includes('U-imp1'))
  dbP.close()
  rmSync(wsP, { recursive: true, force: true })
}

// ── editHistory_infoFrom（建议三）：编辑史/出处审计列 ──
{
  const wsE = mkdtempSync(join(tmpdir(), 'mm-edithist-'))
  const dbE = new MemoryDb(memoryDbPath(wsE))
  const modE = await import('./lib/index.js')
  const registered = []
  modE.registerMemoryTools((t) => registered.push(t), '.dsh-meow')
  const byNameE = Object.fromEntries(registered.map((t) => [t.name, t]))
  const sid = 'session-abcdef12-3333-4444-5555-666666666666'
  const events = []
  const pushTurn = (...texts) => {
    events.push({ type: 'turn/start' })
    for (const t of texts) events.push({ type: 'user/message', data: { content: [{ type: 'text', text: t }] } })
  }
  const execE = () => ({ agent: { session: { header: { id: sid, cwd: wsE }, events } } })
  const remember = async (content) => byNameE.memory_remember.execute({ content, project: 'p', keywords: ['k'], importance: 2 }, execE())

  // 第 1 轮随手新建
  pushTurn('你好，记一下：部署端口 3081')
  const r1 = await remember('部署端口是 3081')
  check('editHistory: jot create turn(1)', dbE.findById(r1.id).row.editHistory_infoFrom === 'jot-remember-abcdef12-turn(1)', dbE.findById(r1.id).row.editHistory_infoFrom)

  // 第 2 轮随手新建另一条
  pushTurn('再来一条')
  const r2 = await remember('猫猫的测试机是 iPhone 12')
  check('editHistory: jot create turn(2)', dbE.findById(r2.id).row.editHistory_infoFrom === 'jot-remember-abcdef12-turn(2)', dbE.findById(r2.id).row.editHistory_infoFrom)

  // 第 3 轮合并（同内容重写）→ 历史两事件
  pushTurn('补充说明')
  const r3 = await remember('部署端口是 3081')
  check('editHistory: remember merge appends', r3.merged === true && dbE.findById(r1.id).row.editHistory_infoFrom === 'jot-remember-abcdef12-turn(1); jot-remember-abcdef12-turn(3)', dbE.findById(r1.id).row.editHistory_infoFrom)

  // 第 4 轮反思新建（无前序 reflect 标记 → 素材起点 1）
  pushTurn('[meow-memory-reflect] 反思任务')
  const r4 = await remember('用户偏好简短回复')
  check('editHistory: reflect create without prev marker', dbE.findById(r4.id).row.editHistory_infoFrom === 'reflect-remember-abcdef12-turnRange(1,4)', dbE.findById(r4.id).row.editHistory_infoFrom)

  // 第 6 轮 dream 归档（无前序 dream 标记 → 素材起点 1；轮 5 为正常轮）
  pushTurn('正常对话')
  pushTurn('[meow-memory-dream] 整理任务')
  const r5 = await byNameE.memory_update.execute({ id: r2.id, status: 'archived' }, execE())
  check('editHistory: dream archive turnRange', r5.ok === true && dbE.findById(r2.id).row.editHistory_infoFrom === 'jot-remember-abcdef12-turn(2); dream-archive-abcdef12-turnRange(1,6)', dbE.findById(r2.id).row.editHistory_infoFrom)

  // 第 7 轮 update 字段 patch → jot-update
  pushTurn('再改一下')
  const r6 = await byNameE.memory_update.execute({ id: r4.id, importance: 3 }, execE())
  check('editHistory: jot update appends', dbE.findById(r4.id).row.editHistory_infoFrom === 'reflect-remember-abcdef12-turnRange(1,4); jot-update-abcdef12-turn(7)', dbE.findById(r4.id).row.editHistory_infoFrom)

  // cap：对 r1 追加到第 12 事件 → 保留出生事件 + 最近 9 条
  for (let i = 8; i <= 18; i++) {
    pushTurn(`批量微调 ${i}`)
    await byNameE.memory_update.execute({ id: r1.id, importance: 3 }, execE())
  }
  const hist1 = dbE.findById(r1.id).row.editHistory_infoFrom
  check('editHistory: cap keeps first + last 9', hist1.startsWith('jot-remember-abcdef12-turn(1); ') && hist1.endsWith('jot-update-abcdef12-turn(18)') && hist1.split('; ').length === 10, hist1)

  // 无会话 id → 不追加、写入成功
  const rN = await byNameE.memory_remember.execute({ content: '无坐标条目', project: 'p', keywords: ['k'], importance: 1 }, { agent: { session: { header: { cwd: wsE } } } })
  check('editHistory: no session → null + write ok', rN.ok === true && dbE.findById(rN.id).row.editHistory_infoFrom === null)

  // memory_read 返回字段
  const read = await byNameE.memory_read.execute({ id: r1.id }, execE())
  check('editHistory: memory_read returns field', typeof read.editHistory_infoFrom === 'string' && read.editHistory_infoFrom.startsWith('jot-remember-abcdef12-turn(1); '), read.editHistory_infoFrom)

  // 宿主形态差异：rc.2 桌面版暴露 ownEvents() 而非 events 数组（2026-11-16 实测教训——
  // 直连 .events 拿到空，两次不同轮次都记成 turn(1)）
  const ownEventsSid = 'session-ownevents1-2222-3333-4444-555555555555'
  const ownEventsArr = []
  const pushOwnTurn = (...texts) => {
    ownEventsArr.push({ type: 'turn/start' })
    for (const t of texts) ownEventsArr.push({ type: 'user/message', data: { content: [{ type: 'text', text: t }] } })
  }
  pushOwnTurn('第一轮')
  pushOwnTurn('第二轮')
  const execOwn = () => ({ agent: { session: { header: { id: ownEventsSid, cwd: wsE }, ownEvents: () => ownEventsArr } } })
  const rOwn = await byNameE.memory_remember.execute({ content: '宿主形态差异条目 own-events-tag', project: 'p', keywords: ['k'], importance: 2 }, execOwn())
  check('editHistory: ownEvents() host shape counts turns', dbE.findById(rOwn.id).row.editHistory_infoFrom === 'jot-remember-ownevent-turn(2)', dbE.findById(rOwn.id).row.editHistory_infoFrom)
  // 事件流完全不可读 → 不追加、写入成功（宁可没数据不可错数）
  const rNoEv = await byNameE.memory_remember.execute({ content: '不可读形态条目 no-events-tag', project: 'p', keywords: ['k'], importance: 2 }, { agent: { session: { header: { id: 'session-noevents01-2222-3333-4444-555555555555', cwd: wsE } } } })
  check('editHistory: unreadable events → no event, write ok', rNoEv.ok === true && dbE.findById(rNoEv.id).row.editHistory_infoFrom === null)

  dbE.close()
  closeAllDbs()
  rmSync(wsE, { recursive: true, force: true })
}

// ═══════════════════════ 部分 2：apply 级 ═══════════════════════

function makeCtx(subagents) {
  const tools = []
  const handlers = {}
  const effects = []
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: console.error },
    tools: { register: (t) => tools.push(t) },
    on: (name, fn) => { handlers[name] = fn },
    effect: (fn) => { effects.push(fn); return () => {} },
    subagents: subagents ?? { start: () => { throw new Error('subagents not expected in tests') } },
  }
  return { ctx, tools, handlers, effects }
}

const { ctx, tools, handlers } = makeCtx()
await applyGateOff(ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
check('eight tools registered', tools.length === 8 && ['memory_remember', 'memory_search', 'memory_find_similar', 'memory_read', 'memory_update', 'memory_dream', 'memory_project', 'memory_home']
  .every((name) => tools.some((t) => t.name === name)), `got ${tools.map((t) => t.name).join(',')}`)

// #141：工具名撞车不许掀翻整个插件。
// 报告人现场：宿主全局工具层同名即抛（dsh-tools NamedEntries），此前一个 register
// 抛错就整段 apply 中断 → plugin.failed → 注入/检索/反思/dream 全停摆。撞名来源多为
// 别的插件占了同名全局工具，或本插件被 profile 装了多份；插件侧只做降级 + 记清楚是谁。
{
  const warns141 = []
  const registered141 = []
  const ctx141 = {
    logger: { info: () => {}, warn: (m) => warns141.push(String(m)), error: (m) => warns141.push(String(m)) },
    tools: {
      register: (t) => {
        if (t.name === 'memory_search') {
          throw new Error('tool "memory_search" is already registered (for a per-agent variant, register through that agent\'s `agent.ctx` instead)')
        }
        registered141.push(t.name)
      },
    },
    on: () => {},
    effect: () => () => {},
    subagents: { start: () => { throw new Error('subagents not expected in tests') } },
  }
  let threw141 = false
  try {
    await applyGateOff(ctx141, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
  } catch {
    threw141 = true
  }
  check('#141 单个工具撞名不再让 apply 抛错（不再 plugin.failed 全停摆）', threw141 === false)
  check('#141 其余工具照常注册', registered141.includes('memory_remember') && registered141.includes('memory_dream') && registered141.includes('memory_project') && !registered141.includes('memory_search'), registered141.join(','))
  check('#141 撞名日志点名是哪个工具', warns141.some((m) => m.includes('memory_search')), warns141.join(' | ').slice(0, 200))
}

// memory_home 工具：查询 / 非法 target 防误切 / 合法切换（走 switchHomeDir 真链路）
// DSH_HOME 整块隔离（#70 起切换会写 $DSH_HOME/storages 指针，不许污染真实宿主目录）
{
  const home = tools.find((t) => t.name === 'memory_home')
  const saved = activeHomeDir()
  const tmpH = mkdtempSync(join(tmpdir(), 'meow-home-tool-'))
  const savedReal = activeHomeDir()
  const savedDshHome = process.env.DSH_HOME
  // 本块断言「无 env/配置时回落链读指针/平台默认」——文件顶部的信任门隔离 env
  //（MEOW_MEMORY_HOME）在这块内必须缺席，块末装回（#64 测试隔离）。
  const savedMmEnvHome = process.env.MEOW_MEMORY_HOME
  delete process.env.MEOW_MEMORY_HOME
  process.env.DSH_HOME = join(tmpH, 'dsh-home')
  mkdirSync(process.env.DSH_HOME, { recursive: true })

  const r1 = await home.execute({})
  check('memory_home: 查询模式返回当前目录与预设', String(r1.note).includes('当前全局数据目录') && String(r1.note).includes('dsh-storage'))

  setActiveHomeDir(join(tmpH, 'from'))
  const r2 = await home.execute({ target: 'not-a-legal-target' })
  check('memory_home: 非法 target 防误切', String(r2.note).includes('无法识别') && activeHomeDir() === join(tmpH, 'from'))

  mkdirSync(join(tmpH, 'from2'))
  writeFileSync(join(tmpH, 'from2', 'seed.txt'), 'x')
  setActiveHomeDir(join(tmpH, 'from2'))
  const r3 = await home.execute({ target: join(tmpH, 'to-home') })
  check('memory_home: 合法切换生效且留标记', String(r3.note).includes('已切换为') && existsSync(join(tmpH, 'to-home', 'home-dir.json')) && activeHomeDir() === join(tmpH, 'to-home'))

  const r4 = await home.execute({ target: 'dsh-storage' })
  check('memory_home: 预设标记解析并切换', typeof r4.note === 'string' && r4.note.length > 0)

  // #70：切换持久化——稳定位置指针写盘；无 env/配置时启动回落链读到它
  setActiveHomeDir(join(tmpH, 'from3'))
  mkdirSync(join(tmpH, 'from3'), { recursive: true })
  writeFileSync(join(tmpH, 'from3', 'seed.txt'), 'x')
  const r5 = await home.execute({ target: join(tmpH, 'persist-home') })
  const pointerPath = join(tmpH, 'dsh-home', 'storages', 'meow-memory-home.json')
  check('memory_home: 切换写稳定位置指针 (#70)', existsSync(pointerPath), r5.note)
  check('memory_home: 指针指向新目录', JSON.parse(readFileSync(pointerPath, 'utf8')).homeDir === join(tmpH, 'persist-home'))
  check('resolveHomeDir 回落链读到指针（env 缺省时）', resolveHomeDir(undefined) === join(tmpH, 'persist-home'))
  rmSync(join(tmpH, 'persist-home'), { recursive: true, force: true })
  check('指针目标已删 → 静默回平台默认', resolveHomeDir(undefined) === DEFAULT_HOME_DIR)

  if (savedDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedDshHome
  if (savedMmEnvHome === undefined) delete process.env.MEOW_MEMORY_HOME
  else process.env.MEOW_MEMORY_HOME = savedMmEnvHome // 信任门隔离值装回（#64）
  setActiveHomeDir(savedReal)
  rmSync(tmpH, { recursive: true, force: true })
}

// memory_dream 工具入口：子代理会话拒绝（与 /dream 命令守卫同语义——fork 播种母
// 会话 turn，工具 schema 对子代理可见，误调在此拦下，不进 windows 表不留痕迹）。
// 底层 startWindowDream 的手动豁免不受影响（见上方"manual startWindowDream"用例）。
{
  const wsT = mkdtempSync(join(tmpdir(), 'mm-dream-tool-'))
  const dbT = getDb(wsT, '.dsh-meow')
  const dreamToolT = tools.find((t) => t.name === 'memory_dream')
  const subExec = { agent: { session: { header: { cwd: wsT, id: 'win-subagent-tool', origin: 'subagent' } } } }
  const rSubTool = await dreamToolT.execute({}, subExec)
  check('memory_dream tool rejects subagent session', rSubTool.ok === false && rSubTool.note.includes('子代理'), JSON.stringify(rSubTool))
  check('memory_dream tool reject leaves no window/lease', dbT.getWindow('win-subagent-tool') === undefined && dbT.getDreamLease('win-subagent-tool') === null)
  const mainExec = { agent: { session: { header: { cwd: wsT, id: 'win-main-tool' } }, steer: () => {} } }
  const rMainTool = await dreamToolT.execute({}, mainExec)
  check('memory_dream tool allows main window (dream starts, topic round)', rMainTool.ok === true && dbT.getDreamLease('win-main-tool') !== null, JSON.stringify(rMainTool))
  dbT.finishDream('win-main-tool', Date.now()) // 清理：收尾不留悬挂租约
  dbT.close()
  rmSync(wsT, { recursive: true, force: true })
}

// 返回结果引导语：search 的 note 与 read 的渲染文本都提示可去聊天记录搜更多细节
const searchTool = tools.find((t) => t.name === 'memory_search')
const execCtx = { agent: { session: { header: { cwd: ws, id: 't-search' } } } }
const searchResult = await searchTool.execute({ query: '随便' }, execCtx)
check('search note hints chat log', searchResult.note.includes('如果你确实需要更多细节，可以直接去聊天记录里搜索相关关键词'))
check('search hits carry real updated_at', searchResult.hits.every((h) => h.updated_at > 0))
// search project/status 逗号多选（OR 语义）
db.insert({ level: 'fact', content: '多选测试甲 独特内容', project: 'dsh', created_at: Date.now() })
db.insert({ level: 'fact', content: '多选测试乙 独特内容', project: 'femo', created_at: Date.now() })
const archivedRow = db.insert({ level: 'fact', content: '多选测试丙 已归档 独特内容', project: 'dsh', created_at: Date.now() })
db.update('fact', archivedRow.id, { status: 'archived' })
const sMulti = await searchTool.execute({ query: '多选测试', project: 'dsh,femo' }, execCtx)
check('search project multi-select OR', sMulti.hits.some((h) => h.project === 'dsh') && sMulti.hits.some((h) => h.project === 'femo'))
const sSingle = await searchTool.execute({ query: '多选测试', project: 'dsh' }, execCtx)
check('search project single filter', sSingle.hits.every((h) => h.project === 'dsh' || h.project === '全局' || h.project === null || h.project === ''))
const sStatus = await searchTool.execute({ query: '多选测试', status: 'archived,stale' }, execCtx)
check('search status multi-select no throw', Array.isArray(sStatus.hits))
check('search status multi-select finds archived', sStatus.hits.some((h) => h.id === archivedRow.id))
// #68：'all' = 不过滤——archived 也可见（listSearchable 只出 active+todo-stale，archived 曾在 db 层被漏掉）
const sAll = await searchTool.execute({ query: '多选测试', status: 'all' }, execCtx)
check('search status=all sees archived (#68)', sAll.hits.some((h) => h.id === archivedRow.id))
const sArch = await searchTool.execute({ query: '多选测试', status: 'archived' }, execCtx)
check('search status=archived single filter (#68)', sArch.hits.length >= 1 && sArch.hits.some((h) => h.id === archivedRow.id) && sArch.hits.every((h) => h.id === archivedRow.id))

// #51：可解释检索——explain=true 时每条命中带分项得分；默认不带
{
  const wsE = mkdtempSync(join(tmpdir(), 'mm-explain-'))
  const dbE = getDb(wsE, '.dsh-meow')
  dbE.insert({ level: 'fact', content: '解释检索测试 独特词源', project: 'dsh', created_at: Date.now() })
  const execE = { agent: { session: { header: { cwd: wsE, id: 't-explain' } } } }
  const withE = await searchTool.execute({ query: '解释检索测试', explain: true }, execE)
  const hitE = withE.hits[0]
  check('search explain=true carries breakdown (#51)', hitE !== undefined && hitE.explain !== undefined &&
    typeof hitE.explain.bm25 === 'number' && hitE.explain.bm25 > 0 &&
    hitE.explain.status === 'active' && hitE.explain.recencyWeight > 0, JSON.stringify(hitE))
  check('search explain breakdown: score ≈ bm25 × recencyWeight (#51)',
    Math.abs(hitE.explain.bm25 * hitE.explain.recencyWeight - hitE.score) < 0.02,
    JSON.stringify({ bm25: hitE.explain.bm25, rw: hitE.explain.recencyWeight, score: hitE.score }))
  const noE = await searchTool.execute({ query: '解释检索测试' }, execE)
  check('search default: no explain field (#51)', noE.hits[0] !== undefined && noE.hits[0].explain === undefined)
  // #79：render 文本必须消费 explain——宿主把 render 产物作为工具结果 content 喂给
  // 模型,只进结构化字段=模型不可见（0.31.1 的缺陷）。
  const renderedE = searchTool.output.render({}, withE).map((p) => p.text).join('\n')
  check('search render text carries explain breakdown (#79)',
    renderedE.includes('bm25=') && renderedE.includes(`importance=${String(hitE.explain.importance)}`) &&
    renderedE.includes(`status=${hitE.explain.status}`), renderedE.split('\n').slice(-2).join(' | '))
  const renderedNo = searchTool.output.render({}, noE).map((p) => p.text).join('\n')
  check('search render text: explain 关时不追加 (#79)', !renderedNo.includes('bm25='))
  // #79 顺带：零命中 + 未显式传 level → note 给 soul/user 排查指引；显式传 level 不给。
  const zeroImplicit = await searchTool.execute({ query: '零命中探针词xyzq' }, execE)
  check('search zero-hit note hints soul/user scope (#79)', zeroImplicit.hits.length === 0 && zeroImplicit.note.includes('soul') && zeroImplicit.note.includes('level'))
  const zeroExplicit = await searchTool.execute({ query: '零命中探针词xyzq', level: 'fact' }, execE)
  check('search zero-hit note: explicit level keeps base note (#79)', zeroExplicit.hits.length === 0 && !zeroExplicit.note.includes('soul'))
  dbE.close()
  rmSync(wsE, { recursive: true, force: true })
}
const searchRender = searchTool.output.render({}, { note: '', hits: [{ level: 'fact', id: '0msum4ifx-bf3a-0000000000000000000000', project: 'dsh', content: 'x', keywords: ['dream', '机制'], updated_at: Date.now() - 2 * 86_400_000 }] })
check('search shows keywords + relative time, no content', searchRender.some((b) => b.text.includes('[dsh : fact]') && b.text.includes('关于：dream, 机制') && b.text.includes('2 天前') && !b.text.includes('记忆时间戳')))

// search 5+5 分段（用户拍板 2026-08-19）：前 5 条无脑取（不排除已见/本 session 建立的），
// 第 6 名起绕开已见（injected+searched）补齐。分数相同时排名稳定=插入序。
const wsSplit = mkdtempSync(join(tmpdir(), 'mm-split-'))
const dbSplit = new MemoryDb(memoryDbPath(wsSplit))
for (let i = 1; i <= 12; i++) {
  dbSplit.insert({ level: 'fact', content: `分段检索测试 内容${i} 特异性词${i}`, project: 'dsh', source_session: i === 5 || i === 12 ? 's-split' : 'win-other' })
}
const splitRows = dbSplit.list('fact')
const sid = (n) => splitRows[n - 1].id // 排名 = 插入序（BM25 分数相同）
markInjected(wsSplit, 's-split', [sid(1), sid(2)], '.dsh-meow')
markSearched(wsSplit, 's-split', [sid(6), sid(7)], '.dsh-meow')
const splitCtx = { agent: { session: { header: { cwd: wsSplit, id: 's-split' } } } }
const sp = await searchTool.execute({ query: '分段检索测试', project: 'dsh', k: 10 }, splitCtx)
const spIds = new Set(sp.hits.map((h) => h.id))
check('search 5+5: default k=10 returns 10 hits', sp.hits.length === 10, `got ${sp.hits.length}`)
check('search top5 blind includes seen (injected) entries', spIds.has(sid(1)) && spIds.has(sid(2)))
check('search rank6+ skips seen entries (6,7 excluded)', !spIds.has(sid(6)) && !spIds.has(sid(7)))
check('search blind includes this-session memory', spIds.has(sid(5)))
check('search fresh includes this-session unseen memory', spIds.has(sid(12)))
check('search 5+5 exact result set', JSON.stringify([...spIds].sort()) === JSON.stringify([1, 2, 3, 4, 5, 8, 9, 10, 11, 12].map(sid).sort()))
const spSeen = readSeen(wsSplit, 's-split', '.dsh-meow')
check('search marks all returned ids as searched', [...spIds].every((id) => spSeen.has(id)))
// 未标记（project null）条目：能检索且输出 project=''（不触发输出校验失败）
dbSplit.insert({ level: 'fact', content: '分段检索测试 未标记条目 特异性词u', project: null, source_session: 'win-other' })
const spNull = await searchTool.execute({ query: '未标记条目', project: 'dsh' }, splitCtx)
check('search unmarked row returns project=""', spNull.hits.length >= 1 && spNull.hits[0].project === '')
// k<5：全盲取（无 fresh 段）
const sp3 = await searchTool.execute({ query: '分段检索测试', project: 'dsh', k: 3 }, splitCtx)
check('search k=3: blind only', sp3.hits.length === 3 && sp3.hits.some((h) => h.id === sid(1)))
check('search description mentions 5+5 rule', searchTool.description.includes('前 5 条按相关度无脑取') && searchTool.description.includes('绕开已注入/已检索'))
dbSplit.close()
const readTool = tools.find((t) => t.name === 'memory_read')
const readNotFound = readTool.output.render({}, { found: false })
check('read not-found hints chat log', readNotFound[0].text.includes('聊天记录里搜索相关关键词'))
const readFound = readTool.output.render({}, { found: true, level: 'fact', title: 't', content: 'c', status: 'active' })
check('read found hints chat log', readFound[0].text.includes('聊天记录里搜索相关关键词'))

// memory_update 支持 keywords 手动修正（AI 主动提取/纠偏）
const updateTool = tools.find((t) => t.name === 'memory_update')
const updCtx = { agent: { session: { header: { cwd: ws, id: 't-upd' } } } }
const kwId = db.insert({ level: 'fact', content: '测试关键词修正', project: 'dsh', id: newId(1_700_000_000_000) }).id
const upRes = await updateTool.execute({ id: kwId.slice(0, 8), keywords: ['关键词甲', '关键词乙'] }, updCtx)
check('update keywords ok', upRes.ok === true)
const kwRow = db.findById(kwId)
check('update keywords applied', JSON.stringify(kwRow.row.keywords) === JSON.stringify(['关键词甲', '关键词乙']))
const upEmpty = await updateTool.execute({ id: kwId.slice(0, 8), keywords: [] }, updCtx)
check('update keywords [] keeps unchanged', upEmpty.ok === true && JSON.stringify(db.findById(kwId).row.keywords) === JSON.stringify(['关键词甲', '关键词乙']))
const up5 = await updateTool.execute({ id: kwId.slice(0, 8), importance: 5 }, updCtx)
check('update importance unbounded (no clamp)', up5.ok === true && db.findById(kwId).row.importance === 5)

// #62：短 id 歧义——写路径必须拒绝并列出候选，不能 findById 首条静默改错条目
{
  const wsA = mkdtempSync(join(tmpdir(), 'mm-ambig-'))
  const dbA = getDb(wsA, '.dsh-meow')
  const T = 1_700_000_000_000
  const a1 = dbA.insert({ level: 'fact', content: '歧义条目甲 唯一内容甲', project: 'dsh', id: newId(T) }).id
  const a2 = dbA.insert({ level: 'fact', content: '歧义条目乙 唯一内容乙', project: 'dsh', id: newId(T) }).id
  check('ambig fixture: same-ms ids share 8-char prefix', a1.slice(0, 8) === a2.slice(0, 8) && a1 !== a2)
  const ambigCtx = { agent: { session: { header: { cwd: wsA, id: 't-ambig' } } } }
  const ambigErr = await updateTool.execute({ id: a1.slice(0, 8), status: 'archived' }, ambigCtx).then(() => null, (e) => String(e.message))
  check('update ambiguous short id rejects with candidates (#62)', ambigErr !== null && ambigErr.includes('完整 id'), ambigErr)
  check('update ambiguous leaves both untouched', dbA.findById(a1).row.status === 'active' && dbA.findById(a2).row.status === 'active')
  const updFull = await updateTool.execute({ id: a2, status: 'archived' }, ambigCtx)
  check('update full id unaffected by ambiguity guard', updFull.ok === true && dbA.findById(a2).row.status === 'archived')
  dbA.close()
  rmSync(wsA, { recursive: true, force: true })
}

// project 多值（逗号分隔）：包含判断 / 显示标签
check('projectCovers multi-value includes', projectCovers('dsh,femo', 'femo') === true && projectCovers('dsh,femo', 'meow-eyes') === false)
check('projectCovers global/null covers all', projectCovers('全局', 'dsh') === true && projectCovers(null, 'dsh') === true)
check('projectLabel multi-value/global/unmarked', projectLabel('dsh,femo') === 'dsh/femo' && projectLabel('全局') === '全局' && projectLabel(null) === '未标记')

// #61：project 视图按名单语义——多项目名条目在任一名单项目的视图都可见
{
  const wsP = mkdtempSync(join(tmpdir(), 'mm-projview-'))
  const dbP = new MemoryDb(memoryDbPath(wsP))
  dbP.insert({ level: 'project', content: '共享条目 内容', project: 'alpha,beta', subcategory: 'overview', created_at: Date.now() })
  dbP.insert({ level: 'rules', content: '共享规则 内容', project: 'alpha,beta', created_at: Date.now() })
  const tA = buildProjectSectionText(dbP, wsP, 'alpha', '.dsh-meow')
  const tB = buildProjectSectionText(dbP, wsP, 'beta', '.dsh-meow')
  const tC = buildProjectSectionText(dbP, wsP, 'gamma', '.dsh-meow')
  check('project view multi-value visible from alpha (#61)', tA !== null && tA.includes('共享条目') && tA.includes('共享规则'), tA)
  check('project view multi-value visible from beta (#61)', tB !== null && tB.includes('共享条目'))
  check('project view not leaked to unrelated project', tC === null)
  dbP.close()
  rmSync(wsP, { recursive: true, force: true })
}

// 全局标记随语言包（labels.md 的 project.global）：英文包里模型写的是 "global"
// 2026-09-19 口径修复（用户拍板）：全局 / global / null 三者都算全局——zh 包下也认 "global"
check('global marker: zh pack', globalProjectMarker() === '全局' && isGlobalProject('全局') && isGlobalProject('global'))
check('global scope: 未标记/空串/全局/global 都算全局适用', isGlobalScope(null) && isGlobalScope('') && isGlobalScope('  ')
  && isGlobalScope('全局') && isGlobalScope('global') && !isGlobalScope('femo'))
check('global marker: en pack recognizes its own word', (() => {
  setPromptLang('en')
  try { return globalProjectMarker() === 'global' && isGlobalProject('global') } finally { setPromptLang('zh') }
})())
check('global marker: en pack still recognizes legacy 全局 rows', (() => {
  setPromptLang('en')
  try { return isGlobalProject('全局') && projectCovers('全局', 'dsh') && projectLabel('全局') === 'global' } finally { setPromptLang('zh') }
})())
check('global marker: tolerates case and whitespace', (() => {
  setPromptLang('en')
  try { return isGlobalProject('Global') && isGlobalProject(' global ') && !isGlobalProject('globals') } finally { setPromptLang('zh') }
})())
check('global marker: en global is not a project name', (() => {
  setPromptLang('en')
  try { return projectList('global').length === 0 && projectCovers('global', 'dsh') && projectLabel('global') === 'global' } finally { setPromptLang('zh') }
})())
check('global marker: real project names untouched under en', (() => {
  setPromptLang('en')
  try { return projectList('dsh, femo').join('|') === 'dsh|femo' && !projectCovers('dsh', 'femo') } finally { setPromptLang('zh') }
})())

// 注入正文里的框架词（labels.md）：zh 输出与外置前逐字节一致，en 走英文包
check('framework words: zh output unchanged', relativeTime(Date.now() - 5 * 60_000) === '5 分钟前' && relativeTime(null) === '无时间戳' && projectLabel(null) === '未标记')
check('framework words: en pack renders english', (() => {
  setPromptLang('en')
  try { return relativeTime(Date.now() - 5 * 60_000) === '5 min ago' && relativeTime(null) === 'no timestamp' && projectLabel(null) === 'unlabeled' } finally { setPromptLang('zh') }
})())
// memory_update 刷新记忆时间戳（updated_at = 最后更新时间）
const beforeTs = db.findById(kwId).row.updated_at
await new Promise((r) => setTimeout(r, 5))
const upTs = await updateTool.execute({ id: kwId.slice(0, 8), content: '测试关键词修正（时间戳刷新）' }, updCtx)
const afterTs = db.findById(kwId).row.updated_at
check('update refreshes memory timestamp', upTs.ok === true && afterTs !== null && (beforeTs === null || afterTs > beforeTs) && afterTs > Date.now() - 60_000)

// memory_remember 读回确认：返回实际存储结果（关键词/项目归属），模型知道干了什么
const rememberTool = tools.find((t) => t.name === 'memory_remember')
const remRes = await rememberTool.execute({ content: '读回确认测试关键词', level: 'fact', project: 'dsh', keywords: ['读回', '确认', '测试'], importance: 2 }, updCtx)
check('remember returns keywords', Array.isArray(remRes.keywords) && remRes.keywords.length > 0, JSON.stringify(remRes))
check('remember returns project', remRes.project === 'dsh')
check('remember render shows result', rememberTool.output.render({}, remRes)[0].text.includes('关键词：'))
// remember 四必填：缺失逐个报错并引导重填
const missP = await rememberTool.execute({ content: '缺参测试', level: 'fact' }, updCtx).catch((e) => String(e?.message ?? e))
check('remember requires project', missP.includes('project 参数必填'))
const missK = await rememberTool.execute({ content: '缺参测试 端口约定 说明', level: 'fact', project: 'dsh', importance: 1 }, updCtx)
check('remember keywords 缺失 → 自动提取（#124），不再报必填', Array.isArray(missK.keywords) && missK.keywords.length > 0, JSON.stringify(missK))
const missI = await rememberTool.execute({ content: '缺参测试', level: 'fact', project: 'dsh', keywords: ['缺参', '测试'] }, updCtx).catch((e) => String(e?.message ?? e))
check('remember requires importance', missI.includes('importance 参数必填'))

// ── issue #24：XML 参数通道把 array/number/boolean 送成字符串时的兜底 ──
// 真机现象：schema 声明 array，通道到达 execute 时却是 '["a","b"]' 文本，旧实现只认
// Array.isArray → 一律报「keywords 必填」，该类宿主上 memory_remember 完全不可用。
const wsCh = mkdtempSync(join(tmpdir(), 'mm-chan-'))
const dbCh = new MemoryDb(memoryDbPath(wsCh))
const chCtx = { agent: { session: { header: { cwd: wsCh, id: 't-chan' } } } }
const ch1 = await rememberTool.execute({ content: '通道甲', level: 'fact', project: 'dsh', keywords: '["通道","兜底","数组","文本","解析"]', importance: '3' }, chCtx)
check('issue#24 keywords: JSON 数组文本可解析', ch1.ok === true && ch1.keywords.length === 5 && ch1.keywords[0] === '通道', JSON.stringify(ch1))
check('issue#24 importance: 数字字符串归一', dbCh.findById(ch1.id)?.row.importance === 3)
const ch2 = await rememberTool.execute({ content: '通道乙', level: 'fact', project: 'dsh', keywords: '通道, 兜底, 逗号, 分隔', importance: 2 }, chCtx)
check('issue#24 keywords: 逗号分隔文本可解析', ch2.ok === true && ch2.keywords.length === 4 && ch2.keywords[3] === '分隔', JSON.stringify(ch2))
const ch3 = await rememberTool.execute({ content: '通道丙', level: 'fact', project: 'dsh', keywords: ['["嵌套","JSON","文本"]'], importance: 1 }, chCtx)
check('issue#24 keywords: 数组内嵌 JSON 文本可解析', ch3.ok === true && ch3.keywords.length === 3 && ch3.keywords[0] === '嵌套', JSON.stringify(ch3))
const ch4 = await rememberTool.execute({ content: '通道丁', level: 'lesson', project: 'dsh', keywords: ['纠正', '布尔', '字符串'], importance: 1, corrected: 'true' }, chCtx)
check('issue#24 corrected: 布尔字符串归一', dbCh.findById(ch4.id)?.row.corrected === 1)
const chErr = await rememberTool.execute({ content: '通道戊', level: 'fact', project: 'dsh', keywords: ' , , ', importance: 1 }, chCtx).catch((e) => String(e?.message ?? e))
check('issue#24 解析不出才报错、且与「未提供」区分', chErr.includes('string('), chErr)
const updCh = tools.find((t) => t.name === 'memory_update')
const awk = await updCh.execute({ id: ch2.id.slice(0, 12), keywords: '更新, 通道, 关键词' }, chCtx)
check('issue#24 memory_update keywords 字符串可解析', awk.ok === true && dbCh.findById(ch2.id)?.row.keywords.length === 3, JSON.stringify(awk))
const searchCh = tools.find((t) => t.name === 'memory_search')
const sCh = await searchCh.execute({ query: '通道兜底', k: '2' }, chCtx)
check('issue#24 search k 数字字符串归一', Array.isArray(sCh.hits) && sCh.hits.length <= 2)
dbCh.close()

// 压缩信号释放 seen：compaction 事件 → sessions 文件清空 → 记忆可再次命中
const wsSeen = mkdtempSync(join(tmpdir(), 'mm-seen-'))
const dbSeen = new MemoryDb(memoryDbPath(wsSeen))
dbSeen.insert({ level: 'fact', content: '压缩后应能重新命中的记忆', project: 'dsh', source_session: 'win-other' })
markSearched(wsSeen, 's-comp', ['fake-id-1'], '.dsh-meow')
check('seen marked before compaction', readSeen(wsSeen, 's-comp', '.dsh-meow').size === 1)
await handlers['session/event']({ id: 's-comp', header: { cwd: wsSeen } }, { type: 'compaction/summary', time: Date.now() })
check('seen released after compaction', readSeen(wsSeen, 's-comp', '.dsh-meow').size === 0)
const searchCtx2 = { agent: { session: { header: { cwd: wsSeen, id: 's-comp' } } } }
const reHit = await searchTool.execute({ query: '重新命中', project: 'dsh' }, searchCtx2)
check('search re-hits after compaction', reHit.hits.some((h) => h.content.includes('压缩后应能重新命中')))
dbSeen.close()

// ── 压缩重注入（v0.21.0）：查阅留痕 / compaction/end 置待办 / buildReinjection ──
const wsReinj = mkdtempSync(join(tmpdir(), 'mm-reinj-'))
const dbReinj = new MemoryDb(memoryDbPath(wsReinj))
dbReinj.insert({ level: 'soul', content: '重注入测试 soul 条目' })
dbReinj.insert({ level: 'user', content: '重注入测试 user 条目' })
dbReinj.insert({ level: 'project', content: 'femo 项目重注入全景条目', project: 'femo', subcategory: 'overview' })
const reinjProjectTool = tools.find((t) => t.name === 'memory_project')
const reinjProjCtx = { agent: { session: { header: { cwd: wsReinj, id: 's-reinj' } } } }
await reinjProjectTool.execute({ project: 'femo' }, reinjProjCtx)
check('memory_project records projectsQueried', JSON.stringify(readProjectQueried(wsReinj, 's-reinj', '.dsh-meow')) === JSON.stringify(['femo']))
await reinjProjectTool.execute({ project: '全局' }, reinjProjCtx)
check('memory_project 全局 not recorded', JSON.stringify(readProjectQueried(wsReinj, 's-reinj', '.dsh-meow')) === JSON.stringify(['femo']))
// markProjectQueried：多项目拆分 / 去重最近优先 / 上限淘汰 / 全局过滤
markProjectQueried(wsReinj, 's-lru', 'x, y', '.dsh-meow')
check('markProjectQueried splits multi-project param', JSON.stringify(readProjectQueried(wsReinj, 's-lru', '.dsh-meow')) === JSON.stringify(['x', 'y']))
markProjectQueried(wsReinj, 's-lru2', 'a', '.dsh-meow')
markProjectQueried(wsReinj, 's-lru2', 'b', '.dsh-meow')
markProjectQueried(wsReinj, 's-lru2', '全局', '.dsh-meow')
check('markProjectQueried skips 全局', JSON.stringify(readProjectQueried(wsReinj, 's-lru2', '.dsh-meow')) === JSON.stringify(['a', 'b']))
markProjectQueried(wsReinj, 's-lru2', 'a', '.dsh-meow')
check('markProjectQueried moves repeat to end', JSON.stringify(readProjectQueried(wsReinj, 's-lru2', '.dsh-meow')) === JSON.stringify(['b', 'a']))
for (let i = 2; i <= 9; i++) markProjectQueried(wsReinj, 's-lru2', `p${i}`, '.dsh-meow')
const lruList = readProjectQueried(wsReinj, 's-lru2', '.dsh-meow')
check('markProjectQueried caps at MAX_REINJECT_PROJECTS', lruList.length === 8 && !lruList.includes('a') && !lruList.includes('b'))
// buildReinjection：无可注入内容 → null（空库 + 项目全空）
const wsReinjNull = mkdtempSync(join(tmpdir(), 'mm-reinj-null-'))
const dbReinjNull = new MemoryDb(memoryDbPath(wsReinjNull))
check('reinjection null when nothing to inject', buildReinjection(dbReinjNull, wsReinjNull, 's-x', ['nope'], {}, '.dsh-meow') === null)
check('reinjection null with empty project list', buildReinjection(dbReinjNull, wsReinjNull, 's-x', [], {}, '.dsh-meow') === null)
dbReinjNull.close()
// compaction/end 成功（无 error）→ 置待办；releaseSeen 保留 projectsQueried/reinjectPending
await handlers['session/event']({ id: 's-reinj', header: { cwd: wsReinj } }, { type: 'compaction/summary', time: Date.now() })
await handlers['session/event']({ id: 's-reinj', header: { cwd: wsReinj } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c1', turn: null } })
check('compaction/end success arms reinjection', isReinjectPending(wsReinj, 's-reinj', '.dsh-meow') === true)
check('releaseSeen keeps projectsQueried for reinjection', JSON.stringify(readProjectQueried(wsReinj, 's-reinj', '.dsh-meow')) === JSON.stringify(['femo']))
await handlers['session/event']({ id: 's-reinj2', header: { cwd: wsReinj } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c2', turn: null, error: 'provider failed' } })
check('compaction/end with error does not arm', isReinjectPending(wsReinj, 's-reinj2', '.dsh-meow') === false)
// #127：reinject 开关（默认开，热生效）——关闭后 compaction/end 不再武装重注入。
// 默认武装已由上方 s-reinj（主 apply，未配置 reinject）覆盖。
{
  const t127 = makeCtx()
  await applyGateOff(t127.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', reinject: false })
  await t127.handlers['session/event']({ id: 's-reinj-off', header: { cwd: wsReinj } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c3', turn: null } })
  check('#127 reinject:false → compaction/end does not arm', isReinjectPending(wsReinj, 's-reinj-off', '.dsh-meow') === false)
}

// ── 写痕迹（v0.23.0）：memory_remember/memory_update 落库记 written；LRU / releaseSeen 保留 ──
const wsWritten = mkdtempSync(join(tmpdir(), 'mm-written-'))
const dbWritten = new MemoryDb(memoryDbPath(wsWritten))
const rememberToolW = tools.find((t) => t.name === 'memory_remember')
const updateToolW = tools.find((t) => t.name === 'memory_update')
const writtenCtx = { agent: { session: { header: { cwd: wsWritten, id: 's-w' } } } }
const r1 = await rememberToolW.execute({ content: '本会话新建的记忆条目', project: 'femo', keywords: ['新建', '记忆', '测试', '压缩', '重注入', '回放', '痕迹', '条目'], importance: 1 }, writtenCtx)
check('remember insert records written', readWritten(wsWritten, 's-w', '.dsh-meow').includes(r1.id))
const r2 = await rememberToolW.execute({ content: '本会话新建的记忆条目', project: 'femo', keywords: ['新建', '记忆', '测试', '压缩', '重注入', '回放', '痕迹', '条目'], importance: 2 }, writtenCtx)
check('remember merge records written', r2.merged === true && r2.id === r1.id && readWritten(wsWritten, 's-w', '.dsh-meow').includes(r2.id))

// ── #99：去重只认 active——archived 条目不吞新写入 ──
{
  const ctx99 = { agent: { session: { header: { cwd: wsWritten, id: 's-99' } } } } // 独立会话：不污染 s-w 的 written 断言
  const db99 = new MemoryDb(memoryDbPath(wsWritten))
  // 一条 archived（≥0.8 相似的目标），一条 active（<0.8 的干扰项）
  const arch = db99.insert({ level: 'fact', content: '部署流水线使用 GitHub Actions 构建', project: 'femo', keywords: ['部署', '流水线'], importance: 1 })
  db99.update('fact', arch.id, { status: 'archived' })
  const rArch = await rememberToolW.execute({ content: '部署流水线使用 GitHub Actions 构建', project: 'femo', keywords: ['部署', '流水线', '构建'], importance: 2 }, ctx99)
  const archAfter = db99.findById(arch.id)?.row
  check('#99 archived 不被合并（新写入自立 active 条目）',
    rArch.merged !== true && rArch.id !== arch.id, `merged=${rArch.merged} id=${rArch.id.slice(0, 8)}`)
  check('#99 archived 条目内容不被改写', archAfter?.content === '部署流水线使用 GitHub Actions 构建' && archAfter?.status === 'archived')
  const rActive = await rememberToolW.execute({ content: '部署流水线使用 GitHub Actions 构建', project: 'femo', keywords: ['部署', '流水线', '构建'], importance: 2 }, ctx99)
  check('#99 同内容再写仍合并进新建的 active 条目', rActive.merged === true && rActive.id === rArch.id)
  db99.close()
}
const r3 = await updateToolW.execute({ id: r1.id, importance: 3 }, writtenCtx)
check('update success records written', r3.ok === true && readWritten(wsWritten, 's-w', '.dsh-meow').includes(r1.id))
const r4 = await updateToolW.execute({ id: 'nonexistent-id-xxxx', importance: 1 }, writtenCtx)
check('update not-found does not record', r4.ok === false && readWritten(wsWritten, 's-w', '.dsh-meow').length === 1)
await updateToolW.execute({ id: r1.id, keywords: [] }, writtenCtx) // 空 patch = 不更新
check('empty patch update does not change written', readWritten(wsWritten, 's-w', '.dsh-meow').length === 1)
markWritten(wsWritten, 's-wlru', ['a', 'b'], '.dsh-meow')
markWritten(wsWritten, 's-wlru', ['a'], '.dsh-meow')
check('markWritten moves repeat to end', JSON.stringify(readWritten(wsWritten, 's-wlru', '.dsh-meow')) === JSON.stringify(['b', 'a']))
for (let i = 0; i < MAX_REINJECT_WRITTEN + 3; i++) markWritten(wsWritten, 's-wlru2', [`w${i}`], '.dsh-meow')
const wlru = readWritten(wsWritten, 's-wlru2', '.dsh-meow')
check('markWritten caps at MAX_REINJECT_WRITTEN', wlru.length === MAX_REINJECT_WRITTEN && !wlru.includes('w0') && wlru.includes(`w${MAX_REINJECT_WRITTEN + 2}`))
markWritten(wsWritten, 's-wrel', ['keepme'], '.dsh-meow')
await handlers['session/event']({ id: 's-wrel', header: { cwd: wsWritten } }, { type: 'compaction/summary', time: Date.now() })
check('releaseSeen keeps written for reinjection', readWritten(wsWritten, 's-wrel', '.dsh-meow').includes('keepme'))

// 第三块构造：active 回放 / 归档跳过 / 快照与全景去重 / 按库最新数据 / db-only 并集
const wsW3 = mkdtempSync(join(tmpdir(), 'mm-reinj-written-'))
const dbW3 = new MemoryDb(memoryDbPath(wsW3))
dbW3.insert({ level: 'soul', content: 'W3 快照 soul 条目' })
const wSoul = dbW3.insert({ level: 'soul', content: 'W3 快照与本块重复的 soul 条目' })
const wSelf = dbW3.insert({ level: 'fact', content: '本会话自己存的 fact 原文', project: 'femo', source_session: 's-w3' })
const wOther = dbW3.insert({ level: 'lesson', content: '别的窗口建、本会话更新的 lesson 原文', source_session: 's-other' })
const wArch = dbW3.insert({ level: 'fact', content: '本会话存了又归档的条目', source_session: 's-w3' })
dbW3.update(wArch.level, wArch.id, { status: 'archived' })
const wProj = dbW3.insert({ level: 'project', content: 'W3 全景里会出现的 project 条目', project: 'femo', subcategory: 'overview' })
const wFresh = dbW3.insert({ level: 'fact', content: '写入时的旧原文', source_session: 's-w3' })
markWritten(wsW3, 's-w3', [wSelf.id, wOther.id, wArch.id, wProj.id, wSoul.id, wFresh.id], '.dsh-meow')
dbW3.update('fact', wFresh.id, { content: '更新后的最新原文' })
const w3Reinj = buildReinjection(dbW3, wsW3, 's-w3', ['femo'], {}, '.dsh-meow')
const countOccurrences = (s, sub) => s.split(sub).length - 1
check('reinjection includes written section', w3Reinj !== null && w3Reinj.text.includes('【本会话写过的记忆】'))
check('written replays session-created entry', w3Reinj.text.includes('本会话自己存的 fact 原文'))
check('written replays foreign entry updated this session', w3Reinj.text.includes('别的窗口建、本会话更新的 lesson 原文'))
check('written replays latest db content', w3Reinj.text.includes('更新后的最新原文') && !w3Reinj.text.includes('写入时的旧原文'))
check('written skips archived', !w3Reinj.text.includes('本会话存了又归档的条目'))
check('written dedups against snapshot', countOccurrences(w3Reinj.text, 'W3 快照与本块重复的 soul 条目') === 1)
check('written dedups against project panorama', countOccurrences(w3Reinj.text, 'W3 全景里会出现的 project 条目') === 1)
const wDbOnly = dbW3.insert({ level: 'fact', content: '仅库痕迹的条目也能回放', source_session: 's-w3' }) // 不 markWritten
const w3Reinj2 = buildReinjection(dbW3, wsW3, 's-w3', [], {}, '.dsh-meow')
check('written union covers db source_session entries', w3Reinj2 !== null && w3Reinj2.text.includes('仅库痕迹的条目也能回放'))
dbW3.close()

// 插件注入轮（反思/dream steer 消息轮）内的事件不刷新窗口活跃度（防 dream 反复触发）
const wsWin = mkdtempSync(join(tmpdir(), 'mm-win-'))
const evtHandler = handlers['session/event']
const sessWin = { id: 's-win', header: { cwd: wsWin } }
const tPlugin = Date.now()
await evtHandler(sessWin, { type: 'turn/start', time: tPlugin })
await evtHandler(sessWin, { type: 'user/message', time: tPlugin + 1, data: { source: { kind: 'plugin', plugin: 'meow-memory' }, content: [{ type: 'text', text: '[meow-memory-dream] x' }] } })
await evtHandler(sessWin, { type: 'assistant/message', time: tPlugin + 2, data: { message: { content: [{ type: 'text', text: 'ok' }] } } })
await evtHandler(sessWin, { type: 'turn/end', time: tPlugin + 3, data: { reason: { kind: 'completed' } } })
check('plugin turn does not touch window', getDb(wsWin, '.dsh-meow').getWindow('s-win') === undefined)
// 用户消息正常刷新活跃度（新 turn 重置标记后）
const tUser = Date.now() + 10_000
await evtHandler(sessWin, { type: 'turn/start', time: tUser })
await evtHandler(sessWin, { type: 'user/message', time: tUser + 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } })
check('user message touches window', getDb(wsWin, '.dsh-meow').getWindow('s-win')?.last_event_time === tUser + 1)

// memory_project：项目完整注入段落（用户拍板规格：全量/分组/排序/已完成 5 条）
const projectTool = tools.find((t) => t.name === 'memory_project')
const projCtx = { agent: { session: { header: { cwd: ws, id: 't-proj' } } } }
const t0 = Date.now()
db.insert({ level: 'project', content: 'overview 旧条目', project: 'femo', subcategory: 'overview', updated_at: t0 })
db.insert({ level: 'project', content: 'overview 新条目', project: 'femo', subcategory: 'overview', updated_at: t0 + 1000 })
db.insert({ level: 'project', content: '决策条目', project: 'femo', subcategory: 'decisions' })
db.insert({ level: 'project', content: 'todo 进行中 A', project: 'femo', subcategory: 'todo' })
db.insert({ level: 'project', content: 'todo 进行中 B', project: 'femo', subcategory: 'todo' })
db.insert({ level: 'project', content: 'todo 无时间戳已完成', project: 'femo', subcategory: 'todo', status: 'stale' })
for (let i = 1; i <= 7; i++) {
  db.insert({ level: 'project', content: `已完成事项 ${i}`, project: 'femo', subcategory: 'todo', status: 'stale', updated_at: t0 + i * 1000 })
}
db.insert({ level: 'project', content: '已归档条目', project: 'femo', subcategory: 'overview', status: 'archived' })
const pj = await projectTool.execute({ project: 'femo' }, projCtx)
check('project 段落含项目名', pj.text.startsWith('【项目：femo】'))
check('project rows carry full id + absolute timestamp + content line', /\[femo : project\] \[[a-z0-9]{9}-[a-z0-9]{26}\] \d{4}-\d{2}-\d{2} \d{2}:\d{2} \[.+\]\noverview 旧条目/.test(pj.text))
check('project 分组标题齐全', pj.text.includes('项目概述') && pj.text.includes('技术决策') && pj.text.includes('项目进度'))
check('project overview 旧→新排序', pj.text.indexOf('overview 旧条目') < pj.text.indexOf('overview 新条目'))
check('project archived 排除', !pj.text.includes('已归档条目'))
check('todo 已完成只取 updated_at 最近 5 条', pj.text.includes('已完成事项 3') && !pj.text.includes('已完成事项 1') && !pj.text.includes('已完成事项 2'))
check('todo 已完成按旧→新展示', pj.text.indexOf('已完成事项 3') < pj.text.indexOf('已完成事项 7'))
check('todo 无时间戳已完成排除', !pj.text.includes('无时间戳已完成'))
check('todo To do list 全量', pj.text.includes('todo 进行中 A') && pj.text.includes('todo 进行中 B'))
check('todo 已完成在 To do 之前', pj.text.indexOf('已完成：') < pj.text.indexOf('To do list：'))
const pjEmpty = await projectTool.execute({ project: 'nope' }, projCtx)
check('project 空项目提示', pjEmpty.text.includes('暂无记忆条目'))

// rules 层：全局高 importance 注入首轮、其余检索/项目段落
db.insert({ level: 'rules', content: '全局铁律：绝不删除文件只标 archived', project: null, importance: 2 })
db.insert({ level: 'rules', content: '全局琐碎规则走检索', project: null, importance: 1 })
db.insert({ level: 'rules', content: '项目特定规则不全局注入', project: 'femo', importance: 2 })
db2.insert({ level: 'rules', content: '规则注入测试专用', project: null, importance: 2, created_at: Date.now() })
db2.insert({ level: 'topic', content: '【起因】规则注入测试话题【经过】x【结果】y', title: '规则注入测试话题', project: 'meow-memory', created_at: Date.now() })
const injR = buildInjection(db2, ws2, 'test-session-3', '规则注入测试', { hitTopK: 3 }, '.dsh-meow')
check('rules global high-importance injected', injR !== null && injR.text.includes('【设计原则】') && injR.text.includes('规则注入测试专用'))
check('rules low-importance not injected', injR !== null && !injR.text.includes('全局琐碎规则走检索'))
check('rules project-specific not injected globally', injR !== null && !injR.text.includes('项目特定规则不全局注入'))
// 2026-09-19 口径修复（用户拍板）：project = 全局 / global / null（未标记）、空串，四者都要进首轮注入
db2.insert({ level: 'rules', content: '口径修复：中文全局标记', project: '全局', importance: 2, created_at: Date.now() })
db2.insert({ level: 'rules', content: '口径修复：英文全局标记', project: 'global', importance: 2, created_at: Date.now() })
db2.insert({ level: 'rules', content: '口径修复：空串未标记', project: '', importance: 2, created_at: Date.now() })
const injG = buildInjection(db2, ws2, 'test-session-4', '口径修复测试', { hitTopK: 3 }, '.dsh-meow')
check('rules inject: project="全局"', injG !== null && injG.text.includes('口径修复：中文全局标记'))
check('rules inject: project="global"', injG !== null && injG.text.includes('口径修复：英文全局标记'))
check('rules inject: project=""（空串算未标记）', injG !== null && injG.text.includes('口径修复：空串未标记'))
// 命中链路（第二轮起）覆盖 rules/topic：低 importance rules 等关键词命中
setCurrentProject(ws2, 's-hit', 'meow-memory', '.dsh-meow')
const hitR = buildHitInjection(db2, ws2, 's-hit', '规则注入测试', { hitTopK: 3 }, '.dsh-meow')
check('keyword hit covers rules', hitR !== null && hitR.text.includes('规则注入测试专用'))
check('keyword hit covers topic', hitR !== null && hitR.text.includes('规则注入测试话题'))

// 当前 project 锚定：工具调用带 project → 状态更新；命中检索限定"全局+当前项目"
const anchorCtx = { agent: { session: { header: { cwd: ws2, id: 's-anchor' } } } }
check('no anchor before tools', getCurrentProject(ws2, 's-anchor', '.dsh-meow') === null)
const remAnc = await rememberTool.execute({ content: '锚定测试记忆', level: 'fact', project: 'femo', keywords: ['锚定', '测试'], importance: 2 }, anchorCtx)
check('remember anchors project', remAnc.ok === true && getCurrentProject(ws2, 's-anchor', '.dsh-meow') === 'femo')
await searchTool.execute({ query: '锚定', project: 'meow-memory' }, anchorCtx)
check('search re-anchors project', getCurrentProject(ws2, 's-anchor', '.dsh-meow') === 'meow-memory')
await projectTool.execute({ project: 'dsh' }, anchorCtx)
check('memory_project anchors project', getCurrentProject(ws2, 's-anchor', '.dsh-meow') === 'dsh')
// 锚定后命中：全局 + 当前项目；未锚定只全局（命中链路）
await projectTool.execute({ project: 'femo' }, anchorCtx)
db2.insert({ level: 'fact', content: 'femo 专有命中词', project: 'femo', created_at: Date.now() })
const hitAnc = buildHitInjection(db2, ws2, 's-anchor', 'femo 专有命中词', { hitTopK: 3 }, '.dsh-meow')
check('anchored hit includes current project', hitAnc !== null && hitAnc.text.includes('femo 专有命中词'))
const hitNoAnc = buildHitInjection(db2, ws2, 's-no-anchor', 'femo 专有命中词', { hitTopK: 3 }, '.dsh-meow')
check('unanchored hit excludes project-only', hitNoAnc === null || !hitNoAnc.text.includes('femo 专有命中词'))

// 命中基于 keywords 而非全文：content 含词但 keywords 不含 → 不命中（防噪音）
const noiseId = db2.insert({ level: 'fact', content: '这段话的全文里出现了测试两个字但关键词是别的', project: null }).id
db2.update('fact', noiseId, { keywords: ['别的', '无关'] })
const hitNoise = buildHitInjection(db2, ws2, 's-noise', '测试', { hitTopK: 3 }, '.dsh-meow')
check('hit uses keywords not full text', hitNoise === null || !hitNoise.text.includes('这段话的全文里出现了测试两个字'))
const hitKw = buildHitInjection(db2, ws2, 's-kw', '别的无关', { hitTopK: 3 }, '.dsh-meow')
check('hit matches keywords', hitKw !== null && hitKw.text.includes('这段话的全文里出现了测试两个字'))
// 命中打分：LLM 关键词（多字词 bigram 化）可命中；虚词不产生命中
db2.insert({ level: 'fact', content: 'LLM 关键词测试条目', project: null, keywords: ['记忆插件', '命中链路', '打分函数'] })
const hitLlm = buildHitInjection(db2, ws2, 's-llm', '记忆插件命中', { hitTopK: 3 }, '.dsh-meow')
check('hit matches llm keywords', hitLlm !== null && hitLlm.text.includes('LLM 关键词测试条目'))
const hitVoid = buildHitInjection(db2, ws2, 's-void', '好的谢谢', { hitTopK: 3 }, '.dsh-meow')
check('void words produce no hit', hitVoid === null || !hitVoid.text.includes('LLM 关键词测试条目'))
// importance 权重：3 星优先于 1 星（同关键词）
// #126 规则 D：准入需 ≥2 关键词命中，fixture 加第二关键词（单关键词完整命中不再放行）
const impLow = db2.insert({ level: 'fact', content: '低重要度条目', project: null, importance: 1, keywords: ['权重对比', '排序基准'] }).id
const impHigh = db2.insert({ level: 'fact', content: '高重要度条目', project: null, importance: 3, keywords: ['权重对比', '排序基准'] }).id
const hitImp = buildHitInjection(db2, ws2, 's-imp', '权重对比排序', { hitTopK: 3 }, '.dsh-meow')
check('importance boosts score', hitImp !== null && hitImp.text.indexOf('高重要度条目') < hitImp.text.indexOf('低重要度条目'))
db2.update('fact', impLow, { status: 'archived' })
db2.update('fact', impHigh, { status: 'archived' })
// 覆盖率：多关键词条目靠单词碰瓷分低（被少关键词条目压过）
// #126 规则 D：准入需 ≥2 关键词命中——聚焦条目 fixture 同步加第二关键词
db2.insert({ level: 'fact', content: '单词聚焦条目', project: null, keywords: ['唯一词', '聚焦锚'] })
const hitCover = buildHitInjection(db2, ws2, 's-cover', '唯一词聚焦', { hitTopK: 3 }, '.dsh-meow')
check('coverage favors focused entry', hitCover !== null && hitCover.text.includes('单词聚焦条目') && !hitCover.text.includes('LLM 关键词测试条目'))
// 不检索本 session 建立的记忆（它们在上下文里，无需命中）
const selfId = db2.insert({ level: 'fact', content: '本窗口刚写的独有命中词', project: null, source_session: 's-self' }).id
const hitSelf = buildHitInjection(db2, ws2, 's-self', '独有命中词', { hitTopK: 3 }, '.dsh-meow')
check('hit excludes own-session memory', hitSelf === null || !hitSelf.text.includes('本窗口刚写的独有命中词'))
db2.update('fact', selfId, { status: 'archived' })
// 命中条目带记忆时间戳（updated_at 相对时间）
const datedId = db2.insert({ level: 'fact', content: '带时间戳的命中条目', project: null, updated_at: Date.now() - 2 * 86_400_000 }).id
const hitDated = buildHitInjection(db2, ws2, 's-dated', '时间戳命中', { hitTopK: 3 }, '.dsh-meow')
check('hit shows unmarked prefix + full id + absolute/relative timestamps', hitDated !== null && hitDated.text.includes('[未标记 : fact]') && hitDated.text.includes('2 天前') && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(hitDated.text))
db2.update('fact', datedId, { status: 'archived' })
const searchRules = await searchTool.execute({ query: '全局铁律' }, projCtx)
check('search default scope includes rules', searchRules.hits.some((h) => h.content.includes('全局铁律')))
db.insert({ level: 'rules', content: 'femo 设计铁律：语法错误必须报错', project: 'femo', importance: 2 })
const pjRules = await projectTool.execute({ project: 'femo' }, projCtx)
check('project rules injected in paragraph', pjRules.text.includes('设计原则') && pjRules.text.includes('语法错误必须报错'))

// system prompt 手册：宿主有 systemPrompt 服务 → 注册 order 130 的静态 section；无 → 静默跳过
const guideCtx = makeCtx()
const sections = []
guideCtx.ctx.get = (name) => (name === 'systemPrompt' ? { section: (s) => sections.push(s) } : undefined)
await applyGateOff(guideCtx.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
check('guide section registered', sections.length === 1 && sections[0].name === 'meow-memory:guide' &&
  sections[0].order === 130 && sections[0].text === getMemoryGuide(), `got ${JSON.stringify(sections)}`)
check('guide covers all seven tools', ['memory_remember', 'memory_search', 'memory_find_similar', 'memory_read', 'memory_update', 'memory_dream', 'memory_project']
  .every((n) => getMemoryGuide().includes(n)))
check('guide has no {{variable}} refs', !getMemoryGuide().includes('{{'))

// prompt 文案外置（v0.19.0）：键值槽位取用 + 占位符填充 + $ 序列安全 + 缺参/缺键报错
check('prompt loader: keyed labels/tools lookup', (() => {
  try {
    return keyedValue('labels', 'dream.title') === '记忆整理任务（dream）' && keyedValue('tools', 'memory_remember.param.level') === '记忆层级，默认 fact。'
  } catch { return false }
})())
check('prompt loader: missing key throws', (() => { try { keyedValue('labels', 'nope.missing'); return false } catch { return true } })())
check('prompt loader: fillTemplate is $-sequence safe', fillTemplate('a {x} b', { x: '$&$1$`' }) === 'a $&$1$` b')
check('prompt loader: reflect slot requires projectList param', (() => { try { resolveSlotText('reflect'); return false } catch { return true } })())
check('prompt loader: reflect fills projectList', resolveSlotText('reflect', { projectList: 'X / Y' }).includes('project：X / Y'))
check('prompt loader: dream-atomic carries parallel-call note', resolveSlotText('dream-atomic', { list: '' }).includes('一轮可调用多个工具'))

// promptLang（v0.19.0）：进程级语言状态；v0.20.0 起 BM25 分词语言无关（类别路由）；
// en 语言包（PR #6）：en 模式产出后追加英语归一化（停用词+Porter），分词主干仍语言无关
const { tokenize, stemEn, search } = await import('./lib/index.js')
const withLang = (lang, fn) => { setPromptLang(lang); try { return fn() } finally { setPromptLang('zh') } }
const toks = (lang, text) => withLang(lang, () => JSON.stringify(tokenize(text)))
check('prompt loader: tokenize language-independent (cjk bigram under en too)', (() => {
  setPromptLang('en')
  try { return JSON.stringify(tokenize('hello 世界 foo_bar 2024')) === JSON.stringify(['hello', '世界', 'foo', 'bar', '2024']) } finally { setPromptLang('zh') }
})())
check('prompt loader: zh tokenize keeps bigram', (() => {
  setPromptLang('zh')
  try { return JSON.stringify(tokenize('世界 hello')) === JSON.stringify(['世界', 'hello']) } finally { setPromptLang('zh') }
})())
check('prompt loader: getPromptLang defaults zh', getPromptLang() === 'zh')
// v0.20.0 分词（类别路由）：CJK（汉字+假名）bigram / \p{L}\p{N} 整词 / 符号丢弃 / NFKC / surrogate 安全
check('tokenize: mixed zh+latin, single han dropped', JSON.stringify(tokenize('用BM25打分')) === JSON.stringify(['bm25', '打分']))
check('tokenize: han+kana cross-class verb', JSON.stringify(tokenize('行く')) === JSON.stringify(['行く']))
check('tokenize: katakana run keeps prolonged mark', JSON.stringify(tokenize('東京タワー')) === JSON.stringify(['東京', '京タ', 'タワ', 'ワー']))
check('tokenize: accented latin whole words', JSON.stringify(tokenize('café naïve')) === JSON.stringify(['café', 'naïve']))
check('tokenize: cyrillic + hangul whole words', JSON.stringify(tokenize('привет 한국어')) === JSON.stringify(['привет', '한국어']))
check('tokenize: NFKC fullwidth latin/digits', JSON.stringify(tokenize('ＢＭ２５')) === JSON.stringify(['bm25']))
check('tokenize: NFKC halfwidth katakana voiced', JSON.stringify(tokenize('ﾃﾞｰﾓ')) === JSON.stringify(['デー', 'ーモ']))
check('tokenize: ext-B surrogate-pair han bigram', JSON.stringify(tokenize('𠀀𠀁')) === JSON.stringify(['𠀀𠀁']))
check('tokenize: emoji/punct dropped, comma/space split words', JSON.stringify(tokenize('好👍！hello, world')) === JSON.stringify(['hello', 'world']))

// en 分词（PR #6 语言包贡献）：共享类别路由产出后追加英语归一化（停用词过滤 + Porter 词干还原）
check('en tokenize: stopwords dropped', toks('en', 'the quick brown fox') === JSON.stringify(['quick', 'brown', 'fox']))
check('en tokenize: plural and singular collapse', toks('en', 'caches') === toks('en', 'cache'))
check('en tokenize: inflection collapses', toks('en', 'running') === toks('en', 'run'))
check('en tokenize: apostrophe fragment dropped', toks('en', "the user's middle name") === JSON.stringify(['user', 'middl', 'name']))
check('en tokenize: digits and mixed tokens untouched', toks('en', 'sha256 v0.19.0 2024') === JSON.stringify(['sha256', 'v0', '19', '0', '2024']))
check('en tokenize: all-stopword text yields nothing', toks('en', 'is it the same as that') === '[]')
check('en tokenize: region suffix maps to base language', toks('en-US', 'caches') === toks('en', 'cache'))
check('zh tokenize: region suffix maps to base language', toks('zh-CN', '世界') === JSON.stringify(['世界']))
check('en tokenize: baseline languages keep raw words', toks('ja', 'the caches') === JSON.stringify(['the', 'caches']))
check('stemEn: Porter canonical cases', [
  ['caresses', 'caress'], ['ponies', 'poni'], ['cats', 'cat'], ['agreed', 'agre'], ['motoring', 'motor'],
  ['hopping', 'hop'], ['filing', 'file'], ['happy', 'happi'], ['sky', 'sky'], ['relational', 'relat'],
  ['vietnamization', 'vietnam'], ['hopefulness', 'hope'], ['electrical', 'electr'], ['adjustment', 'adjust'],
  ['adoption', 'adopt'], ['generalizations', 'gener'], ['oscillators', 'oscil'], ['rate', 'rate'], ['roll', 'roll'],
].every(([w, want]) => stemEn(w) === want))
check('en retrieval: inflected query still hits the stored entry', withLang('en', () => {
  const docs = [
    { id: 'a', level: 'fact', title: null, content: 'BM25 keyword retrieval degrades when memories are stored in another language', keywords: ['retrieval', 'tokenizer', 'language'], importance: 1, created_at: 0, updated_at: Date.now() },
    { id: 'b', level: 'fact', title: null, content: 'The espresso machine is descaled monthly', keywords: ['espresso', 'machine', 'descale'], importance: 1, created_at: 0, updated_at: Date.now() },
  ]
  const hits = search('do tokenizers matter?', docs, { k: 2 })
  return hits.length === 1 && hits[0].id === 'a'
}))

const events = {
  userMsg: (text, source = { kind: 'user' }) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source } }),
  assistantWithTool: (name) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name, arguments: '{}' }] } } }),
  assistantText: (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }),
  turnStart: () => ({ type: 'turn/start', data: {} }),
  // #85 PTC：run_code 子调用落定事件（形状按宿主 dsh-tools ptc.js 实证：
  // rootCallId/parentCallId/subCallId/name/arguments/isError/content；subCallId = <root>:ptc:<N>）
  ptcDispatch: (name, n = 1) => ({ type: 'tool/ptc-dispatch', data: { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: `rc1:ptc:${n}`, name, arguments: '{}', isError: false, content: [] } }),
}

// pre-step 注入
const preStep = handlers['agent/pre-step']
check('pre-step registered', typeof preStep === 'function')
const agentA = { session: { header: { cwd: ws, id: 'apply-session-1' }, events: [] }, steer: () => {} }
const decisionA = await preStep(
  { agent: agentA, messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }] }),
)
check('pre-step inserts independent snapshot', decisionA.kind === 'enter' && decisionA.messages.length === 2 &&
  decisionA.messages[0].content[0].text.includes('===== 长期记忆 =====') &&
  decisionA.messages[0].source.kind === 'plugin:meow-memory' &&
  decisionA.messages[0].source.form === 'snapshot' && decisionA.messages[0].source.sections.length === 2 &&
  decisionA.messages[0].source.sections[0].name === '__meta__' &&
  JSON.parse(decisionA.messages[0].source.sections[0].text).kind === 'initial' &&
  decisionA.messages[0].source.sections[1].name === '长期记忆' &&
  decisionA.messages[0].source.sections[1].text === decisionA.messages[0].content[0].text)
check('first user message remains pristine', decisionA.messages[1].source.kind === 'user' &&
  decisionA.messages[1].content.length === 1 && decisionA.messages[1].content[0].text === '你好')
check('snapshot has no legacy prompt separator', !decisionA.messages[0].content[0].text.includes('本轮用户prompt：'))

// ── #64 外部记忆库信任门：pre-step 分支（未信任 → 一次性提示 + 全部注入暂停）──
{
  // 预置库形态：.dsh-meow/ 里带一个不是本机建的 memory.db（空文件即可——判定只看
  // 注册表，不看库内容）。门指向临时注册表（applyGateOff 已把 apply 期的门关掉，
  // 这里显式重开，测完即关，不泄漏给后续用例）。
  const wsExt = mkdtempSync(join(tmpdir(), 'mm-external-'))
  mkdirSync(join(wsExt, '.dsh-meow'))
  writeFileSync(join(wsExt, '.dsh-meow', 'memory.db'), Buffer.alloc(0))
  const extHome = mkdtempSync(join(tmpdir(), 'mm-external-home-'))
  enableWorkspaceTrust(extHome)
  const extAgent = { session: { header: { cwd: wsExt, id: 'apply-session-ext' }, events: [] }, steer: () => {} }
  const extDecision = async () => preStep(
    { agent: extAgent, messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }] }),
  )
  const d1 = await extDecision()
  check('#64 未信任：首轮插外部库提示、不插长期记忆', d1.messages.length === 2 &&
    d1.messages[0].content[0].text.includes('外部记忆库') && d1.messages[0].content[0].text.includes('信任此工作区的记忆库') &&
    !JSON.stringify(d1.messages).includes('===== 长期记忆 ====='))
  const d2 = await extDecision()
  check('#64 未信任：提示只发一次，第二轮静默停用', d2.messages.length === 1 && !JSON.stringify(d2.messages).includes('外部记忆库'))
  trustWorkspace(wsExt, 'meow-trust')
  const d3 = await extDecision()
  check('#64 信任后：外部提示不再出现，注入路径恢复通行', !JSON.stringify(d3.messages).includes('外部记忆库'))
  disableWorkspaceTrust()
  closeAllDbs() // pre-step 注入路径打开的缓存连接一并关掉（Windows 文件锁）
  try { rmSync(extHome, { recursive: true, force: true }) } catch { /* 占用则留给系统清理 */ }
  try { rmSync(wsExt, { recursive: true, force: true }) } catch { /* 同上 */ }
}

// 回归（真机 2026-08-16）：首条用户消息与插件通知同批到达（messages[0].source.kind='plugin'，
// 如 user-approval 的 policy 变更通知）→ 快照必须仍注入到真实用户消息上。这条消息没有命中，
// 也不许多出一块命中（首轮命中的正例见下方 v0.39.0 块）。
const notifAgent = { session: { header: { cwd: ws, id: 'apply-session-notif' }, events: [] }, steer: () => {} }
const notifMsg = { content: [{ type: 'text', text: 'The approval policy changed from "ask" to "never" (changed by the user).' }], source: { kind: 'plugin', plugin: 'user-approval' } }
const notifUserMsg = { content: [{ type: 'text', text: '首条带通知的消息' }], source: { kind: 'user' } }
const decisionNotif = await preStep(
  { agent: notifAgent, messages: [notifMsg, notifUserMsg], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [notifMsg, notifUserMsg] }),
)
check('snapshot is inserted before first user despite leading plugin notice',
  decisionNotif.kind === 'enter' &&
  decisionNotif.messages[0].content.length === 1 && // 通知消息原样保留
  decisionNotif.messages[0] === notifMsg &&
  decisionNotif.messages[1].source.kind === 'plugin:meow-memory' &&
  decisionNotif.messages[1].source.form === 'snapshot' &&
  decisionNotif.messages[1].content[0].text.includes('===== 长期记忆 =====') &&
  !decisionNotif.messages[1].content[0].text.includes('可能相关的记忆，仅供参考：') &&
  decisionNotif.messages[2] === notifUserMsg && decisionNotif.messages[2].content[0].text === '首条带通知的消息')

// ── v0.39.0：首轮也跑命中链路 ───────────────────────────────────────────────
// 此前首轮豁免命中（命中从第二轮起）。现在首轮 = 先插长期记忆快照，再对同一条消息跑命中、
// 命中块跟在快照之后；两块都锚在第一条真实用户消息之前。
{
  const HIT_HEADER = '可能相关的记忆，仅供参考：'
  const kindOf = (m) => (m.source?.sections?.[0] ? JSON.parse(m.source.sections[0].text).kind : m.source?.memory?.kind)
  const userMsgOf = (text) => ({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const wsFH = mkdtempSync(join(tmpdir(), 'mm-firsthit-'))
  const dbFH = new MemoryDb(memoryDbPath(wsFH))
  dbFH.insert({ level: 'soul', content: '首轮命中测试 soul 条目' })
  const factFH = dbFH.insert({ level: 'fact', content: '首轮命中的事实条目', project: null, keywords: ['雪鸮', '白鲸'], importance: 1, created_at: Date.now() }).id
  // 快照里已有的全局 rules：关键词同样命中，但快照先记账 → 命中块不重复注入
  dbFH.insert({ level: 'rules', content: '首轮去重规则：雪鸮白鲸同笼', project: null, importance: 2, keywords: ['雪鸮', '白鲸'] })
  const runFH = async (sid, messages) => preStep(
    { agent: { session: { header: { cwd: wsFH, id: sid }, events: [] }, steer: () => {} }, messages, turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages }),
  )
  const shapeFH = (d) => JSON.stringify(d.messages.map((m) => [m.source?.kind, kindOf(m)]))
  const msgFH = userMsgOf('雪鸮和白鲸')
  const dFH = await runFH('s-firsthit-1', [msgFH])
  check('first turn: snapshot first, keyword hit second, user message last', dFH.kind === 'enter' && dFH.messages.length === 3 &&
    kindOf(dFH.messages[0]) === 'initial' && kindOf(dFH.messages[1]) === 'hit' && dFH.messages[2] === msgFH, shapeFH(dFH))
  check('first turn: snapshot block holds soul + global rule only', dFH.messages[0]?.content[0].text.includes('===== 长期记忆 =====') &&
    dFH.messages[0].content[0].text.includes('首轮命中测试 soul 条目') && dFH.messages[0].content[0].text.includes('首轮去重规则') &&
    !dFH.messages[0].content[0].text.includes(HIT_HEADER) && !dFH.messages[0].content[0].text.includes('首轮命中的事实条目'))
  check('first turn: hit block holds the fact, not the rule already in the snapshot', dFH.messages[1]?.source?.form === 'snapshot' &&
    dFH.messages[1].content[0].text.includes(HIT_HEADER) && dFH.messages[1].content[0].text.includes('首轮命中的事实条目') &&
    !dFH.messages[1].content[0].text.includes('首轮去重规则') && !dFH.messages[1].content[0].text.includes('===== 长期记忆 ====='))
  check('first turn: user message stays pristine', msgFH.content.length === 1 && msgFH.content[0].text === '雪鸮和白鲸')
  check('first-turn hit counts as use (#91)', dbFH.findById(factFH).row.hit_count === 1, String(dbFH.findById(factFH).row.hit_count))
  check('first-turn hit ids marked as seen', readSeen(wsFH, 's-firsthit-1', '.dsh-meow').has(factFH))
  check('first-turn hit logged with its stage', readFileSync(join(wsFH, '.dsh-meow', 'dream-debug.log'), 'utf8').includes('hit=yes stage=first'))
  // 同会话下一条消息：同样的词不再命中（已见去重），也不再重复快照
  const msgFH2 = userMsgOf('雪鸮和白鲸')
  const dFH2 = await runFH('s-firsthit-1', [msgFH2])
  check('after first turn: same words do not hit again', dFH2.messages.length === 1 && dFH2.messages[0] === msgFH2, shapeFH(dFH2))
  // 首条消息没有命中：只有快照，不多出命中块
  const msgFH3 = userMsgOf('今天天气怎么样')
  const dFH3 = await runFH('s-firsthit-3', [msgFH3])
  check('first turn without a hit injects the snapshot only', dFH3.messages.length === 2 && kindOf(dFH3.messages[0]) === 'initial' &&
    !dFH3.messages[0].content[0].text.includes(HIT_HEADER) && dFH3.messages[1] === msgFH3, shapeFH(dFH3))
  // 首条消息与插件通知同批到达：快照、命中都锚在真实用户消息前，不插到通知前
  const notifFH = { content: [{ type: 'text', text: 'The approval policy changed.' }], source: { kind: 'plugin', plugin: 'user-approval' } }
  const msgFH4 = userMsgOf('雪鸮和白鲸')
  const dFH4 = await runFH('s-firsthit-4', [notifFH, msgFH4])
  check('first turn with leading plugin notice: notice, snapshot, hit, user', dFH4.messages.length === 4 &&
    dFH4.messages[0] === notifFH && kindOf(dFH4.messages[1]) === 'initial' && kindOf(dFH4.messages[2]) === 'hit' && dFH4.messages[3] === msgFH4, shapeFH(dFH4))

  // 库里只有 fact、没有 soul（快照为 null）：首建提示未发过 → 提示优先、这一轮不跑命中；
  // 提示已记账 → 照常命中
  const wsFN = mkdtempSync(join(tmpdir(), 'mm-firsthit-nosoul-'))
  const dbFN = new MemoryDb(memoryDbPath(wsFN))
  dbFN.insert({ level: 'fact', content: '无 soul 库里的事实条目', project: null, keywords: ['雪鸮', '白鲸'], created_at: Date.now() })
  const runFN = async (sid) => {
    const m = userMsgOf('雪鸮和白鲸')
    const d = await preStep(
      { agent: { session: { header: { cwd: wsFN, id: sid }, events: [] }, steer: () => {} }, messages: [m], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [m] }),
    )
    return { d, m }
  }
  const n1 = await runFN('s-firsthit-nosoul-1')
  check('fresh soul-less db: first-create notice wins the first turn, no hit block', n1.d.messages.length === 2 &&
    n1.d.messages[0].source.form === 'notice' && !JSON.stringify(n1.d.messages).includes(HIT_HEADER) && n1.d.messages[1] === n1.m, shapeFH(n1.d))
  check('fresh soul-less db: first-create notice recorded', readSeen(wsFN, 's-firsthit-nosoul-1', '.dsh-meow').has('__firstCreateNotice__'))
  markAccessed(wsFN, 's-firsthit-nosoul-2', ['__firstCreateNotice__'], '.dsh-meow')
  const n2 = await runFN('s-firsthit-nosoul-2')
  check('fresh soul-less db: notice already sent → first turn hits without a snapshot', n2.d.messages.length === 2 &&
    kindOf(n2.d.messages[0]) === 'hit' && n2.d.messages[0].content[0].text.includes('无 soul 库里的事实条目') && n2.d.messages[1] === n2.m, shapeFH(n2.d))
  dbFH.close()
  dbFN.close()
}

// 恢复会话（进程重启后，日志已有历史用户消息）：快照不重复注入，命中链路照跑（第 N 条消息）
const resumeAgent = { session: { header: { cwd: ws, id: 'apply-session-resume' }, events: [events.userMsg('之前')] }, steer: () => {} }
setCurrentProject(ws, 'apply-session-resume', 'dsh', '.dsh-meow')
const resumeMsg = { content: [{ type: 'text', text: '测试关键词' }], source: { kind: 'user' } }
const decisionResume = await preStep(
  { agent: resumeAgent, messages: [resumeMsg], turn: 2, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [resumeMsg] }),
)
check('resumed session skips first snapshot, hit chain inserts independent snapshot', decisionResume.messages.length === 2 &&
  decisionResume.messages[0].source.form === 'snapshot' &&
  decisionResume.messages[0].content[0].text.includes('可能相关的记忆，仅供参考：') &&
  !decisionResume.messages[0].content[0].text.includes('===== 长期记忆 =====') &&
  decisionResume.messages[1] === resumeMsg && decisionResume.messages[1].content[0].text === '测试关键词')

// alpha.4 形态（Session.events 属性移除，ownEvents() 函数提供事件流）：
// 恢复会话的快照不重复注入、命中链路照跑——与 events 数组形态行为一致。
const alphaAgent = { session: { header: { cwd: ws, id: 'apply-session-alpha4' }, ownEvents: () => [events.userMsg('之前')] }, steer: () => {} }
setCurrentProject(ws, 'apply-session-alpha4', 'dsh', '.dsh-meow')
const alphaMsg = { content: [{ type: 'text', text: '测试关键词' }], source: { kind: 'user' } }
const decisionAlpha = await preStep(
  { agent: alphaAgent, messages: [alphaMsg], turn: 2, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [alphaMsg] }),
)
check('ownEvents-only session: resume skips snapshot, hit chain inserts independent snapshot', decisionAlpha.messages.length === 2 &&
  decisionAlpha.messages[0].source.form === 'snapshot' &&
  decisionAlpha.messages[0].content[0].text.includes('可能相关的记忆，仅供参考：') &&
  !decisionAlpha.messages[0].content[0].text.includes('===== 长期记忆 =====') &&
  decisionAlpha.messages[1] === alphaMsg && decisionAlpha.messages[1].content[0].text === '测试关键词')

// sessionEventsOf 兼容层单元测试：ownEvents() 优先 → events 回退 → 缺失 fail-closed
check('sessionEventsOf prefers ownEvents()', sessionEventsOf({ ownEvents: () => [1, 2], events: [9] }).length === 2)
check('sessionEventsOf falls back to events array', sessionEventsOf({ events: [1, 2, 3] }).length === 3)
check('sessionEventsOf fail-closed on missing both', sessionEventsOf({}).length === 0)
check('sessionEventsOf fail-closed on undefined session', sessionEventsOf(undefined).length === 0)

// 同会话第二次 pre-step（Set 命中）→ 零开销放行，不再注入（回归：防重复注入膨胀上下文）
const decisionA2 = await preStep(
  { agent: agentA, messages: [{ content: [{ type: 'text', text: '第二条消息' }], source: { kind: 'user' } }], turn: 2, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '第二条消息' }], source: { kind: 'user' } }] }),
)
check('no re-injection on second pre-step', decisionA2.messages[0].content.length === 1 &&
  decisionA2.messages[0].content[0].text === '第二条消息')

// 命中链路（独立于首轮注入）：每条用户消息都检索命中（top-K），seen 去重
setCurrentProject(ws, 'apply-session-1', 'dsh', '.dsh-meow')
const agentA3 = { session: { header: { cwd: ws, id: 'apply-session-1' }, events: [] }, steer: () => {} }
const decisionA3 = await preStep(
  { agent: agentA3, messages: [{ content: [{ type: 'text', text: '测试关键词' }], source: { kind: 'user' } }], turn: 3, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '测试关键词' }], source: { kind: 'user' } }] }),
)
check('per-message hit inserts independent snapshot', decisionA3.messages.length === 2 &&
  decisionA3.messages[0].source.kind === 'plugin:meow-memory' && decisionA3.messages[0].source.form === 'snapshot' &&
  decisionA3.messages[0].content[0].text.includes('可能相关的记忆，仅供参考：') &&
  !decisionA3.messages[0].content[0].text.includes('本轮用户prompt：') &&
  decisionA3.messages[0].content[0].text.includes('测试关键词修正') &&
  decisionA3.messages[1].source.kind === 'user' && decisionA3.messages[1].content[0].text === '测试关键词')
const decisionA4 = await preStep(
  { agent: agentA3, messages: [{ content: [{ type: 'text', text: '测试关键词' }], source: { kind: 'user' } }], turn: 4, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '测试关键词' }], source: { kind: 'user' } }] }),
)
check('seen dedup on repeated message', decisionA4.messages[0].content.length === 1)
// 工具轮（无用户消息）不触发命中
const decisionA5 = await preStep(
  { agent: agentA3, messages: [{ content: [{ type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }], source: { kind: 'assistant' } }], turn: 4, step: 2, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }], source: { kind: 'assistant' } }] }),
)
check('tool step skips hit chain', decisionA5.messages.length === 1 && decisionA5.messages[0].content.length === 1)

// 压缩重注入（v0.21.0）：pending 会话的用户消息轮 → 注入快照+项目全景；pending 清除
//（本库没有 fact/lesson 可命中，所以只有重注入块；重注入轮的命中正例见下方 v0.39.0 块）
const reinjAgent = { session: { header: { cwd: wsReinj, id: 's-reinj' }, events: [events.userMsg('更早')] }, steer: () => {} }
const reinjMsg = { content: [{ type: 'text', text: '压缩后的第一条消息' }], source: { kind: 'user' } }
const dReinj = await preStep(
  { agent: reinjAgent, messages: [reinjMsg], turn: 9, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [reinjMsg] }),
)
check('post-compaction reinjection injects snapshot + projects', dReinj.kind === 'enter' &&
  dReinj.messages.length === 2 &&
  dReinj.messages[0].source.kind === 'plugin:meow-memory' && dReinj.messages[0].source.form === 'snapshot' &&
  dReinj.messages[0].content[0].text.includes('===== 长期记忆 =====') &&
  dReinj.messages[0].content[0].text.includes('【会话已压缩】') &&
  dReinj.messages[0].content[0].text.includes('【项目：femo】') &&
  dReinj.messages[0].content[0].text.includes('femo 项目重注入全景条目') &&
  !dReinj.messages[0].content[0].text.includes('本轮用户prompt：') &&
  dReinj.messages[1] === reinjMsg && dReinj.messages[1].content[0].text === '压缩后的第一条消息')
check('reinjection preserves user text', dReinj.messages[1].content[0].text === '压缩后的第一条消息')
check('reinjection adds no hit block when nothing is hittable', !dReinj.messages[0].content[0].text.includes('可能相关的记忆，仅供参考：'))
check('reinjection clears pending', isReinjectPending(wsReinj, 's-reinj', '.dsh-meow') === false)
check('reinjection re-marks snapshot ids as injected', readSeen(wsReinj, 's-reinj', '.dsh-meow').size >= 2)
// 下一轮恢复正常：无重复重注入，命中链路照跑（库内无 fact/lesson → 无命中、无注入）
const dReinj2 = await preStep(
  { agent: reinjAgent, messages: [{ content: [{ type: 'text', text: '压缩后的第二条消息' }], source: { kind: 'user' } }], turn: 10, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '压缩后的第二条消息' }], source: { kind: 'user' } }] }),
)
check('turn after reinjection back to normal', dReinj2.messages[0].content.length === 1)
// pending 置位但工具轮（无用户消息）→ 不注入、不清待办
await handlers['session/event']({ id: 's-reinj3', header: { cwd: wsReinj } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c3', turn: null } })
const reinjAgent3 = { session: { header: { cwd: wsReinj, id: 's-reinj3' }, events: [] }, steer: () => {} }
const dToolPending = await preStep(
  { agent: reinjAgent3, messages: [{ content: [{ type: 'tool-call', id: 'c2', name: 'x', arguments: '{}' }], source: { kind: 'assistant' } }], turn: 2, step: 2, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'tool-call', id: 'c2', name: 'x', arguments: '{}' }], source: { kind: 'assistant' } }] }),
)
check('pending kept on tool-only step, no injection', dToolPending.messages[0].content.length === 1 && isReinjectPending(wsReinj, 's-reinj3', '.dsh-meow') === true)
// 子代理不参与压缩重注入
await handlers['session/event']({ id: 's-reinj4', header: { cwd: wsReinj } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c4', turn: null } })
const reinjAgentSub = { session: { header: { cwd: wsReinj, id: 's-reinj4', origin: 'subagent' }, events: [] }, steer: () => {} }
const dSubPending = await preStep(
  { agent: reinjAgentSub, messages: [{ content: [{ type: 'text', text: '子代理消息' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '子代理消息' }], source: { kind: 'user' } }] }),
)
check('no reinjection for subagent, pending kept', dSubPending.messages[0].content.length === 1 && isReinjectPending(wsReinj, 's-reinj4', '.dsh-meow') === true)
// 第三块 apply 级：pending + 本会话写过的记忆 → 注入含【本会话写过的记忆】段；written id 记入 injected
await handlers['session/event']({ id: 's-reinj5', header: { cwd: wsReinj } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c5', turn: null } })
const reinjRemember = tools.find((t) => t.name === 'memory_remember')
const reinjRememberCtx = { agent: { session: { header: { cwd: wsReinj, id: 's-reinj5' } } } }
const rReinj5 = await reinjRemember.execute({ content: '压缩前本会话写入的记忆', project: 'femo', keywords: ['压缩', '写入', '记忆', '回放', '第三块', '重注入', '痕迹', '测试'], importance: 1 }, reinjRememberCtx)
const reinjAgent5 = { session: { header: { cwd: wsReinj, id: 's-reinj5' }, events: [] }, steer: () => {} }
const dReinj5 = await preStep(
  { agent: reinjAgent5, messages: [{ content: [{ type: 'text', text: '第三块测试' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '第三块测试' }], source: { kind: 'user' } }] }),
)
check('reinjection includes written section (apply)', dReinj5.kind === 'enter' &&
  dReinj5.messages[0].content[0].text.includes('【本会话写过的记忆】') &&
  dReinj5.messages[0].content[0].text.includes('压缩前本会话写入的记忆'))
check('written ids re-marked as injected (apply)', readSeen(wsReinj, 's-reinj5', '.dsh-meow').has(rReinj5.id))
dbReinj.close()

// ── v0.39.0：压缩重注入轮同样跑命中链路——重注入块在前、命中块在后 ─────────────
{
  const HIT_HEADER = '可能相关的记忆，仅供参考：'
  const kindOf = (m) => (m.source?.sections?.[0] ? JSON.parse(m.source.sections[0].text).kind : m.source?.memory?.kind)
  const wsRH = mkdtempSync(join(tmpdir(), 'mm-reinj-hit-'))
  const dbRH = new MemoryDb(memoryDbPath(wsRH))
  dbRH.insert({ level: 'soul', content: '重注入命中测试 soul 条目' })
  const factRH = dbRH.insert({ level: 'fact', content: '重注入轮命中的事实条目', project: null, keywords: ['雪鸮', '白鲸'], created_at: Date.now() }).id
  // 压缩前这条已经命中注入过；压缩信号释放 seen → 重注入轮可以再进上下文
  markInjected(wsRH, 's-reinj-hit', [factRH], '.dsh-meow')
  await handlers['session/event']({ id: 's-reinj-hit', header: { cwd: wsRH } }, { type: 'compaction/summary', time: Date.now() })
  await handlers['session/event']({ id: 's-reinj-hit', header: { cwd: wsRH } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c-hit', turn: null } })
  const agentRH = { session: { header: { cwd: wsRH, id: 's-reinj-hit' }, events: [events.userMsg('更早')] }, steer: () => {} }
  const msgRH = { content: [{ type: 'text', text: '雪鸮和白鲸' }], source: { kind: 'user' } }
  const dRH = await preStep(
    { agent: agentRH, messages: [msgRH], turn: 9, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [msgRH] }),
  )
  const shapeRH = JSON.stringify(dRH.messages.map((m) => [m.source?.kind, kindOf(m)]))
  check('post-compaction turn: reinjection block first, keyword hit second, user message last', dRH.kind === 'enter' &&
    dRH.messages.length === 3 && kindOf(dRH.messages[0]) === 'reinjection' && kindOf(dRH.messages[1]) === 'hit' && dRH.messages[2] === msgRH, shapeRH)
  check('post-compaction turn: reinjection block unchanged by the hit chain', dRH.messages[0]?.content[0].text.includes('===== 长期记忆 =====') &&
    dRH.messages[0].content[0].text.includes('重注入命中测试 soul 条目') && !dRH.messages[0].content[0].text.includes(HIT_HEADER))
  check('post-compaction turn: hit block re-delivers the entry seen before compaction', dRH.messages[1]?.content[0].text.includes(HIT_HEADER) &&
    dRH.messages[1].content[0].text.includes('重注入轮命中的事实条目') && !dRH.messages[1].content[0].text.includes('===== 长期记忆 ====='))
  check('post-compaction hit logged with its stage', readFileSync(join(wsRH, '.dsh-meow', 'dream-debug.log'), 'utf8').includes('hit=yes stage=reinject'))
  check('post-compaction turn: pending cleared', isReinjectPending(wsRH, 's-reinj-hit', '.dsh-meow') === false)
  check('post-compaction turn: hit id back in seen', readSeen(wsRH, 's-reinj-hit', '.dsh-meow').has(factRH))
  // 下一轮恢复正常：不重复重注入，同样的词不再命中
  const msgRH2 = { content: [{ type: 'text', text: '雪鸮和白鲸' }], source: { kind: 'user' } }
  const dRH2 = await preStep(
    { agent: agentRH, messages: [msgRH2], turn: 10, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [msgRH2] }),
  )
  check('turn after post-compaction hit is back to normal', dRH2.messages.length === 1 && dRH2.messages[0] === msgRH2, JSON.stringify(dRH2.messages.map((m) => [m.source?.kind, kindOf(m)])))
  // 没有可重注入的内容（库无快照正文、无项目、无写入）：重注入块为 null，命中块照插
  const wsRH2 = mkdtempSync(join(tmpdir(), 'mm-reinj-hit-only-'))
  const dbRH2 = new MemoryDb(memoryDbPath(wsRH2))
  dbRH2.insert({ level: 'fact', content: '只有事实的库里的条目', project: null, keywords: ['雪鸮', '白鲸'], created_at: Date.now() })
  await handlers['session/event']({ id: 's-reinj-hit-only', header: { cwd: wsRH2 } }, { type: 'compaction/end', time: Date.now(), data: { compactionId: 'c-only', turn: null } })
  const msgRH3 = { content: [{ type: 'text', text: '雪鸮和白鲸' }], source: { kind: 'user' } }
  const dRH3 = await preStep(
    { agent: { session: { header: { cwd: wsRH2, id: 's-reinj-hit-only' }, events: [events.userMsg('更早')] }, steer: () => {} }, messages: [msgRH3], turn: 9, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [msgRH3] }),
  )
  check('post-compaction turn with nothing to re-inject still runs the hit chain', dRH3.messages.length === 2 &&
    kindOf(dRH3.messages[0]) === 'hit' && dRH3.messages[0].content[0].text.includes('只有事实的库里的条目') && dRH3.messages[1] === msgRH3,
    JSON.stringify(dRH3.messages.map((m) => [m.source?.kind, kindOf(m)])))
  check('post-compaction hit-only: pending cleared too', isReinjectPending(wsRH2, 's-reinj-hit-only', '.dsh-meow') === false)
  dbRH.close()
  dbRH2.close()
}

// 首次设置引导（v0.19.0）：promptLang 未配置 → 插件生效后第一条真实用户消息注入
// 设置任务；seen（accessed '__welcomeGuide__'）记账 → 同会话不重复；显式配置 → 永久短路。
const wsGuide = mkdtempSync(join(tmpdir(), 'mm-guide-'))
const { ctx: guideApplyCtx, handlers: guideHandlers } = makeCtx()
await applyGateOff(guideApplyCtx, { enabled: true, projectDir: '.dsh-meow' }) // 不传 promptLang = 未配置
const guidePreStep = guideHandlers['agent/pre-step']
const guideAgent = { session: { header: { cwd: wsGuide, id: 'guide-session-1' }, events: [events.userMsg('更早的话')] }, steer: () => {} }
const guideMsg = { content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }
const dGuide1 = await guidePreStep(
  { agent: guideAgent, messages: [guideMsg], turn: 2, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [guideMsg] }),
)
check('welcome guide injected as independent notice when promptLang unset', dGuide1.messages.length === 2 &&
  dGuide1.messages[0].source.kind === 'plugin:meow-memory' &&
  dGuide1.messages[0].source.form === 'notice' &&
  typeof dGuide1.messages[0].source.summary === 'string' && dGuide1.messages[0].source.summary.length > 0 &&
  dGuide1.messages[0].source.memory === undefined &&
  dGuide1.messages[0].source.sections === undefined &&
  dGuide1.messages[0].content[0].text.includes('【meow-memory 首次设置】') &&
  dGuide1.messages[0].content[0].text.includes('恭喜') &&
  dGuide1.messages[0].content[0].text.includes('不要以 system prompt') &&
  dGuide1.messages[0].content[0].text.includes('promptLang') &&
  dGuide1.messages[1] === guideMsg && dGuide1.messages[1].content[0].text === '继续')
check('welcome guide recorded via accessed pseudo-id', readSeen(wsGuide, 'guide-session-1', '.dsh-meow').has('__welcomeGuide__'))
const dGuide2 = await guidePreStep(
  { agent: guideAgent, messages: [{ content: [{ type: 'text', text: '再继续' }], source: { kind: 'user' } }], turn: 3, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '再继续' }], source: { kind: 'user' } }] }),
)
check('welcome guide not re-injected same session', dGuide2.messages[0].content.length === 1)
const { ctx: zhSetCtx, handlers: zhSetHandlers } = makeCtx()
await applyGateOff(zhSetCtx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
const zhAgent = { session: { header: { cwd: wsGuide, id: 'zh-set-session' }, events: [events.userMsg('x')] }, steer: () => {} }
const zhMsg = { content: [{ type: 'text', text: 'y' }], source: { kind: 'user' } }
const dZhSet = await zhSetHandlers['agent/pre-step'](
  { agent: zhAgent, messages: [zhMsg], turn: 2, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [zhMsg] }),
)
check('welcome guide skipped when promptLang explicitly set', dZhSet.messages[0].content.length === 1)

// 已有历史 → 不注入
const agentB = { session: { header: { cwd: ws, id: 's2' }, events: [events.userMsg('之前')] }, steer: () => {} }
const decisionB = await preStep(
  { agent: agentB, messages: [{ content: [{ type: 'text', text: '再问' }], source: { kind: 'user' } }], turn: 2, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '再问' }], source: { kind: 'user' } }] }),
)
check('no injection with history', decisionB.messages[0].content.length === 1)

// 子代理（origin === 'subagent'，dsh 权威标记）→ 不注入
const agentC = { session: { header: { cwd: ws, id: 's3', parentSession: 'x', origin: 'subagent' }, events: [] }, steer: () => {} }
const decisionC = await preStep(
  { agent: agentC, messages: [{ content: [{ type: 'text', text: '嗨' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '嗨' }], source: { kind: 'user' } }] }),
)
check('no injection for subagent', decisionC.messages[0].content.length === 1)

// 回归（真机 2026-08-17）：GUI fork/续写的主会话有 parentSession 但无 origin——不是子代理，必须注入
const agentFork = { session: { header: { cwd: ws, id: 's-fork', parentSession: 's-parent' }, events: [] }, steer: () => {} }
const forkMsg = { content: [{ type: 'text', text: 'fork 会话的首条消息' }], source: { kind: 'user' } }
const decisionFork = await preStep(
  { agent: agentFork, messages: [forkMsg], turn: 1, step: 1, signal: new AbortController().signal },
  async () => ({ kind: 'enter', messages: [forkMsg] }),
)
check('fork session (parentSession without origin) still injects', decisionFork.kind === 'enter' &&
  decisionFork.messages.length === 2 &&
  decisionFork.messages[0].source.form === 'snapshot' &&
  decisionFork.messages[0].content[0].text.includes('===== 长期记忆 =====') &&
  decisionFork.messages[1] === forkMsg && decisionFork.messages[1].content[0].text === 'fork 会话的首条消息')

// ── #120 整理轮步数硬上限（pre-step 闸门）────────────────────────────────────
{
  const wsCap = mkdtempSync(join(tmpdir(), 'mm-step-cap-'))
  const dbCap = getDb(wsCap, '.dsh-meow')
  const capDebug = join(wsCap, '.dsh-meow', 'dream-debug.log')
  const capAgent = { session: { id: 's-cap', header: { cwd: wsCap, id: 's-cap' } }, steer: () => {} }
  const capSignal = () => new AbortController().signal
  // 预置活跃 dream 租约：硬熔断时 handleMemoryTurnFailure 计数 + 释放
  dbCap.claimDream('s-cap', 'cap-owner', Date.now(), 30 * 60_000)
  check('#120 前置：租约已 claim', dbCap.getDreamLease('s-cap') !== null)

  const capRun = async () => preStep(
    { agent: capAgent, signal: capSignal() },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const capOutcome = async () => (await capRun().then(() => 'ok', (e) => `threw: ${String(e?.message ?? e).slice(0, 40)}`))

  // 组预算从 marker 落盘起算：turn/start 重置 → marker 指令消息 → isPluginTurn=true + 计数清零
  handlers['session/event'](capAgent.session, { type: 'turn/start', data: {} })
  handlers['session/event'](capAgent.session, { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 整理任务' }] } })

  // 前 30 步全部放行且无提醒注入（最后一步的返回值顺带验证）
  let capThrew = false
  let capLast = null
  for (let i = 1; i <= 30; i++) {
    capLast = await capRun().then(
      (r) => r,
      (e) => `threw: ${String(e?.message ?? e)}`,
    )
    if (typeof capLast === 'string') { capThrew = true; break }
  }
  check('#120 前 30 步全部放行', capThrew === false)
  check('#120 前 30 步无提醒注入', capLast !== null && typeof capLast !== 'string' && capLast.messages.length === 0)

  // 第 31 步：放行 + request-scoped 收尾提醒注入
  const step31 = await preStep(
    { agent: capAgent, signal: capSignal() },
    async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '继续整理' }] }] }),
  )
  check('#120 第 31 步注入收尾提醒', step31.messages.length === 2 && step31.messages[1].content[0].text.includes('步上限') && step31.messages[1].source.kind === 'plugin:meow-memory', JSON.stringify(step31.messages.map((m) => m.content?.[0]?.text)))
  check('#120 提醒日志落 dream-debug.log', existsSync(capDebug) && readFileSync(capDebug, 'utf8').includes('step-cap steer'))

  // 32–36 步放行（GRACE 窗口），36 之后硬熔断
  let capGraceOk = true
  for (let i = 32; i <= 36; i++) {
    const r = await capOutcome()
    if (r !== 'ok') { capGraceOk = false; break }
  }
  check('#120 GRACE 窗口（32–36）放行', capGraceOk === true)
  let nextCalls = 0
  const capAbort = await preStep(
    { agent: capAgent, signal: capSignal() },
    async () => { nextCalls++; return { kind: 'enter', messages: [] } },
  ).then(() => 'ok', (e) => `threw: ${String(e?.message ?? e).slice(0, 200)}`)
  check('#120 第 37 步硬熔断抛错', capAbort.startsWith('threw') && capAbort.includes('步数硬上限'), capAbort)
  check('#120 熔断时 next() 未被调用（本步请求未发生）', nextCalls === 0)
  check('#120 熔断计入失败并释放租约', dbCap.getDreamLease('s-cap') === null)
  check('#120 熔断日志落 dream-debug.log', readFileSync(capDebug, 'utf8').includes('step-cap abort'))

  // 熔断闩：后续 pre-step 继续拒绝（防宿主不因抛错收轮时循环重启预算）
  const capLatch = await capOutcome()
  check('#120 熔断闩：后续步继续拒绝', capLatch.startsWith('threw') && capLatch.includes('步数硬上限'), capLatch)

  // marker 消息再次落盘 = 组边界 → 预算重置，放行恢复
  handlers['session/event'](capAgent.session, { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 下一组' }] } })
  check('#120 marker 重置后放行恢复', (await capOutcome()) === 'ok')

  // turn/start 也重置：正常轮零影响（含 kind='user' 引用 marker 文本的安全检查）
  handlers['session/event'](capAgent.session, { type: 'turn/start', data: {} })
  handlers['session/event'](capAgent.session, { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 用户引用', }], source: { kind: 'user' } } })
  let capNormalOk = true
  for (let i = 0; i < 40; i++) {
    if ((await capOutcome()) !== 'ok') { capNormalOk = false; break }
  }
  check('#120 普通轮（用户消息引用 marker 文本）不计数不熔断', capNormalOk === true)

  closeAllDbs() // Windows 文件锁
  rmSync(wsCap, { recursive: true, force: true })
}

// ── #138 真用户插话解除整理轮步数上限 ───────────────────────────────────────
// 报告人场景：整理/反思轮跑到一半用户插话接着干自己的活，那批工具步仍被算进
// 「整理轮预算」——第 31 步被塞「立即收尾」，第 37 步直接 throw 熔断用户任务。
// 判据：turn/start 后出现 source.kind='user' 的消息 → 本轮不再是插件轮，上限不再生效。
{
  const wsU = mkdtempSync(join(tmpdir(), 'mm-step-user-'))
  const dbU = getDb(wsU, '.dsh-meow')
  const uAgent = { session: { id: 's-user', header: { cwd: wsU, id: 's-user' } }, steer: () => {} }
  const uRun = () => preStep({ agent: uAgent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  const uOutcome = () => uRun().then((r) => ({ kind: 'ok', r }), (e) => ({ kind: 'threw', e }))
  dbU.claimDream('s-user', 'user-owner', Date.now(), 30 * 60_000)

  handlers['session/event'](uAgent.session, { type: 'turn/start', data: {} })
  handlers['session/event'](uAgent.session, { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 整理任务' }] } })
  let uPre = true
  for (let i = 0; i < 29; i++) if ((await uOutcome()).kind !== 'ok') { uPre = false; break }
  check('#138 前置：整理轮前 29 步放行（上限仍然生效的基线）', uPre === true)

  // 真用户插话（source.kind='user'）→ 本轮归属交给用户
  handlers['session/event'](uAgent.session, { type: 'user/message', data: { content: [{ type: 'text', text: '等一下，先把用户这个 bug 修完' }], source: { kind: 'user' } } })

  // 用户的长任务继续跑 40 步：不该再注入收尾提醒，也不该熔断
  let uThrew = false
  let uInjected = 0
  for (let i = 0; i < 40; i++) {
    const r = await uOutcome()
    if (r.kind !== 'ok') { uThrew = true; break }
    uInjected += r.r.messages.length
  }
  check('#138 用户插话后 40 步不再熔断', uThrew === false)
  check('#138 用户插话后不再注入收尾提醒', uInjected === 0, `injected=${uInjected}`)
  check('#138 用户插话后 dream 租约未被熔断清掉', dbU.getDreamLease('s-user') !== null)

  // 同轮里下一组 dream marker 到达：不许把用户轮拉回插件轮
  handlers['session/event'](uAgent.session, { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 下一组' }] } })
  let uThrew2 = false
  for (let i = 0; i < 40; i++) if ((await uOutcome()).kind !== 'ok') { uThrew2 = true; break }
  check('#138 同轮后续 marker 不把用户轮拉回插件轮（仍不熔断）', uThrew2 === false)

  closeAllDbs() // Windows 文件锁
  rmSync(wsU, { recursive: true, force: true })
}

// ── #148 整理轮工具被宿主环境整批拒绝 → 首次命中即止损 ────────────────────────
// 报告人现场（0.35.0）：主上下文 ~81 万 token + 自动审查 → 审查器请求越窗，dream 的
// 每个工具调用在执行前就被拒（AUTO_REVIEW_FAILED）；模型把失败当普通结果换着法子重试，
// 每组 30 步、三组 ≈ 10 分钟、99 次调用零执行。此前插件的 context-window 止损只挂在
// turn/end 的 error 上，这种「每个工具各自失败、整轮正常收尾」的形状完全够不着。
// 止损：整理轮里 tool/result 首次命中 → 封存租约（不计数、不推进下一组）+ 还原主模型；
// 下一个 pre-step 直接拒绝本步；普通用户轮 / 用户已接手的轮不受影响。
{
  const { isReviewOverflowResult, advanceDream } = await import('./lib/index.js')
  const ws148 = mkdtempSync(join(tmpdir(), 'mm-148-'))
  const db148 = getDb(ws148, '.dsh-meow')
  const dbg148 = join(ws148, '.dsh-meow', 'dream-debug.log')
  let steers148 = 0
  const a148 = { session: { id: 's-148', header: { cwd: ws148, id: 's-148' } }, steer: () => { steers148++ } }
  let next148 = 0
  const run148 = () => preStep({ agent: a148, signal: new AbortController().signal }, async () => { next148++; return { kind: 'enter', messages: [] } })
    .then(() => 'ok', (e) => `threw: ${String(e?.message ?? e)}`)
  // dsh 0.3.0-rc.4 实读：dsh-tools 把 pre-execute 的 deny 落成 tool/result（正文 + error.info）
  const rejectResult = (detail = 'CONTEXT_WINDOW_EXCEEDED: input 1069403 tokens exceeds the window') => ({
    type: 'tool/result',
    data: {
      turn: 1,
      step: 3,
      message: { role: 'tool', content: [{ type: 'text', text: `Error: Auto review of tool "memory_search" failed; its body was not executed: auto-review: reviewer ended with error ${detail}` }], isError: true },
      error: { name: 'AutoReviewFailedError', code: 'AUTO_REVIEW_FAILED' },
    },
  })
  const markerMsg = (marker = 'dream') => ({ type: 'user/message', data: { content: [{ type: 'text', text: `[meow-memory-${marker}] 整理任务` }] } })

  // 识别形状
  check('#148 识别 auto-review 超窗拒绝', isReviewOverflowResult(rejectResult().data) === true)
  check('#148 旧宿主把完整 error 落进 data.error 也认', isReviewOverflowResult({ ...rejectResult().data, error: { message: 'x', info: { name: 'AutoReviewFailedError', code: 'AUTO_REVIEW_FAILED' } } }) === true)
  check('#148 审查器的其他失败（可能瞬态）不止损', isReviewOverflowResult(rejectResult('RATE_LIMITED: retry later').data) === false)
  check('#148 正常的审查拒绝不止损', isReviewOverflowResult({ message: { content: [{ type: 'text', text: 'Error: Auto review denied tool "bash"' }] } }) === false)
  check('#148 普通工具报错不误伤', isReviewOverflowResult({ message: { content: [{ type: 'text', text: 'Error: CONTEXT_WINDOW_EXCEEDED' }] }, error: { name: 'ContextWindowError', code: 'CONTEXT_WINDOW_EXCEEDED' } }) === false)
  check('#148 空数据不抛', isReviewOverflowResult(undefined) === false && isReviewOverflowResult(null) === false)

  db148.claimDream('s-148', 'owner-148', Date.now(), 30 * 60_000)
  check('#148 前置：租约已 claim', db148.getDreamLease('s-148') !== null)

  // 普通用户轮里同样的报错：不止损、不动租约
  handlers['session/event'](a148.session, { type: 'turn/start', data: {} })
  handlers['session/event'](a148.session, events.userMsg('继续'))
  handlers['session/event'](a148.session, rejectResult())
  check('#148 普通用户轮的同类报错不止损', (await run148()) === 'ok' && db148.getDreamLease('s-148') !== null)

  // 整理轮：拒绝结果到达前照常放行
  handlers['session/event'](a148.session, { type: 'turn/start', data: {} })
  handlers['session/event'](a148.session, markerMsg())
  check('#148 止损前放行', (await run148()) === 'ok')

  // 首个被拒结果到达 → 封存租约（不计数、不释放待重试）
  handlers['session/event'](a148.session, rejectResult())
  const win148 = db148.getWindow('s-148')
  check('#148 首次命中即封存租约（不推进下一组）', db148.getDreamLease('s-148') === null && win148 !== undefined && win148.last_dream_time !== null, JSON.stringify(win148))
  check('#148 封存日志落 dream-debug.log', existsSync(dbg148) && readFileSync(dbg148, 'utf8').includes('host-reject'))
  advanceDream(a148, '.dsh-meow') // 收尾逻辑照常被 turn-stopping 调用：租约已封存 → 不 steer 下一组
  check('#148 封存后收尾逻辑不再推进下一组', steers148 === 0)

  // 下一个 pre-step 直接拒绝本步（请求不发生）；闩保持
  next148 = 0
  const after148 = await run148()
  check('#148 下一步 pre-step 直接拒绝', after148.startsWith('threw') && after148.includes('#148'), after148)
  check('#148 拒绝时 next() 未被调用（本步请求未发生）', next148 === 0)
  check('#148 闩保持：后续步继续拒绝', (await run148()).startsWith('threw'))

  // 重复事件幂等；turn/end error 到达时租约已封存 → 失败分支 'none'，不抛、不重复计数
  handlers['session/event'](a148.session, rejectResult())
  check('#148 重复事件幂等', (await run148()).startsWith('threw'))
  handlers['session/event'](a148.session, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '[meow-memory] 整理轮的工具被宿主在执行前拒绝 (#148)' } } } })
  check('#148 turn/end error 分支幂等（租约仍为空、不抛）', db148.getDreamLease('s-148') === null)

  // 新轮重置
  handlers['session/event'](a148.session, { type: 'turn/start', data: {} })
  check('#148 新轮重置后放行', (await run148()) === 'ok')

  // 用户已接手的轮（#138）：拒绝结果不止损
  handlers['session/event'](a148.session, { type: 'turn/start', data: {} })
  handlers['session/event'](a148.session, markerMsg())
  handlers['session/event'](a148.session, events.userMsg('等一下，先处理用户这个 bug'))
  handlers['session/event'](a148.session, rejectResult())
  check('#148 用户已接手的轮不止损', (await run148()) === 'ok')

  // 反思轮（无租约）：闩照常生效
  handlers['session/event'](a148.session, { type: 'turn/start', data: {} })
  handlers['session/event'](a148.session, markerMsg('reflect'))
  handlers['session/event'](a148.session, rejectResult())
  check('#148 反思轮（无租约）同样中止', (await run148()).startsWith('threw'))

  closeAllDbs() // Windows 文件锁
  rmSync(ws148, { recursive: true, force: true })
}

// ── #149 reflectTurns 上限 50 → 500（默认值 7 不变）────────────────────────────
// 报告人 19 天实测：现场开发环境一个 turn 动辄上百次工具调用，上限 50 顶格时仍有 35.8%
// 的 turn 触发反思。只放宽可配范围。
{
  const { Config } = await import('./lib/index.js')
  const parse149 = (n) => {
    try {
      const out = Config({ enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', reflectTurns: n })
      const v = typeof out?.get === 'function' ? out.get() : out
      return String(v.reflectTurns)
    } catch (e) { return `threw: ${String(e?.message ?? e).slice(0, 60)}` }
  }
  check('#149 reflectTurns=120 可配置', parse149(120) === '120', parse149(120))
  check('#149 reflectTurns=500 可配置（新上限）', parse149(500) === '500', parse149(500))
  check('#149 reflectTurns=501 仍被拒', parse149(501).startsWith('threw'), parse149(501))
  check('#149 默认值 7 不变', parse149(undefined) === '7', parse149(undefined))
}

// ── #123 id 回执完整化 + 读路径歧义守卫 ─────────────────────────────────────
{
  const ws123 = mkdtempSync(join(tmpdir(), 'mm-id123-'))
  const db123 = new MemoryDb(memoryDbPath(ws123))
  const mod123 = await import('./lib/index.js')
  const registered123 = []
  mod123.registerMemoryTools((t) => registered123.push(t), '.dsh-meow')
  const byName123 = Object.fromEntries(registered123.map((t) => [t.name, t]))
  const sid123 = 'session-abc12345-1111-2222-3333-444444444444'
  const exec123 = () => ({ agent: { session: { header: { id: sid123, cwd: ws123 } } } })

  // 两条共享 8 位前缀的条目（#123 报告人本机真实碰撞形态：22ms 内连续写入）
  const idA = '0mwq4qep5-577a2109e8884b819ad9ba847a'
  const idB = '0mwq4qepr-95f99c961f4b440e93990dc6a6'
  const ins123 = 'INSERT INTO fact (id, title, content, importance, keywords, status, source_session, created_at, updated_at, project) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  db123.db.prepare(ins123).run(idA, null, 'A 的内容：dsh-plugin-mesh 委派说明', 2, '[]', 'active', null, 1000, 1000, null)
  db123.db.prepare(ins123).run(idB, null, 'B 的内容：mesh_run 异步语义', 2, '[]', 'active', null, 1000, 1002, null)

  // 回执给完整 id（E2：remember 回执不再截断）
  const r123 = await byName123.memory_remember.execute({ content: 'meow 记忆条目 C', project: 'p', keywords: ['k'], importance: 2 }, exec123())
  check('#123 remember 返回完整 id', typeof r123.id === 'string' && r123.id.length === 36, r123.id)
  const render123 = byName123.memory_remember.output.render([], r123)
  check('#123 remember 渲染含完整 id', typeof render123[0]?.text === 'string' && render123[0].text.includes(r123.id))

  // E4：读歧义 → 只回候选完整 id，不猜内容（本次最危险的静默错读）
  const read123 = await byName123.memory_read.execute({ id: '0mwq4qep' }, exec123())
  check('#123 读歧义返回候选列表', read123.found === true && Array.isArray(read123.ambiguous) && read123.ambiguous.length === 2 && read123.ambiguous.every((a) => a.id.length === 36))
  check('#123 读歧义不含猜测内容', read123.content === undefined && read123.id === undefined)
  const readRender123 = byName123.memory_read.output.render([], read123)
  check('#123 读歧义渲染列候选完整 id 且不含内容', typeof readRender123[0]?.text === 'string'
    && readRender123[0].text.includes(idA) && readRender123[0].text.includes(idB) && !readRender123[0].text.includes('A 的内容'), readRender123[0]?.text?.slice(0, 80))

  // 完整 id 读 → 正常返回
  const readFull123 = await byName123.memory_read.execute({ id: idA }, exec123())
  check('#123 完整 id 读正常返回', readFull123.found === true && readFull123.id === idA && readFull123.content.includes('A 的内容'))

  // E5：update 歧义报错列全部候选完整 id（打破「守卫要求完整 id 但没人给完整 id」的死结）
  let updErr123 = null
  try { await byName123.memory_update.execute({ id: '0mwq4qep', importance: 3 }, exec123()) } catch (e) { updErr123 = e }
  check('#123 update 歧义报错列完整 id', updErr123 !== null && String(updErr123.message).includes(idA) && String(updErr123.message).includes(idB), String(updErr123?.message ?? '').slice(0, 120))

  // find_similar 同守卫
  let fsErr123 = null
  try { await byName123.memory_find_similar.execute({ id: '0mwq4qep' }, exec123()) } catch (e) { fsErr123 = e }
  check('#123 find_similar 歧义报错列完整 id', fsErr123 !== null && String(fsErr123.message).includes(idA) && String(fsErr123.message).includes(idB), String(fsErr123?.message ?? '').slice(0, 120))

  // find_similar 完整 id 正常路径
  const fs123r = await byName123.memory_find_similar.execute({ id: idA, k: 1 }, exec123())
  check('#123 find_similar 完整 id 正常返回', Array.isArray(fs123r.hits) && fs123r.hits.every((h) => h.id.length === 36))

  // search 渲染完整 id（回归确认：search 一直是完整 id，保持不变）
  const sr123 = byName123.memory_search.output.render([], { hits: [{ id: idA, level: 'fact', content: '内容预览', updated_at: Date.now(), project: null }] })
  check('#123 search 渲染完整 id（回归）', sr123.some((b) => typeof b.text === 'string' && b.text.includes(idA)))

  closeAllDbs() // Windows 文件锁
  db123.close()
  rmSync(ws123, { recursive: true, force: true })
}

// ── #122 中文命中链路准入（宁缺毋滥）────────────────────────────────────────
{
  const ws122 = mkdtempSync(join(tmpdir(), 'mm-hit122-'))
  const db122 = new MemoryDb(memoryDbPath(ws122))
  db122.insert({ level: 'fact', content: '渲染函数的坐标旋转实现说明', project: null, keywords: ['棋子本体', '旋转'], importance: 1 })
  db122.insert({ level: 'fact', content: '间距参数说明', project: null, keywords: ['15', '间距'], importance: 1 })
  db122.insert({ level: 'fact', content: '口径规则说明', project: null, keywords: ['拍板', '细说'], importance: 1 })
  db122.insert({ level: 'fact', content: '权限配置说明', project: null, keywords: ['自己建房', '权限'], importance: 1 })

  // 复现 1：跨词假 bigram（格子本身×棋子本体→「子本」），期望不命中
  const c1 = buildHitInjection(db122, ws122, 's122-1', '格子本身要不要改', { hitTopK: 3 }, '.dsh-meow')
  check('#122 跨词假 bigram 不命中', c1 === null, JSON.stringify(c1))

  // 复现 2：纯数字 token（15）不参与命中
  const c2 = buildHitInjection(db122, ws122, 's122-2', '改成15', { hitTopK: 3 }, '.dsh-meow')
  check('#122 纯数字不命中', c2 === null, JSON.stringify(c2))

  // 复现 3：领域流程词（拍板/细说）内置表不拦（keyword 双词全命中走 ≥2 通道）→ 配置扩展拦截
  const c3a = buildHitInjection(db122, ws122, 's122-3', '剩下的详细说明让我拍板', { hitTopK: 3 }, '.dsh-meow')
  check('#122 内置表不拦领域词（≥2 交集放行）', c3a !== null, JSON.stringify(c3a))
  const c3b = buildHitInjection(db122, ws122, 's122-3b', '剩下的详细说明让我拍板', { hitTopK: 3, hitStopwords: ['拍板', '细说'] }, '.dsh-meow')
  check('#122 hitStopwords 配置拦下领域流程词', c3b === null, JSON.stringify(c3b))

  // 报告人实例 2：自己（功能词）+ 数字碎片（3/2）——无任何有效交集
  const c4 = buildHitInjection(db122, ws122, 's122-4', '往自己象限平移一点点', { hitTopK: 3 }, '.dsh-meow')
  check('#122 功能词/数字碎片不命中', c4 === null, JSON.stringify(c4))

  // 正向回归：真话题多 token 交集仍命中
  const ok1 = buildHitInjection(db122, ws122, 's122-ok1', '棋子本体旋转怎么调整', { hitTopK: 3 }, '.dsh-meow')
  check('#122 真话题多 token 仍命中', ok1 !== null && ok1.injectedIds.length === 1, JSON.stringify(ok1))

  // 正向回归（#126 规则 D 更新）：2 字关键词完整命中不再构成单点放行（df/idf 实测
  // 分不出通用词与专有词的完整命中——完整命中通道整体砍掉，宁缺毋滥）
  const ok2 = buildHitInjection(db122, ws122, 's122-ok2', '旋转要调整一下', { hitTopK: 3 }, '.dsh-meow')
  check('#126 2 字关键词单点完整命中转为拦截', ok2 === null, JSON.stringify(ok2))

  // #103 回归：单字符关键词不被 "A，A3" 命中
  const c103 = buildHitInjection(db122, ws122, 's122-103', 'A，A3', { hitTopK: 3 }, '.dsh-meow')
  check('#103 回归：单字符不命中', c103 === null, JSON.stringify(c103))

  db122.close()
  rmSync(ws122, { recursive: true, force: true })
}

// ── #126 准入门槛规则 D（按关键词个数计）+ 停用词按词展开 + 写入侧 df 提示 ──
{
  const ws126 = mkdtempSync(join(tmpdir(), 'mm-rule126-'))
  const db126 = new MemoryDb(memoryDbPath(ws126))
  db126.insert({ level: 'fact', content: '排版问题排查手册', project: null, keywords: ['看起来像排版问题'], importance: 1 })
  db126.insert({ level: 'fact', content: '画布重绘性能说明', project: null, keywords: ['重画'], importance: 1 })
  db126.insert({ level: 'fact', content: 'Excel 批量加列步骤', project: null, keywords: ['测试一轮'], importance: 1 })
  db126.insert({ level: 'fact', content: '闪现落点规则说明', project: null, keywords: ['闪现落点', '禁止闪现格'], importance: 1 })
  db126.insert({ level: 'fact', content: '喵版端口约定', project: null, keywords: ['3081'], importance: 1 })
  db126.insert({ level: 'fact', content: '暂停重启操作手册', project: null, keywords: ['暂停重启DSH'], importance: 1 })
  db126.insert({ level: 'fact', content: '展开对照条目', project: null, keywords: ['看起来', '重画'], importance: 1 })

  // 报告人复现 1：三字词自带 2 token（看起来→看起+起来），按关键词个数计 → 1 个关键词 → 拦
  const r1 = buildHitInjection(db126, ws126, 's126-1', '看起来应该修好了', { hitTopK: 3 }, '.dsh-meow')
  check('#126 复现1 三字词双 bigram 不再满足门槛', r1 === null, JSON.stringify(r1))

  // 复现 2：2 字关键词完整命中不再构成单点放行
  const r2 = buildHitInjection(db126, ws126, 's126-2', '用新 LoRA 重画一下这张', { hitTopK: 3 }, '.dsh-meow')
  check('#126 复现2 2字关键词完整命中拦截', r2 === null, JSON.stringify(r2))

  // 复现 3：多字关键词完整命中单点同样拦截
  const r3 = buildHitInjection(db126, ws126, 's126-3', '顺手测试一轮链路是否通畅', { hitTopK: 3 }, '.dsh-meow')
  check('#126 复现3 多字关键词完整命中单点拦截', r3 === null, JSON.stringify(r3))

  // 对照 4：两个不同关键词各命中 → 放行
  const r4 = buildHitInjection(db126, ws126, 's126-4', '闪现落点被禁止闪现格挡住就不能过去', { hitTopK: 3 }, '.dsh-meow')
  check('#126 对照4 双关键词放行', r4 !== null && r4.injectedIds.length === 1, JSON.stringify(r4))

  // 对照 5：标识符（≥3 字符 token）任一命中即放行
  const r5 = buildHitInjection(db126, ws126, 's126-5', '3081 端口又被占了', { hitTopK: 3 }, '.dsh-meow')
  check('#126 对照5 标识符锚放行', r5 !== null && r5.injectedIds.length === 1, JSON.stringify(r5))

  // 「任一」口径：混合命中（bigram + ASCII token dsh）不被「唯一」条件误杀
  const r6 = buildHitInjection(db126, ws126, 's126-6', '暂停一下，我需要重启dsh', { hitTopK: 3 }, '.dsh-meow')
  check('#126 任一标识符锚放行混合命中', r6 !== null && r6.injectedIds.length === 1, JSON.stringify(r6))

  // 停用词按词展开：配置「看起来」→ 内部拦 看起+起来；无配置时双关键词放行（区分性）
  const r7a = buildHitInjection(db126, ws126, 's126-7a', '看起来重画一下', { hitTopK: 3 }, '.dsh-meow')
  check('#126 展开对照：无停用词双关键词放行', r7a !== null, JSON.stringify(r7a))
  const r7 = buildHitInjection(db126, ws126, 's126-7', '看起来重画一下', { hitTopK: 3, hitStopwords: ['看起来'] }, '.dsh-meow')
  check('#126 hitStopwords 按词展开生效', r7 === null, JSON.stringify(r7))

  // 写入侧 df 提示（阈值 3%，库 ≥50 条才提示；fail-open）
  for (let i = 0; i < 52; i++) db126.insert({ level: 'fact', content: `填充条目 ${i}`, project: null, keywords: [`f${i}词`], importance: 1 })
  db126.insert({ level: 'fact', content: '共享关键词条目一', project: null, keywords: ['共享测试词', '独有锚词A'], importance: 1 })
  db126.insert({ level: 'fact', content: '共享关键词条目二', project: null, keywords: ['共享测试词'], importance: 1 })
  db126.insert({ level: 'fact', content: '共享关键词条目三', project: null, keywords: ['共享测试词'], importance: 1 })
  const mod126 = await import('./lib/index.js')
  const reg126 = []
  mod126.registerMemoryTools((t) => reg126.push(t), '.dsh-meow')
  const byName126 = Object.fromEntries(reg126.map((t) => [t.name, t]))
  const exec126 = () => ({ agent: { session: { header: { cwd: ws126, id: 's-126w' } } } })
  const rHint = await byName126.memory_remember.execute(
    { content: '带共享词的条目内容说明', project: 'p', keywords: ['共享测试词', '独有锚词B'], importance: 2 },
    exec126(),
  )
  check('#126 df 提示在高频词上触发', typeof rHint.dfHint === 'string' && rHint.dfHint.includes('共享测试词') && rHint.dfHint.includes('过于通用'), String(rHint.dfHint ?? ''))
  check('#126 df 提示不误报低频词', !String(rHint.dfHint ?? '').includes('独有锚词B'))
  const rClean = await byName126.memory_remember.execute(
    { content: '低频词条目内容说明', project: 'p', keywords: ['低频专属词C', '低频专属词D'], importance: 2 },
    exec126(),
  )
  check('#126 低频词不触发 df 提示', rClean.dfHint === undefined, String(rClean.dfHint ?? ''))

  closeAllDbs()
  db126.close()
  rmSync(ws126, { recursive: true, force: true })
}

// ── #121 全新工作区首条消息误报「外部记忆库」 ────────────────────────────────
{
  const ws121 = mkdtempSync(join(tmpdir(), 'mm-freshws-'))
  const home121 = mkdtempSync(join(tmpdir(), 'mm-freshws-home-'))
  enableWorkspaceTrust(home121)
  try {
    const m121 = await import('./lib/index.js')
    const agent121 = { session: { header: { cwd: ws121, id: 's-121' } }, steer: () => {} }
    const d121 = await preStep(
      { agent: agent121, messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }] }),
    )
    const d121Json = JSON.stringify(d121.messages)
    check('#121 全新工作区不误报外部库', !d121Json.includes('外部记忆库'), d121Json.slice(0, 80))
    check('#121 空库 first-create notice 正常注入', d121Json.includes('memory.db'), d121Json.slice(0, 80))
    check('#121 建库即信任（created-empty）', m121.isTrustedWorkspace(ws121) === true)
    check('#121 全新工作区不写 noticedAt', m121.hasExternalNoticeShown(ws121) === false)

    // 对照：目录存在但只预置 PROJECT.md → 信任门仍触发（#64 意图保持）
    const ws121b = mkdtempSync(join(tmpdir(), 'mm-freshws-b-'))
    mkdirSync(join(ws121b, '.dsh-meow'))
    writeFileSync(join(ws121b, '.dsh-meow', 'PROJECT.md'), '预置内容')
    const agent121b = { session: { header: { cwd: ws121b, id: 's-121b' } }, steer: () => {} }
    const d121b = await preStep(
      { agent: agent121b, messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }] }),
    )
  check('#121 只预置 PROJECT.md 仍触发信任门', JSON.stringify(d121b.messages).includes('外部记忆库') && JSON.stringify(d121b.messages).includes('信任此工作区的记忆库'))
    rmSync(ws121b, { recursive: true, force: true })
  } finally {
    disableWorkspaceTrust()
    closeAllDbs()
    rmSync(ws121, { recursive: true, force: true })
    rmSync(home121, { recursive: true, force: true })
  }
}

// ── #124 keywords schema 放宽 + 缺失自动提取 ────────────────────────────────
{
  const ws124 = mkdtempSync(join(tmpdir(), 'mm-kw124-'))
  const db124 = new MemoryDb(memoryDbPath(ws124))
  const mod124 = await import('./lib/index.js')
  const registered124 = []
  mod124.registerMemoryTools((t) => registered124.push(t), '.dsh-meow')
  const byName124 = Object.fromEntries(registered124.map((t) => [t.name, t]))
  const exec124 = () => ({ agent: { session: { header: { cwd: ws124, id: 's-124' } } } })

  // schema 断言：required 不含 keywords；#162 Gemini Schema 只支持单值 type，禁止 anyOf/oneOf
  const rmParams124 = byName124.memory_remember.parameters
  check('#124 remember required 不含 keywords', Array.isArray(rmParams124.required) && !rmParams124.required.includes('keywords'), JSON.stringify(rmParams124.required))
  check('#162 remember keywords 扁平 string schema', rmParams124.properties.keywords?.type === 'string' && !('anyOf' in rmParams124.properties.keywords))
  check('#162 remember replaces 扁平 string schema', rmParams124.properties.replaces?.type === 'string' && !('anyOf' in rmParams124.properties.replaces))
  const updParams124 = byName124.memory_update.parameters
  check('#162 update keywords 扁平 string schema', updParams124.properties.keywords?.type === 'string' && !('anyOf' in updParams124.properties.keywords))
  const toolSchemas124 = JSON.stringify(registered124)
  check('#162 全部工具 schema 无 anyOf/oneOf', !toolSchemas124.includes('"anyOf"') && !toolSchemas124.includes('"oneOf"'))

  // 逗号串形态（#124 形态 B）：归一入库
  const rB = await byName124.memory_remember.execute(
    { content: '部署端口是 3081', project: 'p', keywords: '部署, 端口', importance: 2 },
    exec124(),
  )
  check('#124 keywords 逗号串入库', Array.isArray(rB.keywords) && rB.keywords.join(',') === '部署,端口', JSON.stringify(rB.keywords))

  // 缺失 keywords（#124 建议 2）：自动 bigram 提取兜底，不再报必填
  const rAuto = await byName124.memory_remember.execute(
    { content: '猫猫的部署端口约定是 3081 端口', project: 'p', importance: 2 },
    exec124(),
  )
  check('#124 缺失 keywords 自动提取', Array.isArray(rAuto.keywords) && rAuto.keywords.length > 0, JSON.stringify(rAuto))

  // 传了但归一为空（issue #24 语义保留）：报错引导不变
  let kwEmptyErr = null
  try { await byName124.memory_remember.execute({ content: '内容', project: 'p', keywords: '、', importance: 2 }, exec124()) } catch (e) { kwEmptyErr = e }
  check('#124 传了但空仍报 keywordsEmpty', kwEmptyErr !== null && String(kwEmptyErr.message).includes('解析'), String(kwEmptyErr?.message ?? '').slice(0, 80))

  // 合法数组（原路径回归）
  const rArr = await byName124.memory_remember.execute(
    { content: '回归测试条目甲', project: 'p', keywords: ['甲词', '乙词'], importance: 1 },
    exec124(),
  )
  check('#124 合法数组原路径', Array.isArray(rArr.keywords) && rArr.keywords.join(',') === '甲词,乙词', JSON.stringify(rArr.keywords))

  // update keywords 逗号串（同族放宽）
  const rU = await byName124.memory_update.execute({ id: rArr.id, keywords: '新词1, 新词2' }, exec124())
  check('#124 update keywords 逗号串更新成功', rU.ok === true)
  check('#124 update 落库值正确', JSON.stringify(db124.findById(rArr.id)?.row.keywords) === JSON.stringify(['新词1', '新词2']), JSON.stringify(db124.findById(rArr.id)?.row.keywords))

  closeAllDbs()
  db124.close()
  rmSync(ws124, { recursive: true, force: true })
}

// turn-stopping 反思（单任务内连续工具 step ≥7 才触发——用户拍板语义）

const stopping = handlers['agent/turn-stopping']
check('turn-stopping registered', typeof stopping === 'function')

// 单 turn 内 7 个连续工具 step → 触发
const sevenSteps = [events.turnStart(), events.userMsg('干活'), ...Array.from({ length: 7 }, () => events.assistantWithTool('bash'))]
const steered = []
const agentD = { session: { header: { cwd: ws, id: 's4' }, events: sevenSteps }, steer: (m) => steered.push(m) }
stopping({ agent: agentD, turn: 1, signal: new AbortController().signal })
check('steer after 7 consecutive tool steps', steered.length === 1 && steered[0].content.some((b) => b.type === 'text' && b.text.includes('记忆反思')))

// alpha.4 形态：事件流由 ownEvents() 提供，反射链路必须等价（7 步触发）。
const steeredA4 = []
const agentA4 = { session: { header: { cwd: ws, id: 's4a' }, ownEvents: () => sevenSteps }, steer: (m) => steeredA4.push(m) }
stopping({ agent: agentA4, turn: 1, signal: new AbortController().signal })
check('alpha.4 ownEvents session steers after 7 consecutive tool steps', steeredA4.length === 1 && steeredA4[0].content.some((b) => b.type === 'text' && b.text.includes('记忆反思')))

// 单步工具调用 → 不触发
const steered1 = []
const agentD1 = { session: { header: { cwd: ws, id: 's4b' }, events: [events.turnStart(), events.userMsg('干活'), events.assistantWithTool('bash'), events.assistantText('完成')] }, steer: (m) => steered1.push(m) }
stopping({ agent: agentD1, turn: 1, signal: new AbortController().signal })
check('no steer on single tool step', steered1.length === 0)

// 6 步 → 不触发
const sixSteps = [events.turnStart(), events.userMsg('干活'), ...Array.from({ length: 6 }, () => events.assistantWithTool('bash'))]
const steered6 = []
const agentD6 = { session: { header: { cwd: ws, id: 's4c' }, events: sixSteps }, steer: (m) => steered6.push(m) }
stopping({ agent: agentD6, turn: 1, signal: new AbortController().signal })
check('no steer on 6 tool steps', steered6.length === 0)

// issue #19（v0.26.0 回归）：反思走 followup 排进 next-turn，本 turn 事件流里看不见，
// 而 turn-stopping 在一次收尾窗口内会多次触发 → 同一 turn 反复排队（真机实测连发 4 次）。
// 判重按宿主载荷里的 turn 号：同一 turn 只排一条，换 turn 自动放行。
const steered19 = []
const agent19 = { session: { header: { cwd: ws, id: 's19' }, events: sevenSteps }, steer: (m) => steered19.push(m) }
stopping({ agent: agent19, turn: 41, signal: new AbortController().signal })
stopping({ agent: agent19, turn: 41, signal: new AbortController().signal })
stopping({ agent: agent19, turn: 41, signal: new AbortController().signal })
check('issue#19 同 turn 收尾窗口内只排一条反思', steered19.length === 1, `got ${steered19.length}`)
stopping({ agent: agent19, turn: 42, signal: new AbortController().signal })
check('issue#19 换 turn 后放行（不是永久闩）', steered19.length === 2, `got ${steered19.length}`)
const steered19b = []
const agent19b = {
  session: {
    header: { cwd: ws, id: 's19' },
    events: [...sevenSteps, events.userMsg('[meow-memory-reflect] 反思任务', { kind: 'plugin', plugin: 'meow-memory' })],
  },
  steer: (m) => steered19b.push(m),
}
stopping({ agent: agent19b, turn: 43, signal: new AbortController().signal })
check('issue#19 反思轮自身结束不再排', steered19b.length === 0, `got ${steered19b.length}`)

// ── #145 子代理树还在跑时反思记「欠账」，空闲后补做 ───────────────────────────
// DSH 的 subagent / subagent_fork 工具立即返回：主轮先结束并触发 turn-stopping，子代理
// 在后台继续——此时排出来的反思轮与还在工作的子代理交错。宿主 subagents.capacityOf(agent)
// （rc.4 实证：{ running, limit }，子代理结算即归还名额）running > 0 → 不排、记欠账；
// 之后任一主轮结束时树已空 → 立即补做（不再要求凑满 reflectTurns）。读不到服务/抛错 →
// 旧逻辑。上面「steer after 7 consecutive tool steps」那组用的 mock ctx 没有 get，
// 同时覆盖「宿主没有 ctx.get → 旧逻辑」。
{
  const { reflectDeferExpired, REFLECT_DEFER_MAX_MS } = await import('./lib/index.js')
  check('#145 欠账上限 30 分钟', REFLECT_DEFER_MAX_MS === 30 * 60_000)
  check('#145 未到上限不算过期', reflectDeferExpired(1000, 1000 + 30 * 60_000) === false)
  check('#145 过了上限算过期', reflectDeferExpired(1000, 1000 + 30 * 60_000 + 1) === true)

  const tree = { running: 0, throws: false }
  const svc = { lastCaller: undefined, capacityOf: (caller) => { svc.lastCaller = caller; if (tree.throws) throw new Error('agent has no active runtime owner'); return { running: tree.running, limit: 8 } } }
  const logs145 = []
  const c145 = makeCtx()
  const realGet = (name) => (name === 'subagents' ? svc : undefined)
  c145.ctx.get = realGet
  c145.ctx.logger.info = (m) => logs145.push(String(m))
  await applyGateOff(c145.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
  const stop145 = c145.handlers['agent/turn-stopping']
  const steps = (n, text = '干活') => [events.turnStart(), events.userMsg(text), ...Array.from({ length: n }, () => events.assistantWithTool('bash'))]
  const mk145 = (id) => {
    const sent = []
    const agent = { session: { header: { cwd: ws, id }, events: [] }, steer: (m) => sent.push(m) }
    return { agent, sent, end: (evs, turn) => { agent.session.events = evs; stop145({ agent, turn, signal: new AbortController().signal }) } }
  }
  const isReflect = (m) => m.content.some((b) => b.type === 'text' && b.text.includes('记忆反思'))

  // 报告人现场：T16 七步达标、子代理还在跑 → 不排；T17 子代理回报轮只有 3 步、树已空 → 立即补发
  const a = mk145('s145a')
  tree.running = 3
  a.end(steps(7), 16)
  check('#145 达标但子代理树还在跑 → 不排反思', a.sent.length === 0, `got ${a.sent.length}`)
  check('#145 capacityOf 收到的是主会话 agent', svc.lastCaller === a.agent)
  check('#145 记欠账有日志', logs145.some((m) => m.includes('reflect deferred') && m.includes('running=3')))
  const dbg145 = readFileSync(join(ws, '.dsh-meow', 'dream-debug.log'), 'utf8')
  check('#145 欠账落 dream-debug.log（真机可查）', dbg145.includes('reflect defer sid=') && dbg145.includes('running=3') && dbg145.includes('(#145)'))
  tree.running = 0
  a.end(steps(3, '子代理完成通知'), 17)
  check('#145 子代理树空闲后的主轮结束 → 补发（不足 7 步也补）', a.sent.length === 1 && isReflect(a.sent[0]), `got ${a.sent.length}`)
  check('#145 补发日志带等待时长', logs145.some((m) => m.includes('reflect sent as deferred turn') && m.includes('waited=')))
  stop145({ agent: a.agent, turn: 17, signal: new AbortController().signal })
  check('#145 同一收尾窗口再触发不重复补发（发送成功即清账）', a.sent.length === 1, `got ${a.sent.length}`)
  a.end(steps(3, '继续'), 18)
  check('#145 欠账已清 → 之后恢复按 reflectTurns 计数', a.sent.length === 1, `got ${a.sent.length}`)

  // 树一直忙 → 欠账继续挂着，空了才补
  const b = mk145('s145b')
  tree.running = 2
  b.end(steps(7), 1)
  tree.running = 1
  b.end(steps(3), 2)
  check('#145 树仍忙 → 欠账继续挂着', b.sent.length === 0, `got ${b.sent.length}`)
  tree.running = 0
  b.end(steps(1, '后台任务完成'), 3)
  check('#145 树空了才补发', b.sent.length === 1 && isReflect(b.sent[0]), `got ${b.sent.length}`)

  // 不达标的轮不记欠账（欠账只来自本来就该反思的轮）
  const c = mk145('s145c')
  tree.running = 5
  c.end(steps(3), 1)
  tree.running = 0
  c.end(steps(3), 2)
  check('#145 不达标的轮不记欠账（树忙树闲都一样）', c.sent.length === 0, `got ${c.sent.length}`)

  // 补做轮里 AI 已主动记忆 → 欠账视作已还（同「已主动记忆」守卫的口径）
  const f = mk145('s145f')
  tree.running = 1
  f.end(steps(7), 1)
  tree.running = 0
  f.end([...steps(2), events.assistantWithTool('memory_remember')], 2)
  check('#145 补做轮里 AI 已主动记忆 → 欠账视作已还', f.sent.length === 0, `got ${f.sent.length}`)
  f.end(steps(3), 3)
  check('#145 已还的欠账不再补', f.sent.length === 0, `got ${f.sent.length}`)

  // 反思真跑过 → 欠账清零
  const g = mk145('s145g')
  tree.running = 1
  g.end(steps(7), 1)
  tree.running = 0
  g.end([...steps(3), events.userMsg('[meow-memory-reflect] 反思任务', { kind: 'plugin', plugin: 'meow-memory' })], 2)
  check('#145 反思真跑过 → 欠账清零', g.sent.length === 0, `got ${g.sent.length}`)
  g.end(steps(3), 3)
  check('#145 清零后不补', g.sent.length === 0, `got ${g.sent.length}`)

  // 欠账拖过上限仍忙 → 照付（常驻/挂死的子代理不至于让会话从此不反思）
  const h = mk145('s145h')
  tree.running = 1
  h.end(steps(7), 1)
  const realNow = Date.now
  Date.now = () => realNow() + 31 * 60_000
  try { h.end(steps(3), 2) } finally { Date.now = realNow }
  check('#145 欠账拖过 30 分钟仍忙 → 照付', h.sent.length === 1 && isReflect(h.sent[0]), `got ${h.sent.length}`)

  // 用户按停止的轮不补发（同「不反思」口径），欠账保留到下一个主轮结束
  const i = mk145('s145i')
  tree.running = 1
  i.end(steps(7), 1)
  tree.running = 0
  i.end([...steps(3), { type: 'turn/end', data: { reason: { kind: 'aborted' } } }], 2)
  check('#145 用户中止的轮不补发（欠账保留）', i.sent.length === 0, `got ${i.sent.length}`)
  i.end(steps(2), 3)
  check('#145 中止后的下一个主轮结束再补', i.sent.length === 1, `got ${i.sent.length}`)

  // 宿主没有 subagents 服务 / capacityOf 抛错 → fail-open，旧逻辑照常
  c145.ctx.get = () => undefined
  tree.running = 9
  const d = mk145('s145d')
  d.end(steps(7), 1)
  check('#145 读不到 subagents 服务 → 旧逻辑照常反思', d.sent.length === 1, `got ${d.sent.length}`)
  c145.ctx.get = realGet
  tree.throws = true
  const e = mk145('s145e')
  e.end(steps(7), 1)
  check('#145 capacityOf 抛错 → fail-open 照常反思', e.sent.length === 1, `got ${e.sent.length}`)
  tree.throws = false
  tree.running = 0
}

// 跨 turn 不算：前面 turn 的工具不累计进当前 turn
const acrossTurns = [events.turnStart(), events.userMsg('干活1'), events.assistantWithTool('bash'), events.turnStart(), events.userMsg('干活2'), events.assistantWithTool('bash')]
check('consecutiveToolSteps only current turn', (await import('./lib/index.js')).consecutiveToolSteps(acrossTurns) === 1)

// consecutiveToolSteps 单元测试
const { consecutiveToolSteps } = await import('./lib/index.js')
check('consecutiveToolSteps counts 7', consecutiveToolSteps(sevenSteps) === 7)
check('consecutiveToolSteps counts 1', consecutiveToolSteps([events.turnStart(), events.userMsg('x'), events.assistantWithTool('bash')]) === 1)
check('consecutiveToolSteps chat turn = 0', consecutiveToolSteps([events.turnStart(), events.userMsg('闲聊'), events.assistantText('嗯')]) === 0)
check('consecutiveToolSteps resets at memory_ tool', consecutiveToolSteps([
  events.turnStart(), events.userMsg('干活'),
  events.assistantWithTool('bash'), events.assistantWithTool('bash'),
  events.assistantWithTool('memory_remember'),
  events.assistantWithTool('bash'), events.assistantWithTool('bash'),
]) === 2)
check('consecutiveToolSteps counts parallel calls', consecutiveToolSteps([
  events.turnStart(), events.userMsg('干活'),
  { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'p1', name: 'bash', arguments: '{}' }, { type: 'tool-call', id: 'p2', name: 'grep', arguments: '{}' }] } } },
]) === 2)

const steered2 = []
const agentE = { session: { header: { cwd: ws, id: 's5' }, events: [events.turnStart(), events.userMsg('你好'), events.assistantText('你好呀')] }, steer: (m) => steered2.push(m) }
stopping({ agent: agentE, turn: 1, signal: new AbortController().signal })
check('no steer on chat turn', steered2.length === 0)

const steered3 = []
const agentF = { session: { header: { cwd: ws, id: 's6' }, events: [events.turnStart(), events.userMsg('记住'), events.assistantWithTool('memory_remember')] }, steer: (m) => steered3.push(m) }
stopping({ agent: agentF, turn: 1, signal: new AbortController().signal })
check('no steer after memory_ tool', steered3.length === 0)

// ── #85 PTC（run_code 派发子调用）：子调用名只在 tool/ptc-dispatch 落定事件里 ──
{
  const { scanTurn } = await import('./lib/index.js')
  // scanTurn：lastToolName 下钻到子调用（顶层恒为 run_code，守卫 otherwise 恒 false）
  const ptcTurn = [
    events.turnStart(), events.userMsg('干活'),
    events.assistantWithTool('run_code'),
    events.ptcDispatch('bash', 1), events.ptcDispatch('memory_remember', 2),
  ]
  const scanned = scanTurn(ptcTurn)
  check('#85 scanTurn PTC：lastToolName = 最后一个子调用', scanned.lastToolName === 'memory_remember' && scanned.sawToolCall === true, `got ${scanned.lastToolName}`)
  const scanned2 = scanTurn([...ptcTurn.slice(0, -1), events.ptcDispatch('bash', 3)])
  check('#85 scanTurn PTC：后续非 memory 子调用覆盖（守卫正确放行反思）', scanned2.lastToolName === 'bash')
  check('#85 scanTurn 非 PTC 不受影响', scanTurn([events.turnStart(), events.userMsg('x'), events.assistantWithTool('bash')]).lastToolName === 'bash')

  // consecutiveToolSteps：子调用不计 step；memory_* 子调用中断连续段
  check('#85 子调用不参与计数（一个 run_code 里 5 个 bash 子调用仍是 1 step）',
    consecutiveToolSteps([events.turnStart(), events.userMsg('干活'), events.assistantWithTool('run_code'), ...[1, 2, 3, 4, 5].map((n) => events.ptcDispatch('bash', n))]) === 1)
  check('#85 memory_* 子调用中断连续段',
    consecutiveToolSteps([
      events.turnStart(), events.userMsg('干活'),
      events.assistantWithTool('run_code'), events.ptcDispatch('memory_remember', 1),
      events.assistantWithTool('run_code'), events.assistantWithTool('run_code'),
    ]) === 2)
  check('#85 18 个子调用打不满阈值（6 个 run_code × 3 bash 子调用）',
    consecutiveToolSteps([
      events.turnStart(), events.userMsg('干活'),
      ...Array.from({ length: 6 }, (_, i) => [events.assistantWithTool('run_code'), events.ptcDispatch('bash', i * 3 + 1), events.ptcDispatch('grep', i * 3 + 2), events.ptcDispatch('read', i * 3 + 3)]).flat(),
    ]) === 6)

  // turn-stopping 集成：7 个 run_code step、最后落定的子调用是 memory_remember → 守卫拦下
  const steeredPtc1 = []
  const agentPtc1 = {
    session: { header: { cwd: ws, id: 's85a' }, events: [
      events.turnStart(), events.userMsg('干活'),
      ...Array.from({ length: 7 }, (_, i) => [events.assistantWithTool('run_code'), events.ptcDispatch('bash', i * 2 + 1), events.ptcDispatch('memory_remember', i * 2 + 2)]).flat(),
    ] },
    steer: (m) => steeredPtc1.push(m),
  }
  stopping({ agent: agentPtc1, turn: 1, signal: new AbortController().signal })
  check('#85 PTC 反思守卫生效（最后子调用 memory_ → 不再触发反思）', steeredPtc1.length === 0, `got ${steeredPtc1.length}`)

  // 7 个 run_code step、子调用全非 memory → 照常反思
  const steeredPtc2 = []
  const agentPtc2 = {
    session: { header: { cwd: ws, id: 's85b' }, events: [
      events.turnStart(), events.userMsg('干活'),
      ...Array.from({ length: 7 }, (_, i) => [events.assistantWithTool('run_code'), events.ptcDispatch('bash', i * 2 + 1), events.ptcDispatch('grep', i * 2 + 2)]).flat(),
    ] },
    steer: (m) => steeredPtc2.push(m),
  }
  stopping({ agent: agentPtc2, turn: 1, signal: new AbortController().signal })
  check('#85 PTC 子调用非 memory 且 step 足 → 反思照常触发', steeredPtc2.length === 1 && steeredPtc2[0].content.some((b) => b.type === 'text' && b.text.includes('记忆反思')))

  // 6 个 run_code step、每个派 3 个子调用：step 数按顶层算 → 不触发
  const steeredPtc3 = []
  const agentPtc3 = {
    session: { header: { cwd: ws, id: 's85c' }, events: [
      events.turnStart(), events.userMsg('干活'),
      ...Array.from({ length: 6 }, (_, i) => [events.assistantWithTool('run_code'), events.ptcDispatch('bash', i * 3 + 1), events.ptcDispatch('grep', i * 3 + 2), events.ptcDispatch('read', i * 3 + 3)]).flat(),
    ] },
    steer: (m) => steeredPtc3.push(m),
  }
  stopping({ agent: agentPtc3, turn: 1, signal: new AbortController().signal })
  check('#85 PTC 子调用不虚增 step 数（6×3 子调用仍不触发）', steeredPtc3.length === 0, `got ${steeredPtc3.length}`)
}

// ═══════════════════════ delegate（fork 子代理执行体） ═══════════════════════

// parseModelSpec 单元：'provider/model' / 'model' / 空
const { parseModelSpec, validateConfigUserLayer, mergeConfigLayer, CONFIG_DEFAULTS, factoryDefaultOf } = await import('./lib/index.js')
check('parseModelSpec splits provider/model', JSON.stringify(parseModelSpec('prov/main')) === JSON.stringify({ provider: 'prov', model: 'main' }))
check('parseModelSpec model-only keeps provider inherited', JSON.stringify(parseModelSpec('solo')) === JSON.stringify({ model: 'solo' }))
check('parseModelSpec blank → undefined', parseModelSpec('') === undefined && parseModelSpec(undefined) === undefined && parseModelSpec('  ') === undefined)

// ── 设置页数据层：mergeConfigLayer（user 层字段级覆盖+子对象浅合并）/ validateConfigUserLayer ──
{
  let rootValue = { promptLang: 'en', hitTopK: 2 }
  const rootRef = { get() { return rootValue } }
  check('settings merge: native root reference preserves prompt language', mergeConfigLayer(rootRef, undefined).promptLang === 'en')
  check('settings merge: native user reference is unwrapped', mergeConfigLayer({}, { get: () => ({ promptLang: 'en' }) }).promptLang === 'en')
  const readRoot = liveConfigReader(rootRef, () => undefined, 0)
  check('liveConfig: native root reference preserves language', readRoot().promptLang === 'en')
  rootValue = { promptLang: 'en', hitTopK: 9 }
  check('liveConfig: native root updates invalidate cached settings', readRoot().hitTopK === 9)
  const patch = { enabled: true, hitTopK: 2, dream: { enabled: true, idleMinutes: 180, timeZone: 'UTC' }, delegate: { model: '' } }
  const merged = mergeConfigLayer(patch, { hitTopK: 5, dream: { idleMinutes: 60 } })
  check('settings merge: top-level field overridden', merged.hitTopK === 5 && merged.enabled === true)
  check('settings merge: dream sub-fields shallow-merged (patch keys kept)', merged.dream.enabled === true && merged.dream.idleMinutes === 60 && merged.dream.timeZone === 'UTC')
  check('settings merge: untouched groups pass through', JSON.stringify(merged.delegate) === JSON.stringify(patch.delegate))
  check('settings merge: undefined user layer returns patch', mergeConfigLayer(patch, undefined) === patch)
  // YAML 空段（`meow-memory:` 后无内容）= null：typeof null === 'object' 会漏过类型判断，
  // Object.entries(null) 抛 TypeError 崩 applyInner——必须直通 patch 层。
  check('settings merge: null user layer (empty YAML section) returns patch', mergeConfigLayer(patch, null) === patch)
  check('settings validate: valid layer passes', (validateConfigUserLayer({ enabled: false, promptLang: 'en', dream: { idleMinutes: 60, suppressWindows: [{ start: '09:00', end: '12:00' }] }, delegate: { model: 'prov/m' } }), true))
  const bad = (v) => {
    try { validateConfigUserLayer(v); return false } catch { return true }
  }
  check('settings validate: bool/type violations rejected', bad({ enabled: 'yes' }) && bad({ hitTopK: 'many' }) && bad({ dream: { timeZone: 8 } }) && bad({ delegate: { model: 7 } }))
  check('settings validate: bad suppressWindows rejected', bad({ dream: { suppressWindows: [{ start: '9点', end: '12点' }] } }) && bad({ dream: { suppressWindows: '09:00-12:00' } }))
  // v0.24：delegate.reflect/dream 已移除——历史 settings.yaml user 层残留键宽容（忽略不报错）
  check('settings validate: legacy delegate.reflect/dream keys tolerated', !bad({ delegate: { reflect: false, dream: true, model: '' } }))

  // 出厂默认的单一来源（defaults.ts）：host 的 config 兜底与 client 设置页「恢复默认」共用。
  // 2026-09-10 猫猫拍板：恢复默认 = 回到插件出厂默认，不再是 patch 装配基线。
  check('factory default: delegate.model 出厂默认=空串（=主模型）', factoryDefaultOf({ key: 'model', sub: 'delegate' }) === '')
  check('factory default: top-level scalars', factoryDefaultOf({ key: 'hitTopK' }) === 2 && factoryDefaultOf({ key: 'enabled' }) === true && factoryDefaultOf({ key: 'projectDir' }) === '.dsh-meow')
  check('factory default: dream sub-keys', factoryDefaultOf({ key: 'idleMinutes', sub: 'dream' }) === 180 && factoryDefaultOf({ key: 'rulesReviewDays', sub: 'dream' }) === CONFIG_DEFAULTS.dream.rulesReviewDays)
  check('factory default: array value equals CONFIG_DEFAULTS', JSON.stringify(factoryDefaultOf({ key: 'suppressWindows', sub: 'dream' })) === JSON.stringify(CONFIG_DEFAULTS.dream.suppressWindows))
  check('factory default: promptLang 缺席=未设置语义', factoryDefaultOf({ key: 'promptLang' }) === undefined)
  check('factory default: 未知 sub/key → undefined', factoryDefaultOf({ key: 'nope', sub: 'dream' }) === undefined && factoryDefaultOf({ key: 'enabled', sub: 'nope' }) === undefined)
}

// ── #153：会话列表月牙显示开关 dream.showIcons——默认 / 校验 / 路由现算 / 热键 ──
{
  const { resolveShowIcons } = await import('./lib/index.js')
  const bad = (v) => {
    try { validateConfigUserLayer(v); return false } catch { return true }
  }
  check('#153 出厂默认：dream.showIcons=true（「恢复默认」写回的也是它）', CONFIG_DEFAULTS.dream.showIcons === true && factoryDefaultOf({ key: 'showIcons', sub: 'dream' }) === true)
  check('#153 设置页校验：布尔通过、非布尔拒写', !bad({ dream: { showIcons: false } }) && bad({ dream: { showIcons: 'no' } }) && bad({ dream: { showIcons: 0 } }))
  // 路由现算（resolveShowIcons）：patch 层 ⊕ user 层，每次调用都读最新源、不缓存。
  let user = undefined
  const noFallback = () => { throw new Error('不该回落') }
  check('#153 路由现算：没有 user 层 → 默认显示', resolveShowIcons({}, () => user, noFallback) === true)
  user = { dream: { showIcons: false } }
  check('#153 路由现算：设置页写入后立刻读到新值（不缓存）', resolveShowIcons({}, () => user, noFallback) === false)
  check('#153 路由现算：patch 层写死的值也算、user 层盖过它', resolveShowIcons({ dream: { showIcons: false } }, () => undefined, noFallback) === false && resolveShowIcons({ dream: { showIcons: false } }, () => ({ dream: { showIcons: true } }), noFallback) === true)
  user = { dream: { showIcons: 'false' } } // 手编 YAML 写成字符串
  check('#153 路由现算：只有显式 false 才关', resolveShowIcons({}, () => user, noFallback) === true)
  check('#153 路由现算：源读取抛错 → 回落兜底值，不抛', (() => {
    let fell = false
    const v = resolveShowIcons({}, () => { throw new Error('boom') }, () => { fell = true; return false })
    return fell && v === false
  })())
  // 为什么路由不用主活读取器：它有节流窗口，保存后立刻回拉拿到的是旧值。
  let ref = { dream: { showIcons: true } }
  const throttled = liveConfigReader({}, () => ref, 250)
  const firstRead = throttled().dream.showIcons
  ref = { dream: { showIcons: false } }
  check('#153 节流读取器在窗口内回旧值（所以路由不用它）', firstRead === true && throttled().dream.showIcons === true)
  // showIcons 在热键表里：resolved.dream.showIcons（路由的兜底值来源）随设置更新。
  const box = { current: undefined }
  const read = liveConfigReader({}, () => box.current, 0)
  const live = applyLiveConfig(structuredClone(read()), read)
  check('#153 兜底值：缺省=true', live.dream.showIcons === true)
  box.current = { dream: { showIcons: false } }
  check('#153 兜底值：随设置更新', live.dream.showIcons === false)
}

// ── #170：全局空闲门 dream.requireAllIdle——默认关=现状不变；开着时别的窗口还在活动就不整理 ──
{
  const bad = (v) => {
    try { validateConfigUserLayer(v); return false } catch { return true }
  }
  // 配置面：出厂默认关；设置页校验只收布尔；只有显式 true 才开；在热键表里随设置更新。
  check('#170 出厂默认：dream.requireAllIdle=false（「恢复默认」写回的也是它）', CONFIG_DEFAULTS.dream.requireAllIdle === false && factoryDefaultOf({ key: 'requireAllIdle', sub: 'dream' }) === false)
  check('#170 设置页校验：布尔通过、非布尔拒写', !bad({ dream: { requireAllIdle: true } }) && bad({ dream: { requireAllIdle: 'yes' } }) && bad({ dream: { requireAllIdle: 1 } }))
  const box = { current: undefined }
  const read = liveConfigReader({}, () => box.current, 0)
  const live = applyLiveConfig(structuredClone(read()), read)
  check('#170 热键：缺省=关', live.dream.requireAllIdle === false)
  box.current = { dream: { requireAllIdle: true } }
  check('#170 热键：设置页打开后读到 true（下个检查周期生效，不用重载）', live.dream.requireAllIdle === true)
  box.current = { dream: { requireAllIdle: 'true' } } // 手编 YAML 写成字符串
  check('#170 只有显式 true 才开', live.dream.requireAllIdle === false)

  const parent = mkdtempSync(join(tmpdir(), 'mm-170-'))
  const wsA = join(parent, 'a-candidate') // 候选窗口所在工作区
  const wsB = join(parent, 'b-other') // 别的窗口所在工作区（另一个库）
  const wsGone = join(parent, 'c-gone') // 已从磁盘删除的工作区（只有 window-index 映射还在）
  const wsOff = join(parent, 'd-disabled') // 停用工作区（连库都不该开）
  const H = 3600_000
  const cfgOf = (over) => ({ enabled: true, idleMinutes: 180, checkMinutes: 15, suppressWindows: [], suppressLeadMinutes: 15, timeZone: 'UTC', rulesReviewDays: 2, ...over })
  const on = { requireAllIdle: true }
  const dbA = getDb(wsA, '.dsh-meow')
  const dbB = getDb(wsB, '.dsh-meow')
  const logA = () => {
    const p = join(wsA, '.dsh-meow', 'dream-debug.log')
    return existsSync(p) ? readFileSync(p, 'utf8') : ''
  }
  const blockedLine = (sid, by) => `dream global-gate-blocked sid=${sid} by=${by} idle=`
  /** 够格 dream 的窗口：空闲 idleMs、带一条本窗口建立的记忆。 */
  const candidate = (id, idleMs = 4 * H) => {
    dbA.touchWindow(id, wsA, Date.now() - idleMs)
    dbA.insert({ level: 'fact', content: `记忆 ${id}`, project: 'dsh', source_session: id, created_at: 100 })
  }
  const setLastEvent = (db, id, t) => db.db.prepare('UPDATE windows SET last_event_time = ? WHERE session_id = ?').run(t, id)
  const agents = new Map() // sid → live agent；不在表里 = 冷窗口（走 resume 链）
  const registry = { archivedSessionIds: [] }
  const resumes = []
  let onResolve = () => {} // resume 期间的副作用（模拟「恢复期间别的窗口被碰」）
  const ctx = {
    get: (name) => name === 'agents'
      ? { get: (id) => agents.get(id) }
      : name === 'workspaceRegistry' ? registry
        : name === 'sessionController'
          ? { resolveAgent: async (id) => { resumes.push(id); onResolve(id); return { agent: { session: { header: { id } }, followup() {} } } } }
          : undefined,
  }
  const liveAgent = (id) => ({ session: { header: { id } }, followup() {} })
  const started = (id) => dbA.getDreamLease(id) !== null
  dbB.touchWindow('other', wsB, Date.now() - 60_000) // 别的窗口 1 分钟前还在活动
  dbB.touchWindow('other-null', wsB, Date.now() - 60_000)
  dbB.touchWindow('other-future', wsB, Date.now() - 60_000)

  // 默认关：现状不变——别的窗口活跃，候选窗口照常整理。
  candidate('cand0'); agents.set('cand0', liveAgent('cand0'))
  dreamSweepOnce(ctx, cfgOf({}), '.dsh-meow', new Map([['cand0', wsA], ['other', wsB]]))
  check('#170 默认关：别的窗口活跃也照常整理（现状不变）', started('cand0') && !logA().includes('global-gate-blocked'))

  // 开着：别的窗口（另一个工作区）1 分钟前还在活动 → 拦，日志落在候选窗口自己工作区。
  candidate('cand1'); agents.set('cand1', liveAgent('cand1'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand1', wsA], ['other', wsB]]))
  const line1 = logA().split('\n').find((l) => l.includes('global-gate-blocked')) ?? ''
  check('#170 开着：别的窗口活跃 → 不整理，日志记 global-gate-blocked（含拦它的是谁）', !started('cand1') && line1.includes(blockedLine('cand1', 'other')) && line1.includes('(#170)') && /idle=\d+s/.test(line1), line1)

  // 开着：同一个工作区里的别的窗口活跃，同样拦。（id 不超过 8 位：日志里的 by= 取 8 位短 id）
  candidate('cand2'); agents.set('cand2', liveAgent('cand2')); dbA.touchWindow('mate2', wsA, Date.now() - 60_000)
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand2', wsA], ['mate2', wsA]]))
  check('#170 开着：同工作区的别的窗口活跃 → 也拦', !started('cand2') && logA().includes(blockedLine('cand2', 'mate2')))
  setLastEvent(dbA, 'mate2', Date.now() - 5 * H)

  // 开着：别的窗口都空闲够（4h > 180 分钟）→ 放行。
  setLastEvent(dbB, 'other', Date.now() - 4 * H)
  candidate('cand3'); agents.set('cand3', liveAgent('cand3'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand3', wsA], ['other', wsB]]))
  check('#170 开着：所有窗口都空闲够 → 放行', started('cand3'))

  // 开着：正在 dream 的窗口（持租约）豁免——它刚被碰过也不算「有人在干活」。
  setLastEvent(dbB, 'other', Date.now() - 60_000)
  dbB.claimDream('other', 'owner-170', Date.now(), DREAM_LEASE_MS)
  candidate('cand4'); agents.set('cand4', liveAgent('cand4'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand4', wsA], ['other', wsB]]))
  check('#170 开着：持租约的窗口豁免', started('cand4'))
  dbB.releaseDream('other')

  // 开着：已归档的会话 = 当不存在，不算活动。
  registry.archivedSessionIds.push('other')
  candidate('cand5'); agents.set('cand5', liveAgent('cand5'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand5', wsA], ['other', wsB]]))
  check('#170 开着：已归档会话不算活动', started('cand5'))
  registry.archivedSessionIds.length = 0

  // 开着：没有记忆库的工作区 / 停用工作区——不拿它当依据，也绝不为判定把库建出来（#160 / #28）。
  candidate('cand6'); agents.set('cand6', liveAgent('cand6'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand6', wsA], ['gone', wsGone]]))
  check('#170 开着：没有记忆库的工作区跳过、不建库', started('cand6') && !existsSync(wsGone))
  candidate('cand7'); agents.set('cand7', liveAgent('cand7'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand7', wsA], ['off', wsOff]]), undefined, (w) => w === wsOff)
  check('#170 开着：停用工作区跳过、不开库', started('cand7') && !existsSync(wsOff))

  // 开着：判不出来的（时间戳 NULL / 落在未来）一律按空闲算，不拦——坏数据不能把 dream 挡死。
  dbB.db.prepare('UPDATE windows SET last_event_time = NULL WHERE session_id = ?').run('other-null')
  setLastEvent(dbB, 'other-future', Date.now() + 10 * 24 * H)
  candidate('cand8'); agents.set('cand8', liveAgent('cand8'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand8', wsA], ['other-null', wsB], ['other-future', wsB]]))
  check('#170 开着：NULL / 未来的时间戳按空闲算', started('cand8'))

  // 开着 + 冷窗口（进程内没有 agent）：被拦时连 resume 都不做（恢复了也只能干等）；
  // 等别的窗口安静下来，下个周期照常恢复并整理。
  setLastEvent(dbB, 'other', Date.now() - 60_000)
  candidate('cand9')
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand9', wsA], ['other', wsB]]))
  await new Promise((r) => setTimeout(r, 30))
  check('#170 开着：冷窗口被拦时不进 resume 链', !started('cand9') && resumes.length === 0 && logA().includes(blockedLine('cand9', 'other')), `resumes=${resumes.join()}`)
  setLastEvent(dbB, 'other', Date.now() - 4 * H)
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand9', wsA], ['other', wsB]]))
  await new Promise((r) => setTimeout(r, 30))
  check('#170 开着：别的窗口安静后冷窗口照常恢复并整理（resume 链再判一次通过）', started('cand9') && resumes.join() === 'cand9')

  // 开着：扫描时都安静，恢复期间别的窗口被碰 → 启动前现读再判，拦下。
  candidate('cand10')
  onResolve = () => { dbB.touchWindow('other', wsB, Date.now()) }
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand10', wsA], ['other', wsB]]))
  await new Promise((r) => setTimeout(r, 30))
  check('#170 开着：恢复期间别的窗口被碰 → 启动前再判，拦下', !started('cand10') && resumes.includes('cand10') && logA().includes(blockedLine('cand10', 'other')))
  onResolve = () => {}

  // 开着：门只挡「启动」。租约过期的补收尾是清理语义，照样做。
  candidate('dead1')
  dbA.claimDream('dead1', 'dead-owner', Date.now() - 4 * H, DREAM_LEASE_MS)
  dbA.db.prepare('UPDATE windows SET dream_progress_at = ? WHERE session_id = ?').run(Date.now() - 2 * H, 'dead1')
  candidate('cand11'); agents.set('cand11', liveAgent('cand11'))
  dreamSweepOnce(ctx, cfgOf(on), '.dsh-meow', new Map([['cand11', wsA], ['dead1', wsA], ['other', wsB]]))
  check('#170 开着：被拦的同时，过期租约照常补收尾', !started('cand11') && dbA.getDreamLease('dead1') === null && logA().includes('dream recovered zero-progress session=dead1'))

  // 开着：手动触发不受限（/dream 与 memory_dream 同语义：明确意愿）。
  candidate('cand12')
  const command = dreamCommandDefinition(ctx, '.dsh-meow', undefined, 2, undefined, undefined)
  const result = command.handler({ agent: { session: { header: { id: 'cand12', cwd: wsA } }, followup() {} } })
  check('#170 开着：手动 /dream 不受全局空闲门限制', result.kind === 'success' && started('cand12'), JSON.stringify(result))

  // 判定函数本身（固定 now）：返回「谁在活动、它空闲了多久」；候选窗口自己不算。
  setLastEvent(dbB, 'other', 1_800_000_000_000 - 5 * 60_000)
  const gate = readGlobalIdleGate({ get: () => undefined }, cfgOf(on), '.dsh-meow', new Map([['other', wsB]]), 1_800_000_000_000)
  const blocker = gate('someone-else')
  check('#170 判定：活动窗口是拦截原因（带空闲时长）', blocker?.sessionId === 'other' && blocker?.workspace === wsB && blocker?.idleMs === 5 * 60_000, JSON.stringify(blocker))
  check('#170 判定：候选窗口自己不算', gate('other') === null)
  closeAllDbs()
  rmSync(parent, { recursive: true, force: true })
}

// 反思永远 steer（v0.24 拍板：独立执行移除，配置了 model 也不 fork）
{
  const calls = []
  const d = makeCtx({ start: (name, req) => { calls.push({ name, req }); return { id: 'c', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => {} } } })
  await applyGateOff(d.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main' } })
  const dSteered = []
  d.handlers['agent/turn-stopping']({ agent: { session: { header: { cwd: ws, id: 's-steer-always' }, events: sevenSteps }, steer: (m) => dSteered.push(m) } }, { turn: 1, signal: new AbortController().signal })
  check('reflect: always steered even with model configured', dSteered.length === 1 && dSteered[0].content.some((b) => b.type === 'text' && b.text.includes('记忆反思')))
  check('reflect: fork subagents never started', calls.length === 0)
}

// 换模型（v0.24）：agent/request waterfall 在反思/梦境轮覆盖 provider/model，其余请求放行
{
  const d = makeCtx()
  await applyGateOff(d.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main' } })
  const reqHandler = d.handlers['agent/request']
  check('model override: agent/request waterfall registered when model set', typeof reqHandler === 'function')
  const seed = async () => ({ provider: 'base', model: 'base-model' })
  // 反思轮（turn 内带 [meow-memory-reflect] 指令消息）→ 覆盖
  const reflectEvents = [events.turnStart(), { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-reflect] 反思任务' }] } }]
  const out1 = await reqHandler({ agent: { session: { header: { cwd: ws, id: 's-ovr-1' }, events: reflectEvents } }, turn: 1, step: 1, signal: new AbortController().signal }, seed)
  check('model override: reflect turn swaps provider+model', out1.provider === 'prov' && out1.model === 'main', JSON.stringify(out1))
  // 梦境轮 → 覆盖
  const dreamEvents = [events.turnStart(), { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 梦境整理' }] } }]
  const out2 = await reqHandler({ agent: { session: { header: { cwd: ws, id: 's-ovr-2' }, events: dreamEvents } }, turn: 2, step: 1, signal: new AbortController().signal }, seed)
  check('model override: dream turn swaps model', out2.provider === 'prov' && out2.model === 'main')
  // 普通对话轮 → 原样放行（自动换回主模型的形态）
  const out3 = await reqHandler({ agent: { session: { header: { cwd: ws, id: 's-ovr-3' }, events: [events.turnStart(), events.userMsg('你好')] } }, turn: 3, step: 1, signal: new AbortController().signal }, seed)
  check('model override: normal turn untouched', out3.provider === 'base' && out3.model === 'base-model')
  // 用户消息引用标记文本 → 不误伤（source.kind='user' 绝不判 marker）
  const out4 = await reqHandler({ agent: { session: { header: { cwd: ws, id: 's-ovr-4' }, events: [events.turnStart(), events.userMsg('帮我看看 [meow-memory-dream] 这个标记是什么')] } }, turn: 4, step: 1, signal: new AbortController().signal }, seed)
  check('model override: user-quoted marker not overridden', out4.provider === 'base' && out4.model === 'base-model')
  // 子代理请求 → 不覆盖
  const out5 = await reqHandler({ agent: { session: { header: { cwd: ws, id: 's-ovr-5', origin: 'subagent' }, events: reflectEvents } }, turn: 5, step: 1, signal: new AbortController().signal }, seed)
  check('model override: subagent request untouched', out5.provider === 'base' && out5.model === 'base-model')
  // 未配置模型 → 完全不注册 waterfall（零开销路径）
  const d2 = makeCtx()
  await applyGateOff(d2.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
  check('model override: no model → no waterfall registered', d2.handlers['agent/request'] === undefined)

  // ── #98：覆盖时 reasoningEffort 一并处理（目标模型不声明思考档位时带着会直接被拒）──
  const reflectEvents98 = reflectEvents
  const seedHigh = async () => ({ provider: 'base', model: 'base-model', reasoningEffort: 'high' })
  // 默认（未配置 effort）→ 剥离
  const d98a = makeCtx()
  await applyGateOff(d98a.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main' } })
  const out98a = await d98a.handlers['agent/request']({ agent: { session: { header: { cwd: ws, id: 's-98a' }, events: reflectEvents98 } }, turn: 1, step: 1, signal: new AbortController().signal }, seedHigh)
  check('#98 default strips main effort on override', out98a.provider === 'prov' && out98a.model === 'main' && out98a.reasoningEffort === undefined, JSON.stringify(out98a))
  // 'inherit' → 透传主会话档位（旧行为）
  const d98b = makeCtx()
  await applyGateOff(d98b.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main', effort: 'inherit' } })
  const out98b = await d98b.handlers['agent/request']({ agent: { session: { header: { cwd: ws, id: 's-98b' }, events: reflectEvents98 } }, turn: 1, step: 1, signal: new AbortController().signal }, seedHigh)
  check("#98 effort='inherit' passes main effort through", out98b.reasoningEffort === 'high', JSON.stringify(out98b))
  // 显式值 → 原样下发
  const d98c = makeCtx()
  await applyGateOff(d98c.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main', effort: 'low' } })
  const out98c = await d98c.handlers['agent/request']({ agent: { session: { header: { cwd: ws, id: 's-98c' }, events: reflectEvents98 } }, turn: 1, step: 1, signal: new AbortController().signal }, seedHigh)
  check("#98 explicit effort value is sent verbatim", out98c.reasoningEffort === 'low', JSON.stringify(out98c))
  // 剥离后还原：主模型的档位要跟着主模型一起回来
  const d98d = makeCtx()
  await apply(d98d.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main' } })
  const req98 = d98d.handlers['agent/request']
  const sig98 = new AbortController().signal
  const log98 = [events.turnStart(), { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 整理' }] } }]
  await req98({ agent: { session: { header: { cwd: ws, id: 's-98d' }, events: log98 } }, turn: 1, step: 1, signal: sig98 }, seedHigh)
  log98.push(events.turnStart())
  const out98d = await req98({ agent: { session: { header: { cwd: ws, id: 's-98d' }, events: log98 } }, turn: 2, step: 1, signal: sig98 }, async () => ({ provider: 'prov', model: 'main', reasoningEffort: 'high' }))
    check('#98 restore brings back main model effort after stripped override', out98d.provider === 'base' && out98d.model === 'base-model' && out98d.reasoningEffort === 'high', JSON.stringify(out98d))
}

// ── #110：0.2.2+ select 路径（宿主有 agent.model.select → claim 时 select、轮末还原、waterfall 只透传）──
{
  const d = makeCtx()
  await applyGateOff(d.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main' } })
  const claimed = d.handlers['agent/inbox/claimed']
  check('#110 inbox/claimed listener registered with delegate.model', typeof claimed === 'function')
  const selections = []
  const mkStateAgent = (sid, initial, evs = []) => {
    let cur = { ...initial }
    return {
      model: { select: (s) => { selections.push({ ...s }); cur = { ...s } }, current: () => ({ ...cur }) },
      session: { header: { cwd: ws, id: sid }, events: evs },
    }
  }
  const cur = { provider: 'base', model: 'default-model', reasoningEffort: 'high' }
  const reflectEvents = [events.turnStart(), { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-reflect] 反思任务' }] } }]
  const reflectMsg = { content: [{ type: 'text', text: '[meow-memory-reflect] 反思任务' }], source: { kind: 'plugin:meow-memory' } }
  // 按 DSH 0.3+ 时序：inbox.claim()（emit agent/inbox/claimed）→ model.current() → pre-step（首步 user/message 尚未落 events）
  const a1 = mkStateAgent('s-110a', cur, [events.turnStart()])
  claimed({ agent: a1, message: reflectMsg, turn: 1 })
  check('#110 select path overrides at claim before model.current()', selections.length === 1 && selections[0].provider === 'prov' && selections[0].model === 'main' && selections[0].reasoningEffort === undefined, JSON.stringify(selections))
  await d.handlers['session/event'](a1.session, { type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  check('#110 select path restores main at turn/end (full route+effort)', selections.length === 2 && selections[1].provider === 'base' && selections[1].model === 'default-model' && selections[1].reasoningEffort === 'high', JSON.stringify(selections[1]))
  void reflectEvents
  // waterfall 透传（能力检测）
  const req110 = d.handlers['agent/request']
  const out110 = await req110({ agent: a1 }, async () => ({ provider: 'base', model: 'default-model', reasoningEffort: 'select-host' }))
  check('#110 waterfall passes through on select-capable host', out110.provider === 'base' && out110.reasoningEffort === 'select-host')
  // effort 三态经 select（claim 时下发）
  const mk = async (effort) => {
    const dd = makeCtx()
    await applyGateOff(dd.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main', ...(effort === undefined ? {} : { effort }) } })
    return dd.handlers['agent/inbox/claimed']
  }
  const beforeB = selections.length
  const sel110b = await mk(undefined)
  sel110b({ agent: mkStateAgent('s-110e1', cur), message: reflectMsg, turn: 1 })
  check('#110 effort strip (default) via select omits effort', selections.length === beforeB + 1 && selections.at(-1).reasoningEffort === undefined)
  const beforeC = selections.length
  const sel110c = await mk('inherit')
  sel110c({ agent: mkStateAgent('s-110e2', cur), message: reflectMsg, turn: 1 })
  check('#110 effort inherit via select carries main effort', selections.length === beforeC + 1 && selections.at(-1).reasoningEffort === 'high')
  const beforeD = selections.length
  const sel110d = await mk('low')
  sel110d({ agent: mkStateAgent('s-110e3', cur), message: reflectMsg, turn: 1 })
  check('#110 effort explicit via select carries value', selections.length === beforeD + 1 && selections.at(-1).reasoningEffort === 'low')
}

// ── #110 复测后续：入队不动当前轮 + claim 入口 select（首步即 delegate）+ 收尾恢复 select + CONTEXT_WINDOW 免计 ──
{
  const d = makeCtx()
  await applyGateOff(d.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main' } })
  const claimed = d.handlers['agent/inbox/claimed']
  const selections = []
  const mkAgent = (sid, evs) => {
    let cur = { provider: 'base', model: 'default-model', reasoningEffort: 'high' }
    return { followup: () => {}, steer: () => {}, model: { select: (s) => { selections.push({ ...s }); cur = { ...s } }, current: () => ({ ...cur }) }, session: { header: { cwd: ws, id: sid }, events: evs } }
  }
  const reflectEvents = [events.turnStart(), { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] 整理' }] } }]
  const { sendMemoryTurn } = await import('./lib/index.js')
  const memMsg = { content: [{ type: 'text', text: '[meow-memory-dream] 整理' }], source: { kind: 'plugin:meow-memory' } }
  // 入队（上一轮 turn-stopping 内）不切模型，避免污染上一轮；claim 时才切，首步 current() 已是 delegate
  const agent = mkAgent('s-110t', reflectEvents)
  const ok = sendMemoryTurn(agent, memMsg, ws, '.dsh-meow', 'tag')
  check('#110 enqueue does not pre-switch model during previous turn tail', ok === true && selections.length === 0)
  claimed({ agent, message: memMsg, turn: 1 })
  check('#110 claim-time select puts delegate in place before first step', selections.length === 1 && selections[0].provider === 'prov' && selections[0].model === 'main')
  // 收尾恢复：turn-stopping 时 current=delegate → select 回主模型
  const stopper = d.handlers['agent/turn-stopping']
  stopper({ agent, turn: 1 })
  check('#110 turn-end restores main model (restore no longer one step late)', selections.at(-1).provider === 'base' && selections.at(-1).model === 'default-model' && selections.at(-1).reasoningEffort === 'high', JSON.stringify(selections.at(-1)))
  // 用户轮内改选：current ≠ delegate 路由 → 不还原（走生产钩子，不替换）
  const selections2 = []
  let cur2 = { provider: 'base', model: 'default-model' }
  const agent2 = { followup: () => {}, steer: () => {}, model: { select: (s) => { selections2.push(s); cur2 = { ...s } }, current: () => ({ ...cur2 }) }, session: { header: { cwd: ws, id: 's-110t2' }, events: reflectEvents } }
  sendMemoryTurn(agent2, memMsg, ws, '.dsh-meow', 'tag2')
  claimed({ agent: agent2, message: memMsg, turn: 1 })
  agent2.model.select({ provider: 'user-picked', model: 'other' })
  stopper({ agent: agent2, turn: 1 })
  check('#110 user-mid-turn model switch is not restored over', selections2.at(-1).provider === 'user-picked' && selections2.at(-1).model === 'other' && cur2.provider === 'user-picked', JSON.stringify(selections2))
  // CONTEXT_WINDOW 免计：turn/end error 带 ContextWindowExceeded → 释放租约不烧预算
  const wsCw = mkdtempSync(join(tmpdir(), 'mm-cw-'))
  const dCw = getDb(wsCw, '.dsh-meow')
  const widCw = 'win-cw'
  dCw.touchWindow(widCw, wsCw, Date.now() - 4 * 3600_000)
  dCw.claimDream(widCw, 'o-cw', 1000, LEASE)
  const dCwCtx = makeCtx()
  await applyGateOff(dCwCtx.ctx, { enabled: true, projectDir: '.dsh-meow' })
  await dCwCtx.handlers['session/event']({ id: widCw, header: { cwd: wsCw } }, { type: 'turn/start', time: Date.now() })
  await dCwCtx.handlers['session/event']({ id: widCw, header: { cwd: wsCw } }, { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: '400: litellm.ContextWindowExceededError: prompt tokens exceed' } } } })
  // 新语义：handler 已计入 1 次（旧语义释放不计数=0，#118 改为止损计数），探测调用返回 2
  check('#110/#118 context-window failure counts toward seal budget (stop-loss replaces release-forever)', dCw.getDreamLease(widCw) === null && dCw.recordDreamFailure(widCw, 1000) === 2)
  dCw.close()
  rmSync(wsCw, { recursive: true, force: true })
}

// ── #142：同模型只换思考档位（主 Medium / 整理 Low）——按 DSH 0.3 的时序：claim → current() → pre-step
{
  const d = makeCtx()
  await applyGateOff(d.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main', effort: 'low' } })
  const claimed = d.handlers['agent/inbox/claimed']
  const status = d.handlers['agent/status']
  const sessionEvent = d.handlers['session/event']
  check('#142 hooks registered (claimed/status/session-event)', typeof claimed === 'function' && typeof status === 'function' && typeof sessionEvent === 'function')
  const memoryMsg = (marker) => ({ content: [{ type: 'text', text: marker }], source: { kind: 'plugin:meow-memory' } })
  const userMsg = { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
  let cur = { provider: 'prov', model: 'main', reasoningEffort: 'medium' }
  const selections = []
  const sid = 's-142a'
  const agent = {
    followup: () => {},
    model: { current: () => ({ ...cur }), select: (s) => { selections.push({ ...s }); cur = { ...s } } },
    session: { header: { id: sid, cwd: ws } },
  }
  const { sendMemoryTurn } = await import('./lib/index.js')
  // 1) 入队不切档：旧实现会在 enqueue 就 select low，把主会话档位也改掉
  sendMemoryTurn(agent, memoryMsg('[meow-memory-dream] 整理'), ws, '.dsh-meow', 'tag142')
  check('#142 enqueue does not pre-switch effort', selections.length === 0 && cur.reasoningEffort === 'medium', JSON.stringify(selections))
  // 2) 宿主领取整理消息这一刻才降档；路由不动
  const mem = memoryMsg('[meow-memory-dream] 整理')
  claimed({ agent, message: mem })
  check('#142 claim switches effort to low, route unchanged', selections.length === 1 && cur.provider === 'prov' && cur.model === 'main' && cur.reasoningEffort === 'low', JSON.stringify(selections))
  // 同组后续步骤重复领取不重复切
  claimed({ agent, message: memoryMsg('[meow-memory-reflect] 反思') })
  check('#142 repeated memory claim is a no-op while pending', selections.length === 1)
  // 3) 整理轮结束（宿主先记 turn/end）→ 立刻还原 Medium
  sessionEvent({ id: sid, header: { id: sid, cwd: ws } }, { type: 'turn/end', time: Date.now() })
  check('#142 turn/end restores original effort', selections.length === 2 && cur.reasoningEffort === 'medium' && cur.provider === 'prov' && cur.model === 'main', JSON.stringify(selections.at(-1)))
  // 4) 普通消息被领取 → 不再是整理档位
  claimed({ agent, message: userMsg })
  check('#142 ordinary claim keeps restored effort', cur.reasoningEffort === 'medium' && selections.length === 2)
  sessionEvent(agent.session, { type: 'step/start', time: Date.now() })
  // 5) 用户整理期间手动改档（High）→ 结束后以用户为准，不写回 Medium
  claimed({ agent, message: mem })
  check('#142 override active before manual selection', cur.reasoningEffort === 'low')
  agent.model.select({ provider: 'prov', model: 'main', reasoningEffort: 'high' })
  sessionEvent({ id: sid, header: { id: sid, cwd: ws } }, { type: 'turn/end', time: Date.now() })
  check('#142 manual effort change during memory turn wins', cur.reasoningEffort === 'high', JSON.stringify(cur))
  claimed({ agent, message: userMsg })
  check('#142 user-picked effort survives ordinary claim', cur.reasoningEffort === 'high')
  sessionEvent(agent.session, { type: 'step/start', time: Date.now() })
  // 6) 没有 turn/end 的边缘情况（取消/报错）→ idle 兜底还原
  cur = { provider: 'prov', model: 'main', reasoningEffort: 'medium' }
  selections.length = 0
  claimed({ agent, message: mem })
  status({ agent, status: 'idle' })
  check('#142 idle fallback restores original effort', selections.length === 2 && cur.reasoningEffort === 'medium', JSON.stringify(selections))
  // 7) 同批先来整理再来普通消息 → 普通消息优先，立即还原
  selections.length = 0
  claimed({ agent, message: mem })
  claimed({ agent, message: userMsg })
  check('#142 ordinary message in same batch wins over memory override', cur.reasoningEffort === 'medium' && selections.length === 2 && selections.at(-1).reasoningEffort === 'medium', JSON.stringify(selections))
  claimed({ agent, message: mem })
  check('#142 later memory claim in mixed batch cannot lower effort', selections.length === 2 && cur.reasoningEffort === 'medium')
  sessionEvent(agent.session, { type: 'step/start', time: Date.now() })
  cur = { provider: 'prov', model: 'main' }
  claimed({ agent, message: mem })
  check('#142 explicit low overrides implicit effort', cur.reasoningEffort === 'low')
  sessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } }, time: Date.now() })
  check('#142 abort restores implicit effort', !('reasoningEffort' in cur))
  // 8) 模型不同 → 整路由切换同样在 claim 时进行（入队不动），轮末还原主路由与档位
  const d2 = makeCtx()
  await applyGateOff(d2.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'other/model', effort: 'low' } })
  let cur2 = { provider: 'prov', model: 'main', reasoningEffort: 'medium' }
  const sel2 = []
  const a2 = { followup: () => {}, model: { current: () => ({ ...cur2 }), select: (s) => { sel2.push(s); cur2 = { ...s } } }, session: { header: { id: 's-142b', cwd: ws } } }
  sendMemoryTurn(a2, memoryMsg('[meow-memory-dream] 整理'), ws, '.dsh-meow', 'tag142b')
  check('#142 different delegate model does not switch at enqueue', sel2.length === 0, JSON.stringify(sel2))
  d2.handlers['agent/inbox/claimed']({ agent: a2, message: memoryMsg('[meow-memory-dream] 整理'), turn: 1 })
  check('#142 different delegate model switches route at claim', sel2.length === 1 && cur2.provider === 'other' && cur2.model === 'model' && cur2.reasoningEffort === 'low', JSON.stringify(sel2))
  d2.handlers['session/event']({ id: 's-142b', header: { id: 's-142b', cwd: ws } }, { type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  check('#142 different delegate model restores main route at turn/end', cur2.provider === 'prov' && cur2.model === 'main' && cur2.reasoningEffort === 'medium', JSON.stringify(cur2))
}

// #71：反思/dream 轮结束后的普通请求不得继承 delegate 路由。宿主把每次请求的实际路由写进
// request/header，modelSelection 投影的 lastUsed 随之变成 delegate；插件必须还原被覆盖的主模型，
// 且绝不覆盖用户在 dream 期间的选择（用日志里的 model/selection 事件识别）。
{
  const sig = new AbortController().signal
  const header = (provider, model) => ({ type: 'request/header', data: { header: { config: { provider, model } } } })
  const reflectTurn = () => [events.turnStart(), { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-reflect] 反思任务' }] } }]
  const setup = async () => {
    const d = makeCtx()
    await apply(d.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', delegate: { model: 'prov/main' } })
    return d.handlers['agent/request']
  }
  const call = (reqHandler, log, sid, turn, seed) => reqHandler({ agent: { session: { header: { cwd: ws, id: sid }, events: log } }, turn, step: 1, signal: sig }, async () => seed)

  // 场景 1：主模型 header 已消费（pending=null）→ 反思轮覆盖 → 普通轮必须还原
  const req1 = await setup()
  const log1 = reflectTurn()
  log1.push(header('base', 'base-model')) // 历史：主模型请求已落 header，pending 已被消费
  const ovr1 = await call(req1, log1, 's-71a', 6, { provider: 'base', model: 'base-model' })
  check('#71 reflect turn still overrides to delegate', ovr1.provider === 'prov' && ovr1.model === 'main', JSON.stringify(ovr1))
  log1.push(header(ovr1.provider, ovr1.model)) // 宿主把 delegate 请求写进 header → lastUsed=delegate
  // 同一反思轮第 2 个请求：seed 已是 delegate header 回落，不得把 delegate 记成主模型
  const ovr1b = await call(req1, log1, 's-71a', 6, { provider: 'prov', model: 'main' })
  check('#71 repeated delegate step keeps the first main route', ovr1b.provider === 'prov' && ovr1b.model === 'main')
  log1.push(events.turnStart())
  const ord1 = await call(req1, log1, 's-71a', 7, { provider: 'prov', model: 'main', reasoningEffort: 'max' })
  check('#71 ordinary turn after delegate restores the main model', ord1.provider === 'base' && ord1.model === 'base-model', JSON.stringify(ord1))
  check('#71 restore clears inherited reasoning effort', ord1.reasoningEffort === undefined, JSON.stringify(ord1))
  const ord1b = await call(req1, log1, 's-71a', 8, { provider: 'base', model: 'base-model' })
  check('#71 restore is one-shot (no stale state)', ord1b.provider === 'base' && ord1b.model === 'base-model')

  // 场景 2：用户在 dream 期间亲手选中 delegate 模型本身 → 放行（不还原）
  const req2 = await setup()
  const log2 = reflectTurn()
  log2.push(header('base', 'base-model'))
  const ovr2 = await call(req2, log2, 's-71b', 6, { provider: 'base', model: 'base-model' })
  log2.push(header(ovr2.provider, ovr2.model))
  log2.push({ type: 'model/selection', data: { provider: 'prov', model: 'main' } }) // 用户手动选回 delegate
  log2.push(events.turnStart())
  const ord2 = await call(req2, log2, 's-71b', 7, { provider: 'prov', model: 'main' })
  check('#71 user-selected delegate model is never overridden', ord2.provider === 'prov' && ord2.model === 'main', JSON.stringify(ord2))

  // 场景 3：用户在 dream 期间选了别的模型 → 放行（路由不同即清账）
  const req3 = await setup()
  const log3 = reflectTurn()
  log3.push(header('base', 'base-model'))
  await call(req3, log3, 's-71c', 6, { provider: 'base', model: 'base-model' })
  log3.push(events.turnStart())
  const ord3 = await call(req3, log3, 's-71c', 7, { provider: 'other', model: 'picked' })
  check('#71 user-picked different model wins', ord3.provider === 'other' && ord3.model === 'picked')

  // 场景 4：子代理请求 → 既不覆盖也不还原
  const req4 = await setup()
  const log4 = reflectTurn()
  const out4 = await req4({ agent: { session: { header: { cwd: ws, id: 's-71d', origin: 'subagent' }, events: log4 } }, turn: 1, step: 1, signal: sig }, async () => ({ provider: 'base', model: 'base-model' }))
  check('#71 subagent request untouched by restore', out4.provider === 'base' && out4.model === 'base-model')
}

// isMemoryTaskTurn 单元：跨 turn 边界（marker 只认当前 turn，上一轮的 marker 不残留）
{
  const { isMemoryTaskTurn } = await import('./lib/index.js')
  const prevTurnReflect = [events.turnStart(), { type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-reflect] 上一轮反思' }] } }, { type: 'turn/end', data: {} }, events.turnStart(), events.userMsg('新一轮正常对话')]
  check('isMemoryTaskTurn: marker from previous turn does not leak', isMemoryTaskTurn(prevTurnReflect) === false)
  check('isMemoryTaskTurn: no turn/start → false', isMemoryTaskTurn([{ type: 'user/message', data: { content: [{ type: 'text', text: '[meow-memory-dream] x' }] } }]) === false)
}

// ── #146 整理任务消息判定：无 form + 以标记开头 ────────────────────────────────
// 报告人现场：长期记忆快照的正文引用了 "[meow-memory-reflect]"（这套机制很容易被记成
// 记忆），旧判定「全文包含标记」把每个被快照注入的普通用户轮都当成整理轮：
// sawReflect=true → 长轮的自动反思被跳过；isMemoryTaskTurn 误命中 → 普通请求按
// delegate 覆盖模型。任务消息只有一种形态：插件 source、没有 form、以标记开头。
{
  const { isMemoryTaskTurn, scanTurn, isMeowTaskMessage } = await import('./lib/index.js')
  const R = '[meow-memory-reflect]'
  const D = '[meow-memory-dream]'
  const MEOW = { kind: 'plugin:meow-memory' }
  const msg = (text, source) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source } })
  const taskReflect = msg(`${R} 反思任务`, MEOW)
  const taskDream = msg(`${D} 整理任务`, MEOW)
  const legacySteer = msg(`${D} 旧宿主 steer 帧（无 source）`, undefined)
  const snapshotQuoting = msg(`===== 长期记忆 =====\n自动反思的消息以 ${R} 开头`, { ...MEOW, form: 'snapshot' })
  const noticeQuoting = msg(`提示：${D} 是整理任务`, { ...MEOW, form: 'notice' })
  const userQuoting = events.userMsg(`这个 ${R} 标记是什么意思`)
  const turnWith = (...msgs) => [events.turnStart(), ...msgs]

  // 判定函数本身
  check('#146 任务消息：插件 source + 无 form + 以标记开头', isMeowTaskMessage(MEOW, `${R} x`, [R]) === true)
  check('#146 开头有空白也算', isMeowTaskMessage(MEOW, `  \n${D} x`, [D]) === true)
  check('#146 退役 source 形态（plugin + 插件名）仍认', isMeowTaskMessage({ kind: 'plugin', plugin: 'meow-memory' }, `${R} x`, [R]) === true)
  check('#146 旧宿主 steer 帧（无 source、以标记开头）仍认', isMeowTaskMessage(undefined, `${D} x`, [D]) === true)
  check('#146 快照（form=snapshot）引用标记不算', isMeowTaskMessage({ ...MEOW, form: 'snapshot' }, `长期记忆：${R} 是反思标记`, [R]) === false)
  check('#146 通知（form=notice）引用标记不算', isMeowTaskMessage({ ...MEOW, form: 'notice' }, `${D} 是整理任务`, [D]) === false)
  check('#146 标记不在开头不算', isMeowTaskMessage(MEOW, `关于 ${R} 的说明`, [R]) === false)
  check('#146 用户亲手发的引用标记不算', isMeowTaskMessage({ kind: 'user' }, `${R} 我自己打的`, [R]) === false)
  check('#146 别的插件的消息不算', isMeowTaskMessage({ kind: 'plugin:other' }, `${R} x`, [R]) === false)

  // 两个读侧判定
  check('#146 isMemoryTaskTurn：快照引用标记的普通用户轮不再误判', isMemoryTaskTurn(turnWith(userQuoting, snapshotQuoting)) === false)
  check('#146 isMemoryTaskTurn：通知引用标记不算', isMemoryTaskTurn(turnWith(noticeQuoting)) === false)
  check('#146 isMemoryTaskTurn：真任务消息照常命中', isMemoryTaskTurn(turnWith(taskReflect)) === true && isMemoryTaskTurn(turnWith(taskDream)) === true && isMemoryTaskTurn(turnWith(legacySteer)) === true)
  check('#146 scanTurn：快照引用标记不再算「本轮已反思」', scanTurn(turnWith(events.assistantWithTool('bash'), snapshotQuoting)).sawReflect === false)
  check('#146 scanTurn：真反思消息仍算', scanTurn(turnWith(taskReflect)).sawReflect === true)

  // session/event：快照引用标记落盘，不把普通轮拉成「插件轮」（否则吃整理轮步数上限）
  {
    const ws146 = mkdtempSync(join(tmpdir(), 'mm-146-'))
    const a146 = { session: { id: 's-146', header: { cwd: ws146, id: 's-146' } }, steer: () => {} }
    const passes146 = async () => preStep({ agent: a146, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] })).then(() => true, () => false)
    handlers['session/event'](a146.session, { type: 'turn/start', data: {} })
    handlers['session/event'](a146.session, snapshotQuoting)
    let normalOk = true
    for (let i = 0; i < 40; i++) if (!(await passes146())) { normalOk = false; break }
    check('#146 session/event：快照引用标记不算插件轮（40 步不熔断）', normalOk === true)
    handlers['session/event'](a146.session, { type: 'turn/start', data: {} })
    handlers['session/event'](a146.session, taskDream)
    let capFired = false
    for (let i = 0; i < 40; i++) if (!(await passes146())) { capFired = true; break }
    check('#146 session/event：真任务消息仍算插件轮（步数上限照常生效）', capFired === true)
    closeAllDbs() // Windows 文件锁
    rmSync(ws146, { recursive: true, force: true })
  }

  // 工具侧（editHistory 场景）：快照引用标记的普通轮，写入出处仍是 jot
  {
    const wsET = mkdtempSync(join(tmpdir(), 'mm-146-tools-'))
    const dbET = new MemoryDb(memoryDbPath(wsET)) // 测试先建库：信任门若开着会判「非本机创建」，下面显式信任
    trustWorkspace(wsET)
    const regT = []
    const modET = await import('./lib/index.js')
    modET.registerMemoryTools((t) => regT.push(t), '.dsh-meow')
    const rememberT = Object.fromEntries(regT.map((t) => [t.name, t]))['memory_remember']
    const sidET = 'session-abcdef12-3333-4444-5555-666666666666'
    const execET = (evT) => ({ agent: { session: { header: { id: sidET, cwd: wsET }, events: evT } } })
    const rT = await rememberT.execute({ content: '部署端口是 3081', project: 'p', keywords: ['k'], importance: 2 }, execET([{ type: 'turn/start' }, userQuoting, snapshotQuoting]))
    check('#146 editHistory：快照引用标记的普通轮，写入出处仍是 jot', dbET.findById(rT.id).row.editHistory_infoFrom === 'jot-remember-abcdef12-turn(1)', dbET.findById(rT.id).row.editHistory_infoFrom)
    const rT2 = await rememberT.execute({ content: '整理轮里新建的条目', project: 'p', keywords: ['k'], importance: 2 }, execET([{ type: 'turn/start' }, taskDream]))
    check('#146 editHistory：真整理轮照常记 turnRange', dbET.findById(rT2.id).row.editHistory_infoFrom === 'dream-remember-abcdef12-turnRange(1,1)', dbET.findById(rT2.id).row.editHistory_infoFrom)
    dbET.close()
    closeAllDbs()
    rmSync(wsET, { recursive: true, force: true })
  }
}

// ═══════════════════════ /dream 用户命令（dsh 命令平面） ═══════════════════════

// 定义形状 + handler 全路径。语义=手动触发：直接 startWindowDream，不吃峰时抑制/空闲检查。
{
  const def = dreamCommandDefinition({ logger: { info: () => {}, warn: () => {}, error: () => {} } }, '.dsh-meow')
  check('/dream command shape', def.name === 'dream' && typeof def.description === 'string' && def.description.length > 0)

  // 成功路径：本窗口有记忆 → steer 发出第 1 组 + 租约建立 + success 文案
  const wsCmd = mkdtempSync(join(tmpdir(), 'mm-cmd-'))
  const dbCmd = getDb(wsCmd, '.dsh-meow')
  dbCmd.insert({ level: 'fact', content: '/dream 命令测试条目 特异词zz', project: 'dsh', source_session: 's-cmd' })
  const steeredC = []
  const agentC = { session: { header: { cwd: wsCmd, id: 's-cmd' } }, steer: (m) => steeredC.push(m) }
  const r1 = await def.handler({ agent: agentC })
  check('/dream starts window dream', r1.kind === 'success' && r1.text.includes('已触发'), JSON.stringify(r1))
  check('/dream steers round 1 with marker', steeredC.length === 1 && JSON.stringify(steeredC[0]).includes('[meow-memory-dream]'))
  check('/dream claims lease', dbCmd.getDreamLease('s-cmd') !== null)
  // 占用中：第二次调用 → error 且不重复 steer
  const r2 = await def.handler({ agent: agentC })
  check('/dream busy → error', r2.kind === 'error' && r2.text.includes('进行中'), JSON.stringify(r2))
  check('/dream busy no extra steer', steeredC.length === 1)
  abortDream(agentC, '.dsh-meow')

  // 空窗口：topic 轮恒触发（回顾建新）→ 也成功启动（与 memory_dream 工具行为一致）
  const wsEmpty = mkdtempSync(join(tmpdir(), 'mm-cmd-empty-'))
  const dbEmpty = getDb(wsEmpty, '.dsh-meow')
  dbEmpty.touchWindow('s-empty', wsEmpty, Date.now())
  const steeredE = []
  const agentE2 = { session: { header: { cwd: wsEmpty, id: 's-empty' } }, steer: (m) => steeredE.push(m) }
  const rNone = await def.handler({ agent: agentE2 })
  check('/dream empty window still starts (topic round)', rNone.kind === 'success' && steeredE.length === 1, JSON.stringify(rNone))
  abortDream(agentE2, '.dsh-meow')

  // 守卫：子代理会话拒绝
  const rSub = await def.handler({ agent: { session: { header: { cwd: wsCmd, id: 's-sub', origin: 'subagent', parentSession: 's-cmd' } } } })
  check('/dream rejects subagent', rSub.kind === 'error' && rSub.text.includes('主会话'), JSON.stringify(rSub))
  // 守卫：无 cwd
  const rNoWs = await def.handler({ agent: { session: { header: { id: 's-nows' } } } })
  check('/dream requires cwd', rNoWs.kind === 'error' && rNoWs.text.includes('工作区'), JSON.stringify(rNoWs))
  // 守卫：无会话 id
  const rNoId = await def.handler({ agent: { session: { header: { cwd: wsCmd } } } })
  check('/dream requires session id', rNoId.kind === 'error' && rNoId.text.includes('会话 id'), JSON.stringify(rNoId))
  // 守卫：invocation.agent 缺失
  const rNoAgent = await def.handler({})
  check('/dream requires agent', rNoAgent.kind === 'error', JSON.stringify(rNoAgent))

  getDb(wsCmd, '.dsh-meow').close() // 显式关库：Windows 下 WAL 句柄未释放会挡住 rmSync（EBUSY）
  getDb(wsEmpty, '.dsh-meow').close()
  rmSync(wsCmd, { recursive: true, force: true })
  rmSync(wsEmpty, { recursive: true, force: true })
}

// 注册接线：commands 服务就绪时 apply 自动注册 /dream（ctx.effect 包装，disposer 收集）
{
  const registeredC = []
  const disposers = []
  const { ctx: ctxCmd } = makeCtx()
  ctxCmd.get = (name) => name === 'commands'
    ? { register: (def) => { registeredC.push(def); return () => {} } }
    : undefined
  ctxCmd.effect = (fn) => {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
    return d
  }
  await applyGateOff(ctxCmd, { enabled: true })
  // #64 的信任入口 2026-12-14 迁到工作区「…」菜单（client-trust-menu.ts），
  // 命令平面只剩 /dream 一条。
  check('/dream auto-registered via commands service', registeredC.length === 1 && registeredC[0].name === 'dream',
    JSON.stringify(registeredC.map((d) => d.name)))
}


// ── issue #21：settings 链路（inject 回调永远异步）下 user 层必须生效 ──
// 真 cordis 里 inject 回调跑在异步启动的子 fiber 中，永不与注册同步；而老的 makeCtx
// 根本没有 inject/settings，整条设置链路被 applyInner 的 try/catch 吞掉——这就是
// 「user 层从未生效」长期没被测到的原因。这个 mock 补齐真形状：异步 inject +
// settings 服务（installSection 时同步回填 setSource）。
function makeSettingsCtx(userLayer) {
  const tools = []
  const settingsSvc = {
    installSection: (_owner, _ns, _schema, _entry, hooks) => {
      hooks.setSource(() => userLayer)
      return () => {}
    },
  }
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: console.error },
    tools: { register: (t) => tools.push(t) },
    on: () => {},
    effect: () => () => {},
    subagents: { start: () => { throw new Error('subagents not expected in tests') } },
    get: (n) => (n === 'settings' ? settingsSvc : undefined),
    // 与真 cordis 一致：回调**不同步**执行（下一拍微任务才跑）
    inject: (_deps, cb) => { queueMicrotask(() => cb({ settings: settingsSvc, effect: ctx.effect })) },
  }
  return { ctx, tools }
}

// ① user 层 enabled:false 必须真的关掉（旧代码忽略它 → 照常注册 7 个工具）
const sc1 = makeSettingsCtx({ enabled: false })
await applyGateOff(sc1.ctx, { enabled: true, projectDir: '.dsh-meow' })
check('issue#21 user 层 enabled:false 生效（不注册工具）', sc1.tools.length === 0, `got ${sc1.tools.length}`)
// ② user 层 promptLang 必须真的写进 prompt-loader
const sc2 = makeSettingsCtx({ promptLang: 'en' })
await applyGateOff(sc2.ctx, { enabled: true, projectDir: '.dsh-meow' })
check('issue#21 user 层 promptLang 生效', getPromptLang() === 'en', `got ${getPromptLang()}`)
setPromptLang('zh')
// ③ 未被 user 层覆盖的字段仍按 patch 层跑（user 层是字段级覆盖、不是整层替换）
const sc3 = makeSettingsCtx({ promptLang: 'zh' })
await applyGateOff(sc3.ctx, { enabled: true, projectDir: '.dsh-meow', hitTopK: 9 })
check('issue#21 未被 user 层覆盖的字段仍走 patch（工具照常注册）', sc3.tools.length === 8, `got ${sc3.tools.length}`)

// ── 0.1.7 宿主盲区补丁：describe 值冻结修正 + homeDirPresets 注入 + write 热切换 ──
// 0.1.7 的 SettingsForms.write 只落盘从不重载 entry：describe 的 value 冻结在启动值、
// user 层却新鲜——设置页 radio 因此停在旧位置（2026-09-25 实车分裂实证）。壳=describe
// 现场重算 value=base⊕user + base 注入 homeDirPresets（不进 value，防 decode 失败）；
// write 成功侧补 hotSwitchHomeDir（default=当前目录 → 幂等 no-op，链路不炸即可）。
{
  class FakeSettings017 {
    constructor(rows) { this.rows = rows; this.wrote = null }
    async write(ns, _change, _expected) { this.wrote = ns; return 'ok' }
    describe() { return this.rows }
  }
  const rows017 = [{
    ns: 'meow-memory', revision: 3, schema: {}, applies: 'live',
    value: { enabled: true, projectDir: '.dsh-meow', homeDir: 'stale-frozen-at-boot' },
    base: { enabled: true, projectDir: '.dsh-meow', homeDir: '' },
    user: { homeDir: 'default' },
  }, { ns: 'other-ns', revision: 1, value: { x: 1 }, base: {}, user: {} }]
  const svc017 = new FakeSettings017(rows017)
  const ctx017 = {
    logger: { info: () => {}, warn: () => {}, error: console.error },
    tools: { register: () => {} },
    on: () => {},
    effect: () => () => {},
    get: (n) => (n === 'settings' ? svc017 : undefined),
    // 真 cordis 会静默吞 inject 回调里的同步异常（0.1.7 上 compat 必抛 'neither'）；
    // 裸 mock 不吞会炸测试进程——补齐同款语义。
    inject: (_deps, cb) => { queueMicrotask(() => { try { cb({ settings: svc017, effect: ctx017.effect }) } catch { /* cordis 静默吞 */ } }) },
  }
  await applyGateOff(ctx017, { enabled: true, projectDir: '.dsh-meow' })
  const proto017 = Object.getPrototypeOf(svc017)
  check('0.1.7 describe/write 壳已装配', proto017.__meowValueRefresh === true && proto017.__meowWriteHook === true,
    JSON.stringify({ v: proto017.__meowValueRefresh, w: proto017.__meowWriteHook }))
  const meowRow = svc017.describe().find((r) => r.ns === 'meow-memory')
  check('0.1.7 describe value 现场重算=base⊕user（不再冻结）',
    meowRow.value.homeDir === 'default' && meowRow.value.projectDir === '.dsh-meow', JSON.stringify(meowRow.value))
  check('0.1.7 homeDirPresets 注入 base、不进 value（value 过 schema decode）',
    typeof meowRow.base.homeDirPresets === 'object' && meowRow.value.homeDirPresets === undefined,
    JSON.stringify({ b: typeof meowRow.base.homeDirPresets, v: meowRow.value.homeDirPresets }))
  check('0.1.7 非我方命名空间原样透传', svc017.describe()[1].base.homeDirPresets === undefined, '')
  await svc017.write('meow-memory', () => ({}))
  check('0.1.7 write 成功侧热切换链路不炸（default→当前目录 no-op）', svc017.wrote === 'meow-memory', '')
  // 0.1.6 形状（installSection 在）绝不装壳——原生链路全在，包装反而多此一举
  const svcLegacy = { installSection: (_o, _n, _s, _e, hooks) => { hooks.setSource(() => ({})); return () => {} } }
  const ctxLegacy = {
    logger: { info: () => {}, warn: () => {}, error: console.error },
    tools: { register: () => {} },
    on: () => {},
    effect: () => () => {},
    get: (n) => (n === 'settings' ? svcLegacy : undefined),
    inject: (_deps, cb) => { queueMicrotask(() => cb({ settings: svcLegacy, effect: ctxLegacy.effect })) },
  }
  await applyGateOff(ctxLegacy, { enabled: true, projectDir: '.dsh-meow' })
  check('0.1.6 原生链路不装壳（Object.prototype 不被污染）',
    Object.getPrototypeOf(svcLegacy).__meowValueRefresh === undefined && Object.getPrototypeOf(svcLegacy).__meowWriteHook === undefined, '')
}

// disabled
const { ctx: ctxOff, tools: toolsOff, handlers: handlersOff } = makeCtx()
await applyGateOff(ctxOff, { enabled: false })
check('disabled registers nothing', toolsOff.length === 0 && Object.keys(handlersOff).length === 0)

db.close(); db2.close(); db3.close(); db4.close()
dbW.close()
closeAllDbs()
rmSync(ws, { recursive: true, force: true })
rmSync(ws2, { recursive: true, force: true })
rmSync(ws3, { recursive: true, force: true })
rmSync(ws4, { recursive: true, force: true })
rmSync(wsUp, { recursive: true, force: true })
rmSync(wsD, { recursive: true, force: true })
rmSync(wsR, { recursive: true, force: true })
rmSync(wsIcon, { recursive: true, force: true })
rmSync(wsNoDb, { recursive: true, force: true })

// ── issue #27：已删除的工作区目录不被 loadWindowIndex 复活 ──
{
  const tmp = mkdtempSync(join(tmpdir(), 'meow-i27-'))
  const wsLive = join(tmp, 'ws-live')
  const wsDead = join(tmp, 'ws-dead')
  mkdirSync(join(wsLive, '.dsh-meow'), { recursive: true })
  // 存活工作区先建库（模拟真实使用过的状态）
  getDb(wsLive, '.dsh-meow').close()
  const indexFile = join(tmp, 'window-index.json')
  writeFileSync(indexFile, JSON.stringify({ 's-live': wsLive, 's-dead': wsDead }))
  loadWindowIndex('.dsh-meow', indexFile)
  check('issue#27 存活工作区的索引恢复不受影响', existsSync(join(wsLive, '.dsh-meow', 'memory.db')))
  check('issue#27 已删除的工作区目录不被复活', !existsSync(wsDead))
  check('issue#27 存活工作区目录不被误删', existsSync(wsLive))
  closeAllDbs()
  rmSync(tmp, { recursive: true, force: true })
}

// ── 主目录日志清扫：48h 保留 + perf.log 轮转（白名单精确点名，绝不 glob）──
{
  const tmp = mkdtempSync(join(tmpdir(), 'meow-sweep-'))
  const stale = (Date.now() - 49 * 3600 * 1000) / 1000 // 超 48h 一小时
  const fresh = (Date.now() - 1 * 3600 * 1000) / 1000
  const mk = (name, mtimeSec, body = 'x') => {
    writeFileSync(join(tmp, name), body)
    utimesSync(join(tmp, name), mtimeSec, mtimeSec)
  }
  // 白名单：两个超期该删、两个新鲜该留
  mk('perf.log', stale)
  mk('apply-error.log', stale)
  mk('settings-register-error.log', fresh)
  mk('perf.log.old', fresh)
  // 非白名单住户：就算超期也绝不能动（误删防线）
  mk('window-index.json', stale, '{}')
  mk('migrate-v0-state.json', stale, '{"migrated":true}')
  mk('migrate-v0-state.json.bak-2026', stale, '{}')
  mkdirSync(join(tmp, 'prompts'))

  const r = sweepHomeLogs(tmp, Date.now())
  check('sweep 超期白名单被删（perf.log）', !existsSync(join(tmp, 'perf.log')))
  check('sweep 超期白名单被删（apply-error.log）', !existsSync(join(tmp, 'apply-error.log')))
  check('sweep 新鲜白名单保留（settings-register-error.log）', existsSync(join(tmp, 'settings-register-error.log')))
  check('sweep 新鲜白名单保留（perf.log.old）', existsSync(join(tmp, 'perf.log.old')))
  check('sweep 非白名单超期也不碰（window-index.json）', existsSync(join(tmp, 'window-index.json')))
  check('sweep 非白名单超期也不碰（migrate-v0-state.json 及 .bak）', existsSync(join(tmp, 'migrate-v0-state.json')) && existsSync(join(tmp, 'migrate-v0-state.json.bak-2026')))
  check('sweep 非白名单不碰（prompts/ 目录）', existsSync(join(tmp, 'prompts')))
  check('sweep 返回值记账（swept=2 rotated=false）', r.swept.length === 2 && r.swept.includes('perf.log') && r.swept.includes('apply-error.log') && !r.rotated)

  // 轮转：新鲜 perf.log 超 5MB → 改名 .old（覆盖上一代）
  const big = 'y'.repeat(5 * 1024 * 1024 + 1)
  writeFileSync(join(tmp, 'perf.log'), big)
  const r2 = sweepHomeLogs(tmp, Date.now())
  check('sweep 轮转：超 5MB 的 perf.log 改名为 .old', r2.rotated && !existsSync(join(tmp, 'perf.log')) && existsSync(join(tmp, 'perf.log.old')))
  check('sweep 轮转保一代：.old 内容正是刚轮转的大文件', readFileSync(join(tmp, 'perf.log.old'), 'utf8') === big)

  // 幂等：无 perf.log 时轮转静默跳过不炸
  const r3 = sweepHomeLogs(tmp, Date.now())
  check('sweep 幂等：无 perf.log 时轮转静默跳过', !r3.rotated && !existsSync(join(tmp, 'perf.log')))

  rmSync(tmp, { recursive: true, force: true })
}

// ── 全局目录：预设解析 + 迁移切换（home-dir.ts；红线=绝不删旧目录/绝不覆盖非空目标）──
{
  const savedReal = activeHomeDir()
  const tmp = mkdtempSync(join(tmpdir(), 'meow-homedir-'))
  // 本块整段断言「无 env 时的回落语义」——文件顶部的信任门隔离 env
  //（MEOW_MEMORY_HOME，#64）块内缺席，块末装回。
  const savedMmEnvHomeHd = process.env.MEOW_MEMORY_HOME
  delete process.env.MEOW_MEMORY_HOME

  // resolveHomeDir：预设/缺省/非法输入
  check('resolveHomeDir: default 标记=平台默认目录', resolveHomeDir('default') === DEFAULT_HOME_DIR)
  check('resolveHomeDir: 空/undefined 回落默认', resolveHomeDir('') === DEFAULT_HOME_DIR && resolveHomeDir(undefined) === DEFAULT_HOME_DIR)
  const savedEnv = process.env.DSH_HOME
  process.env.DSH_HOME = join(tmp, 'dshhome')
  check('resolveHomeDir: dsh-storage 预设=DSH_HOME/storages/meow-memory', resolveHomeDir('dsh-storage') === join(tmp, 'dshhome', 'storages', 'meow-memory'))
  // 直接赋 undefined 会存成字符串 "undefined"（#70 起 dshHomeDir 会把它当真值读走）
  if (savedEnv === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedEnv
  check('resolveHomeDir: plugin-root 预设=插件根/storage（绝对路径）', resolveHomeDir('plugin-root') === homeDirPresets()['plugin-root'] && resolve(resolveHomeDir('plugin-root')) === resolveHomeDir('plugin-root'))
  check('resolveHomeDir: 相对路径非法回落默认', resolveHomeDir('relative/path') === DEFAULT_HOME_DIR)
  check('resolveHomeDir: 用户主目录本身非法回落默认', resolveHomeDir(homedir()) === DEFAULT_HOME_DIR)
  const customAbs = join(tmp, 'custom-home')
  check('resolveHomeDir: 合法绝对路径原样通过', resolveHomeDir(customAbs) === resolve(customAbs))
  const savedEnvHome = process.env.MEOW_MEMORY_HOME
  process.env.MEOW_MEMORY_HOME = join(tmp, 'env-home')
  check('resolveHomeDir: env 兜底生效（配置无值时）', resolveHomeDir(undefined) === join(tmp, 'env-home') && resolveHomeDir('') === join(tmp, 'env-home'))
  if (savedEnvHome === undefined) delete process.env.MEOW_MEMORY_HOME
  else process.env.MEOW_MEMORY_HOME = savedEnvHome // 直接赋 undefined 会存成字符串 "undefined"
  check('resolveHomeDir: env 还原后回落默认', resolveHomeDir(undefined) === DEFAULT_HOME_DIR)

  // switchHomeDir：same / 目标非空直接启用 / 同盘 rename 迁移
  const from = join(tmp, 'from-home')
  mkdirSync(from)
  writeFileSync(join(from, 'perf.log'), 'old-perf')
  writeFileSync(join(from, 'window-index.json'), '{}')
  setActiveHomeDir(from)
  let sw = switchHomeDir(from)
  check('switch: 同目录不动', !sw.changed && sw.mode === 'same' && activeHomeDir() === from)

  const busy = join(tmp, 'busy-home')
  mkdirSync(busy)
  writeFileSync(join(busy, 'keep.txt'), 'user-data')
  sw = switchHomeDir(busy)
  check('switch: 目标非空直接启用、绝不覆盖', sw.changed && sw.mode === 'reused-nonempty' && !sw.migrated && readFileSync(join(busy, 'keep.txt'), 'utf8') === 'user-data')
  check('switch: 目标非空时不搬旧内容', !existsSync(join(busy, 'perf.log')))

  const moved = join(tmp, 'moved-home')
  setActiveHomeDir(from) // 上一步 reused 切换已把状态口拨到 busy；本场景从 from-home 起迁
  sw = switchHomeDir(moved)
  check('switch: 空目标走迁移（同盘 rename）', sw.changed && sw.migrated && sw.mode === 'rename')
  check('switch: rename 后旧目录不复存在（同盘移动语义）', !existsSync(from))
  check('switch: 内容完整落到新目录', readFileSync(join(moved, 'perf.log'), 'utf8') === 'old-perf')
  check('switch: 落 home-dir.json 标记', existsSync(join(moved, 'home-dir.json')) && JSON.parse(readFileSync(join(moved, 'home-dir.json'), 'utf8')).migratedFrom === from)
  check('switch: 状态口已切到新目录', activeHomeDir() === moved)

  // 目标为空壳目录：同盘时实现会拆壳后 rename（单盘环境测不到跨盘 copy 分支——
  // 该分支只有 EXDEV/句柄占用触发）；断言迁移成功+内容落位即可。
  const copyFrom = join(tmp, 'copy-from')
  const copyTo = join(tmp, 'copy-to')
  mkdirSync(copyFrom)
  writeFileSync(join(copyFrom, 'apply-error.log'), 'err')
  mkdirSync(copyTo)
  setActiveHomeDir(copyFrom)
  sw = switchHomeDir(copyTo)
  check('switch: 空壳目标迁移成功', sw.changed && sw.migrated && (sw.mode === 'rename' || sw.mode === 'copy'))
  check('switch: 内容落位+标记在', readFileSync(join(copyTo, 'apply-error.log'), 'utf8') === 'err' && existsSync(join(copyTo, 'home-dir.json')))
  // 「绝不自动删旧目录」红线在 copy 场景成立（rename 场景旧目录消失=OS 移动语义）；
  // 单测以「目标非空绝不覆盖」锁同一条红线：旧目录内容原样保留（上方 keep.txt 断言）。

  // failed：目标是一个文件（不是目录）
  const fileTarget = join(tmp, 'not-a-dir')
  writeFileSync(fileTarget, 'x')
  setActiveHomeDir(copyTo)
  sw = switchHomeDir(fileTarget)
  check('switch: 目标是文件→失败留原地', !sw.changed && sw.mode === 'failed' && sw.error !== undefined && activeHomeDir() === copyTo)

  setActiveHomeDir(savedReal)
  if (savedMmEnvHomeHd === undefined) delete process.env.MEOW_MEMORY_HOME
  else process.env.MEOW_MEMORY_HOME = savedMmEnvHomeHd // 信任门隔离值装回（#64）
  rmSync(tmp, { recursive: true, force: true })
}

// ── #57：webServer 直注册路由的鉴权闸（与官方 /api 同闸；smooth auth-gate 同源实现）──
{
  const makeRes = () => {
    const state = { code: null, body: '' }
    return {
      get statusCode() { return state.code },
      get bodyText() { return state.body },
      writeHead(c) { state.code = c },
      end(b) { state.body = b ?? '' },
    }
  }
  const mustNotRun = () => { throw new Error('handler must not run') }

  // 0.1.5+：requestRejection 语义——403/401 原样短路，undefined 放行
  const g403 = makeRes()
  authGate({ requestRejection: () => 403 }, mustNotRun)({}, g403)
  check('authGate: requestRejection 403 short-circuits (#57)', g403.statusCode === 403)
  const g401 = makeRes()
  authGate({ requestRejection: () => 401 }, mustNotRun)({}, g401)
  check('authGate: requestRejection 401 short-circuits (#57)', g401.statusCode === 401)
  let ran = false
  authGate({ requestRejection: () => undefined }, () => { ran = true })({}, makeRes())
  check('authGate: passes through when not rejected (#57)', ran)
  const g503 = makeRes()
  authGate(undefined, mustNotRun)({}, g503)
  check('authGate: missing connection service → conservative 503 (#57)', g503.statusCode === 503)

  // 旧宿主（≤0.1.2）Host fence：loopback 放行；cross-site / 非 loopback 不在名单 / 异源 Origin 403
  const legacy = (headers) => {
    const r = makeRes()
    let passed = false
    authGate({ trustedHosts: ['192.168.1.10'] }, () => { passed = true })({ headers }, r)
    return { passed, code: r.statusCode }
  }
  check('authGate legacy: loopback passes (#57)', legacy({ host: '127.0.0.1:19387' }).passed)
  check('authGate legacy: cross-site 403 (#57)', legacy({ host: '127.0.0.1:19387', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }).code === 403)
  check('authGate legacy: non-loopback host not in list 403 (#57)', legacy({ host: 'evil.example:80' }).code === 403)
  check('authGate legacy: trustedHosts entry passes (#57)', legacy({ host: '192.168.1.10:19387' }).passed)
  check('authGate legacy: cross-origin origin header 403 (#57)', legacy({ host: '127.0.0.1:19387', origin: 'https://evil.example' }).code === 403)

  // connectionAuthOf：属性访问优先，ctx.get 回退
  check('connectionAuthOf: property access (#57)', connectionAuthOf({ connection: { requestRejection: () => undefined } }) !== undefined)
  check('connectionAuthOf: ctx.get fallback (#57)', connectionAuthOf({ get: (n) => (n === 'connection' ? { requestRejection: () => 403 } : undefined) }) !== undefined)

  // ── #78 authGateLazy：懒解析 + connection 缺失降级环回 fence（替换永久 503）──
  const lazyRes = () => makeRes()
  let degradedCount = 0
  const lazyNoConn = authGateLazy({}, () => {}, { onDegraded: () => { degradedCount++ } })
  const p1 = lazyRes(); let pass1 = false
  lazyNoConn({ headers: { host: '127.0.0.1:19387' } }, p1); pass1 = p1.statusCode === null
  const p2 = lazyRes()
  lazyNoConn({ headers: { host: '127.0.0.1:19387' } }, p2)
  check('#78 lazy: connection 缺失 + 环回 Host → 放行（不再 503）', pass1 && p2.statusCode === null)
  check('#78 lazy: 降级提示只发一次', degradedCount === 1)
  const c1 = lazyRes()
  lazyNoConn({ headers: { host: '127.0.0.1:19387', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } }, c1)
  check('#78 lazy: 降级 fence 挡跨站（sec-fetch-site）', c1.statusCode === 403)
  const c2 = lazyRes()
  lazyNoConn({ headers: { host: 'evil.example:80' } }, c2)
  check('#78 lazy: 降级 fence 挡非环回 Host', c2.statusCode === 403)
  const c3 = lazyRes()
  lazyNoConn({ headers: { host: '127.0.0.1:19387', origin: 'https://evil.example' } }, c3)
  check('#78 lazy: 降级 fence 挡异源 Origin', c3.statusCode === 403)
  // connection 可见 → 官方闸语义（401 短路）
  const lazyConn = authGateLazy({ connection: { requestRejection: () => 401 } }, mustNotRun)
  const g1 = lazyRes()
  lazyConn({ headers: { host: '127.0.0.1:19387' } }, g1)
  check('#78 lazy: connection 可见 → requestRejection 官方闸', g1.statusCode === 401)
  // 晚注册升级：第一次取不到（降级放行），第二次取到（官方闸 403）——懒解析自动升级
  let lateConnection = false
  const lazyLate = authGateLazy({ get: (n) => (n === 'connection' && lateConnection ? { requestRejection: () => 403 } : undefined) }, () => {})
  const l1 = lazyRes()
  lazyLate({ headers: { host: '127.0.0.1:19387' } }, l1)
  lateConnection = true
  const l2 = lazyRes()
  lazyLate({ headers: { host: '127.0.0.1:19387' } }, l2)
  check('#78 lazy: 服务晚到 → 该请求起自动升级官方闸', l1.statusCode === null && l2.statusCode === 403)
}

// ── v0.34.0 迁移安全：老库（无 last_verified_at 列）补列 + 回填，且不碰任何已有数据 ──
{
  const wsMig = mkdtempSync(join(tmpdir(), 'mm-migrate-'))
  const pathMig = memoryDbPath(wsMig)
  let target
  {
    const db = new MemoryDb(pathMig)
    target = db.insert({ level: 'fact', content: '老库条目', project: 'dsh', source_session: 's-old', keywords: ['老库'] })
    db.insert({ level: 'topic', content: '老库话题', title: '老话题', project: 'dsh', source_session: 's-old' })
    // 外部导入可能留下 REAL 时间戳：迁移要能截断成毫秒整数，不能因此把开库搞崩
    const realRow = db.insert({ level: 'fact', content: 'REAL 时间戳条目', project: 'dsh', source_session: 's-old' })
    db.db.prepare('UPDATE fact SET updated_at = ? WHERE id = ?').run(1234.5, realRow.id)
    db.db.prepare('UPDATE fact SET updated_at = ? WHERE id = ?').run(11111, target.id)
    db.db.prepare('UPDATE topic SET updated_at = ?').run(22222)
    // 模拟 0.33.x 的老库结构：只删掉新列，其它列与数据原样（等同用户升级前的库）
    for (const lv of ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']) {
      db.db.exec(`ALTER TABLE ${lv} DROP COLUMN last_verified_at`)
    }
    db.close()
  }
  const db2 = new MemoryDb(pathMig)
  const f2 = db2.findById(target.id).row
  check('migrate: 补列并按 updated_at 回填 last_verified_at', f2.last_verified_at === 11111 && f2.updated_at === 11111, `verified=${f2.last_verified_at} updated=${f2.updated_at}`)
  check('migrate: 回填不碰正文/归属/状态等既有数据', f2.content === '老库条目' && f2.project === 'dsh' && f2.status === 'active' && f2.keywords.join() === '老库')
  check('migrate: 每一层都回填（topic 同口径）', db2.list('topic')[0].last_verified_at === 22222)
  const realAfter = db2.db.prepare(`SELECT typeof(last_verified_at) AS t, last_verified_at AS v FROM fact WHERE content = 'REAL 时间戳条目'`).get()
  check('migrate: REAL 时间戳截断成整数、不阻断迁移', realAfter?.t === 'integer' && realAfter?.v === 1234, JSON.stringify(realAfter))
  const freshRow = db2.insert({ level: 'fact', content: '新代码写入的条目', project: 'dsh' })
  check('migrate: 新写入条目 last_verified_at = null（从没复查过）', db2.findById(freshRow.id).row.last_verified_at === null)
  db2.close()
  // 幂等：再次打开不能把"没复查过"的 NULL 又回填成 updated_at
  const db3 = new MemoryDb(pathMig)
  check('migrate: 再次打开幂等（老条目值不变、新条目仍为 null）',
    db3.findById(target.id).row.last_verified_at === 11111 && db3.findById(freshRow.id).row.last_verified_at === null)
  check('migrate: 表结构完整可用（写入/读取往返）', (() => {
    const r = db3.insert({ level: 'lesson', content: '迁移后写入', project: 'dsh', corrected: 1 })
    const back = db3.findById(r.id).row
    return back.content === '迁移后写入' && back.last_verified_at === null && back.corrected === 1
  })())
  // 并发补列：另一实例抢先补上时 ALTER 会抛 "duplicate column name"，必须视为成功而不是把开库搞崩
  check('migrate: 重复补列幂等（duplicate column 不抛）',
    db3.addColumn('fact', 'probe_col', 'TEXT') === true && db3.addColumn('fact', 'probe_col', 'TEXT') === false)
  // 迁移函数本身再跑一次（列已存在）：只开事务复查、不改值、不抛
  let reRunOk = true
  try {
    db3.migrateLastVerified('fact')
  } catch {
    reRunOk = false
  }
  check('migrate: 迁移函数可重入且不改已有值', reRunOk && db3.findById(target.id).row.last_verified_at === 11111)
  db3.close()
  rmSync(wsMig, { recursive: true, force: true })
}

// ── #154 分支会话继承来的记忆任务在就绪时清掉 ──────────────────────────────────
// 报告人时间线：母会话 T 的收尾阶段把反思任务 followup 进 next-turn（入队事件序号 241），
// 之后才落 turn/end（242）；分支切在 242。子会话的收件箱投影重放前缀 → next-turn 里
// 留着那条任务，而消费事件（244）和整个反思轮都在切点外。这里按宿主 foldInboxSplice
// 的规则重放 splice 事件来模拟子会话的收件箱，remove 则像宿主那样落一条 canceled splice。
{
  const { purgeInheritedMemoryTasks } = await import('./lib/index.js')
  const MEOW = { kind: 'plugin:meow-memory' }
  const task = (id, marker) => ({ id, source: MEOW, content: [{ type: 'text', text: `${marker} 记忆反思任务` }] })
  const splice = (target, start, inserted, removedCount) => ({ type: 'agent/inbox/spliced', data: { target, start, ...(removedCount ? { removedCount } : {}), inserted } })
  const projectInbox = (events) => {
    const q = { 'next-turn': [], 'next-step': [] }
    for (const e of events) {
      if (e.type !== 'agent/inbox/spliced') continue
      q[e.data.target].splice(e.data.start, e.data.removedCount ?? 0, ...e.data.inserted)
    }
    return q
  }
  /** 分支会话：inherited = 母会话被复制的前缀，own = 子会话建立后自己的事件；read = 宿主提供哪种读法 */
  const mkFork = ({ inherited = [], own = [], header = {}, read = 'readEvents', readFails = false, noRemove = false } = {}) => {
    const ownEvents = own.slice()
    const q = projectInbox([...inherited, ...ownEvents])
    const stats = { reads: 0, removed: [] }
    const session = {
      header: { id: 'session-15400000-0000-0000-0000-000000000000', cwd: ws, isSeeded: true, ...header },
      inheritedEventCount: inherited.length,
      ownEvents: () => { stats.reads++; return ownEvents },
      snapshotEvents: (from = 0) => { stats.reads++; return [...inherited, ...ownEvents].slice(from) },
      readEvents: async (from = 0) => { stats.reads++; if (readFails) throw new Error('projection registration is not active'); return [...inherited, ...ownEvents].slice(from) },
    }
    if (read !== 'readEvents') delete session.readEvents
    if (read === 'none') { delete session.ownEvents; delete session.snapshotEvents }
    const inbox = {
      get nextTurn() { return q['next-turn'] },
      get nextStep() { return q['next-step'] },
      remove: noRemove ? undefined : (id) => {
        for (const target of ['next-turn', 'next-step']) {
          const i = q[target].findIndex((m) => m.id === id)
          if (i < 0) continue
          q[target].splice(i, 1)
          ownEvents.push(splice(target, i, [], 1))
          stats.removed.push(id)
          return true
        }
        return false
      },
    }
    return { agent: { session, inbox }, q, stats }
  }
  const endSeed = { type: 'session/end-seed', data: { inherited: true } }
  const ids = (list) => list.map((m) => m.id).join(',')

  // 报告人现场：刚建出来的分支，母会话的入队事件在切点内、消费事件不在
  const stale = task('m-inherited-reflect', '[meow-memory-reflect]')
  const fresh = mkFork({ inherited: [{ type: 'turn/end', data: { reason: { kind: 'completed' } } }, splice('next-turn', 0, [stale])], own: [endSeed] })
  check('#154 新分支的队列里带着母会话的反思任务（复现前提）', ids(fresh.q['next-turn']) === 'm-inherited-reflect')
  check('#154 就绪时移除继承来的反思任务', await purgeInheritedMemoryTasks(fresh.agent) === 1 && fresh.q['next-turn'].length === 0, `next-turn=${ids(fresh.q['next-turn'])}`)
  check('#154 移除像宿主一样落一条 canceled splice（可持久化、重放后仍为空）', (() => {
    const replay = projectInbox([{ type: 'turn/end' }, splice('next-turn', 0, [stale]), endSeed, ...fresh.agent.session.ownEvents()])
    return replay['next-turn'].length === 0
  })())

  // 手动 dream 同理（memory_dream 在回合内入队，同样早于 turn/end）
  const staleDream = task('m-inherited-dream', '[meow-memory-dream]')
  const dreamFork = mkFork({ inherited: [splice('next-turn', 0, [staleDream])], own: [endSeed] })
  check('#154 继承来的手动 dream 任务同样移除', await purgeInheritedMemoryTasks(dreamFork.agent) === 1 && dreamFork.q['next-turn'].length === 0)
  // dream 轮中途分支：后续组是 steer 进 next-step 的
  const groupFork = mkFork({ inherited: [splice('next-step', 0, [task('m-inherited-group', '[meow-memory-dream]')])], own: [endSeed] })
  check('#154 继承来的 dream 后续组（next-step）同样移除', await purgeInheritedMemoryTasks(groupFork.agent) === 1 && groupFork.q['next-step'].length === 0)

  // 用过的分支重新打开：它自己排队、还没跑的任务必须保留
  const ownTask = task('m-own-reflect', '[meow-memory-reflect]')
  const resumed = mkFork({
    inherited: [splice('next-turn', 0, [stale])],
    own: [endSeed, splice('next-turn', 0, [ownTask])],
  })
  check('#154 恢复分支：继承的移除、自己入队的保留', await purgeInheritedMemoryTasks(resumed.agent) === 1 && ids(resumed.q['next-turn']) === 'm-own-reflect', `next-turn=${ids(resumed.q['next-turn'])}`)
  const onlyOwn = mkFork({ inherited: [{ type: 'turn/end' }], own: [endSeed, splice('next-turn', 0, [ownTask])] })
  check('#154 队列里只有自己的任务 → 一条不动', await purgeInheritedMemoryTasks(onlyOwn.agent) === 0 && ids(onlyOwn.q['next-turn']) === 'm-own-reflect')

  // 不归这里管的：用户排队的话、快照 / 通知、别的插件的消息、拿不出生产者身份的消息
  // （哪怕正文带标记——这里是要删消息，判定的口径比「是不是整理轮」更严）
  const foreign = [
    { id: 'u-queued', source: { kind: 'user' }, content: [{ type: 'text', text: '[meow-memory-reflect] 用户引用标记' }] },
    { id: 'm-snapshot', source: { ...MEOW, form: 'snapshot', sections: [] }, content: [{ type: 'text', text: '长期记忆…' }] },
    { id: 'x-other', source: { kind: 'plugin:other' }, content: [{ type: 'text', text: '[meow-memory-reflect] 别的插件' }] },
    { id: 'x-nosource', content: [{ type: 'text', text: '[meow-memory-dream] 没有 source' }] },
  ]
  const mixed = mkFork({ inherited: [splice('next-turn', 0, [stale]), splice('next-step', 0, foreign)], own: [endSeed] })
  check('#154 只移除任务消息：用户的话 / 快照 / 别的插件的原样保留', await purgeInheritedMemoryTasks(mixed.agent) === 1
    && mixed.q['next-turn'].length === 0 && ids(mixed.q['next-step']) === ids(foreign), `next-step=${ids(mixed.q['next-step'])}`)
  // #146 同口径：带 form 的插件消息不算任务
  const formed = task('m-formed', '[meow-memory-reflect]')
  formed.source = { ...MEOW, form: 'notice', summary: '反思' }
  const formedFork = mkFork({ inherited: [splice('next-turn', 0, [formed])], own: [endSeed] })
  check('#154 带 form 的插件消息不算任务', await purgeInheritedMemoryTasks(formedFork.agent) === 0 && formedFork.q['next-turn'].length === 1)
  // 退役形态的生产者身份（{ kind: 'plugin', plugin: 'meow-memory' }，见 source.ts）同样认
  const retired = { id: 'm-retired', source: { kind: 'plugin', plugin: 'meow-memory' }, content: [{ type: 'text', text: '[meow-memory-reflect] 旧形态' }] }
  const retiredFork = mkFork({ inherited: [splice('next-turn', 0, [retired])], own: [endSeed] })
  check('#154 退役形态的插件 source 同样算本插件的任务', await purgeInheritedMemoryTasks(retiredFork.agent) === 1 && retiredFork.q['next-turn'].length === 0)

  // 非分支会话：原样不动，也不读事件
  const plain = mkFork({ inherited: [splice('next-turn', 0, [ownTask])], header: { isSeeded: false }, own: [endSeed] })
  check('#154 非分支会话不动、不读事件', await purgeInheritedMemoryTasks(plain.agent) === 0 && plain.stats.reads === 0 && plain.q['next-turn'].length === 1)
  const unmarked = mkFork({ inherited: [splice('next-turn', 0, [ownTask])], header: { isSeeded: undefined }, own: [endSeed] })
  check('#154 宿主不给 isSeeded → 不动（更老的宿主保持现状）', await purgeInheritedMemoryTasks(unmarked.agent) === 0 && unmarked.q['next-turn'].length === 1)

  // 队列里没有本插件的任务：不读事件（普通分支会话零开销）
  const quiet = mkFork({ inherited: [{ type: 'turn/end' }, splice('next-step', 0, [foreign[0]])], own: [endSeed] })
  check('#154 队列里没有记忆任务 → 不读事件', await purgeInheritedMemoryTasks(quiet.agent) === 0 && quiet.stats.reads === 0)

  // subagent_fork 建的子代理会话同样是 seeded：同一条规则
  const sub = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed], header: { origin: 'subagent', parentSession: 'session-15400000-0000-0000-0000-000000000001' } })
  check('#154 子代理 fork 会话同样清掉继承的任务', await purgeInheritedMemoryTasks(sub.agent) === 1 && sub.q['next-turn'].length === 0)

  // 宿主读法差异：0.2.2 没有 readEvents → ownEvents() / snapshotEvents()，且同步完成（旧宿主不等 promise）
  for (const read of ['ownEvents', 'snapshotEvents']) {
    const f = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed], read })
    const out = purgeInheritedMemoryTasks(f.agent)
    check(`#154 旧宿主 ${read}：同步返回、当场移除`, typeof out === 'number' && out === 1 && f.q['next-turn'].length === 0 && f.stats.reads === 1)
  }
  const noneReader = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed], read: 'none' })
  check('#154 三种读法都没有 → 分不清继承与自发，不动', await purgeInheritedMemoryTasks(noneReader.agent) === 0 && noneReader.q['next-turn'].length === 1)
  const noRemover = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed], noRemove: true })
  check('#154 宿主没有 inbox.remove → 不动、不抛', await purgeInheritedMemoryTasks(noRemover.agent) === 0 && noRemover.q['next-turn'].length === 1)

  // 绝不拖累创建：读事件抛错 / 取消信号已触发 / 载荷残缺
  const failing = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed], readFails: true })
  let failed154 = false
  try { await purgeInheritedMemoryTasks(failing.agent) } catch { failed154 = true }
  check('#154 读事件失败：错误交给调用方（监听器兜住），不动队列', failed154 && failing.q['next-turn'].length === 1)
  const aborted = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed] })
  check('#154 创建已被取消 → 不写', await purgeInheritedMemoryTasks(aborted.agent, { aborted: true }) === 0 && aborted.q['next-turn'].length === 1 && aborted.stats.reads === 0)
  const badInputs = [undefined, null, 42, {}, { session: { header: { isSeeded: true } } }, { session: { header: { isSeeded: true }, inheritedEventCount: 1 }, inbox: { nextTurn: 'nope', remove: () => true } }]
  let badOk154 = true
  for (const input of badInputs) {
    try { if (await purgeInheritedMemoryTasks(input) !== 0) badOk154 = false } catch { badOk154 = false }
  }
  check('#154 残缺载荷一律 0 且不抛', badOk154)

  // 挂载点：agent/created 的监听器绝不抛（这个事件一抛，宿主会判定 agent 创建失败）
  {
    const logs154 = []
    const c154 = makeCtx()
    c154.ctx.logger.info = (m) => logs154.push(String(m))
    c154.ctx.logger.warn = (m) => logs154.push(String(m))
    await applyGateOff(c154.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
    const onCreated = c154.handlers['agent/created']
    check('#154 agent/created 已注册', typeof onCreated === 'function')
    const a = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed] })
    await onCreated({ agent: a.agent, source: 'startup' })
    check('#154 监听器：新分支就绪即清掉继承的任务', a.q['next-turn'].length === 0)
    check('#154 监听器：留一条日志', logs154.some((m) => m.includes('removed 1 inherited memory task') && m.includes('(#154)')), logs154.join(' | '))
    const b = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed], readFails: true })
    let threw154 = false
    try { await onCreated({ agent: b.agent, source: 'resume' }) } catch { threw154 = true }
    check('#154 监听器：内部出错不抛、只 warn', threw154 === false && b.q['next-turn'].length === 1 && logs154.some((m) => m.includes('cleanup failed')), logs154.join(' | '))
    let threwVoid154 = false
    try { await onCreated(undefined); await onCreated({}) } catch { threwVoid154 = true }
    check('#154 监听器：载荷残缺不抛', threwVoid154 === false)
    const d = mkFork({ inherited: [splice('next-turn', 0, [stale])], own: [endSeed], read: 'ownEvents' })
    const before154 = logs154.length
    await onCreated({ agent: d.agent, source: 'startup' })
    check('#154 监听器：旧宿主同步读法下同样清掉', d.q['next-turn'].length === 0 && logs154.length === before154 + 1)
  }
}

// ── v0.40.0：反思轮遮蔽（reflect-mask）──────────────────────────────────────
{
  const mod40 = await import('./lib/index.js')
  const {
    planReflectMask, collectMemoryCalls, buildReflectMaskText, maskReflectTurn,
    maskedReflectTurnsOf, isReflectMaskEvent, markMaskedReflectTurn, readMaskedReflectTurns,
    validateConfigUserLayer, CONFIG_DEFAULTS, factoryDefaultOf,
  } = mod40
  const PLUGIN_MEM = { kind: 'plugin:meow-memory' }
  const REFLECT_TEXT = '[meow-memory-reflect] 记忆反思任务'
  const turnStartEv = (turn) => ({ type: 'turn/start', data: { turn } })
  const userEv = (text, source = PLUGIN_MEM, extra = {}) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source }, ...extra })
  const asstEv = (blocks) => ({ type: 'assistant/message', data: { message: { content: blocks } } })
  const toolCall = (id, name, args = '{}') => ({ type: 'tool-call', id, name, arguments: args })
  const resultEv = (callId, isError = false) => ({ type: 'tool/result', data: { message: { isError, source: { kind: 'tool', callId }, content: [{ type: 'text', text: '{}' }] } } })
  const seqEvs = (list) => list.map((e, i) => ({ seq: i, time: 0, ...e }))
  const surfaceOf = (evs) => evs.filter((e) => e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'tool/result' || e.type === 'system/message' || e.type === 'developer/message').map((e) => e.seq)

  // 1) 基本反思轮：一段覆盖整轮节点；只保留 memory_remember/memory_update 调用 JSON
  {
    const evs = seqEvs([
      turnStartEv(2),
      userEv(REFLECT_TEXT),
      asstEv([toolCall('c1', 'memory_remember', '{"content":"A","project":"p","keywords":["a"],"importance":2}'), toolCall('c2', 'read', '{"path":"x"}')]),
      resultEv('c1'),
      resultEv('c2'),
      asstEv([{ type: 'text', text: '已记录' }]),
    ])
    const surface = surfaceOf(evs)
    const plan = planReflectMask(evs, surface)
    check('v0.40 基本计划：一段覆盖整轮可遮节点', plan !== null && plan.turn === 2 && plan.segments.length === 1
      && JSON.stringify(plan.segments[0].seqs) === JSON.stringify(surface) && plan.segments[0].startSeq === surface[0] && plan.segments[0].endSeq === surface[surface.length - 1])
    check('v0.40 只保留 memory 工具调用（read 丢弃）', plan.calls.length === 1 && plan.calls[0].name === 'memory_remember' && plan.calls[0].argumentsText.includes('"content":"A"'))
    const text = buildReflectMaskText(plan.calls)
    check('v0.40 替换说明：抬头 + 记忆已更新如下 + 调用 JSON', text.startsWith('【记忆反思任务触发】\n记忆已更新如下：\n- memory_remember {') && text.includes('"project":"p"'))
    const noCall = buildReflectMaskText([])
    check('v0.40 无成功调用：只有抬头与占位说明', noCall.startsWith('【记忆反思任务触发】') && noCall.includes('本轮没有新增或更新记忆') && !noCall.includes('{calls}'))
  }

  // 2) 用户插话过的轮次整轮不遮；dream 指令轮不遮；已遮过幂等；旧宿主无 source 的 steer 指令认
  {
    const interject = seqEvs([
      turnStartEv(3),
      userEv(REFLECT_TEXT),
      userEv('用户插话', { kind: 'user' }),
      asstEv([{ type: 'text', text: '回复' }]),
    ])
    check('v0.40 用户插话过的反思轮不遮', planReflectMask(interject, surfaceOf(interject)) === null)

    const dreamOnly = seqEvs([
      turnStartEv(4),
      userEv('[meow-memory-dream] 整理任务'),
      asstEv([{ type: 'text', text: '整理完成' }]),
    ])
    check('v0.40 只有 dream 指令的轮不遮', planReflectMask(dreamOnly, surfaceOf(dreamOnly)) === null)

    const already = seqEvs([
      turnStartEv(5),
      userEv(REFLECT_TEXT),
      asstEv([{ type: 'text', text: '完成' }]),
    ])
    const maskEv = { seq: already.length, time: 0, ...userEv('【记忆反思任务触发】\n记忆已更新如下：\n（无）', { kind: 'plugin:meow-memory', mask: 'reflect' }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [1, 2] }) }
    check('v0.40 已有遮蔽事件（同 turn）→ 幂等返回 null', planReflectMask([...already, maskEv], [3]) === null)

    const legacySteer = seqEvs([
      turnStartEv(6),
      { type: 'user/message', data: { content: [{ type: 'text', text: REFLECT_TEXT }] } }, // 旧宿主 steer：无 source
      asstEv([{ type: 'text', text: '完成' }]),
    ])
    const legacyPlan = planReflectMask(legacySteer, surfaceOf(legacySteer))
    check('v0.40 旧宿主无 source 的 steer 反思指令也认', legacyPlan !== null && legacyPlan.segments.length === 1)
  }

  // 3) 外来节点切断连续段：system / 别的插件注入 / developer 不遮，段按归属拆开；runtime-context 属于可遮
  {
    const evs = seqEvs([
      turnStartEv(7),
      userEv(REFLECT_TEXT),
      asstEv([{ type: 'text', text: 'a1' }]),
      resultEv('x1'),
      { type: 'system/message', data: { message: { content: [] }, source: { kind: 'system-prompt' } } },
      userEv('<system-reminder>ctx', { kind: 'runtime-context', form: 'snapshot' }),
      asstEv([{ type: 'text', text: 'a2' }]),
      userEv('time', { kind: 'time-context' }),
      { type: 'developer/message', data: { message: { content: [] }, source: { kind: 'tool-registry' } } },
      asstEv([{ type: 'text', text: 'a3' }]),
    ])
    const surface = surfaceOf(evs)
    const plan = planReflectMask(evs, surface)
    const sysSeq = evs[4].seq
    const otherSeq = evs[7].seq
    const devSeq = evs[8].seq
    check('v0.40 外来节点切断连续段：共 3 段', plan !== null && plan.segments.length === 3, plan === null ? 'null' : JSON.stringify(plan.segments))
    if (plan !== null) {
      check('v0.40 段1=指令+assistant+tool-result（system 前）', JSON.stringify(plan.segments[0].seqs) === JSON.stringify(surface.slice(0, 3)))
      check('v0.40 段2=runtime-context+assistant（不含 time-context）', JSON.stringify(plan.segments[1].seqs) === JSON.stringify([evs[5].seq, evs[6].seq]))
      check('v0.40 段3=developer 之后的 assistant', JSON.stringify(plan.segments[2].seqs) === JSON.stringify([evs[9].seq]))
      const all = plan.segments.flatMap((s) => s.seqs)
      check('v0.40 外来节点绝不进被遮清单', !all.includes(sysSeq) && !all.includes(otherSeq) && !all.includes(devSeq))
    }
  }

  // 4) PTC 形态：tool/ptc-dispatch 带归一化 arguments；失败调用不进清单；memory_search 不进清单
  {
    const d = (sub, name, args, isError = false) => ({ type: 'tool/ptc-dispatch', data: { rootCallId: 'rc', parentCallId: 'rc', subCallId: sub, name, arguments: args, isError, content: [] } })
    const evs = seqEvs([
      turnStartEv(8),
      userEv(REFLECT_TEXT),
      asstEv([toolCall('rc', 'run_code', '{"code":"..."}')]),
      d('rc:ptc:1', 'memory_remember', { content: 'B', project: 'p' }),
      d('rc:ptc:2', 'memory_update', { id: 'z9', content: 'C' }, true),
      d('rc:ptc:3', 'memory_search', { query: 'q' }),
      d('rc:ptc:4', 'memory_update', { id: 'z1', status: 'archived' }),
      resultEv('rc'),
    ])
    const plan = planReflectMask(evs, surfaceOf(evs))
    const calls = plan === null ? [] : plan.calls
    check('v0.40 PTC：只留成功的 memory_remember/memory_update', calls.length === 2
      && calls[0].name === 'memory_remember' && calls[0].argumentsText === '{"content":"B","project":"p"}'
      && calls[1].name === 'memory_update' && calls[1].argumentsText === '{"id":"z1","status":"archived"}', JSON.stringify(calls))

    // 顶层调用失败（tool/result isError）→ 不进清单
    const failedTop = seqEvs([
      turnStartEv(9),
      userEv(REFLECT_TEXT),
      asstEv([toolCall('c9', 'memory_update', '{"id":"z2","status":"archived"}')]),
      resultEv('c9', true),
    ])
    const p9 = planReflectMask(failedTop, surfaceOf(failedTop))
    check('v0.40 顶层失败调用不进清单', p9 !== null && p9.calls.length === 0)
  }

  // 5) maskedReflectTurnsOf / isReflectMaskEvent
  {
    const maskEv = (seq, sh) => ({ seq, time: 0, type: 'user/message', surfaceOp: { op: 'replace', startSeq: sh, endSeq: sh }, sourceEventSeqs: [sh],
      data: { content: [{ type: 'text', text: '【记忆反思任务触发】' }], source: { kind: 'plugin:meow-memory', mask: 'reflect' } } })
    check('v0.40 isReflectMaskEvent 认遮蔽替换事件', isReflectMaskEvent(maskEv(5, 1)) === true)
    check('v0.40 isReflectMaskEvent 不认普通快照消息', isReflectMaskEvent({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'plugin:meow-memory', form: 'snapshot' }, content: [] } }) === false)
    const log = [
      { seq: 0, type: 'turn/start', data: { turn: 3 } },
      maskEv(2, 1),
      { seq: 3, type: 'turn/end', data: { turn: 3 } },
      { seq: 4, type: 'turn/start', data: { turn: 4 } },
      { seq: 5, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [] } },
    ]
    check('v0.40 maskedReflectTurnsOf 按 turn 归组去重', JSON.stringify(maskedReflectTurnsOf(log)) === '[3]')
  }

  // 6) 假会话（模拟宿主 surface：新版 startSeq/endSeq / 旧版 start/end / 无 replace 能力）
  const makeFakeSession = (evs, opts = {}) => {
    const log = [...evs]
    let nodes = surfaceOf(log)
    const session = {
      get events() { return log },
      get surface() { return { nodes } },
      append(type, data, o) {
        const ev = { type, seq: log.length, time: 0, data, ...(o?.surfaceOp === undefined ? {} : { surfaceOp: o.surfaceOp }), ...(o?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: o.sourceEventSeqs }) }
        if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
          const op = o?.surfaceOp
          if (opts.noReplace === true) throw new Error('carries an invalid replace surfaceOp')
          if (op === 'append') nodes.push(ev.seq)
          else if (op !== null && typeof op === 'object') {
            const modern = Object.hasOwn(op, 'startSeq')
            if ((opts.shape === 'old') === modern) throw new Error('carries an invalid replace surfaceOp')
            const start = modern ? op.startSeq : op.start
            const end = modern ? op.endSeq : op.end
            const si = nodes.indexOf(start)
            const ei = nodes.indexOf(end)
            if (si === -1 || ei === -1 || si > ei) throw new Error('surface replace: range not found')
            const shadowed = nodes.slice(si, ei + 1)
            const seqs = Array.isArray(o?.sourceEventSeqs) ? o.sourceEventSeqs : []
            if (shadowed.some((x) => !seqs.includes(x))) throw new Error('surface replace: sourceEventSeqs must include every shadowed surface node')
            nodes = [...nodes.slice(0, si), ev.seq, ...nodes.slice(ei + 1)]
          } else {
            throw new Error('surface-eligible event requires surfaceOp')
          }
        }
        log.push(ev)
        return ev
      },
    }
    return { session, derived: () => nodes.map((s) => log[s]) }
  }

  {
    // 6a) 新版形状：替换成功、surface 只剩替换说明、原节点仍在日志里
    const evs = seqEvs([
      { type: 'user/message', data: { content: [{ type: 'text', text: '上一轮用户消息' }], source: { kind: 'user' } } },
      asstEv([{ type: 'text', text: '上一轮回复' }]),
      turnStartEv(1),
      userEv(REFLECT_TEXT),
      asstEv([toolCall('c1', 'memory_remember', '{"content":"A","project":"p","keywords":["a"],"importance":2}')]),
      resultEv('c1'),
      asstEv([{ type: 'text', text: '已记录' }]),
    ])
    const f = makeFakeSession(evs)
    const out = maskReflectTurn(f.session)
    check('v0.40 遮蔽成功（新版形状）', out.masked === true && out.turn === 1 && out.segments === 1, JSON.stringify(out))
    const maskEvents = f.session.events.filter((e) => isReflectMaskEvent(e))
    check('v0.40 追加一条 replace 事件，形状 startSeq/endSeq + sourceEventSeqs 覆盖全部被遮节点', maskEvents.length === 1
      && maskEvents[0].surfaceOp.op === 'replace' && maskEvents[0].surfaceOp.startSeq === evs[3].seq && maskEvents[0].surfaceOp.endSeq === evs[6].seq
      && JSON.stringify(maskEvents[0].sourceEventSeqs) === JSON.stringify(evs.slice(3).map((e) => e.seq)))
    const derived = f.derived()
    check('v0.40 模型可见消息：前一轮原样 + 反思轮只剩替换说明', derived.length === 3
      && derived[0].type === 'user/message' && derived[1].type === 'assistant/message'
      && derived[2].type === 'user/message' && derived[2].data.content[0].text.startsWith('【记忆反思任务触发】')
      && derived[2].data.content[0].text.includes('- memory_remember {"content":"A"')
      && derived[2].data.source.mask === 'reflect')
    check('v0.40 完整内容仍在日志（撤下的只是 surface 可见性）', f.session.events.some((e) => e.type === 'assistant/message' && e.data.message.content[0].text === '已记录'))
    // 幂等：再调一次不追加
    const before = f.session.events.length
    const again = maskReflectTurn(f.session)
    check('v0.40 幂等：已遮轮次再调不追加事件', again.masked === false && f.session.events.length === before)
  }

  {
    // 重写上一轮的任务文本，不会让本轮的普通回答变成反思轮。
    const evs = seqEvs([userEv(REFLECT_TEXT), turnStartEv(2),
      userEv(REFLECT_TEXT, PLUGIN_MEM, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }),
      asstEv([{ type: 'text', text: '普通回答' }])])
    check('#168 重写的旧指令不触发遮蔽', planReflectMask(evs, [2, 3]) === null)
  }

  // #168：替换事件 seq 在本轮，结果仍属于原调用；重剪一次也不改变归属。
  for (const shape of ['new', 'old']) {
    const evs = seqEvs([
      asstEv([toolCall('reused', 'read')]), resultEv('reused', true),
      turnStartEv(2), userEv(REFLECT_TEXT),
      asstEv([toolCall('reused', 'memory_update', '{"id":"current"}')]), resultEv('reused'),
    ])
    const f = makeFakeSession(evs, { shape })
    const prune = (seq) => f.session.append('tool/result', f.session.events[seq].data, {
      surfaceOp: shape === 'new' ? { op: 'replace', startSeq: seq, endSeq: seq } : { op: 'replace', start: seq, end: seq },
      sourceEventSeqs: [seq],
    }).seq
    const previousResult = prune(prune(1))
    prune(prune(5))
    const out = maskReflectTurn(f.session)
    const visible = f.derived()
    check(`#168 ${shape}：保留旧调用和裁剪结果，只折叠本轮调用和结果`, out.segments === 1
      && visible.length === 3 && visible[0].seq === 0 && visible[1].seq === previousResult
      && isReflectMaskEvent(visible[2]))
    check(`#168 ${shape}：重发的旧失败结果不污染本轮同 id 的成功记录`,
      visible.at(-1).data.content[0].text.includes('- memory_update {"id":"current"}'))
  }

  {
    // 6b) 外来节点夹在中间 → 多段替换，外来节点仍在 surface
    const evs = seqEvs([
      turnStartEv(2),
      userEv(REFLECT_TEXT),
      asstEv([toolCall('c1', 'memory_remember', '{"content":"A"}')]),
      resultEv('c1'),
      { type: 'system/message', data: { message: { content: [] }, source: { kind: 'system-prompt' } } },
      asstEv([{ type: 'text', text: '后半段' }]),
    ])
    const f = makeFakeSession(evs)
    const out = maskReflectTurn(f.session)
    const maskEvents = f.session.events.filter((e) => isReflectMaskEvent(e))
    const derivedTypes = f.derived().map((e) => e.type)
    check('v0.40 夹 system 消息 → 两段替换，system 节点保留', out.masked === true && out.segments === 2 && maskEvents.length === 2
      && derivedTypes.includes('system/message') && derivedTypes.filter((t) => t === 'user/message').length === 2)
  }

  {
    // 6c) 旧宿主形状（start/end）：自动换形状成功
    const evs = seqEvs([
      turnStartEv(1),
      userEv(REFLECT_TEXT),
      asstEv([{ type: 'text', text: '完成' }]),
    ])
    const f = makeFakeSession(evs, { shape: 'old' })
    const out = maskReflectTurn(f.session)
    const maskEvents = f.session.events.filter((e) => isReflectMaskEvent(e))
    check('v0.40 旧宿主形状 start/end 也能遮', out.masked === true && maskEvents.length === 1
      && maskEvents[0].surfaceOp.start === evs[1].seq && maskEvents[0].surfaceOp.end === evs[2].seq && !Object.hasOwn(maskEvents[0].surfaceOp, 'startSeq'))
  }

  {
    // 6d) 宿主无 replace 能力：两种形状都被拒 → 降级为现状（日志不变、不抛）
    const evs = seqEvs([
      turnStartEv(1),
      userEv(REFLECT_TEXT),
      asstEv([{ type: 'text', text: '完成' }]),
    ])
    const f = makeFakeSession(evs, { noReplace: true })
    const before = f.session.events.length
    const out = maskReflectTurn(f.session)
    check('v0.40 无 replace 能力：降级不遮、日志不变、不抛', out.masked === false && f.session.events.length === before)
  }

  {
    // 6e) 旧宿主没有 surface：降级
    const out = maskReflectTurn({ append: () => {} })
    check('v0.40 无 surface 的会话对象：降级不遮', out.masked === false)
    check('v0.40 残缺 session（null/{}）不抛', maskReflectTurn(null).masked === false && maskReflectTurn({}).masked === false)
  }

  // 7) 配置开关默认开、类型校验
  check('v0.40 CONFIG_DEFAULTS.maskReflect=true', CONFIG_DEFAULTS.maskReflect === true && factoryDefaultOf({ key: 'maskReflect' }) === true)
  let bad40 = false
  try { validateConfigUserLayer({ maskReflect: 'yes' }) } catch { bad40 = true }
  let ok40 = true
  try { validateConfigUserLayer({ maskReflect: false }) } catch { ok40 = false }
  check('v0.40 maskReflect 布尔校验：非布尔拒绝、布尔放行', bad40 && ok40)

  // 8) 落盘记录（横条提示兜底）：mark/read + 其它 mark 写回不丢字段
  {
    const ws40 = mkdtempSync(join(tmpdir(), 'mm-mask40-'))
    try {
      check('v0.40 遮蔽记录初始为空', readMaskedReflectTurns(ws40, 's-mask40').length === 0)
      markMaskedReflectTurn(ws40, 's-mask40', 3)
      markMaskedReflectTurn(ws40, 's-mask40', 3)
      markMaskedReflectTurn(ws40, 's-mask40', 1)
      check('v0.40 遮蔽记录去重升序', JSON.stringify(readMaskedReflectTurns(ws40, 's-mask40')) === '[1,3]')
      markInjected(ws40, 's-mask40', ['mem-1'])
      check('v0.40 其它 mark 写回不丢 maskedReflectTurns', JSON.stringify(readMaskedReflectTurns(ws40, 's-mask40')) === '[1,3]'
        && readInjected(ws40, 's-mask40').includes('mem-1'))
    } finally {
      rmSync(ws40, { recursive: true, force: true })
    }
  }

  // 9) turn-stopping 集成：sawReflect 收尾时遮蔽；maskReflect=false 时不遮；同 turn 重复触发幂等
  const makeHookAgent = (id, cwd, evs) => {
    const f = makeFakeSession(evs)
    const session = {
      header: { cwd, id },
      get events() { return f.session.events },
      get surface() { return f.session.surface },
      append: (type, data, o) => f.session.append(type, data, o),
    }
    return { agent: { session }, fake: f }
  }
  {
    const wsHook = mkdtempSync(join(tmpdir(), 'mm-maskhook-'))
    const h = makeCtx()
    await applyGateOff(h.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh' })
    const stop40 = h.handlers['agent/turn-stopping']
    const evs = seqEvs([
      turnStartEv(4),
      userEv(REFLECT_TEXT),
      asstEv([toolCall('c1', 'memory_remember', '{"content":"A","project":"p","keywords":["a"],"importance":2}')]),
      resultEv('c1'),
      asstEv([{ type: 'text', text: '已记录' }]),
    ])
    const a1 = makeHookAgent('hook40-1', wsHook, evs)
    stop40({ agent: a1.agent, turn: 4, signal: new AbortController().signal })
    check('v0.40 钩子：反思轮收尾时自动遮蔽', a1.fake.session.events.some((e) => isReflectMaskEvent(e)))
    check('v0.40 钩子：遮蔽 turn 落盘（横条提示数据源）', JSON.stringify(readMaskedReflectTurns(wsHook, 'hook40-1')) === '[4]')
    const countAfter = a1.fake.session.events.length
    stop40({ agent: a1.agent, turn: 4, signal: new AbortController().signal })
    check('v0.40 钩子：同 turn 重复 turn-stopping 不重复遮蔽', a1.fake.session.events.length === countAfter)
    rmSync(wsHook, { recursive: true, force: true })
  }

  {
    const wsOff = mkdtempSync(join(tmpdir(), 'mm-maskoff-'))
    const h = makeCtx()
    await applyGateOff(h.ctx, { enabled: true, projectDir: '.dsh-meow', promptLang: 'zh', maskReflect: false })
    const stopOff = h.handlers['agent/turn-stopping']
    const evs = seqEvs([turnStartEv(1), userEv(REFLECT_TEXT), asstEv([{ type: 'text', text: '完成' }])])
    const f = makeHookAgent('hook40-off', wsOff, evs)
    stopOff({ agent: f.agent, turn: 1, signal: new AbortController().signal })
    check('v0.40 开关关闭：不遮蔽、不写落盘记录', !f.fake.session.events.some((e) => isReflectMaskEvent(e)) && readMaskedReflectTurns(wsOff, 'hook40-off').length === 0)
    rmSync(wsOff, { recursive: true, force: true })
  }
}

// 信任门隔离收尾（#64）：env 装回、临时 home 清掉。
if (savedTestEnvHome === undefined) delete process.env.MEOW_MEMORY_HOME
else process.env.MEOW_MEMORY_HOME = savedTestEnvHome
if (savedTestDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = savedTestDshHome
disableWorkspaceTrust()
rmSync(meowTestHome, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
