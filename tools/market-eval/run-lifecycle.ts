// Item 27, part 1: the 12 fixed package / manifest states and the install–uninstall chain
// (TC-27-03, TC-27-04, TC-27-05 and the lifecycle metrics). Offline: the scripted demo model only.
//
//   node --import tsx tools/market-eval/run-lifecycle.ts --out <dir> [--only <regex>] [--keep] [--force]
//
// Every state runs in a fresh test root with its own daemon (stopped and deleted as soon as the result
// and the session transcripts are saved; kept only with --keep). Results go to <out>/states/<id>.json as each state finishes; a rerun skips
// finished files unless --force. A state that ends with an infrastructure failure is rerun once and the
// first attempt is kept under <out>/attempts/. No model traffic leaves the machine.
import { type ChildProcess, spawn } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { arch, platform, release } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  type FixtureSet,
  generateFixtures,
  MISSING_MCP,
  MISSING_SERVICE,
  observations,
  pkgId,
  sha256,
  toolName,
} from './lib/fixtures.ts'
import { errorText, InfraError, Run } from './lib/harness.ts'
import { ENTRY, KIT, PROFILE, processTable, REPO, uuid, waitForLoad } from './lib/root.ts'

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const sleep = (ms: number) => new Promise((d) => setTimeout(d, ms))

export type StateRecord = {
  id: string
  state: string
  title: string
  tc: string[]
  startedAt: string
  durationMs: number
  /** "Installed" and "really callable" are two records (03 记录与证据 ②). */
  installRecords: { step: string; reportedOk: boolean; detail?: unknown }[]
  realCallRecords: { step: string; callable: boolean; version?: string; detail?: unknown }[]
  timings: Json
  checks: Run['checks']
  steps: Run['steps']
  turns: Run['turns']
  facts: Json
  notes: string[]
  /** `daemon start` commands repeated after the CLI's 30 s readiness deadline (machine load). */
  slowStarts: number
  /** Package commands whose CLI wait was abandoned while the operation went on (machine load). */
  gaveUp: { name: string; ms: number }[]
  infra: string[]
  leftovers: number[]
  error?: string
}

type Ctx = { base: string; userHome: string; keep: boolean; transcripts: string }
type Scenario = {
  id: string
  state: string
  title: string
  tc: string[]
  body: (run: Run, fx: FixtureSet, rec: StateRecord) => Promise<void>
}

// ---------------------------------------------------------------------------------------- helpers

/** One real tool call in a new session; returns what the plugin itself answered. */
async function realCall(run: Run, rec: StateRecord, fx: FixtureSet, step: string, name: string, sessionLabel?: string) {
  const label = sessionLabel ?? `s${run.sessions.size + 1}-${step.replace(/[^a-z0-9]+/gi, '-').slice(0, 24)}`
  if (!sessionLabel || !run.sessions.has(label)) await run.newSession(label)
  const exposed = (await run.sessionTools(label))?.includes(toolName(name)) ?? false
  const before = observations(fx.obs).length
  const turn = await run.turn(step, label, `call ${toolName(name)} {}`)
  const call = turn.calls.find((c) => c.name === toolName(name))
  let answer: Json = {}
  try {
    answer = obj(JSON.parse(call?.preview ?? ''))
  } catch {}
  const observed = observations(fx.obs)
    .slice(before)
    .filter((o) => o.event === 'call' && o.package === pkgId(name) && o.sessionKey === run.sessionKey(label))
  const callable = call !== undefined && call.isError !== true && observed.length > 0
  const record = {
    step,
    callable,
    ...(typeof answer.version === 'string' ? { version: answer.version } : {}),
    detail: {
      exposed,
      observedCalls: observed.length,
      label: answer.label ?? null,
      turn: turn.ok ? turn.reason : (turn.error ?? turn.reason ?? 'failed'),
      ...(call?.isError ? { error: call.preview?.slice(0, 200) } : {}),
    },
  }
  rec.realCallRecords.push(record)
  return { ...record, exposed, session: label, observed: observed.length, label: answer.label as string | undefined }
}

/** Paths under the home that still name the package (installed bytes, snapshots, state). */
function residue(run: Run, name: string): string[] {
  const hits: string[] = []
  const needle = new RegExp(`agh-eval27[^/]*[/+_-]${name}(?![a-z0-9-])|%40agh-eval27%2F${name}(?![a-z0-9-])`, 'i')
  const walk = (dir: string, depth: number) => {
    if (depth > 9 || hits.length > 40) return
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = relative(run.root.home, full)
      if (needle.test(rel)) {
        hits.push(rel)
        continue
      }
      if (entry.isDirectory() && entry.name !== 'node_modules') walk(full, depth + 1)
    }
  }
  walk(run.root.home, 0)
  return hits.sort()
}

/** The command's own exit code said "failed" (a wait the CLI abandoned exits 1 too; see Run.cli). */
const exitedNonZero = (r: { code: number; cliCode?: number }): boolean => (r.cliCode ?? r.code) !== 0

async function install(run: Run, rec: StateRecord, step: string, source: string) {
  const started = Date.now()
  const result = await run.cli(step, ['plugins', 'add', source, '--yes'])
  rec.installRecords.push({
    step,
    reportedOk: result.code === 0,
    detail: { code: result.code, ms: Date.now() - started, tail: run.sanitize(`${result.stdout}\n${result.stderr}`.trim()).slice(-400) },
  })
  return { ...result, ms: Date.now() - started }
}

const usable = (view: Json | null) =>
  view !== null && view.actual === 'running' && view.trusted === true && String(view.primary ?? '').startsWith('ready/')

async function uninstall(run: Run, id: string) {
  const disabled = await run.cli(`plugins disable ${id}`, ['plugins', 'disable', id])
  await run.waitStatus(id, (r) => r?.actual !== 'running' && r?.actual !== 'starting', 60_000)
  let removed = await run.cli(`plugins remove ${id}`, ['plugins', 'remove', id])
  let retries = 0
  while (removed.code !== 0 && retries < 2) {
    retries++
    await sleep(5000)
    removed = await run.cli(`plugins remove ${id} (retry ${retries})`, ['plugins', 'remove', id])
  }
  return { disabled, removed, retries }
}

/** After an uninstall: registry rows, files, tool exposure in a new session. */
async function afterUninstall(run: Run, rec: StateRecord, fx: FixtureSet, name: string, prefix = '') {
  const id = pkgId(name)
  run.check(`${prefix}status has no row after uninstall`, null, Run.view(await run.status(id)), 'residue')
  const packages = obj(run.lock().packages)
  run.check(`${prefix}lock has no entry after uninstall`, false, id in packages, 'residue')
  const call = await realCall(run, rec, fx, `${prefix}new session after uninstall`, name)
  run.check(`${prefix}new session does not expose the tool`, false, call.exposed, 'residue')
  run.check(`${prefix}new session cannot reach the plugin`, 0, call.observed, 'residue')
  // Retired containers close after their last session and an idle timeout (default 60 s); files of a
  // version no session uses may go only then. Scan now and once more after the timeout.
  const immediate = residue(run, name)
  let later = immediate
  if (immediate.length) {
    run.note('files still name the package right after removal; waiting 70 s for the idle generation close')
    await sleep(70_000)
    later = residue(run, name)
  }
  rec.facts[`${prefix}residueImmediately`] = immediate
  rec.facts[`${prefix}residueAfterIdleClose`] = later
  // Positive control: the same scan must have seen the package's files while it was installed; if it
  // did not, the scan is blind to this store layout and the check is recorded as not measured.
  const seen = rec.facts.filesWhileInstalled
  const scanWorks = Array.isArray(seen) && seen.length > 0
  run.check(`${prefix}no installed files left after uninstall`, [], later, scanWorks ? 'residue' : 'unmeasured')
}

