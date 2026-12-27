import { UI_PROJECTION_MAX_BYTES, type UITimeline } from '@agnes/protocol'
import {
  type Client,
  type LedgerEvent,
  PreviewMerger,
  type Session,
  UIProjectionSync,
  type UIProjectionWindow,
} from '@agnes/sdk/browser'
import { projectionOpenings } from './workbench/projection-opening.js'

/**
 * Web opens with the last screenful or so and pages earlier records in on scroll: rendering a long
 * opening window is most of the time between choosing a session and being able to use it.
 */
export const WEB_OPENING = { maxNodes: 50, maxBytes: UI_PROJECTION_MAX_BYTES } as const
export const WEB_HISTORY_LIMIT = 100
/** Pages loaded on their own to find a pending approval that lies before the loaded window. */
export const APPROVAL_SEARCH_PAGES = 3

export type LiveProjectionSink = {
  /** An authoritative timeline from the daemon: an opening, a patch or a history page. */
  timeline(value: UITimeline, window: UIProjectionWindow): void
  /** The same timeline with streamed text laid over it locally; only the transcript needs repainting. */
  stream(value: UITimeline): void
  /** Each later ledger event, once. */
  event(event: LedgerEvent): void
  error(error: unknown): void
}

export type LiveProjection = {
  start(): Promise<void>
  stop(): Promise<void>
  refresh(): void
  resync(): Promise<void>
  loadEarlier(): Promise<boolean>
  hasEarlier(): boolean
  /** Whether the loaded window starts at the first node, so its first user message is the task's. */
  atStart(): boolean
}

type Assistant = Extract<UITimeline['nodes'][number], { kind: 'assistant' }>

// Most previews are superseded before paint. Snapshot only the overlays until a reader needs the array.
function previewSnapshot(value: UITimeline, overlays: [number, Assistant][]): UITimeline {
  const source = value.nodes
  let nodes: UITimeline['nodes'] | undefined
  return {
    ...value,
    get nodes() {
      if (!nodes) {
        nodes = source.slice()
        for (const [index, node] of overlays) nodes[index] = node
      }
      return nodes
    },
  }
}

/**
 * Drives one Web session from a bounded opening and incremental patches. Streamed text is never in
 * those: a streaming node arrives empty, tagged with its inference, and the text comes from the
 * session's previews, merged locally and laid over every timeline the daemon installs.
 */
