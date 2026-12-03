import { CoreError } from '@agnes/core-common/types'
import type { MemoryFilePort } from '@agnes/extension-api'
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
  const pending = new Set<{ target: string; lexical: string }>()
  const delegatedLexical = (target: string) => {
    let named: string | undefined
    for (const binding of pending) {
      if (binding.target !== target) continue
      if (named !== undefined && named !== binding.lexical)
        throw Object.assign(new Error('Cannot bind a concurrent delegated create'), {
          code: 'FS_STALE_VERSION',
        })
      named = binding.lexical
    }
    return named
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
    if (!create || !attestPolicy) effects.beginEffect()
    const snap = await d.runtime.checkpointSnapshot([path], stepId, d.workspace?.checkpoint, d.sessionKey)
    if (!snap.ok) throw new CoreError('E_SEAM_MISSING', `checkpoint unavailable: ${snap.reason}`, { path })
    checkpoints.set(path, snap.id)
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
            const named = expected === null ? (lexicalPath ?? delegatedLexical(path)) : undefined
            await checkpointWrite(
              path,
              !memory || memory.trustedProvider === true,
              expected === null
                ? { lexical: named ?? path, target: named === undefined ? null : path }
                : undefined,
            )
            signal.throwIfAborted()
            try {
              const version = await d.fsOps.writeVersioned!(path, data, expected, named)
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
    const target =
      d.boundResources?.get(named) ?? (lexicalPath === undefined ? await files.resolveResource?.(path) : path)
    if (target === undefined) return files.writeVersioned!(path, data, null)
    const lexical = d.lexicalPaths?.get(named) ?? named
    if (!memory) return files.writeVersioned!(target, data, null, lexical)
    const binding = { target, lexical }
    pending.add(binding)
    try {
      return await files.writeVersioned!(target, data, null, lexical)
    } finally {
      pending.delete(binding)
    }
  }
  return { checkpoints, checkpointWrite, workspaceFiles, writeVersioned }
}
