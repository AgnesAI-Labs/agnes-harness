/** @vitest-environment happy-dom */
import './terminal-fixture.js'
import type { SessionJob } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { createCatalogTranslator, renderRegion, unmountRegion } from '@agnes/web-ui'
import { fireEvent, within } from '@testing-library/dom'
import { flushSync } from 'react-dom'
import { afterEach, expect, it, vi } from 'vitest'
import type { WorkbenchContext } from '../src/workbench/context.js'
import { workbenchLocaleCatalog } from '../src/workbench/locales.js'
import { sessionCount } from '../src/workbench/tab-counts.js'
import { TerminalPanel } from '../src/workbench/terminal-panel.js'
import {
  readTerminalShell,
  rememberTerminalShell,
  terminalShellScope,
} from '../src/workbench/terminal-preferences.js'
import { TerminalView } from '../src/workbench/terminal-view.js'
import { act } from './workbench-act.js'

const job = (patch: Partial<SessionJob> = {}): SessionJob => ({
  id: 'job',
  owner: 'agent',
  ownerSessionId: 's',
  kind: 'pty',
  command: 'npx serve .',
  cwd: '/work/site',
  status: 'running',
  code: null,
  truncated: false,
  stdout: '',
  stderr: '',
  ...patch,
})
const hosts: HTMLElement[] = []
function mount(jobs = [job()], selection?: unknown, terminalBackend?: WorkbenchContext['terminalBackend']) {
  let nextHumanId = 1
  const jobsControl = vi.fn(
    async (input: { operation: string; shell?: 'zsh' | 'bash' | 'pwsh'; jobId?: string }) => {
      if (input.operation === 'open') {
        while (jobs.some((row) => row.id === `human-${nextHumanId}`)) nextHumanId++
        const row = job({
          id: `human-${nextHumanId++}`,
          owner: 'human',
          shell: input.shell ?? 'bash',
          command: input.shell ?? 'bash',
        })
        jobs.push(row)
        return { output: row }
      }
      const row = jobs.find((row) => row.id === input.jobId)
      if (input.operation === 'kill' && row) {
        row.status = 'killed'
        row.code = -1
        return { output: row }
      }
      return { output: { ok: true } }
    },
  )
  const session = {
    id: 's',
    jobsRead: async (id?: string) => ({
      jobs: jobs.map(({ stdout, stderr, ...row }) => row),
      completions: jobs.filter((row) => row.status !== 'running'),
      ...(id ? { job: jobs.find((row) => row.id === id) } : {}),
    }),
    jobsControl,
  } as unknown as Session
  const host = document.createElement('div')
  document.body.append(host)
  hosts.push(host)
  const t = createCatalogTranslator(workbenchLocaleCatalog, 'zh-CN')
  const render = (next: unknown, environment = terminalBackend, panelVisible?: boolean) =>
    renderRegion(
      host,
      <TerminalPanel
        context={{
          t,
          data: { session, disabled: false, terminalBackend: environment, panelVisible },
          selection: next,
        }}
      />,
    )
  render(selection)
  return { host, jobsControl, session, render }
}
afterEach(() => {
  for (const host of hosts.splice(0)) {
    unmountRegion(host)
    host.remove()
  }
  localStorage.clear()
  vi.restoreAllMocks()
})
const click = (node: Element | null) => {
  if (!node) throw new Error('Missing control')
  flushSync(() => fireEvent.click(node))
}
const attachmentKey = 'agnes.workbench.terminals.s'
function trackAttachmentWrites() {
  // happy-dom binds Storage methods lazily to the instance.
  void localStorage.setItem
  const storage = vi.spyOn(localStorage, 'setItem')
  return () => storage.mock.calls.filter(([key]) => key === attachmentKey).map(([, value]) => value)
}
async function refreshTerminal(times = 1) {
  for (let i = 0; i < times; i++) {
    await act(async () => window.dispatchEvent(new Event('focus')))
  }
}

it.each([
  ['linux', 'bash'],
  ['win32', 'pwsh'],
  ['darwin', 'zsh'],
] as const)(
  'uses the %s cloud terminal default without inheriting the local shell',
  async (platform, shell) => {
    localStorage.setItem('agnes.workbench.terminal.shell', shell === 'pwsh' ? 'bash' : 'pwsh')
    const { host, jobsControl } = mount([], undefined, {
      platform,
      remoteOrigin: 'https://cloud.example.com',
    })
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid=terminal-new]')?.getAttribute('aria-label')).toContain(
        `(${platform === 'win32' ? 'PowerShell' : shell})`,
      ),
    )
    click(host.querySelector('[data-testid=terminal-new]'))
    await vi.waitFor(() =>
      expect(jobsControl).toHaveBeenCalledWith({ operation: 'open', shell, columns: 100, rows: 30 }),
    )
    expect(localStorage.getItem('agnes.workbench.terminal.shell')).toBe(shell === 'pwsh' ? 'bash' : 'pwsh')
  },
)
async function menu(tab: Element, keyboard = false) {
  flushSync(() =>
    keyboard ? fireEvent.keyDown(tab, { key: 'F10', shiftKey: true }) : fireEvent.contextMenu(tab),
  )
  let popup: HTMLElement | null = null
  await vi.waitFor(() => {
    const id = tab.getAttribute('aria-controls')
    popup = id ? document.getElementById(id) : null
    expect(popup?.getAttribute('role')).toBe('menu')
  })
  return within(popup as unknown as HTMLElement)
}

