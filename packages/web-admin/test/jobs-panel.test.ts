/** @vitest-environment happy-dom */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { bindJobsSessions, jobsSessions, type SessionJob, sessionJobsApi } from '../src/settings/jobs-api.js'
import { JobsPanel } from '../src/settings/jobs-panel.js'
import { terminalKey, terminalScreen } from '../src/settings/terminal-screen.js'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => {
  localStorage.clear()
  document.body.replaceChildren()
})

it('selects a valid session by title, reads output and confirms only human-owned stops', async () => {
  localStorage.setItem('agnes.jobs.session', 'deleted-session')
  const job: SessionJob = {
    id: 'human-job',
    owner: 'human',
    kind: 'shell',
    command: 'sleep 10',
    cwd: '/w',
    status: 'running',
    code: null,
    truncated: false,
    stdout: 'ready\n',
  }
  let refuseStop = true
  const api = {
    read: vi.fn(async (_scope: string, id?: string) => ({
      jobs: [job, { ...job, id: 'agent-job', owner: 'agent' as const }],
      completions: [],
      ...(id ? { job } : {}),
    })),
    control: vi.fn(async () => ({ ok: !refuseStop })),
  }
  const sessions = {
    current: () => 'session-a',
    list: async () => [
      { id: 'session-a', title: 'Release review', workspace: 'demo', createdAt: new Date().toISOString() },
    ],
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(JobsPanel, { api, sessions })))
    await act(async () => {})
    expect(api.read).toHaveBeenCalledWith('session-a', undefined)
    expect(localStorage.getItem('agnes.jobs.session')).toBeNull()
    expect(host.querySelector('[data-testid="jobs-session"]')?.textContent).toContain('Release review')
    expect(host.textContent).not.toContain('session-a')
    expect(host.querySelector<HTMLElement>('[data-testid="jobs-session-context"]')?.dataset.open).toBe(
      'false',
    )
    // The stamp rides in the title's line box, so both share one baseline instead of two aligned cells.
    expect(
      host
        .querySelector(
          '[data-testid="jobs-session-context"] .agh-disclosure-title .jobs-session-updated time',
        )
        ?.getAttribute('datetime'),
    ).toBeTruthy()
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="session-job-human-job"] button')?.click(),
    )
    expect(host.querySelector('[data-testid="job-output"]')?.textContent).toContain('ready')
    const menuFor = (id: string) =>
      host.querySelector<HTMLButtonElement>(
        '[data-testid="session-job-' + id + '"] button[aria-haspopup="menu"]',
      )!
    await act(async () => menuFor('agent-job').click())
    const agentStop = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!
    expect(agentStop.getAttribute('aria-disabled')).toBe('true')
    await act(async () => agentStop.click())
    expect(api.control).not.toHaveBeenCalled()
    await act(async () => menuFor('agent-job').click())
    await act(async () => menuFor('human-job').click())
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[role="menuitem"]:not([aria-disabled="true"])')?.click(),
    )
    expect(api.control).not.toHaveBeenCalled()
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="jobs-stop-cancel"]')?.click(),
    )
    expect(api.control).not.toHaveBeenCalled()
    await act(async () => menuFor('human-job').click())
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[role="menuitem"]:not([aria-disabled="true"])')?.click(),
    )
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="jobs-stop-confirm"]')?.click(),
    )
    expect(api.control).toHaveBeenCalledWith('session-a', { operation: 'kill', jobId: 'human-job' })
    expect(document.querySelector('[data-testid="jobs-stop-confirm"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="jobs-error"]')).not.toBeNull()
    refuseStop = false
    const release = await act(async () => bindJobsSessions(sessions))
    await act(async () => release())
    await act(async () => requiredElement('[data-testid="jobs-stop-confirm"]').click())
    expect(host.querySelector('[data-testid="jobs-error"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
  }
})
it('renders terminal control bytes safely and maps interactive keys', () => {
  expect(terminalScreen('hello\rX\x1b[K')).toBe('X')
  expect(terminalScreen('\x1b[31m<unsafe>\x1b[0m')).toBe('<unsafe>')
  for (const first of ['\x07', '\x1b\\']) {
    for (const second of ['\x07', '\x1b\\']) {
      expect.soft(terminalScreen(`A\x1b]0;one${first}MIDDLE\x1b]0;two${second}B`)).toBe('AMIDDLEB')
    }
  }
  expect.soft(terminalScreen('A\x1b]0;unfinished\n<hidden>\x1b')).toBe('A')
  for (const columns of [5, 8, 10, 38]) {
    const full = 'abcde'.padEnd(columns, 'x')
    const screen = (suffix: string) => terminalScreen(full + suffix, columns)
    expect.soft(screen('')).toBe(full)
    expect.soft(screen('\rZ')).toBe(`Z${full.slice(1)}`)
    expect.soft(screen('\nZ')).toBe(`${full}\n${' '.repeat(columns - 1)}Z`)
    expect.soft(screen('\r\nZ')).toBe(`${full}\nZ`)
    expect.soft(screen('\bZ')).toBe(`${full.slice(0, -2)}Z${full.slice(-1)}`)
    for (const suffix of ['\b\bZ', '\x1b[2DZ']) {
      expect.soft(screen(suffix)).toBe(`${full.slice(0, -3)}Z${full.slice(-2)}`)
    }
    for (const control of ['', '\t', '\x1b[K', '\x1b[0K', '\x1b[31m', '\x1b]0;title\x07']) {
      expect.soft(screen(`${control}Z`)).toBe(`${full}\nZ`)
    }
    expect.soft(screen('\x1b[2KZ')).toBe('\nZ')
  }
  expect(terminalScreen('abcde'.repeat(301), 5).split('\n')).toEqual(Array(300).fill('abcde'))
  const long = 'x'.repeat(5200)
  for (const [columns, width] of [
    [0, 1],
    [-1, 1],
    [2.5, 3],
    [NaN, 100],
    [Infinity, 100],
    [-Infinity, 100],
  ] as const) {
    const lines = terminalScreen(long, columns, 5200).split('\n')
    expect.soft(lines.length, String(columns)).toBe(Math.min(4096, Math.ceil(long.length / width)))
    expect.soft(lines[0]?.length, String(columns)).toBe(width)
    expect.soft(lines.at(-1)?.length, String(columns)).toBe(long.length % width || width)
  }
  expect(terminalKey({ key: 'ArrowUp', ctrlKey: false, altKey: false, metaKey: false })).toBe('\x1b[A')
  expect(terminalKey({ key: 'c', ctrlKey: true, altKey: false, metaKey: false })).toBe('\x03')
})

