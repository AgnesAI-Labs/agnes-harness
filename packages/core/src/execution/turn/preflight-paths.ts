import { normalizeWorkspacePath } from '@agnes/core-common/workspace-path'
import type { ToolMeta } from '@agnes/extension-api'
import { admitOriginal } from '../../request/session-files.js'
import type { SessionImpl } from '../../step/session.js'
import { preflightError } from './preflight-error.js'

/**
 * Checks every workspace path a tool declared (`ToolMeta.paths`) against the Host file boundary
 * before any policy runs. Returns the refusal to record, or undefined when every path is admitted.
 */
export async function preflightDeclaredPaths(
  s: SessionImpl,
  call: { toolUseId: string; name: string; args: unknown },
  turn: number,
  meta: Pick<ToolMeta, 'paths'>,
  signal: AbortSignal,
  facts: Record<string, string>,
): Promise<{ code: string; message: string } | undefined> {
  const args = call.args as Record<string, unknown>
  if (call.name === 'shell' && args?.persistent !== true && args?.sessionId === undefined) {
    const cwd = args?.cwd ?? s.d.cwd
    if (typeof cwd === 'string') {
      try {
        const requested = normalizeWorkspacePath(cwd, s.d.cwd).abs
        const resource = await s.d.workspaceInvocation?.run(async (view) => {
          const fs = view.fs()
          if (!fs.resolveResource) return undefined
          const resource = await fs.resolveResource(requested)
          if (!resource) return undefined
          await fs.preflight?.(requested, 'read')
          if (args.cwd !== undefined && (await fs.stat(resource)).kind !== 'dir')
            throw Object.assign(new Error('Shell cwd must be a directory'), { code: 'ENOTDIR' })
          return resource
        })
        if (resource) facts.cwd = resource
      } catch (error) {
        return preflightError(error)
      }
    }
  }
  for (const path of meta.paths ?? []) {
    const args = call.args as Record<string, unknown>
    let target = Object.hasOwn(args, path.arg) ? args[path.arg] : path.default
    if (target === undefined) continue
    if (typeof target !== 'string' || !target || target.includes('\0'))
      return { code: 'E_FS_DENIED', message: 'E_FS_DENIED: Invalid declared workspace path' }
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(target)?.[1]?.toLowerCase()
    if (scheme && path.nonWorkspaceSchemes?.includes(scheme)) {
      if (scheme === 'session-file' || scheme === 'session-image') {
        try {
          if (!(await admitOriginal(s, target, args.save_to !== undefined, signal)))
            return {
              code: 'ATTACHMENT_UNAVAILABLE',
              message: 'Original unavailable in this session and lane.',
            }
        } catch (error) {
          signal.throwIfAborted()
          return preflightError(error)
        }
      }
      facts[path.arg] = target
      continue
    }
    if ((call.name === 'read' && path.arg === 'save_to') || path.relativeTo === 'cwd')
      target = normalizeWorkspacePath(target, s.d.cwd).abs
    const resourcePath = target as string
    try {
      if (!s.d.workspaceInvocation)
        throw Object.assign(new Error('Workspace path preflight unavailable'), {
          code: 'E_FS_PREFLIGHT_UNAVAILABLE',
        })
      await s.d.workspaceInvocation.run(async (view) => {
        const fs = view.fs()
        const preflight = async (target: string) => {
          if (fs.preflight) await fs.preflight(target, path.access)
          else if (path.access === 'read') await fs.stat(target)
          else
            throw Object.assign(new Error('Workspace write preflight unavailable'), {
              code: 'E_FS_PREFLIGHT_UNAVAILABLE',
            })
        }
        if (s.d.memory) {
          // Use the same provider-owned file boundary as execution. Metadata inspection cannot
          // approve a memory write; the actual mutation still requires its bound proposal.
          const files = s.d.memory.files(
            {
              ...fs,
              stat: async (target) => {
                await preflight(target)
                return fs.stat(target)
              },
            },
            { sessionKey: s.key, turn, toolUseId: call.toolUseId },
            signal,
            async () => ({ status: 'unanswered', reason: 'no-approver' }),
          )
          const identity = await files.resolveResource?.(
            resourcePath,
            call.name === 'memory_delete' ? 'remove' : path.access,
          )
          if (identity) facts[path.arg] = identity
          await files.stat(call.name === 'memory_delete' && identity ? identity : resourcePath)
        } else {
          const identity = await fs.resolveResource?.(resourcePath)
          if (identity) facts[path.arg] = identity
          await preflight(resourcePath)
        }
      })
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'ENOENT') return preflightError(error)
    }
  }
  return undefined
}

/**
 * Whether any path a tool declared (`ToolMeta.paths`, read or write, built-in or plugin) resolves to
 * an agh configuration or instruction file. The Host resolves symlinks and folds case where the
 * volume does. Every doubt counts as yes: an absent Host check, an unresolvable path or a failure.
 */
export async function touchesAghConfig(
  s: SessionImpl,
  call: { name: string; args: unknown },
  meta: Pick<ToolMeta, 'paths'>,
  resources: ReadonlyMap<string, string>,
): Promise<boolean> {
  for (const path of meta.paths ?? []) {
    const args = call.args as Record<string, unknown>
    const target = Object.hasOwn(args, path.arg) ? args[path.arg] : path.default
    if (target === undefined) continue
    if (typeof target !== 'string' || !target || target.includes('\0')) return true
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(target)?.[1]?.toLowerCase()
    if (scheme && path.nonWorkspaceSchemes?.includes(scheme)) continue
    try {
      const protectedPath = await s.d.workspaceInvocation?.run(async (view) => {
        const check = view.fs().isConfigPath
        if (!check) return true
        // Tools resolve a relative path against the session cwd, so the check must too; also check
        // any distinct canonical resource resolved by the filesystem or memory provider.
        const named = normalizeWorkspacePath(target, s.d.cwd).abs
        const resource = resources.get(target)
        return (
          (await check(named)) || (resource !== undefined && resource !== named && (await check(resource)))
        )
      })
      if (protectedPath !== false) return true
    } catch {
      return true
    }
  }
  return false
}
