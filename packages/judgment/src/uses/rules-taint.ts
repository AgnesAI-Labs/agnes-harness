import { createHash } from 'node:crypto'
import { type PluginProjectionDef, redactionEdits } from '@agnes/extension-api'
import { object } from '../questions.js'
import { redactedRanges } from './redacted-range.js'

export const RULES = 'rules.reminders'
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
type Lane = {
  turn: number
  tainted: boolean
  pending: string[]
  evidence: { identity: string; excerpt: string }[]
}
export type RulesState = { sessionHash: string; lanes: Record<string, Lane> }

export function createRulesProjection(): PluginProjectionDef<RulesState> {
  return {
    name: RULES,
    stateVersion: 3,
    maxStateBytes: 150000,
    inputEventTypes: ['session/start', 'turn/start', 'turn/end', 'tool/result', 'x/core/tool-reminder'],
    stateSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionHash', 'lanes'],
      properties: { sessionHash: { type: 'string' }, lanes: { type: 'object' } },
    },
    init: () => ({ sessionHash: '', lanes: {} }),
    apply(state, event) {
      const data = event.data
      if (!object(data)) return state
      const system = event.trust === 'trusted' && event.origin === 'system'
      if (event.type === 'session/start' && system && typeof data.key === 'string')
        return state.sessionHash === digest(data.key) ? state : { sessionHash: digest(data.key), lanes: {} }
      const key = digest(event.lane ?? 'main')
      if (system && (event.type === 'turn/end' || event.type === 'turn/start')) {
        if (
          event.type === 'turn/end' &&
          (!state.lanes[key] || (typeof data.turn === 'number' && state.lanes[key].turn !== data.turn))
        )
          return state
        if (
          event.type === 'turn/start' &&
          (typeof data.turn !== 'number' || state.lanes[key]?.turn === data.turn)
        )
          return state
        const lanes = { ...state.lanes }
        delete lanes[key]
        if (event.type === 'turn/start' && typeof data.turn === 'number') {
          const oldest = Object.keys(lanes)[0]
          // An evicted active lane is unknown to the gate and therefore denied.
          if (oldest && Object.keys(lanes).length >= 8) delete lanes[oldest]
          lanes[key] = { turn: data.turn, tainted: false, pending: [], evidence: [] }
        }
        return { ...state, lanes }
      }
      const lane = state.lanes[key]
      if (!lane || !state.sessionHash || typeof data.toolUseId !== 'string') return state
      const callKey = digest(data.toolUseId)
      const alerted = event.type === 'x/core/tool-reminder' && system
      if (alerted) {
        if (lane.pending.includes(callKey)) return state
        return {
          ...state,
          lanes: {
            ...state.lanes,
            [key]: { ...lane, tainted: true, pending: [...lane.pending.slice(-15), callKey] },
          },
        }
      }
      if (event.type !== 'tool/result' || (event.trust !== 'untrusted' && !lane.pending.includes(callKey)))
        return state
      const raw = Array.isArray(data.content)
        ? data.content
            .flatMap((b) => (object(b) && b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
            .join('\n')
        : ''
      const edits = redactionEdits(raw)
      const hash = createHash('sha256')
      let pos = 0
      for (const e of edits) {
        hash.update(raw.slice(pos, e.from)).update(e.replacement)
        pos = e.to
      }
      const identity = digest(
        JSON.stringify([
          event.actor,
          state.sessionHash,
          key,
          lane.turn,
          data.toolUseId,
          hash.update(raw.slice(pos)).digest('hex'),
        ]),
      )
      if (lane.evidence.some((e) => e.identity === identity)) return state
      const read = redactedRanges(raw, edits)
      let limit = 512
      let excerpt = read(raw.length - limit, raw.length, limit)
      // Bound serialized bytes, including escapes. Eight lanes of sixteen 900-byte
      // excerpts, digests and pending IDs fit below the 150 kB projection grant.
      while (Buffer.byteLength(JSON.stringify(excerpt)) > 900) {
        limit = Math.floor(limit / 2)
        excerpt = read(raw.length - limit, raw.length, limit)
      }
      const evidence = [...lane.evidence.slice(-15), { identity, excerpt }]
      return {
        ...state,
        lanes: {
          ...state.lanes,
          [key]: {
            ...lane,
            tainted: true,
            pending: lane.pending.filter((id) => id !== callKey),
            evidence,
          },
        },
      }
    },
  }
}
