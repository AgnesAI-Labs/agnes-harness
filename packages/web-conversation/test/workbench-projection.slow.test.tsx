/** @vitest-environment happy-dom */
import {
  META_KEY,
  rpcError,
  type SessionWorkspaceChangesResult,
  type SessionWorkspaceEntry,
  type UITimeline,
} from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
import { createCatalogTranslator, renderRegion, unmountRegion } from '@agnes/web-ui'
import { expect, it, vi } from 'vitest'
import { createLiveProjection } from '../src/live-projection.js'
import { ChangesPanel } from '../src/workbench/changes-panel.js'
import { workbenchSessionView } from '../src/workbench/file-read-scope.js'
import { FilesPanel } from '../src/workbench/files-panel.js'
import { workbenchLocaleCatalog } from '../src/workbench/locales.js'
import { changesCount } from '../src/workbench/tab-counts.js'
import { act } from './workbench-act.js'

const ns = '_agnes/v1/session.'
const root = '/synthetic'
const observedAt = '2026-12-23T00:00:00Z'
const revision = 'a'.repeat(64)
const tracked = 'tracked.txt'
const created = 'created.txt'
const external = 'external.txt'
const cutIntervalMs = 50
const changesPollMs = 3_000
const projectionNode = {
  kind: 'assistant',
  id: 'assistant',
  effectId: 'inference',
  text: '',
  streaming: true,
  seq: 10,
} satisfies UITimeline['nodes'][number]
const t = createCatalogTranslator(workbenchLocaleCatalog, 'en')
type Panel = 'files' | 'changes' | 'badge'

async function withWorkbench(
  panel: Panel,
  check: (fixture: Awaited<ReturnType<typeof workbench>>) => Promise<void>,
) {
  vi.useFakeTimers()
  localStorage.clear()
  try {
    const fixture = await workbench(panel)
    try {
      await fixture.start()
      await check(fixture)
    } finally {
      await fixture.close()
    }
  } finally {
    vi.useRealTimers()
  }
}

