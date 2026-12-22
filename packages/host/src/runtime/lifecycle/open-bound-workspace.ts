import { roleAuthority } from '@agnes/core'
import { HostError } from '@agnes/host-common/errors'
import { presetNameAllowed } from '@agnes/host-common/presets/admission'
import { DEFAULT_PERMISSION, isPermission } from '@agnes/host-common/presets/permission'
import { resolvePreset } from '@agnes/host-common/presets/resolve'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import type { WorkspaceBinding } from '@agnes/host-common/workspace-authority'
import type { SessionWorkspaceRuntimeTable } from '@agnes/host-infrastructure/session-workspace-runtime'
import type { Assembled } from '../assemble/assemble.js'
import {
  activePermission,
  endPermissionResume,
  permissionAuditTypes,
  releaseAcquiredSession,
} from '../sessions/permission-resume.js'
import { roleWorkspacePreset } from '../sessions/role-policy.js'
import { type CreateSessionOptions, createSession, sessionSelection } from '../sessions/session.js'
import { reopenSelection } from './reopen-selection.js'

export async function openBoundWorkspace(
  a: Assembled,
  profile: ResolvedProfile,
  o: CreateSessionOptions,
  workspaceRuntimes: SessionWorkspaceRuntimeTable,
  openWorkspaceRuntime: Assembled['openWorkspaceRuntime'],
  settleRecoveryTools?: (signal?: AbortSignal) => Promise<void>,
  recovering = false,
): Promise<{
  options: CreateSessionOptions
  workspace: NonNullable<Parameters<typeof createSession>[4]>
  originalPermission: string | undefined
}> {
  let originalPermission: string | undefined
  const binding = o.binding as WorkspaceBinding
  const inheritedView = o.parent ? a.kernel.get(o.parent.key)?.preset : undefined
  const prior = a.kernel.get(binding.sessionKey)
  if (!o.parent && !recovering && prior?.closingOrClosed) await releaseAcquiredSession(a.kernel, prior)
  if (!o.parent && !recovering && !a.kernel.get(binding.sessionKey)) {
    const [latest] = await a.adapters.storage.scan(binding.sessionKey, {
      type: permissionAuditTypes,
      order: 'desc',
      limit: 1,
    })
    const [start] = latest
      ? await a.adapters.storage.scan(binding.sessionKey, {
          type: 'session/start',
          order: 'desc',
          limit: 1,
        })
      : []
    const interrupted = activePermission(start && latest && latest.seq > start.seq ? latest : undefined)
    if (interrupted) {
      const scoped = await openBoundWorkspace(
        a,
        profile,
        {
          ...o,
          permission: interrupted.to,
          resumePermission: interrupted.receipt,
          skipBackgroundWriters: true,
        },
        workspaceRuntimes,
        openWorkspaceRuntime,
        settleRecoveryTools,
        true,
      )
      try {
        const session = await createSession(
          profile,
          a,
          scoped.options,
          undefined,
          scoped.workspace,
          settleRecoveryTools,
          true,
        )
        try {
          await endPermissionResume(session, interrupted.receipt)
        } finally {
          await releaseAcquiredSession(a.kernel, session)
        }
      } finally {
        if (!a.kernel.get(binding.sessionKey)) await workspaceRuntimes.close(binding.sessionKey)
      }
    }
  }
  if (!o.parent) {
    const [selection] = await a.adapters.storage.scan(binding.sessionKey, {
      type: ['session/start', 'x/core/preset-switch'],
      order: 'desc',
      limit: 1,
    })
    if (o.resumePermission && !selection)
      throw new HostError('E_PRESET_UNSUPPORTED', 'permission resume requires existing history')
    if (selection) {
      const data = selection.data as { preset?: unknown; to?: unknown } | null
      const persisted = selection.type === 'session/start' ? data?.preset : data?.to
      if (typeof persisted !== 'string')
        throw new HostError('E_PRESET_UNSUPPORTED', 'persisted sandbox preset is malformed')
      if (!presetNameAllowed(profile, persisted))
        throw new HostError('E_PRESET_UNSUPPORTED', 'persisted sandbox preset is no longer allowed')
      // The level is recorded once, at session/start; a later switch cannot change it.
      const [start] = await a.adapters.storage.scan(binding.sessionKey, {
        type: 'session/start',
        limit: 1,
      })
      const recorded = (start?.data as { permission?: unknown } | null | undefined)?.permission
      if (o.resumePermission) {
        originalPermission = typeof recorded === 'string' ? recorded : undefined
        if (o.permission === 'default')
          o = { ...o, permission: o.defaultPermission ?? profile.permissions?.default ?? DEFAULT_PERMISSION }
      }
      o = reopenSelection(o, persisted, recorded)
    }
  }
  const runtimeSelection = sessionSelection(profile, {
    ...(inheritedView ? { parent: inheritedView } : {}),
    ...(o.preset !== undefined ? { preset: o.preset } : {}),
    ...(o.permission !== undefined ? { permission: o.permission } : {}),
    ...(o.defaultPermission !== undefined ? { defaultPermission: o.defaultPermission } : {}),
  })
  const resolvedPreset = resolvePreset(runtimeSelection.name, a.presets, {
    ...a.sessionPresetLimits(),
    ...(runtimeSelection.permission ? { permission: runtimeSelection.permission } : {}),
    ...(runtimeSelection.fallback ? { carry: runtimeSelection.fallback } : {}),
  })
  const authority = o.roleDelegation ? roleAuthority(o.roleDelegation) : undefined
  const runtimePreset = roleWorkspacePreset(resolvedPreset.doc, authority)
  const ordinary = !o.parent && !o.roleDelegation && !o.delegation && !o.outwardCommandRules
  const origin = {
    chain: resolvedPreset.chain,
    ...(resolvedPreset.permission ? { permission: resolvedPreset.permission } : {}),
    ordinaryFullAccess: ordinary && resolvedPreset.permission === 'full-access',
  }
  let ceiling = authority?.filesystem
  if (o.resumePermission && isPermission(originalPermission) && originalPermission !== o.permission) {
    const original = resolvePreset(runtimeSelection.name, a.presets, {
      ...a.sessionPresetLimits(),
      permission: originalPermission,
    })
    const prior = await workspaceRuntimes.open(binding, (invocation) =>
      openWorkspaceRuntime(binding, original.doc, invocation, undefined, {
        ...original,
        ordinaryFullAccess: ordinary && original.permission === 'full-access',
      }),
    )
    try {
      if (!prior.verifySession)
        throw new HostError('E_SANDBOX_WORKSPACE', 'permission resume requires saved execution evidence')
      await prior.verifySession(binding.sessionKey)
      ceiling = prior.policy
    } finally {
      await workspaceRuntimes.close(binding.sessionKey)
    }
  }
  const runtime = await workspaceRuntimes.open(binding, (invocation) =>
    openWorkspaceRuntime(binding, runtimePreset, invocation, ceiling, origin),
  )
  const workspace = Object.freeze({
    runtime,
    lifecycle: workspaceRuntimes.lifecycle(binding.sessionKey),
    children: workspaceRuntimes,
    invocation: workspaceRuntimes.invocation(binding.sessionKey),
  })
  return { options: o, workspace, originalPermission }
}