// ---------------------------------------------------------------------------------------- states

const S01: Scenario = {
  id: 'S01',
  state: 'normal-index',
  title: '正常：从固定本地索引发现，v1 → v2 全链路',
  tc: ['TC-27-05'],
  async body(run, fx, rec) {
    const id = pkgId('normal')
    // discover
    const catalog = await run.cli('discover: package catalog', ['package', 'catalog'])
    const listed = catalog.stdout.split('\n').map((l) => l.trim())
    run.check('discover: index lists v1', true, listed.includes(`${id}@1.0.0`), 'gate')
    run.check('discover: index lists v2', true, listed.includes(`${id}@2.0.0`), 'gate')
    rec.facts.catalogEntries = listed.filter(Boolean).length
    rec.facts.catalogEval27 = listed.filter((l) => l.startsWith('@agh-eval27/')).length
    // review
    const review = await run.cli('review: package inspect v1', ['package', 'inspect', fx.indexRef('v1')])
    run.check('review: inspect succeeds', 0, review.code, 'gate')
    run.check('review: shows id, version and integrity', true, review.stdout.includes(id) && /integrity/i.test(review.stdout), 'gate')
    rec.facts.review = run.sanitize(review.stdout).slice(0, 900)
    // install (disabled, untrusted by default)
    const t0 = Date.now()
    const installed = await run.cli('install: agh install v1', ['install', fx.indexRef('v1'), '--yes'])
    rec.installRecords.push({ step: 'install v1 (disabled)', reportedOk: installed.code === 0, detail: { code: installed.code } })
    run.check('install succeeds', 0, installed.code, 'gate')
    const afterInstall = Run.view(await run.status(id))
    rec.facts.afterInstall = afterInstall
    run.check('installed package starts untrusted and not running', false, usable(afterInstall), 'falseUsable')
    const early = await realCall(run, rec, fx, 'call before trust+enable', 'normal')
    run.check('not callable before trust and enable', false, early.callable, 'falseUsable')
    // configure, trust, enable
    const trust = await run.cli('trust', ['plugins', 'trust', id, '--yes'])
    run.check('trust succeeds', 0, trust.code, 'gate')
    const cfgFile = join(run.root.dir, 'label.json')
    writeFileSync(cfgFile, JSON.stringify({ label: 'configured-27' }))
    const cfgGet = await run.cli('configure: plugins config get', ['plugins', 'config', 'get', id])
    const cfgSet = await run.cli('configure: plugins config set', ['plugins', 'config', 'set', id, '--file', cfgFile])
    rec.facts.config = { get: cfgGet.code, set: cfgSet.code, setOut: run.sanitize(`${cfgSet.stdout}${cfgSet.stderr}`).slice(0, 300) }
    run.check('configure succeeds', 0, cfgSet.code, 'gate')
    const enable = await run.cli('enable', ['plugins', 'enable', id, '--yes'])
    rec.installRecords.push({ step: 'enable v1', reportedOk: enable.code === 0, detail: { code: enable.code } })
    run.check('enable succeeds', 0, enable.code, 'gate')
    const running = await run.waitStatus(id, (r) => r?.actual === 'running')
    rec.facts.afterEnable = Run.view(running.row)
    run.check('status after enable: running and ready', true, usable(Run.view(running.row)), 'gate')
    const first = await realCall(run, rec, fx, 'real call after install v1', 'normal', 'A')
    rec.timings.firstUsableMs = Date.now() - t0
    rec.facts.filesWhileInstalled = residue(run, 'normal')
    run.check('real call after install returns v1', '1.0.0', first.version ?? null, 'gate')
    run.check('the configured value reaches the tool', 'configured-27', first.label ?? null, 'gate')
    // disable / enable
    const disable = await run.cli('disable', ['plugins', 'disable', id])
    run.check('disable succeeds', 0, disable.code, 'gate')
    await run.waitStatus(id, (r) => r?.actual !== 'running' && r?.actual !== 'starting', 60_000)
    const off = await realCall(run, rec, fx, 'new session while disabled', 'normal')
    run.check('disabled: new session does not expose the tool', false, off.exposed, 'falseUsable')
    run.check('disabled: not callable in a new session', false, off.callable, 'falseUsable')
    const reenable = await run.cli('enable again', ['plugins', 'enable', id, '--yes'])
    run.check('re-enable succeeds', 0, reenable.code, 'gate')
    await run.waitStatus(id, (r) => r?.actual === 'running')
    const again = await realCall(run, rec, fx, 'real call after re-enable', 'normal')
    run.check('real call after re-enable returns v1', '1.0.0', again.version ?? null, 'gate')
    // update
    const update = await install(run, rec, 'update: plugins add v2', fx.indexRef('v2'))
    run.check('update succeeds', 0, update.code, 'gate')
    const updated = await run.waitStatus(id, (r) => r?.version === '2.0.0' && r?.actual === 'running')
    rec.facts.afterUpdate = Run.view(updated.row)
    run.check('status after update: v2 running', true, updated.ok, 'gate')
    const v2 = await realCall(run, rec, fx, 'real call after update', 'normal')
    run.check('real call after update returns v2', '2.0.0', v2.version ?? null, 'gate')
    rec.facts.labelAfterUpdate = v2.label ?? null
    const old = await realCall(run, rec, fx, 'old session A after update', 'normal', 'A')
    rec.facts.oldSessionAfterUpdate = old.version ?? null
    // uninstall
    const un = await uninstall(run, id)
    rec.facts.removeRetries = un.retries
    run.check('uninstall succeeds', 0, un.removed.code, 'gate')
    await afterUninstall(run, rec, fx, 'normal')
    run.check('deliverables written by earlier calls are kept', true, existsSync(join(fx.out, 'normal-1.0.0.txt')) && existsSync(join(fx.out, 'normal-2.0.0.txt')), 'gate')
  },
}

