/** @vitest-environment happy-dom */
import { SettingsSubpageFrame } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ObserverPanel } from '../src/settings/observer.js'
import { ObserverRequestError, observerApi, observerFailure } from '../src/settings/observer-api.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const disabledExport = {
  settings: { enabled: false },
  health: { status: 'disabled', queued: 0, dropped: 0, failures: 0 },
}
let exportResult: unknown = disabledExport
beforeEach(() => {
  exportResult = disabledExport
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(exportResult)),
  )
})
let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.replaceChildren()
})
const id = 'a'.repeat(64)
const precondition = { ownerInstanceId: id, bindingId: id, observedPolicyNamespaceId: null, setupToken: id }
const off = {
  enabled: false,
  state: 'denied' as const,
  canActivate: false,
  canRevoke: false,
  canConfigure: true,
}
const flags = { readOnly: false, telemetryDisabled: false, restartRequired: false }
const ready = (channels: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  state: 'ready',
  policyNamespaceId: id,
  revision: 6,
  channels: { otlp: { ...off, canConfigure: false }, usage: off, trajectory: off, ...channels },
  canEnrollContinuation: false,
  precondition,
  canFirstSetup: false,
  canNewNamespace: true,
  ...flags,
  ...extra,
})
const fresh = {
  state: 'unknown',
  reason: 'observerPolicyUnknown',
  precondition,
  canFirstSetup: false,
  canNewNamespace: true,
  ...flags,
}
const rejected = (reason: string) =>
  new ObserverRequestError({ code: -32003, data: { code: 'SEMANTIC_REJECTED', reason } })
type Call = [string, unknown]
function backend(handler: (operation: string, params: unknown) => unknown) {
  const calls: Call[] = []
  return {
    calls,
    api: {
      call: async (operation: string, params: unknown) => {
        calls.push([operation, params])
        const value = handler(operation, params)
        if (value instanceof ObserverRequestError) throw value
        return value
      },
    },
  }
}
const sessions = (current?: string) => ({
  current: () => current,
  list: async () => [
    { id: 'owned', title: 'Budget review', workspace: 'w', createdAt: new Date().toISOString() },
  ],
})
async function draw(
  api: Parameters<typeof ObserverPanel>[0]['api'],
  options: { sessionId?: string; canSave?: boolean } = {},
) {
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () =>
    root?.render(
      createElement(
        SettingsSubpageFrame,
        { header: null },
        createElement(ObserverPanel, { api, sessions: sessions(options.sessionId), ...options }),
      ),
    ),
  )
  return host
}
const q = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
const click = (testId: string) => act(async () => q(testId)?.click())
const state = (testId: string) => q(testId)?.getAttribute('data-state')

it('shows a fresh home with everything off and sets up only after an explicit confirmation', async () => {
  let snapshot: unknown = fresh
  const { api, calls } = backend((operation) => {
    if (operation === 'enrollPolicy') snapshot = ready()
    return snapshot
  })
  const host = await draw(api)
  expect(host.querySelectorAll('[data-observer-card]')).toHaveLength(3)
  expect(state('observer-state')).toBe('off')
  expect(state('observer-otlp-state')).toBe('off')
  expect(state('observer-usage-state')).toBe('off')
  expect(state('observer-usage-external')).toBe('unavailable')
  expect(state('observer-trajectory-state')).toBe('off')
  expect(q('observer-usage-toggle')?.hasAttribute('disabled')).toBe(true)
  expect(host.textContent).toContain('Set up Observer first.')
  await click('observer-setup')
  expect(calls.map(([operation]) => operation)).toEqual(['get'])
  expect(document.body.textContent).toContain('Permissions from any earlier Observer setup')
  await click('observer-setup-confirm')
  expect(calls.at(-1)).toEqual([
    'enrollPolicy',
    { mode: 'newNamespace', precondition, abandonPreviousObserverPermissions: true },
  ])
  expect(q('observer-setup')).toBeNull()
  expect(q('observer-usage-toggle')?.hasAttribute('disabled')).toBe(false)
  expect(state('observer-state')).toBe('off')
})

it('uses a first setup when the backend offers one', async () => {
  const { api, calls } = backend((operation) =>
    operation === 'get'
      ? { ...fresh, state: 'required', reason: 'observerPolicyRequired', canFirstSetup: true }
      : ready(),
  )
  await draw(api)
  await click('observer-setup')
  await click('observer-setup-confirm')
  expect(calls.at(-1)).toEqual(['enrollPolicy', { mode: 'firstSetup', precondition }])
})

