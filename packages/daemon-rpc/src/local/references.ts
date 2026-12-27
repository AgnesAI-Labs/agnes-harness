import type { ConnectionState } from '@agnes/daemon-foundation/local/endpoint'
import type { HostSession } from '@agnes/host'
import {
  type ContentBlock,
  type ReferenceSelection,
  rpcError,
  validateReferenceSelections,
} from '@agnes/protocol'
import { sessionReferences } from '@agnes/worker-runtime'

type ReferenceInput = Parameters<typeof sessionReferences>[2]
type RemoteReferences = {
  referenceFoldersBinding?: symbol
  references?: (operation: 'search' | 'resolve', input: unknown, signal?: AbortSignal) => Promise<unknown>
}

const negotiatedFolders = new WeakMap<ConnectionState, symbol>()

/** Record the worker admitted when this authenticated connection initialized. */
export function negotiateReferenceFolders(conn: ConnectionState, binding: symbol | undefined): boolean {
  if (binding === undefined) return false
  negotiatedFolders.set(conn, binding)
  return true
}

export function requireReferenceFolders(
  conn: ConnectionState,
  session: HostSession,
  binding: symbol | undefined,
): void {
  const remote = session as unknown as RemoteReferences
  if (
    binding === undefined ||
    negotiatedFolders.get(conn) !== binding ||
    remote.referenceFoldersBinding !== binding ||
    typeof remote.references !== 'function'
  )
    throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE' })
}

function waitForExplicitReferenceCancel(
  start: (signal: AbortSignal) => Promise<unknown>,
  lifetime: AbortSignal,
  explicitCancel: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController()
  const signal = AbortSignal.any([lifetime, controller.signal])
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      explicitCancel.removeEventListener('abort', cancel)
      settle()
    }
    const cancel = () => {
      if (lifetime.aborted) return
      const reason = explicitCancel.reason
      // Compete with the worker promise at the same microtask boundary. Settle this wait
      // before aborting the worker so its abort response cannot change the chosen outcome.
      queueMicrotask(() =>
        finish(() => {
          reject(reason)
          controller.abort(reason)
        }),
      )
    }
    explicitCancel.addEventListener('abort', cancel, { once: true })
    try {
      void start(signal).then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error)),
      )
    } catch (error) {
      queueMicrotask(() => finish(() => reject(error)))
    }
  })
}

export async function callReferences(
  session: HostSession,
  operation: 'search' | 'resolve',
  input: ReferenceInput,
  signal?: AbortSignal,
  explicitCancel?: AbortSignal,
): Promise<unknown> {
  const remote = session as unknown as RemoteReferences
  const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : undefined
  const start = (requestSignal?: AbortSignal) =>
    remote.references
      ? remote.references(operation, input, requestSignal)
      : sessionReferences(session, operation, input, requestSignal)
  const result =
    bounded && explicitCancel
      ? waitForExplicitReferenceCancel(start, bounded, explicitCancel)
      : start(bounded)
  if (typeof input === 'string' || Array.isArray(input)) return result
  const combined = await result
  bounded?.throwIfAborted()
  return combined
}

/** Client text cannot forge a receipt. Only backend-resolved blocks acquire reference metadata. */
export async function resolvePromptReferences(
  session: HostSession,
  content: ContentBlock[],
  selections: unknown,
  signal?: AbortSignal,
): Promise<ContentBlock[]> {
  if (content.some((block) => block.type === 'text' && block.reference !== undefined))
    throw rpcError('INVALID_PARAMS', { reason: 'Reference receipts are backend-owned.' })
  let refs: ReferenceSelection[]
  try {
    refs = validateReferenceSelections(selections)
  } catch {
    throw rpcError('INVALID_PARAMS', { reason: 'Invalid reference selection.' })
  }
  if (!refs.length) return content
  signal?.throwIfAborted()
  const resolved = (await callReferences(session, 'resolve', refs, signal)) as ContentBlock[]
  signal?.throwIfAborted()
  return [...content, ...resolved]
}