it('rests with no running jobs, backs off active reads and pauses while hidden', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  let hidden = false
  const visible = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  let running = false
  const job: SessionJob = {
    id: 'job',
    kind: 'shell',
    command: 'sleep 10',
    cwd: '/fixture',
    status: 'running',
    code: null,
    truncated: false,
  }
  const api = { read: vi.fn(async () => ({ jobs: running ? [job] : [], completions: [] })), control: vi.fn() }
  const sessions = {
    current: () => 'fixture',
    list: async () => [
      { id: 'fixture', title: 'Fixture', workspace: '/fixture', createdAt: new Date().toISOString() },
    ],
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(JobsPanel, { api, sessions })))
    expect(api.read).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(api.read).toHaveBeenCalledTimes(1)
    running = true
    await act(async () => window.dispatchEvent(new Event('agnes:jobs-changed')))
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(api.read).toHaveBeenCalledTimes(3)
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(api.read).toHaveBeenCalledTimes(3)
    hidden = true
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(api.read).toHaveBeenCalledTimes(3)
    running = false
    hidden = false
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(api.read).toHaveBeenCalledTimes(4)
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(api.read).toHaveBeenCalledTimes(4)
  } finally {
    await act(async () => root.unmount())
    visible.mockRestore()
    vi.useRealTimers()
  }
})

