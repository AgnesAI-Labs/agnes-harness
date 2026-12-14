// Small shared types: `tool.ts`, `extension.ts`, `hooks.ts` and `slots.ts` import from here,
// keeping one definition of `Seq`, `SessionRef`, `LeaseView` and `Logger` across the repository.
import type { JsonValue } from '@agnes/protocol'

export type JsonSchema = { [key: string]: JsonValue }
export type Seq = number
export type SessionKey = string
export type Disposer = () => void
export type Bytes = Uint8Array
export type TelemetryConsent = 'DISABLED' | 'LOCAL' | 'ANON' | 'FULL'

export interface SessionRef {
  readonly key: SessionKey
  readonly lane: string
  /** Canonical workspace identity selected by the Host for this session. Use for workspace-owned state, policy and config, even when execution cwd differs. Data only, never authority. */
  readonly workspaceRoot: string
  /** Session access-mode hint for tool prechecks; filesystem ports independently enforce authority. */
  readonly fullAccess?: boolean
  readonly turn?: number
  readonly step?: number
  /** Host-resolved once when the session hook port is created; absent on older hosts. */
  readonly telemetryConsent?: TelemetryConsent
  /** True when a profile-local consent change must be audited as this session starts. */
  readonly telemetryConsentPendingAudit?: boolean
  /**
   * Host-resolved owner of the session, from the same source as session history. Absent when
   * unknown, never empty. Data about the session, not an authorization grant by itself.
   */
  readonly principal?: string
}

export interface LeaseView {
  /**
   * ISO timestamp. For a row-bound lease this is a far-future sentinel: the lease really ends when
   * it is revoked or its row is unloaded, so do not schedule work against it.
   */
  readonly expiresAt: string
  readonly scope: {
    readonly services?: readonly string[]
    readonly projections?: readonly string[]
    readonly events?: boolean
    readonly slots?: readonly string[]
    readonly toolPrefix?: string
  }
  readonly budget: { readonly remaining: number } // Number of execute calls.
}

export type Logger = Record<'debug' | 'info' | 'warn' | 'error', (msg: string, fields?: JsonValue) => void>

// The private stand-in this package carried is gone: protocol defines ArtifactRef in
// session-v1.json and puts it on its root export surface, so the authoritative shape is imported
// rather than restated. Two definitions of one wire shape drift without anything going red.
export type { ArtifactRef } from '@agnes/protocol'

// Read-only platform facts every extension may see at every moment (spec 2026-09-15 §4 row 9).
// Plain data on purpose: it crosses the isolated JSON boundary unchanged, and a hook or a factory
// gets exactly this - no probe, no method - so the same type serves in-process and isolated alike.
export type PlatformFacts = Readonly<{
  shell: 'posix' | 'powershell'
  fs: Readonly<{ caseSensitive: boolean; pathSep: string }>
  terminal: Readonly<{ color: boolean; width?: number }>
}>
export type CapabilityReport = Readonly<{
  level: 'full' | 'partial' | 'unavailable'
  scope: readonly string[]
  reason?: string
}>
/** Tool and service time add the live capability probe; the facts themselves are the same object shape. */
export interface PlatformView extends PlatformFacts {
  capability(id: string): CapabilityReport
}
// Structurally identical to core's Enforcement; restated here because this package never imports
// core (the dependency runs the other way) and a tool needs the shape to read the answer.
export type SandboxEnforcement = Readonly<{
  level: 'full' | 'partial' | 'none'
  scope: readonly ('file' | 'network' | 'process')[]
  /**
   * Names the exact partial contract behind `level: 'partial'`; absent for every other enforcement.
   * Only the Host's own local provider applies this contract. A provider registration may carry a
   * well-formed one, but the Host drops it from any other provider's report.
   */
  boundary?: WindowsWriteBoundary
}>

/**
 * The closed Windows contract: writes are limited by file ACLs, reads and network are not isolated,
 * and the process tree is owned by a job object. Any other shape is not this contract.
 */
export type WindowsWriteBoundary = Readonly<{
  contract: 'windows-write-restricted-v1'
  fileWrite: 'acl-partial'
  fileRead: 'unrestricted'
  network: 'unrestricted'
  processTree: 'job-object'
}>
