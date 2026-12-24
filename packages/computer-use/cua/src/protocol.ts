import type { Static } from '@sinclair/typebox'
import { Check, Clean, Default } from '@sinclair/typebox/value'
import * as P from './tool/protocol.js'

export * from './tool/actions.js'
export * from './tool/protocol.js'
export type * from './tool/types.js'

type ResultSchema = (typeof P)[Extract<keyof typeof P, `${string}Result` | 'ApplicationIcon'>]

// Requests and the action schema are strict. Other DSH result objects discard
// unrecognized fields. Normalize a copy so that host evidence remains intact.
export function parseResult<S extends ResultSchema>(schema: S, input: unknown): Static<S> {
  let data = structuredClone(input)
  if (schema === P.CapabilitiesResult) data = Default(schema, data)
  if (schema === P.NativeAppsResult && Array.isArray(data)) {
    for (const row of data) {
      if (row && typeof row === 'object' && 'pid' in row && row.isRunning === undefined) row.isRunning = true
    }
  }
  if (schema !== P.ActionSchemaResult) data = Clean(schema, data)
  if (!Check(schema, data)) throw new Error('INVALID_RESULT')
  return data
}