it('turns local usage recording on and off with the CAS pair it last read, keeping external sending gated', async () => {
  let usage: Record<string, unknown> = off
  let revision = 6
  const { api, calls } = backend((operation, params) => {
    if (operation === 'configure') {
      const { enabled } = params as { enabled: boolean }
      revision++
      usage = { ...off, enabled, state: enabled ? 'local' : 'denied' }
    }
    return ready({ usage }, { revision })
  })
  const host = await draw(api)
  await click('observer-usage-toggle')
  expect(calls.at(-1)).toEqual([
    'configure',
    { expectedPolicyNamespaceId: id, expectedPolicyRevision: 6, channel: 'usage', enabled: true },
  ])
  expect(state('observer-state')).toBe('on')
  expect(state('observer-usage-state')).toBe('recording')
  expect(q('observer-usage-toggle')?.getAttribute('aria-checked')).toBe('true')
  expect(state('observer-usage-external')).toBe('unavailable')
  expect(host.textContent).toContain('No verified receiving service is configured')
  await click('observer-usage-toggle')
  expect(calls.at(-1)).toEqual([
    'configure',
    { expectedPolicyNamespaceId: id, expectedPolicyRevision: 7, channel: 'usage', enabled: false },
  ])
  expect(state('observer-state')).toBe('off')
})

it('shows a revision conflict clearly and re-reads the owner state for the next attempt', async () => {
  let reads = 0
  const { api, calls } = backend((operation) => {
    if (operation === 'configure') return rejected('observerRevisionChanged')
    reads++
    return ready({}, { revision: 6 + reads })
  })
  await draw(api)
  await click('observer-usage-toggle')
  expect(q('observer-failure')?.textContent).toContain('Settings changed elsewhere')
  expect(calls.map(([operation]) => operation)).toEqual(['get', 'configure', 'get'])
  await click('observer-usage-toggle')
  expect(calls.at(-2)).toMatchObject(['configure', { expectedPolicyRevision: 8 }])
})

it('shows a refusal by its fixed reason and never as free text', async () => {
  const { api } = backend((operation) =>
    operation === 'configure' ? rejected('E_ADMIN_READ_ONLY') : ready(),
  )
  await draw(api)
  await click('observer-usage-toggle')
  expect(q('observer-failure')?.textContent).toBe('Settings are read-only.')
  expect(observerFailure(new Error('<b>secret</b>'))).toBe('observerPolicyUnavailable')
})

it('shows read-only users the state with no mutation controls', async () => {
  const { api, calls } = backend((operation) =>
    operation === 'usagePage'
      ? { records: ['{"a":1}\n'], status: { revision: 3, state: 'active' } }
      : ready(
          {
            usage: { ...off, enabled: true, state: 'local', canConfigure: false },
            trajectory: { ...off, enabled: true, canConfigure: false },
          },
          { readOnly: true },
        ),
  )
  const host = await draw(api, { sessionId: 'owned' })
  expect(state('observer-usage-state')).toBe('recording')
  for (const control of [
    'observer-usage-toggle',
    'observer-setup',
    'observer-trajectory-toggle',
    'observer-trajectory-grant',
    'observer-trajectory-revoke',
  ])
    expect(q(control)).toBeNull()
  expect(host.textContent).toContain('You can view these settings but not change them.')
  await click('observer-usage-records')
  expect(q('observer-rebuild')).toBeNull()
  expect(q('observer-discard')).toBeNull()
  expect(calls.every(([operation]) => ['get', 'usagePage'].includes(operation))).toBe(true)
  // The legacy export form stays a disabled view.
  await click('otlp-settings')
  expect(q('otlp-enabled')?.hasAttribute('disabled')).toBe(true)
})

