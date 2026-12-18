import type { ThinkingLevel } from '@agnes/protocol'

export interface PrimaryModelSnapshot {
  readonly route: string
  readonly model: string
  /** Only explicit settings, not the provider's implicit default. */
  readonly thinking?: ThinkingLevel
}

/** Conversation-capable, credentialed route. Never includes credentials or request headers. */
export interface AvailableSessionModel {
  readonly route: string
  readonly id: string
  readonly name: string
  readonly provider?: string
  readonly authType?: string
  readonly isAccountPrimary?: boolean
  readonly reasoning: boolean
  readonly input: readonly ('text' | 'image')[]
  readonly thinkingLevels: readonly ThinkingLevel[]
  readonly defaultThinking?: ThinkingLevel
  readonly contextWindow: number
  readonly cost: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
  }
  readonly pricingUnknown?: boolean
}

/** Invocation-scoped Host grant. Profile services may only call catalog(). */
export interface SessionModelControlPort {
  current(): PrimaryModelSnapshot
  catalog(): readonly AvailableSessionModel[]
  /** Top-level session only, at session_start, before_step, tool execution or turn_stopping.
   * Pass null to clear explicit thinking. Unsupported contexts fail with E_UNSUPPORTED. */
  setPrimary(input: {
    route: string
    model: string
    thinking?: ThinkingLevel | null
  }): Promise<PrimaryModelSnapshot>
}
