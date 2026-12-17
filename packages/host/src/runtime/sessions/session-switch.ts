import { HostError } from '@agnes/host-common/errors'
import type { Permission } from '@agnes/host-common/presets/permission'
import { type ResolvedPreset, resolvePreset } from '@agnes/host-common/presets/resolve'
import { isSessionSwitchableBundle } from '@agnes/host-common/profile/composition'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import { normalizeSandboxStaticConfig, sandboxStaticConfigHash } from '@agnes/host-common/workspace-policy'
import { payloadOnlyRoutes } from '@agnes/host-infrastructure/admin-session-selection'
import { materializeRoutes, pinPresetRoutes } from '@agnes/host-providers/assemble/routes'
import { minimumContextBudget, type ThinkingLevel } from '@agnes/protocol'
import type { Assembled } from '../assemble/assemble.js'
import { sandboxConfigTarget } from '../assemble/workspace-windows-acl.js'
import type { HostSession } from '../lifecycle/host.js'
import { checkPresetHardRequirements } from './session.js'

/**
 * core's `setPreset`/`setModel` only check structure: does the preset exist, is the
 * route/model pair in the provider's sealed catalogue. Neither knows the profile, the capability
 * ceiling, or which routes this deployment's assembly actually materialized - so a daemon routing a
 * runtime switch through core directly would let a session land on a preset or a route the operator
 * never meant to expose. This module is the gate a caller (daemon's `setPreset`/`setModel` RPC
 * handlers) must go through first: resolve and validate here, then hand the already-validated value
 * to `session.setPreset()`/`session.setModel()` - never the raw client-supplied name.
 */
export function validatePresetSwitch(
  profile: ResolvedProfile,
  a: Assembled,
  name: string,
  /** The running session's permission: a recipe switch keeps it, a permission-level name changes it. */
  carry?: Permission,
): ResolvedPreset {
  const resolved = resolvePreset(name, a.presets, {
    ...a.sessionPresetLimits(),
    ...(carry ? { carry } : {}),
  })
  checkPresetHardRequirements(profile, a, resolved, name)
  if (Object.hasOwn(profile.switchableBundlePresets ?? {}, name)) {
    const catalog = profile.bundleCatalog ?? {}
    const bundles = Array.isArray(resolved.doc.bundles) ? resolved.doc.bundles : []
    if (
      !bundles.length ||
      !bundles.every(
        (id) =>
          typeof id === 'string' &&
          (profile.bundles?.includes(id) ||
            profile.adminBundles?.includes(id) ||
            profile.sessionComposition?.bundles?.includes(id) ||
            (!!catalog[id] && isSessionSwitchableBundle(catalog[id], catalog, profile.packages))),
      )
    )
      throw new HostError(
        'E_PRESET_UNSUPPORTED',
        `preset ${name} requires a bundle package that is not active in this session generation`,
        { detail: { source: name, capability: 'bundle', reason: 'preset-bundle-unavailable' } },
      )
  }
  return {
    ...resolved,
    view: pinPresetRoutes(resolved.view, materializeRoutes(resolved.view, profile, a.modelAdapterCatalog())),
  }
}

/**
 * A running session cannot change what its sandbox enforces: the workspace runtime was fitted for it
 * when it opened. Switching recipe is fine while the sandbox plan is identical; a different
 * permission level changes the plan and needs a new session. Every entry that applies a switch to a
 * live session runs this, the in-process ones included.
 */
export function assertSandboxUnchanged(
  a: Assembled,
  current: { name: string; permission?: Permission },
  next: ResolvedPreset,
  target: string,
): void {
  const before = resolvePreset(current.name, a.presets, {
    ...a.sessionPresetLimits(),
    ...(current.permission ? { permission: current.permission } : {}),
  })
  const configTarget = sandboxConfigTarget(a.adapters)
  if (
    sandboxStaticConfigHash(normalizeSandboxStaticConfig(before.doc, configTarget)) !==
    sandboxStaticConfigHash(normalizeSandboxStaticConfig(next.doc, configTarget))
  )
    throw new HostError(
      'E_PRESET_UNSUPPORTED',
      'changing sandbox permissions requires a new session; select the preset with --preset or in admin session defaults',
      { detail: { reason: 'workspace-sandbox-change', source: target } },
    )
}