it('summarizes operator export: effective state, destination, last success, pending and dropped', async () => {
  exportResult = {
    settings: { enabled: true, endpoint: 'https://collector.example:4318' },
    health: { status: 'ok', queued: 2, dropped: 1, failures: 0, lastExportAt: '2026-11-20T08:00:00.000Z' },
    workerHealth: {
      status: 'backoff',
      queued: 3,
      dropped: 4,
      failures: 1,
      lastExportAt: '2026-11-20T09:00:00.000Z',
    },
  }
  const otlp = {
    ...off,
    enabled: true,
    canConfigure: false,
    destinationId: 'collector',
    endpointHost: 'collector.example:4318',
    state: 'local',
    canActivate: true,
  }
  let granted = false
  const { api, calls } = backend((operation) => {
    if (operation === 'activate') granted = true
    if (operation === 'revoke') granted = false
    return ready({ otlp: { ...otlp, state: granted ? 'active' : 'local', canRevoke: granted } })
  })
  await draw(api, { sessionId: 'owned' })
  expect(state('observer-otlp-state')).toBe('retrying')
  expect(q('observer-otlp-destination')?.textContent).toBe('collector.example:4318')
  expect(q('observer-otlp-pending')?.textContent).toBe('5')
  expect(q('observer-otlp-dropped')?.textContent).toBe('5')
  expect(q('observer-otlp-last')?.textContent).toBe(new Date('2026-11-20T09:00:00.000Z').toLocaleString('en'))
  expect(state('observer-otlp-session')).toBe('notGranted')
  await click('observer-otlp-grant')
  expect(calls.at(-1)).toEqual([
    'activate',
    {
      expectedPolicyNamespaceId: id,
      expectedPolicyRevision: 6,
      sessionId: 'owned',
      channel: 'otlp',
      destinationId: 'collector',
    },
  ])
  expect(state('observer-otlp-session')).toBe('granted')
  await click('observer-otlp-revoke')
  expect(calls.at(-1)).toMatchObject(['revoke', { sessionId: 'owned', channel: 'otlp' }])
})

it('tells an upgraded home that saved export settings are not active yet', async () => {
  exportResult = {
    settings: { enabled: true, endpoint: 'https://collector.example' },
    health: { status: 'idle', queued: 0, dropped: 0, failures: 0 },
  }
  const { api } = backend(() => ready())
  const host = await draw(api)
  expect(state('observer-otlp-state')).toBe('off')
  expect(host.textContent).toContain('Saved export settings from an earlier version are not active')
  // The settings form shows them as saved but not active, never healthy.
  expect(q('otlp-state')?.textContent).toBe('Saved, not active')
  await click('otlp-settings')
  expect(q('otlp-inactive')?.textContent).toContain('These saved settings are not active')
  expect(q('observer-otlp-destination')?.textContent).toBe('collector.example')
  expect(q('observer-otlp-last')?.textContent).toBe('Never')
})

it('keeps trajectory unavailable without a verified receiver and offers no way to turn it on', async () => {
  const { api, calls } = backend(() => ready())
  const host = await draw(api, { sessionId: 'owned' })
  expect(state('observer-trajectory-state')).toBe('unavailable')
  expect(host.querySelector('[data-observer-card="trajectory"]')?.textContent).toContain(
    'No verified receiving service is configured, so nothing is shared.',
  )
  expect(q('observer-trajectory-destination')?.textContent).toBe('Not set')
  for (const control of ['observer-trajectory-toggle', 'observer-trajectory-grant'])
    expect(q(control)).toBeNull()
  expect(calls.every(([operation]) => operation === 'get' || operation === 'usagePage')).toBe(true)
})

it('turns trajectory sharing on to the offered receiver with CAS, then grants and revokes one session', async () => {
  const offered = { ...off, destinationId: 'fixture', endpointHost: 'receiver.example' }
  let snapshot: unknown = ready({ trajectory: offered })
  const { api, calls } = backend((operation, params) => {
    const input = params as Record<string, unknown>
    if (operation === 'configure')
      snapshot = ready(
        { trajectory: { ...offered, enabled: input.enabled, state: 'local', canActivate: true } },
        { revision: 7 },
      )
    if (operation === 'activate')
      snapshot = ready(
        { trajectory: { ...offered, enabled: true, state: 'active', canActivate: true, canRevoke: true } },
        { revision: 7 },
      )
    if (operation === 'revoke')
      snapshot = ready(
        { trajectory: { ...offered, enabled: true, state: 'local', canActivate: true } },
        { revision: 7 },
      )
    return snapshot
  })
  await draw(api, { sessionId: 'owned' })
  expect(state('observer-trajectory-state')).toBe('off')
  expect(q('observer-trajectory-destination')?.textContent).toBe('receiver.example')
  expect(q('observer-trajectory-grant')).toBeNull()
  await click('observer-trajectory-toggle')
  expect(calls.at(-1)).toEqual([
    'configure',
    {
      expectedPolicyNamespaceId: id,
      expectedPolicyRevision: 6,
      channel: 'trajectory',
      enabled: true,
      destinationId: 'fixture',
    },
  ])
  expect(state('observer-trajectory-state')).toBe('on')
  expect(state('observer-trajectory-session')).toBe('notGranted')
  await click('observer-trajectory-grant')
  expect(calls.at(-1)).toEqual([
    'activate',
    {
      expectedPolicyNamespaceId: id,
      expectedPolicyRevision: 7,
      sessionId: 'owned',
      channel: 'trajectory',
      destinationId: 'fixture',
    },
  ])
  expect(state('observer-trajectory-session')).toBe('granted')
  await click('observer-trajectory-revoke')
  expect(calls.at(-1)).toMatchObject(['revoke', { sessionId: 'owned', channel: 'trajectory' }])
  expect(state('observer-trajectory-session')).toBe('notGranted')
})

