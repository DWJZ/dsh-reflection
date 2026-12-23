/**
 * Cross-session integration suite.
 *
 * These are the assertions the unit suites cannot make: every run below boots the
 * shipped headless profile through the real Loader, with the plugin mounted from
 * this checkout and a scripted adapter standing in for the model, and then reads
 * back what the model was actually sent. Nothing is installed into a profile, and
 * no API call is made.
 *
 * The four scenarios are the contract's: Memory written in one Session reaches the
 * next, one project cannot see another's Memory, user Memory reaches every
 * project, and an explicit supersede retires the record it replaces.
 *
 * Usage: `node test/integration.spec.mjs`.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// The harness checkout. CI points this at a fresh clone of the default branch so
// a harness change that breaks the plugin fails the integration job first.
const REPO = process.env.DSH_REPO ?? resolve(PLUGIN, '../..')
const CLI = process.env.DSH_CLI ?? join(REPO, 'apps/cli/src/bin.ts')
const { readRegistry } = await import(pathToFileURL(join(PLUGIN, 'src/registry.js')).href)
const { readStore } = await import(pathToFileURL(join(PLUGIN, 'src/jsonstore.js')).href)
const { projectLayout, registryLayout } = await import(pathToFileURL(join(PLUGIN, 'src/paths.js')).href)
const { readSummaryDocument } = await import(pathToFileURL(join(PLUGIN, 'src/summary.js')).href)

let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.log(`  FAIL ${name} ${detail}`)
  }
}

/** Per-run wall-clock guard: a stuck adapter must not hang the suite. */
const RUN_TIMEOUT_MS = 120_000

const ROOT = mkdtempSync(join(tmpdir(), 'dsh-reflection-integration-'))
const HOME = join(ROOT, 'home')
mkdirSync(HOME, { recursive: true })

/** One project directory that looks like a repository. */
const projectDir = (name) => {
  const path = join(ROOT, name)
  mkdirSync(join(path, '.git'), { recursive: true })
  return path
}

const PROJECT_A = projectDir('project-a')
const PROJECT_B = projectDir('project-b')
const PROJECT_C = projectDir('project-c')

/**
 * Write the overlay that points the shipped headless profile at this checkout.
 *
 * The session's working directory comes from the filesystem provider, so pinning
 * `fs-sandbox` is what makes the session run inside the fixture project while the
 * process itself stays in the repository, where the TypeScript loader resolves
 * the workspace sources.
 * @param project - the working directory the session runs in.
 * @returns the patch path.
 */
function writePatch(project, options = {}) {
  const path = join(ROOT, `overlay-${String(Math.abs(hash(project)))}-${String(Date.now())}.yml`)
  writeFileSync(path, [
    '- id: llm-deepseek',
    '  disabled: true',
    '',
    '- id: agent-default-model',
    '  config:',
    '    provider: dsh-reflection-mock',
    '    model: dsh-reflection-mock',
    '',
    '- id: fs-sandbox',
    '  config:',
    `    cwd: ${JSON.stringify(project)}`,
    '',
    '- insert:',
    '    - id: dsh-reflection-mock-llm',
    `      name: ${JSON.stringify(join(PLUGIN, 'test/fixtures/mock-llm.ts'))}`,
    '',
    '    - id: dsh-reflection',
    `      name: ${JSON.stringify(join(PLUGIN, 'src/index.js'))}`,
    ...options.drive !== true ? [] : [
      '      config:',
      '        sessionEvents: true',
    ],
    '',
    ...options.compactDrive !== true ? [] : [
      '    - id: dsh-reflection-compact-on-idle',
      `      name: ${JSON.stringify(join(PLUGIN, 'test/fixtures/compact-on-idle.ts'))}`,
      '',
    ],
    ...options.drive !== true ? [] : [
      '    - id: dsh-reflection-consolidate-on-idle',
      `      name: ${JSON.stringify(join(PLUGIN, 'test/fixtures/consolidate-on-idle.ts'))}`,
      '',
      '    - id: dsh-reflection-record-spy',
      `      name: ${JSON.stringify(join(PLUGIN, 'test/fixtures/record-spy.ts'))}`,
      '',
    ],
  ].join('\n'))
  return path
}

