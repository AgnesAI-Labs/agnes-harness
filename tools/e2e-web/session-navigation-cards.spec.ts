import { randomUUID } from 'node:crypto'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { JsonValue } from '@agnes/protocol'
import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures.js'
import { settled } from './quality.js'
import { install, prompt, toolResult } from './sdk.js'
import { buildStudioPluginArchive, STUDIO_NAV_FIXTURE } from './session-navigation-cards-fixture.js'
import { closeSettings, homePage, openWorkspace, preferences, section, send, turn } from './ui.js'

const profile = 'local-dev'
const desktop = { width: 1280, height: 900 }
const { customComponentFallback, packageId, pageId, rowOwner, unavailableCopy } = STUDIO_NAV_FIXTURE

// Playwright's SW-block init script reads navigator.serviceWorker in opaque sandbox frames.
test.use({ serviceWorkers: 'allow' })

type CustomCardGeometry = {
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

async function expectSelection(page: Page, expected: Record<string, unknown>) {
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

async function assertValidNavigationCardDom(turnElement: Locator, surfaceId: string) {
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

async function assertCustomCardRendered(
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

async function clickCenter(page: Page, locator: Locator) {
  await locator.scrollIntoViewIfNeeded()
  const box = await locator.boundingBox()
  if (!box) throw new Error('Expected visible bounding box for click target')
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
}

async function switchTheme(page: Page, theme: 'light' | 'dark') {
  await section(page, 'general')
  const radio = page.locator(`#appearance-settings-pane input[name="agnes-theme"][value="${theme}"]`)
  await radio.check({ force: true })
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
    .toBe(theme === 'dark')
  await closeSettings(page)
}

async function approveAdditiveUi(page: Page) {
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

async function revokeAdditiveUi(page: Page) {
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

test('session navigation cards cover dual-module custom cards, themes, tools, run_code, wakes, handoffs, security, persistence, revocation, and 60s zero-polling', async ({
  page,
  runtime,
}, info) => {
  test.setTimeout(300_000)
  await page.setViewportSize(desktop)

  let recordingIdle = false
  const idleHttpRequests: Array<{ method: string; url: string }> = []
  const idleWsFrames: Array<{ method?: string; payload: string }> = []
  page.on('request', (request) => {
    if (!recordingIdle) return
    idleHttpRequests.push({ method: request.method(), url: request.url() })
  })
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      if (!recordingIdle || typeof payload !== 'string') return
      let method: string | undefined
      try {
        const parsed = JSON.parse(payload) as { method?: unknown }
        if (typeof parsed.method === 'string') method = parsed.method
      } catch {}
      idleWsFrames.push({ ...(method ? { method } : {}), payload })
    })
  })

  let client = await runtime.connect()
  const handoffWorkspace = join(runtime.workspace, 'StudioHandoff')
  await mkdir(handoffWorkspace, { recursive: true })
  await client.workspace.add(handoffWorkspace)
  const { archivePath } = await buildStudioPluginArchive(runtime.workspace)
  const preview = await install(client, archivePath)
  expect(preview).toMatchObject({ id: packageId, version: '1.0.0' })
  expect('application' in preview).toBe(false)

  await test.step('Verify live profile runtime exposes supportsNavigationCard and supportsCustomNavigationCard', async () => {
    await expect
      .poll(async () => {
        const res = await client.extensions.callScoped({
          extension: rowOwner,
          service: 'studio.info',
          input: {},
        })
        return 'output' in res ? res.output : undefined
      })
      .toEqual({ supportsNavigationCard: true, supportsCustomNavigationCard: true })
  })

  await openWorkspace(page, runtime)
  await approveAdditiveUi(page)
  await expect(page.getByTestId(`home-entry-${pageId}`)).toBeVisible()
  expect(await client.request('_agnes/v1/applications.get', { profile })).toMatchObject({
    status: 'host',
    selection: null,
  })

  const mainSession = await client.session.new({
    cwd: runtime.workspace,
    preset: 'standard',
    permission: 'full-access',
    sessionKey: 'nav-cards-main',
  })
  await mainSession.attach()
  const mainSessionUrl = `${runtime.url}/?session=${encodeURIComponent(mainSession.id)}`

  const probeSession = await client.session.new({
    cwd: runtime.workspace,
    preset: 'standard',
    permission: 'full-access',
    sessionKey: 'nav-cards-probe',
  })
  await probeSession.attach()
  const probeSessionUrl = `${runtime.url}/?session=${encodeURIComponent(probeSession.id)}`

  const ptcSession = await client.session.new({
    cwd: runtime.workspace,
    preset: 'ptc',
    permission: 'full-access',
    sessionKey: 'nav-cards-ptc',
  })
  await ptcSession.attach()
  const ptcSessionUrl = `${runtime.url}/?session=${encodeURIComponent(ptcSession.id)}`

  const ordinarySession = await client.session.new({
    cwd: runtime.workspace,
    preset: 'standard',
    permission: 'full-access',
    sessionKey: 'nav-cards-ordinary',
  })
  await ordinarySession.attach()
  await prompt(ordinarySession, 'say Ordinary conversation with no navigation cards')
  const ordinarySessionUrl = `${runtime.url}/?session=${encodeURIComponent(ordinarySession.id)}`

  await test.step('Direct tool calls render native and custom cards with valid DOM, geometry, themes, and full-card hit targets', async () => {
    await preferences(page)
    await page.goto(mainSessionUrl)
    await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'false')

    // Turn 0: Native detail-card
    const directTurn = await turn(
      page,
      `call studio_start_task ${JSON.stringify({
        taskId: 'direct-1',
        projectId: 'proj-direct',
        title: 'Direct training job',
        status: 'queued',
        surfaceId: 'direct-1',
        label: 'Inspect direct job',
      })}`,
    )
    await assertValidNavigationCardDom(directTurn, 'direct-1')
    const directCard = directTurn.getByTestId('navigation-card-direct-1')
    await expect(directCard).toContainText('Direct training job')
    await expect(directCard).toContainText('proj-direct')
    await expect(directCard).toContainText('direct-1')
    await expect(directCard).toContainText('Inspect direct job')

    // Turn 1: Custom task-card@1
    const customTurn = await turn(
      page,
      `call studio_start_task ${JSON.stringify({
        taskId: 'custom-1',
        projectId: 'proj-custom',
        title: 'Custom training card',
        status: 'running',
        surfaceId: 'direct-custom-1',
        label: 'Inspect custom job',
        cardMode: 'custom',
        taskName: 'Custom GPU training job',
      })}`,
    )
    await assertValidNavigationCardDom(customTurn, 'direct-custom-1')
    const lightMetrics = await assertCustomCardRendered(customTurn, 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'light',
    })

    // Switch live to dark mode and verify custom card iframe theme, dimensions, borders, and zero clipping
    await switchTheme(page, 'dark')
    const darkMetrics = await assertCustomCardRendered(customTurn, 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'dark',
    })
    await switchTheme(page, 'light')
    await assertCustomCardRendered(customTurn, 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'light',
    })

    await info.attach('custom-nav-card-theme-metrics.json', {
      body: JSON.stringify({ light: lightMetrics, dark: darkMetrics }, null, 2),
      contentType: 'application/json',
    })

    // Verify clicking header, middle custom content area, footer, and keyboard Enter/Space each open workbench once with zero side effects
    const sessionsBefore = (await client.session.list()).items.map(({ sessionId }) => sessionId).sort()
    const uiBefore = await mainSession.projectUI(undefined, { surface: 'web' })
    const turnsBefore = uiBefore.turns.length
    const toolsBefore = uiBefore.nodes.filter((node) => node.kind === 'tool').length
    const expectedCustomSelection = { kind: 'training', projectId: 'proj-custom', taskId: 'custom-1' }

    const customCard = customTurn.getByTestId('navigation-card-direct-custom-1')
    const customTrigger = customCard.getByTestId('navigation-card-trigger-direct-custom-1')
    for (const region of [
      customCard.locator(':scope > header'),
      customCard.locator(':scope > .agnes-navigation-card-custom-body'),
      customCard.locator(':scope > footer'),
    ]) {
      await clickCenter(page, region)
      await expectSelection(page, expectedCustomSelection)
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get('session') === mainSession.id &&
          url.searchParams.get('page') === pageId &&
          url.searchParams.get('pagePackage') === packageId,
      )
      await page.getByTestId('studio-close').click()
      await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
      await expect(customCard).toBeVisible()
    }

    for (const key of ['Enter', 'Space'] as const) {
      await customTrigger.focus()
      await expect(customTrigger).toBeFocused()
      await page.keyboard.press(key)
      await expectSelection(page, expectedCustomSelection)
      await page.getByTestId('studio-close').click()
      await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
      await expect(customCard).toBeVisible()
    }

    await expect(page.getByTestId('approval-card')).toHaveCount(0)
    expect((await client.session.list()).items.map(({ sessionId }) => sessionId).sort()).toEqual(
      sessionsBefore,
    )
    const uiAfter = await mainSession.projectUI(undefined, { surface: 'web' })
    expect(uiAfter.turns.length).toBe(turnsBefore)
    expect(uiAfter.nodes.filter((node) => node.kind === 'tool').length).toBe(toolsBefore)
  })

  await test.step('Custom renderer action-forging, error fallback, and direct invalid cross-package rejection stay fail-closed', async () => {
    await page.goto(probeSessionUrl)
    await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'false')

    // Turn 0: Custom renderer attempting emitAction('forged') triggers zero side effects
    const actionProbeTurn = await turn(
      page,
      `call studio_start_task ${JSON.stringify({
        taskId: 'action-probe-1',
        projectId: 'proj-probe',
        title: 'Action probe card',
        status: 'TRY_ACTION',
        surfaceId: 'direct-custom-action',
        label: 'Open probe job',
        cardMode: 'custom',
        taskName: 'Action probe job',
      })}`,
    )
    await assertCustomCardRendered(actionProbeTurn, 'direct-custom-action', {
      status: 'TRY_ACTION',
      name: 'Action probe job',
      theme: 'light',
    })
    await expect(page.getByTestId('approval-card')).toHaveCount(0)
    const uiAfterProbe = await probeSession.projectUI(undefined, { surface: 'web' })
    expect(uiAfterProbe.turns.length).toBe(1)
    expect(uiAfterProbe.nodes.filter((node) => node.kind === 'tool').length).toBe(1)

    // Turn 1: Custom renderer throwing falls back cleanly and stays clickable
    const crashTurn = await turn(
      page,
      `call studio_start_task ${JSON.stringify({
        taskId: 'crash-1',
        projectId: 'proj-crash',
        title: 'Crashing custom card',
        status: 'CRASH_RENDERER',
        surfaceId: 'direct-custom-crash',
        label: 'Open crashed job',
        cardMode: 'custom',
        taskName: 'Crashing job',
      })}`,
    )
    await assertValidNavigationCardDom(crashTurn, 'direct-custom-crash')
    const crashCard = crashTurn.getByTestId('navigation-card-direct-custom-crash')
    await expect(crashCard.getByTestId('ui-custom-fallback-summary')).toBeVisible()
    await expect(crashCard.getByTestId('ui-custom-fallback-summary')).toContainText(customComponentFallback)
    await expect(crashCard.getByTestId('ui-custom-frame-summary')).toHaveCount(0)
    await crashCard.getByTestId('navigation-card-trigger-direct-custom-crash').click()
    await expectSelection(page, { kind: 'training', projectId: 'proj-crash', taskId: 'crash-1' })
    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()

    // Turn 2: Invalid cross-package tool card is ignored fail-closed without breaking the tool result or turn
    const invalidDirectTurn = await turn(
      page,
      `call studio_start_task ${JSON.stringify({
        taskId: 'invalid-direct-1',
        projectId: 'proj-invalid',
        title: 'Cross package attempt',
        status: 'running',
        surfaceId: 'invalid-cross-pkg',
        label: 'Should not render',
        cardMode: 'invalid-cross-package',
      })}`,
    )
    await expect(invalidDirectTurn.locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    await page.goto(mainSessionUrl)
    await expect(page.getByTestId('navigation-card-direct-custom-1')).toBeVisible()
  })

  let boundBindingId = ''
  let handoffSessionId = ''
  let customHandoffSessionId = ''
  await test.step('Bound wakes (undeclared reject + retry, native, progress, custom terminal + dedupe) and native/custom handoffs', async () => {
    await page.getByTestId(`home-entry-${pageId}`).click()
    await expect(page.getByTestId('studio-workbench-page')).toBeVisible()
    await page.getByTestId('studio-bind-session').click()
    await expect(page.getByTestId('studio-binding-id')).not.toHaveText('')
    boundBindingId = (await page.getByTestId('studio-binding-id').innerText()).trim()
    expect(boundBindingId).toBeTruthy()

    await page.getByTestId('studio-start-handoff').click()
    await expect(page.getByTestId('studio-handoff-result')).toContainText('sessionId')
    const handoffPayload = JSON.parse(await page.getByTestId('studio-handoff-result').innerText()) as {
      state: string
      sessionId?: string
    }
    expect(['queued', 'completed']).toContain(handoffPayload.state)
    if (!handoffPayload.sessionId) throw new Error('Expected handoff start to return a sessionId')
    handoffSessionId = handoffPayload.sessionId

    await page.getByTestId('studio-start-custom-handoff').click()
    await expect
      .poll(async () => {
        const text = (await page.getByTestId('studio-handoff-result').innerText()).trim()
        try {
          const parsed = JSON.parse(text) as { sessionId?: string }
          return parsed.sessionId && parsed.sessionId !== handoffSessionId ? parsed.sessionId : ''
        } catch {
          return ''
        }
      })
      .not.toBe('')
    const customHandoffPayload = JSON.parse(await page.getByTestId('studio-handoff-result').innerText()) as {
      state: string
      sessionId?: string
    }
    expect(['queued', 'completed']).toContain(customHandoffPayload.state)
    if (!customHandoffPayload.sessionId)
      throw new Error('Expected custom handoff start to return a sessionId')
    customHandoffSessionId = customHandoffPayload.sessionId

    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === mainSession.id && !url.searchParams.has('page'),
    )

    const enqueueWake = async (input: Record<string, JsonValue>) => {
      const receipt = await client.extensions.callScoped({
        extension: rowOwner,
        service: 'studio.wake',
        input,
        operationId: randomUUID(),
      })
      expect(receipt).toMatchObject({ state: 'completed' })
      return 'output' in receipt ? receipt.output : undefined
    }

    // Undeclared custom component rejects with UNDECLARED_CUSTOM_COMPONENT and leaves idempotencyKey free for immediate native retry
    const rejectedOutput = await enqueueWake({
      bindingId: boundBindingId,
      idempotencyKey: 'wake-undeclared-retry',
      summary: 'Attempt undeclared custom component',
      withCard: true,
      cardMode: 'undeclared',
      surfaceId: 'wake-undeclared-bad',
      catchError: true,
    })
    expect(rejectedOutput).toMatchObject({
      ok: false,
      errorCode: -32602,
      errorMessage: 'INVALID_PARAMS',
      errorData: { code: 'UNDECLARED_CUSTOM_COMPONENT' },
    })

    // Turn 2: Immediate downgrade retry with the SAME idempotencyKey using native detail-card succeeds
    const turns = page.getByTestId('conversation-turn')
    await enqueueWake({
      bindingId: boundBindingId,
      idempotencyKey: 'wake-undeclared-retry',
      summary: 'Downgraded native card after undeclared rejection',
      withCard: true,
      cardMode: 'native',
      surfaceId: 'wake-downgrade-ok',
      title: 'Downgraded wake card',
      status: 'running',
      projectId: 'proj-wake',
      taskId: 'job-downgrade',
      label: 'Open downgraded job',
    })
    await expect(turns).toHaveCount(3, { timeout: 25_000 })
    await expect(turns.nth(2)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(turns.nth(2), 'wake-downgrade-ok')

    // Turn 3: Native wake started
    await enqueueWake({
      bindingId: boundBindingId,
      idempotencyKey: 'wake-job42-started',
      summary: 'Job 42 started training',
      withCard: true,
      surfaceId: 'job42-started',
      title: 'Job 42 started',
      status: 'running',
      projectId: 'proj-wake',
      taskId: 'job-42',
      label: 'Inspect started job 42',
      phase: 'started',
    })
    await expect(turns).toHaveCount(4, { timeout: 25_000 })
    await expect(turns.nth(3)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(turns.nth(3), 'job42-started')

    // Turn 4: Progress wake without card
    await enqueueWake({
      bindingId: boundBindingId,
      idempotencyKey: 'wake-job42-progress',
      summary: 'Job 42 intermediate checkpoint 50%',
      withCard: false,
    })
    await expect(turns).toHaveCount(5, { timeout: 25_000 })
    await expect(turns.nth(4)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await expect(turns.nth(4).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)

    // Turn 5: Native wake finished
    await enqueueWake({
      bindingId: boundBindingId,
      idempotencyKey: 'wake-job42-finished',
      summary: 'Job 42 completed training',
      withCard: true,
      surfaceId: 'job42-finished',
      title: 'Job 42 finished',
      status: 'completed',
      projectId: 'proj-wake',
      taskId: 'job-42',
      label: 'Inspect finished job 42',
      phase: 'finished',
    })
    await expect(turns).toHaveCount(6, { timeout: 25_000 })
    await expect(turns.nth(5)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(turns.nth(5), 'job42-finished')

    // Turn 6: Background terminal wake with custom card + duplicate idempotencyKey delivery deduplication
    const customWakeInput: Record<string, JsonValue> = {
      bindingId: boundBindingId,
      idempotencyKey: 'wake-job42-custom-finished',
      summary: 'Job 42 custom summary ready',
      withCard: true,
      cardMode: 'custom',
      surfaceId: 'job42-custom-finished',
      title: 'Job 42 custom finished',
      status: 'completed',
      taskName: 'Job 42 final checkpoint',
      projectId: 'proj-wake',
      taskId: 'job-42',
      label: 'Inspect custom finished job 42',
      phase: 'custom-finished',
    }
    await enqueueWake(customWakeInput)
    await expect(turns).toHaveCount(7, { timeout: 25_000 })
    await expect(turns.nth(6)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(turns.nth(6), 'job42-custom-finished')
    await assertCustomCardRendered(turns.nth(6), 'job42-custom-finished', {
      status: 'completed',
      name: 'Job 42 final checkpoint',
      theme: 'light',
    })

    // Re-enqueuing the same idempotencyKey deduplicates without creating a duplicate turn or card
    await enqueueWake(customWakeInput)
    await page.waitForTimeout(500)
    await expect(turns).toHaveCount(7)
    await expect(page.getByTestId('navigation-card-job42-custom-finished')).toHaveCount(1)

    await expect(turns.nth(3).getByTestId('navigation-card-job42-started')).toBeVisible()
    await expect(turns.nth(4).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    await expect(turns.nth(5).getByTestId('navigation-card-job42-finished')).toBeVisible()
    await expect(turns.nth(6).getByTestId('navigation-card-job42-custom-finished')).toBeVisible()

    // Verify native handoff session first wake
    const handoffUrl = `${runtime.url}/?session=${encodeURIComponent(handoffSessionId)}`
    await page.goto(handoffUrl)
    const handoffTurns = page.getByTestId('conversation-turn')
    await expect(handoffTurns.first()).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(handoffTurns.first(), 'handoff-handoff-88-started')
    await handoffTurns.first().getByTestId('navigation-card-trigger-handoff-handoff-88-started').click()
    await expectSelection(page, { kind: 'training', projectId: 'proj-handoff', taskId: 'handoff-88' })

    // Verify custom handoff session first wake
    const customHandoffUrl = `${runtime.url}/?session=${encodeURIComponent(customHandoffSessionId)}`
    await page.goto(customHandoffUrl)
    const customHandoffTurns = page.getByTestId('conversation-turn')
    await expect(customHandoffTurns.first()).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(customHandoffTurns.first(), 'handoff-handoff-custom-99-started')
    await assertCustomCardRendered(customHandoffTurns.first(), 'handoff-handoff-custom-99-started', {
      status: 'started',
      name: 'Handoff task handoff-custom-99',
      theme: 'light',
    })
    await customHandoffTurns
      .first()
      .getByTestId('navigation-card-trigger-handoff-handoff-custom-99-started')
      .click()
    await expectSelection(page, { kind: 'training', projectId: 'proj-handoff', taskId: 'handoff-custom-99' })
  })

  await test.step('run_code multi-card turn withholds native + custom cards until completion, deduplicates same surfaceId, rejects invalid payloads, and avoids leaking details', async () => {
    const startedFile = join(runtime.workspace, 'rc-cards-emitted.marker')
    const gateFile = join(runtime.workspace, 'rc-gate-release.marker')
    await page.goto(ptcSessionUrl)
    await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'false')

    const program = [
      `const first = await tools.studio_start_task({ taskId: 'rc-1', projectId: 'proj-alpha', title: 'Alpha training', status: 'running', surfaceId: 'rc-1', label: 'Open Alpha training' });`,
      `const customFirst = await tools.studio_start_task({ taskId: 'rc-custom-1', projectId: 'proj-gamma', title: 'Gamma custom training', status: 'running', surfaceId: 'rc-custom-1', label: 'Open Gamma custom', cardMode: 'custom', taskName: 'Gamma nested task' });`,
      `const customDup = await tools.studio_start_task({ taskId: 'rc-custom-1', projectId: 'proj-gamma', title: 'Gamma custom training dup', status: 'completed', surfaceId: 'rc-custom-1', label: 'Open Gamma custom dup', cardMode: 'custom', taskName: 'Gamma nested task dup' });`,
      `const badCross = await tools.studio_start_task({ taskId: 'rc-bad-1', projectId: 'proj-bad', surfaceId: 'rc-bad-cross', cardMode: 'invalid-cross-package' });`,
      `const badUndeclared = await tools.studio_start_task({ taskId: 'rc-bad-2', projectId: 'proj-bad', surfaceId: 'rc-bad-undeclared', cardMode: 'undeclared' });`,
      `const badFallback = await tools.studio_start_task({ taskId: 'rc-bad-3', projectId: 'proj-bad', surfaceId: 'rc-bad-fallback', cardMode: 'invalid-fallback' });`,
      `const badActions = await tools.studio_start_task({ taskId: 'rc-bad-4', projectId: 'proj-bad', surfaceId: 'rc-bad-actions', cardMode: 'invalid-actions' });`,
      `const badSchema = await tools.studio_start_task({ taskId: 'rc-bad-5', projectId: 'proj-bad', surfaceId: 'rc-bad-schema', cardMode: 'invalid-schema' });`,
      `const second = await tools.studio_start_task({ taskId: 'rc-2', projectId: 'proj-beta', title: 'Beta training', status: 'completed', surfaceId: 'rc-2', label: 'Open Beta training' });`,
      `await tools.studio_wait_gate({ startedFile: ${JSON.stringify(startedFile)}, gateFile: ${JSON.stringify(gateFile)} });`,
      `console.log(JSON.stringify({ first, customFirst, customDup, badCross, badUndeclared, badFallback, badActions, badSchema, second }));`,
    ].join(' ')

    const runningTurn = await send(page, `call run_code ${JSON.stringify({ code: program })}`)
    await expect
      .poll(
        async () => {
          try {
            await access(startedFile)
            return true
          } catch {
            return false
          }
        },
        { timeout: 25_000 },
      )
      .toBe(true)

    await expect(runningTurn).toHaveAttribute('data-status', 'running')
    await expect(runningTurn.locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    expect((await ptcSession.navigationCards()).items).toEqual([])

    await writeFile(gateFile, 'release')
    await expect(runningTurn).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(runningTurn, 'rc-1')
    await assertValidNavigationCardDom(runningTurn, 'rc-custom-1')
    await assertValidNavigationCardDom(runningTurn, 'rc-2')
    await assertCustomCardRendered(runningTurn, 'rc-custom-1', {
      status: 'running',
      name: 'Gamma nested task',
      theme: 'light',
    })
    await expect(runningTurn.getByTestId('navigation-card-rc-custom-1')).toHaveCount(1)
    for (const rejectedId of [
      'rc-bad-cross',
      'rc-bad-undeclared',
      'rc-bad-fallback',
      'rc-bad-actions',
      'rc-bad-schema',
    ]) {
      await expect(runningTurn.getByTestId(`navigation-card-${rejectedId}`)).toHaveCount(0)
    }

    const rcOrder = await runningTurn.evaluate((turnNode) => {
      const first = turnNode.querySelector('[data-testid="navigation-card-rc-1"]')
      const custom = turnNode.querySelector('[data-testid="navigation-card-rc-custom-1"]')
      const second = turnNode.querySelector('[data-testid="navigation-card-rc-2"]')
      return Boolean(
        first &&
          custom &&
          second &&
          first.compareDocumentPosition(custom) & Node.DOCUMENT_POSITION_FOLLOWING &&
          custom.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
      )
    })
    expect(rcOrder).toBe(true)

    const cellResult = await toolResult(ptcSession, 'run_code')
    const serializedCell = JSON.stringify(cellResult)
    expect(serializedCell).toContain('rc-1')
    expect(serializedCell).toContain('rc-custom-1')
    expect(serializedCell).toContain('rc-2')
    expect(serializedCell).not.toContain('navigationCard')
    expect(serializedCell).not.toContain('Open Alpha training')
    expect(serializedCell).not.toContain('Open Gamma custom')
    expect(serializedCell).not.toContain(pageId)

    const projected = await ptcSession.navigationCards()
    expect(projected.items).toHaveLength(3)
    expect(projected.items.map((item) => item.packageId)).toEqual([packageId, packageId, packageId])
    expect(projected.items.map((item) => item.surface.id)).toEqual(['rc-1', 'rc-custom-1', 'rc-2'])
    expect(new Set(projected.items.map((item) => item.turnId)).size).toBe(1)
  })

  await test.step('Click, keyboard (Tab + Enter/Space), reload selection preservation, same-page switch, and return produce zero side effects', async () => {
    const sessionsBefore = (await client.session.list()).items.map(({ sessionId }) => sessionId).sort()
    const uiBefore = await ptcSession.projectUI(undefined, { surface: 'web' })
    const turnsBefore = uiBefore.turns.length
    const toolsBefore = uiBefore.nodes.filter((node) => node.kind === 'tool').length

    const trigger1 = page.getByTestId('navigation-card-trigger-rc-1')
    const triggerCustom = page.getByTestId('navigation-card-trigger-rc-custom-1')
    const trigger2 = page.getByTestId('navigation-card-trigger-rc-2')
    const expectedSelection1 = { kind: 'training', projectId: 'proj-alpha', taskId: 'rc-1' }
    const expectedSelectionCustom = { kind: 'training', projectId: 'proj-gamma', taskId: 'rc-custom-1' }
    const expectedSelection2 = { kind: 'training', projectId: 'proj-beta', taskId: 'rc-2' }

    await trigger1.click()
    await expectSelection(page, expectedSelection1)
    await expect(page).toHaveURL((url) => {
      return (
        url.searchParams.get('session') === ptcSession.id &&
        url.searchParams.get('page') === pageId &&
        url.searchParams.get('pagePackage') === packageId &&
        !url.searchParams.has('kind')
      )
    })

    await page.reload()
    await expectSelection(page, expectedSelection1)
    await expect(page).toHaveURL((url) => {
      return (
        url.searchParams.get('session') === ptcSession.id &&
        url.searchParams.get('page') === pageId &&
        url.searchParams.get('pagePackage') === packageId &&
        !url.searchParams.has('kind')
      )
    })

    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === ptcSession.id && !url.searchParams.has('page'),
    )
    await expect(page.getByTestId('navigation-card-rc-1')).toBeVisible()
    await expect(page.getByTestId('navigation-card-rc-custom-1')).toBeVisible()
    await expect(page.getByTestId('navigation-card-rc-2')).toBeVisible()

    // Tab moves directly from rc-1 -> rc-custom-1 -> rc-2 (custom iframe is inert and skipped from tab order!)
    await trigger1.focus()
    await expect(trigger1).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(triggerCustom).toBeFocused()
    await page.keyboard.press('Enter')
    await expectSelection(page, expectedSelectionCustom)

    await page.goBack()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === ptcSession.id && !url.searchParams.has('page'),
    )

    await triggerCustom.focus()
    await expect(triggerCustom).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(trigger2).toBeFocused()
    await page.keyboard.press('Enter')
    await expectSelection(page, expectedSelection2)

    await page.goBack()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === ptcSession.id && !url.searchParams.has('page'),
    )

    await trigger1.focus()
    await expect(trigger1).toBeFocused()
    await page.keyboard.press('Space')
    await expectSelection(page, expectedSelection1)
    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('navigation-card-rc-1')).toBeVisible()

    await expect(page.getByTestId('approval-card')).toHaveCount(0)
    expect((await client.session.list()).items.map(({ sessionId }) => sessionId).sort()).toEqual(
      sessionsBefore,
    )
    const uiAfter = await ptcSession.projectUI(undefined, { surface: 'web' })
    expect(uiAfter.turns.length).toBe(turnsBefore)
    expect(uiAfter.nodes.filter((node) => node.kind === 'tool').length).toBe(toolsBefore)
  })

  await test.step('Switching sessions isolates custom modules and cards across sessions', async () => {
    await page.goto(ordinarySessionUrl)
    await expect(page.getByTestId('conversation-turn')).toHaveCount(1)
    await expect(page.locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="ui-custom-frame-summary"]')).toHaveCount(0)

    await page.goto(ptcSessionUrl)
    await assertCustomCardRendered(page, 'rc-custom-1', {
      status: 'running',
      name: 'Gamma nested task',
      theme: 'light',
    })
    await expect(page.getByTestId('navigation-card-direct-custom-1')).toHaveCount(0)

    await page.goto(mainSessionUrl)
    await assertCustomCardRendered(page, 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'light',
    })
    await assertCustomCardRendered(page, 'job42-custom-finished', {
      status: 'completed',
      name: 'Job 42 final checkpoint',
      theme: 'light',
    })
    await expect(page.getByTestId('navigation-card-rc-custom-1')).toHaveCount(0)
  })

  await test.step('60-second idle window records zero app HTTP requests and zero polling WebSocket frames', async () => {
    await client.session.rename(mainSession.id, 'Navigation cards main session')
    await page.goto(mainSessionUrl)
    await expect(page.getByTestId('navigation-card-direct-1')).toBeVisible()
    await assertCustomCardRendered(page, 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'light',
    })
    await expect(page.getByTestId('navigation-card-job42-started')).toBeVisible()
    await expect(page.getByTestId('navigation-card-job42-finished')).toBeVisible()
    await assertCustomCardRendered(page, 'job42-custom-finished', {
      status: 'completed',
      name: 'Job 42 final checkpoint',
      theme: 'light',
    })
    await settled(page)
    await page.waitForTimeout(2_000)

    idleHttpRequests.length = 0
    idleWsFrames.length = 0
    recordingIdle = true
    try {
      await page.waitForTimeout(60_000)
    } finally {
      recordingIdle = false
    }

    const runtimeOrigin = new URL(runtime.url).origin
    const isShellHotReloadHint = (request: { method: string; url: string }) => {
      if (request.method !== 'GET') return false
      try {
        const parsed = new URL(request.url)
        return parsed.origin === runtimeOrigin && parsed.pathname === '/plugins/changes'
      } catch {
        return false
      }
    }
    const shellHotReloadHttpRequests = idleHttpRequests.filter(isShellHotReloadHint)
    const unexpectedHttpRequests = idleHttpRequests.filter((request) => !isShellHotReloadHint(request))
    const navCardWsFrames = idleWsFrames.filter(
      (frame) => frame.method === '_agnes/v1/session.navigationCards',
    )
    await info.attach('idle-60s-traffic.json', {
      body: JSON.stringify(
        {
          totalHttpCount: idleHttpRequests.length,
          shellHotReloadHttpCount: shellHotReloadHttpRequests.length,
          unexpectedHttpCount: unexpectedHttpRequests.length,
          wsFrameCount: idleWsFrames.length,
          navCardWsFrameCount: navCardWsFrames.length,
          unexpectedHttpRequests,
          idleWsFrames,
        },
        null,
        2,
      ),
      contentType: 'application/json',
    })
    expect(unexpectedHttpRequests, 'Expected 0 non-hot-reload HTTP requests during 60s idle window').toEqual(
      [],
    )
    expect(
      navCardWsFrames,
      'Expected 0 _agnes/v1/session.navigationCards WS frames during 60s idle window',
    ).toEqual([])
    expect(idleWsFrames, 'Expected 0 outbound WS polling frames during 60s idle window').toEqual([])
  })

  await test.step('Reload, daemon restart persistence, and ordinary session non-regression', async () => {
    await page.reload()
    await assertCustomCardRendered(page, 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'light',
    })
    await assertCustomCardRendered(page, 'job42-custom-finished', {
      status: 'completed',
      name: 'Job 42 final checkpoint',
      theme: 'light',
    })

    await page.goto('about:blank')
    await runtime.restart()
    client = await runtime.connect('local', false)

    await page.goto(mainSessionUrl)
    const mainTurns = page.getByTestId('conversation-turn')
    await expect(mainTurns).toHaveCount(7)
    await expect(mainTurns.nth(0).getByTestId('navigation-card-direct-1')).toBeVisible()
    await assertCustomCardRendered(mainTurns.nth(1), 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'light',
    })
    await expect(mainTurns.nth(2).getByTestId('navigation-card-wake-downgrade-ok')).toBeVisible()
    await expect(mainTurns.nth(3).getByTestId('navigation-card-job42-started')).toBeVisible()
    await expect(mainTurns.nth(4).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    await expect(mainTurns.nth(5).getByTestId('navigation-card-job42-finished')).toBeVisible()
    await assertCustomCardRendered(mainTurns.nth(6), 'job42-custom-finished', {
      status: 'completed',
      name: 'Job 42 final checkpoint',
      theme: 'light',
    })
    await mainTurns.nth(6).getByTestId('navigation-card-trigger-job42-custom-finished').click()
    await expectSelection(page, {
      kind: 'training',
      projectId: 'proj-wake',
      taskId: 'job-42',
      phase: 'custom-finished',
    })

    await page.goto(probeSessionUrl)
    const probeTurns = page.getByTestId('conversation-turn')
    await expect(probeTurns).toHaveCount(3)
    await expect(
      probeTurns
        .nth(1)
        .getByTestId('navigation-card-direct-custom-crash')
        .getByTestId('ui-custom-fallback-summary'),
    ).toContainText(customComponentFallback)
    await expect(probeTurns.nth(2).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)

    await page.goto(ptcSessionUrl)
    await expect(page.getByTestId('navigation-card-rc-1')).toBeVisible()
    await assertCustomCardRendered(page, 'rc-custom-1', {
      status: 'running',
      name: 'Gamma nested task',
      theme: 'light',
    })
    await expect(page.getByTestId('navigation-card-rc-2')).toBeVisible()

    await page.goto(`${runtime.url}/?session=${encodeURIComponent(customHandoffSessionId)}`)
    await assertCustomCardRendered(page, 'handoff-handoff-custom-99-started', {
      status: 'started',
      name: 'Handoff task handoff-custom-99',
      theme: 'light',
    })

    await page.goto(ordinarySessionUrl)
    await expect(page.getByTestId('conversation-turn')).toHaveCount(1)
    await expect(page.locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
  })

  await test.step('Revoking additive UI degrades native and custom historical cards to disabled read-only snapshots', async () => {
    await revokeAdditiveUi(page)
    await expect(page.getByTestId(`home-entry-${pageId}`)).toHaveCount(0)

    await page.goto(mainSessionUrl)
    const card = page.getByTestId('navigation-card-direct-1')
    const trigger = card.getByTestId('navigation-card-trigger-direct-1')
    await expect(card).toBeVisible()
    await expect(card).toHaveAttribute('data-disabled', 'true')
    await expect(card).toContainText('Direct training job')
    await expect(card).toContainText('queued')
    await expect(card).toContainText('proj-direct')
    await expect(card).toContainText('direct-1')
    await expect(card).toContainText(unavailableCopy)
    await expect(trigger).toBeDisabled()

    await trigger.click({ force: true })
    await expect(page.getByTestId('studio-workbench-page')).toHaveCount(0)
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === mainSession.id && !url.searchParams.has('page'),
    )

    // Historical custom navigation card keeps its rendered iframe content visible while disabling navigation
    const customCard = page.getByTestId('navigation-card-direct-custom-1')
    const customTrigger = customCard.getByTestId('navigation-card-trigger-direct-custom-1')
    await assertCustomCardRendered(page, 'direct-custom-1', {
      status: 'running',
      name: 'Custom GPU training job',
      theme: 'light',
    })
    await expect(customCard).toHaveAttribute('data-disabled', 'true')
    await expect(customCard).toContainText(unavailableCopy)
    await expect(customTrigger).toBeDisabled()

    await customTrigger.click({ force: true })
    await expect(page.getByTestId('studio-workbench-page')).toHaveCount(0)
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === mainSession.id && !url.searchParams.has('page'),
    )
  })
})