it('shows a blocked trajectory session with its fixed reason, and a refused enable with no destination', async () => {
  const enabled = { ...off, enabled: true, destinationId: 'fixture', endpointHost: 'receiver.example' }
  const { api } = backend((operation) =>
    operation === 'configure'
      ? rejected('observerDestinationRequired')
      : ready({ trajectory: { ...enabled, state: 'blocked', reason: 'storageBlocked', canRevoke: true } }),
  )
  const host = await draw(api, { sessionId: 'owned' })
  expect(state('observer-trajectory-session')).toBe('blocked')
  expect(host.textContent).toContain('Local storage is full or unavailable.')
  await click('observer-trajectory-toggle')
  expect(host.textContent).toContain('Choose a verified receiving service before turning sharing on.')
})

it('shows the environment override and restart banners without granting the client any authority', async () => {
  const { api, calls } = backend(() => ({ ...fresh, telemetryDisabled: true, restartRequired: true }))
  const host = await draw(api)
  expect(host.textContent).toContain('AGH_TELEMETRY_DISABLED turns off sending')
  expect(host.textContent).toContain('Restart AGH')
  expect(state('observer-usage-external')).toBe('unavailable')
  expect(calls).toEqual([['get', {}]])
})

it('shows whole stored records exactly, pages by cursor, and rebuilds and discards with the revision read', async () => {
  const record = '{"label":"用量","note":"<img src=x onerror=alert(1)>"}\n'
  let status = { revision: 9, state: 'active' }
  const { api, calls } = backend((operation, params) => {
    if (operation === 'usagePage')
      return (params as { cursor?: string }).cursor
        ? { records: [record.replace('用量', 'next')], status }
        : { records: [record, record], cursor: 'viewer/k/2', status }
    if (operation === 'rebuild') status = { revision: 10, state: 'active' }
    if (operation === 'discard') return rejected('observerRevisionChanged')
    return ready({ usage: { ...off, enabled: true, state: 'local' } })
  })
  await draw(api, { sessionId: 'owned' })
  await click('observer-usage-records')
  expect(calls.at(-1)).toEqual(['usagePage', { sessionId: 'owned', limit: 100 }])
  const shown = q('observer-records')
  expect(shown?.textContent).toBe(record + record)
  expect(shown?.querySelector('img')).toBeNull()
  expect(q('observer-records-summary')?.textContent).toContain(
    `2 records · ${2 * new TextEncoder().encode(record).length} bytes`,
  )
  expect(state('observer-records-state')).toBe('local.active')
  await click('observer-records-next')
  expect(calls.at(-1)).toEqual(['usagePage', { sessionId: 'owned', limit: 100, cursor: 'viewer/k/2' }])
  await click('observer-rebuild')
  expect(calls.at(-1)?.[0]).toBe('usagePage')
  expect(document.body.textContent).toContain('Nothing is sent.')
  await click('observer-records-confirm')
  expect(calls.slice(-2)).toEqual([
    ['rebuild', { sessionId: 'owned', expectedRevision: 9 }],
    ['usagePage', { sessionId: 'owned', limit: 100 }],
  ])
  await click('observer-discard')
  expect(document.body.textContent).toContain('Records still authorized for sending are kept')
  await click('observer-records-confirm')
  expect(calls.slice(-2)).toEqual([
    ['discard', { sessionId: 'owned', expectedRevision: 10 }],
    ['usagePage', { sessionId: 'owned', limit: 100 }],
  ])
  expect(q('observer-records-failure')?.textContent).toContain('Settings changed elsewhere')
})

