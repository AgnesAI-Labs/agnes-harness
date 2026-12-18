import { withInheritedChildAllowlist } from '@agnes/core-child-control/child/allowlist'
import { requireChildControl } from '@agnes/core-child-control/child/store'
import { CoreError } from '@agnes/core-common/types'
import type { ChildWorkspaceLifecycle } from '@agnes/core-effects/workspace/runtime'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { ChildTaskRecord } from '@agnes/extension-api'
import type { ThinkingLevel } from '@agnes/protocol'
import type { Kernel, SessionOptions } from '../kernel.js'
import type { SessionImpl } from '../step/session.js'
import { NO_TOOL_FILTER } from '../step/tool-filter.js'
import { requireChildModel } from './model-scope.js'
import { type ResolvedChildRole, recordedChildRole } from './roles.js'
import { childSessionToolFilter, narrowChildToolFilter } from './tool-filter.js'

type SavedPrimary = { route: string; model: string; thinking?: ThinkingLevel; contextWindow?: number }

/** A retained child reopens directly in Kernel, without the Host's switch replay.
 * Never interpret the inherited parent prefix as the child's own model choice. */
async function retainedPrimary(
  parent: SessionImpl,
  record: ChildTaskRecord,
): Promise<SavedPrimary | undefined> {
  for await (const rows of scanPages(
    (query) => parent.d.log.storage.scan(record.childKey, query),
    { type: 'x/core/model-switch', fromSeq: record.boundarySeq + 1, order: 'desc' },
    16,
  )) {
    for (const row of rows) {
      if (row.origin !== 'system' || row.trust !== 'trusted') continue
      const { slot, to } = row.data as { slot: string; to: SavedPrimary }
      if (slot !== 'primary') continue
      const current = parent.preset.model
      if (to.route !== current.route.primary || to.model !== current.id.primary)
        requireChildModel(parent.d.provider, parent.preset, `${to.route}/${to.model}`, true)
      return to
    }
  }
}

export async function openDelegatedSession(
  kernel: Kernel,
  parent: SessionImpl,
  record: ChildTaskRecord,
  opts: {
    cwd: string
    forkAt?: number
    toolFilter?: import('@agnes/extension-api').ChildAgentToolFilter
    resolvedRole?: ResolvedChildRole
    recovering?: boolean
  },
  checkParent: () => void,
  modelTarget?: { route: string; model: string },
  delegation?: SessionOptions['delegation'],
  workspace?: ChildWorkspaceLifecycle,
): Promise<SessionImpl> {
  if (!opts.resolvedRole && (await recordedChildRole(parent, record.childKey)))
    throw new CoreError('E_UNSUPPORTED', 'A role child must reopen through its pinned Host composition')
  const saved =
    opts.recovering && !opts.resolvedRole && record.creationPhase === 'committed'
      ? await retainedPrimary(parent, record)
      : undefined
  const target = saved ?? modelTarget
  const model = parent.preset.model
  const childPreset = {
    ...parent.preset,
    ...(target
      ? {
          model: {
            ...model,
            route: { ...model.route, primary: target.route },
            id: { ...model.id, primary: target.model },
            ...(saved
              ? {
                  thinking: { ...model.thinking, primary: saved.thinking },
                  contextWindow: { ...model.contextWindow, primary: saved.contextWindow },
                }
              : {}),
          },
        }
      : {}),
  }
  const store = requireChildControl(parent.d.log.storage)
  const cwd = (await store.lookupByKey(record.childKey))?.cwd ?? record.cwd ?? opts.cwd
  checkParent()
  // The session's own filter binds a child first; the child's request can only narrow it further.
  const filter = narrowChildToolFilter(
    narrowChildToolFilter(
      childSessionToolFilter(parent),
      parent.toolFilter === NO_TOOL_FILTER ? undefined : parent.toolFilter,
    ),
    opts.toolFilter,
  )
  const open =
    opts.resolvedRole?.open ?? ((key: string, options: SessionOptions) => kernel.session(key, options))
  const options: SessionOptions = {
    ...(filter ? { toolFilter: filter } : {}),
    ...(parent.d.outwardCommandRules ? { outwardCommandRules: true } : {}),
    actor: parent.d.actor,
    resolvedProfileHash: parent.d.resolvedProfileHash,
    ...(!target && parent.d.resolvedPresetHash ? { resolvedPresetHash: parent.d.resolvedPresetHash } : {}),
    ...(parent.d.policyDigest ? { policyDigest: parent.d.policyDigest } : {}),
    preset: childPreset,
    ...(!opts.resolvedRole
      ? {
          parent: {
            key: parent.key,
            boundarySeq:
              record.boundarySeq ||
              (opts.forkAt ??
                (record.kind === 'fork' ? parent.op()?.meta.triggerSeq : undefined) ??
                parent.lastSeq),
          },
        }
      : {}),
    cwd,
    // A role child opens in its own composition Host, which cannot see the parent's workspace table;
    // it carries the parent's identity so that Host can derive the same authority for the child key.
    ...(opts.resolvedRole && parent.d.workspaceIdentity
      ? { workspaceIdentity: parent.d.workspaceIdentity }
      : {}),
    writerRunId: `${parent.writerRunId}/child/${kernel.ids.ulid()}`,
    lane: parent.lane,
    ...(workspace
      ? {
          workspaceRuntime: workspace.runtime,
          workspaceIdentity: workspace.runtime.identity,
          workspaceLease: workspace,
          ...(workspace.sandbox ? { seams: { sandbox: workspace.sandbox } } : {}),
        }
      : {}),
    ...(parent.d.childWorkspaceRuntime ? { childWorkspaceRuntime: parent.d.childWorkspaceRuntime } : {}),
    delegation: delegation ?? {
      kind: record.kind,
      creationId: record.creationId,
      rootTaskId: record.rootTaskId,
      generationDepth: record.generationDepth,
    },
  }
  const child = await withInheritedChildAllowlist(parent, record.childKey, () =>
    open(record.childKey, options),
  )
  // A role opens in its own Host/Kernel, so only here can it bind to the live parent. Bind a declaring
  // role alone: its core tool gates then follow the parent's current full-access choice; the parent's
  // switch, stop or close bumps this child's epoch and so revokes any unconsumed automatic answer.
  if (opts.resolvedRole && child.d.roleDelegation?.delegatedFullAccess === true)
    await child.inheritAutomaticPermissions(parent)
  return child
}
