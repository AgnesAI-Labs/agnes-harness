/** @vitest-environment happy-dom */
import type { WorkspaceEntry } from '@agnes/protocol'
import { mountRegion } from '@agnes/web-ui'
import { flushSync } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composerWorkspaceView } from '../src/app/composer-controller.js'
import { createWorkspaceController, draftWorkspace } from '../src/app/workspace-controller.js'
import { WorkspacePickerControl } from '../src/workspace-picker-control.js'
import { enT, zhT } from './helpers/locale.js'

const row = (name: string, extra: Partial<WorkspaceEntry> = {}): WorkspaceEntry => ({
  path: `/work/${name}`,
  name,
  lastUsedAt: null,
  sessionCount: 0,
  available: true,
  ...extra,
})
const chats = row('chats', { path: '/data/chats', kind: 'chats' })
const project = row('WorkLLM')
const other = row('agnes-harness')

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})

describe('draft workspace', () => {
  it('never defaults to the chats workspace unless nothing else is available', () => {
    expect(draftWorkspace([chats, project], undefined)).toBe(project)
    expect(draftWorkspace([chats, { ...project, available: false }], undefined)).toBe(chats)
    // A chat stays a chat: 「新对话」 from an open chat starts another one.
    expect(draftWorkspace([chats, project], chats)).toBe(chats)
    expect(draftWorkspace([chats, project], chats, other)).toBe(other)
  })

  it('shows the chats draft as 「选择工作区」 and offers × only when the chats workspace exists', () => {
    const view = (selected: WorkspaceEntry | undefined, rows: WorkspaceEntry[]) =>
      composerWorkspaceView({ selected, rows, current: false, drafting: true, disabled: false, t: zhT })
    expect(view(project, [chats, project])).toMatchObject({
      label: 'WorkLLM',
      path: '/work/WorkLLM',
      clearable: true,
      choices: [project],
    })
    expect(view(project, [project]).clearable).toBe(false)
    const chat = view(chats, [chats, project])
    expect(chat).toMatchObject({ label: '选择工作区', root: '/data/chats', chats: true })
    expect(chat.path).toBeUndefined()
    expect(chat.clearable).toBeUndefined()
  })
})

describe('composer workspace picker', () => {
  function render(chip: Partial<Parameters<typeof WorkspacePickerControl>[0]['workspace']> = {}, t = zhT) {
    const host = document.createElement('div')
    document.body.append(host)
    const onSelect = vi.fn()
    const onWorkspace = vi.fn()
    const onRemove = vi.fn()
    cleanups.push(
      mountRegion(
        host,
        <WorkspacePickerControl
          workspace={{
            label: 'WorkLLM',
            title: '/work/WorkLLM',
            root: project.path,
            disabled: false,
            clearable: true,
            choices: [project, other],
            ...chip,
          }}
          hidden={false}
          onWorkspace={onWorkspace}
          onSelect={onSelect}
          onRemove={onRemove}
          t={t}
        />,
      ),
    )
    const trigger = () => document.getElementById('composer-workspace') as HTMLButtonElement
    const open = async () => {
      flushSync(() => trigger().click())
      await vi.waitFor(() => expect(document.querySelector('.workspace-picker-panel')).not.toBeNull())
      return document.querySelector('.workspace-picker-panel') as HTMLElement
    }
    return { host, onSelect, onWorkspace, onRemove, trigger, open }
  }

  it.each([zhT, enT])('leaves the project from inside the picker', async (t) => {
    const { host, onSelect, open } = render({ path: project.path }, t)
    expect(host.querySelector('[data-workspace-path]')).toBeNull()
    expect(host.querySelector('.workspace-picker-leave')).toBeNull()
    const panel = await open()
    const clear = panel.querySelector<HTMLButtonElement>('.workspace-picker-leave')
    expect(clear?.textContent).toBe(t('composer.workspace.clear'))
    flushSync(() => clear?.click())
    expect(onSelect).toHaveBeenCalledWith('chats')
  })

  it('searches, switches on one click and hands 「新建项目」 to the full dialog', async () => {
    const { onSelect, onWorkspace, trigger, open } = render()
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    let panel = await open()
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    const names = () => [...panel.querySelectorAll('.workspace-option-name')].map((node) => node.textContent)
    expect(names()).toEqual(['WorkLLM', 'agnes-harness'])
    expect(panel.querySelector('.workspace-option[aria-current="true"]')?.textContent).toBe('WorkLLM')
    expect(panel.querySelector('.workspace-option-path')).toBeNull()
    const search = panel.querySelector('input') as HTMLInputElement
    expect(search.placeholder).toBe('搜索项目')
    flushSync(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(search, 'agnes')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(names()).toEqual(['agnes-harness'])
    flushSync(() => panel.querySelector<HTMLButtonElement>('.workspace-option')?.click())
    expect(onSelect).toHaveBeenCalledWith(other)
    await vi.waitFor(() => expect(trigger().getAttribute('aria-expanded')).toBe('false'))
    panel = await open()
    const create = panel.querySelector<HTMLButtonElement>('.workspace-picker-create')
    expect(create?.textContent).toBe('新建项目')
    flushSync(() => create?.click())
    expect(onWorkspace).toHaveBeenCalledOnce()
  })

  it('still confirms before removing a project that has sessions', async () => {
    const projectWithSessions = { ...other, sessionCount: 1 }
    const { open, onRemove } = render({ choices: [project, projectWithSessions] })
    const panel = await open()
    flushSync(() => panel.querySelector<HTMLButtonElement>('.workspace-option-remove')?.click())
    const confirm = panel.querySelector('.workspace-option-confirm')
    expect(confirm).not.toBeNull()
    expect(onRemove).not.toHaveBeenCalled()
    const action = [...(confirm?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === zhT('workspace.remove.confirm'),
    )
    expect(action).toBeDefined()
    flushSync(() => action?.click())
    expect(onRemove).toHaveBeenCalledWith(projectWithSessions)
  })

  it('omits the leave action while the draft is a chat', async () => {
    const { open, trigger } = render({ label: '选择工作区', chats: true, clearable: false })
    expect(trigger().dataset.chats).toBe('true')
    expect((await open()).querySelector('.workspace-picker-leave')).toBeNull()
  })
})

it('starts a new chat from legacy on current, and never falls back to legacy', () => {
  const legacy = row('legacy', { kind: 'chats', managedRole: 'legacy' })
  const current = row('current', { kind: 'chats', managedRole: 'current' })
  expect(draftWorkspace([legacy, current, project], legacy)).toBe(current)
  expect(draftWorkspace([legacy], legacy)).toBeUndefined()
  expect(draftWorkspace([legacy, { ...current, available: false }], legacy)).toBeUndefined()
  expect(draftWorkspace([legacy, project], undefined)).toBe(project)
  const view = composerWorkspaceView({
    selected: project,
    rows: [legacy, project],
    current: false,
    drafting: true,
    disabled: false,
    t: zhT,
  })
  expect(view.clearable).toBe(false)
  expect(view.choices).toEqual([project])
})

it('shows a clear folder failure and project choice on first install with no workspace rows', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const context = {
    workspaceRows: [],
    selectedWorkspace: undefined,
    connected: true,
    sessionPending: false,
    clientModules: {},
    composerRuntime: { focus() {} },
    t: zhT,
  } as unknown as Parameters<typeof createWorkspaceController>[0]
  const controller = createWorkspaceController(context, host)
  cleanups.push(() => controller.dialog.dispose())
  controller.resolveDraft()
  controller.renderControls()
  controller.open()
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('临时会话目录不可用，请选择项目工作区继续。'),
  )
})