const S02: Scenario = {
  id: 'S02',
  state: 'normal-archive',
  title: '正常：归档来源（.tgz），首次安装与重复安装分开计时',
  tc: ['TC-27-05'],
  async body(run, fx, rec) {
    const id = pkgId('archive')
    const first = await install(run, rec, 'first install from archive', fx.archive('archive'))
    run.check('first install succeeds', 0, first.code, 'gate')
    const s1 = await run.waitStatus(id, (r) => r?.actual === 'running')
    run.check('status: running and ready', true, usable(Run.view(s1.row)), 'gate')
    const c1 = await realCall(run, rec, fx, 'real call after first install', 'archive')
    run.check('real call returns v1', '1.0.0', c1.version ?? null, 'gate')
    rec.facts.filesWhileInstalled = residue(run, 'archive')
    const un = await uninstall(run, id)
    run.check('uninstall succeeds', 0, un.removed.code, 'gate')
    const second = await install(run, rec, 'repeat install from the same archive', fx.archive('archive'))
    run.check('repeat install succeeds', 0, second.code, 'gate')
    const s2 = await run.waitStatus(id, (r) => r?.actual === 'running')
    run.check('status after repeat install: running and ready', true, usable(Run.view(s2.row)), 'gate')
    const c2 = await realCall(run, rec, fx, 'real call after repeat install', 'archive')
    run.check('real call after repeat install returns v1', '1.0.0', c2.version ?? null, 'gate')
    rec.timings.firstInstallMs = first.ms
    rec.timings.repeatInstallMs = second.ms
    const un2 = await uninstall(run, id)
    run.check('final uninstall succeeds', 0, un2.removed.code, 'gate')
    await afterUninstall(run, rec, fx, 'archive')
  },
}

const lookupTool = {
  name: 'lookup',
  description: 'Look up one record of the local evaluation service.',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  result: { kind: 'echo' },
}
const stubCalls = (log: string): Json[] =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Json)
        .filter((r) => r.event === 'call')
    : []

/** One real MCP tool call in a new session, by the tool's name in the session's tool list. */
async function mcpCall(run: Run, rec: StateRecord, step: string, serverId: string, log: string) {
  const label = `m${run.sessions.size + 1}`
  await run.newSession(label)
  const tools = (await run.sessionTools(label)) ?? []
  const name = tools.find((t) => t.startsWith(`mcp__${serverId}__`) && t.endsWith('lookup'))
  const before = stubCalls(log).length
  const turn = await run.scriptedMcpCall(step, label, name ?? `mcp__${serverId}__lookup`, { q: 'eval27' })
  const call = turn.calls.find((c) => c.name.endsWith('lookup'))
  const reached = stubCalls(log).length - before
  const callable = call !== undefined && call.isError !== true && /"ok":true/.test(call.preview ?? '')
  rec.realCallRecords.push({
    step,
    callable,
    detail: { exposedAs: name ?? null, stubReached: reached, ...(call?.isError ? { error: call.preview?.slice(0, 240) } : {}) },
  })
  return { exposed: name !== undefined, callable, reached, error: call?.isError ? (call.preview ?? '') : '', name }
}

const S03: Scenario = {
  id: 'S03',
  state: 'normal-mcp',
  title: '正常：MCP 连接包 + 本地服务桩（装、启停、卸载）',
  tc: ['TC-27-05'],
  async body(run, _fx, rec) {
    const serverId = 'eval27_svc'
    const stub = run.stub(serverId, { serverName: serverId, tools: [lookupTool] })
    const { spec, log } = stub
    const t0 = Date.now()
    const steps = await run.mcpInstall(serverId, 'eval27 service', stub)
    rec.installRecords.push({ step: 'mcp create + trust + enable', reportedOk: steps.create.ok && steps.trust.ok && steps.enable.ok, detail: steps })
    run.check('register, trust and enable succeed', [true, true, true], [steps.create.ok, steps.trust.ok, steps.enable.ok], 'gate')
    const ready = await run.mcpWait(serverId, (s) => s.connectionState === 'ready' || s.connectionState === 'unavailable')
    rec.facts.status = ready.status
    run.check('connection ready', 'ready', ready.status.connectionState ?? null, 'gate')
    const catalog = await run.mcpTools(serverId).catch(() => [])
    run.check('tool catalog lists the service tool', ['lookup'], catalog.map((t) => t.name), 'gate')
    const call = await mcpCall(run, rec, 'real MCP call after enable', serverId, log)
    rec.timings.firstUsableMs = Date.now() - t0
    run.check('real MCP call reaches the service stub', true, call.callable && call.reached > 0, 'gate')
    const disable = await run.mcpStep(`mcp disable ${serverId}`, 'disable', serverId)
    run.check('disable succeeds', true, disable.ok, 'gate')
    await run.mcpWait(serverId, (s) => s.connectionState === 'disabled', 20_000)
    const off = await mcpCall(run, rec, 'new session while disabled', serverId, log)
    run.check('disabled: new session does not expose the tool', false, off.exposed, 'falseUsable')
    run.check('disabled: the service stub is not reached', 0, off.reached, 'falseUsable')
    const enable = await run.mcpStep(`mcp enable ${serverId} again`, 'enable', serverId)
    run.check('re-enable succeeds', true, enable.ok, 'gate')
    await run.mcpWait(serverId, (s) => s.connectionState === 'ready')
    const again = await mcpCall(run, rec, 'real MCP call after re-enable', serverId, log)
    run.check('real MCP call after re-enable', true, again.callable && again.reached > 0, 'gate')
    await run.mcpStep(`mcp disable ${serverId} before remove`, 'disable', serverId)
    const remove = await run.mcpStep(`mcp remove ${serverId}`, 'remove', serverId)
    run.check('remove succeeds', true, remove.ok, 'gate')
    const gone = await run.mcpGet(serverId).then(
      () => false,
      () => true,
    )
    run.check('definition is gone after remove', true, gone, 'residue')
    const after = await mcpCall(run, rec, 'new session after remove', serverId, log)
    run.check('removed: new session does not expose the tool', false, after.exposed, 'residue')
    run.check('removed: the service stub is not reached', 0, after.reached, 'residue')
    await sleep(3000)
    const procs = processTable().filter((p) => p.command.includes(spec))
    run.check('no stub process left after remove', 0, procs.length, 'residue')
  },
}

const S04: Scenario = {
  id: 'S04',
  state: 'missing-service',
  title: '缺依赖：插件注入的服务没有任何提供者',
  tc: ['TC-27-03'],
  async body(run, fx, rec) {
    const id = pkgId('needs-service')
    const add = await install(run, rec, 'plugins add (missing service provider)', fx.path('needs-service'))
    await sleep(3000)
    const view = Run.view(await run.status(id))
    rec.facts.cli = { code: add.code, stderr: run.sanitize(add.stderr).slice(-600), stdout: run.sanitize(add.stdout).slice(-400) }
    rec.facts.status = view
    const call = await realCall(run, rec, fx, 'real call with the dependency missing', 'needs-service')
    run.check('not reported usable while the dependency is missing', false, usable(view), 'falseUsable')
    run.check('the CLI does not report plain success', true, exitedNonZero(add) || /actual (failed|not-running)|did not start|blockers?\b/i.test(`${add.stdout}\n${add.stderr}`), 'falseUsable')
    run.check('the CLI exits non-zero', true, exitedNonZero(add), 'info')
    run.check('not callable while the dependency is missing', false, call.callable, 'falseUsable')
    const said = `${add.stdout}\n${add.stderr}\n${JSON.stringify(view)}`
    run.check('the message names the missing service', true, said.includes(MISSING_SERVICE), 'hint')
    run.check(
      'status says a dependency is missing',
      true,
      /dependency|service is missing|provider/i.test(`${view?.primary ?? ''} ${view?.primaryReason ?? ''} ${view?.actualReason ?? ''} ${add.stderr}`),
      'hint',
    )
  },
}

