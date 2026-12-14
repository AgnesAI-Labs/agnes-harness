/**
 * Background task ids of a session: `t1`, `t2`, … in start order. Commands and child agents share
 * the one sequence, so an id names exactly one task whichever tool started it. Kept in memory for
 * the life of the process.
 */
type SessionTasks = { next: number; taskOfChild: Map<string, string>; childOfTask: Map<string, string> }

const bySession = new Map<string, SessionTasks>()

function tasksOf(sessionKey: string): SessionTasks {
  let tasks = bySession.get(sessionKey)
  if (!tasks) {
    tasks = { next: 1, taskOfChild: new Map(), childOfTask: new Map() }
    bySession.set(sessionKey, tasks)
  }
  return tasks
}

/** The next id of the session. Pass `childKey` when the task is a child agent; omit it for a command. */
export function allocateTaskId(sessionKey: string, childKey?: string): string {
  const tasks = tasksOf(sessionKey)
  const id = `t${tasks.next}`
  tasks.next += 1
  if (childKey !== undefined) {
    tasks.taskOfChild.set(childKey, id)
    tasks.childOfTask.set(id, childKey)
  }
  return id
}

/** The id of a child agent, allocating one for a child this process has not named yet. */
export function childTaskId(sessionKey: string, childKey: string): string {
  return bySession.get(sessionKey)?.taskOfChild.get(childKey) ?? allocateTaskId(sessionKey, childKey)
}

/** The child agent an id names; undefined for a command's id and for an id never handed out. */
export function taskChildKey(sessionKey: string, taskId: string): string | undefined {
  return bySession.get(sessionKey)?.childOfTask.get(taskId)
}

/** Every child agent the session has named, in start order. */
export function childTasks(sessionKey: string): readonly { taskId: string; childKey: string }[] {
  return [...(bySession.get(sessionKey)?.childOfTask ?? [])].map(([taskId, childKey]) => ({
    taskId,
    childKey,
  }))
}

/** True when the id was handed out in this session, to a command or to a child agent. */
export function isTaskId(sessionKey: string, taskId: string): boolean {
  const ordinal = /^t([1-9]\d*)$/.exec(taskId)?.[1]
  return ordinal !== undefined && Number(ordinal) < (bySession.get(sessionKey)?.next ?? 1)
}

export function forgetTaskIds(sessionKey?: string): void {
  if (sessionKey === undefined) bySession.clear()
  else bySession.delete(sessionKey)
}
