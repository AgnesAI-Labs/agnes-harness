import type { Session } from '@agnes/sdk'
import type { Page } from '@playwright/test'
import { expect } from './fixtures.js'

/** Fault injection around the real browser transport; backend approval stays authoritative. */
export async function preparePresentationRecovery(page: Page) {
  let disconnect: (() => Promise<void>) | undefined
  let allowReconnect = true
  let failedMethod: string | undefined
  let failedReads = 0
  const writes: string[] = []
  await page.routeWebSocket('**', (socket) => {
    if (!allowReconnect) {
      void socket.close({ code: 1012, reason: 'Synthetic connection outage' })
      return
    }
    const server = socket.connectToServer()
    disconnect = () => socket.close({ code: 1012, reason: 'Synthetic connection outage' })
    const rejected = new Set<string | number>()
    socket.onMessage((raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method === 'session/new' || message.method === 'session/prompt') writes.push(message.method)
      if (failedMethod && message.method === failedMethod) rejected.add(message.id)
      server.send(raw)
    })
    server.onMessage((raw) => {
      const message = JSON.parse(raw.toString())
      if (rejected.delete(message.id)) {
        failedReads++
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: 'Synthetic temporary read failure' },
          }),
        )
      } else socket.send(raw)
    })
  })
  return async (session: Session, { draft, deliverable }: { draft: string; deliverable: string }) => {
    const timeOrigin = await page.evaluate(() => performance.timeOrigin)
    const timelineBeforeOutage = await session.projectUI(undefined, { surface: 'web' })
    const gallery = page.getByTestId('deliverables-gallery')
    const assertRecovered = async () => {
      await expect(gallery.first()).toContainText(deliverable)
      await expect(page.getByTestId('presentation-reload-required')).toHaveCount(0)
      await expect(page.getByRole('textbox', { name: 'Task content', exact: true })).toHaveValue(draft)
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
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
      await expect(page.getByTestId('presentation-reload-required')).toHaveCount(0)
      // Headless Chromium keeps tabs visible: explicitly signal the foreground-return hint while offline.
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    } finally {
      allowReconnect = true
    }
    await assertRecovered()
    // Roster/application reads can also fail while transport is healthy. Recovery must not need a reload.
    for (const method of ['_agnes/v1/clientModules.list', '_agnes/v1/applications.get']) {
      const previousFailures = failedReads
      failedMethod = method
      try {
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        await expect.poll(() => failedReads).toBeGreaterThan(previousFailures)
        await expect(gallery).toHaveCount(0)
        await expect(page.getByTestId('presentation-reload-required')).toHaveCount(0)
      } finally {
        failedMethod = undefined
      }
      await assertRecovered()
    }
  }
}
