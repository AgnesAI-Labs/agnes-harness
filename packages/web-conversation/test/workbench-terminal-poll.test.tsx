// @vitest-environment happy-dom

import './terminal-fixture.js'
import { createHash } from 'node:crypto'
import { META_KEY, rpcError, type SessionJob, type SessionJobsReadIfChangedParams } from '@agnes/protocol'
import {
  createClient,
  inprocTransport,
  type JsonRpcRequest,
  memoryJournal,
  type RpcEndpoint,
  Session,
} from '@agnes/sdk'
import { pluginSession } from '@agnes/web-client'
import { createCatalogTranslator, renderRegion, unmountRegion } from '@agnes/web-ui'
import { expect, it, vi } from 'vitest'
import { fileReadScope, workbenchSessionView } from '../src/workbench/file-read-scope.js'
import { workbenchLocaleCatalog } from '../src/workbench/locales.js'
import { TerminalPanel } from '../src/workbench/terminal-panel.js'
import { act } from './workbench-act.js'

const ordinary = '_agnes/v1/session.jobs.read'
const conditional = '_agnes/v1/session.jobs.readIfChanged'
type JobsCapability = 'supported' | 'unsupported' | 'absent'
const terminal: SessionJob = {
  id: 't',
  owner: 'human',
  ownerSessionId: 's',
  kind: 'pty',
  command: 'bash',
  cwd: '/synthetic',
  status: 'running',
  code: null,
  truncated: false,
  stdout: '初🙂',
  stderr: '',
}

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function mountPoll(capability: JobsCapability = 'supported', initial = [terminal]) {
  const calls: { method: string; params: SessionJobsReadIfChangedParams }[] = []
  const wireBytes = { request: 0, response: 0 }
  let rows = initial
  let refusal: ReturnType<typeof rpcError> | undefined
  let detailOnly = false
  let held: Promise<void> | undefined
  let version: string | undefined
  let resized: (() => void) | undefined
  let controlHeld: Promise<void> | undefined
  let connection = deferred()
  const host = document.createElement('div')
  document.body.append(host)
  const handle: RpcEndpoint['handle'] = async (message) => {
    const { id, method, params } = message as JsonRpcRequest
    const input = params as SessionJobsReadIfChangedParams
    if (method === 'initialize') {
      const offer = (
        params as { clientCapabilities: { _meta: Record<string, { jobsReadIfChanged?: boolean }> } }
      ).clientCapabilities._meta[META_KEY]?.jobsReadIfChanged
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            _meta: {
              [META_KEY]:
                capability === 'absent'
                  ? {}
                  : { jobsReadIfChanged: capability === 'supported' && offer === true },
            },
          },
        },
      }
    }
    if (method === '_agnes/v1/session.attach')
      return { jsonrpc: '2.0', id, result: { generation: 1, lastSeq: 0, resolvedProfileHash: null } }
    if (method === '_agnes/v1/session.resumePermission')
      return { jsonrpc: '2.0', id, result: { receipt: '00000000-0000-4000-8000-000000000001' } }
    if (method === '_agnes/v1/session.jobs.control') {
      await controlHeld
      resized?.()
      return { jsonrpc: '2.0', id, result: { output: { ok: true } } }
    }
    if (method !== ordinary && method !== conditional) throw new Error(method)
    calls.push({ method, params: input })
    if (refusal && (!detailOnly || input.jobId)) return { jsonrpc: '2.0', id, error: refusal }
    const detail = rows.find((row) => row.id === input.jobId)
    if (input.jobId && !detail) return { jsonrpc: '2.0', id, error: rpcError('INTERNAL_ERROR') }
    const snapshot = {
      jobs: rows.map(({ stdout: _stdout, stderr: _stderr, ...metadata }) => metadata),
      completions: [],
      ...(detail ? { job: detail } : {}),
    }
    let nextVersion: string | undefined
    if (method === conditional)
      nextVersion =
        version ??
        createHash('sha256')
          .update(JSON.stringify([input.sessionId, input.jobId, snapshot]))
          .digest('hex')
    const result =
      method === ordinary
        ? snapshot
        : input.ifVersion === nextVersion
          ? { changed: false, version: nextVersion }
          : { changed: true, version: nextVersion, snapshot }
    const frame = JSON.stringify({ jsonrpc: '2.0', id, result })
    wireBytes.request += Buffer.byteLength(JSON.stringify(message))
    wireBytes.response += Buffer.byteLength(frame)
    const wait = held
    held = undefined
    if (wait) await wait
    return JSON.parse(frame)
  }
  const endpoint = (): RpcEndpoint => {
    const current = deferred()
    connection = current
    return {
      notifications: {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              await current.promise
              return { done: true, value: undefined }
            },
          }
        },
      },
      async close() {
        current.release()
      },
      handle,
    }
  }
  const client = createClient({
    journal: memoryJournal(),
    transport: { kind: 'inproc', endpoint: endpoint() },
    transportFactories: { inproc: () => (handlers) => inprocTransport(endpoint())(handlers) },
    reconnect: { baseMs: 1, maxMs: 5, jitter: 0 },
  })
  const session = new Session(client, 's')
  const dockView = workbenchSessionView(session)
  const t = createCatalogTranslator(workbenchLocaleCatalog, 'zh-CN')
  const show = (
    panelVisible = true,
    next: Pick<Session, 'id' | 'jobsRead'> = dockView,
    selection?: unknown,
  ) =>
    act(async () =>
      renderRegion(host, <TerminalPanel context={{ t, data: { session: next, panelVisible }, selection }} />),
    )
  return {
    calls,
    client,
    dockView,
    session,
    host,
    show,
    unmount: () => act(async () => unmountRegion(host)),
    reconnect: async (nextCapability: JobsCapability) => {
      let reconnected = false
      const off = client.on('reconnected', () => {
        reconnected = true
      })
      try {
        capability = nextCapability
        await act(async () => {
          connection.release()
          await vi.waitFor(() => expect(reconnected).toBe(true))
        })
      } finally {
        off()
      }
    },
    wireBytes,
    newSession: (id: string) => new Session(client, id),
    change(next: Partial<SessionJob>, key?: string) {
      rows = rows.map((row) => (row.id === terminal.id ? { ...row, ...next } : row))
      version = key?.repeat(64)
    },
    replace(next: SessionJob[]) {
      rows = next
    },
    refuse(error?: ReturnType<typeof rpcError>, onlyDetail = false) {
      refusal = error
      detailOnly = onlyDetail
    },
    holdRead() {
      const gate = deferred()
      held = gate.promise
      return gate.release
    },
    holdControl() {
      const gate = deferred()
      controlHeld = gate.promise
      return gate.release
    },
    onResize(receipt: () => void) {
      resized = receipt
    },
    async close() {
      await act(async () => unmountRegion(host))
      host.remove()
      localStorage.clear()
      await client.close()
    },
  }
}

