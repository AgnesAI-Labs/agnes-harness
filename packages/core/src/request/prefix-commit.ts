import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import type { EventInput } from '@agnes/core-common/types'
import type { SessionImpl } from '../step/session.js'
import { assemblyObservation } from './assembly-snapshot.js'
import type { DeriveOutput, RequestHeaderData } from './derive.js'

type Prior = { epoch: number; auth: string; schema: string }
const observed = new WeakMap<object, Map<string, Prior>>()

/** Install before reading the preparation cut, so a later queued header cannot escape observation. */
export function watchPrefix(s: SessionImpl) {
  if (observed.has(s.envelopeCache)) return
  const lanes = new Map<string, Prior>()
  observed.set(s.envelopeCache, lanes)
  s.d.log.observeCommitted(['request/header', 'x/core/context-breakdown'], (rows) => {
    for (const [index, header] of rows.entries()) {
      const note = rows[index - 1]
      if (
        header.type !== 'request/header' ||
        header.origin !== 'system' ||
        header.trust !== 'trusted' ||
        note?.type !== 'x/core/context-breakdown' ||
        note.seq !== header.seq - 1 ||
        note.origin !== 'system' ||
        note.trust !== 'trusted'
      )
        continue
      const data = header.data as RequestHeaderData
      const diagnostics = (note.data as ContextBreakdownDiag).diagnostics
      const slot =
        diagnostics?.find((d) => d.decision === 'request-slot' && d.requestHash === data.derived_hash)
          ?.reason ?? 'primary'
      const auth = diagnostics?.find(
        (d) => d.decision === 'auth-epoch' && d.requestHash === data.derived_hash,
      )
      if (auth && auth.prefixEpoch !== null)
        lanes.set(JSON.stringify([header.lane ?? 'main', slot]), {
          epoch: auth.prefixEpoch,
          auth: auth.reason,
          schema: data.tool_schema_hash,
        })
    }
  })
}

export function committedRequestRows(s: SessionImpl, out: DeriveOutput, rows: EventInput[]) {
  const assembly = assemblyObservation(out)
  const previous = observed.get(s.envelopeCache)?.get(JSON.stringify([s.lane, out.request.model.slot]))
  if (!assembly || !previous) return rows
  const { prefix } = assembly.plan
  const schemaChanged = prefix.offeredSchemaHash !== previous.schema
  const epoch = previous.epoch + Number(schemaChanged || prefix.authEpoch !== previous.auth)
  assembly.plan = { ...assembly.plan, prefix: { ...prefix, schemaEpoch: epoch } }
  return rows.map((row) => {
    if (row.type !== 'x/core/context-breakdown') return row
    const data = row.data as ContextBreakdownDiag
    return {
      ...row,
      data: {
        ...data,
        diagnostics: data.diagnostics?.map((d) => ({
          ...d,
          prefixEpoch: epoch,
          reason: d.decision === 'schema-epoch' ? (schemaChanged ? 'schema-change' : 'stable') : d.reason,
        })),
      },
    }
  }) as EventInput[]
}