it.each([
  ['local-linux', 'linux', 'bash'],
  ['local-windows', 'win32', 'pwsh'],
  ['cloud-unknown', undefined, undefined],
] as const)(
  'keeps execution preferences for %s independent of the browser and legacy shell',
  async (backend, platform, expected) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    localStorage.setItem('agnes.workbench.terminal.shell', 'zsh')
    const { host, jobsControl } = mount([], undefined, { backend, platform, remoteOrigin: undefined })
    click(host.querySelector('[data-testid=terminal-new]'))
    await vi.waitFor(() => expect(jobsControl).toHaveBeenCalledOnce())
    expect(jobsControl).toHaveBeenCalledWith({
      operation: 'open',
      ...(expected ? { shell: expected } : {}),
      columns: 100,
      rows: 30,
    })
    expect(localStorage.getItem('agnes.workbench.terminal.shell')).toBe('zsh')
  },
)

it.each(['backend', 'platform'] as const)(
  'persists only accepted shells for the current %s',
  async (change) => {
    const start = { backend: 'cloud-a', remoteOrigin: 'https://cloud.example.com', platform: 'linux' }
    const scope = terminalShellScope(start.remoteOrigin, start.platform, start.backend)
    rememberTerminalShell('zsh', scope)
    const { host, jobsControl, render } = mount([], undefined, start)
    jobsControl.mockRejectedValueOnce(new Error('fixture shell unavailable'))
    const actions = await menu(host.querySelector('[data-testid=terminal-new]') as HTMLElement)
    click(actions.getByRole('menuitem', { name: /pwsh/ }))
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid=terminal-new]')?.hasAttribute('disabled')).toBe(false),
    )
    expect(jobsControl).toHaveBeenCalledOnce()
    expect(readTerminalShell(scope, 'linux')).toBe('zsh')
    let finish!: () => void
    jobsControl.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ output: { ok: true } })
        }),
    )
    const choices = await menu(host.querySelector('[data-testid=terminal-new]') as HTMLElement)
    click(choices.getByRole('menuitem', { name: /bash/ }))
    const destination =
      change === 'backend' ? { ...start, backend: 'cloud-b' } : { ...start, platform: 'darwin' }
    await act(async () => render(undefined, destination))
    await act(async () => finish())
    expect(readTerminalShell(scope, 'linux')).toBe('zsh')
    const nextScope = terminalShellScope(destination.remoteOrigin, destination.platform, destination.backend)
    expect(readTerminalShell(nextScope, destination.platform)).toBe(change === 'backend' ? 'bash' : 'zsh')
    const accepted = await menu(host.querySelector('[data-testid=terminal-new]') as HTMLElement)
    click(accepted.getByRole('menuitem', { name: /pwsh/ }))
    await vi.waitFor(() => expect(readTerminalShell(nextScope, destination.platform)).toBe('pwsh'))
    expect(readTerminalShell(scope, 'linux')).toBe('zsh')
  },
)

it('opens no terminal until asked, lists Agent jobs read-only, retains completed output until removal and supports shell menus', async () => {
  localStorage.setItem('agnes.workbench.terminal.shell', 'zsh')
  const agent = job()
  const listed = [agent]
  const { host, jobsControl } = mount(listed)
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(1))
  // Opening the dock to watch the agent starts no shell for the person.
  expect(jobsControl.mock.calls.filter(([input]) => input.operation === 'open')).toHaveLength(0)
  click(host.querySelector('[data-testid=terminal-new]'))
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(2))
  expect(host.querySelector('.workbench-terminal-tabs')?.getAttribute('role')).toBe('toolbar')
  expect(jobsControl).toHaveBeenCalledWith({ operation: 'open', shell: 'zsh', columns: 100, rows: 30 })
  expect(jobsControl.mock.calls.filter(([input]) => input.operation === 'open')).toHaveLength(1)
  expect(host.textContent).not.toContain('关闭工作台后')
  click(host.querySelector('#terminal-tab-job'))
  await vi.waitFor(() =>
    expect(host.querySelector('.workbench-terminal-readonly')?.textContent).toContain(
      '智能体运行的命令 · 只读',
    ),
  )
  await vi.waitFor(() => expect(host.querySelector('input')?.disabled).toBe(true))
  agent.status = 'failed'
  agent.code = 1
  agent.stdout = 'retained output'
  // The panel polls once a second after each read, as long as waitFor's own deadline; ask for the
  // catch-up read a returning window gets instead of racing the next tick.
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(host.textContent).toContain('退出 1'))
  await vi.waitFor(() => expect(host.textContent).toContain('retained output'))
  listed.splice(0, 1) // The backend registry can evict a completed job; the followed output remains available.
  click(host.querySelector('#terminal-tab-human-1'))
  click(host.querySelector('#terminal-tab-job'))
  await vi.waitFor(() => expect(host.textContent).toContain('retained output'))
  expect(host.querySelector('#terminal-tab-job')?.getAttribute('aria-pressed')).toBe('true')
  const agentActions = await menu(host.querySelector('#terminal-tab-job') as HTMLElement, true)
  expect(agentActions.queryByText('重命名')).toBeNull()
  click(agentActions.getByText('取消跟随'))
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(1))
  const actions = await menu(host.querySelector('[data-testid=terminal-new]') as HTMLElement)
  click(actions.getByRole('menuitem', { name: /新建终端 · bash/ }))
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(2))
  expect(localStorage.getItem('agnes.workbench.terminal.shell')).toBe('bash')
  click(host.querySelector('[data-testid=terminal-new]'))
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(3))
  const tabs = [...host.querySelectorAll('[data-testid=terminal-tab]')]
  expect(new Set(tabs.map((tab) => tab.id)).size).toBe(3)
  expect(new Set(listed.map((row) => row.id)).size).toBe(3)
  for (const { id } of listed) {
    const tab = host.querySelector(`#terminal-tab-${id}`)
    click(tab)
    expect(host.querySelectorAll('[data-testid=terminal-tab][aria-pressed=true]')).toHaveLength(1)
    expect(tab?.getAttribute('aria-pressed')).toBe('true')
    const resize = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(
        `#terminal-job-content[aria-labelledby="terminal-tab-${id}"] [data-testid=terminal-fixture-resize]`,
      )
      expect(button?.disabled).toBe(false)
      return button
    })
    click(resize)
    expect(jobsControl).toHaveBeenLastCalledWith({ operation: 'resize', jobId: id, columns: 80, rows: 24 })
  }

  const selected = host.querySelector('[data-testid=terminal-tab][aria-pressed=true]')?.id
  listed.unshift(job({ id: 'newer' }), job({ id: 'older' }))
  await refreshTerminal()
  expect([...host.querySelectorAll('[data-testid=terminal-tab]')].map((tab) => tab.id)).toEqual([
    ...tabs.map((tab) => tab.id),
    'terminal-tab-newer',
    'terminal-tab-older',
  ])
  expect(host.querySelector('[data-testid=terminal-tab][aria-pressed=true]')?.id).toBe(selected)
})

