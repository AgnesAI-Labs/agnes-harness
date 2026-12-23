import { rpcError } from '@agnes/protocol'
import type { WorkerHello } from './frames.js'

export const workspaceReadModes = {
  'session.workspace.browse': { operation: 'list', browse: true },
  'session.workspace.list': { operation: 'list', browse: false },
  'session.workspace.read': { operation: 'read', browse: false },
} as const

type WorkspaceFileReadMethod = keyof typeof workspaceReadModes
export type SessionReadCancellationMethod = WorkspaceFileReadMethod | 'session.workspace.changes'

export type WorkspaceChangesInput = {
  scope?: 'session' | 'turn'
  path?: string
  expectedRevision?: string
}

export type WorkspaceReadRequest =
  | [method: WorkspaceFileReadMethod, path: string]
  | [method: 'session.workspace.changes', input: WorkspaceChangesInput]

export const workspaceReadCancellationUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })

export function workspaceReadCancellationMethod(
  operation: 'list' | 'read',
  browse: boolean,
): WorkspaceFileReadMethod | undefined {
  if (operation === 'list') {
    if (browse === true) return 'session.workspace.browse'
    if (browse === false) return 'session.workspace.list'
  }
  if (operation === 'read' && browse === false) return 'session.workspace.read'
  return undefined
}

export function workspaceReadCancellationOffer(
  hello: WorkerHello,
): readonly SessionReadCancellationMethod[] | undefined {
  const base = hello.sessionReadCancellation
  const hasBrowse =
    hello.workerKey === '@shared' &&
    hello.workerKind === 'session' &&
    Object.hasOwn(hello, 'sessionReadCancellation') &&
    Array.isArray(base) &&
    base.length === 1 &&
    base[0] === 'session.workspace.browse'
  const hasAdditional = Object.hasOwn(hello, 'sessionReadCancellationAdditional')
  const changes = Object.getOwnPropertyDescriptor(hello, 'sessionWorkspaceChangesCancellation')
  if (changes && (!hasBrowse || changes.value !== true)) throw new Error('invalid worker hello')
  if (!hasBrowse) {
    if (hasAdditional) throw new Error('invalid worker hello')
    return undefined
  }

  const methods: SessionReadCancellationMethod[] = ['session.workspace.browse']
  if (hasAdditional) {
    const additional = hello.sessionReadCancellationAdditional
    if (!Array.isArray(additional) || additional.length === 0 || additional.length > 2)
      throw new Error('invalid worker hello')
    for (const method of additional) {
      if (
        (method !== 'session.workspace.list' && method !== 'session.workspace.read') ||
        methods.includes(method)
      )
        throw new Error('invalid worker hello')
      methods.push(method)
    }
  }
  if (changes) methods.push('session.workspace.changes')
  return Object.freeze(methods)
}
