import { createHash, randomUUID } from 'node:crypto'
import type { AvailableSessionModel, CompanionModels } from '@agnes/extension-api'
import type { modelRuntime } from '@agnes/host-providers/assemble/model-runtime'
import { type RouteDecl, validateAgainst } from '@agnes/protocol'
import { RequestBody } from '@agnes/protocol/gen/model'
import { abortable } from '../sessions/session-side-call.js'

type Runtime = ReturnType<typeof modelRuntime>
type Catalog = () => readonly AvailableSessionModel[]
type Snapshot = { runtime: Runtime; catalog: Catalog; lifetime: AbortController }
const unavailable = () => new Error('companion-model-unavailable')

function prepareRequest(input: Parameters<CompanionModels['infer']>[0], snapshot: Snapshot): RequestBody {
  const { route, model, thinking, system, messages, tools, ...extra } = structuredClone(input)
  const entry = snapshot.catalog().find((m) => m.route === route && m.id === model)
  if (!entry || Object.keys(extra).length) throw unavailable()
  const level = thinking === '' ? entry.defaultThinking : entry.thinkingLevels.find((v) => v === thinking)
  if (thinking !== '' && !level) throw unavailable()
  const request = {
    route,
    model,
    system,
    messages,
    tools,
    ...(level ? { sampling: { thinking: level } } : {}),
  }
  const wire: RequestBody = {
    ...request,
    kind: 'inference',
    slot: 'primary',
    sessionKey: `companion:${randomUUID()}`,
    contractId: snapshot.runtime.contractForModel({ route, model }).contract_id,
    derivedHash: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
  }
  if (!validateAgainst(RequestBody, wire).ok) throw unavailable()
  return wire
}

/** A companion has no session to pin an old account. Retire its requests whenever the profile changes. */
export function companionModelHost() {
  let active: Snapshot
  return {
    publish(runtime: Runtime, catalog: Catalog, routes: readonly RouteDecl[] = []) {
      const previous = active
      const configured = new Set(routes.map(({ route }) => route))
      active = {
        runtime,
        lifetime: new AbortController(),
        catalog: () =>
          catalog().filter(
            ({ route, authType, input }) =>
              configured.has(route) && authType && input.includes('text') && input.includes('image'),
          ),
      }
      previous?.lifetime.abort()
    },
    grant(lifetime: AbortSignal, assertLive: (verifyRelease: boolean) => void): CompanionModels {
      return Object.freeze<CompanionModels>({
        catalog() {
          try {
            assertLive(true)
            return Object.freeze(
              active
                .catalog()
                .map(({ route, id, name, thinkingLevels }) =>
                  Object.freeze({ route, id, name, thinkingLevels }),
                ),
            )
          } catch {
            throw unavailable()
          }
        },
        async *infer(input, caller) {
          try {
            const snapshot = active
            const signal = AbortSignal.any([lifetime, caller, snapshot.lifetime.signal])
            const check = () => {
              signal.throwIfAborted()
              assertLive(true)
            }
            check()
            const { runtime } = snapshot
            const { iterator, toolNames } = await runtime.run(async () => {
              const wire = prepareRequest(input, snapshot)
              const toolNames = wire.tools.map((tool) => tool.name)
              const stream = runtime.provider.infer(wire, {
                signal,
                toolNames,
                retry: false,
                beforePhysicalSend: async () => check,
              })
              return { iterator: stream[Symbol.asyncIterator](), toolNames }
            })
            try {
              while (true) {
                const next = await abortable(iterator.next(), signal, unavailable)
                signal.throwIfAborted()
                assertLive(false)
                if (next.done) throw unavailable()
                const event = next.value
                if (event.type === 'error' || event.type === 'deviation') throw unavailable()
                if (event.type === 'done') {
                  if (event.reason !== 'stop' && event.reason !== 'toolUse') throw unavailable()
                  return
                }
                if (event.type === 'text_delta') yield { type: 'text_delta', delta: event.delta }
                if (event.type === 'toolcall_end') {
                  const { name, args, toolUseId, ordinal } = event.call
                  if (!toolNames.includes(name)) throw unavailable()
                  yield { type: 'toolcall_end', call: { name, args, toolUseId, ordinal } }
                }
              }
            } finally {
              void iterator.return?.().catch(() => undefined)
            }
          } catch {
            throw unavailable()
          }
        },
      })
    },
  }
}