it('names a built-in child agent as a subagent and keeps a provider name that means something', async () => {
  const builtIn = job({
    id: 'child:agent:c453a576192f05',
    kind: 'child',
    command: 'in-process',
  })
  const external = job({ id: 'child:external:7f21', kind: 'child', command: 'acp' })
  const { host } = mount([builtIn, external])
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(2))
  const tabs = [...host.querySelectorAll('[data-testid=terminal-tab]')].map((tab) => tab.textContent)
  expect(tabs[0]).toContain('子智能体')
  // The child id still tells two subagents apart.
  expect(tabs[0]).toContain('192f05')
  expect(tabs[0]).not.toContain('in-process')
  expect(tabs[1]).toContain('acp')
})

it('reads a child agent job as the messages it reported, not as a fixed-width screen', async () => {
  const child = job({
    id: 'child:agent:192f05',
    kind: 'child',
    command: 'in-process',
    stdout: '## 结论\n\n- 读了 `registry.ts` 里的 **syncChildren**\n',
  })
  const { host } = mount([child])
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(1))
  await vi.waitFor(() => expect(host.querySelector('.workbench-child-report')?.textContent).toContain('结论'))
  const report = host.querySelector('.workbench-child-report') as HTMLElement
  expect(report.getAttribute('aria-label')).toBe('子智能体消息')
  expect(report.querySelector('h2')?.textContent).toBe('结论')
  expect(report.querySelector('strong')?.textContent).toBe('syncChildren')
  expect(report.querySelector('code')?.textContent).toBe('registry.ts')
  // A terminal screen would break these lines at its own column count instead of the pane's width.
  expect(host.querySelector('.agh-terminal-screen')).toBeNull()
  expect(host.textContent).toContain('子智能体消息 · 只读')
  child.stdout += '\n\n[Demo model] Hello! Say "call <tool>" to try it. All messages received.'
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(report.textContent).toContain('All messages received.'))
  expect(report.textContent).toContain('call <tool>')
  expect(report.querySelector('tool')).toBeNull()
  expect(report.querySelector('code')?.textContent).toBe('registry.ts')
})

