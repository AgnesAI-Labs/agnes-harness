/** @vitest-environment happy-dom */
import type { RuntimeUpdateCheck, RuntimeVersionSnapshot } from '@agnes/protocol/gen/app-server'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  DesktopUpdaterBridge,
  DesktopUpdaterSnapshot,
  DesktopUpdaterState,
} from '../src/settings/desktop-updater-types.js'
import { useVersionCheck } from '../src/settings/use-version-check.js'
import { type VersionApi, VersionRequestError, versionApi } from '../src/settings/version-api.js'
import { VersionCheck } from '../src/settings/version-check.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
const R = 'a'.repeat(40),
  T = 'b'.repeat(40)
const checked: RuntimeUpdateCheck = {
  checkId: 'fixture',
  checkedAt: '2026-12-01T00:00:00Z',
  runningSha: R,
  targetSha: T,
  status: 'different',
}
function snapshot(
  lastCheck: RuntimeUpdateCheck | null = null,
  commit: string | null = R,
): RuntimeVersionSnapshot {
  return {
    build: {
      schemaVersion: 1,
      version: '0.1.0',
      commit,
      builtAt: checked.checkedAt,
      buildId: 'fixture',
      distribution: 'source',
    },
    node: 'v24.20.0',
    platform: 'darwin',
    arch: 'arm64',
    canCheck: true,
    canInstall: false,
    lastCheck,
    lastError: null,
  }
}
function api(observation = checked): VersionApi {
  let lastCheck: RuntimeUpdateCheck | null = null
  return {
    get: vi.fn(async () => snapshot(lastCheck, observation.runningSha)),
    check: vi.fn(async () => {
      lastCheck = observation
      return observation
    }),
  }
}
function VersionHarness({ api }: { api: VersionApi }) {
  const state = useVersionCheck(api)
  return (
    <>
      <button
        type="button"
        data-testid="runtime-version-check"
        disabled={state.busy}
        onClick={() => void state.recheck()}
      >
        Check
      </button>
      <VersionCheck state={state} />
    </>
  )
}
async function mount(client: VersionApi) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(createElement(VersionHarness, { api: client })))
  return host
}
const click = async () =>
  act(async () => document.querySelector<HTMLButtonElement>('[data-testid="runtime-version-check"]')!.click())
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  root = undefined
  document.body.replaceChildren()
  document.documentElement.lang = 'en'
  Reflect.deleteProperty(globalThis, 'aghDesktopUpdater')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('shows a compact version row and different commits inline with a fixed repository link', async () => {
  const client = api()
  const host = await mount(client)
  expect(client.check).not.toHaveBeenCalled()
  expect(host.querySelector('[data-testid="runtime-version-repository"]')).toBeNull()
  expect(host.textContent).toContain('aaaaaaa')
  expect(host.textContent).toContain('Current version')
  expect(host.querySelector('.agnes-runtime-version-identity')?.textContent).not.toContain('0.1.0')
  expect(host.textContent).toContain('Not checked')
  expect(host.querySelector('[data-testid="runtime-version-block"] button')).toBeNull()
  await click()
  const result = host.querySelector('[data-testid="runtime-version-result"]')!
  expect(result.textContent).toContain('The official version differs from the running version')
  expect(result.querySelector('.agnes-doctor-dot')).not.toBeNull()
  expect(result.querySelector('.agnes-runtime-version-state')?.getAttribute('data-state')).toBe('warn')
  expect(result.querySelector('time')).toBeNull()
  const repository = host.querySelector<HTMLAnchorElement>('[data-testid="runtime-version-repository"]')!
  expect(result.contains(repository)).toBe(true)
  expect(repository.href).toBe('https://github.com/AgnesAI-Labs/agnes-harness')
  expect(repository.rel).toBe('noopener noreferrer')
  expect(repository.target).toBe('_blank')
  expect(document.querySelector('[role="dialog"], .ant-modal, select, input')).toBeNull()
  expect(host.querySelector('[data-testid="runtime-version-commit"]')?.textContent).toBe('aaaaaaa')
})

