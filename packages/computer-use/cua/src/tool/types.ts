import type { Static } from '@sinclair/typebox'
import type { SystemInputRequest } from './protocol.js'

declare const handle: unique symbol
type Handle<Name extends string> = string & { readonly [handle]: Name }
export type CuaAppHandle = Handle<'CuaAppHandle'>
export type CuaSnapshotId = Handle<'CuaSnapshotId'>

// The full union keeps method and params correlated. Each view still validates its own schema.
type Operation = Static<typeof SystemInputRequest>
export type CuaMethod = Operation['method']
export type CuaOperation<M extends CuaMethod = CuaMethod> = Extract<Operation, { method: M }>
export type CuaParameters<M extends CuaMethod> = CuaOperation<M>['params']