async function workbench(panel: Panel) {
  const calls = { list: 0, marks: 0, count: 0, full: 0, read: 0 }
  const errors: unknown[] = []
  let upto = 10
  let patches = 0
  let projected: UITimeline | undefined
  let entries: SessionWorkspaceEntry[] = [{ name: tracked, kind: 'file', git: 'modified' }]
  let reviewed = [tracked]
  let refused = false
  let changesRefused = false
  let previewText = 'text'
  let holdFileReads: Promise<void> | undefined
  let holdChangeReads: Promise<void> | undefined
  const timeline = (): UITimeline => ({
    sessionId: 's',
    generation: 1,
    upto,
    opState: null,
    nodes: [projectionNode],
    turns: [],
  })
  const full = (): SessionWorkspaceChangesResult => ({
    scope: 'session',
    revision,
    fromSeq: 1,
    toSeq: upto,
    observedAt,
    turn: 1,
    truncated: false,
    unrecorded: false,
    files: reviewed.map((path) => ({
      path,
      kind: path === created ? 'added' : 'modified',
      basis: 'session',
      diffStatus: 'available',
      freshness: 'current',
      afterRevision: revision,
      currentRevision: revision,
      effects: [
        {
          callSeq: 2,
          receiptSeq: 3,
          resultSeq: 4,
          toolUseId: 'write-1',
          tool: 'write',
          turn: 1,
          observedAt,
          decisionId: 'decision-1',
          enforcement: 'full',
        },
      ],
    })),
  })
  let endNotifications!: () => void
  const disconnected = new Promise<void>((resolve) => {
    endNotifications = resolve
  })
  const client = createClient({
    journal: memoryJournal(),
    transport: {
      kind: 'inproc',
      endpoint: {
        notifications: {
          async *[Symbol.asyncIterator]() {
            await disconnected
            yield* []
          },
        },
        async close() {
          endNotifications()
        },
        async handle(request) {
          if (!('method' in request) || !('id' in request)) return
          const { id, method, params } = request
          const ok = (result: unknown) => ({ jsonrpc: '2.0' as const, id, result })
          const denied = { jsonrpc: '2.0' as const, id, error: rpcError('CAPABILITY_DENIED') }
          switch (method) {
            case 'initialize':
              return ok({
                protocolVersion: 1,
                agentCapabilities: { _meta: { [META_KEY]: { workspaceChangeSummary: true } } },
              })
            case 'session/new':
              return ok({ sessionId: 's' })
            case `${ns}attach`:
              return ok({ lastSeq: upto, generation: 1, resolvedProfileHash: null })
            case `${ns}projectUIOpening`:
              return ok({
                timeline: timeline(),
                history: { hasEarlier: false, startIndex: 0, totalNodes: 1 },
              })
            case `${ns}projectUIPatch`:
              patches++
              return ok({
                kind: 'patch',
                patch: {
                  from: (params as { after: number }).after,
                  sessionId: 's',
                  generation: 1,
                  upto,
                  opState: null,
                  totalNodes: 1,
                  changes: [],
                  turnChanges: [],
                },
              })
            case `${ns}workspace.list`: {
              calls.list++
              if (refused) return denied
              const response = ok({
                path: '',
                entries,
                truncated: false,
                gitStatus: 'available',
                revision,
                observedAt,
              })
              await holdFileReads
              return response
            }
            case `${ns}workspace.read`:
              calls.read++
              if (refused) return denied
              await holdFileReads
              return ok({
                path: tracked,
                text: previewText,
                size: previewText.length,
                binary: false,
                truncated: false,
                revision,
                observedAt,
              })
            case `${ns}workspace.changeSummary`: {
              const { mode } = params as { mode: 'marks' | 'count' }
              calls[mode]++
              if (refused || changesRefused) return denied
              const coverage = { mode, count: reviewed.length, truncated: false, unrecorded: false }
              const response = ok(
                mode === 'count'
                  ? coverage
                  : { ...coverage, files: full().files.map(({ path, kind }) => ({ path, kind })) },
              )
              await holdChangeReads
              return response
            }
            case `${ns}workspace.changes`: {
              calls.full++
              if (refused || changesRefused) return denied
              const { scope = 'session' } = params as { scope?: 'session' | 'turn' }
              const response = ok({ ...full(), scope })
              await holdChangeReads
              return response
            }
            default:
              throw new Error(`Unexpected method ${method}`)
          }
        },
      },
    },
  })
  const session = await client.session.new({ cwd: root })
  await session.attach({ cursor: { fromSeq: upto, generation: 1 }, filter: { preview: true } })
  const view = workbenchSessionView(session)
  const surface = document.body.appendChild(document.createElement('div'))
  const host = surface.appendChild(document.createElement('div'))
  const header = surface.appendChild(document.createElement('div'))
  header.id = 'workbench-projection-header'
  const context = () => ({
    t,
    data: {
      session: view,
      timeline: projected,
      workspace: { path: root, name: 'Synthetic' },
      mention: vi.fn(),
    },
  })
  const render = () => {
    if (panel === 'badge') {
      changesCount.read(context())
    } else {
      renderRegion(
        host,
        panel === 'files' ? (
          <FilesPanel context={context()} headerId={header.id} />
        ) : (
          <ChangesPanel context={context()} />
        ),
      )
    }
  }
  const live = createLiveProjection(session, client, {
    timeline(value) {
      projected = value
      render()
    },
    stream(value) {
      projected = value
    },
    event: () => undefined,
    error: (error) => errors.push(error),
  })
  const stopCount = panel === 'badge' ? changesCount.subscribe(() => undefined) : () => undefined
  const tick = async (write: () => void) =>
    act(async () => {
      write()
      await vi.advanceTimersByTimeAsync(cutIntervalMs)
    })
  const event = (type: string, data: unknown) => {
    upto++
    session.onNotification(`${ns}event`, {
      sessionId: session.id,
      event: {
        seq: upto,
        ts: observedAt,
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
        type,
        data,
        ...(type.startsWith('x/') ? { ignorable: true } : {}),
        actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: type.startsWith('x/') ? 'ext:agnes/tools-core' : 'model',
        trust: 'trusted',
      },
      _meta: {
        [META_KEY]: { promptTurnId: '1', eventSequence: upto, generation: 1, lane: 'main', phase: 'event' },
      },
    })
  }
  return {
    calls,
    errors,
    start: () => act(async () => live.start()),
    cut: () => projected?.upto,
    patches: () => patches,
    badge: () => changesCount.read(context()),
    row: (path: string) =>
      host.querySelector<HTMLElement>(`[data-testid=workspace-file][data-path="${path}"]`),
    fileRevision: () => host.querySelector<HTMLElement>('[data-testid=file-meta] time')?.title,
    text: () => host.textContent,
    click: (selector: string) =>
      act(async () => {
        const button = surface.querySelector<HTMLElement>(selector)
        if (!button) throw new Error(`Missing button ${selector}`)
        button.click()
      }),
    preview: () =>
      act(async () => {
        session.onNotification(`${ns}preview`, {
          sessionId: session.id,
          lane: 'main',
          effectId: projectionNode.effectId,
          stream: 'text',
          offset: 0,
          delta: 'preview',
        })
        expect(projected?.nodes[0]).toMatchObject({ text: 'preview' })
        // A controls render can read the current overlay even though preview itself only paints the transcript.
        render()
      }),
    sameCut: () => tick(live.refresh),
    textCut: () =>
      tick(() =>
        event('assistant/message', { content: [{ type: 'text', text: 'answer' }], stopReason: 'end_turn' }),
      ),
    edit: () =>
      tick(() => {
        entries = [...entries, { name: created, kind: 'file', git: 'untracked' }]
        reviewed = [...reviewed, created]
        event('x/agnes/tools-core/file-change', { path: created })
      }),
    externalEdit() {
      entries = [
        { name: tracked, kind: 'file', git: 'modified' },
        { name: external, kind: 'file', git: 'untracked' },
      ]
      reviewed = []
      previewText = 'edited elsewhere'
    },
    setRefused: (next: boolean) => {
      refused = next
    },
    setChangesRefused(next: boolean) {
      changesRefused = next
    },
    holdChanges() {
      let release!: () => void
      holdChangeReads = new Promise<void>((resolve) => {
        release = resolve
      })
      return () => {
        holdChangeReads = undefined
        release()
      }
    },
    holdFiles() {
      let release!: () => void
      holdFileReads = new Promise<void>((resolve) => {
        release = resolve
      })
      return () => {
        holdFileReads = undefined
        release()
      }
    },
    focus: () => act(async () => window.dispatchEvent(new Event('focus'))),
    reopen: () => act(async () => live.resync()),
    async close() {
      stopCount()
      await act(async () => unmountRegion(host))
      surface.remove()
      await live.stop()
      await client.close()
    },
  }
}

