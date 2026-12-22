import { type ChildProcess, spawn } from 'node:child_process'
import type { HostSpawnSandboxWorkspaceBackend, SandboxExecBackend } from '@agnes/core'
import type {
  SandboxEnforcement,
  SandboxExecutionLease,
  SandboxExecutionPolicy,
  SandboxProcess,
  SandboxProcessRequest,
} from '@agnes/extension-api'
import { type WindowsAclGate, windowsAclBinding } from '../windows-acl/execution.js'
import { abandonWindowsLaunch } from '../windows-acl/launch.js'
import type { WindowsAclLaunchPermit } from '../windows-acl/leases.js'
import { attachProcessBridge } from './exec-bridge.js'
import { createExecOutput } from './exec-output.js'
import { createWindowsExec } from './exec-win32.js'
import type { PowerShellDescriptor } from './powershell.js'
import { openLocalProcess } from './process.js'
import { stopProcessGroup } from './process-group.js'
import { openWindowsProcess } from './process-win32.js'

export type ExecResult = {
  code: number
  stdout: string
  stderr: string
  truncated: boolean
  timedOut: boolean
  signal?: string
  stoppedProcesses?: number
}

/**
 * The binding a sandbox seam's exec request carries: the digest of the policy it decided the
 * request under, and the backend it believes it has. createPolicyExec checks both against the
 * host's own bound state; a request that names a policy the host is not enforcing, or a backend
 * the seam did not declare, is refused.
 */
export type SandboxExecBinding = {
  policyDigest: string
  backend: SandboxExecBackend
  /** Set when a startup-selected provider, other than the local host sandbox, owns the process. */
  provider?: string
  /** The Host-started boundary a `windows-acl` request was bound with. */
  hostSpawn?: HostSpawnSandboxWorkspaceBackend
  policy?: SandboxExecutionPolicy
  enforcement?: SandboxEnforcement
  /** The session's Windows execution lease; only the gate sets it, never the request. */
  lease?: SandboxExecutionLease
}

/** The process-isolation posture the sandbox seam declared at init. Host-owned once declared. */
export type ExecGateState = {
  backend: SandboxExecBackend
  onUnavailable: 'deny' | 'allow'
  access?: 'read-only' | 'workspace-write' | 'full-access'
  /** Mediated private stores must never become accessible through degraded raw execution. */
  requiredFileIsolation?: boolean
  /** Present exactly when `backend` is `windows-acl`. */
  windowsAcl?: WindowsAclGate
}

export type ExecAdapter = {
  openProcess?: (
    argv: string[],
    opts: Parameters<ExecAdapter['run']>[1] & { pty?: NonNullable<SandboxProcessRequest['pty']> },
  ) => Promise<SandboxProcess>
  run(
    argv: string[],
    opts: {
      cwd: string
      env?: Record<string, string>
      stdin?: string
      bridge?: (frame: unknown) => Promise<unknown>
      timeoutMs?: number
      signal?: AbortSignal
      maxOutputBytes?: number
      sandbox?: SandboxExecBinding
      /** Host-private inherited listener; never accepted from a tool request. */
      loopbackFd?: number
      /** Host-private resource revocation, before stdio inherited by descendants can delay close. */
      onExit?: () => void
      /** Host-private Windows launch permit; a runner that cannot apply it refuses the launch. */
      windowsAcl?: WindowsAclLaunchPermit
    },
  ): Promise<ExecResult>
  killAll(): Promise<void>
}

/** The per-stream byte cap a command's output is held to when the caller names none. */
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
/** How long a command may run when neither the caller nor the deployment names a deadline. */
export const DEFAULT_TIMEOUT_MS = 120_000

// A child gets a floor, not the host's whole environment. Empty is not the floor: with no PATH,
// execvp falls back to confstr(_CS_PATH) = /bin:/usr/bin and a homebrew / nvm / volta `node` is
// simply not found, so every test in this file that spawns bare `node` fails on a normal machine.
// Handing over process.env is the other wrong answer — it carries AGNES_SECRET_* straight into the
// child. These are the variables a program needs to run at all.
const INHERITED_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
]

/**
 * B-9: an already-aborted signal was only ever consulted through addEventListener, which never
 * fires for a signal that aborted before the listener was added - so a cancelled turn still started
 * the command and killed it a moment later, after it had run. Every runner asks this before it
 * starts anything, and the signal's own reason is preferred so a caller that aborted with a reason
 * gets it back rather than a generic error.
 */
export function abortedBeforeStart(signal: AbortSignal | undefined): Error | undefined {
  if (signal?.aborted !== true) return undefined
  const why: unknown = signal.reason
  return why instanceof Error ? why : new Error('exec: aborted before start')
}

