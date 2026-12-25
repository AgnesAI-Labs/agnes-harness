import { randomUUID } from 'node:crypto'
import type { JsonValue } from '@agnes/protocol'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect } from './fixtures.js'
import { settled } from './quality.js'
import type { Runtime } from './runtime.js'
import { closeSettings, homePage, section } from './ui.js'

export type RuntimeClient = Awaited<ReturnType<Runtime['connect']>>
export type RuntimeSession = Awaited<ReturnType<RuntimeClient['session']['new']>>

export type CustomCardGeometry = {
  theme: 'light' | 'dark'
  cardHeight: number
  frameHeight: number
  frameWidth: number
  docScrollHeight: number
  docClientHeight: number
  docScrollWidth: number
  docClientWidth: number
  bodyScrollHeight: number
  bodyClientHeight: number
  customBodyStyles: {
    borderTopWidth: string
    borderRightWidth: string
    borderBottomWidth: string
    borderLeftWidth: string
    paddingTop: string
    paddingBottom: string
    backgroundColor: string
  }
}

export type SideEffectBaseline = {
  sessionsBefore: string[]
  turnsBefore: number
  toolsBefore: number
}

export type IdleTrafficRecorder = {
  readonly httpRequests: Array<{ method: string; url: string }>
  readonly wsFrames: Array<{ method?: string; payload: string }>
  start(): void
  stop(): void
}

export function createIdleTrafficRecorder(page: Page): IdleTrafficRecorder {
  let recording = false
  const httpRequests: Array<{ method: string; url: string }> = []
  const wsFrames: Array<{ method?: string; payload: string }> = []
  page.on('request', (request) => {
    if (!recording) return
    httpRequests.push({ method: request.method(), url: request.url() })
  })
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      if (!recording || typeof payload !== 'string') return
      let method: string | undefined
      try {
        const parsed = JSON.parse(payload) as { method?: unknown }
        if (typeof parsed.method === 'string') method = parsed.method
      } catch {}
      wsFrames.push({ ...(method ? { method } : {}), payload })
    })
  })
  return {
    httpRequests,
    wsFrames,
    start() {
      httpRequests.length = 0
      wsFrames.length = 0
      recording = true
    },
    stop() {
      recording = false
    },
  }
}

export async function expectSelection(page: Page, expected: Record<string, unknown>) {
  const selectionBox = page.getByTestId('studio-selection')
  await expect(selectionBox).toBeVisible()
  await expect
    .poll(async () => {
      const text = (await selectionBox.innerText()).trim()
      try {
        return JSON.parse(text) as unknown
      } catch {
        return text
      }
    })
    .toEqual(expected)
}

export async function expectSessionUrl(
  page: Page,
  sessionId: string,
  pageTarget?: { pageId: string; packageId: string; forbidKind?: boolean },
) {
  await expect(page).toHaveURL((url) => {
    if (url.searchParams.get('session') !== sessionId) return false
    if (!pageTarget) return !url.searchParams.has('page')
    return (
      url.searchParams.get('page') === pageTarget.pageId &&
      url.searchParams.get('pagePackage') === pageTarget.packageId &&
      (!pageTarget.forbidKind || !url.searchParams.has('kind'))
    )
  })
}