const focus = () => act(async () => window.dispatchEvent(new Event('focus')))

it('negotiates terminal polls through the real Dock view, keeps list and detail separate, and replaces equal-length Unicode output', async () => {
  const panel = mountPoll()
  try {
    panel.change({}, 'a')
    await panel.show()
    expect(panel.calls).toEqual([
      { method: conditional, params: { sessionId: 's' } },
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
    ])
    await focus()
    expect(panel.calls.at(-1)?.params).toEqual({ sessionId: 's', jobId: 't', ifVersion: 'a'.repeat(64) })
    panel.change({ stdout: '新🙃', truncated: true }, 'b')
    await focus()
    expect(panel.host.querySelector('[data-testid=terminal-fixture-raw]')?.textContent).toBe('新🙃')
    expect(panel.host.querySelector('[role=status]')?.textContent).toContain('输出已达到上限')
    const diagnosticId = '00000000-0000-4000-8000-000000000039'
    panel.refuse(rpcError('CAPABILITY_DENIED', { diagnosticId }))
    const before = panel.calls.length
    await focus()
    expect(panel.calls.slice(before)).toEqual([
      { method: conditional, params: { sessionId: 's', jobId: 't', ifVersion: 'b'.repeat(64) } },
    ])
    expect(panel.host.textContent).toContain(diagnosticId)
    panel.refuse()
    await focus()
    expect(panel.calls.at(-1)?.params).toEqual({ sessionId: 's', jobId: 't' })
    await panel.show(false)
    await panel.show()
    expect(panel.calls.at(-1)?.params).toEqual({ sessionId: 's', jobId: 't' })
  } finally {
    await panel.close()
  }
})

