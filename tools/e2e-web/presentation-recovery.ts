import type { ClientModuleListAdditiveResult, ClientModuleListResult } from '@agnes/protocol'
import type { Session } from '@agnes/sdk'
import type { Page } from '@playwright/test'
import { expect } from './fixtures.js'

type ReadFault = 'roster-request' | 'application-request' | 'roster-authority'
type RecoveryEvidence = { draft: string; deliverable: string }
type Roster = ClientModuleListResult | ClientModuleListAdditiveResult

function unavailableRoster(roster: Roster): Roster {
  const withheld = new Set<string>()
  const rows = roster.rows?.filter((row) => {
    if (row.documentAdmission?.kind !== 'approved-presentation') return true
    if (row.entryUrl) withheld.add(row.entryUrl)
    return false
  })
  return {
    ...roster,
    ...(rows ? { rows } : {}),
    revision: `unavailable-${roster.revision}`,
    modules: roster.modules.filter(({ entryUrl }) => !withheld.has(entryUrl)),
    presentationAuthority: 'unavailable',
  }
}

/** Fault injection around the real browser transport; backend approval stays authoritative. */
export async function preparePresentationRecovery(page: Page) {
  let disconnect: (() => Promise<void>) | undefined
  let allowReconnect = true
  let fault: ReadFault | undefined
  let coldStart: { failApplication: boolean } | undefined
  let failedReads = 0
  const writes: string[] = []
  await page.routeWebSocket('**', (socket) => {
    if (!allowReconnect) {
      void socket.close({ code: 1012, reason: 'Synthetic connection outage' })
      return
    }
    const server = socket.connectToServer()
    disconnect = () => socket.close({ code: 1012, reason: 'Synthetic connection outage' })
    const cold = coldStart
    const affected = new Map<string | number, ReadFault>()
    socket.onMessage((raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method === 'session/new' || message.method === 'session/prompt') writes.push(message.method)
      const pendingFault = cold?.failApplication ? 'application-request' : fault
      const matchesFault =
        pendingFault === 'application-request'
          ? message.method === '_agnes/v1/applications.get'
          : message.method === '_agnes/v1/clientModules.list' ||
            message.method === '_agnes/v1/clientModules.listAdditive'
      if (pendingFault && matchesFault) affected.set(message.id, pendingFault)
      server.send(raw)
    })
    server.onMessage((raw) => {
      const message = JSON.parse(raw.toString())
      if (
        cold &&
        coldStart === cold &&
        message.method === '_agnes/v1/daemon.notice' &&
        (message.params?.kind === 'packages_changed' || message.params?.kind === 'tree_changed')
      )
        return
      const pendingFault = affected.get(message.id)
      affected.delete(message.id)
      // Forward roster errors so an older backend can still trigger the client's legacy fallback.
      if (!pendingFault || (pendingFault !== 'application-request' && !message.result)) {
        socket.send(raw)
        return
      }
      failedReads++
      socket.send(
        JSON.stringify(
          pendingFault === 'roster-authority'
            ? { ...message, result: unavailableRoster(message.result) }
            : {
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32603, message: 'Synthetic temporary read failure' },
              },
        ),
      )
    })
  })
  const gallery = page.getByTestId('deliverables-gallery')
  const reloadRequired = page.getByTestId('presentation-reload-required')
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  const send = page.getByRole('button', { name: 'Send', exact: true })

  async function verifyColdRecovery({ draft, deliverable }: RecoveryEvidence) {
    const cold = { failApplication: true }
    coldStart = cold
    const previousFailures = failedReads
    try {
      await page.reload({ waitUntil: 'domcontentloaded' })
      const timeOrigin = await page.evaluate(() => performance.timeOrigin)
      await expect.poll(() => failedReads).toBeGreaterThan(previousFailures)
      cold.failApplication = false
      await expect(gallery.first()).toContainText(deliverable)
      await expect(reloadRequired).toHaveCount(0)
      await composer.fill(draft)
      await expect(composer).toHaveValue(draft)
      await expect(send).toBeEnabled()
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
    } finally {
      coldStart = undefined
    }
  }

  async function verifyRecovery(session: Session, { draft, deliverable }: RecoveryEvidence) {
    const timeOrigin = await page.evaluate(() => performance.timeOrigin)
    const timelineBeforeOutage = await session.projectUI(undefined, { surface: 'web' })
    const assertRecovered = async () => {
      await expect(gallery.first()).toContainText(deliverable)
      await expect(reloadRequired).toHaveCount(0)
      await expect(composer).toHaveValue(draft)
      await expect(send).toBeEnabled()
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
      expect(writes).toEqual([])
      expect((await session.projectUI(undefined, { surface: 'web' })).nodes).toEqual(
        timelineBeforeOutage.nodes,
      )
    }
    // Close the actual browser transport. The SDK must reconnect; no SDK events are invoked by the test.
    allowReconnect = false
    if (!disconnect) throw new Error('Browser WebSocket was not connected')
    try {
      await disconnect()
      await expect(gallery).toHaveCount(0)
      await expect(reloadRequired).toHaveCount(0)
      // Headless Chromium keeps tabs visible: explicitly signal the foreground-return hint while offline.
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    } finally {
      allowReconnect = true
    }
    await assertRecovered()
    for (const read of ['roster-request', 'application-request', 'roster-authority'] as const) {
      const previousFailures = failedReads
      fault = read
      try {
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        await expect.poll(() => failedReads).toBeGreaterThan(previousFailures)
        await expect(gallery).toHaveCount(0)
        await expect(reloadRequired).toHaveCount(0)
      } finally {
        fault = undefined
      }
      await assertRecovered()
    }
  }
  return { verifyColdRecovery, verifyRecovery }
}