export async function assertValidNavigationCardDom(turnElement: Locator, surfaceId: string) {
  const card = turnElement.getByTestId(`navigation-card-${surfaceId}`)
  const trigger = card.getByTestId(`navigation-card-trigger-${surfaceId}`)
  await expect(card).toBeVisible()
  await expect(trigger).toBeAttached()
  const domCheck = await turnElement.evaluate((turnNode, id) => {
    const article = turnNode.querySelector(`[data-testid="navigation-card-${id}"]`)
    const button = article?.querySelector(`[data-testid="navigation-card-trigger-${id}"]`)
    const replyBody = turnNode.querySelector('.turn-response .markdown, .turn-response .turn-answer')
    const actionsBar = turnNode.querySelector('.turn-actions')
    if (!article || !button) return { ok: false, reason: 'missing-card-or-trigger' }
    const blockDescendants = button.querySelectorAll(
      'article,div,section,header,footer,h1,h2,h3,h4,h5,h6,p,dl,dt,dd,ul,ol,li,table',
    ).length
    const interactiveDescendants = button.querySelectorAll('button,a,input,select,textarea').length
    const header = article.querySelector(':scope > header')
    const body = article.querySelector(':scope > .agnes-intelligent-body')
    const footer = article.querySelector(':scope > footer')
    const replyBeforeCard = replyBody
      ? Boolean(replyBody.compareDocumentPosition(article) & Node.DOCUMENT_POSITION_FOLLOWING)
      : false
    const cardBeforeActions = actionsBar
      ? Boolean(article.compareDocumentPosition(actionsBar) & Node.DOCUMENT_POSITION_FOLLOWING)
      : false
    return {
      ok: true,
      tagName: article.tagName,
      buttonTag: button.tagName,
      buttonType: button.getAttribute('type'),
      triggerIsDirectChild: button.parentElement === article,
      blockDescendants,
      interactiveDescendants,
      siblingStructureValid: Boolean(
        header &&
          body &&
          footer &&
          !button.contains(header) &&
          !button.contains(body) &&
          !button.contains(footer),
      ),
      replyBeforeCard,
      cardBeforeActions,
    }
  }, surfaceId)
  expect(domCheck).toEqual({
    ok: true,
    tagName: 'ARTICLE',
    buttonTag: 'BUTTON',
    buttonType: 'button',
    triggerIsDirectChild: true,
    blockDescendants: 0,
    interactiveDescendants: 0,
    siblingStructureValid: true,
    replyBeforeCard: true,
    cardBeforeActions: true,
  })
}

export async function assertCustomCardRendered(
  scope: Locator | Page,
  surfaceId: string,
  expected: { status: string; name: string; theme?: 'light' | 'dark' },
): Promise<CustomCardGeometry> {
  const card = scope.getByTestId(`navigation-card-${surfaceId}`)
  await expect(card).toBeVisible()
  const frameElement = card.getByTestId('ui-custom-frame-summary')
  await expect(frameElement).toBeVisible()
  await expect(frameElement).toHaveAttribute('inert', '')
  await expect(frameElement).toHaveAttribute('tabindex', '-1')
  const frame = card.frameLocator('[data-testid="ui-custom-frame-summary"]')
  const customRoot = frame.getByTestId('custom-task-card')
  await expect(customRoot).toBeVisible()
  if (expected.theme) {
    await expect(customRoot).toHaveAttribute('data-theme', expected.theme)
  }
  await expect(frame.getByTestId('custom-task-status')).toHaveText(expected.status)
  await expect(frame.getByTestId('custom-task-name')).toHaveText(expected.name)

  const cardBox = await card.boundingBox()
  const frameBox = await frameElement.boundingBox()
  if (!cardBox || !frameBox) {
    throw new Error(`Expected bounding boxes for custom navigation card ${surfaceId}`)
  }

  const iframeMetrics = await frame.locator('html').evaluate((html) => ({
    docScrollHeight: html.scrollHeight,
    docClientHeight: html.clientHeight,
    docScrollWidth: html.scrollWidth,
    docClientWidth: html.clientWidth,
    bodyScrollHeight: document.body.scrollHeight,
    bodyClientHeight: document.body.clientHeight,
    theme:
      (document.querySelector('[data-testid="custom-task-card"]')?.getAttribute('data-theme') as
        | 'light'
        | 'dark'
        | null) ?? 'light',
  }))

  const customBodyStyles = await card
    .locator(':scope > .agnes-navigation-card-custom-body')
    .evaluate((el) => {
      const style = getComputedStyle(el)
      return {
        borderTopWidth: style.borderTopWidth,
        borderRightWidth: style.borderRightWidth,
        borderBottomWidth: style.borderBottomWidth,
        borderLeftWidth: style.borderLeftWidth,
        paddingTop: style.paddingTop,
        paddingBottom: style.paddingBottom,
        backgroundColor: style.backgroundColor,
      }
    })

  expect(Math.round(frameBox.height)).toBe(72)
  expect(cardBox.height).toBeLessThan(220)
  expect(iframeMetrics.docScrollHeight).toBeLessThanOrEqual(iframeMetrics.docClientHeight + 1)
  expect(iframeMetrics.docScrollWidth).toBeLessThanOrEqual(iframeMetrics.docClientWidth + 1)
  expect(iframeMetrics.bodyScrollHeight).toBeLessThanOrEqual(iframeMetrics.bodyClientHeight + 1)
  expect(customBodyStyles).toEqual({
    borderTopWidth: '0px',
    borderRightWidth: '0px',
    borderBottomWidth: '0px',
    borderLeftWidth: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
    backgroundColor: 'rgba(0, 0, 0, 0)',
  })

  return {
    theme: iframeMetrics.theme,
    cardHeight: Math.round(cardBox.height),
    frameHeight: Math.round(frameBox.height),
    frameWidth: Math.round(frameBox.width),
    docScrollHeight: iframeMetrics.docScrollHeight,
    docClientHeight: iframeMetrics.docClientHeight,
    docScrollWidth: iframeMetrics.docScrollWidth,
    docClientWidth: iframeMetrics.docClientWidth,
    bodyScrollHeight: iframeMetrics.bodyScrollHeight,
    bodyClientHeight: iframeMetrics.bodyClientHeight,
    customBodyStyles,
  }
}