/**
 * `sel.route` must satisfy both: it is one of the routes this deployment declared in its resolved
 * profile, and the sealed provider publishes that exact route/model pair.  The initial preset only
 * materializes one target per slot; treating that bootstrap table as the whole runtime allow-list
 * made every other pre-registered API-key provider impossible to select.  The profile route list is
 * the deployment's stable allow-list; the sealed registry remains the source of truth for model ids.
 *
 * Checking only the second would let `setModel` reach a route the provider object carries - a
 * test/fallback route, say - that this deployment never allowed. Checking only the first would
 * accept a route the profile allowed, paired with a model id that route never actually registered.
 * Both conditions have to hold together.
 *
 */
export function validateModelSwitch(
  profile: ResolvedProfile,
  a: Pick<Assembled, 'preconfiguredRoutes' | 'provider' | 'modelAdapterCatalog'>,
  sel: {
    slot: string
    route: string
    model: string
    thinking?: ThinkingLevel | null
    contextWindow?: number | null
  },
): void {
  const declared =
    (profile.provider.routes ?? []).some((route) => route.route === sel.route) ||
    a.preconfiguredRoutes.includes(sel.route)
  const record = a.provider.models().find((m) => m.route === sel.route && m.id === sel.model)
  // The route and model stay in `detail`, never the message: an account route is spelled
  // `account-acct-<uuid>`, which HostError's leak check reads as key material and replaces with a
  // code-less error, so the caller would get INTERNAL instead of this refusal.
  if (!declared || !record)
    throw new HostError(
      'E_MODEL_UNSUPPORTED',
      "the requested model is outside this deployment's assembled route table",
      { detail: { slot: sel.slot, route: sel.route, model: sel.model, declared, published: !!record } },
    )
  // An adapter that takes a payload and no messages cannot hold a conversation, whichever slot asks.
  if (payloadOnlyRoutes(a.modelAdapterCatalog(), profile.provider.routes ?? []).has(record.route))
    throw new HostError(
      'E_MODEL_UNSUPPORTED',
      'the requested model answers payload requests only and cannot be selected for a conversation',
      { detail: { slot: sel.slot, route: sel.route, model: sel.model, payloadOnly: true } },
    )
  if (
    sel.thinking !== undefined &&
    sel.thinking !== null &&
    (!record.reasoning || (record.thinkingLevelMap && !(sel.thinking in record.thinkingLevelMap)))
  )
    throw new HostError(
      'E_MODEL_UNSUPPORTED',
      `the requested model does not support thinking level '${sel.thinking}'`,
      { detail: { slot: sel.slot, route: sel.route, model: sel.model, thinking: sel.thinking } },
    )
  if (
    sel.contextWindow !== undefined &&
    sel.contextWindow !== null &&
    (!Number.isSafeInteger(sel.contextWindow) ||
      sel.contextWindow < minimumContextBudget(record.contextWindow) ||
      sel.contextWindow > record.contextWindow)
  )
    throw new HostError(
      'E_MODEL_UNSUPPORTED',
      `context budget must be between ${minimumContextBudget(record.contextWindow)} and ${record.contextWindow} tokens`,
    )
}

/**
 * Runs after `createSession`'s six steps open the kernel session, before the session is handed back
 * to whoever asked for it. core's `setPreset`/`setModel` take effect in memory only and write an
 * ignorable audit event - nothing about them survives a fresh process opening the same ledger except
 * that audit trail, so this is the one place that trail gets read back and turned into live state
 * again. The last preset establishes the baseline; only model switches after it can override that
 * view. Applying the recovered views in memory never writes another switch event.
 *
 * Wired into `createSession` alone, not repeated by daemon or sdk: resuming the last switch is part
 * of what "open this session" means, not a separate recovery command a caller has to remember to
 * issue.
 */
type ModelTo = { route: string; model: string; thinking?: ThinkingLevel; contextWindow?: number }

const MODEL_SWITCH_PAGE = 200

