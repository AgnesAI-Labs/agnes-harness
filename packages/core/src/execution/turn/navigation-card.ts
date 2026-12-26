import type { EventInput } from '@agnes/core-common/types'
import {
  isValidNavigationCardPackageId,
  turnNavigationCardEvent,
} from '@agnes/core-ledger/log/navigation-card'
import type { ToolResult } from '@agnes/extension-api'
import {
  type NavigationCardParseResult,
  parseNavigationCardPayload,
  parseNavigationCardProjection,
} from '@agnes/protocol'
import type { UiComponentDeclaration } from '@agnes/protocol/gen/extension-manifest'
import type { RegisteredTool } from '../../registry/tools.js'
import type { SessionImpl } from '../../step/session.js'
import type { PlannedCall } from './tools.js'

export type UiComponentDeclarationsLookup = (packageId: string) => readonly UiComponentDeclaration[]

const MCP_OWNER_PATTERN = /^agnes\/mcp-[a-z0-9-]+-[a-f0-9]{8}$/

export type ToolNavigationCardSnapshot =
  | { readonly present: false }
  | { readonly present: true; readonly parsed: NavigationCardParseResult }

function isMcpToolDef(def: RegisteredTool): boolean {
  return (
    def.name.startsWith('mcp__') ||
    MCP_OWNER_PATTERN.test(def.source.source) ||
    def.source.source.startsWith('agnes/mcp-') ||
    def.source.source.startsWith('mcp:')
  )
}

export function snapshotToolNavigationCard(result: ToolResult): ToolNavigationCardSnapshot {
  try {
    const details = result.details
    if (details === null || typeof details !== 'object' || Array.isArray(details)) return { present: false }
    const descriptor = Object.getOwnPropertyDescriptor(details, 'navigationCard')
    if (!descriptor) return { present: false }
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      return {
        present: true,
        parsed: { ok: false, reason: 'details.navigationCard must be an enumerable data property' },
      }
    }
    if (descriptor.value === undefined) return { present: false }
    const parsed = parseNavigationCardProjection(descriptor.value)
    return {
      present: true,
      parsed: parsed.ok ? { ok: true, value: structuredClone(parsed.value) } : parsed,
    }
  } catch {
    return {
      present: true,
      parsed: { ok: false, reason: 'failed to inspect details.navigationCard' },
    }
  }
}

export function toolNavigationCardRows(
  session: SessionImpl,
  def: RegisteredTool,
  call: Pick<PlannedCall, 'toolUseId' | 'name' | 'argsSeq'>,
  snapshot: ToolNavigationCardSnapshot,
): EventInput[] {
  if (!snapshot.present) return []
  if (
    def.source.trust !== 'trusted' ||
    isMcpToolDef(def) ||
    !isValidNavigationCardPackageId(def.packageIdentity)
  )
    return []
  if (!snapshot.parsed.ok) {
    session.d.logger.debug('ignored invalid tool navigation card', {
      tool: call.name,
      toolUseId: call.toolUseId,
      packageId: def.packageIdentity,
      reason: snapshot.parsed.reason,
    })
    return []
  }
  const component = snapshot.parsed.value.surface.components[0]
  const isCustom = Boolean(component && 'fallback' in component)
  let authorized: NavigationCardParseResult
  if (!isCustom) {
    authorized = parseNavigationCardPayload(snapshot.parsed.value)
  } else {
    let declarations: readonly UiComponentDeclaration[] = []
    try {
      declarations = session.d.uiComponentDeclarations?.(def.packageIdentity) ?? []
    } catch {
      declarations = []
    }
    authorized = parseNavigationCardPayload(snapshot.parsed.value, { declarations })
  }
  if (!authorized.ok) {
    session.d.logger.debug('ignored invalid tool navigation card', {
      tool: call.name,
      toolUseId: call.toolUseId,
      packageId: def.packageIdentity,
      reason: authorized.reason,
    })
    return []
  }
  return [
    turnNavigationCardEvent(session.d.actor, session.lane, {
      packageId: def.packageIdentity,
      source: { kind: 'tool', toolUseId: call.toolUseId, callSeq: call.argsSeq },
      card: authorized.value,
    }),
  ]
}