export async function clickCenter(page: Page, locator: Locator) {
  await locator.scrollIntoViewIfNeeded()
  const box = await locator.boundingBox()
  if (!box) throw new Error('Expected visible bounding box for click target')
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
}

export async function switchTheme(page: Page, theme: 'light' | 'dark') {
  await section(page, 'general')
  const radio = page.locator(`#appearance-settings-pane input[name="agnes-theme"][value="${theme}"]`)
  await radio.check()
  await expect(radio).toBeChecked()
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
    .toBe(theme === 'dark')
  await closeSettings(page)
}

export async function assertCustomCardThemeToggle(
  page: Page,
  scope: Locator | Page,
  surfaceId: string,
  expected: { status: string; name: string },
  info: TestInfo,
) {
  const lightMetrics = await assertCustomCardRendered(scope, surfaceId, { ...expected, theme: 'light' })
  await switchTheme(page, 'dark')
  const darkMetrics = await assertCustomCardRendered(scope, surfaceId, { ...expected, theme: 'dark' })
  await switchTheme(page, 'light')
  await assertCustomCardRendered(scope, surfaceId, { ...expected, theme: 'light' })
  await info.attach('custom-nav-card-theme-metrics.json', {
    body: JSON.stringify({ light: lightMetrics, dark: darkMetrics }, null, 2),
    contentType: 'application/json',
  })
}

export async function captureSideEffectBaseline(
  client: RuntimeClient,
  session: RuntimeSession,
): Promise<SideEffectBaseline> {
  const sessionsBefore = (await client.session.list()).items.map(({ sessionId }) => sessionId).sort()
  const uiBefore = await session.projectUI(undefined, { surface: 'web' })
  return {
    sessionsBefore,
    turnsBefore: uiBefore.turns.length,
    toolsBefore: uiBefore.nodes.filter((node) => node.kind === 'tool').length,
  }
}

export async function assertNoSideEffects(
  page: Page,
  client: RuntimeClient,
  session: RuntimeSession,
  baseline: SideEffectBaseline,
) {
  await expect(page.getByTestId('approval-card')).toHaveCount(0)
  expect((await client.session.list()).items.map(({ sessionId }) => sessionId).sort()).toEqual(
    baseline.sessionsBefore,
  )
  const uiAfter = await session.projectUI(undefined, { surface: 'web' })
  expect(uiAfter.turns.length).toBe(baseline.turnsBefore)
  expect(uiAfter.nodes.filter((node) => node.kind === 'tool').length).toBe(baseline.toolsBefore)
}

