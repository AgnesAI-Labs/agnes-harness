import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect } from './fixtures.js'
import type { Runtime } from './runtime.js'
import { preferences } from './ui.js'

export async function verifySkillsScopeBeforeStartupRead(page: Page, runtime: Runtime): Promise<void> {
  await preferences(page)
  const client = await runtime.connect()
  const { items } = await client.workspace.list()
  const workspaceId = items.find((row) => row.available && row.kind !== 'chats')?.workspaceId
  if (!workspaceId) throw new Error('Expected the registered workspace')
  const alternate = join(dirname(runtime.workspace), 'linked-skills-workspace')
  await mkdir(alternate)
  const { workspace: linked } = await client.workspace.add(alternate)
  let roster: 'normal' | 'empty' | 'failed' = 'normal'
  let rejectStartup = false
  const startup: { release?: () => void } = {}
  await page.routeWebSocket('**', (socket) => {
    const server = socket.connectToServer()
    const workspaceReads = new Set()
    // The handshake gates startup even when multiple components read their config in parallel.
    let initializeId: number | string | undefined
    socket.onMessage((raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method === 'initialize') initializeId = message.id
      if (roster !== 'normal' && message.method === '_agnes/v1/workspace.list') workspaceReads.add(message.id)
      server.send(raw)
    })
    server.onMessage((raw) => {
      const { id } = JSON.parse(raw.toString())
      if (id !== undefined && id === initializeId) {
        startup.release = () =>
          socket.send(
            rejectStartup
              ? JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Failed startup' } })
              : raw,
          )
      } else if (workspaceReads.delete(id)) {
        const payload =
          roster === 'failed'
            ? { error: { code: -32603, message: 'Workspace list failed' } }
            : { result: { items: [] } }
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, ...payload }))
      } else socket.send(raw)
    })
  })
  const requests: (string | undefined)[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/admin/resources/api/skills/list')
      requests.push(request.postDataJSON()?.workspaceId)
  })
  const local = page
  const route = `${runtime.url}/?page=plugins&tab=skills`
  const open = async (url?: string) => {
    delete startup.release
    requests.length = 0
    if (url) await page.goto(url)
    else await page.reload()
    await expect(local.getByTestId('home-page-plugins')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => typeof startup.release).toBe('function')
  }
  const assertRead = async (id: string | undefined) => {
    await expect.poll(() => requests.includes(id), { timeout: 30_000 }).toBe(true)
    expect(requests.every((workspace) => workspace === id)).toBe(true)
  }
  roster = 'empty'
  await open(route)
  expect(requests).toEqual([])
  startup.release?.()
  await assertRead(undefined)

  roster = 'normal'
  rejectStartup = true
  await open(route)
  startup.release?.()
  await expect(local.getByText('This list could not be opened. Reload the page and try again.')).toBeVisible()
  expect(requests).toEqual([])

  rejectStartup = false
  const session = await client.session.new({
    sessionKey: randomUUID(),
    cwd: runtime.workspace,
    preset: 'standard',
    permission: 'full-access',
  })
  await open(route)
  expect(requests).toEqual([])
  startup.release?.()
  await assertRead(workspaceId)
  await expect.poll(() => new URL(page.url()).searchParams.get('session')).toBe(session.id)
  roster = 'failed'
  await open()
  startup.release?.()
  await expect(local.getByText('This list could not be opened. Reload the page and try again.')).toBeVisible()
  await expect(local.locator('#new')).toBeEnabled()
  expect(requests).toEqual([])

  roster = 'normal'
  await open()
  expect(requests).toEqual([])
  startup.release?.()
  await assertRead(workspaceId)

  if (!linked.workspaceId) throw new Error('Expected a linked workspace')
  roster = 'failed'
  await open(`${route}&session=${session.id}&workspaceId=${linked.workspaceId}`)
  await assertRead(linked.workspaceId)
  startup.release?.()
  await expect(local.locator('#new')).toBeEnabled()
  expect(requests.every((id) => id === linked.workspaceId)).toBe(true)
}