it('retires the directory and active preview on a fresh opening at the same cut', async () => {
  await withWorkbench('files', async (w) => {
    const before = { ...w.calls }
    await w.preview()
    expect(w.calls).toEqual(before)
    expect(w.row(tracked)).not.toBeNull()
    await w.click(`[data-path="${tracked}"]`)
    expect(w.fileRevision()).toBe(revision)

    const release = w.holdFiles()
    await w.click('[aria-label="Refresh workspace files"]')
    expect(w.calls).toMatchObject({ list: 2, read: 2 })
    w.setRefused(true)
    await w.reopen()
    expect(w.cut()).toBe(10)
    expect(w.calls).toMatchObject({ list: 3, read: 3 })
    await act(async () => release())
    expect(w.row(tracked)).toBeNull()
    expect(w.fileRevision()).toBeUndefined()

    w.setRefused(false)
    await w.reopen()
    expect(w.cut()).toBe(10)
    expect(w.row(tracked)).not.toBeNull()
    expect(w.fileRevision()).toBe(revision)
    expect(w.calls).toMatchObject({ list: 4, read: 4 })
    expect(w.errors).toEqual([])
  })
})

it.each([
  ['files', 'session'],
  ['badge', 'session'],
  ['changes', 'session'],
  ['changes', 'turn'],
] as const)(
  're-reads %s (%s scope) on a same-cut opening while an obsolete changes read is in flight',
  async (panel, scope) => {
    await withWorkbench(panel, async (w) => {
      if (scope === 'turn') await w.click('[data-testid=changes-scope-turn]')
      const show = () =>
        panel === 'files'
          ? (w.row(tracked)?.querySelector('[data-testid=file-change-badge]')?.getAttribute('data-kind') ??
            undefined)
          : panel === 'badge'
            ? w.badge()
            : w.text()?.includes(tracked)
      const present = panel === 'files' ? 'modified' : panel === 'badge' ? 1 : true
      const absent = panel === 'changes' ? false : undefined
      const read = panel === 'files' ? 'marks' : panel === 'badge' ? 'count' : 'full'
      expect(show()).toBe(present)
      const beforePreview = w.calls[read]
      await w.preview()
      expect(w.calls[read]).toBe(beforePreview)

      const release = w.holdChanges()
      try {
        if (panel === 'files') await w.click('[aria-label="Refresh workspace files"]')
        else if (panel === 'badge') await w.textCut()
        else await w.click('[data-testid=changes-refresh]')
        expect(w.calls[read]).toBe(beforePreview + 1)
        const cut = w.cut()

        w.setChangesRefused(true)
        await w.reopen()
        expect(w.cut()).toBe(cut)
        expect(w.calls[read]).toBe(beforePreview + 2)
        expect(show()).toBe(absent)
        await act(async () => release())
        expect(show()).toBe(absent)

        w.setChangesRefused(false)
        await w.reopen()
        expect(w.cut()).toBe(cut)
        expect(show()).toBe(present)
        expect(w.calls[read]).toBe(beforePreview + 3)
        expect(w.errors).toEqual([])
      } finally {
        release()
      }
    })
  },
)

