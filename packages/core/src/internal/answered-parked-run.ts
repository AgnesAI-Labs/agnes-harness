import { answeredParkedScope } from '../step/answered-parked-run.js'
import type { SessionImpl } from '../step/session.js'

export { runAnsweredParkedCall } from '../step/session.js'

export function isAnsweredParkedRun(session: SessionImpl): boolean {
  return answeredParkedScope(session) !== undefined
}
