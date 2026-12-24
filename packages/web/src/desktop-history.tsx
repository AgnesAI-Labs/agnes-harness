import type { UINode } from '@agnes/protocol'
import { conversationCards, type SessionService, type UiExtensionContext } from '@agnes/web-client'
import { annotateDesktopEvidence, createDesktopEvidenceImage } from '@agnes/web-ui/desktop-evidence'
import { useLayoutEffect, useState, useSyncExternalStore } from 'react'

type Tool = Extract<UINode, { kind: 'tool' }>
type Props = { session: SessionService; node: Tool; t: UiExtensionContext['t'] }
type Source = Parameters<typeof createDesktopEvidenceImage>[0]

async function request(selection: string, signal: AbortSignal) {
  const response = await fetch('/api/desktop-evidence', {
    method: 'POST',
    cache: 'no-store',
    mode: 'same-origin',
    redirect: 'error',
    credentials: 'omit',
    headers: { 'X-AGH-Selection': selection },
    signal,
  })
  if (!response.ok || response.headers.get('cache-control') !== 'no-store') throw Error('Unavailable')
  return response
}

// Share one same-origin stream per mounted session, never a pixel cache.
type Watch = { abort: AbortController; listeners: Set<() => void>; ready: Promise<void> }
const streams = new WeakMap<SessionService, Watch>()
function watch(session: SessionService, revoke: () => void) {
  let state = streams.get(session)
  if (!state) {
    const abort = new AbortController()
    const listeners = new Set<() => void>()
    const ready = request('watch', abort.signal).then(async (response) => {
      const reader = response.body?.getReader()
      if (!reader || (await reader.read()).done) throw Error('Unavailable')
      void reader.read().then(lost, lost)
    })
    function lost() {
      if (abort.signal.aborted) return
      streams.delete(session)
      abort.abort()
      for (const listener of [...listeners]) listener()
    }
    state = { abort, listeners, ready }
    streams.set(session, state)
    void ready.catch(lost)
  }
  const active = state
  active.listeners.add(revoke)
  return {
    ready: active.ready,
    close() {
      active.listeners.delete(revoke)
      if (!active.listeners.size) {
        if (streams.get(session) === active) streams.delete(session)
        active.abort.abort()
      }
    },
  }
}

function viewer(
  snapshot: Record<string, unknown>,
  seq: number,
  ref: string,
  t: Props['t'],
  revoked: AbortSignal,
) {
  const read: Source['read'] = async ({ phase, variant, markers }, signal) => {
    const combined = AbortSignal.any([revoked, signal])
    const response = await request([seq, ref, phase, variant, Number(markers)].join('/'), combined)
    if (response.headers.get('content-type') !== 'image/png') throw Error('Unavailable')
    let bytes = new Uint8Array(await response.arrayBuffer())
    try {
      combined.throwIfAborted()
      const regions = response.headers.get('x-agh-regions')
      if (markers && variant === 'detail' && regions) {
        const marked = await annotateDesktopEvidence(bytes, regions, combined)
        bytes.fill(0)
        bytes = marked
        combined.throwIfAborted()
      }
      return { bytes, mime: 'image/png', expiresAt: response.headers.get('x-agh-expires') ?? '' }
    } catch (error) {
      bytes.fill(0)
      throw error
    }
  }
  return {
    supportsMarkers: snapshot.markers === true,
    Image: createDesktopEvidenceImage({ read, t, revoked }),
    getSnapshot: () => (revoked.aborted ? undefined : snapshot),
    subscribe(listener: () => void) {
      revoked.addEventListener('abort', listener)
      return () => revoked.removeEventListener('abort', listener)
    },
  }
}

export default function DesktopHistory({ session, node, t }: Props) {
  const state = useSyncExternalStore(session.readiness.subscribe, session.readiness.getSnapshot)
  useSyncExternalStore(conversationCards.subscribe, conversationCards.getSnapshot)
  const registration = conversationCards.get('agh-desktop-activity')
  const [data, set] = useState<{ payload: unknown; extId: string; viewer: ReturnType<typeof viewer> }>()
  const { seq, toolUseId, resultSeq } = node
  useLayoutEffect(() => {
    if (
      !resultSeq ||
      resultSeq <= seq ||
      !registration ||
      !state.sessionId ||
      (state.status !== 'ready' && state.status !== 'history-only')
    )
      return
    const lifetime = new AbortController()
    const signal = lifetime.signal
    const subscription = watch(session, () => lifetime.abort())
    const stop = session.readiness.subscribe(() => {
      if (session.readiness.getSnapshot() !== state) lifetime.abort()
    })
    async function load() {
      await subscription.ready
      const { snapshot, fill } = await (await request(String(seq), signal)).json()
      signal.throwIfAborted()
      if (
        snapshot.session !== state.sessionId ||
        snapshot.callSeq !== seq ||
        snapshot.toolUseId !== toolUseId ||
        snapshot.ref !== fill.payload.desktopRecord.ref ||
        snapshot.revision !== fill.payload.desktopRecord.revision ||
        fill.extId !== 'ext:agnes.computer-use/main'
      )
        return
      set({
        payload: fill.payload,
        extId: fill.extId,
        viewer: viewer(snapshot, seq, snapshot.ref, t, signal),
      })
    }
    void load().catch(() => lifetime.abort())
    return () => {
      stop()
      subscription.close()
      lifetime.abort()
      set(undefined)
    }
  }, [session, state, seq, toolUseId, resultSeq, registration, t])
  if (!registration || !data) return null
  const card = { kind: 'tool-inline', data: { node, payload: data.payload, extId: data.extId } }
  const context = { session, t, desktopViewer: data.viewer }
  const Component = registration.component
  return registration.matches(card) ? <Component context={context} card={card} /> : null
}