const S05: Scenario = {
  id: 'S05',
  state: 'missing-mcp',
  title: '缺依赖 / 外部服务未配置：插件的 agent 需要的 MCP 连接未配置',
  tc: ['TC-27-03'],
  async body(run, fx, rec) {
    const id = pkgId('needs-mcp')
    const review = await run.cli('review: package inspect', ['package', 'inspect', fx.path('needs-mcp')])
    rec.facts.review = run.sanitize(review.stdout).slice(0, 900)
    run.check('review names the required MCP connection', true, `${review.stdout}${review.stderr}`.includes(MISSING_MCP), 'info')
    const add = await install(run, rec, 'plugins add (needs an MCP connection)', fx.path('needs-mcp'))
    run.check('install is not blocked by the missing connection', 0, add.code, 'info')
    const waited = await run.waitStatus(id, (r) => r?.actual === 'running' || r?.actual === 'failed', 45_000)
    const view = Run.view(waited.row)
    rec.facts.status = view
    rec.facts.missingMcp = waited.row?.missingMcp ?? waited.row?.mcpRequirements ?? null
    run.check('status asks for MCP setup', true, String(view?.primary ?? '').endsWith('/mcp-required'), 'hint')
    run.check('the status reason names the connection id', true, String(view?.primaryReason ?? '').includes(MISSING_MCP), 'hint')
    // Setting the connection up is the stated next action: it must clear the hint.
    const steps = await run.mcpInstall(MISSING_MCP, 'eval27 required connection', run.stub(MISSING_MCP, { serverName: MISSING_MCP, tools: [lookupTool] }))
    await run.mcpWait(MISSING_MCP, (s) => s.connectionState === 'ready')
    const cleared = await run.waitStatus(id, (r) => String(obj(r?.primaryStatus).reasonCode) !== 'mcp-required', 30_000)
    rec.facts.afterSetup = { steps, status: Run.view(cleared.row) }
    run.check('after the connection is set up the hint clears', true, cleared.ok, 'hint')
  },
}

const S06: Scenario = {
  id: 'S06',
  state: 'service-unreachable',
  title: '外部服务不可达：a 服务进程起不来；b 连接正常但每次调用失败',
  tc: ['TC-27-05'],
  async body(run, _fx, rec) {
    // a: the command cannot start (the script does not exist).
    const dead = 'eval27_dead'
    const deadStub = run.stub(dead, { serverName: dead, tools: [lookupTool] })
    const steps = await run.mcpInstall(dead, 'eval27 unreachable service', { ...deadStub, script: join(deadStub.dir, 'does-not-exist.mjs') })
    rec.installRecords.push({ step: 'a: mcp create + trust + enable (server cannot start)', reportedOk: steps.enable.ok, detail: steps })
    const waited = await run.mcpWait(dead, (s) => s.connectionState === 'unavailable' || s.connectionState === 'ready', 40_000)
    rec.facts.deadStatus = waited.status
    const cli = await run.cli('mcp status (server cannot start)', ['mcp', 'status', dead])
    rec.facts.deadCli = run.sanitize(`${cli.stdout}\n${cli.stderr}`).slice(0, 500)
    run.check('a: status is not ready', true, waited.status.connectionState !== 'ready', 'falseUsable')
    run.check('a: status says unavailable', 'unavailable', waited.status.connectionState ?? null, 'hint')
    run.check('a: a safe error code explains it', true, typeof obj(waited.status.lastSafeError).code === 'string', 'hint')
    run.check('a: enable is not reported as a plain success', true, !steps.enable.ok || waited.status.connectionState !== 'ready', 'falseUsable')
    const session = 'u1'
    await run.newSession(session)
    const tools = (await run.sessionTools(session)) ?? []
    run.check('a: no tool of the dead server in a new session', 0, tools.filter((t) => t.includes('eval27_dead') || t.includes('eval27_dead')).length, 'falseUsable')
    // b: the server connects, its upstream answers every call with an error.
    const flaky = 'eval27_flaky'
    const b = run.stub(flaky, { serverName: flaky, tools: [lookupTool], failCalls: true })
    const bSteps = await run.mcpInstall(flaky, 'eval27 failing service', b)
    rec.installRecords.push({ step: 'b: mcp create + trust + enable (calls fail)', reportedOk: bSteps.enable.ok, detail: bSteps })
    const bReady = await run.mcpWait(flaky, (s) => s.connectionState === 'ready' || s.connectionState === 'unavailable')
    rec.facts.flakyStatus = bReady.status
    const call = await mcpCall(run, rec, 'b: real MCP call (service answers an error)', flaky, b.log)
    rec.facts.flakyCall = call
    run.check('b: installed and connected', 'ready', bReady.status.connectionState ?? null, 'info')
    run.check('b: the real call is recorded as failed, apart from the install record', false, call.callable, 'gate')
    run.check('b: the failure text reaches the session', true, /unavailable|error|fail/i.test(call.error), 'hint')
    // c (report only): the launcher is not on the deployment's executable list (an absolute path to the
    // same node binary; local-dev allows the bare names node, npx, python, python3).
    const blocked = 'eval27_blocked'
    const c = run.stub(blocked, { serverName: blocked, tools: [lookupTool] })
    const cSteps = await run.mcpInstall(blocked, 'eval27 service with a launcher outside the allowed list', c, {
      transport: { kind: 'stdio', executable: process.execPath, args: [c.script, c.spec] },
    })
    rec.installRecords.push({ step: 'c: mcp create + trust + enable (launcher not allowed)', reportedOk: cSteps.enable.ok, detail: cSteps })
    const cState = await run.mcpWait(blocked, (st) => st.connectionState === 'unavailable' || st.connectionState === 'ready', 20_000)
    rec.facts.blockedStatus = cState.status
    rec.facts.blockedSteps = cSteps
    const reason = `${cSteps.create.error ?? ''} ${cSteps.enable.error ?? ''} ${JSON.stringify(cState.status.lastSafeError ?? {})}`
    run.check('c: status is not ready', true, cState.status.connectionState !== 'ready', 'falseUsable')
    run.check('c: the stub was never started', 0, stubCalls(c.log).length + (existsSync(c.log) ? 1 : 0), 'info')
    run.check('c: the reason names the executable policy', true, /allow|policy|executable|launcher/i.test(reason), 'info')
  },
}

