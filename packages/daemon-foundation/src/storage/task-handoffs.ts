import type { JsonValue } from '@agnes/protocol'
import type { TableHandle } from './table.js'

export type HandoffStartProof = Readonly<{
  profile: string
  rowId: string
  bindingDigest: string
  packageId: string
  integrity: string
  extension: string
  service: string
  backendRows: readonly string[]
}>

export type TaskHandoff<Request> = Readonly<{
  key: string
  sessionId: string
  taskRef: string
  workspaceId: string
  cwd: string
  agentDigest: string
  title: string
  input: Record<string, JsonValue>
  proof: HandoffStartProof
  request: Request
}> &
  (
    | { phase: 'reserved' | 'dispatching' | 'unknown' }
    | { phase: 'queued' | 'completed'; wakeId: string }
    | { phase: 'refused'; code: string; wakeId?: string }
  )

export class TaskHandoffs<Request> {
  constructor(private readonly table: TableHandle) {
    table.exec(`CREATE TABLE IF NOT EXISTS task_handoffs (
      task_key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, value TEXT NOT NULL
    )`)
    table.exec(`CREATE TABLE IF NOT EXISTS task_handoff_operations (
      operation_key TEXT PRIMARY KEY, task_key TEXT NOT NULL, locale TEXT NOT NULL
    )`)
  }

  private row(where: 'task_key' | 'session_id', value: string): TaskHandoff<Request> | undefined {
    const row = this.table.get<{ value: string }>(`SELECT value FROM task_handoffs WHERE ${where} = ?`, [
      value,
    ])
    return row ? (JSON.parse(row.value) as TaskHandoff<Request>) : undefined
  }

  session(sessionId: string): TaskHandoff<Request> | undefined {
    return this.row('session_id', sessionId)
  }

  task(key: string): TaskHandoff<Request> | undefined {
    return this.row('task_key', key)
  }

  operation(key: string): { task: TaskHandoff<Request>; locale: string } | undefined {
    const row = this.table.get<{ task_key: string; locale: string }>(
      'SELECT task_key, locale FROM task_handoff_operations WHERE operation_key = ?',
      [key],
    )
    if (!row) return undefined
    const task = this.task(row.task_key)
    if (!task) throw new Error('Task handoff operation has no task')
    return { task, locale: row.locale }
  }

  bind(operation: string, locale: string, task: TaskHandoff<Request>): void {
    this.table.transaction(() => {
      this.table.exec('INSERT INTO task_handoffs VALUES (?, ?, ?) ON CONFLICT(task_key) DO NOTHING', [
        task.key,
        task.sessionId,
        JSON.stringify(task),
      ])
      this.table.exec('INSERT INTO task_handoff_operations VALUES (?, ?, ?)', [operation, task.key, locale])
    })
  }

  save(task: TaskHandoff<Request>): void {
    this.table.exec('UPDATE task_handoffs SET value = ? WHERE task_key = ?', [JSON.stringify(task), task.key])
  }
}