it('closes a finished child report with the state it ended in', async () => {
  const child = job({ id: 'child:agent:7f21', kind: 'child', command: 'in-process', stdout: 'done' })
  const writes = trackAttachmentWrites()
  const listed = [child]
  const { host, session, render } = mount(listed)
  const reads = vi.spyOn(session, 'jobsRead')
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(1))
  child.status = 'failed'
  child.code = -1
  // The panel polls once a second after each read, as long as waitFor's own deadline; ask for the
  // catch-up read a returning window gets instead of racing the next tick.
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(host.querySelector('.workbench-child-report-foot')?.textContent).toBe('失败'))
  expect(host.querySelector('.workbench-child-report-foot')?.getAttribute('data-tone')).toBe('danger')

  const before = writes().length
  reads.mockClear()
  await refreshTerminal(60)
  expect(reads).toHaveBeenCalledTimes(60)
  expect.soft(writes().slice(before)).toHaveLength(0)

  listed.pop()
  reads.mockResolvedValueOnce({ jobs: [], completions: [], job: { ...child, stdout: 'final output' } })
  await refreshTerminal()
  expect(host.querySelector('.workbench-child-report')?.textContent).toContain('final output')
  reads.mockRejectedValueOnce(new Error('JOB_NOT_FOUND'))
  await refreshTerminal()
  expect(host.querySelector('.workbench-child-report')?.textContent).toContain('final output')
  expect(host.querySelector('[data-testid=terminal-tab]')?.getAttribute('aria-pressed')).toBe('true')

  click(host.querySelector('[data-testid=terminal-tab-close]'))
  reads.mockClear()
  await refreshTerminal()
  expect(reads).toHaveBeenCalled()
  expect(localStorage.getItem(attachmentKey)).toBe('[]')

  reads.mockRejectedValueOnce(new Error('JOB_NOT_FOUND'))
  await act(async () => render({ childId: 'agent:7f21' }))
  expect(host.querySelector('[data-testid=terminal-child-unavailable]')).not.toBeNull()
  expect(host.querySelector('.workbench-child-report')).toBeNull()
  expect(host.querySelector('[data-testid=terminal-tab]')).toBeNull()

  const diagnosticId = '00000000-0000-4000-8000-000000000002'
  reads.mockRejectedValueOnce({ data: { code: 'CAPABILITY_DENIED', diagnosticId } })
  await refreshTerminal()
  expect(host.textContent).toContain(diagnosticId)
  expect(host.querySelector('.workbench-child-report')).toBeNull()

  const { stdout, stderr, ...metadata } = child
  reads.mockResolvedValueOnce({ jobs: [metadata], completions: [] })
  await refreshTerminal()
  expect(host.querySelector('[data-testid=terminal-tab]')?.getAttribute('aria-pressed')).toBe('true')
  expect(host.querySelector('.workbench-child-report')).not.toBeNull()
  expect(host.textContent).not.toContain('final output')
  expect(host.textContent).not.toContain(diagnosticId)
})

it('opens no terminal on mount or remount, and starts one from the minimal new button', async () => {
  const writes = trackAttachmentWrites()
  const { host, jobsControl, session } = mount([])
  const reads = vi.spyOn(session, 'jobsRead')
  await vi.waitFor(() => expect(host.querySelector('[data-testid=terminal-empty]')).not.toBeNull())
  expect(jobsControl.mock.calls.filter(([input]) => input.operation === 'open')).toHaveLength(0)
  await vi.waitFor(() => expect(localStorage.getItem(attachmentKey)).toBe('[]'))
  const before = writes().length
  reads.mockClear()
  await refreshTerminal(60)
  expect(reads).toHaveBeenCalledTimes(60)
  expect(writes().slice(before)).toHaveLength(0)
  click(within(host).getByRole('button', { name: '+ 新建终端' }))
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(1))
  click(host.querySelector('[data-testid=terminal-tab-close]'))
  await vi.waitFor(() => expect(within(document.body).getByRole('button', { name: '终止进程' })).toBeTruthy())
  click(within(document.body).getByRole('button', { name: '终止进程' }))
  await vi.waitFor(() => expect(host.querySelector('[data-testid=terminal-empty]')).not.toBeNull())
  expect(jobsControl.mock.calls.filter(([input]) => input.operation === 'open')).toHaveLength(1)
  unmountRegion(host)
  renderRegion(
    host,
    <TerminalPanel
      context={{
        t: createCatalogTranslator(workbenchLocaleCatalog, 'zh-CN'),
        data: { session, disabled: false },
      }}
    />,
  )
  await vi.waitFor(() => expect(host.querySelector('[data-testid=terminal-empty]')).not.toBeNull())
  expect(jobsControl.mock.calls.filter(([input]) => input.operation === 'open')).toHaveLength(1)
  click(within(host).getByRole('button', { name: '+ 新建终端' }))
  await vi.waitFor(() =>
    expect(jobsControl.mock.calls.filter(([input]) => input.operation === 'open')).toHaveLength(2),
  )
})

