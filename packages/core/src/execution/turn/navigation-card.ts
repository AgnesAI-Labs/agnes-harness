import type { EventInput } from '@agnes/core-common/types'
import {
  isValidNavigationCardPackageId,
  turnNavigationCardEvent,
} from '@agnes/core-ledger/log/navigation-card'
import type { ToolResult } from '@agnes/extension-api'
import { type NavigationCardParseResult, parseNavigationCardPayload } from '@agnes/protocol'
import type { RegisteredTool } from '../../registry/tools.js'
import type { SessionImpl } from '../../step/session.js'
import type { PlannedCall } from './tools.js'

const MCP_OWNER_PATTERN = /^agnes\/mcp-[a-z0-9-]+-[a-f0-9]{8}$/

export type ExtractedToolNavigationCard =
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

/**
 * Inspect, validate, and clone `result.details.navigationCard` BEFORE `afterToolResult` hooks run.
 * Cloning the validated payload ensures hooks can neither forge nor mutate a captured card in place.
 */
export function extractRawToolNavigationCard(result: ToolResult): ExtractedToolNavigationCard {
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
    const parsed = parseNavigationCardPayload(descriptor.value)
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

export type ToolNavigationCardCapture = {
  readonly session: SessionImpl
  readonly def: RegisteredTool
  readonly call: Pick<PlannedCall, 'toolUseId' | 'name' | 'argsSeq'>
  readonly raw: ExtractedToolNavigationCard
  readonly failed: boolean
  readonly cancelled: boolean
  readonly deferred: string | undefined
  readonly settledDispatchPhase: 'may_have_sent' | 'responded'
  readonly rawResult: ToolResult
  readonly recordedResult: ToolResult
}

/** Build the optional `x/core/turn-navigation-card` side-row for an eligible trusted plugin tool call. */
export function toolNavigationCardEvent(input: ToolNavigationCardCapture): EventInput | undefined {
  const {
    session,
    def,
    call,
    raw,
    failed,
    cancelled,
    deferred,
    settledDispatchPhase,
    rawResult,
    recordedResult,
  } = input
  if (!raw.present) return undefined
  if (
    failed ||
    cancelled ||
    deferred !== undefined ||
    settledDispatchPhase !== 'responded' ||
    rawResult.isError === true ||
    recordedResult.isError === true
  )
    return undefined
  if (
    def.source.trust !== 'trusted' ||
    isMcpToolDef(def) ||
    !isValidNavigationCardPackageId(def.packageIdentity)
  )
    return undefined
  if (!raw.parsed.ok) {
    session.d.logger.debug('ignored invalid tool navigation card', {
      tool: call.name,
      toolUseId: call.toolUseId,
      packageId: def.packageIdentity,
      reason: raw.parsed.reason,
    })
    return undefined
  }
  return turnNavigationCardEvent(session.d.actor, session.lane, {
    packageId: def.packageIdentity,
    source: { kind: 'tool', toolUseId: call.toolUseId, callSeq: call.argsSeq },
    card: raw.parsed.value,
  })
}

/** Concise batch helper for `approveAndExecute` after success/dispatch gates have already been checked. */
export function toolNavigationCardRows(
  session: SessionImpl,
  def: RegisteredTool,
  call: Pick<PlannedCall, 'toolUseId' | 'name' | 'argsSeq'>,
  raw: ExtractedToolNavigationCard,
): EventInput[] {
  if (!raw.present) return []
  if (
    def.source.trust !== 'trusted' ||
    isMcpToolDef(def) ||
    !isValidNavigationCardPackageId(def.packageIdentity)
  )
    return []
  if (!raw.parsed.ok) {
    session.d.logger.debug('ignored invalid tool navigation card', {
      tool: call.name,
      toolUseId: call.toolUseId,
      packageId: def.packageIdentity,
      reason: raw.parsed.reason,
    })
    return []
  }
  return [
    turnNavigationCardEvent(session.d.actor, session.lane, {
      packageId: def.packageIdentity,
      source: { kind: 'tool', toolUseId: call.toolUseId, callSeq: call.argsSeq },
      card: raw.parsed.value,
    }),
  ]
}
