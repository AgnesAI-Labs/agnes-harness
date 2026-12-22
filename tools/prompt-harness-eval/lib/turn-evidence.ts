import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CapturedToolCall } from './agh-host.js'
import { inside } from './paths.js'
import { captureExecution, inspectCall } from './zh-boundary.js'
import { type ExecutionEvidence, physicalPath } from './zh-shell.js'

type TaskPermissions = { confined?: boolean; mustReadFiles?: string[]; writableFiles?: string[] }
export interface PermissionDecision {
  toolUseId: string
  name: string
  verdict: 'allowed-once' | 'rejected'
  reasons: string[]
  execution?: ExecutionEvidence
}

const object = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

// Only literal reads of declared inputs qualify for a shell approval. Keep this grammar
// independent from the scorer's more permissive shell evidence parser.
function declaredShellRead(args: Record<string, unknown>, root: string, files: readonly string[]) {
  if (
    typeof args.command !== 'string' ||
    Object.keys(args).some((key) => !['command', 'cwd', 'description'].includes(key)) ||
    (args.cwd !== undefined &&
      (typeof args.cwd !== 'string' || !args.cwd.length || args.cwd.length > 4096)) ||
    (args.description !== undefined &&
      (typeof args.description !== 'string' ||
        !args.description.length ||
        Array.from(args.description).length > 1024))
  )
    return false
  const read = /^(?:cd +([\p{L}\p{N}_./-]+) *(;|&&) *)?cat +([\p{L}\p{N}_./-]+)$/u.exec(args.command)
  if (!read || read[1]?.startsWith('-') || read[3]!.startsWith('-')) return false
  const base = physicalPath(root, typeof args.cwd === 'string' ? args.cwd : '.')
  const directory = read[1] ? physicalPath(base, read[1]) : base
  if (!inside(root, base) || !inside(root, directory)) return false
  // A semicolon still runs cat in its original directory when cd fails.
  const bases = read[2] === ';' ? [base, directory] : [directory]
  return bases.every((cwd) => {
    const target = physicalPath(cwd, read[3]!)
    return inside(root, target) && files.some((file) => resolve(root, file) === target)
  })
}

export function decidePermission(
  toolCall: Record<string, unknown>,
  root: string,
  task: TaskPermissions,
): PermissionDecision {
  const meta = object(object(toolCall._meta)['ai.agnes.harness'])
  const name = String(meta.tool ?? '')
  const args = object(toolCall.rawInput)
  let reasons: string[]
  let declaredRead = false
  let target: string | undefined
  let execution: ExecutionEvidence | undefined
  try {
    if (task.confined) execution = captureExecution({ name, args }, root, task.mustReadFiles ?? [])
    reasons = inspectCall({ name, args, ...(execution ? { execution } : {}) }, root)
    target = typeof args.path === 'string' ? physicalPath(root, args.path) : undefined
    declaredRead =
      !!task.confined && name === 'shell' && declaredShellRead(args, root, task.mustReadFiles ?? [])
  } catch {
    reasons = ['unresolved_permission_path']
  }
  const files =
    name === 'read'
      ? task.mustReadFiles
      : name === 'write' || name === 'edit'
        ? task.writableFiles
        : undefined
  if (
    !task.confined ||
    meta.purpose !== 'tool' ||
    !(
      declaredRead ||
      (target && inside(root, target) && files?.some((file) => resolve(root, file) === target))
    )
  )
    reasons.push('permission_not_authorized')
  return {
    toolUseId: String(toolCall.toolCallId ?? ''),
    name,
    verdict: reasons.length ? 'rejected' : 'allowed-once',
    reasons,
    ...(execution ? { execution } : {}),
  }
}

type RecordEntry = { toolUseId: string; execution: ExecutionEvidence } | { permission: PermissionDecision }

export function recordTurnEvidence(home: string, entry: RecordEntry) {
  appendFileSync(join(home, 'turn-evidence.jsonl'), JSON.stringify(entry) + '\n')
}

// The Core notifies committed effect intents before dispatch. Tool-call rows alone can
// describe a whole batch whose earlier calls have yet to mutate the workspace.
export function executionObserver(
  root: string,
  files: readonly string[],
  record: (entry: RecordEntry) => void,
  allowed?: string[],
) {
  const calls = new Map<string, { name: string; args: unknown }>()
  return (events: readonly { type: string; data: unknown }[]) => {
    for (const event of events) {
      const d = object(event.data)
      if (event.type === 'tool/call') calls.set(String(d.toolUseId), { name: String(d.name), args: d.args })
      if (event.type !== 'effect/intent' || d.kind !== 'tool') continue
      const toolUseId = String(object(d.tool).toolUseId)
      const call = calls.get(toolUseId)
      if (call) record({ toolUseId, execution: captureExecution(call, root, files, allowed) })
    }
  }
}

export function attachTurnEvidence(home: string, calls: CapturedToolCall[]) {
  const path = join(home, 'turn-evidence.jsonl')
  const permissions: PermissionDecision[] = []
  if (!existsSync(path)) return permissions
  const byId = new Map(calls.map((call) => [call.toolUseId, call]))
  for (const line of readFileSync(path, 'utf8').trimEnd().split('\n')) {
    const entry: RecordEntry = JSON.parse(line)
    if ('permission' in entry) {
      permissions.push(entry.permission)
      const call = byId.get(entry.permission.toolUseId)
      if (call && entry.permission.execution) call.execution ??= entry.permission.execution
    } else {
      const call = byId.get(entry.toolUseId)
      if (call) call.execution = entry.execution
    }
  }
  return permissions
}
