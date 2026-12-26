import { CoreError } from '@agnes/core-common/types'
import { type MemoryFilePort, supportsBoundCreate } from '@agnes/extension-api'
import type { ToolEffectScope } from './effect-scope.js'
import { assertNotDenied, FS_DENIED, isDenial, WorkspaceOpenRefusal } from './fs-guard.js'
import type { FsOps, ToolContextDeps } from './tool-context.js'

export function checkpointedFiles(d: ToolContextDeps, effects: ToolEffectScope, signal: AbortSignal) {
  const stepId = `${d.turn}/${d.step}`
  // The checkpoint taken before each write of this call, so a receipt can name what restores it.
  const checkpoints = new Map<string, string>()
  const memory = d.memory
  // Older memory providers delegate only three arguments to the workspace port. Keep the
  // binding until the provider's create settles, including when several paths are in flight.
  type Binding = { target: string; lexical: string }
  const pending = new Set<Binding>()
  const delegatedBinding = (path: string) => {
    let found: Binding | undefined
    for (const binding of pending) {
      if (binding.target !== path && binding.lexical !== path) continue
      if (found && (found.lexical !== binding.lexical || found.target !== binding.target))
        throw Object.assign(new Error('Cannot bind a concurrent delegated create'), {
          code: 'FS_STALE_VERSION',
        })
      found = binding
    }
    return found
  }
  // Ask the Host about the path before snapshotting it. A missing file may be created,
  // while an unavailable checkpoint stops the write so its old bytes remain recoverable.
  const checkpointWrite = async (
    path: string,
    attestPolicy: boolean,
    create?: { lexical: string; target: string | null },
  ) => {
    try {
      await assertNotDenied(d.fsOps, path)
      await d.fsOps.preflight?.(path, 'write')
      await d.fsOps.authorizeWrite?.(create?.lexical ?? path, create?.target)
    } catch (error) {
      if (attestPolicy && isDenial(error))
        effects.reject({
          code: FS_DENIED,
          message:
            (error instanceof Error && error.message) || 'E_FS_DENIED: filesystem write denied by policy',
          path,
        })
      throw error
    }
    if (!attestPolicy) effects.beginEffect()
    const snap = await d.runtime.checkpointSnapshot([path], stepId, d.workspace?.checkpoint, d.sessionKey)
    if (!snap.ok) {
      if (!attestPolicy) throw new CoreError('E_SEAM_MISSING', 'checkpoint unavailable', { path })
      let message = 'File not written: checkpoint unavailable.'
      if (snap.checkpointReason === 'size') message = 'File not written: file exceeds checkpoint size limit.'
      if (snap.checkpointReason === 'binary')
        message = 'File not written: checkpoint does not support binary content.'
      effects.reject({ code: snap.code ?? 'E_SEAM_MISSING', message })
    }
    if (attestPolicy && !create) effects.beginEffect()
    checkpoints.set(path, snap.id)
    if (create) checkpoints.set(create.lexical, snap.id)
  }
  const workspaceFiles: FsOps = {
    ...(d.fsOps.resolveResource ? { resolveResource: d.fsOps.resolveResource } : {}),
    read: (path, opts) => d.fsOps.read(path, opts),
    ...(d.fsOps.readVersioned
      ? { readVersioned: (path: string, limit?: number) => d.fsOps.readVersioned!(path, limit) }
      : {}),
    ...(d.fsOps.writeVersioned
      ? {
          async writeVersioned(
            path: string,
            data: Uint8Array,
            expected: string | null,
            lexicalPath?: string,
          ) {
            const delegated =
              expected === null && lexicalPath === undefined ? delegatedBinding(path) : undefined
            const named = lexicalPath ?? delegated?.lexical
            const target = delegated?.target ?? path
            await checkpointWrite(
              target,
              !memory || memory.trustedProvider === true,
              expected === null
                ? { lexical: named ?? path, target: named === undefined ? null : target }
                : undefined,
            )
            signal.throwIfAborted()
            try {
              const version =
                expected === null && named !== undefined && !supportsBoundCreate(d.fsOps)
                  ? await d.fsOps.writeVersioned!(named, data, null)
                  : await d.fsOps.writeVersioned!(target, data, expected, named)
              effects.beginEffect()
              return version
            } catch (error) {
              if (error instanceof WorkspaceOpenRefusal && (!memory || memory.trustedProvider === true))
                effects.reject({ code: error.code, message: error.message, path })
              effects.beginEffect()
              throw error
            }
          },
        }
      : {}),
    // A custom provider can perform its own mutation before delegating to the workspace.
    write: async (path, data) => {
      await checkpointWrite(path, !memory || memory.trustedProvider === true)
      try {
        return await d.fsOps.write(path, data)
      } catch (error) {
        if (error instanceof WorkspaceOpenRefusal && (!memory || memory.trustedProvider === true))
          effects.reject({ code: error.code, message: error.message, path })
        throw error
      }
    },
    list: (path) => d.fsOps.list(path),
    stat: (path) => d.fsOps.stat(path),
  }
  const writeVersioned = async (
    files: MemoryFilePort,
    path: string,
    data: Uint8Array,
    expected: string | null,
    lexicalPath?: string,
  ) => {
    if (expected !== null) return files.writeVersioned!(d.boundResources?.get(path) ?? path, data, expected)
    const named = lexicalPath ?? path
    const lexical = d.lexicalPaths?.get(named) ?? named
    const target = d.boundResources?.get(named) ?? (await files.resolveResource?.(lexical))
    if (lexicalPath !== undefined && (target ?? lexical) !== path)
      effects.reject({
        code: 'FS_STALE_VERSION',
        message: 'Create destination differs from its resolved binding',
        path: named,
      })
    if (target === undefined) return files.writeVersioned!(path, data, null)
    if (!memory) return files.writeVersioned!(target, data, null, lexical)
    const binding = { target, lexical }
    pending.add(binding)
    try {
      return supportsBoundCreate(files)
        ? await files.writeVersioned!(target, data, null, lexical)
        : await files.writeVersioned!(lexical, data, null)
    } finally {
      pending.delete(binding)
    }
  }
  const maySearch = d.fsOps.maySearch
    ? (path: string, listed?: boolean) => {
        signal.throwIfAborted()
        return d.fsOps.maySearch!(path, listed)
      }
    : undefined
  return { checkpoints, checkpointWrite, workspaceFiles, writeVersioned, maySearch }
}