export function baseEnvironment(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of INHERITED_ENV) {
    const v = process.env[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

export function createExec(
  opts: {
    defaultTimeoutMs?: number
    killTree?: (pid: number) => void
    baseEnv?: Record<string, string>
    /** Host disables detachment on Windows; POSIX needs its own process group for tree cleanup. */
    detached?: boolean
    /** Trusted Node runtime enables the owned Windows Job execution path. */
    windowsNodeExecutable?: string
    windowsPowerShell?: PowerShellDescriptor
  } = {},
): ExecAdapter {
  const live = new Set<ChildProcess>()
  const interactive = new Set<SandboxProcess>()
  const base = opts.baseEnv ?? baseEnvironment()
  if (opts.windowsNodeExecutable) {
    // Windows tools resolve user configuration and caches through these variables. Keep an
    // explicitly supplied environment authoritative, and leave the POSIX/remote floor unchanged.
    if (opts.baseEnv === undefined) {
      for (const key of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
        const value = process.env[key]
        if (value !== undefined) base[key] = value
      }
    }
    const windows = createWindowsExec({
      nodeExecutable: opts.windowsNodeExecutable,
      baseEnv: base,
      defaultTimeoutMs: opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(opts.windowsPowerShell ? { powerShell: opts.windowsPowerShell } : {}),
    })
    return {
      ...windows,
      openProcess: async (argv, { windowsAcl, ...options }) => {
        const handle = await openWindowsProcess(
          { ...options, argv },
          {
            nodeExecutable: opts.windowsNodeExecutable!,
            baseEnv: base,
            ...(opts.windowsPowerShell ? { powerShell: opts.windowsPowerShell } : {}),
            ...(windowsAcl ? { windowsAcl } : {}),
          },
        )
        interactive.add(handle)
        void handle.exited.then((result) => {
          if (!result.error) interactive.delete(handle)
        })
        return handle
      },
      killAll: async () => {
        const results = await Promise.allSettled([
          ...[...interactive].map((handle) => handle.close()),
          windows.killAll(),
        ])
        const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
        if (errors.length) throw new AggregateError(errors, 'Windows process cleanup failed')
      },
    }
  }

  // One kill, by one route. `opts.killTree?.(pid) ?? process.kill(-pid, 'SIGKILL')` reads as "try
  // the injected one, else the group kill", but killTree returns void, so `undefined ?? x` always
  // evaluates the right-hand side too: the tree is killed twice, and on the second pass the pid has
  // usually been reaped (ESRCH) or, on win32, `-pid` was never a legal argument in the first place.
  function killGroup(child: ChildProcess): void {
    const pid = child.pid
    if (pid === undefined) return
    try {
      if (opts.killTree) opts.killTree(pid)
      else process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }
  }

  return {
    async openProcess(argv, options) {
      if (options.windowsAcl) {
        abandonWindowsLaunch(options.windowsAcl)
        throw unavailable('this runner cannot start a Windows write-restricted process')
      }
      const handle = await openLocalProcess({ ...options, argv })
      interactive.add(handle)
      void handle.exited.then(() => interactive.delete(handle))
      return handle
    },
    run(argv, o) {
      return new Promise<ExecResult>((resolve, reject) => {
        const [cmd, ...args] = argv
        if (o.windowsAcl) {
          // Never a raw fallback for a restricted launch.
          abandonWindowsLaunch(o.windowsAcl)
          reject(unavailable('this runner cannot start a Windows write-restricted process'))
          return
        }
        if (!cmd) {
          reject(new Error('exec: empty argv'))
          return
        }
        // B-9, and it stays before `spawn`: a turn cancelled before this call must not start a
        // process at all. See `abortedBeforeStart` for why addEventListener alone was not enough.
        const alreadyAborted = abortedBeforeStart(o.signal)
        if (alreadyAborted) {
          reject(alreadyAborted)
          return
        }
        const max = o.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
        const child = spawn(cmd, args, {
          cwd: o.cwd,
          env: { ...base, ...(o.env ?? {}) },
          detached: opts.detached ?? true,
          windowsHide: true,
          stdio:
            o.loopbackFd !== undefined
              ? ['pipe', 'pipe', 'pipe', o.bridge ? 'pipe' : 'ignore', o.loopbackFd]
              : o.bridge
                ? ['pipe', 'pipe', 'pipe', 'pipe']
                : ['pipe', 'pipe', 'pipe'],
        })
        live.add(child)
        const closeBridge = o.bridge ? attachProcessBridge(child, o.bridge, () => killGroup(child)) : () => {}
        // First cause wins: `timedOut` means the deadline cut the command short before any cancel did.
        let timedOut = false
        let cancelled = false
        let sig: string | undefined
        let stoppedProcesses: number | undefined
        let cleanupError: unknown
        const output = createExecOutput(max)
        child.stdout?.on('data', output.stdout)
        child.stderr?.on('data', output.stderr)
        const timer = setTimeout(
          () => {
            if (cancelled) return
            timedOut = true
            o.onExit?.()
            killGroup(child)
          },
          o.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
        )
        const onAbort = () => {
          cancelled = true
          sig = 'SIGKILL'
          o.onExit?.()
          killGroup(child)
        }
        o.signal?.addEventListener('abort', onAbort, { once: true })
        let pipeDrainTimer: ReturnType<typeof setTimeout> | undefined
        child.once('exit', () => {
          clearTimeout(timer)
          live.delete(child)
          o.signal?.removeEventListener('abort', onAbort)
          pipeDrainTimer = setTimeout(() => {
            child.stdout?.destroy()
            child.stderr?.destroy()
            closeBridge()
          }, 1_500)

          o.onExit?.()
          if (opts.detached === false || child.pid === undefined) return
          try {
            stoppedProcesses = stopProcessGroup(child.pid)
          } catch (error) {
            cleanupError = error
            killGroup(child)
          }
        })
        child.on('error', (e) => {
          o.onExit?.()
          closeBridge()
          clearTimeout(timer)
          o.signal?.removeEventListener('abort', onAbort)
          live.delete(child)
          reject(e)
        })
        child.on('close', (code, signal) => {
          clearTimeout(pipeDrainTimer)
          closeBridge()
          clearTimeout(timer)
          o.signal?.removeEventListener('abort', onAbort)
          live.delete(child)
          // Narrowed to a string before the spread: `signal ?? sig` is `string | undefined`, and an
          // optional property may not be handed an explicit undefined under this repo's settings.
          const ended: string | undefined = signal ?? sig
          if (cleanupError) {
            reject(cleanupError)
            return
          }
          resolve({
            code: code ?? -1,
            ...output.result(),
            timedOut,
            ...(ended === undefined ? {} : { signal: ended }),
            ...(stoppedProcesses === undefined ? {} : { stoppedProcesses }),
          })
        })
        // A child that exits without draining stdin makes this write fail with EPIPE on the stream.
        // A stream error is not the child's `error` event, so unhandled it becomes an
        // uncaughtException - a daemon crash on any `head` or `grep -q`. Nothing is lost by
        // swallowing it: the child chose not to read, and its exit is reported by `close` as usual.
        child.stdin?.on('error', () => {})
        if (o.stdin !== undefined) child.stdin?.end(o.stdin)
        else child.stdin?.end()
      })
    },
    async killAll() {
      await Promise.all([...interactive].map((handle) => handle.close()))
      for (const c of live) killGroup(c)
      live.clear()
    },
  }
}

const unavailable = (why: string): Error =>
  Object.assign(new Error(`SANDBOX_UNAVAILABLE: ${why}`), { code: 'SANDBOX_UNAVAILABLE' })

/**
 * The spawn-side half of the sandbox contract. Every process a seam creates goes through this
 * wrapper, which independently - not trusting the request - canonicalizes the cwd against the
 * bound file policy, pins the request to the policy digest the host bound, and applies the
 * no-backend gate the seam declared. Before any policy is bound, or when the binding a request
 * carries does not match what is bound, the answer is deny: an assembly that has not finished
 * wiring the sandbox is not one processes get to start in.
 */
export function createPolicyOperation<T>(
  invoke: (
    argv: string[],
    opts: Parameters<ExecAdapter['run']>[1] & { pty?: NonNullable<SandboxProcessRequest['pty']> },
  ) => Promise<T>,
  gate: {
    /** The digest of the policy currently bound to the host FsOps, or null before binding. */
    policy?(): import('@agnes/core').FsPolicy
    boundDigest(): string | null
    /** The posture the sandbox seam declared; defaults to the closed one before it does. */
    state(): ExecGateState
    /** Canonicalizes a cwd against the live filesystem and applies the bound file policy; rejects E_FS_DENIED. */
    authorizeCwd(cwd: string): Promise<string>
  },
): (
  argv: string[],
  opts: Parameters<ExecAdapter['run']>[1] & { pty?: NonNullable<SandboxProcessRequest['pty']> },
) => Promise<T> {
  return async (argv, { windowsAcl: _callerPermit, ...opts }) => {
    const bound = gate.boundDigest()
    const request = opts.sandbox
    // Only the sandbox seam can attest that it compiled/wrapped this argv under the active
    // policy. A package calling its raw SeamAdapters.exec handle must not inherit permission just
    // because some other caller successfully initialized an L1 or degraded backend.
    if (request === undefined) throw unavailable('the request carries no sandbox binding')
    // A request that names a binding must name the live one: a stale seam holding a superseded
    // policy's digest, or a caller inventing one, is refused rather than debated.
    if (bound === null || request.policyDigest !== bound || request.backend !== gate.state().backend)
      throw unavailable('the request carries no valid sandbox binding')
    if (bound === null) throw unavailable('no sandbox policy is bound')
    const cwd = await gate.authorizeCwd(opts.cwd)
    const state = gate.state()
    if (state.backend === 'windows-acl') {
      const policy = gate.policy?.()
      if (!policy || !state.windowsAcl)
        throw unavailable('the Windows write restriction is not bound to this workspace')
      return invoke(argv, {
        ...opts,
        cwd,
        sandbox: await windowsAclBinding(request, state.windowsAcl, policy, bound),
      })
    }
    // Only 'none' means "there is no backend". A remote posture has one - it is simply not this
    // machine, so the preset's unconfined-execution allowance has nothing to say about it. A dead
    // connection surfaces as an error from the remote runner, never as a fallback to local exec.
    // An external provider is the confinement. A missing OS backend must not
    // hide that, and it must not be rewritten into a local unconfined spawn.
    const externalProvider = request.provider !== undefined && request.provider !== 'local'
    if (state.backend === 'none' && state.onUnavailable !== 'allow' && !externalProvider)
      throw unavailable('no sandbox backend is available and the preset does not allow unconfined execution')
    if (state.requiredFileIsolation && state.backend === 'none' && !externalProvider)
      throw unavailable('protected memory requires file isolation; unconfined execution is refused')
    const policy = gate.policy?.()
    if (!policy) return invoke(argv, { ...opts, cwd })
    const denied = Object.freeze(
      policy.rules
        .filter((rule) => rule.effect === 'deny' && (state.access !== 'full-access' || rule.hard))
        .map((rule) => rule.path),
    )
    const callPolicy: SandboxExecutionPolicy = Object.freeze({
      workspaceRoot: policy.workspaceRoot,
      digest: policy.digest,
      // OS runtimes need system libraries; secret/integrity denies still apply.
      fsRead: Object.freeze({ allow: Object.freeze(['/']), deny: denied }),
      fsWrite: Object.freeze({
        allow: Object.freeze(
          state.access === 'read-only'
            ? []
            : state.access === 'full-access'
              ? ['/']
              : policy.rules.filter((rule) => rule.effect === 'allow').map((rule) => rule.path),
        ),
        deny: denied,
      }),
      network: Object.freeze({
        mode:
          state.access === 'full-access' || policy.networkAllow.includes('*')
            ? 'allow'
            : policy.loopbackServe
              ? 'loopback-serve'
              : policy.networkAllow.length
                ? 'hosts'
                : 'deny',
        hosts: Object.freeze(policy.networkAllow.includes('*') ? [] : [...policy.networkAllow]),
      }),
      requiredEnforcement: Object.freeze(
        state.backend === 'l1' || state.requiredFileIsolation
          ? { level: 'full', scope: Object.freeze(['file', 'network', 'process'] as const) }
          : { level: 'none', scope: Object.freeze([]) },
      ),
    })
    return invoke(argv, { ...opts, cwd, sandbox: { ...request, policy: callPolicy } })
  }
}

export function createPolicyExec(
  inner: ExecAdapter,
  gate: Parameters<typeof createPolicyOperation>[1],
): ExecAdapter['run'] {
  return createPolicyOperation(inner.run.bind(inner), gate)
}
export function createPolicyOpenProcess(
  inner: ExecAdapter,
  gate: Parameters<typeof createPolicyOperation>[1],
): NonNullable<ExecAdapter['openProcess']> {
  return createPolicyOperation((argv, options) => {
    if (!inner.openProcess) throw unavailable('the selected backend cannot open interactive processes')
    return inner.openProcess(argv, options)
  }, gate)
}

/**
 * The raw spawner a sandbox factory may probe a backend with, and nothing else. It is revoked the
 * moment the factory returns, so a seam that saved the handle owns a refusal, not a backdoor
 * around the policy gate every other caller of exec goes through.
 */
export function createProbeExec(inner: ExecAdapter): {
  run: ExecAdapter['run']
  revoke(): void
} {
  let active = true
  return {
    run(argv, opts) {
      if (!active)
        return Promise.reject(
          new HostProbeRevoked('the probe exec is revoked: it lives only while the sandbox factory runs'),
        )
      return inner.run(argv, opts)
    },
    revoke() {
      active = false
    },
  }
}

class HostProbeRevoked extends Error {
  readonly code = 'E_SEAM_INIT'
}
