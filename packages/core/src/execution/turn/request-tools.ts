import { CoreError } from '@agnes/core-common/types'
import { actionReviewFor, type RegistrySnapshot, resolveAutoDeferral } from '../../registry/tools.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { computerFrameRoute } from '../../request/transient-computer-frames.js'
import {
  directToolViews,
  modelVisibleTool,
  toolNamesForModel,
  toolsForModel,
} from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolArgumentsDisabled } from '../../step/tool-argument-recovery.js'
import { toolFilterRule } from '../../step/tool-filter.js'
import { disclosureRestriction } from './tool-availability.js'
import { loadedToolNames } from './tool-disclosure.js'
/** What the core contribution discloses, which is the preset's disclosure policy read as names. */
export function discloseTools(s: SessionImpl): string[] {
  const snap = s.turn?.snapshot
  if (!snap) return []
  const eager = (): string[] =>
    snap.defs
      .filter(
        (d) => modelVisibleTool(d, true) && (d.meta.deferLoading !== true || loadedToolNames(s).has(d.name)),
      )
      .map((d) => d.name)
  return eager().filter((name) => !toolArgumentsDisabled(s, name) && !disclosureRestriction(s, { name }))
}

// Narrow the model view before either assembly path computes schema bytes.
// Keep the private review, execution schema and authority on the original registration.
function nativeModelView(s: SessionImpl, snapshot: RegistrySnapshot, images: boolean): RegistrySnapshot {
  let byName: Map<string, import('../../registry/tools.js').RegisteredTool> | undefined
  for (const [name, def] of snapshot.byName) {
    if (def.executionDomain !== 'host-native-action') continue
    const review = actionReviewFor(def)
    if (!review) {
      byName ??= new Map(snapshot.byName)
      byName.delete(name)
      continue
    }
    if (
      images &&
      (name !== 'computer_use' || def.packageIdentity !== '@agnes/computer-use' || computerFrameRoute(s))
    )
      continue
    const text = review.textModelParameters?.()
    if (!text) continue
    byName ??= new Map(snapshot.byName)
    byName.set(name, {
      ...def,
      modelParameters: text,
      description: review.textModelDescription?.() ?? def.description,
    })
  }
  return byName ? { ...snapshot, byName, defs: [...byName.values()] } : snapshot
}

export function selectRequestTools(s: SessionImpl, computerUseAllowed: boolean, tools?: readonly string[]) {
  const t = s.turn!
  let snapshot = nativeModelView(s, toolsForModel(t.snapshot, computerUseAllowed), computerUseAllowed)
  if (usesLayeredAssembly(s)) {
    const requested = tools && new Set(tools)
    const defs = resolveAutoDeferral(
      [...snapshot.byName.values()].filter(
        (tool) =>
          !toolFilterRule(s.toolFilter, tool.name) &&
          !disclosureRestriction(s, tool, true) &&
          !toolArgumentsDisabled(s, tool.name) &&
          (!requested || requested.has(tool.name)),
      ),
      true,
    )
    snapshot = { ...snapshot, defs, byName: new Map(defs.map((def) => [def.name, def])) }
  }
  const coreTools = toolNamesForModel(
    (tools
      ? [...tools]
      : usesLayeredAssembly(s)
        ? snapshot.defs.map((t) => t.name)
        : discloseTools(s)
    ).filter((name) => !toolArgumentsDisabled(s, name)),
    t.snapshot,
    computerUseAllowed,
  )
  if (coreTools.some((name) => !t.snapshot.byName.has(name)))
    throw new CoreError('E_ENVELOPE', 'Request names a tool outside the frozen turn catalog')
  return {
    snapshot: directToolViews(snapshot, s.preset.model.promptSections, coreTools),
    disclosed: coreTools,
  }
}