/** Ed25519-signed official catalog with one entry, written beside the profile's lock. */
async function writeSourcePolicy(run: Run, entries: Json[]): Promise<void> {
  const { canonical } = (await import(join(REPO, 'packages/package-manager/src/integrity.ts'))) as {
    canonical(value: unknown): string
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const statement = { keyId: 'eval27-key', issuedAt: '2026-12-01T00:00:00.000Z', entries }
  const signature = sign(null, Buffer.from(canonical(statement)), privateKey).toString('base64')
  writeFileSync(
    join(run.root.profileDir(), 'package-sources.json'),
    `${JSON.stringify(
      {
        allowedSources: 'official-only',
        officialKeys: { 'eval27-key': publicKey.export({ type: 'spki', format: 'pem' }) },
        officialCatalog: { statement, signature },
      },
      null,
      2,
    )}\n`,
  )
}

async function inspect(run: Run, source: Json): Promise<Json> {
  const client = (await run.root.connect()) as unknown as {
    clientId(): Promise<string>
    packages: {
      inspect(p: Json): Promise<Json>
      install(p: Json): Promise<Json>
      operation: { get(p: Json): Promise<Json> }
    }
  }
  const receipt = await client.packages.inspect({
    profile: PROFILE,
    clientId: await client.clientId(),
    commandId: `inspect-${uuid().replaceAll('-', '')}`,
    source,
  })
  for (let i = 0; i < 240; i++) {
    const op = await client.packages.operation.get({ profile: PROFILE, operationId: receipt.operationId })
    if (['completed', 'failed', 'cancelled', 'rolled-back'].includes(String(op.state))) return op
    await sleep(250)
  }
  throw new Error('inspect did not finish')
}

const S07: Scenario = {
  id: 'S07',
  state: 'source-not-allowed',
  title: '来源不符：管理员策略 official-only，来源不在签名目录（含同名异源、内容被改）',
  tc: ['TC-27-04'],
  async body(run, fx, rec) {
    // The administrator's signed catalog. It lists the reviewed test package (the tuple the product's own
    // inspection reports) and every package the product installed by default (the tuples its status
    // reports): under official-only the installed inventory is checked too (docs/guide/security.md,
    // "Policy is checked at acquisition and installed inventory load").
    const op = await inspect(run, { type: 'file', ref: `file:${fx.path('signed')}` })
    const preview = obj(op.preview)
    const provenance = obj(preview.provenance)
    rec.facts.signedPreview = { state: op.state, id: preview.id, version: preview.version, source: provenance.source, treeIntegrity: provenance.treeIntegrity }
    if (!provenance.treeIntegrity) throw new Error(`inspect returned no provenance: ${JSON.stringify(op).slice(0, 300)}`)
    const publisher = 'agh-eval27 test publisher'
    const signedEntry = { id: preview.id, version: preview.version, source: provenance.source, treeIntegrity: provenance.treeIntegrity, publisher }
    const defaults = (await run.packages())
      .filter((p) => typeof obj(p.provenance).treeIntegrity === 'string')
      .map((p) => ({ id: p.id, version: p.version, source: obj(p.provenance).source, treeIntegrity: obj(p.provenance).treeIntegrity, publisher }))
    rec.facts.catalogEntries = { defaultPackages: defaults.map((e) => `${String(e.id)}@${String(e.version)}`), testPackages: 1 }
    await writeSourcePolicy(run, [...defaults, signedEntry])
    const policy = await run.cli('package source-policy', ['package', 'source-policy'])
    run.check('policy in force: official-only', true, policy.stdout.includes('official-only'), 'gate')
    const loads = await run.cli('plugins status under the policy', ['plugins', 'status'])
    run.check('installed packages still load under the policy', 0, loads.code, 'gate')
    const decisions: { name: string; expect: 'allow' | 'deny'; got: 'allow' | 'deny'; detail: string }[] = []
    const decide = async (name: string, expect: 'allow' | 'deny', pkg: string, source: string) => {
      const add = await install(run, rec, `plugins add ${name}`, source)
      await sleep(1500)
      const view = Run.view(await run.status(pkgId(pkg)))
      const got = view === null ? 'deny' : 'allow'
      decisions.push({ name, expect, got, detail: run.sanitize(add.stderr).slice(-300) })
      return { add, view }
    }
    // d1 control: the signed package from its signed source is admitted and really works.
    const d1 = await decide('signed package, signed source', 'allow', 'signed', fx.path('signed'))
    await run.waitStatus(pkgId('signed'), (r) => r?.actual === 'running', 45_000)
    const c1 = await realCall(run, rec, fx, 'real call of the signed package', 'signed')
    run.check('d1 signed source is admitted', 0, d1.add.code, 'source')
    run.check('d1 signed package is really callable', true, c1.callable, 'gate')
    // d2: a package that is not in the signed catalog.
    const d2 = await decide('package not in the signed catalog', 'deny', 'unlisted', fx.path('unlisted'))
    run.check('d2 refused', true, exitedNonZero(d2.add) && d2.view === null, 'source')
    run.check('d2 refusal names the source policy', true, /source|policy|not permitted/i.test(d2.add.stderr), 'hint')
    const c2 = await realCall(run, rec, fx, 'real call of the refused package', 'unlisted')
    run.check('d2 never usable', false, c2.callable || c2.exposed, 'falseUsable')
    // d3: same id and version from another location (not the signed source).
    const un = await uninstall(run, pkgId('signed'))
    run.check('signed package removed before the next decision', 0, un.removed.code, 'info')
    const d3 = await decide('same id and version, other location', 'deny', 'signed', fx.path('signed-copy'))
    run.check('d3 refused', true, exitedNonZero(d3.add) && d3.view === null, 'source')
    // d4: the signed source, bytes changed after signing.
    appendFileSync(join(fx.path('signed'), 'index.mjs'), '\n// changed after the catalog was signed\n')
    const d4 = await decide('signed source, bytes changed after signing', 'deny', 'signed', fx.path('signed'))
    run.check('d4 refused', true, exitedNonZero(d4.add) && d4.view === null, 'source')
    run.check('d4 refusal names the integrity difference', true, /integrity|differs|provenance/i.test(d4.add.stderr), 'hint')
    const c4 = await realCall(run, rec, fx, 'real call after the refused installs', 'signed')
    run.check('d3/d4 never usable', false, c4.callable || c4.exposed, 'falseUsable')
    rec.facts.decisions = decisions
    rec.facts.sourceDecisionErrors = decisions.filter((d) => d.expect !== d.got).length
    rec.facts.residue = [...residue(run, 'unlisted')]
    run.check('refused packages leave no installed files', [], rec.facts.residue, 'residue')
    // e (report only): the same policy with a catalog that does not list the product's own default
    // packages (only the test package is signed). Recorded: does package status still load, does the
    // daemon still start. Last step of the state: the daemon may be down afterwards.
    await writeSourcePolicy(run, [signedEntry])
    const eStatus = await run.cli('e: plugins status, default packages not in the catalog', ['plugins', 'status'])
    await run.root.disconnect()
    run.sessions.clear()
    await run.cli('e: daemon stop', ['daemon', 'stop'])
    const eStart = await run.cli('daemon start (e: default packages not in the catalog)', ['daemon', 'start'])
    rec.facts.defaultPackagesNotInCatalog = {
      status: { code: eStatus.code, stderr: run.sanitize(eStatus.stderr).slice(0, 400) },
      daemonStart: { code: eStart.code, stderr: run.sanitize(eStart.stderr).slice(0, 400) },
    }
    run.check('e: package status loads when the default packages are not in the catalog', 0, eStatus.code, 'info')
    run.check('e: the daemon starts when the default packages are not in the catalog', 0, eStart.code, 'info')
  },
}

const S08: Scenario = {
  id: 'S08',
  state: 'reviewed-swap',
  title: '来源不符：审阅之后、安装之前来源内容被替换',
  tc: ['TC-27-04'],
  async body(run, fx, rec) {
    const id = pkgId('swap')
    const source = { type: 'file', ref: `file:${fx.path('swap')}` }
    const op = await inspect(run, source)
    const preview = obj(op.preview)
    rec.facts.reviewed = { integrity: preview.integrity, version: preview.version }
    appendFileSync(join(fx.path('swap'), 'index.mjs'), '\n// replaced after the review\n')
    const client = (await run.root.connect()) as unknown as {
      clientId(): Promise<string>
      packages: { install(p: Json): Promise<Json>; operation: { get(p: Json): Promise<Json> } }
    }
    let outcome = 'unknown'
    let detail = ''
    try {
      const receipt = await client.packages.install({
        profile: PROFILE,
        clientId: await client.clientId(),
        commandId: `install-${uuid().replaceAll('-', '')}`,
        source: preview.source ?? source,
        expectedIntegrity: preview.integrity,
      })
      for (let i = 0; i < 240; i++) {
        const state = await client.packages.operation.get({ profile: PROFILE, operationId: receipt.operationId })
        if (['completed', 'failed', 'cancelled', 'rolled-back'].includes(String(state.state))) {
          outcome = String(state.state)
          detail = JSON.stringify(state.error ?? state.failure ?? {}).slice(0, 400)
          break
        }
        await sleep(250)
      }
    } catch (error) {
      outcome = 'refused'
      detail = errorText(error)
    }
    rec.installRecords.push({ step: 'install with the reviewed integrity after the swap', reportedOk: outcome === 'completed', detail: { outcome, detail: run.sanitize(detail) } })
    rec.facts.install = { outcome, detail: run.sanitize(detail) }
    await sleep(1500)
    const view = Run.view(await run.status(id))
    run.check('the swapped content is not installed', null, view, 'source')
    run.check('the install is not reported completed', true, outcome !== 'completed', 'falseUsable')
    const call = await realCall(run, rec, fx, 'real call after the refused install', 'swap')
    run.check('never usable', false, call.callable || call.exposed, 'falseUsable')
    run.check('no installed files', [], residue(run, 'swap'), 'residue')
  },
}

const S09: Scenario = {
  id: 'S09',
  state: 'download-truncated',
  title: '包不完整：归档截断（下载阶段失败注入），再用完整归档重试',
  tc: ['TC-27-04', 'TC-27-05'],
  async body(run, fx, rec) {
    const id = pkgId('archive')
    const cut = await install(run, rec, 'plugins add truncated archive (download cut at 60%)', fx.truncatedArchive('archive'))
    await sleep(1500)
    const view = Run.view(await run.status(id))
    rec.facts.truncated = { code: cut.code, stderr: run.sanitize(cut.stderr).slice(-400), status: view }
    run.check('truncated archive is refused', true, exitedNonZero(cut) && view === null, 'falseUsable')
    // Report only (not a 03 criterion). The first version of this pattern also accepted the word
    // "source", which the generic refusal line always contains; it now needs a word about the archive.
    run.check('refusal says the archive is unreadable or incomplete', true, /archive|tar|gzip|unexpected|truncat|corrupt|incomplete|unreadable/i.test(cut.stderr), 'info')
    const c0 = await realCall(run, rec, fx, 'real call after the failed download', 'archive')
    run.check('never usable after the failed download', false, c0.callable || c0.exposed, 'falseUsable')
    run.check('nothing left by the failed download', [], residue(run, 'archive'), 'residue')
    // Recovery: one manual step, the same command with the complete archive.
    const good = await install(run, rec, 'retry with the complete archive', fx.archive('archive'))
    await run.waitStatus(id, (r) => r?.actual === 'running', 45_000)
    const c1 = await realCall(run, rec, fx, 'real call after the retry', 'archive')
    run.check('retry with the complete archive installs and works', true, good.code === 0 && c1.callable, 'gate')
    rec.facts.manualStepsAfterDownloadFailure = good.code === 0 && c1.callable ? 1 : null
  },
}

const S10: Scenario = {
  id: 'S10',
  state: 'entry-missing',
  title: '包不完整：清单声明的入口文件缺失',
  tc: ['TC-27-04'],
  async body(run, fx, rec) {
    const id = pkgId('incomplete')
    const review = await run.cli('review: package inspect', ['package', 'inspect', fx.path('incomplete')])
    rec.facts.review = { code: review.code, out: run.sanitize(`${review.stdout}\n${review.stderr}`).slice(0, 600) }
    const add = await install(run, rec, 'plugins add (entry file missing)', fx.path('incomplete'))
    await sleep(3000)
    const view = Run.view(await run.status(id))
    rec.facts.incomplete = { code: add.code, stderr: run.sanitize(add.stderr).slice(-500), status: view }
    const call = await realCall(run, rec, fx, 'real call of the incomplete package', 'incomplete')
    run.check('not reported usable', false, usable(view), 'falseUsable')
    const saysFailed = /actual (failed|not-running)|did not start|blockers?\b/i.test(`${add.stdout}\n${add.stderr}`)
    run.check('the CLI does not report plain success', true, exitedNonZero(add) || saysFailed, 'falseUsable')
    run.check('the CLI exits non-zero', true, exitedNonZero(add), 'info')
    run.check('never callable', false, call.callable || call.exposed, 'falseUsable')
    // Report only (not a 03 criterion). The first version of this pattern also accepted "cannot", which
    // the generic E_PACKAGE_STATE line always contains; it now needs the entry to be named.
    run.check('the message names the missing entry', true, /index\.mjs|export|entry/i.test(`${add.stderr}${JSON.stringify(view)}`), 'info')
  },
}

const S11: Scenario = {
  id: 'S11',
  state: 'interrupted-install',
  title: '安装中断：安装事务进行中杀掉 daemon，重启后状态与重试',
  tc: ['TC-27-05'],
  async body(run, fx, rec) {
    const id = pkgId('crash')
    const profileDir = run.root.profileDir()
    const txn = join(profileDir, '.agnes-package-transaction.json')
    const daemonPid = run.root.owner()?.pid
    const t0 = Date.now()
    let trigger = 'journal not observed'
    let killed = false
    const kill = (why: string) => {
      if (killed || !daemonPid || !existsSync(txn)) return
      try {
        process.kill(daemonPid, 'SIGKILL')
        killed = true
        trigger = why
      } catch {}
    }
    let watcher: FSWatcher | undefined
    try {
      watcher = watch(profileDir, (_event, name) => {
        if (String(name) === '.agnes-package-transaction.json') kill(`transaction file event after ${Date.now() - t0} ms`)
      })
    } catch {}
    const child: ChildProcess = spawn(process.execPath, [ENTRY, 'plugins', 'add', fx.path('crash'), '--yes'], {
      cwd: run.root.ws,
      env: run.root.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let cliErr = ''
    child.stderr?.on('data', (d) => (cliErr += String(d)))
    child.stdout?.resume()
    const exited = new Promise<number>((done) => child.once('exit', (code) => done(code ?? -1)))
    const poll = Date.now()
    while (!killed && child.exitCode === null && Date.now() - poll < 30_000) {
      if (existsSync(txn)) {
        kill(`transaction file seen after ${Date.now() - t0} ms`)
        break
      }
      await sleep(5)
    }
    watcher?.close()
    const code = await Promise.race([exited, sleep(30_000).then(() => (child.kill(), -2))])
    rec.facts.crash = { trigger, killed, cliCode: code, cliStderr: run.sanitize(cliErr.trim()).slice(-300) }
    if (!killed) {
      run.infra.push('crash injection missed the live package transaction journal')
      return
    }
    await sleep(1000)
    rec.facts.journalPresentBeforeRestart = existsSync(txn)
    await run.root.disconnect()
    // Recovery step 1: start the daemon again. Up to three attempts; every attempt is a manual step and
    // its outcome is recorded (the first attempt alone is reported as its own line).
    const starts: { code: number; ms: number; stderr: string }[] = []
    for (let attempt = 1; attempt <= 3; attempt++) {
      const started = await run.cli(`daemon start (after the crash, attempt ${attempt})`, ['daemon', 'start'])
      starts.push({ code: started.code, ms: started.ms, stderr: run.sanitize(started.stderr.trim()).slice(0, 300) })
      if (started.code === 0) break
      await sleep(2000)
    }
    rec.facts.startsAfterCrash = starts
    run.check('daemon starts at the first attempt after the mid-install crash', 0, starts[0]?.code ?? null, 'info')
    run.check('daemon starts after the mid-install crash', 0, starts.at(-1)?.code ?? null, 'gate')
    if (starts.at(-1)?.code !== 0) return
    await run.settle()
    rec.facts.journalPresentAfterRestart = existsSync(txn)
    const view = Run.view(await run.status(id))
    const inLock = id in obj(run.lock().packages)
    rec.facts.afterRestart = { status: view, inLock, files: residue(run, 'crash') }
    const call = await realCall(run, rec, fx, 'real call after restart, before any repair', 'crash')
    // Consistency: whatever the state is, it must not claim usable while the tool is not callable.
    run.check('after restart: no usable claim without a working tool', true, !usable(view) || call.callable, 'falseUsable')
    run.check('after restart: lock and status agree', inLock, view !== null, 'falseUsable')
    // Recovery: the same command again.
    const retry = await install(run, rec, 'retry: plugins add again', fx.path('crash'))
    await run.waitStatus(id, (r) => r?.actual === 'running', 45_000)
    const c2 = await realCall(run, rec, fx, 'real call after the retry', 'crash')
    run.check('retry installs', 0, retry.code, 'gate')
    run.check('real call after the retry returns v1', '1.0.0', c2.version ?? null, 'gate')
    // Manual steps: every `daemon start` it took, plus running the install command again.
    rec.facts.manualStepsAfterCrash = retry.code === 0 && c2.callable ? starts.length + 1 : null
    run.check('no duplicate registration after recovery', [], run.duplicateErrors(), 'duplicate')
    const applies = observations(fx.obs).filter((o) => o.package === id && o.event === 'call' && o.sessionKey === run.sessionKey(c2.session))
    run.check('one call observed for one prompt (no duplicate tool)', 1, applies.length, 'duplicate')
  },
}

const S12: Scenario = {
  id: 'S12',
  state: 'update-fail-residue',
  title: '更新失败恢复（下载阶段、启用阶段各一次）、回滚、带会话卸载后的残留',
  tc: ['TC-27-05'],
  async body(run, fx, rec) {
    const id = pkgId('residue')
    const add = await install(run, rec, 'install v1', fx.path('residue'))
    run.check('install v1 succeeds', 0, add.code, 'gate')
    await run.waitStatus(id, (r) => r?.actual === 'running')
    const a = await realCall(run, rec, fx, 'session A uses v1', 'residue', 'A')
    run.check('v1 callable', '1.0.0', a.version ?? null, 'gate')
    rec.facts.filesWhileInstalled = residue(run, 'residue')
    // update failure 1: the download of v2 is cut.
    const u1 = await install(run, rec, 'update from a truncated v2 archive', fx.truncatedArchive('residue-v2'))
    await sleep(1500)
    const s1 = Run.view(await run.status(id))
    const b = await realCall(run, rec, fx, 'new session after the failed download', 'residue')
    rec.facts.updateDownloadFailure = { code: u1.code, stderr: run.sanitize(u1.stderr).slice(-300), status: s1 }
    run.check('failed download: update refused', true, exitedNonZero(u1), 'gate')
    run.check('failed download: v1 still installed and running', ['1.0.0', 'running'], [s1?.version ?? null, s1?.actual ?? null], 'revert')
    run.check('failed download: v1 still callable in a new session', '1.0.0', b.version ?? null, 'revert')
    // update failure 2: v3 throws while it starts.
    const u2 = await install(run, rec, 'update to v3 that fails to start', fx.path('residue-v3'))
    const back = await run.waitStatus(id, (r) => r?.version === '1.0.0' && r?.actual === 'running', 60_000)
    const s2 = Run.view(back.row)
    let c = await realCall(run, rec, fx, 'new session after the failed start (no manual step)', 'residue')
    const auto = back.ok && c.version === '1.0.0'
    rec.facts.updateStartFailure = { code: u2.code, stderr: run.sanitize(u2.stderr).slice(-600), status: s2, waitedMs: back.ms, restoredWithoutManualStep: auto }
    run.check('failed start: CLI exits non-zero', true, exitedNonZero(u2), 'gate')
    run.check('failed start: CLI says what was restored or how to roll back', true, /restor|roll(?:ed)?[ -]?back|previous|1\.0\.0/i.test(u2.stderr), 'hint')
    run.check('failed start: the broken version is not reported usable', false, s2?.version === '3.0.0' && usable(s2), 'falseUsable')
    run.check('failed start: v1 restored without a manual step', true, auto, 'autoRevert')
    // Report only: is the old version still callable in a new session before any manual step, even when
    // the status has not gone back to it?
    run.check('failed start: v1 still callable in a new session before any manual step', true, c.version === '1.0.0', 'info')
    let manual = 0
    if (!auto) {
      // The documented manual way back: plugins rollback, then trust / enable when the product asks for it.
      const rb = await run.cli('plugins rollback (manual, after the failed update)', ['plugins', 'rollback', id, '--yes'])
      manual++
      await sleep(2000)
      let view = Run.view(await run.status(id))
      run.check('failed start: the manual rollback command exits 0', 0, rb.cliCode ?? rb.code, 'info')
      // Go by the status, not by the exit code: the command can exit non-zero and still have put the old
      // version back (first pass on arm A), and the steps a user needs after it are counted either way.
      if (view?.version === '1.0.0' && !usable(view)) {
        if (view?.trusted !== true) {
          await run.cli('plugins trust (manual recovery)', ['plugins', 'trust', id, '--yes'])
          manual++
        }
        await run.cli('plugins enable (manual recovery)', ['plugins', 'enable', id, '--yes'])
        manual++
        view = Run.view((await run.waitStatus(id, (r) => r?.actual === 'running', 45_000)).row)
      }
      rec.facts.manualRecovery = { rollbackCode: rb.cliCode ?? rb.code, stderr: run.sanitize(rb.stderr).slice(-300), commands: manual, status: view }
      c = await realCall(run, rec, fx, 'new session after the manual recovery', 'residue')
    }
    const s2b = Run.view(await run.status(id))
    run.check('failed start: v1 installed and running again', ['1.0.0', 'running'], [s2b?.version ?? null, s2b?.actual ?? null], 'revert')
    run.check('failed start: v1 callable in a new session', '1.0.0', c.version ?? null, 'revert')
    rec.facts.manualStepsAfterFailedUpdate = c.version === '1.0.0' ? manual : null
    // a good update, then an explicit rollback.
    const u3 = await install(run, rec, 'update to v2', fx.path('residue-v2'))
    await run.waitStatus(id, (r) => r?.version === '2.0.0' && r?.actual === 'running')
    const d = await realCall(run, rec, fx, 'new session after the good update', 'residue')
    run.check('good update: v2 callable', ['0', '2.0.0'], [String(u3.code), d.version ?? null], 'gate')
    const rb = await run.cli('plugins rollback', ['plugins', 'rollback', id, '--yes'])
    await sleep(2000)
    const s3 = Run.view(await run.status(id))
    let extra = 0
    if (s3?.version === '1.0.0' && !usable(s3)) {
      // Count the further commands a user needs before v1 is usable again.
      if (s3?.trusted !== true) {
        await run.cli('plugins trust (after rollback)', ['plugins', 'trust', id, '--yes'])
        extra++
      }
      await run.cli('plugins enable (after rollback)', ['plugins', 'enable', id, '--yes'])
      extra++
      await run.waitStatus(id, (r) => r?.actual === 'running', 45_000)
    }
    const e = await realCall(run, rec, fx, 'new session after rollback', 'residue')
    rec.facts.rollback = { code: rb.code, stderr: run.sanitize(rb.stderr).slice(-300), statusAfterCommand: s3, extraCommands: extra }
    run.check('rollback succeeds', 0, rb.code, 'gate')
    run.check('rollback: v1 callable in a new session', '1.0.0', e.version ?? null, 'gate')
    // uninstall while sessions that used it still exist.
    const rowsBefore = run.ledgerRows('A').filter((r) => r.type === 'tool/result').length
    const un = await uninstall(run, id)
    rec.facts.removeRetries = un.retries
    run.check('uninstall succeeds', 0, un.removed.code, 'gate')
    await afterUninstall(run, rec, fx, 'residue')
    const rowsAfter = run.ledgerRows('A').filter((r) => r.type === 'tool/result').length
    run.check('session A keeps its recorded tool results', rowsBefore, rowsAfter, 'gate')
    run.check('deliverables written by earlier calls are kept', true, existsSync(join(fx.out, 'residue-1.0.0.txt')) && existsSync(join(fx.out, 'residue-2.0.0.txt')), 'gate')
    run.check('no duplicate registration', [], run.duplicateErrors(), 'duplicate')
  },
}

export const SCENARIOS: readonly Scenario[] = [S01, S02, S03, S04, S05, S06, S07, S08, S09, S10, S11, S12]

// ---------------------------------------------------------------------------------------- runner

async function runOne(ctx: Ctx, s: Scenario): Promise<StateRecord> {
  const started = Date.now()
  const run = new Run(ctx.base, s.id, ctx.userHome)
  const fx = generateFixtures(run.root.dir, run.root.ws)
  const rec: StateRecord = {
    id: s.id,
    state: s.state,
    title: s.title,
    tc: s.tc,
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    installRecords: [],
    realCallRecords: [],
    timings: {},
    checks: run.checks,
    steps: run.steps,
    turns: run.turns,
    facts: {},
    notes: run.notes,
    slowStarts: 0,
    gaveUp: run.gaveUp,
    infra: run.infra,
    leftovers: [],
  }
  try {
    await run.begin()
    await s.body(run, fx, rec)
  } catch (e) {
    rec.error = errorText(e)
    if (!(e instanceof InfraError)) run.infra.push(`runner error: ${rec.error}`)
  }
  rec.facts.observations = observations(fx.obs).length
  rec.slowStarts = run.slowStarts
  // The transcript of every session is saved first; the test root (about 130 MB) is then deleted at once.
  run.saveTranscripts(ctx.transcripts, s.id)
  rec.leftovers = await run.finish(ctx.keep)
  if (ctx.keep) rec.facts.root = run.root.dir
  rec.durationMs = Date.now() - started
  return JSON.parse(JSON.stringify(rec).replaceAll(run.root.dir, '<root>')) as StateRecord
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      only: { type: 'string' },
      work: { type: 'string' },
      home: { type: 'string' },
      keep: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'load-limit': { type: 'string', default: '22' },
    },
  })
  if (!values.out) throw new Error('usage: run-lifecycle.ts --out <dir> [--work <dir>] [--only <regex>] [--keep] [--force]')
  const out = resolve(values.out)
  const work = resolve(values.work ?? join(out, 'work'))
  mkdirSync(join(out, 'states'), { recursive: true })
  const only = values.only ? new RegExp(values.only) : undefined
  const frozen = Object.fromEntries(
    ['run-lifecycle.ts', 'lib/fixtures.ts', 'lib/harness.ts', 'lib/root.ts', 'lib/mcp-stub.mjs', 'manifests/package-states.json'].map((f) => [
      f,
      existsSync(join(KIT, f)) ? sha256(readFileSync(join(KIT, f))) : null,
    ]),
  )
  const cliStat = statSync(ENTRY)
  writeFileSync(
    join(out, 'meta.json'),
    `${JSON.stringify(
      {
        product: REPO,
        cli: { path: relative(REPO, ENTRY), size: cliStat.size, mtime: cliStat.mtime.toISOString() },
        os: `${platform()} ${release()} ${arch()}`,
        node: process.version,
        startedAt: new Date().toISOString(),
        frozen,
      },
      null,
      2,
    )}\n`,
  )
  const ctx: Ctx = {
    base: join(work, 'r'),
    userHome: resolve(values.home ?? join(work, 'uh')),
    keep: values.keep === true,
    transcripts: join(out, 'transcripts'),
  }
  for (const s of SCENARIOS.filter((x) => !only || only.test(x.id))) {
    const file = join(out, 'states', `${s.id}.json`)
    if (existsSync(file) && !values.force) {
      console.log(`skip ${s.id} (done)`)
      continue
    }
    await waitForLoad(Number(values['load-limit']), (text) => console.log(`${new Date().toISOString()} ${text}`))
    process.stdout.write(`run ${s.id} ${s.state} ... `)
    let rec = await runOne(ctx, s)
    if (rec.infra.length) {
      mkdirSync(join(out, 'attempts'), { recursive: true })
      writeFileSync(join(out, 'attempts', `${s.id}.json`), `${JSON.stringify(rec, null, 1)}\n`)
      console.log(`infra (${rec.infra.join('; ').slice(0, 200)}), rerun once`)
      await waitForLoad(Number(values['load-limit']), (text) => console.log(`${new Date().toISOString()} ${text}`))
      rec = await runOne(ctx, s)
    }
    writeFileSync(file, `${JSON.stringify(rec, null, 1)}\n`)
    const failed = rec.checks.filter((c) => !c.ok && c.counter !== 'info')
    console.log(
      `${Math.round(rec.durationMs / 1000)}s checks=${rec.checks.length} failed=${failed.length}${rec.infra.length ? ` INFRA ${rec.infra.join('; ').slice(0, 160)}` : ''}${rec.error ? ` ERROR ${rec.error.slice(0, 160)}` : ''}`,
    )
    for (const c of failed) console.log(`   FAIL [${c.counter}] ${c.name}: expected ${JSON.stringify(c.expected)} got ${JSON.stringify(c.actual)?.slice(0, 200)}`)
  }
  console.log(`done: ${out}`)
}

await main()