it('long-presses plus without also creating a terminal, and tolerates unavailable browser storage', async () => {
  const human = job({ id: 'mine', owner: 'human', shell: 'zsh' })
  const { host, jobsControl } = mount([human])
  await vi.waitFor(() => expect(host.querySelector('[data-testid=terminal-tab]')).not.toBeNull())
  const plus = host.querySelector('[data-testid=terminal-new]') as HTMLElement
  vi.useFakeTimers()
  try {
    flushSync(() => fireEvent.pointerDown(plus, { pointerType: 'touch' }))
    flushSync(() => vi.advanceTimersByTime(501))
    flushSync(() => fireEvent.pointerUp(plus, { pointerType: 'touch' }))
    click(plus)
  } finally {
    vi.useRealTimers()
  }
  expect(jobsControl).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(plus.getAttribute('aria-expanded')).toBe('true'))
  const id = plus.getAttribute('aria-controls')
  await vi.waitFor(() => expect(id ? document.getElementById(id) : null).not.toBeNull())
  const popup = id ? document.getElementById(id) : null
  if (!popup) throw new Error('Missing held menu')
  const storage = localStorage
  const shellKey = 'agnes.workbench.terminal.shell'
  const get = vi.fn((key: string) => {
    if (key !== shellKey) return storage.getItem(key)
    throw new Error('Storage unavailable')
  })
  const set = vi.fn((key: string, value: string) => {
    if (key !== shellKey) return storage.setItem(key, value)
    throw new Error('Storage unavailable')
  })
  vi.stubGlobal('localStorage', Object.create(storage, { getItem: { value: get }, setItem: { value: set } }))
  try {
    click(within(popup).getByRole('menuitem', { name: /新建终端 · pwsh/ }))
    await vi.waitFor(() => {
      expect(jobsControl).toHaveBeenCalledWith({ operation: 'open', shell: 'pwsh', columns: 100, rows: 30 })
      expect(get).toHaveBeenCalledWith(shellKey)
      expect(set).toHaveBeenCalledWith(shellKey, 'pwsh')
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('offers human controls and details, renames with Enter, Escape, blur and IME, and restores names after refresh', async () => {
  const human = job({ id: 'mine', owner: 'human', shell: 'zsh' })
  const { host, jobsControl, session } = mount([human])
  await vi.waitFor(() => expect(host.querySelector('[data-testid=terminal-tab]')).not.toBeNull())
  await vi.waitFor(() => expect(host.querySelector('[data-testid=terminal-fixture-resize]')).not.toBeNull())
  click(host.querySelector('[data-testid=terminal-fixture-resize]'))
  await vi.waitFor(() =>
    expect(jobsControl).toHaveBeenCalledWith({ operation: 'resize', jobId: 'mine', columns: 80, rows: 24 }),
  )
  let tab = host.querySelector('[data-testid=terminal-tab]') as HTMLElement
  let actions = await menu(tab, true)
  const { stdout, stderr, ...metadata } = human
  const reads = vi.spyOn(session, 'jobsRead').mockResolvedValueOnce({ jobs: [metadata], completions: [] })
  jobsControl.mockResolvedValueOnce({ output: { ...human, stdout: 'output from the control receipt' } })
  await act(async () => click(actions.getByRole('menuitem', { name: /中断/ })))
  await vi.waitFor(() =>
    expect(jobsControl).toHaveBeenCalledWith({ operation: 'signal', jobId: 'mine', signal: 'SIGINT' }),
  )
  expect(reads).toHaveBeenCalledWith('mine')
  expect(host.textContent).toContain('output from the control receipt')
  actions = await menu(tab)
  click(actions.getByText('详情'))
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid=terminal-details-content]')?.textContent).toContain(
      '/work/site',
    ),
  )
  expect(document.querySelector('[data-testid=terminal-details-content]')?.textContent).toContain('mine')
  flushSync(() =>
    fireEvent.keyDown(document.querySelector('[data-testid=terminal-details-content]') as HTMLElement, {
      key: 'Escape',
    }),
  )
  actions = await menu(tab)
  click(actions.getByText('重命名'))
  let input = within(host).getByLabelText('重命名') as HTMLInputElement
  fireEvent.input(input, { target: { value: 'build' } })
  flushSync(() => fireEvent.keyDown(input, { key: 'Enter', isComposing: true }))
  expect(within(host).getByLabelText('重命名')).toBe(input)
  flushSync(() => fireEvent.keyDown(input, { key: 'Enter' }))
  expect(tab.textContent).toContain('build')
  flushSync(() => fireEvent.doubleClick(tab))
  input = within(host).getByLabelText('重命名') as HTMLInputElement
  fireEvent.input(input, { target: { value: 'discard' } })
  flushSync(() => fireEvent.keyDown(input, { key: 'Escape' }))
  expect(tab.textContent).toContain('build')
  flushSync(() => fireEvent.doubleClick(tab))
  input = within(host).getByLabelText('重命名') as HTMLInputElement
  fireEvent.input(input, { target: { value: 'server' } })
  flushSync(() => input.blur())
  expect(tab.textContent).toContain('server')
  unmountRegion(host)
  renderRegion(
    host,
    <TerminalPanel
      context={{
        t: createCatalogTranslator(workbenchLocaleCatalog, 'zh-CN'),
        data: { session, disabled: false },
      }}
    />,
  )
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid=terminal-tab]')?.textContent).toContain('server'),
  )
  tab = host.querySelector('[data-testid=terminal-tab]') as HTMLElement
  actions = await menu(tab)
  click(actions.getByText('终止进程'))
  await vi.waitFor(() => expect(within(document.body).getByRole('button', { name: '终止进程' })).toBeTruthy())
  click(within(document.body).getByRole('button', { name: '终止进程' }))
  await vi.waitFor(() => expect(jobsControl).toHaveBeenCalledWith({ operation: 'kill', jobId: 'mine' }))
})

