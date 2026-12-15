import type { Event, EventInput, Seq } from '@agnes/core-common/types'
import {
  type Actor,
  type NavigationCardPayload,
  type NavigationCardSource,
  parseNavigationCardPayload,
} from '@agnes/protocol'
import { scanPages } from './scan-pages.js'
import type { ScanQuery } from './storage.js'

/**
 * Navigation card metadata travels in ignorable `x/core/*` side-rows, never inside closed ledger rows
 * (`inbox`, `user/message`, `tool/result`), so earlier releases can still open and write the ledger
 * and model prompt derivation never sees card payloads.
 *
 * `x/core/inbox-navigation-card`: `{ version: 1, itemId, packageId, commandId, card }` when attaching
 * a wake card to a queued item, or `{ version: 1, itemId }` when clearing it (e.g. on edit/withdraw).
 */
export const INBOX_NAVIGATION_CARD_EVENT = 'x/core/inbox-navigation-card'
/** `{ version: 1, packageId, source, card }`, written inside an open turn for a tool or wake card. */
export const TURN_NAVIGATION_CARD_EVENT = 'x/core/turn-navigation-card'

/** Canonical package id syntax (one segment, `scope/name`, or `@scope/name`), bounded to 256 chars. */
export const NAVIGATION_CARD_PACKAGE_ID_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?)$/

export type InboxNavigationCard = {
  packageId: string
  commandId: string
  card: NavigationCardPayload
}

export type TurnNavigationCard = {
  packageId: string
  source: NavigationCardSource
  card: NavigationCardPayload
}

type MarkerRow = Pick<Event, 'type' | 'origin' | 'trust' | 'data'> & { seq: Seq }

const INBOX_CARD_KEYS = new Set(['version', 'itemId', 'packageId', 'commandId', 'card'])
const TURN_CARD_KEYS = new Set(['version', 'packageId', 'source', 'card'])

const coreRow = (event: Pick<Event, 'origin' | 'trust'>) =>
  event.origin === 'system' && event.trust === 'trusted'

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return undefined
  return value as Record<string, unknown>
}

function nonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 256
}

export function isValidNavigationCardPackageId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    NAVIGATION_CARD_PACKAGE_ID_PATTERN.test(value)
  )
}

export function parseNavigationCardSource(value: unknown): NavigationCardSource | undefined {
  const source = asPlainObject(value)
  if (!source || Object.keys(source).length !== 3) return undefined
  if (source.kind === 'tool') {
    if (
      !nonEmptyId(source.toolUseId) ||
      typeof source.callSeq !== 'number' ||
      !Number.isSafeInteger(source.callSeq) ||
      source.callSeq < 1
    )
      return undefined
    return { kind: 'tool', toolUseId: source.toolUseId, callSeq: source.callSeq }
  }
  if (source.kind === 'wake') {
    if (!nonEmptyId(source.commandId) || !nonEmptyId(source.messageId)) return undefined
    return { kind: 'wake', commandId: source.commandId, messageId: source.messageId }
  }
  return undefined
}

export function inboxNavigationCardEvent(
  actor: Actor,
  itemId: string,
  entry: InboxNavigationCard | undefined,
  lane?: string,
): EventInput {
  return {
    type: INBOX_NAVIGATION_CARD_EVENT,
    origin: 'system',
    trust: 'trusted',
    actor,
    ...(lane === undefined ? {} : { lane }),
    ignorable: true,
    data: entry
      ? {
          version: 1,
          itemId,
          packageId: entry.packageId,
          commandId: entry.commandId,
          card: entry.card,
        }
      : { version: 1, itemId },
  }
}

export function turnNavigationCardEvent(actor: Actor, lane: string, entry: TurnNavigationCard): EventInput {
  return {
    type: TURN_NAVIGATION_CARD_EVENT,
    origin: 'system',
    trust: 'trusted',
    actor,
    lane,
    ignorable: true,
    data: {
      version: 1,
      packageId: entry.packageId,
      source: entry.source,
      card: entry.card,
    },
  }
}