it.each(['same', 'unknown'] as const)(
  'shows %s inline and replaces an earlier success with the current failure',
  async (status) => {
    const client = api({
      ...checked,
      status,
      runningSha: status === 'unknown' ? null : R,
      targetSha: status === 'same' ? R : T,
    })
    await mount(client)
    await click()
    expect(document.body.textContent).toContain(
      status === 'same' ? 'matches official main' : 'running commit is unknown',
    )
    expect(document.querySelector('[data-testid="runtime-version-repository"]') !== null).toBe(
      status !== 'same',
    )
    expect(document.querySelector('.agnes-runtime-version-state')?.getAttribute('data-state')).toBe(
      status === 'same' ? 'ok' : 'unavailable',
    )
    vi.mocked(client.check).mockRejectedValueOnce(new VersionRequestError('github-timeout'))
    await click()
    const result = document.querySelector('[data-testid="runtime-version-result"]')!
    expect(result.textContent).toContain('Connecting to GitHub timed out')
    expect(result.querySelector('.agnes-runtime-version-state')?.getAttribute('data-state')).toBe('fail')
    expect(result.textContent).not.toContain('matches official main')
    expect(result.querySelector('[data-testid="runtime-version-repository"]')).not.toBeNull()
    expect(result.querySelector('time')).toBeNull()
    await click()
    const recovered = document.querySelector('[data-testid="runtime-version-result"]')!
    expect(recovered.textContent).not.toContain('Connecting to GitHub timed out')
    expect(recovered.querySelector('[data-testid="runtime-version-repository"]') !== null).toBe(
      status !== 'same',
    )
  },
)

it.each([R, T, null])(
  'refreshes the complete running identity before publishing a check (%s)',
  async (commit) => {
    const client = api()
    await mount(client)
    const observation: RuntimeUpdateCheck = {
      ...checked,
      checkId: 'replacement',
      runningSha: commit,
      targetSha: commit ?? T,
      status: commit === null ? 'unknown' : 'same',
    }
    const fresh = snapshot(observation, commit)
    fresh.build = { ...fresh.build, version: '0.2.0', buildId: 'new-build', builtAt: '2026-12-02T00:00:00Z' }
    vi.mocked(client.check).mockResolvedValueOnce(observation)
    vi.mocked(client.get).mockResolvedValueOnce(fresh)
    await click()
    expect(document.querySelector('[data-testid="runtime-version-commit"]')?.textContent).toBe(
      commit?.slice(0, 7) ?? 'Unknown',
    )
    expect(document.querySelector('.agnes-runtime-version-identity')?.textContent).not.toContain('0.2.0')
    expect(document.querySelector('[data-testid="runtime-version-result"]')?.textContent).toContain(
      commit === null ? 'running commit is unknown' : 'matches official main',
    )
    expect(document.querySelector('[data-testid="runtime-version-repository"]') !== null).toBe(
      commit === null,
    )
  },
)

