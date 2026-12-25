import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect } from './fixtures.js'
import type { Runtime } from './runtime.js'
import { expectWorkspacePath } from './ui.js'

export async function verifyOffPageStartup(page: Page, runtime: Runtime): Promise<void> {
  const client = await runtime.connect()
  const ids: string[] = []
  for (let index = 0; index < 11; index++) {
    const session = await client.session.new({
      sessionKey: randomUUID(),
      cwd: runtime.workspace,
      preset: 'standard',
      permission: 'full-access',
    })
    ids.push(session.id)
    await client.session.rename(session.id, `Paging task ${index}`)
  }
  const groups = await client.session.groups()
  const group = groups.items.find((item) => item.total === 11)
  expect(group?.ready).toBe(true)
  if (!group) throw new Error('missing session group')
  const first = await client.session.list({ sidebar: { groupId: group.groupId }, limit: 5 })
  expect(first.items).toHaveLength(5)
  const selected = ids.find((id) => !first.items.some((row) => row.sessionId === id))
  if (!selected) throw new Error('missing off-page session')
  let holdWorkspaces = true
  let holdOpening = false
  let releaseOpening: (() => void) | undefined
  const workspaceReplies: (() => void)[] = []
  const opened: string[] = []
  const releaseWorkspaces = () => {
    holdWorkspaces = false
    for (const release of workspaceReplies.splice(0)) release()
  }
  await page.routeWebSocket('**', (socket) => {
    const server = socket.connectToServer()
    const workspaceRequests = new Set<number | string>()
    const openingRequests = new Set<number | string>()
    socket.onMessage((raw) => {
      const { id, method, params } = JSON.parse(raw.toString())
      if (holdWorkspaces && method === '_agnes/v1/workspace.list') workspaceRequests.add(id)
      if (method === '_agnes/v1/session.open') {
        opened.push(params.sessionId)
        if (holdOpening && params.sessionId === selected) openingRequests.add(id)
      }
      server.send(raw)
    })
    server.onMessage((raw) => {
      const { id } = JSON.parse(raw.toString())
      if (workspaceRequests.delete(id) && holdWorkspaces) workspaceReplies.push(() => socket.send(raw))
      else if (openingRequests.delete(id) && holdOpening) releaseOpening = () => socket.send(raw)
      else socket.send(raw)
    })
  })
  try {
    await page.goto(`${runtime.url}/?session=${selected}`)
    await expect.poll(() => workspaceReplies.length).toBeGreaterThan(0)
    await expect(page.getByRole('textbox', { name: 'Task content', exact: true })).toBeEnabled()
    expect(opened).toEqual([selected])
  } finally {
    releaseWorkspaces()
  }
  await expect(page.locator('.session-row')).toHaveCount(5)
  await expect(page.locator(`[data-session-action-id="${selected}"]`)).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Task content', exact: true })).toBeEnabled()
  const more = page.getByTestId('workspace-sessions-toggle')
  await more.click()
  await expect(page.locator('.session-row')).toHaveCount(10)
  await more.click()
  await expect(page.locator('.session-row')).toHaveCount(11)
  await more.click()
  await expect(page.locator('.session-row')).toHaveCount(5)
  // The project heading folds its sessions; the Workspaces section heading above it is not the target.
  const project = page.locator('.workspace-group .workspace-heading')
  await expect(project).toHaveAttribute('aria-expanded', 'true')
  await project.click()
  await expect(page.locator('.session-row')).toHaveCount(0)
  await project.click()
  await expect(page.locator('.session-row')).toHaveCount(5)
  expect(new URL(page.url()).searchParams.get('session')).toBe(selected)
  expect(opened).toEqual([selected])

  const folder = join(dirname(runtime.workspace), 'second-workspace')
  await mkdir(folder)
  const { workspace } = await client.workspace.add(folder)
  const next = await client.session.new({
    sessionKey: randomUUID(),
    cwd: workspace.path,
    preset: 'standard',
    permission: 'full-access',
  })
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  const draft = 'Keep this draft in the switched session'
  opened.length = 0
  holdWorkspaces = true
  holdOpening = true
  try {
    await page.goto(`${runtime.url}/?session=${selected}&prompt=Old%20startup%20draft`)
    await expect.poll(() => workspaceReplies.length).toBeGreaterThan(0)
    await expect.poll(() => releaseOpening).toBeDefined()
    await page.evaluate((id) => {
      const url = new URL(location.href)
      url.searchParams.set('session', id)
      url.searchParams.delete('prompt')
      history.pushState(history.state, '', url)
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
    }, next.id)
    await expect.poll(() => opened).toEqual([selected, next.id])
    await expect(composer).toBeEnabled()
    await expect(composer).toHaveValue('')
    await composer.fill(draft)
  } finally {
    holdOpening = false
    releaseOpening?.()
    releaseWorkspaces()
  }
  // The project picker is a draft control. The active session is identified in its sidebar group.
  const currentProject = page.locator('.workspace-group').filter({
    has: page.getByTitle(workspace.path, { exact: true }),
  })
  await expect(currentProject.locator(`[data-session="${next.id}"][aria-current="page"]`)).toBeVisible()
  await expect(composer).toHaveValue(draft)
  expect(new URL(page.url()).searchParams.get('session')).toBe(next.id)
  expect(opened).toEqual([selected, next.id])
  await page.locator('#new').click()
  await expectWorkspacePath(page, workspace.path)
  expect(new URL(page.url()).searchParams.get('workspaceId')).toBe(workspace.workspaceId)
}
