/** @vitest-environment happy-dom */
import { SettingsSubpageFrame } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ObserverPanel } from '../src/settings/observer.js'
import { observerApi } from '../src/settings/observer-api.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        settings: { enabled: false },
        health: { status: 'disabled', queued: 0, dropped: 0, failures: 0 },
      }),
    ),
  )
})
let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.replaceChildren()
})
const id = 'a'.repeat(64)
const precondition = { ownerInstanceId: id, bindingId: id, observedPolicyNamespaceId: null, setupToken: id }
const channel = {
  enabled: false,
  state: 'denied' as const,
  canActivate: false,
  canRevoke: false,
  canConfigure: true,
}
const ready = {
  state: 'ready',
  policyNamespaceId: id,
  revision: 6,
  channels: { otlp: channel, usage: channel, trajectory: channel },
  canEnrollContinuation: false,
  precondition,
  canFirstSetup: false,
  canNewNamespace: true,
  readOnly: false,
  telemetryDisabled: false,
  restartRequired: false,
}
async function draw(api: Parameters<typeof ObserverPanel>[0]['api'], sessionId?: string) {
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () =>
    root?.render(
      createElement(SettingsSubpageFrame, { header: null }, createElement(ObserverPanel, { api, sessionId })),
    ),
  )
  return host
}
it('shows three independent cards and uses backend CAS for usage changes and a whole UTF-8 plus LF viewer', async () => {
  const calls: unknown[] = []
  const text = '{"label":"用量"}\n'
  const api = {
    call: async (operation: string, params: unknown) => {
      calls.push([operation, params])
      return operation === 'usagePage'
        ? { records: [text], status: { revision: 9, state: 'blocked' } }
        : operation === 'rebuild'
          ? { revision: 10, state: 'active' }
          : ready
    },
  }
  const host = await draw(api, 'owned')
  expect(host.querySelectorAll('[data-observer-card]')).toHaveLength(3)
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="observer-usage-toggle"]')?.click(),
  )
  expect(calls.at(-1)).toEqual([
    'configure',
    { expectedPolicyNamespaceId: id, expectedPolicyRevision: 6, channel: 'usage', enabled: true },
  ])
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="observer-trajectory-toggle"]')?.click(),
  )
  expect(calls.at(-1)).toEqual([
    'configure',
    { expectedPolicyNamespaceId: id, expectedPolicyRevision: 6, channel: 'trajectory', enabled: true },
  ])
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="observer-view"]')?.click())
  expect(host.querySelector('[data-testid="observer-whole-records"]')?.textContent).toBe(text)
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="observer-rebuild"]')?.click())
  expect(calls.at(-1)).toEqual(['rebuild', { sessionId: 'owned', expectedRevision: 9 }])
})
it('requires explicit abandonment from unknown and renders override/restart and readOnly without granting client authority', async () => {
  const calls: unknown[] = []
  const api = {
    call: async (operation: string, params: unknown) => {
      calls.push([operation, params])
      return operation === 'get'
        ? {
            state: 'unknown',
            reason: 'observerPolicyUnknown',
            precondition,
            canNewNamespace: true,
            canFirstSetup: false,
            readOnly: false,
            telemetryDisabled: true,
            restartRequired: true,
          }
        : ready
    },
  }
  const host = await draw(api)
  expect(host.textContent).toContain('Restart required')
  expect(host.textContent).toContain('External usage and trajectory are disabled')
  expect(calls).toEqual([['get', {}]])
  await act(async () => host.querySelector<HTMLInputElement>('[data-testid="observer-abandon"]')?.click())
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="observer-reset"]')?.click())
  expect(calls.at(-1)).toEqual([
    'enrollPolicy',
    { mode: 'newNamespace', precondition, abandonPreviousObserverPermissions: true },
  ])
  expect(host.querySelector('[data-testid="observer-usage-state"]')?.textContent).toContain('Denied')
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
  await expect(
    observerApi().call('configure', {
      expectedPolicyNamespaceId: id,
      expectedPolicyRevision: 6,
      channel: 'usage',
      enabled: false,
    }),
  ).rejects.toHaveProperty('envelope.data.reason', 'observerRevisionChanged')
})

it('honors the backend readOnly flag even when channel actions are otherwise available', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        settings: { enabled: true, endpoint: 'https://collector.example' },
        health: { status: 'idle', queued: 0, dropped: 0, failures: 0 },
      }),
    ),
  )
  const calls: string[] = []
  const host = await draw(
    {
      call: async (operation) => {
        calls.push(operation)
        return { ...ready, readOnly: true }
      },
    },
    'owned',
  )
  const control = host.querySelector<HTMLButtonElement>('[data-testid="observer-usage-toggle"]')
  expect(control?.disabled).toBe(true)
  await act(async () => control?.click())
  expect(calls).toEqual(['get'])
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="otlp-settings"]')?.click())
  const legacyToggle = host.querySelector<HTMLButtonElement>('[data-testid="otlp-enabled"]')
  expect(legacyToggle?.disabled).toBe(true)
  await act(async () => legacyToggle?.click())
  expect(
    vi.mocked(fetch).mock.calls.filter(([, init]) => JSON.parse(String(init?.body ?? '{}')).settings),
  ).toEqual([])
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
    const host = await draw({
      call: async () => {
        if (owner === 'unavailable') throw Error('owner unavailable')
        return {
          state: owner,
          reason: 'observerPolicyUnknown',
          readOnly: false,
          telemetryDisabled: false,
          restartRequired: false,
        }
      },
    })
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="otlp-settings"]')?.click())
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="otlp-enabled"]')
    expect(toggle).not.toBeNull()
    if (enabled) {
      expect(toggle?.disabled).toBe(false)
      expect(host.querySelector<HTMLInputElement>('[data-testid="otlp-endpoint"]')?.disabled).toBe(true)
      await act(async () => toggle?.click())
      expect(saves.at(-1)).toMatchObject({ enabled: false })
    }
    expect(host.querySelector<HTMLButtonElement>('[data-testid="otlp-enabled"]')?.disabled).toBe(true)
    const endpoint = host.querySelector<HTMLInputElement>('[data-testid="otlp-endpoint"]')
    expect(endpoint?.disabled).toBe(false)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        endpoint,
        'https://draft.example',
      )
      endpoint?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => vi.advanceTimersByTime(1000))
    expect(saves.at(-1)).toMatchObject({ enabled: false, endpoint: 'https://draft.example' })
    expect(saves.every((saved) => !saved.enabled)).toBe(true)
  },
)
