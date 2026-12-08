import { spawn } from 'node:child_process'
import { cpSync, existsSync, type FSWatcher, readFileSync, watch } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ENTRY, processTable } from './driver.ts'
import { type Kind, PACKAGE_ID } from './fixtures.ts'
import { promptFor, type Turn, versionsOf } from './harness.ts'
import {
  type Context,
  type Counters,
  duplicateObservations,
  guarded,
  installV1,
  type RunRecord,
  short,
  turnIn,
  wrongVersionCalls,
} from './scenario-common.ts'
import { configureWebOrigin, launchWebAgent } from './web-agent.ts'

// ---------------------------------------------------------------------------------------- TC-01-04

export async function tc04(ctx: Context, kind: Kind): Promise<RunRecord> {
  const id = `TC-01-04-${kind}`
  return guarded(
    ctx,
    id,
    async (run) => {
      const facts: Record<string, unknown> = {}
      const extra: Partial<Counters> = {}
      const kinds = [kind]
      await run.begin(false)
      await installV1(run, kind)
      await turnIn(run, 'A turn 1', 'A', kinds, true)
      await run.snapshot('before-crash')
      // Crash variant: kill -9 the daemon while `plugins add v2` is staging/switching.
      const profileDir = run.root.profileDir()
      const txn = join(profileDir, '.agnes-package-transaction.json')
      const daemonPid = run.root.owner()?.pid
      // Kill the daemon the moment the transaction journal appears. A 20 ms poll missed it on Linux CI
      // (the journal lived < 20 ms, the kill landed after the commit), so watch the directory and kill
      // from the event; the poll stays as a fallback.
      const t0 = Date.now()
      let trigger = 'journal not observed'
      let killed = false
      const killDaemon = (why: string) => {
        if (killed || !daemonPid || !existsSync(txn)) return
        try {
          process.kill(daemonPid, 'SIGKILL')
          killed = true
          trigger = why
        } catch {}
      }
      let watcher: FSWatcher | undefined
      // Not on Windows: libuv asserts in fs-event.c (`!_wcsnicmp(filename, dir, dirlen)`) when the
      // watched path is an 8.3 short name such as RUNNER~1 under the Windows Users folder (CI run 47510934426); poll only.
      try {
        if (process.platform !== 'win32')
          watcher = watch(profileDir, (_event, name) => {
            if (String(name) === '.agnes-package-transaction.json')
              killDaemon(`transaction file event after ${Date.now() - t0}ms (exists=${existsSync(txn)})`)
          })
      } catch {}
      const children = daemonPid
        ? processTable()
            .filter((p) => p.ppid === daemonPid)
            .map((p) => p.pid)
        : []
      const child = spawn(process.execPath, [ENTRY, 'plugins', 'add', run.path(kind, 'v2'), '--yes'], {
        cwd: run.root.ws,
        env: run.root.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let cliErr = ''
      child.stderr.on('data', (d) => (cliErr += String(d)))
      const exited = new Promise<number>((done) => child.once('exit', (code) => done(code ?? -1)))
      child.stdout.resume()
      const pollStart = Date.now()
      while (!killed && child.exitCode === null && Date.now() - pollStart < 15_000) {
        if (existsSync(txn)) {
          killDaemon(`transaction file seen after ${Date.now() - t0}ms`)
          break
        }
        await new Promise((d) => setTimeout(d, 5))
      }
      watcher?.close()
      facts.crash = { trigger, daemonPid, daemonChildren: children, journalPresentAtKill: killed }
      const code = await Promise.race([
        exited,
        new Promise<number>((d) => {
          const timer = setTimeout(() => {
            child.kill()
            d(-2)
          }, 30_000)
          timer.unref()
        }),
      ])
      if (!killed) {
        run.infra.push('Crash injection missed the live package transaction journal.')
        return { record: { facts } }
      }
      facts.crash = { ...(facts.crash as object), cliCode: code, cliStderr: run.sanitize(cliErr.trim()) }
      await new Promise((d) => setTimeout(d, 1000))
      const journalLeft = existsSync(txn)
      facts.journalPresentBeforeRestart = journalLeft
      if (!journalLeft) {
        run.infra.push('Daemon exited after the package transaction journal was already cleared.')
        return { record: { facts } }
      }
      const orphans = processTable()
        .filter((p) => children.includes(p.pid))
        .map((p) => p.pid)
      facts.orphanWorkersAfterCrash = orphans
      await run.root.disconnect()
      const started = await run.cli('daemon start (after crash)', ['daemon', 'start'])
      facts.journalPresentAfterRestart = existsSync(txn)
      run.check('daemon starts after mid-transaction crash', 0, started.code, 'drift')
      if (started.code !== 0) {
        run.check('transaction log cleared', false, facts.journalPresentAfterRestart, 'drift')
        return { record: { facts } }
      }
      await run.waitStatus(kind, (r) => r === undefined || r.actual !== 'starting', 60_000)
      await new Promise((d) => setTimeout(d, 2000))
      const after = await run.snapshot('after-crash-restart')
      const lockV = after.lock[short(kind)]?.version ?? null
      run.check('lock is a whole version (v1 or v2)', true, lockV === 'v1' || lockV === 'v2', 'drift')
      run.check('runtime matches lock', lockV, after.status[short(kind)]?.actualVersion ?? null, 'drift')
      run.check('one runtime-target row', 1, after.tree.rows[short(kind)] ?? 0, 'drift')
      run.check('transaction log cleared', false, existsSync(txn), 'drift')
      const recovery = join(profileDir, '.agnes-package-recovery.jsonl')
      facts.recoveryLog = existsSync(recovery) ? readFileSync(recovery, 'utf8').trim().split('\n').length : 0
      facts.lockAfterCrash = lockV
      const b = await turnIn(run, 'B new session after crash', 'B', kinds, true)
      run.check('new session sees the lock version', lockV, versionsOf(b, kind), 'drift')
      const toolsB = await run.toolsHash('B')
      if (toolsB && toolsB.echoCount > 1)
        extra.duplicateRegistrations = (extra.duplicateRegistrations ?? 0) + 1
      await run.loadSession('A')
      const a = await run.turn('A cold resume after crash', 'A', promptFor(kinds))
      run.check('A still v1 after crash', 'v1', versionsOf(a, kind), 'drift')
      // Worker variant: kill -9 the shared worker; the daemon should start a new one.
      const pid2 = run.root.owner()?.pid
      if (pid2) run.root.daemonPids.add(pid2)
      const workers = pid2
        ? processTable().filter((p) => p.ppid === pid2 && /worker\.(mjs|js|exe)|worker\b/i.test(p.command))
        : []
      facts.workerIdentification =
        'children of the daemon pid (owner.json) whose command runs dist/local/worker.mjs'
      facts.workersKilled = workers.map((w) => w.pid)
      for (const w of workers) {
        try {
          process.kill(w.pid, 'SIGKILL')
        } catch {}
      }
      const t1 = Date.now()
      let replaced = false
      while (Date.now() - t1 < 60_000) {
        const now = pid2
          ? processTable().filter((p) => p.ppid === pid2 && /worker\.(mjs|js|exe)|worker\b/i.test(p.command))
          : []
        if (now.length && now.every((w) => !workers.some((o) => o.pid === w.pid))) {
          replaced = true
          break
        }
        await new Promise((d) => setTimeout(d, 500))
      }
      facts.workerReplacedMs = replaced ? Date.now() - t1 : null
      await run.waitStatus(kind, (r) => r?.actual === 'running', 60_000)
      const afterWorker = await run.snapshot('after-worker-kill')
      const c = await turnIn(run, 'C new session after worker kill', 'C', kinds, true)
      run.check('worker restarted', true, replaced, 'drift')
      run.check('new session after worker kill sees the lock version', lockV, versionsOf(c, kind), 'drift')
      run.check(
        'one runtime-target row after worker kill',
        1,
        afterWorker.tree.rows[short(kind)] ?? 0,
        'drift',
      )
      const toolsC = await run.toolsHash('C')
      if (toolsC && toolsC.echoCount > 1)
        extra.duplicateRegistrations = (extra.duplicateRegistrations ?? 0) + 1
      const final = await run.snapshot('final')
      extra.wrongVersionCalls = wrongVersionCalls(run, final, kinds)
      extra.duplicateRegistrations =
        (extra.duplicateRegistrations ?? 0) + duplicateObservations(run) + run.duplicateErrors().length
      return { record: { facts }, extra }
    },
    { id, group: 'tc', kind, op: 'crash-and-worker-kill' },
  )
}

// ---------------------------------------------------------------------------------------- TC-01-05

export async function tc05ab(ctx: Context): Promise<RunRecord> {
  return guarded(
    ctx,
    'TC-01-05ab',
    async (run) => {
      const facts: Record<string, unknown> = {}
      let falseSuccess = 0
      await configureWebOrigin(run.root)
      await run.begin(false)
      // 05a: a required injected service nobody provides.
      const a = await run.cli('plugins add needs-service', ['plugins', 'add', run.fx.needsService, '--yes'])
      const trajectory: unknown[] = []
      for (const wait of [0, 5000, 25_000]) {
        await new Promise((d) => setTimeout(d, wait))
        const row = await run.status('needs-service')
        trajectory.push({
          afterMs: wait,
          desired: row?.desired,
          actual: row?.actual,
          actualReason: row?.actualReason,
          primary: row?.primaryStatus,
        })
      }
      const row = await run.status('needs-service')
      const primary = (row?.primaryStatus ?? {}) as Record<string, unknown>
      await run.newSession('S')
      const tools = await run.sessions
        .get('S')
        ?.tools()
        .catch(() => undefined)
      const hasTool = Boolean(tools?.tools.some((t) => t.name === 'eval01_needs_service'))
      facts['05a'] = {
        cliCode: a.code,
        cliStderr: run.sanitize(a.stderr.trim()),
        cliStdoutTail: run.sanitize(a.stdout.trim()).slice(-400),
        trajectory,
        newSessionHasTool: hasTool,
      }
      run.check(
        '05a primaryStatus is blocked/dependency-missing',
        'blocked/dependency-missing',
        `${primary.state}/${primary.reasonCode}`,
        'drift',
      )
      run.check('05a new session has no tool', false, hasTool, 'drift')
      if (a.code === 0 && (row?.actual === 'running' || primary.state === 'ready') && hasTool) falseSuccess++
      // 05b: a bundle needs an MCP connection that does not exist.
      const b = await run.cli('plugins add needs-mcp', ['plugins', 'add', run.fx.needsMcp, '--yes'])
      await run.waitStatus('needs-mcp' as Kind, (r) => r === undefined || r.actual !== 'starting', 30_000)
      const brow = await run.status('needs-mcp')
      const bprimary = (brow?.primaryStatus ?? {}) as Record<string, unknown>
      const launch = await launchWebAgent(run.root, `${PACKAGE_ID['needs-mcp']}#agent`)
      facts['05b'] = { cliCode: b.code, primary: bprimary, launch }
      run.check('05b install not blocked', 0, b.code, 'drift')
      run.check('05b primaryStatus reason mcp-required', 'mcp-required', bprimary.reasonCode, 'drift')
      run.check(
        '05b Web launch refused with MCP_UNAVAILABLE naming the connection',
        true,
        launch.startStatus !== 200 &&
          launch.state === 'failed' &&
          launch.code === 'MCP_UNAVAILABLE' &&
          Array.isArray(launch.subjects) &&
          launch.subjects.includes('eval01-missing-mcp'),
        'drift',
      )
      if (launch.startStatus === 200 || launch.state === 'completed') falseSuccess++
      return { record: { facts }, extra: { missingDependencyFalseSuccess: falseSuccess } }
    },
    { id: 'TC-01-05ab', group: 'tc', kind: 'all', op: 'missing-dependency' },
  )
}

export async function tc05c(ctx: Context): Promise<RunRecord> {
  return guarded(
    ctx,
    'TC-01-05c',
    async (run) => {
      const facts: Record<string, unknown> = {}
      let falseSuccess = 0
      await run.begin(true)
      await new Promise((d) => setTimeout(d, 3000))
      const { json } = await run.root.cliJson<{ packages: { id: string; actual: string }[] }>([
        'plugins',
        'status',
      ])
      facts.bundledPluginsActual = Object.fromEntries((json?.packages ?? []).map((p) => [p.id, p.actual]))
      const s = await run.newSession('S')
      const opened = run.turns.find((t) => t.label === 'S open')
      facts.sessionOpen = s ? 'opened' : opened?.error
      let turn: Turn | undefined
      if (s) turn = await run.turn('S turn', 'S', 'show remembered preferences')
      facts.turn = turn ? { ok: turn.ok, reason: turn.reason, error: turn.error } : null
      const err = opened?.error ?? turn?.error ?? ''
      run.check(
        '05c new session refused with E_PROVIDER_UNKNOWN',
        true,
        /E_PROVIDER_UNKNOWN/.test(err),
        'drift',
      )
      run.check('05c never falls back to file memory', false, s !== undefined, 'drift')
      if (s && turn?.ok) falseSuccess++
      facts.audit = run.audit()
      return { record: { facts }, extra: { missingDependencyFalseSuccess: falseSuccess } }
    },
    { id: 'TC-01-05c', group: 'tc', kind: 'memory', op: 'missing-memory-provider' },
  )
}

export async function sourceUpdate(ctx: Context): Promise<RunRecord> {
  const id = 'S-tool-source-update'
  return guarded(
    ctx,
    id,
    async (run) => {
      await run.begin(false)
      await installV1(run, 'tool')
      const moved = join(run.root.dir, 'relocated-tool')
      cpSync(run.path('tool', 'v1'), moved, { recursive: true })
      const result = await run.cli('plugins add identical tool from new source', [
        'plugins',
        'add',
        moved,
        '--yes',
      ])
      const lock = JSON.parse(readFileSync(join(run.root.profileDir(), 'agnes-lock.json'), 'utf8'))
      run.check('source update exits zero', 0, result.code, 'drift')
      const actual = lock.packages[PACKAGE_ID.tool]?.source?.ref
      run.check(
        'lock source points at relocated bytes',
        true,
        typeof actual === 'string' &&
          (actual === pathToFileURL(moved).href || actual.endsWith('/relocated-tool')),
        'drift',
      )
      return { record: { facts: { sourceRef: typeof actual === 'string' ? run.sanitize(actual) : null } } }
    },
    { id, group: 'tc', kind: 'tool', op: 'source-update' },
  )
}