it('fences a late poll at a control receipt and starts fresh on a different connection with the same ID', async () => {
  const panel = mountPoll()
  const replacement = mountPoll('supported', [
    { ...terminal, stdout: 'new source' },
    { ...terminal, id: 'u', stdout: 'second terminal' },
  ])
  try {
    await panel.show()
    panel.change({ stdout: 'stale' }, 'a')
    const release = panel.holdRead()
    await focus()
    panel.onResize(() => panel.change({ stdout: 'after resize' }, 'b'))
    const resize = () =>
      act(async () => {
        panel.host.querySelector<HTMLButtonElement>('[data-testid=terminal-fixture-resize]')?.click()
      })
    await resize()
    expect(panel.calls.at(-1)?.params).toEqual({ sessionId: 's', jobId: 't' })
    expect(panel.host.textContent).toContain('after resize')
    await act(async () => release())
    expect(panel.host.textContent).not.toContain('stale')
    const releaseControl = panel.holdControl()
    await resize()
    const before = panel.calls.length
    await panel.show(true, replacement.dockView)
    await focus()
    expect(replacement.calls).toEqual([
      { method: conditional, params: { sessionId: 's' } },
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
    ])
    expect(panel.host.textContent).toContain('new source')
    await act(async () => releaseControl())
    expect(panel.calls).toHaveLength(before)
    expect(replacement.calls).toHaveLength(2)
    expect(panel.host.textContent).toContain('new source')
    await act(async () => panel.host.querySelector<HTMLButtonElement>('#terminal-tab-u')?.click())
    expect(replacement.calls.at(-1)?.params).toEqual({ sessionId: 's', jobId: 'u' })
    expect(panel.host.textContent).toContain('second terminal')
  } finally {
    await panel.close()
    await replacement.close()
  }
})

