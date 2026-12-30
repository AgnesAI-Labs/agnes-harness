import { CoreError } from '@agnes/core-common/types'
import { actionReviewFor, type RegistrySnapshot, resolveAutoDeferral } from '../../registry/tools.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import type { PromptSection } from '../../request/contribute.js'
import { computerFrameRoute } from '../../request/transient-computer-frames.js'
import {
  modelVisibleTool,
  presetToolViews,
  toolNamesForModel,
  toolsForModel,
} from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolArgumentsDisabled } from '../../step/tool-argument-recovery.js'
import { toolFilterRule } from '../../step/tool-filter.js'
import { currentCatalogSnapshot } from './mcp-catalog.js'
import { disclosureRestriction } from './tool-availability.js'
import { loadedToolNames } from './tool-disclosure.js'

/** Embedded Hosts can omit both the prompt operation and the default composer. Filter the built-in
 * guides before freezing the catalog, using the same fixed-list choice as the tool descriptions. */
export function presetToolGuides(s: SessionImpl, sections: PromptSection[]): PromptSection[] {
  if (!s.preset.model.promptSections?.includes('tools-direct')) return sections
  return sections.filter(
    ({ source, id }) =>
      !(source === 'agnes/skills' && id === 'skills') &&
      !(source === 'agnes/session-query' && id === 'session-query'),
  )
}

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
    snapshot: presetToolViews(snapshot, s.preset, coreTools),
    disclosed: coreTools,
  }
}

/**
 * Whether the request with this selection offers a tool: its schema is listed, run_code can call it,
 * or tool_describe can load it. A closing request lists no tools at all; the turn's own selection
 * answers for it, so a note about a tool stays as it was sent.
 */
export function requestOffers(
  s: SessionImpl,
  request: { snapshot: RegistrySnapshot; disclosed: readonly string[] },
  computerUseAllowed: boolean,
): (name: string) => boolean {
  let answer: ((name: string) => boolean) | undefined
  return (name) => {
    if (!answer) {
      const { snapshot, disclosed } = request.disclosed.length
        ? request
        : selectRequestTools(s, computerUseAllowed)
      const { byName } = currentCatalogSnapshot(s, snapshot)
      const loaded = loadedToolNames(s)
      const deferred = (tool: string) => byName.get(tool)?.meta.deferLoading === true && !loaded.has(tool)
      const permitted = (tool: string) => byName.has(tool) && !disclosureRestriction(s, { name: tool }, true)
      const callable = (tool: string) =>
        !deferred(tool) && (disclosed.includes(tool) || disclosed.includes('run_code'))
      answer = (tool) =>
        permitted(tool) &&
        (deferred(tool) ? permitted('tool_describe') && callable('tool_describe') : callable(tool))
    }
    return answer(name)
  }
}