it.each(['restarted', 'superseded', 'inconsistent'] as const)(
  'refuses a %s observation and recovers through an explicit new check',
  async (scenario) => {
    const client = api()
    await mount(client)
    const observation: RuntimeUpdateCheck = { ...checked, status: 'same', targetSha: R }
    vi.mocked(client.check).mockResolvedValueOnce(observation)
    const fresh = snapshot(
      scenario === 'restarted'
        ? null
        : { ...observation, checkId: scenario === 'superseded' ? 'another-check' : observation.checkId },
      T,
    )
    if (scenario === 'superseded' && fresh.lastCheck) {
      fresh.lastCheck.runningSha = T
      fresh.lastCheck.targetSha = T
    }
    vi.mocked(client.get).mockResolvedValueOnce(fresh)
    await click()
    const result = document.querySelector('[data-testid="runtime-version-result"]')!
    expect(document.querySelector('[data-testid="runtime-version-commit"]')?.textContent).toBe('bbbbbbb')
    expect(result.textContent).toContain('Check again')
    expect(result.textContent).not.toContain('matches official main')
    expect(result.querySelector('time')).toBeNull()
    expect(result.querySelector('[data-testid="runtime-version-repository"]')).not.toBeNull()
    expect(client.check).toHaveBeenCalledOnce()
    const recovered: RuntimeUpdateCheck = {
      ...checked,
      checkId: 'recovered',
      runningSha: T,
      targetSha: T,
      status: 'same',
    }
    vi.mocked(client.check).mockResolvedValueOnce(recovered)
    vi.mocked(client.get).mockResolvedValueOnce(snapshot(recovered, T))
    await click()
    expect(document.querySelector('[data-testid="runtime-version-commit"]')?.textContent).toBe('bbbbbbb')
    expect(document.querySelector('[data-testid="runtime-version-result"]')?.textContent).toContain(
      'matches official main',
    )
    expect(document.querySelector('[data-testid="runtime-version-repository"]')).toBeNull()
  },
)

it.each(['verified', 'failed', 'superseded', 'restarted', 'inconsistent'] as const)(
  'retains the %s check context across failed local reads without another external check',
  async (scenario) => {
    const previous: RuntimeUpdateCheck = { ...checked, checkId: 'previous', targetSha: R, status: 'same' }
    const client = api()
    vi.mocked(client.get).mockResolvedValueOnce(snapshot(previous))
    await mount(client)
    if (scenario === 'failed') {
      vi.mocked(client.check).mockRejectedValueOnce(new VersionRequestError('github-timeout'))
    }
    const fresh =
      scenario === 'verified'
        ? snapshot(checked)
        : scenario === 'restarted'
          ? snapshot(null, T)
          : scenario === 'inconsistent'
            ? snapshot(checked, T)
            : snapshot(previous)
    vi.mocked(client.get)
      .mockRejectedValueOnce(new Error('identity unavailable'))
      .mockRejectedValueOnce(new Error('identity still unavailable'))
      .mockResolvedValueOnce(fresh)
    await click()
    for (let retry = 0; retry < 2; retry++) {
      expect(document.body.textContent).toContain('Could not read the running version')
      expect(document.querySelector('[data-testid="runtime-version-result"]')).toBeNull()
      await act(async () => document.querySelector<HTMLButtonElement>('button')!.click())
    }
    const result = document.querySelector('[data-testid="runtime-version-result"]')!
    expect(result).not.toBeNull()
    expect(result.querySelector('[data-testid="runtime-version-repository"]')).not.toBeNull()
    if (scenario === 'verified') {
      expect(result.textContent).toContain('The official version differs')
      expect(result.textContent).not.toContain('Last successful check')
      expect(result.querySelector('time')).toBeNull()
    } else if (scenario === 'failed') {
      expect(result.textContent).toContain('Connecting to GitHub timed out')
      expect(result.querySelector('.agnes-runtime-version-state')?.getAttribute('data-state')).toBe('fail')
      expect(result.textContent).not.toContain('matches official main')
      expect(result.querySelector('time')).toBeNull()
    } else {
      expect(result.textContent).toContain('Check again')
      expect(result.textContent).not.toContain('matches official main')
      expect(result.querySelector('time')).toBeNull()
    }
    expect(document.querySelector('[data-testid="runtime-version-commit"]')?.textContent).toBe(
      fresh.build.commit?.slice(0, 7),
    )
    expect(client.check).toHaveBeenCalledOnce()
    const recovered: RuntimeUpdateCheck = {
      ...checked,
      checkId: 'recovered',
      runningSha: T,
      targetSha: T,
      status: 'same',
    }
    vi.mocked(client.check).mockResolvedValueOnce(recovered)
    vi.mocked(client.get).mockResolvedValueOnce(snapshot(recovered, T))
    await click()
    expect(document.querySelector('[data-testid="runtime-version-result"]')?.textContent).toContain(
      'matches official main',
    )
    expect(document.body.textContent).not.toContain('Last successful check')
    expect(document.body.textContent).not.toContain('Check again')
    expect(document.querySelector('[data-testid="runtime-version-repository"]')).toBeNull()
  },
)

