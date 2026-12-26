import {
  META_KEY,
  rpcError,
  type SessionWorkspaceEntry,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  type SessionWorkspaceListResult,
} from '@agnes/protocol'
import { createClient, memoryJournal, type Session } from '@agnes/sdk'
import { createCatalogTranslator, renderRegion, unmountRegion } from '@agnes/web-ui'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach } from 'vitest'
import { FilesPanel } from '../src/workbench/files-panel.js'
import { workbenchLocaleCatalog } from '../src/workbench/locales.js'
import { act } from './workbench-act.js'

export const batchMethod = '_agnes/v1/session.workspace.listBatch'
export const listMethod = '_agnes/v1/session.workspace.list'
const cancelMethod = '_agnes/v1/session.read.cancel'
export type Item = SessionWorkspaceListBatchParams['items'][number]
type ListingCall = { method: string; items: Item[] }
type Offer = { batch?: boolean; listCancellation?: boolean; onAttach?: boolean }

const t = createCatalogTranslator(workbenchLocaleCatalog, 'en')
export const refresh = '[aria-label="Refresh workspace files"]'
export const row = (path: string) => `[data-testid="workspace-file"][data-path="${path}"]`

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

export function directory(name: string): SessionWorkspaceEntry {
  return { name, kind: 'directory' }
}

export function listing(path: string, entries: SessionWorkspaceEntry[] = []): SessionWorkspaceListResult {
  return {
    path,
    entries,
    truncated: false,
    gitStatus: 'available',
    revision: 'directory',
    observedAt: '2026-12-23T00:00:00Z',
  }
}

export function response(
  items: readonly Item[],
  lists: (path: string) => SessionWorkspaceListResult,
): SessionWorkspaceListBatchResult {
  return { items: items.map(({ path }, index) => ({ index, result: lists(path) })) }
}

export function createDirectoryBatchFixture() {
  let host: HTMLDivElement
  const clients: ReturnType<typeof createClient>[] = []

  beforeEach(() => {
    localStorage.clear()
    host = document.createElement('div')
    host.id = 'files-header'
    document.body.append(host)
  })

  afterEach(async () => {
    await unmount()
    host.remove()
    for (const client of clients.splice(0)) await client.close()
  })

  async function endpoint(opening: Offer = { batch: true, listCancellation: true }) {
    let offer = opening
    const calls: ListingCall[] = []
    const attaches: { sessionId: string; workspaceReadOnAttach?: true }[] = []
    const cancellations: { sessionId: string; requestId: string }[] = []
    let lists = (path: string) =>
      path === ''
        ? listing('', [directory('src'), directory('docs')])
        : listing(path, [{ name: 'visible.ts', kind: 'file' }])
    let answerList = async (path: string) => lists(path)
    let answerBatch: (items: Item[]) => Promise<unknown> = async (items) => response(items, lists)
    const initialize = () => ({
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          [META_KEY]: {
            workspaceListBatch: offer.batch,
            ...(offer.onAttach && { workspaceReadOnAttach: true }),
            sessionReadCancellation: offer.listCancellation ? ['session.workspace.list'] : [],
          },
        },
      },
    })
    let disconnected = deferred<void>()
    let peak = 0
    const active = new Set<Item>()
    const wireOrder: string[] = []
    async function read(method: string, items: Item[], reply: () => Promise<unknown>) {
      calls.push({ method, items })
      for (const item of items) {
        active.add(item)
        wireOrder.push(item.requestId)
      }
      peak = Math.max(peak, active.size)
      try {
        return await reply()
      } finally {
        for (const item of items) active.delete(item)
      }
    }
    const client = createClient({
      reconnect: { baseMs: 1, maxMs: 5, jitter: 0 },
      transport: {
        kind: 'inproc',
        endpoint: {
          async handle(request) {
            if (!('method' in request) || !('id' in request)) return
            const { method, id, params } = request
            const respond = (result: unknown) => ({ jsonrpc: '2.0' as const, id, result })
            try {
              switch (method) {
                case 'initialize':
                  return respond(initialize())
                case '_agnes/v1/session.attach': {
                  const attach = params as (typeof attaches)[number]
                  attaches.push(attach)
                  return respond({
                    generation: 1,
                    lastSeq: 0,
                    resolvedProfileHash: null,
                    ...(offer.onAttach &&
                      attach.workspaceReadOnAttach && {
                        workspaceReadOnAttach: { workspaceListBatch: true },
                      }),
                  })
                }
                case 'session/load':
                case '_agnes/v1/session.detach':
                  return respond({})
                case '_agnes/v1/session.workspace.changes':
                  return respond({ files: [] })
                case cancelMethod: {
                  const cancellation = params as (typeof cancellations)[number]
                  cancellations.push(cancellation)
                  wireOrder.push(`cancel:${cancellation.requestId}`)
                  const item = [...active].find(({ requestId }) => requestId === cancellation.requestId)
                  if (item) active.delete(item)
                  return respond({ cancelled: true })
                }
                case batchMethod: {
                  const { items } = params as SessionWorkspaceListBatchParams
                  return respond(await read(method, items, () => answerBatch(items)))
                }
                case listMethod: {
                  const { path = '' } = params as { path?: string }
                  return respond(await read(method, [{ path, requestId: '' }], () => answerList(path)))
                }
              }
              throw rpcError('METHOD_NOT_FOUND')
            } catch (error) {
              return { jsonrpc: '2.0', id, error: error as ReturnType<typeof rpcError> }
            }
          },
          notifications: {
            async *[Symbol.asyncIterator]() {
              const connection = deferred<void>()
              disconnected = connection
              await connection.promise
              yield* []
            },
          },
          async close() {
            disconnected.resolve()
          },
        },
      },
      journal: memoryJournal(),
    })
    clients.push(client)
    const session = await client.session.open('s')
    await session.joinEventStream()
    return {
      session,
      calls,
      attaches,
      cancellations,
      wireOrder,
      peak: () => peak,
      resetPeak: () => {
        peak = active.size
      },
      drop: () => disconnected.resolve(),
      setOffer: (next: Offer) => {
        offer = next
      },
      setLists: (next: typeof lists) => {
        lists = next
      },
      setListReply: (next: typeof answerList) => {
        answerList = next
      },
      setBatchReply: (next: typeof answerBatch) => {
        answerBatch = next
      },
    }
  }

  function show(
    session: Session,
    options: { panelVisible?: boolean; selection?: string; upto?: number } = {},
  ) {
    return act(async () =>
      renderRegion(
        host,
        <FilesPanel
          headerId={host.id}
          context={{
            t,
            data: {
              session,
              panelVisible: options.panelVisible,
              workspace: { path: '/w' },
              timeline: { upto: options.upto ?? 1 },
            },
            selection: options.selection ? { path: options.selection, directory: true } : undefined,
          }}
        />,
      ),
    )
  }

  const query = (selector: string) => host.querySelector<HTMLElement>(selector)
  const click = (selector: string) => act(async () => flushSync(() => query(selector)?.click()))
  const unmount = () => act(async () => unmountRegion(host))

  return {
    endpoint,
    show,
    query,
    click,
    unmount,
    get host() {
      return host
    },
  }
}