it('shows the exit line and dot tone, allows tab arrows and dismisses truncation notices', async () => {
  const mine = job({ id: 'mine', owner: 'human', status: 'failed', code: 1, stdout: 'failed output' })
  const success = job({
    id: 'success',
    owner: 'human',
    status: 'completed',
    code: 0,
    stdout: 'success output',
    truncated: true,
  })
  const { host } = mount([mine, success])
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(2))
  const [first, second] = [...host.querySelectorAll<HTMLElement>('[data-testid=terminal-tab]')]
  await vi.waitFor(() => expect(host.textContent).toContain('进程已退出（1）'))
  expect(first?.querySelector('.agh-status-dot')?.getAttribute('data-tone')).toBe('danger')
  expect(second?.querySelector('.agh-status-dot')?.getAttribute('data-tone')).toBe('neutral')
  flushSync(() => fireEvent.keyDown(first as HTMLElement, { key: 'ArrowRight' }))
  await vi.waitFor(() => expect(host.textContent).toContain('进程已退出（0）'))
  expect(second?.getAttribute('aria-pressed')).toBe('true')
  expect(host.querySelector('.workbench-terminal-note')?.textContent).toContain('输出已达到上限')
  click(within(host).getByLabelText('关闭提示'))
  expect(host.querySelector('.workbench-terminal-note')).toBeNull()
  expect(host.querySelector('.workbench-terminal-status')).toBeNull()
})
it('reads a tab count once per session watermark and lets an open panel share a fresher value', async () => {
  const read = vi.fn(async () => 3)
  const count = sessionCount(read)
  const listener = vi.fn()
  const stop = count.subscribe(listener)
  const context = (id: string, upto: number) => ({
    t: (key: string) => key,
    data: { session: { id }, timeline: { upto } },
  })
  expect(count.read(context('s', 1))).toBeUndefined()
  expect(count.read(context('s', 1))).toBeUndefined()
  await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
  expect(read).toHaveBeenCalledTimes(1)
  expect(count.read(context('s', 1))).toBe(3)
  // Another session never sees this session's count.
  expect(count.read(context('other', 1))).toBeUndefined()
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  await new Promise((resolve) => setTimeout(resolve, 0))
  count.set('s', 5)
  read.mockRejectedValueOnce(new Error('offline'))
  expect(count.read(context('s', 2))).toBe(5)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3))
  await new Promise((resolve) => setTimeout(resolve, 0))
  // A failed read keeps the last value.
  expect(count.read(context('s', 2))).toBe(5)
  let finish!: (value: number) => void
  read.mockImplementationOnce(
    () =>
      new Promise<number>((resolve) => {
        finish = resolve
      }),
  )
  expect(count.read(context('s', 3))).toBe(5)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4))
  count.set('s', 8) // The open panel has already observed a newer count.
  finish(1)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(count.read(context('s', 3))).toBe(8)
  stop()
})

it.each(['zh-CN', 'en'] as const)(
  'contains a rejected lazy terminal load and retries with a fresh import (%s)',
  async (language) => {
    const originalLanguage = document.documentElement.lang
    document.documentElement.lang = language
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {})
    const host = document.createElement('div')
    document.body.append(host)
    hosts.push(host)
    const t = createCatalogTranslator(workbenchLocaleCatalog, language)
    const load = vi
      .fn<() => Promise<typeof import('@agnes/web-ui/terminal')>>()
      .mockRejectedValueOnce(new Error('synthetic chunk 404'))
      .mockResolvedValue({ TerminalScreen: () => <output>Terminal ready</output> })
    try {
      renderRegion(
        host,
        <TerminalView
          failure={t('workbench.terminal.loadFailed')}
          loading={t('workbench.terminal.loading')}
          load={load}
          stdout=""
          stderr=""
          writable={false}
          label="Terminal"
          onData={() => {}}
          onResize={() => {}}
        />,
      )
      await vi.waitFor(() =>
        expect(host.querySelector('[role=alert]')?.textContent).toContain(
          language === 'zh-CN' ? '终端加载失败' : 'Terminal failed to load',
        ),
      )
      expect(host.querySelector('[data-agnes-region-error="terminal"]')).not.toBeNull()
      click(within(host).getByRole('button', { name: language === 'zh-CN' ? '重试' : 'Retry' }))
      await vi.waitFor(() => expect(host.textContent).toContain('Terminal ready'))
      expect(host.querySelector('[role=alert]')).toBeNull()
    } finally {
      diagnostics.mockRestore()
      document.documentElement.lang = originalLanguage
    }
  },
)

it('keeps a terminal refusal and its diagnostic ID when the job list refreshes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const { host, jobsControl, session } = mount([])
  const reads = vi.spyOn(session, 'jobsRead')
  const original = document.documentElement.lang
  document.documentElement.lang = 'zh-CN'
  const diagnosticId = '00000000-0000-4000-8000-000000000001'
  try {
    await act(async () => vi.advanceTimersByTimeAsync(0))
    jobsControl.mockRejectedValueOnce({
      data: { code: 'CAPABILITY_DENIED', diagnosticId },
    })
    await act(async () => click(host.querySelector('[data-testid=terminal-new]')))
    expect(host.textContent).toContain(diagnosticId)
    const count = reads.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(reads.mock.calls.length).toBeGreaterThan(count)
    expect(host.textContent).toContain(diagnosticId)
    await act(async () => click(host.querySelector('[data-testid=terminal-new]')))
    expect(host.querySelector('[data-testid=terminal-tab]')).not.toBeNull()
    expect(host.textContent).not.toContain(diagnosticId)
  } finally {
    unmountRegion(host)
    document.documentElement.lang = original
    vi.useRealTimers()
  }
})