export function createLiveProjection(
  session: Pick<Session, 'events' | 'onPreview' | 'projectUIOpening' | 'projectUIHistory' | 'projectUIPatch'>,
  connection: Pick<Client, 'connectionState' | 'on'>,
  sink: LiveProjectionSink,
): LiveProjection {
  const merger = new PreviewMerger()
  let authoritative: UITimeline | undefined
  let shown: UITimeline | undefined
  let window: UIProjectionWindow | undefined
  let opening = Symbol()
  const continuity = new Map<string, { text: string; thinking?: string }>()
  const positions = new Map<string, 'finished' | { index: number; node: Assistant }[]>()
  const overlays = new Map<number, Assistant>()

  const markOpening = (value: UITimeline): UITimeline => {
    projectionOpenings.set(value, opening)
    return value
  }

  // The SDK resets offset accounting after reconnect. Keep only the last displayed text while
  // the new authoritative opening is empty; the first fresh preview or committed result replaces it.
  const display = (value: UITimeline): UITimeline => {
    const projected = merger.apply(value)
    positions.clear()
    overlays.clear()
    let nodes: UITimeline['nodes'] | undefined
    const retained = new Set<string>()
    for (const [index, original] of value.nodes.entries()) {
      if (original.kind !== 'assistant' || original.effectId === undefined) continue
      if (!original.streaming) {
        positions.set(original.effectId, 'finished')
        continue
      }
      const matches = positions.get(original.effectId)
      if (matches !== 'finished') {
        const position = { index, node: original }
        if (matches) matches.push(position)
        else positions.set(original.effectId, [position])
      }

      const node = projected.nodes[index]
      if (node?.kind !== 'assistant') continue
      // A later terminal row with the same ID may already have retired this overlay.
      if (node !== original && merger.text(original.effectId)) overlays.set(index, node)
      if (!node.effectId || node.text || node.thinking) continue
      const previous = continuity.get(node.effectId)
      if (!previous) continue
      retained.add(node.effectId)
      nodes ??= [...projected.nodes]
      const carried = { ...node, ...previous }
      nodes[index] = carried
      overlays.set(index, carried)
    }
    for (const effectId of continuity.keys()) if (!retained.has(effectId)) continuity.delete(effectId)
    shown = nodes ? { ...projected, nodes } : projected
    return shown
  }

  const sync = new UIProjectionSync(
    session,
    {
      timeline(value, at) {
        if (at.reason === 'opening') opening = Symbol()
        window = at
        authoritative = value
        sink.timeline(markOpening(display(value)), at)
      },
      preview(p) {
        if (!merger.add(p) || !authoritative) return
        continuity.delete(p.effectId)
        const matches = positions.get(p.effectId)
        if (!matches) return
        // The SDK remembers only a bounded set of finished IDs; let apply retire stale previews again.
        if (matches === 'finished') {
          sink.stream(markOpening(display(authoritative)))
          return
        }
        const stream = merger.text(p.effectId)
        if (!stream) return
        for (const { index, node } of matches) {
          overlays.set(index, {
            ...node,
            text: stream.text,
            ...(stream.thinking ? { thinking: stream.thinking } : {}),
          })
        }
        shown = previewSnapshot(authoritative, [...overlays])
        sink.stream(markOpening(shown))
      },
      event: (event) => sink.event(event),
      error: (error) => sink.error(error),
    },
    {
      surface: 'web',
      opening: WEB_OPENING,
      historyLimit: WEB_HISTORY_LIMIT,
      isolate: 'share',
      openingFailure: 'reject',
      connection,
    },
  )
  // A new connection or worker generation may have ended any stream this client was following.
  const offReconnected = connection.on('reconnected', () => {
    continuity.clear()
    for (const node of shown?.nodes ?? []) {
      if (node.kind !== 'assistant' || !node.streaming || !node.effectId) continue
      if (node.text || node.thinking)
        continuity.set(node.effectId, {
          text: node.text,
          ...(node.thinking ? { thinking: node.thinking } : {}),
        })
    }
    merger.reset()
    overlays.clear()
    // A preview may precede the new opening, and finished IDs can also have streaming placeholders.
    if (!authoritative || !continuity.size) return
    for (const [index, node] of authoritative.nodes.entries()) {
      if (node.kind !== 'assistant' || !node.streaming || !node.effectId || node.text || node.thinking)
        continue
      const previous = continuity.get(node.effectId)
      if (previous) overlays.set(index, { ...node, ...previous })
    }
  })

  return {
    start: () => sync.start(),
    stop: () => {
      offReconnected()
      merger.reset()
      continuity.clear()
      positions.clear()
      overlays.clear()
      authoritative = undefined
      shown = undefined
      return sync.stop()
    },
    refresh: () => sync.refresh(),
    resync: () => sync.resync(),
    loadEarlier: () => sync.loadEarlier(),
    hasEarlier: () => window?.hasEarlier === true,
    atStart: () => window?.startIndex === 0,
  }
}

/**
 * Whether a pending approval is parked on the session while none of the loaded nodes shows it: its
 * node lies before the loaded window.
 */
export function approvalOutsideWindow(value: UITimeline): boolean {
  const ref = value.opState?.parked?.decisionRef
  if (!ref) return false
  return !value.nodes.some(
    (node) =>
      node.kind === 'approval' &&
      node.state === 'pending' &&
      node.decisionRef?.sessionId === ref.sessionId &&
      node.decisionRef.id === ref.id &&
      node.decisionRef.revision === ref.revision,
  )
}

/**
 * Loads earlier pages until the pending approval is in the window, or `limit` pages were read, or
 * there is nothing earlier. Answers whether the approval is now loaded.
 */
export async function findApproval(
  live: Pick<LiveProjection, 'loadEarlier' | 'hasEarlier'>,
  current: () => UITimeline | undefined,
  limit = Number.POSITIVE_INFINITY,
): Promise<boolean> {
  for (let page = 0; page < limit; page++) {
    const value = current()
    if (!value || !approvalOutsideWindow(value)) return value !== undefined
    if (!live.hasEarlier() || !(await live.loadEarlier())) return false
  }
  const value = current()
  return value !== undefined && !approvalOutsideWindow(value)
}
