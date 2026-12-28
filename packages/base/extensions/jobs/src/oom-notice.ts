import type { ContainerMemory } from './container-memory.js'

/**
 * When the kernel kills a process at the
 * container's memory limit, nothing in the command's output has to say so: the killed process may
 * be a child whose parent keeps waiting, or a background job whose wrapper still exits 0. The model
 * then waits out the call or reruns the same thing. This states the kill as a fact, once per kill,
 * and lets a wait end shortly after one instead of running to its timeout.
 *
 * Facts only: how many processes, when, the limit, and that `free` shows the host. Nothing is
 * killed or retried here, and no process is named: the cgroup files do not say which one it was.
 */
export type OomWatch = Readonly<{
  /** Resolves a grace period after the kill count first rose during this watch. */
  hit: Promise<void>
  fired(): boolean
  /** When the rise was first seen, to within one poll. */
  seenAt(): number | undefined
  stop(): void
}>

/** One session's view of the kills: every session is told of each one by itself. */
export type OomSession = Readonly<{
  /**
   * One line for the kills not yet reported, which are then reported; undefined when there are
   * none. With `during`, the line gives the time into that foreground command; without it, how
   * recent the kills are and the running total, which keeps two successive lines different.
   */
  take(during?: Readonly<{ startedAt: number; seenAt?: number | undefined }>): string | undefined
  /** Leaves the kills up to now out: this session has run nothing that they could have hit. */
  pass(): void
  watch(): OomWatch
}>

export type OomNotice = Readonly<{
  of(session: string): OomSession
  forget(session: string): void
}>

/** How often a wait reads the kill count, and how long a command gets to end by itself after a kill. */
export const OOM_POLL_MS = 1000
export const OOM_GRACE_MS = 5000

const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`
const processes = (n: number) => `${n} process${n === 1 ? '' : 'es'}`
const cpuCount = (n: number) =>
  Number.isInteger(n) ? `${n} CPU${n === 1 ? '' : 's'}` : `${n.toFixed(1)} CPUs`
const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000))

export function createOomNotice(
  memory: ContainerMemory,
  opts: Readonly<{ pollMs?: number; graceMs?: number; now?: () => number }> = {},
): OomNotice {
  const now = opts.now ?? Date.now
  const pollMs = opts.pollMs ?? OOM_POLL_MS
  const graceMs = opts.graceMs ?? OOM_GRACE_MS
  // Kills from before this was created are nobody's here.
  const created = { baseline: memory.oomKills(), checkedAt: now() }
  const sessions = new Map<string, { baseline: number; reported: number; checkedAt: number }>()
  const stateOf = (session: string) => {
    const state = sessions.get(session) ?? { ...created, reported: created.baseline }
    sessions.set(session, state)
    return state
  }
  const limit = `The container's memory limit is ${gb(memory.limitBytes)} (cgroup); free and /proc/meminfo show the host's memory instead.`
  const of = (session: string): OomSession => ({
    take(during) {
      const state = stateOf(session)
      const count = memory.oomKills()
      const at = now()
      const fresh = count - state.reported
      const since = state.checkedAt
      state.checkedAt = at
      if (fresh <= 0) return undefined
      state.reported = count
      const when = during
        ? `${seconds((during.seenAt ?? at) - during.startedAt)}s after this command started`
        : `within the last ${Math.max(1, Math.ceil((at - since) / 1000))}s (${count - state.baseline} so far)`
      return `[container memory limit reached: the kernel killed ${processes(fresh)} in this container ${when}. ${limit}]`
    },
    pass() {
      const count = memory.oomKills()
      sessions.set(session, { baseline: count, reported: count, checkedAt: now() })
    },
    watch() {
      const from = memory.oomKills()
      let seen: number | undefined
      let fired = false
      let grace: ReturnType<typeof setTimeout> | undefined
      let resolve!: () => void
      const hit = new Promise<void>((done) => {
        resolve = done
      })
      const poll = setInterval(() => {
        if (memory.oomKills() <= from) return
        clearInterval(poll)
        seen = Date.now()
        grace = setTimeout(() => {
          fired = true
          resolve()
        }, graceMs)
        grace.unref?.()
      }, pollMs)
      poll.unref?.()
      return {
        hit,
        fired: () => fired,
        seenAt: () => seen,
        stop() {
          clearInterval(poll)
          if (grace) clearTimeout(grace)
        },
      }
    },
  })
  return { of, forget: (session) => void sessions.delete(session) }
}

/**
 * One line with the limits that apply,
 * beside the host figures the usual tools print inside a container.
 */
export function containerLimitsLine(
  memory: Pick<ContainerMemory, 'limitBytes' | 'cpus'>,
  host: Readonly<{ memoryBytes: number; cpus: number }>,
): string {
  return memory.cpus === undefined
    ? `Container limits (cgroup): memory ${gb(memory.limitBytes)}. free reports the host (${gb(host.memoryBytes)}), not this limit.`
    : `Container limits (cgroup): memory ${gb(memory.limitBytes)}, ${cpuCount(memory.cpus)}. free and nproc report the host (${gb(host.memoryBytes)}, ${cpuCount(host.cpus)}), not these limits.`
}

type SessionScoped = Readonly<{ session: Readonly<{ key: string; lane: string }> }>
export const oomKey = ({ session }: SessionScoped): string => `${session.key}\0${session.lane}`

/**
 * The notice a call may use. The limit it reads is this machine's, so it applies only to calls whose
 * commands run here: through the Host's process port. A remote workspace has none, and its commands
 * run under another machine's limit.
 */
export const oomFor = (
  jobs: { oom?: OomNotice | undefined },
  ctx: SessionScoped & { sandbox?: { openProcess?: unknown } },
): OomSession | undefined => (ctx.sandbox?.openProcess ? jobs.oom?.of(oomKey(ctx)) : undefined)

/**
 * A result with the given lines after it, as one more text block the output guards never see. A
 * tool result's blocks reach the model joined end to end, so the block begins with a line break.
 */
export function withOomLines<T extends { content: ReadonlyArray<unknown> }>(
  result: T,
  lines: ReadonlyArray<string | undefined>,
): T {
  const text = lines.filter((line): line is string => !!line).join('\n')
  return text
    ? { ...result, content: [...result.content, { type: 'text' as const, text: `\n${text}` }] }
    : result
}