it.each([1, 20, 200])(
  'preserves workspace observations across %i same and advancing text cuts',
  async (size) => {
    for (const panel of ['files', 'badge', 'changes'] as const) {
      await withWorkbench(panel, async (w) => {
        if (panel === 'files') await w.click(`[data-path="${tracked}"]`)
        const initial = { ...w.calls }
        for (let i = 0; i < size; i++) await w.sameCut()
        expect(w.cut()).toBe(10)
        expect(w.patches()).toBeGreaterThan(0)
        const { full: sameFull, ...same } = w.calls
        const { full: initialFull, ...initialReads } = initial
        expect(same).toEqual(initialReads)
        expect(sameFull - initialFull).toBeLessThanOrEqual(Math.floor((size * cutIntervalMs) / changesPollMs))

        for (let i = 0; i < size; i++) await w.textCut()
        expect(w.cut()).toBe(10 + size)
        expect(w.calls.full - initialFull).toBeLessThanOrEqual(
          Math.floor((2 * size * cutIntervalMs) / changesPollMs),
        )

        await w.edit()
        if (panel === 'files')
          expect(
            w.row(created)?.querySelector('[data-testid=file-change-badge]')?.getAttribute('data-kind'),
          ).toBe('added')
        if (panel === 'badge') expect(w.badge()).toBe(2)
        if (panel === 'changes') {
          await w.focus()
          expect(w.text()).toContain(created)
        }

        // No workspace event accompanies an external deletion and Git change.
        w.externalEdit()
        await w.textCut()
        if (panel === 'files') {
          expect(w.row(created)).toBeNull()
          expect(w.row(tracked)?.querySelector('[data-testid=file-change-badge]')).toBeNull()
          expect(w.row(external)?.querySelector('[data-git]')?.getAttribute('data-git')).toBe('untracked')
          expect(w.text()).toContain('edited elsewhere')
        }
        if (panel === 'badge') expect(w.badge()).toBe(0)
        if (panel === 'changes') {
          await w.focus()
          expect(w.text()).not.toContain(created)
        }
        expect(w.errors).toEqual([])
      })
    }
  },
)
