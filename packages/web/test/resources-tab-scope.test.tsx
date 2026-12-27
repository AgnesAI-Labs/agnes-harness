/** @vitest-environment happy-dom */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ResourcesTab } from '../src/pages/plugins/resources-tab.js'

const controller = vi.hoisted(() => ({
  waitForScope: undefined as Promise<void> | undefined,
  scans: 0,
}))
vi.mock('@agnes/resource-control-web/admin', () => ({
  mountResourceAdmin: () => ({
    ready: Promise.resolve(),
    sync: () => controller.waitForScope ?? Promise.resolve(),
    dispose() {},
    select() {},
    scanSkills: async () => {
      controller.scans++
      return undefined
    },
  }),
}))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})
const stubFolders = () =>
  vi.stubGlobal('fetch', async () =>
    Response.json({
      config: {
        rulesEnabled: true,
        timeEnabled: true,
        timeZone: 'UTC',
        refreshIntervalMs: 1000,
        maxBytes: 1000,
        maxSourceBytes: 1000,
        customSkillRoots: ['/preview/skills'],
        instructionFiles: [],
        localInstructionFiles: [],
      },
      workspaces: [],
    }),
  )
it('disables saving and retrying until the current workspace has finished loading', async () => {
  controller.scans = 0
  controller.waitForScope = undefined
  stubFolders()
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const render = (workspaceId: string) =>
    act(async () =>
      root?.render(
        createElement(ResourcesTab, {
          tab: 'skills',
          workspaceId,
          canSave: true,
          packageName: () => undefined,
          t: (key) => key,
        }),
      ),
    )
  await render('a'.repeat(64))
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(host.querySelector<HTMLTextAreaElement>('textarea')?.disabled).toBe(false)
  let finish!: () => void
  controller.waitForScope = new Promise<void>((resolve) => {
    finish = resolve
  })
  await render('b'.repeat(64))
  expect(host.querySelector<HTMLTextAreaElement>('textarea')?.disabled).toBe(true)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="skill-folders-save"]')?.disabled).toBe(true)
  const retry = host.querySelector<HTMLButtonElement>('[data-testid="skill-scan-retry"]')
  expect(retry?.disabled).toBe(true)
  await act(async () => retry?.click())
  expect(controller.scans).toBe(0)
  await render('a'.repeat(64))
  expect(host.querySelector<HTMLTextAreaElement>('textarea')?.disabled).toBe(true)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="skill-scan-retry"]')?.disabled).toBe(true)
  await act(async () => finish())
  expect(host.querySelector<HTMLTextAreaElement>('textarea')?.disabled).toBe(false)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="skill-scan-retry"]')?.disabled).toBe(false)
})
it('keeps skill folders editable while a package change re-syncs a list it has already read', async () => {
  controller.scans = 0
  controller.waitForScope = undefined
  stubFolders()
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const render = (packageRevision: unknown) =>
    act(async () =>
      root?.render(
        createElement(ResourcesTab, {
          tab: 'skills',
          workspaceId: 'a'.repeat(64),
          canSave: true,
          packageRevision,
          packageName: () => undefined,
          t: (key) => key,
        }),
      ),
    )
  await render([])
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  const paths = () => host.querySelector<HTMLTextAreaElement>('textarea')
  const retry = () => host.querySelector<HTMLButtonElement>('[data-testid="skill-scan-retry"]')
  expect([paths()?.disabled, retry()?.disabled]).toEqual([false, false])
  let finish!: () => void
  controller.waitForScope = new Promise<void>((resolve) => {
    finish = resolve
  })
  // The daemon announces changed plugins, so the page publishes a new package list. Withdrawing the
  // form until the skills list is read again would drop what the user is typing or clicking.
  await render([])
  expect([paths()?.disabled, retry()?.disabled]).toEqual([false, false])
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
  expect([paths()?.disabled, retry()?.disabled]).toEqual([false, false])
  await act(async () => retry()?.click())
  expect(controller.scans).toBe(1)
  await act(async () => finish())
  expect([paths()?.disabled, retry()?.disabled]).toEqual([false, false])
})
it('keeps MCP creation available while a package change re-syncs a list it has already read', async () => {
  controller.waitForScope = undefined
  const actionsHost = document.body.appendChild(document.createElement('div'))
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const render = (packageRevision: unknown, canSave = true) =>
    act(async () =>
      root?.render(
        createElement(ResourcesTab, {
          tab: 'mcp',
          workspaceId: undefined,
          canSave,
          actionsHost,
          packageRevision,
          packageName: () => undefined,
          t: (key) => key,
        }),
      ),
    )
  const disabled = () => [
    host.querySelector<HTMLButtonElement>('[data-testid="mcp-create"]')?.disabled,
    actionsHost.querySelector<HTMLButtonElement>('[data-testid="mcp-actions"]')?.disabled,
  ]
  await render([])
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(disabled()).toEqual([false, false])
  let finish!: () => void
  controller.waitForScope = new Promise<void>((resolve) => {
    finish = resolve
  })
  // The plugins view publishes a new package list. A click on either control must not be dropped
  // while the MCP list, already read, re-syncs in the background.
  await render([])
  expect(disabled()).toEqual([false, false])
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
  expect(disabled()).toEqual([false, false])
  await act(async () => finish())
  expect(disabled()).toEqual([false, false])

  // A package inventory refresh can withdraw write access while the menu is already open.
  await act(async () => actionsHost.querySelector<HTMLButtonElement>('[data-testid="mcp-actions"]')?.click())
  const menu = document.querySelector('.agnes-ui-text-menu [role="menu"]')
  expect(menu?.querySelectorAll('[role="menuitem"]')).toHaveLength(2)
  expect(menu?.querySelector('[aria-selected="true"], [data-checked="true"]')).toBeNull()
  const actions = () =>
    ['mcp-add-service-action', 'mcp-add-preset-action'].map((id) =>
      document.querySelector(`[data-testid="${id}"]`)?.getAttribute('aria-disabled'),
    )
  await render([], false)
  expect(actions()).toEqual(['true', 'true'])
  await render([])
  expect(actions()).toEqual(['false', 'false'])
})
