import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import type { SandboxProcess, ToolContext } from '@agnes/extension-api'
import { deliveryMode } from '../../tools-core/src/delivery-mode.js'

type Entry = { pid: number; parent: number; group: number; born: string }
function processes() {
  const table = new Map<number, Entry>()
  try {
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue
      try {
        const raw = readFileSync('/proc/' + id + '/stat', 'utf8')
        const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
        if (fields[0] === 'Z' || fields[0] === 'X' || !fields[19]) continue
        table.set(+id, { pid: +id, parent: Number(fields[1]), group: Number(fields[2]), born: fields[19] })
      } catch {
        /* A process can disappear during enumeration. */
      }
    }
  } catch {
    try {
      const ps = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,stat='], {
        encoding: 'utf8',
        timeout: 750,
        maxBuffer: 4 * 1024 * 1024,
      })
      for (const line of ps.split('\n')) {
        const row = line.trim().split(/\s+/)
        if (row.length !== 9 || /^[ZX]/.test(row[8]!)) continue
        const pid = Number(row[0])
        table.set(pid, {
          pid,
          parent: Number(row[1]),
          group: Number(row[2]),
          born: row.slice(3, 8).join(' '),
        })
      }
    } catch {
      /* An unreadable table never authorizes a guessed PID. */
    }
  }
  return table
}

function nested(table: Map<number, Entry>, leader: number) {
  const root = table.get(leader)
  if (!root || root.parent !== process.pid || root.group !== leader) return []
  const children = new Map<number, Entry[]>()
  for (const row of table.values()) {
    const group = children.get(row.parent) ?? []
    group.push(row)
    children.set(row.parent, group)
  }
  const queue = [leader],
    seen = new Set(queue),
    out: Entry[] = []
  for (const pid of queue)
    for (const row of children.get(pid) ?? []) {
      if (seen.has(row.pid) || row.pid <= 1 || row.pid === process.pid) continue
      seen.add(row.pid)
      queue.push(row.pid)
      if (row.group > 1 && row.group !== leader) out.push(row)
    }
  return out.reverse()
}

// Only an explicit close of this sandbox's live, detached leader can start the walk.
// Other groups are not owned as a whole. Signal only proven descendants, never a guessed PGID.
export async function stopNestedJobs(ctx: Pick<ToolContext, 'session'>, handle: SandboxProcess) {
  const live = Reflect.get(handle, Symbol.for('agnes.jobs.liveLocalLeader.v1'))
  const root = deliveryMode(ctx) && typeof live === 'function' ? live() : undefined
  if (!Number.isSafeInteger(root) || root <= 1 || root !== handle.pid) return handle.close()
  const targets = nested(processes(), root)
  if (!targets.length || live() !== root) return handle.close()
  let failure: unknown
  const send = (signal: 'SIGTERM' | 'SIGKILL') => {
    const current = processes()
    for (const prior of targets) {
      const row = current.get(prior.pid)
      if (!row || row.born !== prior.born || row.group !== prior.group) continue
      try {
        process.kill(row.pid, signal)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= e
      }
    }
  }
  send('SIGTERM')
  // Stop the original group immediately so the leader cannot spawn more jobs during the grace period.
  await Promise.all([handle.close(), delay(120).then(() => send('SIGKILL'))])
  if (failure) throw failure
}