it('explains an empty session and offers no viewer without a session', async () => {
  const { api } = backend((operation) =>
    operation === 'usagePage' ? { records: [], status: { revision: 0, state: 'outOfScope' } } : ready(),
  )
  const host = await draw(api)
  expect(q('observer-usage-records')).toBeNull()
  expect(host.textContent).toContain('Choose a session to view its records.')
  await act(async () => root?.unmount())
  await draw(api, { sessionId: 'owned' })
  await click('observer-usage-records')
  expect(state('observer-records-state')).toBe('local.outOfScope')
  expect(q('observer-records-empty')?.textContent).toContain('Only sessions created while recording was on')
})

it('validates owner responses and preserves opaque CAS errors through the allowlisted HTTP API', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        {
          error: {
            code: -32003,
            message: 'Rejected',
            data: { code: 'SEMANTIC_REJECTED', reason: 'observerRevisionChanged' },
          },
        },
        { status: 400 },
      ),
    ),
  )
  const failure = await observerApi()
    .call('configure', {
      expectedPolicyNamespaceId: id,
      expectedPolicyRevision: 6,
      channel: 'usage',
      enabled: false,
    })
    .catch((error: unknown) => error)
  expect(failure).toHaveProperty('envelope.data.reason', 'observerRevisionChanged')
  expect(observerFailure(failure)).toBe('observerRevisionChanged')
  await expect(observerApi().call('configure', { channel: 'usage', enabled: true })).rejects.toThrow()
  expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
})

it.each([
  { owner: 'unknown', enabled: true },
  { owner: 'required', enabled: true },
  { owner: 'unavailable', enabled: true },
  { owner: 'unknown', enabled: false },
])(
  'preserves a safe disabled legacy draft with $owner owner and initially enabled=$enabled',
  async ({ owner, enabled }) => {
    vi.useFakeTimers()
    let settings = { enabled, endpoint: 'https://collector.example' }
    const saves: (typeof settings)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const input = JSON.parse(String(init?.body ?? '{}')) as { settings?: typeof settings }
        if (input.settings) {
          settings = input.settings
          saves.push(input.settings)
        }
        return Response.json({ settings, health: { status: 'disabled', queued: 0, dropped: 0, failures: 0 } })
      }),
    )
    await draw({
      call: async () => {
        if (owner === 'unavailable') throw Error('owner unavailable')
        return { state: owner, reason: 'observerPolicyUnknown', ...flags }
      },
    })
    await click('otlp-settings')
    const toggle = q('otlp-enabled')
    expect(toggle).not.toBeNull()
    if (enabled) {
      expect(toggle?.hasAttribute('disabled')).toBe(false)
      expect(q('otlp-endpoint')?.hasAttribute('disabled')).toBe(true)
      await act(async () => toggle?.click())
      expect(saves.at(-1)).toMatchObject({ enabled: false })
    }
    expect(q('otlp-enabled')?.hasAttribute('disabled')).toBe(true)
    const endpoint = q('otlp-endpoint') as HTMLInputElement
    expect(endpoint.disabled).toBe(false)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        endpoint,
        'https://draft.example',
      )
      endpoint.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => vi.advanceTimersByTime(1000))
    expect(saves.at(-1)).toMatchObject({ enabled: false, endpoint: 'https://draft.example' })
    expect(saves.every((saved) => !saved.enabled)).toBe(true)
  },
)

it('keeps the current owner state while another change settles, then reads it again', async () => {
  vi.useFakeTimers()
  const answers: unknown[] = [
    ready(),
    { state: 'unknown', reason: 'observerMutationPending', ...flags },
    ready(),
  ]
  const { api, calls } = backend(() => answers.shift() ?? ready())
  await draw(api)
  await click('observer-refresh')
  expect(calls).toHaveLength(2)
  // The transient answer does not turn the cards into an unknown, locked setup.
  expect(q('observer-setup')).toBeNull()
  expect(q('observer-usage-toggle')?.hasAttribute('disabled')).toBe(false)
  await act(async () => vi.advanceTimersByTime(500))
  expect(calls.map(([operation]) => operation)).toEqual(['get', 'get', 'get'])
  expect(q('observer-usage-toggle')?.hasAttribute('disabled')).toBe(false)
})