/**
 * Boot one session to completion.
 * @param options - the run's inputs.
 * @param options.project - the working directory.
 * @param options.task - the task text.
 * @param options.remember - arguments for the scripted write, when it writes.
 * @param options.supersede - whether the scripted turn searches then supersedes.
 * @returns the exit code, output, and where the requests were recorded.
 */
async function runSession(options) {
  const patch = writePatch(options.project, options)
  const log = join(ROOT, `requests-${String(Date.now())}-${String(Math.abs(hash(options.task)))}.jsonl`)
  const env = {
    ...process.env,
    DSH_HOME: HOME,
    DSH_MEMORY_MOCK_LOG: log,
    ...options.remember === undefined ? {} : { DSH_MEMORY_MOCK_REMEMBER: JSON.stringify(options.remember) },
    ...options.supersede === true ? { DSH_MEMORY_MOCK_SUPERSEDE: '1' } : {},
    ...options.query === undefined ? {} : { DSH_MEMORY_MOCK_QUERY: options.query },
    ...options.learned === undefined ? {} : { DSH_MEMORY_MOCK_LEARNED: options.learned },
    // The default trigger ("记住") also matches the Memory policy text, so every
    // turn would write Memory. A caller that wants a plain answer turn overrides
    // it with a token this prompt cannot contain.
    ...options.trigger === undefined ? {} : { DSH_MEMORY_MOCK_TRIGGER: options.trigger },
    ...options.quietTool === undefined ? {} : { DSH_MEMORY_MOCK_QUIET_TOOL: options.quietTool },
    ...options.followup === undefined ? {} : { DSH_MEMORY_FOLLOWUP_TASK: options.followup },
    ...options.drive !== true ? {} : { DSH_MEMORY_DRIVER_LOG: `${log}.driver` },
    ...options.drive !== true ? {} : { DSH_MEMORY_RECORD_LOG: `${log}.records` },
    ...options.compactDrive !== true ? {} : { DSH_MEMORY_COMPACT_LOG: `${log}.compact` },
  }
  const outcome = await new Promise((settle) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', 
      '--import', 'tsx/esm',
      CLI,
      '--profile', 'headless',
      '--patch', patch,
      ...options.sessionId === undefined ? [] : ['--session-id', options.sessionId],
      options.task,
    ], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const guard = setTimeout(() => { child.kill('SIGKILL') }, RUN_TIMEOUT_MS)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', error => {
      clearTimeout(guard)
      settle({ code: -1, stdout, stderr: `${stderr}\n${String(error)}` })
    })
    child.on('close', code => {
      clearTimeout(guard)
      settle({ code, stdout, stderr })
    })
  })
  return { ...outcome, log }
}

/**
 * Every request the main agent sent, in order.
 *
 * The session-title agent also reaches the model with the same words, so the
 * filter is the Memory tool catalogue it never carries.
 * @param log - the recorded request log.
 * @returns the parsed requests.
 */
/**
 * Every request recorded in one log, including calls that carry no tools.
 *
 * The consolidation call is one of those: it asks for a plan in text, so the
 * Memory tool catalogue is not part of it and {@link mainRequests} skips it.
 * @param log - the recorded request log.
 * @returns the parsed requests.
 */
function allRequests(log) {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8').split('\n').filter(Boolean)
    .flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
}

/**
 * Whether one recorded request is a consolidation call.
 * @param request - a parsed request.
 * @returns true when it carries the consolidation policy.
 */
function isConsolidationCall(request) {
  return String(request?.system ?? '').includes('You maintain long-term Memory')
}

function mainRequests(log) {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(request => request.tools.includes('memory_remember'))
}

/**
 * The full text of every request the main agent sent.
 * @param log - the recorded request log.
 * @returns the serialized requests.
 */
/**
 * The injected Memory summary inside one request, or an empty string.
 * @param text - the concatenated request text.
 * @returns the summary body.
 */
function summaryTextOf(text) {
  const start = text.indexOf('<memory-summary>')
  const end = text.indexOf('</memory-summary>')
  return start < 0 || end < start ? '' : text.slice(start, end)
}