it('uses the session job binding RPC from the existing management UI API', async () => {
  const call = vi.fn(async (method: string) =>
    method.endsWith('.read') ? { jobs: [], completions: [] } : { output: { id: 'community-terminal' } },
  )
  const api = sessionJobsApi()
  const sessions = jobsSessions()
  const dispose = bindJobsSessions({ current: () => 'community-session', list: async () => [], call })
  try {
    expect(sessions.current()).toBe('community-session')
    await expect(api.read('community-session')).resolves.toEqual({ jobs: [], completions: [] })
    expect(call).toHaveBeenCalledWith('_agnes/v1/session.jobs.read', { sessionId: 'community-session' })
    await expect(api.control('community-session', { operation: 'open' })).resolves.toEqual({
      id: 'community-terminal',
    })
    expect(call).toHaveBeenCalledWith('_agnes/v1/session.jobs.control', {
      sessionId: 'community-session',
      operation: 'open',
      commandId: expect.any(String),
    })
    const next = jobSource('Replacement')
    const release = bindJobsSessions(next)
    try {
      dispose()
      expect(sessions.current()).toBe('same-session')
      await expect(sessions.list()).resolves.toEqual(await next.list())
      await expect(api.read('same-session')).resolves.toMatchObject({ jobs: [next.job] })
    } finally {
      release()
    }
  } finally {
    dispose()
  }
  expect(sessions.current()).toBeUndefined()
  await expect(sessions.list()).rejects.toThrow('unavailable')
  await expect(api.read('community-session')).rejects.toThrow('unavailable')
  await expect(api.control('community-session', { operation: 'open' })).rejects.toThrow('unavailable')
})

function jobSource(title: string) {
  const job: SessionJob = {
    id: 'human-job',
    owner: 'human',
    kind: 'shell',
    command: `run ${title}`,
    cwd: '/w',
    status: 'running',
    code: null,
    truncated: false,
    stdout: `output ${title}`,
  }
  const read = vi.fn(async (_scope: string, id?: string) => ({
    jobs: [job],
    completions: [],
    ...(id ? { job } : {}),
  }))
  const control = vi.fn(async (): Promise<unknown> => ({ ok: true }))
  return {
    job,
    read,
    control,
    current: () => 'same-session',
    list: async () => [{ id: 'same-session', title, workspace: 'test', createdAt: '2026-10-20T00:00:00Z' }],
    call: vi.fn(async (method: string, params: Record<string, unknown>) =>
      method.endsWith('.read')
        ? read(String(params.sessionId), params.jobId as string | undefined)
        : { output: await control() },
    ),
  }
}

function requiredElement(selector: string, parent: ParentNode = document) {
  const element = parent.querySelector<HTMLElement>(selector)
  if (!element) throw new Error(`Missing ${selector}`)
  return element
}

async function openStop(host: HTMLElement) {
  await act(async () =>
    requiredElement('[data-testid="session-job-human-job"] button[aria-haspopup="menu"]', host).click(),
  )
  await act(async () => requiredElement('[role="menuitem"]').click())
  return requiredElement('[data-testid="jobs-stop-confirm"]')
}

it.each(['replace', 'same object', 'release', 'injected api', 'injected sessions'])(
  'retires the bound stop and poll before commit on %s',
  async (change) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = jobSource('Original')
    const next = change === 'same object' ? first : jobSource('Replacement')
    const custom = jobSource('Custom')
    const props =
      change === 'injected api' ? { api: custom } : change === 'injected sessions' ? { sessions: custom } : {}
    let dispose: (() => void) | undefined
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const release = await act(async () => bindJobsSessions(first))
    try {
      await act(async () => root.render(createElement(JobsPanel, props)))
      await act(async () => requiredElement('[data-testid="session-job-human-job"] button', host).click())
      expect(host.textContent).toContain((props.api ?? first).job.stdout)
      const stale = await openStop(host)
      for (const source of [first, custom]) source.read.mockClear()
      await act(async () => {
        if (change !== 'release') dispose = bindJobsSessions(next)
        else release()
        stale.click()
        vi.advanceTimersByTime(1000)
        for (const source of [first, next, custom]) {
          expect(source.control).not.toHaveBeenCalled()
          expect(source.read).not.toHaveBeenCalled()
        }
        release()
      })
      expect(document.querySelector('[data-testid="jobs-stop-confirm"]')).toBeNull()
      expect(host.querySelector('[data-testid="job-output"]')).toBeNull()
      if (change !== 'same object') expect(host.textContent).not.toContain('Original')
      if (change === 'release') return
      expect(host.textContent).toContain((props.api ?? next).job.command)
      if (props.sessions)
        expect(requiredElement('[data-testid="jobs-session"]', host).textContent).toContain('Custom')
      const confirm = await openStop(host)
      await act(async () => confirm.click())
      if (props.api) {
        expect(custom.control).toHaveBeenCalled()
        expect(next.control).not.toHaveBeenCalled()
      } else {
        expect(next.call).toHaveBeenCalledWith(
          '_agnes/v1/session.jobs.control',
          expect.objectContaining({ sessionId: 'same-session', operation: 'kill', jobId: 'human-job' }),
        )
      }
    } finally {
      await act(async () => root.unmount())
      dispose?.()
      release()
      vi.useRealTimers()
    }
  },
)