it.each(['success', 'failure'] as const)(
  'discards pending %s context when the API connection changes',
  async (outcome) => {
    const client = api()
    await mount(client)
    if (outcome === 'failure') {
      vi.mocked(client.check).mockRejectedValueOnce(new VersionRequestError('github-timeout'))
    }
    vi.mocked(client.get).mockRejectedValueOnce(new Error('identity unavailable'))
    await click()
    expect(document.body.textContent).toContain('Could not read the running version')
    const replacement = api({ ...checked, checkId: 'another-service', targetSha: R, status: 'same' })
    vi.mocked(replacement.get).mockResolvedValueOnce(
      snapshot({ ...checked, checkId: 'another-service', targetSha: R, status: 'same' }),
    )
    await act(async () => root!.render(createElement(VersionHarness, { api: replacement })))
    expect(document.querySelector('[data-testid="runtime-version-result"]')?.textContent).toContain(
      'matches official main',
    )
    expect(document.body.textContent).not.toContain('Check again')
    expect(document.body.textContent).not.toContain('Connecting to GitHub timed out')
    expect(document.querySelector('[data-testid="runtime-version-repository"]')).toBeNull()
    expect(replacement.check).not.toHaveBeenCalled()
  },
)

it.each(['github-rate-limit', 'github-invalid-response', 'github-response-too-large'])(
  'allows manual retry for %s without offering credentials',
  async (reason) => {
    const client = api()
    vi.mocked(client.check).mockRejectedValueOnce(new VersionRequestError(reason))
    await mount(client)
    await click()
    expect(document.querySelector('[data-testid="runtime-version-result"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="runtime-version-repository"]')).not.toBeNull()
    expect(document.querySelector('select, input, [role="dialog"]')).toBeNull()
    await click()
    expect(document.body.textContent).toContain('The official version differs')
  },
)

it.each(['check', 'identity'] as const)(
  'ignores duplicate clicks and ignores late %s responses after unmount',
  async (phase) => {
    const client = api()
    await mount(client)
    let complete!: () => void
    if (phase === 'check') {
      vi.mocked(client.check).mockImplementation(
        () =>
          new Promise((resolve) => {
            complete = () => resolve(checked)
          }),
      )
    } else {
      vi.mocked(client.get).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = () => resolve(snapshot(checked))
          }),
      )
    }
    await act(async () => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="runtime-version-check"]')!
      button.click()
      button.click()
    })
    expect(client.check).toHaveBeenCalledOnce()
    const signal =
      phase === 'check'
        ? vi.mocked(client.check).mock.calls[0]![0]!
        : vi.mocked(client.get).mock.calls.at(-1)![0]!
    await act(async () => root!.unmount())
    root = undefined
    expect(signal.aborted).toBe(true)
    await act(async () => complete())
    expect(document.querySelector('[data-testid="runtime-version-result"]')).toBeNull()
  },
)

it('recovers from a local snapshot read failure without starting an external check', async () => {
  const client = api()
  vi.mocked(client.get).mockRejectedValueOnce(new Error('local failure'))
  await mount(client)
  expect(document.body.textContent).toContain('Could not read the running version')
  await act(async () => document.querySelector<HTMLButtonElement>('button')!.click())
  expect(document.body.textContent).toContain('Current version')
  expect(client.check).not.toHaveBeenCalled()
})

it('sends empty same-origin requests and validates returned results without accepting arbitrary inputs', async () => {
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store', body: '{}' })
    return Response.json(checked)
  })
  await expect(versionApi(fetcher).check()).resolves.toEqual(checked)
  fetcher.mockResolvedValueOnce(Response.json({ targetSha: 'bad' }))
  await expect(versionApi(fetcher).check()).rejects.toMatchObject({ reason: 'invalid-response' })
})

