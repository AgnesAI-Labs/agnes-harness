import type { EventEnvelope, ObserverGrant, ObserverPrepared, ObserverReceipt } from '@agnes/protocol'

export type ObserverChannel = 'otlp' | 'usage' | 'trajectory'
export type ActivateObserverInput = {
  channel: ObserverChannel
  destinationId: string
  expectedPolicyRevision: number
}

/** Reads committed, integrity-verified source facts; implementations enforce limits before decoding. */
export interface ObserverReadPort {
  list(
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ items: readonly { sessionId: string; lastSeq: number }[]; cursor?: string }>
  scan(
    sessionId: string,
    query: { fromSeq: number; toSeq: number; limit: number; maxBytes: number; maxEventBytes: number },
    signal: AbortSignal,
  ): Promise<{ events: readonly Readonly<EventEnvelope>[]; sourceBytes: number; nextSeq: number }>
  integrityAt(sessionId: string, seq: number, signal: AbortSignal): Promise<string>
  privacy(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ workspace?: string; privateRoots: readonly string[]; memory: boolean }>
}

/** Operations serialized by the owning session writer; no arbitrary append capability. */
export interface ObserverWriterPort {
  installRules(
    sessionId: string,
    input: { rulesVersion: string },
    signal: AbortSignal,
  ): Promise<{ seq: number; rulesDigest: string }>
  setRulesBoundary(
    sessionId: string,
    input: { rulesDigest: string; expectedPolicyRevision: number },
    signal: AbortSignal,
  ): Promise<{ seq: number }>
  bindLocalRebuild(
    sessionId: string,
    input: { rulesDigest: string },
    signal: AbortSignal,
  ): Promise<{ seq: number; fromSeq: number; toSeq: number }>
  enrollContinuation(
    sessionId: string,
    input: { expectedPolicyRevision: number; reason: 'restore' | 'copy' | 'import' | 'fork' },
    signal: AbortSignal,
  ): Promise<{ streamId: string; inheritedThrough: number }>
  activate(sessionId: string, input: ActivateObserverInput, signal: AbortSignal): Promise<ObserverGrant>
  revoke(
    sessionId: string,
    channel: ObserverChannel,
    destinationId: string,
    signal: AbortSignal,
  ): Promise<void>
  prepare(sessionId: string, manifest: ObserverPrepared, signal: AbortSignal): Promise<{ seq: number }>
  acknowledge(sessionId: string, receipt: ObserverReceipt, signal: AbortSignal): Promise<{ seq: number }>
}

export interface ObserverRetentionPort {
  pin(
    input: { sessionId: string; fromSeq: number; toSeq: number; reasonId: string },
    signal: AbortSignal,
  ): Promise<void>
  release(reasonId: string, signal: AbortSignal): Promise<void>
}

/** Injected by trusted assembly, with no client-controlled paths. */
export interface ObserverContinuityPort {
  inspect(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{
    state: 'continuous' | 'continuationRequired' | 'continuityUnavailable'
    continuityId?: string
  }>
  enroll(sessionId: string, streamId: string, signal: AbortSignal): Promise<void>
  witness(
    sessionId: string,
    input: { seq: number; integrityDigest: string; policyRevision: number },
    signal: AbortSignal,
  ): Promise<void>
}