export async function assertCustomCardHitTargets(
  page: Page,
  customCard: Locator,
  surfaceId: string,
  options: {
    sessionId: string
    pageId: string
    packageId: string
    expectedSelection: Record<string, unknown>
  },
) {
  const customTrigger = customCard.getByTestId(`navigation-card-trigger-${surfaceId}`)
  for (const region of [
    customCard.locator(':scope > header'),
    customCard.locator(':scope > .agnes-navigation-card-custom-body'),
    customCard.locator(':scope > footer'),
  ]) {
    await clickCenter(page, region)
    await expectSelection(page, options.expectedSelection)
    await expectSessionUrl(page, options.sessionId, {
      pageId: options.pageId,
      packageId: options.packageId,
    })
    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(customCard).toBeVisible()
  }

  for (const key of ['Enter', 'Space'] as const) {
    await customTrigger.focus()
    await expect(customTrigger).toBeFocused()
    await page.keyboard.press(key)
    await expectSelection(page, options.expectedSelection)
    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(customCard).toBeVisible()
  }
}

export async function approveAdditiveUi(page: Page, packageId: string) {
  await homePage(page, 'plugins')
  await settled(page)
  const detail = page.getByTestId('additive-ui-detail')
  const confirm = page.locator('#plugin-confirm')
  await page.locator(`.plugin-row[data-plugin-id="${packageId}"] .plugin-details-button`).click()
  await expect(detail).toBeVisible()
  await detail.getByRole('button', { name: 'Review and add interface', exact: true }).click()
  await expect(confirm).toContainText(`${packageId} · 1.0.0`)
  await confirm.getByRole('button', { name: 'Allow this plugin UI to run', exact: true }).click()
  await expect(detail.getByTestId('additive-ui-revoke')).toBeVisible()
  await page.getByTestId('push-back').click()
  await expect(detail).toBeHidden()
}

export async function revokeAdditiveUi(page: Page, packageId: string) {
  await homePage(page, 'plugins')
  await settled(page)
  const detail = page.getByTestId('additive-ui-detail')
  const confirm = page.locator('#plugin-confirm')
  await page.locator(`.plugin-row[data-plugin-id="${packageId}"] .plugin-details-button`).click()
  await expect(detail).toBeVisible()
  await detail.getByTestId('additive-ui-revoke').click()
  await confirm.getByRole('button', { name: 'Revoke interface approval', exact: true }).click()
  await expect(detail).toContainText('Interface approval revoked.')
  await page.getByTestId('push-back').click()
  await expect(detail).toBeHidden()
}

export async function startStudioHandoff(
  page: Page,
  buttonTestId: string,
  previousSessionId?: string,
): Promise<string> {
  await page.getByTestId(buttonTestId).click()
  const resultBox = page.getByTestId('studio-handoff-result')
  if (previousSessionId === undefined) {
    await expect(resultBox).toContainText('sessionId')
  } else {
    await expect
      .poll(async () => {
        const text = (await resultBox.innerText()).trim()
        try {
          const parsed = JSON.parse(text) as { sessionId?: string }
          return parsed.sessionId && parsed.sessionId !== previousSessionId ? parsed.sessionId : ''
        } catch {
          return ''
        }
      })
      .not.toBe('')
  }
  const payload = JSON.parse(await resultBox.innerText()) as { state: string; sessionId?: string }
  expect(['queued', 'completed']).toContain(payload.state)
  if (!payload.sessionId) throw new Error(`Expected ${buttonTestId} to return a sessionId`)
  return payload.sessionId
}

export async function enqueueStudioWake(
  client: RuntimeClient,
  rowOwner: string,
  input: Record<string, JsonValue>,
) {
  const receipt = await client.extensions.callScoped({
    extension: rowOwner,
    service: 'studio.wake',
    input,
    operationId: randomUUID(),
  })
  expect(receipt).toMatchObject({ state: 'completed' })
  return 'output' in receipt ? receipt.output : undefined
}