it('pauses terminal reads while hidden and catches up output once on return', async () => {
  const writes = trackAttachmentWrites()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  let hidden = false
  const visibility = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  const terminal = job({ owner: 'human', stdout: 'before hidden' })
  const { session, host, jobsControl, render } = mount([terminal])
  const reads = vi.spyOn(session, 'jobsRead')
  const show = (visible: boolean) => act(async () => render(undefined, undefined, visible))
  try {
    await act(async () => vi.advanceTimersByTimeAsync(0))
    const stored = writes().length
    const initialReads = reads.mock.calls.length
    for (let i = 0; i < 60; i++) {
      await act(async () => vi.advanceTimersByTimeAsync(1000))
    }
    expect(reads.mock.calls.length - initialReads).toBe(60)
    expect(writes().slice(stored)).toHaveLength(0)
    const before = reads.mock.calls.length
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(3000)
    expect(reads.mock.calls.length - before).toBe(0)
    terminal.stdout += '\noutput while hidden'
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(reads.mock.calls.length - before).toBe(1)
    expect(host.textContent).toContain('output while hidden')
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(reads.mock.calls.length - before).toBe(2)

    const tab = host.querySelector('#terminal-tab-job')
    const stale = { ...terminal, stdout: 'obsolete output' }
    let finish!: () => void
    reads.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ jobs: [stale], completions: [], job: stale })
        }),
    )
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(reads).toHaveBeenCalledWith(terminal.id)
    await show(false)
    await act(async () => finish())
    expect(host.textContent).toContain('output while hidden')
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reads).toHaveBeenCalledOnce()
    terminal.stdout = 'latest output'
    await show(true)
    expect(reads).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('latest output')

    reads
      .mockClear()
      .mockRejectedValueOnce(new Error('missing detail'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ jobs: [], completions: [] })
          }),
      )
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(reads).toHaveBeenCalledTimes(2)
    expect(reads).toHaveBeenLastCalledWith()
    await show(false)
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    await show(true)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(3000)
    expect(reads).toHaveBeenCalledTimes(2)
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(reads).toHaveBeenCalledTimes(3)
    expect(reads).toHaveBeenLastCalledWith(terminal.id)
    await act(async () => finish())
    expect(host.querySelector('#terminal-tab-job')).toBe(tab)
    expect(tab?.getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).toContain('latest output')
    expect(jobsControl).not.toHaveBeenCalledWith(expect.objectContaining({ operation: 'kill' }))
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(reads).toHaveBeenCalledTimes(4)
    unmountRegion(host)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(3000)
    expect(reads).toHaveBeenCalledTimes(4)
  } finally {
    unmountRegion(host)
    visibility.mockRestore()
    reads.mockRestore()
    vi.useRealTimers()
  }
})

it('opens the child job tab the composer asks for and follows a later request', async () => {
  const first = job({ id: 'child:parent/c1', kind: 'child', command: 'in-process', stdout: '第一份报告' })
  const second = job({ id: 'child:parent/c2', kind: 'child', command: 'in-process', stdout: '第二份报告' })
  const { host, render } = mount([first, second], { childId: 'parent/c1' })
  await vi.waitFor(() =>
    expect(host.querySelector('.workbench-child-report')?.textContent).toContain('第一份报告'),
  )
  // A second click names another child's job; the panel follows it without a remount.
  render({ childId: 'parent/c2' })
  await vi.waitFor(() =>
    expect(host.querySelector('.workbench-child-report')?.textContent).toContain('第二份报告'),
  )
  expect(host.querySelector('.workbench-terminal-pill[data-active="true"]')?.textContent).toContain(
    '子智能体',
  )
  expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(2)
})

it('gives terminal screens that mount together the same screen module', async () => {
  // Switching tabs mounts screens at once. They must share one import: concurrent dynamic imports of
  // a mocked module can hand some callers the real one, which renders out of step with the fixture.
  const host = document.createElement('div')
  document.body.append(host)
  hosts.push(host)
  const screen = (stdout: string) => (
    <TerminalView
      key={stdout}
      failure="failed"
      loading="loading"
      stdout={stdout}
      stderr=""
      writable={false}
      label="Terminal"
      onData={() => {}}
      onResize={() => {}}
    />
  )
  renderRegion(host, <>{['one', 'two', 'three', 'four', 'five', 'six'].map(screen)}</>)
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-fixture-raw]')).toHaveLength(6))
  expect(
    [...host.querySelectorAll('[data-testid=terminal-fixture-raw]')].map((node) => node.textContent),
  ).toEqual(['one', 'two', 'three', 'four', 'five', 'six'])
})

it('hides completed one-shot agent shell commands from the tab list and badge count while keeping running ones', async () => {
  const finishedShell = job({
    id: 'curl-done',
    kind: 'shell',
    command: 'curl https://example.com',
    status: 'completed',
    code: 0,
  })
  const runningShell = job({
    id: 'build-live',
    kind: 'shell',
    command: 'pnpm build',
    status: 'running',
  })
  const { host } = mount([finishedShell, runningShell])
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(1))
  expect(host.querySelector('#terminal-tab-build-live')).not.toBeNull()
  expect(host.querySelector('#terminal-tab-curl-done')).toBeNull()
})