function fakeDeadlineClock() {
  vi.useFakeTimers()
  // Native AbortSignal deadlines use host timers; advance that clock with the simulated network.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), ms)
    return controller.signal
  })
}

it.each(['get', 'check'] as const)(
  'allows reconnect and handshake before the %s request finishes within its backend budget',
  async (method) => {
    fakeDeadlineClock()
    const fetcher: typeof fetch = async (_url, init) => {
      const signal = init?.signal
      for (const ms of [10_000, 10_000, method === 'check' ? 14_000 : 29_000]) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            clearTimeout(timer)
            reject(signal?.reason)
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort)
            resolve()
          }, ms)
          signal?.addEventListener('abort', abort, { once: true })
        })
      }
      return Response.json(method === 'check' ? checked : snapshot(checked))
    }
    const outcome = versionApi(fetcher)
      [method]()
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
    await vi.advanceTimersByTimeAsync(method === 'check' ? 34_000 : 49_000)
    expect(await outcome).toEqual({ value: method === 'check' ? checked : snapshot(checked) })
  },
)

it.each(['headers', 'body'] as const)(
  'bounds the complete HTTP %s wait and still permits immediate caller cancellation',
  async (phase) => {
    fakeDeadlineClock()
    const fetcher: typeof fetch = (_url, init) => {
      const signal = init?.signal
      if (phase === 'headers') {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
        },
      })
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'application/json' } }))
    }
    let settled = false
    const outcome = versionApi(fetcher)
      .check()
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true
      })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await outcome).toMatchObject({ name: 'TimeoutError' })

    const caller = new AbortController()
    const cancelled = versionApi(fetcher)
      .check(caller.signal)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    await vi.advanceTimersByTimeAsync(100)
    caller.abort()
    expect(await cancelled).toMatchObject({ name: 'AbortError' })
  },
)

function createDesktopBridgeFixture(
  initialState: DesktopUpdaterState = { kind: 'up-to-date', latestVersion: '0.1.1', releaseUrl: null },
) {
  let current: DesktopUpdaterSnapshot = {
    currentVersion: '0.1.1',
    currentCommit: '033863d380000000000000000000000000000000',
    platform: 'darwin',
    arch: 'arm64',
    channel: 'latest',
    lastCheckedAt: '2026-12-24T00:00:00Z',
    state: initialState,
  }
  const listeners = new Set<(snapshot: DesktopUpdaterSnapshot) => void>()
  const emit = (state: DesktopUpdaterState) => {
    current = { ...current, state }
    for (const listener of listeners) listener(current)
  }
  const bridge: DesktopUpdaterBridge = {
    getState: vi.fn(async () => current),
    checkForUpdates: vi.fn(async () => current),
    cancelDownload: vi.fn(async () => {
      emit({ kind: 'idle' })
      return current
    }),
    installAndRestart: vi.fn(async () => current),
    openManualInstaller: vi.fn(async () => {}),
    openReleasePage: vi.fn(async () => {}),
    subscribe: vi.fn((listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }),
    onNavigateDiagnostics: vi.fn(() => () => {}),
  }
  return { bridge, emit }
}

