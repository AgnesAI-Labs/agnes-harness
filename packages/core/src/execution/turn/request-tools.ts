import { CoreError } from '@agnes/core-common/types'
import { resolveAutoDeferral } from '../../registry/tools.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import {
  directShellView,
  modelVisibleTool,
  toolNamesForModel,
  toolsForModel,
} from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolArgumentsDisabled } from '../../step/tool-argument-recovery.js'
import { toolFilterRule } from '../../step/tool-filter.js'
import { isUnattended } from '../../step/turn-restore.js'
import { currentCatalogSnapshot } from './mcp-catalog.js'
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

export function selectRequestTools(s: SessionImpl, computerUseAllowed: boolean, tools?: readonly string[]) {
  const t = s.turn!
  const active = currentCatalogSnapshot(s, t.snapshot)
  let snapshot = toolsForModel(active, computerUseAllowed)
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
    ).filter(
      (name) => !toolArgumentsDisabled(s, name) && (!t.snapshot.byName.has(name) || active.byName.has(name)),
    ),
    active,
    computerUseAllowed,
  )
  if (coreTools.some((name) => !active.byName.has(name)))
    throw new CoreError('E_ENVELOPE', 'Request names a tool outside the frozen turn catalog')
  return {
    snapshot: directShellView(
      snapshot,
      s.preset.model.promptSections,
      coreTools,
      s.preset.name,
      isUnattended(t),
    ),
    disclosed: coreTools,
  }
}