it('shows friendly status labels without Exit -1 for child tabs and explains unavailable child reports', async () => {
  const stoppedChild = job({
    id: 'child:agent:stop1',
    kind: 'child',
    command: 'in-process',
    status: 'killed',
    code: -1,
    stdout: 'partial report',
  })
  const doneChild = job({
    id: 'child:agent:done2',
    kind: 'child',
    command: 'in-process',
    status: 'completed',
    code: 0,
    stdout: 'final report',
  })
  const { host, render } = mount([stoppedChild, doneChild], { childId: 'agent:stop1' })
  await vi.waitFor(() => expect(host.querySelector('#terminal-tab-child\\:agent\\:stop1')).not.toBeNull())
  const stoppedTab = host.querySelector('#terminal-tab-child\\:agent\\:stop1') as HTMLElement
  expect(stoppedTab.textContent).toContain('已停止')
  expect(stoppedTab.textContent).not.toContain('退出 -1')
  expect(stoppedTab.getAttribute('title')).toContain('已停止')
  expect(stoppedTab.querySelector('[data-tone="danger"]')).toBeNull()

  // Requesting a grandchild or archived child not in the active jobs list shows a clear explanation.
  render({ childId: 'agent:cold-grandchild' })
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="terminal-child-unavailable"]')?.textContent).toContain(
      '无法在终端抽屉中打开该子智能体报告',
    ),
  )
})

it('renders finer childStatus states and childLabel without collapsing them into generic running', async () => {
  const waiting = job({
    id: 'child:c-wait',
    kind: 'child',
    command: 'in-process',
    status: 'running',
    childStatus: 'waiting_approval',
    childLabel: '等待人工审批',
  })
  const paused = job({
    id: 'child:c-pause',
    kind: 'child',
    command: 'in-process',
    status: 'running',
    childStatus: 'paused',
    childLabel: '已暂停任务',
  })
  const disconnected = job({
    id: 'child:c-disc',
    kind: 'child',
    command: 'in-process',
    status: 'running',
    childStatus: 'disconnected',
  })
  const { host } = mount([waiting, paused, disconnected], { childId: 'c-wait' })
  await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=terminal-tab]')).toHaveLength(3))
  const waitTab = host.querySelector('#terminal-tab-child\\:c-wait') as HTMLElement
  const pauseTab = host.querySelector('#terminal-tab-child\\:c-pause') as HTMLElement
  const discTab = host.querySelector('#terminal-tab-child\\:c-disc') as HTMLElement
  expect(waitTab.textContent).toContain('等待人工审批')
  expect(waitTab.textContent).toContain('等待审批')
  expect(waitTab.getAttribute('title')).toContain('等待审批')
  expect(waitTab.querySelector('[data-tone="warning"]')).not.toBeNull()
  expect(pauseTab.textContent).toContain('已暂停任务')
  expect(pauseTab.textContent).toContain('已暂停')
  expect(discTab.textContent).toContain('已断开')
  expect(discTab.querySelector('[data-tone="danger"]')).not.toBeNull()
  expect(host.querySelector('.workbench-child-report-foot')?.textContent).toBe('等待审批')
})

it('keeps missing child notice stable on initial mount, retry and when a selected active child is reclaimed', async () => {
  const human = job({ id: 'human-1', owner: 'human', shell: 'bash', command: 'bash' })
  const liveChild = job({
    id: 'child:live-1',
    kind: 'child',
    command: 'in-process',
    status: 'running',
    childStatus: 'running',
    stdout: '实时输出',
  })
  let rows = [human, liveChild]
  let offline = true
  const session = {
    id: 's-missing',
    jobsRead: vi.fn(async (id?: string) => {
      if (offline) throw new Error('transient network error')
      if (id && !rows.some((row) => row.id === id)) throw new Error('JOB_NOT_FOUND')
      return {
        jobs: rows.map(({ stdout, stderr, ...row }) => row),
        completions: [],
        ...(id ? { job: rows.find((row) => row.id === id) } : {}),
      }
    }),
    jobsControl: vi.fn(async () => ({ output: { ok: true } })),
  } as unknown as Session

  const host = document.createElement('div')
  document.body.append(host)
  hosts.push(host)
  const render = (selection?: unknown) =>
    renderRegion(
      host,
      <TerminalPanel
        context={{
          t: createCatalogTranslator(workbenchLocaleCatalog, 'zh-CN'),
          data: { session, disabled: false },
          selection,
        }}
      />,
    )

  // Case 1: initial mount requests a missing child while a human terminal exists and initial read transiently fails.
  render({ childId: 'cold-missing' })
  await vi.waitFor(() => expect(host.textContent).toContain('面板加载失败'))
  offline = false
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="terminal-child-unavailable"]')?.textContent).toContain(
      '无法在终端抽屉中打开该子智能体报告',
    ),
  )
  // A subsequent poll/retry does not clear the missing child notice or switch to the human terminal.
  window.dispatchEvent(new Event('focus'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(host.querySelector('[data-testid="terminal-child-unavailable"]')).not.toBeNull()

  // Case 2: selecting a live child renders it; when reclaimed later, the unavailable notice renders stably.
  render({ childId: 'live-1' })
  await vi.waitFor(() =>
    expect(host.querySelector('.workbench-child-report')?.textContent).toContain('实时输出'),
  )
  rows = [human]
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="terminal-child-unavailable"]')?.textContent).toContain(
      '无法在终端抽屉中打开该子智能体报告',
    ),
  )
  window.dispatchEvent(new Event('focus'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(host.querySelector('[data-testid="terminal-child-unavailable"]')).not.toBeNull()
})
