import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FeedbackControl, Lease } from '@agnes/cua-contract'
import { expect, it, vi } from 'vitest'
import { desktopFeedback } from '../../src/runtime/feedback.js'

it('sends local preferences only during the current turn and drops late aborts', async () => {
  vi.useFakeTimers()
  const home = mkdtempSync(join(tmpdir(), 'agh-feedback-'))
  const lease = { id: 'l', connection: 'c', epoch: 3, ttlMs: 15000 }
  const events: FeedbackControl[] = []
  const control = desktopFeedback(home, {
    async feedback(bound: Lease, value: FeedbackControl) {
      expect(bound).toEqual(lease)
      events.push(value)
    },
  })
  try {
    const a = new AbortController()
    const b = new AbortController()
    await control.begin(lease, a.signal)
    expect(events.at(-1)).toMatchObject({ method: 'turn.begin', animation: true })
    const first = events[0]?.turn
    await control.begin(lease, a.signal)
    await control.begin({ ...lease }, a.signal)
    expect(events.at(-1)).toEqual({ method: 'feedback.keepAlive', turn: first })
    // Model and tool work can stall the main loop for 500 ms. Renew early
    // enough for the Helper's 650 ms deadline even after such a stall.
    const renewed = events.length
    await vi.advanceTimersByTimeAsync(125)
    expect(events.slice(renewed)).toContainEqual({ method: 'feedback.keepAlive', turn: first })
    writeFileSync(join(home, 'desktop-control-prefs.json'), '{"animations":false}', { mode: 0o600 })
    vi.advanceTimersByTime(75)
    expect(events).toContainEqual({ method: 'feedback.preference', animation: false, turn: events[0]?.turn })
    await vi.advanceTimersByTimeAsync(175)
    expect(events.at(-1)?.method).toBe('feedback.keepAlive')
    await control.begin(lease, b.signal)
    expect(events.at(-1)).toMatchObject({ method: 'turn.begin', animation: false })
    const current = events.at(-1)?.turn
    expect(current).not.toBe(events[0]?.turn)
    a.abort()
    await control.begin(lease, a.signal)
    await vi.advanceTimersByTimeAsync(250)
    expect(events.at(-1)).toEqual({ method: 'feedback.keepAlive', turn: current })
    b.abort()
    await vi.advanceTimersByTimeAsync(1000)
    expect(events.at(-1)).toEqual({ method: 'turn.end', turn: current })
    writeFileSync(join(home, 'desktop-control-prefs.json'), '{"animations":"true"}')
    await control.begin(lease, new AbortController().signal)
    expect(events.at(-1)).toMatchObject({ method: 'turn.begin', animation: false })
    control.end()
    expect(vi.getTimerCount()).toBe(0)
    const stalled = desktopFeedback(home, {
      async feedback(_, value) {
        events.push(value)
        if (value.method === 'turn.begin') await new Promise<void>(() => undefined)
      },
    })
    const opening = stalled.begin(lease, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(100)
    expect(events.at(-1)?.method).toBe('turn.end')
    await opening
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    control.end()
    vi.useRealTimers()
    rmSync(home, { recursive: true, force: true })
  }
})

it('retires the previous app connection without letting its late cleanup stop the current one', async () => {
  vi.useFakeTimers()
  const home = mkdtempSync(join(tmpdir(), 'agh-feedback-'))
  const signal = new AbortController()
  const lease = { id: 'l', connection: 'c', epoch: 3, ttlMs: 15000 }
  const old: FeedbackControl[] = []
  const next: FeedbackControl[] = []
  const connection = (events: FeedbackControl[]) =>
    desktopFeedback(home, {
      async feedback(_, value) {
        events.push(value)
      },
    })
  const a = connection(old)
  const b = connection(next)
  try {
    await a.begin(lease, signal.signal)
    await b.begin({ ...lease, connection: 'b' }, signal.signal)
    expect(old.at(-1)).toEqual({ method: 'turn.end', turn: old[0]?.turn })
    a.end()
    await vi.advanceTimersByTimeAsync(250)
    expect(old.at(-1)?.method).toBe('turn.end')
    expect(next.at(-1)?.method).toBe('feedback.keepAlive')
    signal.abort()
    expect(next.at(-1)?.method).toBe('turn.end')
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    a.end()
    b.end()
    vi.useRealTimers()
    rmSync(home, { recursive: true, force: true })
  }
})

it('shares pending admission and isolates late failures across turns', async () => {
  vi.useFakeTimers()
  const home = mkdtempSync(join(tmpdir(), 'agh-feedback-'))
  const lease = { id: 'l', connection: 'c', epoch: 3, ttlMs: 15000 }
  const events: FeedbackControl[] = []
  const admitted = Promise.withResolvers<void>()
  const heartbeat = Promise.withResolvers<void>()
  const pending = desktopFeedback(home, {
    async feedback(_, value) {
      events.push(value)
      if (value.method === 'turn.begin') await admitted.promise
      if (value.method === 'feedback.keepAlive') await heartbeat.promise
    },
  })
  try {
    const live = new AbortController()
    const start = pending.begin(lease, live.signal)
    let ready = false
    const again = pending.begin(lease, live.signal).then(() => {
      ready = true
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(ready).toBe(false)
    admitted.resolve()
    await Promise.all([start, again])
    expect(events.map((event) => event.method)).toEqual(['turn.begin'])
    await vi.advanceTimersByTimeAsync(250)
    await pending.begin(lease, new AbortController().signal)
    const current = events.at(-1)
    expect(current?.method).toBe('turn.begin')
    heartbeat.reject(Error('old connection closed'))
    await vi.advanceTimersByTimeAsync(1)
    expect(events.at(-1)).toEqual(current)
    await vi.advanceTimersByTimeAsync(250)
    expect(events.at(-1)).toEqual({ method: 'turn.end', turn: current?.turn })
    const ended = events.length
    pending.end()
    expect(events).toHaveLength(ended)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    pending.end()
    vi.useRealTimers()
    rmSync(home, { recursive: true, force: true })
  }
})

it('forwards authorized helper drawing events to the standalone animator', async () => {
  vi.useFakeTimers()
  const home = mkdtempSync(join(tmpdir(), 'agh-feedback-'))
  const lease = { id: 'l', connection: 'c', epoch: 3, ttlMs: 15000 }
  const controls: FeedbackControl[] = []
  let listener: ((event: import('@agnes/cua-contract').VisualFeedbackAction) => void) | undefined
  const requests: unknown[] = []
  const control = desktopFeedback(
    home,
    {
      async feedback(_, value) {
        controls.push(value)
      },
      onVisual(next) {
        listener = next
        return () => {
          listener = undefined
        }
      },
    },
    {
      async request(value) {
        requests.push(value)
      },
    },
  )
  try {
    const live = new AbortController()
    await control.begin(lease, live.signal)
    const turn = controls[0]?.turn
    if (!turn) throw Error('missing turn')
    listener?.({ kind: 'light', owner: 'other', window: '1' })
    listener?.({ kind: 'light', owner: turn, window: '7' })
    listener?.({
      kind: 'point',
      owner: turn,
      window: '7',
      sequence: 1,
      x: 10,
      y: 20,
      gesture: { kind: 'click', count: 1, holdMs: 0 },
    })
    listener?.({ kind: 'clear', owner: turn })
    expect(requests).toEqual([
      { method: 'light', owner: turn, window: '7' },
      {
        method: 'point',
        owner: turn,
        window: '7',
        x: 10,
        y: 20,
        gesture: { kind: 'click', count: 1, holdMs: 0 },
        timeoutMs: 10000,
      },
      { method: 'clear', owner: turn },
    ])
    live.abort()
    await Promise.resolve()
    expect(requests.at(-1)).toEqual({ method: 'clear', owner: turn })
    expect(listener).toBeUndefined()
  } finally {
    control.end()
    vi.useRealTimers()
    rmSync(home, { recursive: true, force: true })
  }
})