export async function assertHandoffSessionCard(
  page: Page,
  runtimeUrl: string,
  sessionId: string,
  surfaceId: string,
  expectedSelection: Record<string, unknown>,
  customExpected?: { status: string; name: string; theme?: 'light' | 'dark' },
) {
  await page.goto(`${runtimeUrl}/?session=${encodeURIComponent(sessionId)}`)
  const handoffTurns = page.getByTestId('conversation-turn')
  await expect(handoffTurns.first()).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
  await assertValidNavigationCardDom(handoffTurns.first(), surfaceId)
  if (customExpected) {
    await assertCustomCardRendered(handoffTurns.first(), surfaceId, customExpected)
  }
  await handoffTurns.first().getByTestId(`navigation-card-trigger-${surfaceId}`).click()
  await expectSelection(page, expectedSelection)
}

export async function assertZeroIdlePolling(
  page: Page,
  recorder: IdleTrafficRecorder,
  runtimeUrl: string,
  info: TestInfo,
) {
  recorder.start()
  try {
    await page.waitForTimeout(60_000)
  } finally {
    recorder.stop()
  }

  const runtimeOrigin = new URL(runtimeUrl).origin
  const isShellHotReloadHint = (request: { method: string; url: string }) => {
    if (request.method !== 'GET') return false
    try {
      const parsed = new URL(request.url)
      return parsed.origin === runtimeOrigin && parsed.pathname === '/plugins/changes'
    } catch {
      return false
    }
  }
  const shellHotReloadHttpRequests = recorder.httpRequests.filter(isShellHotReloadHint)
  const unexpectedHttpRequests = recorder.httpRequests.filter((request) => !isShellHotReloadHint(request))
  const navCardWsFrames = recorder.wsFrames.filter(
    (frame) => frame.method === '_agnes/v1/session.navigationCards',
  )
  await info.attach('idle-60s-traffic.json', {
    body: JSON.stringify(
      {
        totalHttpCount: recorder.httpRequests.length,
        shellHotReloadHttpCount: shellHotReloadHttpRequests.length,
        unexpectedHttpCount: unexpectedHttpRequests.length,
        wsFrameCount: recorder.wsFrames.length,
        navCardWsFrameCount: navCardWsFrames.length,
        unexpectedHttpRequests,
        idleWsFrames: recorder.wsFrames,
      },
      null,
      2,
    ),
    contentType: 'application/json',
  })
  expect(unexpectedHttpRequests, 'Expected 0 non-hot-reload HTTP requests during 60s idle window').toEqual([])
  expect(
    navCardWsFrames,
    'Expected 0 _agnes/v1/session.navigationCards WS frames during 60s idle window',
  ).toEqual([])
  expect(recorder.wsFrames, 'Expected 0 outbound WS polling frames during 60s idle window').toEqual([])
}

export async function assertRevokedNavigationCard(
  page: Page,
  options: {
    surfaceId: string
    sessionId: string
    unavailableCopy: string
    expectedTexts?: readonly string[]
    customExpected?: { status: string; name: string; theme?: 'light' | 'dark' }
  },
) {
  const card = page.getByTestId(`navigation-card-${options.surfaceId}`)
  const trigger = card.getByTestId(`navigation-card-trigger-${options.surfaceId}`)
  if (options.customExpected) {
    await assertCustomCardRendered(page, options.surfaceId, options.customExpected)
  } else {
    await expect(card).toBeVisible()
  }
  await expect(card).toHaveAttribute('data-disabled', 'true')
  for (const text of options.expectedTexts ?? []) {
    await expect(card).toContainText(text)
  }
  await expect(card).toContainText(options.unavailableCopy)
  await expect(trigger).toBeDisabled()

  await trigger.click({ force: true })
  await expect(page.getByTestId('studio-workbench-page')).toHaveCount(0)
  await expectSessionUrl(page, options.sessionId)
}
