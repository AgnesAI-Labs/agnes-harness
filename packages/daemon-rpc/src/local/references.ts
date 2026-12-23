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

export async function callReferences(
  session: HostSession,
  operation: 'search' | 'resolve',
  input: ReferenceInput,
  signal?: AbortSignal,
): Promise<unknown> {
  const remote = session as unknown as RemoteReferences
  const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : undefined
  const result = remote.references
    ? remote.references(operation, input, bounded)
    : sessionReferences(session, operation, input, bounded)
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