export async function replaySwitchesOnOpen(
  session: HostSession,
  profile: ResolvedProfile,
  a: Assembled,
): Promise<void> {
  const [startRow] = await session.scan({ type: 'session/start', order: 'desc', limit: 1 })
  const afterStartSeq = startRow?.seq
  const presetRows = await session.scan({
    type: 'x/core/preset-switch',
    order: 'desc',
    limit: 1,
    ...(afterStartSeq === undefined ? {} : { fromSeq: afterStartSeq + 1 }),
  })
  const lastPresetRow =
    presetRows[0] && (afterStartSeq === undefined || presetRows[0].seq > afterStartSeq)
      ? presetRows[0]
      : undefined
  const lastPreset = lastPresetRow?.data as { to: string } | undefined
  const lastPresetSeq = lastPresetRow?.seq
  const startData = startRow?.data as { preset?: unknown; modelSettings?: unknown } | undefined
  const startPreset = startData?.preset
  const targetPreset =
    lastPreset?.to ??
    (typeof startPreset === 'string' && startPreset !== session.preset.name ? startPreset : undefined)
  const latestPerSlot = await latestModelSwitchPerSlot(session, afterStartSeq)
  // Finish scanning before updating the recovered view.
  // Names can agree while session/start has restored older model settings. A later preset always
  // supersedes that initial snapshot, even after switching away and back to the original name.
  if (targetPreset) {
    const resolved = validatePresetSwitch(profile, a, targetPreset, session.preset.permission)
    const view =
      !lastPreset && Array.isArray(startData?.modelSettings) && startData.modelSettings.length > 0
        ? {
            ...resolved.view,
            model: {
              ...resolved.view.model,
              route: { ...session.preset.model.route },
              id: { ...session.preset.model.id },
              thinking: { ...session.preset.model.thinking },
              contextWindow: { ...session.preset.model.contextWindow },
            },
          }
        : resolved.view
    applyPresetInMemory(session, view)
  }
  // Latest switch per slot across the whole ledger, not a 200-row window: a busy slot must not
  // push a quiet slot's last switch out of the restore set. Model rows at or before the last
  // preset are already superseded by that preset's view.
  for (const [slot, rec] of latestPerSlot) {
    if (lastPresetSeq !== undefined && rec.seq <= lastPresetSeq) continue
    const to = rec.to
    if (
      session.preset.model.route[slot] === to.route &&
      session.preset.model.id[slot] === to.model &&
      session.preset.model.thinking[slot] === to.thinking &&
      session.preset.model.contextWindow?.[slot] === to.contextWindow
    )
      continue
    // Restore the durable selection even when its account was removed. Opening history must
    // remain possible; new switches and inference still validate the current model catalogue.
    applyModelInMemory(session, slot, to)
  }
}

async function latestModelSwitchPerSlot(
  session: HostSession,
  afterSeq?: number,
): Promise<Map<string, { seq: number; to: ModelTo }>> {
  const latestPerSlot = new Map<string, { seq: number; to: ModelTo }>()
  const fromSeq = afterSeq !== undefined ? afterSeq + 1 : undefined
  let toSeq: number | undefined
  for (;;) {
    if (fromSeq !== undefined && toSeq !== undefined && toSeq < fromSeq) break
    const page = await session.scan({
      type: 'x/core/model-switch',
      order: 'desc',
      limit: MODEL_SWITCH_PAGE,
      ...(fromSeq === undefined ? {} : { fromSeq }),
      ...(toSeq === undefined ? {} : { toSeq }),
    })
    for (const row of page) {
      if (afterSeq !== undefined && row.seq <= afterSeq) continue
      const d = row.data as { slot: string; to: ModelTo }
      if (!latestPerSlot.has(d.slot)) latestPerSlot.set(d.slot, { seq: row.seq, to: d.to })
    }
    if (page.length < MODEL_SWITCH_PAGE) break
    const oldest = page[page.length - 1]
    if (!oldest || oldest.seq <= (fromSeq ?? 1)) break
    toSeq = oldest.seq - 1
  }
  return latestPerSlot
}

function applyPresetInMemory(session: HostSession, view: HostSession['preset']): void {
  session.preset = view
  session.d.runtime.preset = view
}

function applyModelInMemory(session: HostSession, slot: string, to: ModelTo): void {
  const view = {
    ...session.preset,
    model: {
      ...session.preset.model,
      route: { ...session.preset.model.route, [slot]: to.route },
      id: { ...session.preset.model.id, [slot]: to.model },
      thinking: { ...session.preset.model.thinking, [slot]: to.thinking },
      contextWindow: { ...session.preset.model.contextWindow, [slot]: to.contextWindow },
    },
  }
  applyPresetInMemory(session, view)
}
