import { META_KEY } from '@agnes/protocol'
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures.js'
import type { Runtime } from './runtime.js'
import { prompt, toolResult } from './sdk.js'
import { turn, workbenchTab } from './ui.js'

export async function verifyWorkspaceChangeSummaries({ page, runtime }: { page: Page; runtime: Runtime }) {
  test.setTimeout(120_000)
  const client = await runtime.connect()
  const session = await client.session.new({
    cwd: runtime.workspace,
    permission: 'full-access',
    preset: 'standard',
  })
  await prompt(session, 'call write {"path":"summary-first.md","content":"First synthetic change"}')
  await toolResult(session, 'write')

  const summary = '_agnes/v1/session.workspace.changeSummary'
  const changes = '_agnes/v1/session.workspace.changes'
  const cancel = '_agnes/v1/session.read.cancel'
  const reads: string[] = []
  const canceled: string[] = []
  let holdMarks = false
  let heldRequestId: string | undefined
  let release: (() => void) | undefined
  await page.routeWebSocket('**', (socket) => {
    const server = socket.connectToServer()
    let heldId: string | number | undefined
    socket.onMessage((raw) => {
      const { id, method, params, _meta } = JSON.parse(raw.toString())
      if (params?.sessionId === session.id) {
        if (method === changes) reads.push(method)
        if (method === summary) {
          reads.push(params.mode)
          if (holdMarks && params.mode === 'marks' && heldId === undefined) {
            heldId = id
            heldRequestId = _meta?.[META_KEY]?.readRequestId
          }
        }
        if (method === cancel) canceled.push(params.requestId)
      }
      server.send(raw)
    })
    server.onMessage((raw) => {
      const { id } = JSON.parse(raw.toString())
      if (heldId !== undefined && id === heldId) release = () => socket.send(raw)
      else socket.send(raw)
    })
  })

  await page.addInitScript(() => localStorage.setItem('agnes-locale', 'en'))
  await page.goto(`${runtime.url}/?session=${session.id}`)
  const files = page.getByTestId('files-panel')
  const panel = page.getByTestId('changes-panel')
  const badge = page.getByTestId('workbench-tab-count-changed-files')
  await expect(badge).toHaveText('1')
  await expect(files).toHaveCount(0)
  await expect(panel).toHaveCount(0)
  expect(reads.length).toBeGreaterThan(0)
  expect([...new Set(reads)]).toEqual(['count'])

  const atFiles = reads.length
  await workbenchTab(page, 'files')
  await expect(files.locator('[data-path="summary-first.md"]').getByTestId('file-change-badge')).toBeVisible()
  expect(reads.slice(atFiles)).toEqual(['marks'])

  const atRefresh = reads.length
  holdMarks = true
  await page.getByRole('button', { name: 'Refresh workspace files', exact: true }).click()
  await expect.poll(() => heldRequestId).toEqual(expect.any(String))
  await expect.poll(() => typeof release).toBe('function')
  try {
    await workbenchTab(page, 'changed-files')
    await expect(panel.getByTestId('changed-file')).toHaveCount(1)
    await expect.poll(() => canceled).toContain(heldRequestId)
    expect(reads.slice(atRefresh, atRefresh + 2)).toEqual(['marks', changes])
    await expect(badge).toHaveText('1')
  } finally {
    release?.()
    holdMarks = false
  }
  const afterReview = reads.length

  await workbenchTab(page, 'files')
  const nextCut = reads.length
  await turn(page, 'call write {"path":"summary-second.md","content":"Second synthetic change"}')
  await expect(badge).toHaveText('2')
  await expect(
    files.locator('[data-path="summary-second.md"]').getByTestId('file-change-badge'),
  ).toBeVisible()
  expect(reads.slice(nextCut)).toContain('marks')
  expect(reads.slice(nextCut)).not.toContain(changes)

  const phases = [
    ['initial', reads.slice(0, atFiles)],
    ['open-files', reads.slice(atFiles, atRefresh)],
    ['refresh-and-open-changes', reads.slice(atRefresh, afterReview)],
    ['next-write', reads.slice(nextCut)],
  ] as const
  await Promise.all(
    phases.map(([phase, requests]) =>
      test.info().attach(`workspace-change-modes-${phase}.json`, {
        body: JSON.stringify(
          requests
            .map((request) => (request === changes ? 'full' : request))
            .filter((mode) => mode === 'count' || mode === 'marks' || mode === 'full'),
        ),
        contentType: 'application/json',
      }),
    ),
  )
}

export async function prepareChangesReconnect(page: Page, path: string) {
  let disconnect: (() => Promise<void>) | undefined
  let connections = 0
  let holdAfter: number | undefined
  const heldChanges: Array<() => void> = []
  await page.routeWebSocket('**', (socket) => {
    const connection = ++connections
    const server = socket.connectToServer()
    const pending = new Set<number | string>()
    disconnect = () => socket.close({ code: 1001, reason: 'Synthetic reconnect' })
    socket.onMessage((raw) => {
      const { id, method, params } = JSON.parse(raw.toString())
      if (
        holdAfter !== undefined &&
        connection > holdAfter &&
        method === '_agnes/v1/session.workspace.changes' &&
        params?.path === path
      )
        pending.add(id)
      server.send(raw)
    })
    server.onMessage((raw) => {
      if (pending.delete(JSON.parse(raw.toString()).id) && holdAfter !== undefined)
        heldChanges.push(() => socket.send(raw))
      else socket.send(raw)
    })
  })
  return async (beforeText: string, afterText: string) => {
    const panel = page.getByTestId('changes-panel')
    const diff = panel.getByTestId('changes-diff')
    await panel.getByTestId('changes-scope-turn').check()
    const before = panel.getByTestId('changes-version-before')
    await before.check()
    await expect(diff).toContainText(beforeText)
    if (!disconnect) throw new Error('Missing workbench socket')
    holdAfter = connections
    try {
      await disconnect()
      // Projection reopening may cancel the first read and issue another on the same socket.
      await expect.poll(() => heldChanges.length).toBeGreaterThan(0)
      await expect(diff).toHaveCount(0)
    } finally {
      holdAfter = undefined
      for (const release of heldChanges.splice(0)) release()
    }
    await expect(before).toBeChecked()
    await expect(diff).toContainText(beforeText)
    await expect(diff).not.toContainText(afterText)
  }
}