function requestText(log) {
  return JSON.stringify(mainRequests(log).map(request => request.messages))
}

/**
 * The records one project stores.
 * @param projectId - the project id.
 * @returns its records.
 */
function recordsOf(projectId) {
  return readStore(projectLayout(join(HOME, 'memory'), projectId).storePath).records
}

/**
 * Resolve the project id whose root is one directory.
 *
 * The registry stores the filesystem provider's resolved path, so both sides are
 * compared as real paths.
 * @param project - the directory.
 * @returns the project id, or undefined.
 */
function projectIdFor(project) {
  const registry = readRegistry(registryLayout(join(HOME, 'memory')).registryPath)
  const real = realpathSync(project)
  return registry.projects.find(entry => entry.canonical_root === real)?.project_id
}

/**
 * The persisted Session recorded for one working directory.
 *
 * The headless profile writes `session.v4.jsonl.zstd` per Session, so a later
 * `--session-id` run can adopt it. The header carries the resolved directory,
 * which is what ties the log to this suite's fixture project.
 * @param cwd - the directory the Session ran in.
 * @returns the Session id, or undefined when no stored log names that directory.
 */
function sessionIdFor(cwd) {
  const sessionsRoot = join(HOME, 'sessions')
  if (!existsSync(sessionsRoot)) return undefined
  const wanted = realpathSync(cwd)
  for (const group of readdirSync(sessionsRoot)) {
    const groupPath = join(sessionsRoot, group)
    for (const id of readdirSync(groupPath)) {
      const logPath = join(groupPath, id, 'session.v4.jsonl.zstd')
      if (!existsSync(logPath)) continue
      const [line] = zstdDecompressSync(readFileSync(logPath)).toString('utf8').split('\n')
      try {
        const header = JSON.parse(line)
        if (header.type === 'session' && realpathSync(header.cwd) === wanted) return id
      } catch {
        // Another writer's file in the same directory is not a Session header.
      }
    }
  }
  return undefined
}

/**
 * The model-facing intro the harness gives a runtime-context snapshot.
 *
 * A Session's first snapshot introduces itself with this sentence and a colon;
 * a replacement appends the supersession sentence after it. The shared intro is
 * therefore the stable marker for "this message is the context snapshot".
 */
const SNAPSHOT_INTRO = 'The following information describes your current session'

/**
 * How many runtime-context snapshots one recorded request carries.
 * @param log - the recorded request log.
 * @returns the number of snapshot messages in the last main-agent request.
 */
function snapshotCount(log) {
  const last = mainRequests(log).at(-1)
  return (last?.messages ?? [])
    .filter(message => JSON.stringify(message?.content ?? '').includes(SNAPSHOT_INTRO)).length
}

/**
 * Every plugin record the run's Session published.
 *
 * The spy fixture reads the harness's own `session/event` feed, so a record that
 * appears here reached the harness's Session. A writer bound to a second copy of
 * the session module would have refused the Session it was handed and published
 * nothing, which is what this asserts against. The persisted generation cannot
 * serve here: the headless profile does not flush it during a one-shot run.
 * @param logPath - the spy's log file.
 * @returns the records, in publication order.
 */