/**
 * The item an inbox-navigation-card row Core wrote is about, and the pending card it binds: `null`
 * for a clearing row (or a row for that item whose card failed validation), `undefined` for any
 * foreign, untrusted, or structurally unrelated row.
 */
export function inboxNavigationCardOf(
  event: MarkerRow,
): [itemId: string, entry: InboxNavigationCard | null] | undefined {
  if (event.type !== INBOX_NAVIGATION_CARD_EVENT || !coreRow(event)) return undefined
  const data = asPlainObject(event.data)
  if (data?.version !== 1 || !nonEmptyId(data.itemId)) return undefined
  const keys = Object.keys(data)
  if (
    keys.length === 5 &&
    keys.every((key) => INBOX_CARD_KEYS.has(key)) &&
    isValidNavigationCardPackageId(data.packageId) &&
    nonEmptyId(data.commandId)
  ) {
    const parsed = parseNavigationCardPayload(data.card)
    if (parsed.ok) {
      return [
        data.itemId,
        {
          packageId: data.packageId,
          commandId: data.commandId,
          card: parsed.value,
        },
      ]
    }
  }
  return [data.itemId, null]
}

/** The validated turn navigation card Core wrote on a row, or `undefined` if foreign or malformed. */
export function turnNavigationCardOf(event: MarkerRow): TurnNavigationCard | undefined {
  if (event.type !== TURN_NAVIGATION_CARD_EVENT || !coreRow(event)) return undefined
  const data = asPlainObject(event.data)
  if (data?.version !== 1) return undefined
  const keys = Object.keys(data)
  if (keys.length !== 4 || !keys.every((key) => TURN_CARD_KEYS.has(key))) return undefined
  if (!isValidNavigationCardPackageId(data.packageId)) return undefined
  const source = parseNavigationCardSource(data.source)
  if (!source) return undefined
  const parsed = parseNavigationCardPayload(data.card)
  if (!parsed.ok) return undefined
  return {
    packageId: data.packageId,
    source,
    card: parsed.value,
  }
}

/**
 * Each queued item's pending navigation card in one session, built lazily on first `get(itemId)` via
 * paged scan and kept current by `observe(rows)` on every committed append.
 */
export class NavigationCardMarkerIndex {
  private cards?: Map<string, InboxNavigationCard | null>
  private building: Promise<Map<string, InboxNavigationCard | null>> | undefined
  private pending: MarkerRow[] = []

  constructor(private readonly scan: (q: ScanQuery) => Promise<Event[]>) {}

  /** The newest Core-written card for `itemId`; `null` when cleared, `undefined` when never attached. */
  async get(itemId: string): Promise<InboxNavigationCard | null | undefined> {
    if (this.cards) return this.cards.get(itemId)
    this.building ??= this.build().catch((error: unknown) => {
      this.building = undefined
      this.pending = []
      throw error
    })
    return (await this.building).get(itemId)
  }

  /** Takes the rows of a committed batch. */
  observe(rows: readonly MarkerRow[]): void {
    const marked = rows.filter((row) => row.type === INBOX_NAVIGATION_CARD_EVENT)
    if (!marked.length) return
    if (this.cards) for (const row of marked) apply(this.cards, row)
    else if (this.building) this.pending.push(...marked)
  }

  private async build(): Promise<Map<string, InboxNavigationCard | null>> {
    const cards = new Map<string, InboxNavigationCard | null>()
    let through = 0
    for await (const page of scanPages((q) => this.scan(q), {
      type: INBOX_NAVIGATION_CARD_EVENT,
      order: 'asc',
    })) {
      for (const row of page) {
        apply(cards, row)
        through = row.seq
      }
    }
    for (const row of this.pending) if (row.seq > through) apply(cards, row)
    this.pending = []
    this.cards = cards
    return cards
  }
}

function apply(cards: Map<string, InboxNavigationCard | null>, row: MarkerRow): void {
  const marked = inboxNavigationCardOf(row)
  if (marked) cards.set(marked[0], marked[1])
}
