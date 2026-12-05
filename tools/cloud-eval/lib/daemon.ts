// A real AGH daemon (`agh daemon start`, the built distribution) in a home of its own, and SDK clients
// on its local socket: the production daemon path (supervisor endpoints, worker processes), not the
// embedded test endpoint.
import { execFileSync } from 'node:child_process'
// @agnes/sdk is not a dependency of the repository root: import its Node entry by path.
import { createClient, memoryJournal, type NodeClient } from '../../../packages/sdk/src/index.node.js'
import { aghSync } from './agh.js'

export type DaemonHandle = { socketPath: string; pid: number; home: string; key: string; cwd: string }

export function startDaemon(home: string, key: string, cwd: string): DaemonHandle {
  const started = aghSync(home, key, ['daemon', 'start'], cwd, 180_000)
  if (started.status !== 0) throw new Error(`daemon start failed: ${started.stderr.slice(-800)}`)
  const status = aghSync(home, key, ['daemon', 'status'], cwd)
  const parsed = JSON.parse(status.stdout) as {
    running: boolean
    owner?: { pid: number; socketPath: string }
  }
  if (!parsed.running || !parsed.owner) throw new Error(`daemon not running: ${status.stdout}`)
  return { socketPath: parsed.owner.socketPath, pid: parsed.owner.pid, home, key, cwd }
}

export function stopDaemon(d: DaemonHandle): void {
  aghSync(d.home, d.key, ['daemon', 'stop'], d.cwd, 60_000)
}

/** Every process below `pid` (workers and their children), from `ps`. */
export function descendants(pid: number): number[] {
  const table = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((pair) => pair.length === 2 && pair.every(Number.isFinite)) as [number, number][]
  const out: number[] = []
  const walk = (parent: number) => {
    for (const [child, ppid] of table)
      if (ppid === parent) {
        out.push(child)
        walk(child)
      }
  }
  walk(pid)
  return out
}

/** SIGKILL the daemon and everything it started: a crash, no shutdown hook runs. */
export function killDaemonHard(d: DaemonHandle): number[] {
  const victims = [d.pid, ...descendants(d.pid)]
  for (const pid of victims) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  return victims
}

export async function connect(d: DaemonHandle, clientId: string): Promise<NodeClient> {
  const client = createClient({
    transport: { kind: 'unix', path: d.socketPath },
    auth: { kind: 'local' },
    journal: memoryJournal(clientId),
  })
  return client
}