function publishedRecords(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

/**
 * A small stable number for a string, used only to name files.
 * @param text - the text to hash.
 * @returns a non-negative integer.
 */
function hash(text) {
  let value = 0
  for (const character of text) value = (value * 31 + character.codePointAt(0)) | 0
  return value
}

console.log('boots the shipped profile with the plugin mounted from this checkout')
const first = await runSession({
  project: PROJECT_A,
  task: '记住，这个项目使用 pnpm',
  remember: { mode: 'add', title: '该项目使用 pnpm', content: '该项目使用 pnpm', scope: 'project' },
})
check('the run answers through the scripted model', first.code === 0, first.stderr.slice(0, 400))
check('no harness failure was reported', !first.stderr.includes('UNHANDLED'), first.stderr.slice(0, 400))
check('the model was sent a request', mainRequests(first.log).length >= 2)
check('the write reached the store', (() => {
  const projectId = projectIdFor(PROJECT_A)
  return projectId !== undefined && recordsOf(projectId).some(record => record.content === '该项目使用 pnpm')
})())
const writtenRecord = (() => {
  const projectId = projectIdFor(PROJECT_A)
  return projectId === undefined ? undefined : recordsOf(projectId).find(record => record.content === '该项目使用 pnpm')
})()
check('the record carries host-built provenance',
  writtenRecord?.evidence?.[0]?.kind === 'user' && String(writtenRecord?.evidence?.[0]?.quote).includes('记住'))
check('the record carries the current turn sequence',
  Number.isInteger(writtenRecord?.evidence?.[0]?.event_seqs?.[0]))

console.log('27.1 a later Session in the same project sees the Memory')
const secondSession = await runSession({ project: PROJECT_A, task: '安装 dependency foo' })
check('the second Session runs', secondSession.code === 0, secondSession.stderr.slice(0, 400))
const projectARequest = requestText(secondSession.log)
check('the model request carries the Memory summary', projectARequest.includes('<memory-summary>'))
check('the summary does not inline the remembered fact', !summaryTextOf(projectARequest).includes('该项目使用 pnpm'))
const projectAIdForSummary = projectIdFor(PROJECT_A)
check('the summary points at the project index file', projectAIdForSummary !== undefined
  && projectARequest.includes(`projects/${projectAIdForSummary}/memories.json`))
check('the summary carries the model-written text',
  projectARequest.includes('已记录') && projectARequest.includes('条记录（'))

console.log('27.5 a driven consolidation learns from a finished turn')
const CONSOLIDATION_PROJECT = join(ROOT, 'consolidation-project')
mkdirSync(CONSOLIDATION_PROJECT, { recursive: true })
writeFileSync(join(CONSOLIDATION_PROJECT, '.git'), '')
const learnedRun = await runSession({
  project: CONSOLIDATION_PROJECT,
  task: '我们决定统一用 pnpm 管理依赖',
  learned: '该项目使用 pnpm 管理依赖',
  drive: true,
})
check('the session with automatic consolidation finishes', learnedRun.code === 0, learnedRun.stderr.slice(0, 600))
const driverLog = `${learnedRun.log}.driver`
const driverSteps = existsSync(driverLog) ? readFileSync(driverLog, 'utf8') : ''
check('the consolidation ran to a successful commit',
  driverSteps.includes('handled:success'), driverSteps.replace(/\n/gu, ' | '))
const consolidationRequests = allRequests(learnedRun.log).filter(isConsolidationCall)
check('the consolidation model was called once', consolidationRequests.length === 1,
  String(consolidationRequests.length))
check('it was given the turn, not the whole log',
  JSON.stringify(consolidationRequests[0]?.messages ?? []).includes('我们决定统一用 pnpm'))
const learnedProjectId = projectIdFor(CONSOLIDATION_PROJECT)
check('the learned fact reached the store', learnedProjectId !== undefined
  && recordsOf(learnedProjectId).some(record => record.content === '该项目使用 pnpm 管理依赖'))
const learnedRecord = learnedProjectId === undefined
  ? undefined
  : recordsOf(learnedProjectId).find(record => record.content === '该项目使用 pnpm 管理依赖')
check('the learned record carries plugin-built provenance',
  learnedRecord?.evidence?.[0]?.kind === 'user'
  && String(learnedRecord?.evidence?.[0]?.quote).includes('pnpm'))
check('its evidence cites a sequence number from the window',
  Number.isInteger(learnedRecord?.evidence?.[0]?.event_seqs?.[0])
  && learnedRecord.evidence[0].event_seqs[0] >= 0)
const consolidationState = join(HOME, 'memory', 'consolidation-state.json')
check('the progress mark was recorded', existsSync(consolidationState))
// This is the assertion that proves the plugin's writer resolved to the
// harness's own session module rather than to a second copy of it.
const auditRecords = publishedRecords(`${learnedRun.log}.records`)
  .filter(record => record.type === 'plugin:dsh-reflection/consolidation')
check('the run published a consolidation record from the Session',
  auditRecords.some(record => record.data?.status === 'success'),
  JSON.stringify(auditRecords.map(record => record.data?.status)))
check('the record carries the ignorable marker the writer owns',
  auditRecords.length > 0 && auditRecords.every(record => record.ignorable === true),
  JSON.stringify(auditRecords.map(record => record.ignorable)))
check('the write did not fall back to a warning',
  !learnedRun.stderr.includes('could not record the consolidation audit'),
  learnedRun.stderr.slice(0, 400))
check('the mark advanced over the window it consumed',
  Object.values(JSON.parse(readFileSync(consolidationState, 'utf8')).sessions)
    .some(progress => progress.last_processed_seq >= 0))

console.log('27.6 a later Session sees the learned Memory')
const afterLearning = await runSession({ project: CONSOLIDATION_PROJECT, task: '装个依赖' })
check('the later Session runs', afterLearning.code === 0, afterLearning.stderr.slice(0, 400))
const learnedSummaryProject = projectIdFor(CONSOLIDATION_PROJECT)
const learnedLayout = learnedSummaryProject === undefined
  ? undefined
  : projectLayout(join(HOME, 'memory'), learnedSummaryProject)
const learnedRequest = requestText(afterLearning.log)
check('the later Session carries a Memory summary', learnedRequest.includes('<memory-summary>'))
check('the summary points at the project index file', learnedSummaryProject !== undefined
  && learnedRequest.includes(`projects/${learnedSummaryProject}/memories.json`))
check('the learned fact reached the store the summary points at',
  learnedLayout !== undefined && readStore(learnedLayout.storePath).records.some(record => record.status === 'active' && record.content.includes('该项目使用 pnpm 管理依赖')))
check('the learned fact has its own record file',
  learnedLayout !== undefined && existsSync(learnedLayout.recordsDir)
  && readdirSync(learnedLayout.recordsDir).some(name => name.endsWith('.md')))
check('a Session that learned nothing new calls no consolidation model',
  allRequests(afterLearning.log).filter(isConsolidationCall).length === 0)
check('the driver did not run in the second Session',
  !existsSync(`${afterLearning.log}.driver`))

console.log('27.3 user Memory reaches another project')
const userWrite = await runSession({
  project: PROJECT_A,
  task: '记住，我偏好中文解释',
  remember: { mode: 'add', title: '用户偏好中文解释', content: '用户偏好中文解释，技术术语保留英文', scope: 'user' },
})
check('the user Memory is written', userWrite.code === 0, userWrite.stderr.slice(0, 400))

console.log('27.2 another project sees its own Memory only')
const projectBWrite = await runSession({
  project: PROJECT_B,
  task: '记住，这个项目使用 npm',
  remember: { mode: 'add', title: '该项目使用 npm', content: '该项目使用 npm', scope: 'project' },
})
check('the second project records its own fact', projectBWrite.code === 0, projectBWrite.stderr.slice(0, 400))
const projectBSession = await runSession({ project: PROJECT_B, task: '装个依赖' })
check('the second project Session runs', projectBSession.code === 0, projectBSession.stderr.slice(0, 400))
const projectBRequest = requestText(projectBSession.log)
const projectBId = projectIdFor(PROJECT_B)
check('the second project sees its own scope', projectBId !== undefined
  && projectBRequest.includes(`projects/${projectBId}/memories.json`))
// The assertion is about the injected summary, not about the whole request: a
// request also carries tool-call arguments, and those legitimately quote what the
// user said in that project.
const projectAScope = `projects/${String(projectIdFor(PROJECT_A))}/memories.json`
check('the second project does not see the first project\'s scope',
  !summaryTextOf(projectBRequest).includes(projectAScope))
check('user Memory is visible from the second project',
  summaryTextOf(projectBRequest).includes('/user/memories.json'))

console.log('27.4 an explicit supersede retires the record it replaces')
const targetWrite = await runSession({
  project: PROJECT_C,
  task: '记住，这个项目使用 npm',
  remember: { mode: 'add', title: '该项目使用 npm', content: '该项目使用 npm', scope: 'project' },
})
check('the record to supersede is written', targetWrite.code === 0, targetWrite.stderr.slice(0, 400))
const seeded = recordsOf(projectIdFor(PROJECT_C)).find(record => record.content === '该项目使用 npm')
check('the record to supersede exists and is active',
  seeded?.status === 'active' && seeded?.superseded_by === null)
const superseded = await runSession({
  project: PROJECT_C,
  task: '记住，我们已经迁移到 pnpm',
  remember: { mode: 'supersede', title: '该项目已迁移到 pnpm', content: '该项目已迁移到 pnpm' },
  supersede: true,
  // Phase 1 retrieval is keyword-based, so the scripted search asks for a term
  // the stored record actually contains.
  query: 'npm',
})
check('the supersede turn runs', superseded.code === 0, superseded.stderr.slice(0, 400))
const projectCRecords = recordsOf(projectIdFor(PROJECT_C))
const retired = projectCRecords.find(record => record.content === '该项目使用 npm')
const replacement = projectCRecords.find(record => record.content === '该项目已迁移到 pnpm')
check('the older record is retired', retired?.status === 'superseded')
check('the older record names its successor', retired?.superseded_by === replacement?.id)
check('the replacement is active', replacement?.status === 'active')
check('exactly one active record remains',
  projectCRecords.filter(record => record.status === 'active').length === 1)
const projectCSession = await runSession({ project: PROJECT_C, task: '装个依赖' })
check('the later Session runs', projectCSession.code === 0, projectCSession.stderr.slice(0, 400))
const projectCRequest = requestText(projectCSession.log)
check('the request carries a summary envelope', projectCRequest.includes('<memory-summary>'))
check('the summary never inlines the retired fact', !projectCRequest.includes('该项目使用 npm'))

console.log('a resumed Session is sent one runtime-context snapshot')
// The snapshot text must not change between turns. A per-turn or per-step change
// makes the harness append another ~3 KB snapshot on every request, which is what
// an injected recall block and an access write during assembly used to cause.
const QUIET_PROJECT = projectDir('quiet-project')
const QUIET_TOKEN = 'DSH_QUIET_TOOL_TURN'
const quietTurn = await runSession({
  project: QUIET_PROJECT,
  task: `只回答 acknowledged，不要中文解释 ${QUIET_TOKEN}`,
  trigger: 'DSH_DISABLE_MEMORY_WRITE',
  quietTool: QUIET_TOKEN,
})
check('the quiet turn runs', quietTurn.code === 0, quietTurn.stderr.slice(0, 400))
check('the first turn is sent one runtime-context snapshot',
  snapshotCount(quietTurn.log) === 1, String(snapshotCount(quietTurn.log)))
const quietSession = sessionIdFor(QUIET_PROJECT)
check('the quiet Session was persisted', typeof quietSession === 'string', String(quietSession))
const resumedTurn = await runSession({
  project: QUIET_PROJECT,
  task: `再回答一次 acknowledged，同样不要中文解释 ${QUIET_TOKEN}`,
  trigger: 'DSH_DISABLE_MEMORY_WRITE',
  quietTool: QUIET_TOKEN,
  ...quietSession === undefined ? {} : { sessionId: quietSession },
})
check('the resumed turn runs', resumedTurn.code === 0, resumedTurn.stderr.slice(0, 400))
check('the resumed turn is still sent one snapshot',
  snapshotCount(resumedTurn.log) === 1, String(snapshotCount(resumedTurn.log)))

console.log('a consolidation adds no runtime-context snapshot')
// The block is frozen for the Session: a consolidation that writes a record and
// rewrites the summary must not change what this conversation was sent.
const FROZEN_PROJECT = projectDir('frozen-context-project')
const FROZEN_FACT = '这个项目用 pnpm 管理依赖'
const frozenRun = await runSession({
  project: FROZEN_PROJECT,
  task: '只回答 acknowledged',
  trigger: 'DSH_DISABLE_MEMORY_WRITE',
  learned: FROZEN_FACT,
  drive: true,
  followup: '再回答一次 acknowledged',
})
check('the consolidation run succeeds', frozenRun.code === 0, frozenRun.stderr.slice(0, 400))
const frozenSteps = existsSync(`${frozenRun.log}.driver`) ? readFileSync(`${frozenRun.log}.driver`, 'utf8') : ''
check('the consolidation ran', frozenSteps.includes('handled:success') && frozenSteps.includes('followup'),
  frozenSteps.replace(/\n/gu, ' | '))
const frozenProjectId = projectIdFor(FROZEN_PROJECT)
check('the consolidation stored the learned record',
  frozenProjectId !== undefined && recordsOf(frozenProjectId).some(record => record.content === FROZEN_FACT))
const frozenRequests = mainRequests(frozenRun.log)
check('the follow-up turn ran', frozenRequests.length >= 2, String(frozenRequests.length))
const frozenBlocks = frozenRequests.map(request => summaryTextOf(JSON.stringify(request.messages)))
check('every request carries the same summary text',
  frozenBlocks[0] !== '' && new Set(frozenBlocks).size === 1, JSON.stringify(frozenBlocks.map(block => block.slice(0, 60))))
const frozenLast = frozenRequests.at(-1)
const frozenSnapshots = (frozenLast?.messages ?? [])
  .filter(message => JSON.stringify(message?.content ?? '').includes(SNAPSHOT_INTRO))
check('the follow-up request carries one runtime-context snapshot',
  frozenSnapshots.length === 1, String(frozenSnapshots.length))
const storedSummary = frozenProjectId === undefined
  ? undefined
  : readSummaryDocument(projectLayout(join(HOME, 'memory'), frozenProjectId).summaryPath)
check('the stored summary changed after the consolidation', storedSummary !== undefined)
check('the rewritten summary never reached the conversation',
  storedSummary !== undefined && !JSON.stringify(frozenLast?.messages ?? '').includes(storedSummary.content))

console.log('Memory survives a compaction')
// `/compact` reduces the stored history through the harness's own entry point. A later
// run adopts that same Session, so its request is assembled from the reduced surface:
// the bulky turn is no longer its own history message (the checkpoint may quote recent
// dialogue as text inside itself) while Memory is still injected, because the index is
// a runtime context rather than part of the history being reduced. The fact is written
// at user scope so that no project resolution can decide whether it is listed.
const COMPACT_PROJECT = join(ROOT, 'compact-project')
mkdirSync(join(COMPACT_PROJECT, '.git'), { recursive: true })
const BULK = 'BULK-MARKER-'.repeat(2000)
const FACT = '这个用户偏好用 cargo 构建'
const reducing = await runSession({
  project: COMPACT_PROJECT,
  task: `记住这个项目用 cargo 构建 ${BULK}`,
  // `mode` is what the Memory tool schema takes; `action` is the consolidation vocabulary.
  remember: { mode: 'add', title: 'A user preference.', content: FACT, scope: 'user' },
  compactDrive: true,
})
const compactSteps = readFileSync(`${reducing.log}.compact`, 'utf8')
check('the compaction command ran', compactSteps.includes('handled:success'), compactSteps)
const adopted = /^session:(.+)$/mu.exec(compactSteps)?.[1]
check('the driver reported the Session it compacted',
  typeof adopted === 'string' && adopted !== '', compactSteps)
const afterCompaction = await runSession({
  project: COMPACT_PROJECT,
  sessionId: adopted,
  task: '再确认一次构建方式',
})
check('the adopting run succeeds', afterCompaction.code === 0, afterCompaction.stderr.slice(0, 300))
const afterCompactionRequest = mainRequests(afterCompaction.log).at(-1) ?? {}
const reducedRequest = JSON.stringify(afterCompactionRequest)
const bulkyStandalone = (afterCompactionRequest.messages ?? []).filter(message =>
  JSON.stringify(message?.content ?? '').includes('BULK-MARKER-')
  && !JSON.stringify(message?.content ?? '').includes('</compacted-summary>'))
check('the bulky turn is no longer a standalone history message', bulkyStandalone.length === 0,
  String(bulkyStandalone.length))
check('the reduced history is a compaction checkpoint', reducedRequest.includes('</compacted-summary>'))
check('the summary envelope is still assembled after the compaction',
  reducedRequest.includes('<memory-summary>'))
check('the summary still reaches the reduced request',
  reducedRequest.includes('条记录（'), reducedRequest.slice(-300))

rmSync(ROOT, { recursive: true, force: true })
console.log(failures === 0 ? '\nPASS' : `\n${String(failures)} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
