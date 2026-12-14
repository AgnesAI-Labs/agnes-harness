import { randomUUID } from 'node:crypto'
import { driverCleanup } from './dispatch-authorization.js'
import type { ComputerUseDriverConnection } from './fake/session-runtime.js'

const AGENT_CURSOR_TOOLS = Object.freeze([
  'start_session',
  'set_agent_cursor_enabled',
  'end_session',
] as const)

export async function startAgentCursorSession(
  connection: ComputerUseDriverConnection,
  signal: AbortSignal,
): Promise<string> {
  for (const tool of AGENT_CURSOR_TOOLS)
    if (!connection.catalog.has(tool))
      throw new Error(`Computer Use driver catalog lacks required agent cursor tool ${tool}`)
  const session = `agnes-${randomUUID()}`
  let started = false
  try {
    const opened = await connection.call(
      'start_session',
      {
        session,
        capture_scope: 'window',
        cursor_theme: { theme_id: 'cua.default', reduced_motion: 'auto' },
      },
      { timeoutMs: 10_000, signal },
    )
    if (opened.isError) throw new Error('Computer Use driver rejected the agent cursor session')
    started = true
    const enabled = await connection.call(
      'set_agent_cursor_enabled',
      { session, enabled: true },
      { timeoutMs: 10_000, signal },
    )
    if (enabled.isError) throw new Error('Computer Use driver rejected the agent cursor overlay')
    return session
  } catch (error) {
    if (started) {
      const cleanupSignal = new AbortController().signal
      await driverCleanup(() =>
        connection.call('end_session', { session }, { timeoutMs: 5_000, signal: cleanupSignal }),
      ).catch(() => undefined)
    }
    throw error
  }
}

export async function endAgentCursorSession(
  connection: ComputerUseDriverConnection,
  session: string,
): Promise<void> {
  const signal = new AbortController().signal
  const ended = await driverCleanup(() =>
    connection.call('end_session', { session }, { timeoutMs: 5_000, signal }),
  )
  if (ended.isError) throw new Error('Computer Use driver rejected agent cursor cleanup')
}