it('renders all desktop updater states, actions, and bilingual release notes when window.aghDesktopUpdater is present', async () => {
  const { bridge, emit } = createDesktopBridgeFixture()
  Object.assign(globalThis, { aghDesktopUpdater: bridge })
  const client = api()
  const host = await mount(client)

  expect(host.querySelector('[data-testid="runtime-version-semver"]')?.textContent).toBe('v0.1.1')
  expect(host.querySelector('[data-testid="runtime-version-commit"]')?.textContent).toBe('033863d')
  expect(host.querySelector('[data-testid="runtime-version-result"]')?.textContent).toContain('Up to date')

  await act(async () => emit({ kind: 'checking' }))
  expect(host.querySelector('[data-testid="runtime-version-block"]')?.getAttribute('aria-busy')).toBe('true')
  expect(host.textContent).toContain('Checking for updates')

  const notes = {
    en: ['Add signed desktop auto-update'],
    'zh-CN': ['新增桌面端签名自动更新'],
  }
  const releaseUrl = 'https://github.com/AgnesAI-Labs/agnes-harness/releases/tag/desktop-v0.1.2'

  await act(async () =>
    emit({
      kind: 'downloading',
      targetVersion: '0.1.2',
      receivedBytes: 12 * 1024 * 1024,
      totalBytes: 48 * 1024 * 1024,
      percent: 25,
      notes,
      releaseUrl,
    }),
  )
  expect(host.textContent).toContain('Downloading v0.1.2 (25%)')
  expect(host.querySelector('[data-testid="desktop-updater-size"]')?.textContent).toBe('12.0 MB / 48.0 MB')
  expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25')
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="desktop-updater-cancel"]')?.click(),
  )
  expect(bridge.cancelDownload).toHaveBeenCalledOnce()

  await act(async () =>
    emit({
      kind: 'ready',
      targetVersion: '0.1.2',
      notes,
      releaseUrl,
      assetPath: '/tmp/Agnes-Harness-macos-arm64.dmg',
      sha256: 'a'.repeat(64),
      size: 48 * 1024 * 1024,
    }),
  )
  expect(host.querySelector('[data-testid="desktop-updater-notes"]')?.textContent).toContain(
    'Add signed desktop auto-update',
  )
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="desktop-updater-install"]')?.click(),
  )
  expect(bridge.installAndRestart).toHaveBeenCalledOnce()

  await act(async () =>
    emit({
      kind: 'blocked-busy',
      targetVersion: '0.1.2',
      activeCount: 2,
      runningCount: 1,
      waitingCount: 1,
      reason: 'active-tasks',
      notes,
      releaseUrl,
    }),
  )
  expect(host.querySelector('[data-testid="desktop-updater-busy-banner"]')?.textContent).toContain(
    '2 active task(s)',
  )
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="desktop-updater-recheck-install"]')?.click(),
  )
  expect(bridge.installAndRestart).toHaveBeenCalledTimes(2)

  await act(async () =>
    emit({
      kind: 'manual-required',
      targetVersion: '0.1.2',
      reason: 'app-translocated',
      assetPath: '/tmp/Agnes-Harness-macos-arm64.dmg',
      notes,
      releaseUrl,
    }),
  )
  expect(host.querySelector('[data-testid="desktop-updater-manual-banner"]')?.textContent).toContain(
    'drag Agnes Harness into Applications',
  )
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="desktop-updater-open-installer"]')?.click(),
  )
  expect(bridge.openManualInstaller).toHaveBeenCalledOnce()

  for (const [code, expectedCopy] of [
    ['signing-key-unconfigured', 'signing key is not configured'],
    ['invalid-signature', 'signature verification failed'],
    ['sha256-mismatch', 'SHA-256 verification'],
    ['daemon-stop-failed', 'stop the local daemon cleanly'],
    ['network-error', 'Could not reach GitHub Releases'],
  ] as const) {
    await act(async () =>
      emit({
        kind: 'error',
        code,
        message: 'raw message',
        retryable: code !== 'signing-key-unconfigured',
        releaseUrl,
        targetVersion: '0.1.2',
      }),
    )
    expect(host.querySelector('[data-testid="runtime-version-result"]')?.textContent).toContain(expectedCopy)
  }

  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="desktop-updater-retry"]')?.click(),
  )
  expect(bridge.checkForUpdates).toHaveBeenCalledOnce()
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="desktop-updater-release"]')?.click(),
  )
  expect(bridge.openReleasePage).toHaveBeenCalledOnce()
})