it('keeps unbound, twice-wrapped, scoped, overridden and embedded reads on their original path', async () => {
  const panel = mountPoll()
  try {
    const unbound = pluginSession(panel.newSession('s'))
    const wrapped = workbenchSessionView(panel.dockView)
    const scoped = await panel.client.session.load('s', { permission: 'read-only' })
    const scopedView = workbenchSessionView(scoped)
    await expect(scopedView.jobsControl({ operation: 'kill', jobId: 't' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    const overridden = panel.newSession('s')
    const overriddenView = workbenchSessionView(overridden)
    const jobsRead = vi.spyOn(overridden, 'jobsRead').mockImplementation(async (jobId) => ({
      jobs: [terminal],
      completions: [],
      ...(jobId && { job: { ...terminal, stdout: 'overridden output' } }),
    }))
    const embeddedJobsRead = vi.fn<Session['jobsRead']>(async (jobId) => ({
      jobs: [terminal],
      completions: [],
      ...(jobId && { job: { ...terminal, stdout: 'embedded output' } }),
    }))
    const embedded = pluginSession({ id: 's', jobsRead: embeddedJobsRead })
    const files = fileReadScope(panel.dockView)
    expect(files).not.toHaveProperty('createJobsPoller')
    expect(files).not.toHaveProperty('client')
    expect(panel.dockView).not.toHaveProperty('createJobsPoller')
    expect(panel.dockView.client).not.toBe(panel.client)
    expect(panel.dockView.client).toHaveProperty('conn', null)
    for (const session of [panel.session, unbound, wrapped, scopedView]) {
      const before = panel.calls.length
      await panel.show(true, session)
      await focus()
      const reads = panel.calls.slice(before)
      expect(new Set(reads.map(({ method }) => method))).toEqual(new Set([ordinary]))
      expect(reads.at(-1)?.params).toEqual({ sessionId: 's', jobId: 't' })
    }
    const before = panel.calls.length
    await panel.show(true, overriddenView)
    await focus()
    expect(jobsRead).toHaveBeenCalledWith('t')
    expect(panel.host.textContent).toContain('overridden output')
    await panel.show(true, embedded)
    await focus()
    expect(embeddedJobsRead).toHaveBeenCalledWith('t')
    expect(panel.host.textContent).toContain('embedded output')
    expect(panel.calls).toHaveLength(before)
    const onScope = vi.fn()
    const unsubscribe = files.subscribe(onScope)
    try {
      await panel.session.attach()
      expect(onScope).toHaveBeenCalled()
      const scope = files.snapshot()
      if (typeof scope !== 'symbol') throw new Error('Expected a file read scope for the attached session')
      await expect(
        files.listBatch?.(scope, [{ path: '', signal: new AbortController().signal }]),
      ).resolves.toEqual({
        supported: false,
      })
    } finally {
      unsubscribe()
    }
  } finally {
    await panel.close()
  }
})

it('drops an in-flight Dock poll on disconnect and renegotiates when the next server is older', async () => {
  const panel = mountPoll()
  try {
    await panel.show()
    panel.change({ stdout: 'late old connection' }, 'a')
    const release = panel.holdRead()
    await focus()
    expect(panel.calls.at(-1)?.method).toBe(conditional)
    await panel.reconnect('absent')
    panel.change({ stdout: 'mixed version' }, 'b')
    await focus()
    expect(panel.calls.at(-1)).toEqual({ method: ordinary, params: { sessionId: 's', jobId: 't' } })
    expect(panel.host.textContent).toContain('mixed version')
    await act(async () => release())
    expect(panel.host.textContent).not.toContain('late old connection')
    await panel.reconnect('supported')
    await focus()
    expect(panel.calls.at(-1)).toEqual({ method: conditional, params: { sessionId: 's', jobId: 't' } })
  } finally {
    await panel.close()
  }
})

it('releases the Dock reader on unmount and starts a new baseline when the same view returns', async () => {
  const panel = mountPoll()
  const listeners = new Set<() => void>()
  const on = panel.client.on.bind(panel.client)
  vi.spyOn(panel.client, 'on').mockImplementation((event, callback) => {
    const off = on(event, callback)
    listeners.add(off)
    return () => {
      listeners.delete(off)
      off()
    }
  })
  try {
    await panel.show()
    expect(listeners.size).toBeGreaterThan(0)
    panel.change({ stdout: 'late closed panel' }, 'a')
    const release = panel.holdRead()
    await focus()
    const before = panel.calls.length
    await panel.unmount()
    expect(listeners.size).toBe(0)
    await focus()
    expect(panel.calls).toHaveLength(before)
    panel.change({ stdout: 'fresh mount' }, 'b')
    await panel.show()
    await focus()
    expect(panel.calls.slice(before)).toEqual([
      { method: conditional, params: { sessionId: 's' } },
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
    ])
    await act(async () => release())
    expect(panel.host.textContent).toContain('fresh mount')
    expect(panel.host.textContent).not.toContain('late closed panel')
    await panel.session.onClosed()
    const closed = panel.calls.length
    await focus()
    expect(panel.calls).toHaveLength(closed)
  } finally {
    await panel.close()
  }
})

it.each([rpcError('REQUEST_TIMEOUT'), rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID' })])(
  'keeps an ordinary detail failure with $data.code on the detail path',
  async (error) => {
    const panel = mountPoll('unsupported')
    const detailRead = { method: ordinary, params: { sessionId: 's', jobId: 't' } }
    try {
      await panel.show()
      panel.refuse(error, true)
      const before = panel.calls.length
      await focus()
      await focus()
      expect(panel.calls.slice(before)).toEqual([detailRead, detailRead])
    } finally {
      await panel.close()
    }
  },
)

it.each(['INTERNAL_ERROR', 'INTERNAL'])(
  'preserves the %s detail diagnostic until an independent list confirms disappearance',
  async (code) => {
    const id = 'child:c'
    const child = { ...terminal, id, kind: 'child', owner: 'agent' } satisfies SessionJob
    const fullWindow = Array.from({ length: 128 }, (_, index) => ({ ...terminal, id: `new-job-${index}` }))
    const panel = mountPoll('supported', [child])
    const unavailable = () => panel.host.querySelector('[data-testid=terminal-child-unavailable]')
    const listRead = { method: conditional, params: { sessionId: 's' } }
    const detailRead = { method: conditional, params: { sessionId: 's', jobId: id } }
    try {
      await panel.show(true, undefined, { childId: 'c' })
      expect(panel.host.querySelector('[data-testid=terminal-tab]')).not.toBeNull()
      const diagnosticId = '00000000-0000-4000-8000-000000000041'
      panel.refuse(rpcError('INTERNAL_ERROR', { code, diagnosticId }), true)
      const before = panel.calls.length
      await focus()
      expect(panel.calls.slice(before)).toEqual([
        { ...detailRead, params: { ...detailRead.params, ifVersion: expect.any(String) } },
      ])
      expect(panel.host.textContent).toContain(diagnosticId)

      for (const rows of [[child], fullWindow]) {
        panel.replace(rows)
        await focus()
        expect(panel.calls.at(-1)).toEqual(listRead)
        expect(panel.host.textContent).toContain(diagnosticId)
        expect(unavailable()).toBeNull()
        await focus()
        expect(panel.calls.at(-1)).toEqual(detailRead)
      }

      panel.replace(fullWindow.slice(1))
      await focus()
      expect(panel.calls.at(-1)).toEqual(listRead)
      expect(unavailable()).not.toBeNull()
      expect(panel.host.textContent).not.toContain(diagnosticId)
    } finally {
      await panel.close()
    }
  },
)

it('holds 135 attached completed tabs across the server window and releases closed or switched history', async () => {
  const history = Array.from(
    { length: 135 },
    (_, i): SessionJob => ({
      ...terminal,
      id: `job-${i}`,
      owner: 'agent',
      command: `synthetic-${i}`,
      status: 'completed',
      code: 0,
      stdout: `history-${i}`,
    }),
  )
  const panel = mountPoll('supported', history.slice(0, 128))
  try {
    await panel.show()
    expect(panel.host.textContent).toContain('history-0')
    panel.replace(history.slice(128))
    await focus()
    await focus()
    expect(panel.host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(135)
    expect(panel.host.textContent).toContain('history-0')
    await act(async () => {
      panel.host.querySelector<HTMLButtonElement>('[data-testid=terminal-tab-close]')?.click()
    })
    expect(panel.host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(134)
    expect(panel.host.textContent).not.toContain('history-0')
    panel.replace([])
    await panel.show(true, workbenchSessionView(panel.newSession('other')))
    expect(panel.host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(0)
  } finally {
    await panel.close()
  }
})

it.each(['idle', 'static output', 'rolling'] as const)(
  'compares 60 ordinary and negotiated %s polls',
  async (scenario) => {
    const line = (i: number) => `${String(i).padStart(6, '0')} ${'日志🙂'.repeat(112)}\n`
    const output = (start: number) => Array.from({ length: 60 }, (_, offset) => line(start + offset)).join('')
    const counters = []
    for (const capability of ['unsupported', 'supported'] as const) {
      const panel = mountPoll(capability, scenario === 'idle' ? [] : [{ ...terminal, stdout: output(0) }])
      const storage = vi.spyOn(localStorage, 'setItem')
      try {
        await panel.show()
        const before = { ...panel.wireBytes }
        const calls = panel.calls.length
        storage.mockClear()
        const raw = () => panel.host.querySelector('[data-testid=terminal-fixture-raw]')?.textContent
        let previous = raw()
        let screenUpdates = 0
        for (let i = 1; i <= 60; i++) {
          if (scenario === 'rolling') panel.change({ stdout: output(i), truncated: true })
          await focus()
          const text = raw()
          if (text !== previous) screenUpdates++
          previous = text
        }
        const polls = panel.calls.slice(calls)
        expect(polls).toHaveLength(60)
        expect(new Set(polls.map(({ method }) => method))).toEqual(
          new Set([capability === 'supported' ? conditional : ordinary]),
        )
        expect(storage).not.toHaveBeenCalled()
        expect(screenUpdates).toBe(scenario === 'rolling' ? 60 : 0)
        if (scenario === 'rolling') expect(raw()).toBe(output(60))
        counters.push({
          requestBytes: panel.wireBytes.request - before.request,
          responseBytes: panel.wireBytes.response - before.response,
        })
      } finally {
        storage.mockRestore()
        await panel.close()
      }
    }
    expect(counters[1]?.requestBytes).toBeGreaterThan(counters[0]?.requestBytes ?? 0)
    if (scenario === 'static output')
      expect(counters[1]?.responseBytes).toBeLessThan((counters[0]?.responseBytes ?? 0) / 100)
  },
)
