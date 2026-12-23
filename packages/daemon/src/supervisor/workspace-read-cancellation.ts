import { rpcError } from '@agnes/protocol'
import type { WorkerHello } from './frames.js'

export const workspaceReadModes = {
  'session.workspace.browse': { operation: 'list', browse: true },
  'session.workspace.list': { operation: 'list', browse: false },
  'session.workspace.read': { operation: 'read', browse: false },
} as const

export type SessionReadCancellationMethod = keyof typeof workspaceReadModes

export const workspaceReadCancellationUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })

export function workspaceReadCancellationMethod(
  operation: 'list' | 'read',
  browse: boolean,
): SessionReadCancellationMethod | undefined {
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
    Array.isArray(base) &&
    base.length === 1 &&
    base[0] === 'session.workspace.browse'
  if (!Object.hasOwn(hello, 'sessionReadCancellationAdditional'))
    return hasBrowse ? Object.freeze(['session.workspace.browse'] as const) : undefined

  const additional = hello.sessionReadCancellationAdditional
  if (!hasBrowse || !Array.isArray(additional) || additional.length === 0 || additional.length > 2)
    throw new Error('invalid worker hello')
  const methods: SessionReadCancellationMethod[] = ['session.workspace.browse']
  for (const method of additional) {
    if (
      (method !== 'session.workspace.list' && method !== 'session.workspace.read') ||
      methods.includes(method)
    )
      throw new Error('invalid worker hello')
    methods.push(method)
  }
  return Object.freeze(methods)
}
