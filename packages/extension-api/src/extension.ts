import type { LeaseView, Logger, PlatformFacts } from './common.js'

export type TrustTier = 'builtin' | 'trusted'

/** One configured model a plugin may call. It carries no address and no credential. */
export type SideModelEntry = Readonly<{
  route: string
  model: string
  api: string
  /** The model a new conversation of this profile uses by default. Added in 5.33. */
  default?: true
  /** The route has no credential, so a call to it fails. Added in 5.33. */
  unavailable?: 'no-credential'
  /** Context window in tokens. Added in 5.33. */
  contextWindow?: number
  /** Largest output of one call in tokens; absent when the catalog does not record it. Added in 5.33. */
  maxOutputTokens?: number
}>

/** What a plugin reads through `ctx.self`: its identity, trust tier, logger, abort signal and platform facts. */
export interface ExtensionContext {
  /** Current configured models, only for release-granted side-call users. Never exposes credentials. */
  readonly sideModels?: Readonly<{
    list(): Promise<readonly SideModelEntry[]>
    /** Payload-free change notice. Subscribe before reading; unsubscribe on disposal. */
    subscribe?(listener: () => void): () => void
  }>
  readonly extId: string
  readonly version: string
  readonly trust: TrustTier
  readonly lease: LeaseView
  /** Writes to the Host audit stream on the extension channel, never to the ledger. */
  readonly log: Logger
  /** Aborted when the Host closes or the plugin is revoked. */
  readonly signal: AbortSignal
  readonly info: {
    readonly agnesVersion: string
    readonly apiVersion: string
    readonly profileName: string
    readonly preset?: string
    /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
     * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
     * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
     */
    readonly cwd?: string
    /**
     * Private directory of this plugin package in this profile, the same across package versions.
     * The Host creates it (owner-only) on first read and keeps it when the package is uninstalled.
     * Absent for built-in extensions, which keep using their profile data directory.
     */
    readonly stateDir?: string
  }
  /** Assembly-time snapshot; `terminal.width` is not live. */
  readonly platform: PlatformFacts
}
