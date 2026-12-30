import { HostError } from '../errors.js'
import { DEFAULT_PERMISSION, type Permission } from './permission.js'

type Admission = {
  presets: { allowed: readonly string[] }
  permissions?: { allowed: readonly Permission[] }
}

/** Deployment permission grants are independent of recipe names. */
export function allowedPermissions(profile: Admission): readonly Permission[] {
  return profile.permissions?.allowed ?? [DEFAULT_PERMISSION]
}

export function presetNameAllowed(profile: Admission, name: string): boolean {
  return profile.presets.allowed.includes(name)
}

/**
 * The admission decision for one session: the recipe is allowed and so is the permission it runs
 * under. `permission` is the level the resolver settled on; it is absent for a recipe that fixes its
 * own table, which only the recipe check can speak for.
 */
export function selectionAllowed(profile: Admission, name: string, permission?: Permission): boolean {
  if (!presetNameAllowed(profile, name)) return false
  return permission === undefined || allowedPermissions(profile).includes(permission)
}

/** A package whose files live in the workspace: its author is the repository's, not the user. */
export function isWorkspacePackage(source: { type: string; ref: string } | undefined): boolean {
  return source?.type === 'workspace' || source?.ref.startsWith('local:workspace/') === true
}

/**
 * Presets that come out of the workspace may not turn the untrusted envelope off: the envelope is
 * what marks that same workspace's text as data.
 */
export function refuseWorkspacePresets(presets: Record<string, unknown> | undefined): void {
  for (const [name, doc] of Object.entries(presets ?? {}))
    if ((doc as { model?: { untrusted_envelope?: unknown } }).model?.untrusted_envelope !== undefined)
      throw new HostError(
        'E_PRESET_UNSUPPORTED',
        `preset ${name}: model.untrusted_envelope may not be set by a file in the workspace`,
        { detail: { capability: 'model.untrusted_envelope', source: name } },
      )
}