it.each(
  ['injected', 'default'].flatMap((source) => ['saved', 'failed'].map((outcome) => ({ source, outcome }))),
)(
  'ignores an old $source job stop $outcome even when the replacement has the same session id',
  async ({ source, outcome }) => {
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    const pending = new Promise((ok, fail) => {
      resolve = ok
      reject = fail
    })
    const first = jobSource('Original')
    first.control.mockReturnValue(pending)
    const next = jobSource('Replacement')
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    let release: (() => void) | undefined
    const draw = (api: typeof first) =>
      act(async () => {
        if (source === 'injected') root.render(createElement(JobsPanel, { api, sessions: first }))
        else {
          release = bindJobsSessions(api)
          if (api === first) root.render(createElement(JobsPanel))
        }
      })
    try {
      await draw(first)
      const confirm = await openStop(host)
      await act(async () => confirm.click())
      expect(first.control).toHaveBeenCalled()
      await draw(next)
      first.read.mockClear()
      next.read.mockClear()
      await act(async () => (outcome === 'saved' ? resolve({ ok: true }) : reject(new Error('old stop'))))
      expect(first.read).not.toHaveBeenCalled()
      expect(next.read).not.toHaveBeenCalled()
      expect(host.querySelector('[data-testid="jobs-error"]')).toBeNull()
      expect(host.textContent).toContain('run Replacement')
    } finally {
      await act(async () => root.unmount())
      release?.()
    }
  },
)

it.each(['list', 'selection', 'snapshot'])(
  'ignores late default %s and preserves the new preference',
  async (stage) => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const first = jobSource('Original')
    const next = jobSource('Replacement')
    const release = await act(async () =>
      bindJobsSessions({
        current: () => (stage === 'snapshot' ? 'original' : undefined),
        list: async () => {
          if (stage === 'list') await pending
          return [{ id: 'original', title: 'Original', workspace: 'test', createdAt: '2026-10-20T00:00:00Z' }]
        },
        call: async () => {
          await pending
          return { jobs: [first.job], completions: [], job: first.job }
        },
      }),
    )
    localStorage.setItem('agnes.jobs.session', 'same-session')
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    let dispose: (() => void) | undefined
    try {
      await act(async () => root.render(createElement(JobsPanel)))
      await act(async () => {
        localStorage.setItem('agnes.jobs.session', 'same-session')
        dispose = bindJobsSessions(next)
      })
      next.read.mockClear()
      await act(async () => finish())
      expect(next.read).not.toHaveBeenCalled()
      expect(localStorage.getItem('agnes.jobs.session')).toBe('same-session')
      expect(host.textContent).not.toContain('Original')
      expect(host.textContent).toContain('run Replacement')
    } finally {
      await act(async () => root.unmount())
      dispose?.()
      release()
    }
  },
)

it('routes back to diagnostics with a bubbling string event and optional callback when no sessions exist', async () => {
  const api = { read: vi.fn(), control: vi.fn() }
  const sessions = { current: () => undefined, list: async () => [] }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const routed: unknown[] = []
  host.addEventListener('agnes:settings-route', (event) => routed.push((event as CustomEvent).detail))
  try {
    await act(async () => root.render(createElement(JobsPanel, { api, sessions })))
    await act(async () => {})
    const backBtn = host.querySelector<HTMLButtonElement>('[data-testid="jobs-back-diagnostics"]')
    expect(backBtn).not.toBeNull()
    await act(async () => backBtn?.click())
    expect(routed).toEqual(['diagnostics'])

    const onBackToDiagnostics = vi.fn()
    await act(async () => root.render(createElement(JobsPanel, { api, sessions, onBackToDiagnostics })))
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="jobs-back-diagnostics"]')?.click(),
    )
    expect(onBackToDiagnostics).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => root.unmount())
  }
})
