import { randomUUID } from 'node:crypto'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { JsonValue } from '@agnes/protocol'
import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures.js'
import { settled } from './quality.js'
import { install, prompt, toolResult } from './sdk.js'
import { buildStudioPluginArchive, STUDIO_NAV_FIXTURE } from './session-navigation-cards-fixture.js'
import { homePage, openWorkspace, preferences, send, turn } from './ui.js'

const profile = 'local-dev'
const desktop = { width: 1280, height: 900 }
const { packageId, pageId, rowOwner, unavailableCopy } = STUDIO_NAV_FIXTURE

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

test('session navigation cards cover tools, run_code, wakes, handoffs, persistence, revocation, and 60s zero-polling', async ({
  page,
  runtime,
}, info) => {
  test.setTimeout(240_000)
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
      } catch {
        // Keep raw payload even for non-JSON frames.
      }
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

  await test.step('Verify live profile runtime exposes init.wakes.supportsNavigationCard === true', async () => {
    await expect
      .poll(async () => {
        const res = await client.extensions.callScoped({
          extension: rowOwner,
          service: 'studio.info',
          input: {},
        })
        return 'output' in res ? res.output : undefined
      })
      .toEqual({ supportsNavigationCard: true })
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

  await test.step('Direct tool call renders completed-turn card in turn tail with valid HTML5 DOM', async () => {
    await preferences(page)
    await page.goto(mainSessionUrl)
    await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'false')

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
  })

  let boundBindingId = ''
  let handoffSessionId = ''
  await test.step('Bound wakes (started + progress without card + finished) and workbench handoff preserve separate turn snapshots', async () => {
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
    }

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
    const turns = page.getByTestId('conversation-turn')
    await expect(turns).toHaveCount(2, { timeout: 25_000 })
    await expect(turns.nth(1)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(turns.nth(1), 'job42-started')

    await enqueueWake({
      bindingId: boundBindingId,
      idempotencyKey: 'wake-job42-progress',
      summary: 'Job 42 intermediate checkpoint 50%',
      withCard: false,
    })
    await expect(turns).toHaveCount(3, { timeout: 25_000 })
    await expect(turns.nth(2)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await expect(turns.nth(2).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)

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
    await expect(turns).toHaveCount(4, { timeout: 25_000 })
    await expect(turns.nth(3)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(turns.nth(3), 'job42-finished')

    // Started and finished snapshots persist on their respective turns without overwriting each other.
    await expect(turns.nth(1).getByTestId('navigation-card-job42-started')).toBeVisible()
    await expect(turns.nth(2).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    await expect(turns.nth(3).getByTestId('navigation-card-job42-finished')).toBeVisible()

    // Verify the workbench handoff session received its initial attributed wake navigation card.
    const handoffUrl = `${runtime.url}/?session=${encodeURIComponent(handoffSessionId)}`
    await page.goto(handoffUrl)
    const handoffTurns = page.getByTestId('conversation-turn')
    await expect(handoffTurns.first()).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(handoffTurns.first(), 'handoff-handoff-88-started')
    await handoffTurns.first().getByTestId('navigation-card-trigger-handoff-handoff-88-started').click()
    await expectSelection(page, { kind: 'training', projectId: 'proj-handoff', taskId: 'handoff-88' })
  })

  await test.step('run_code multi-card turn withholds cards until reply completion, avoids leaking details, and attributes to plugin package', async () => {
    const startedFile = join(runtime.workspace, 'rc-cards-emitted.marker')
    const gateFile = join(runtime.workspace, 'rc-gate-release.marker')
    await page.goto(ptcSessionUrl)
    await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'false')

    const program = [
      `const first = await tools.studio_start_task({ taskId: 'rc-1', projectId: 'proj-alpha', title: 'Alpha training', status: 'running', surfaceId: 'rc-1', label: 'Open Alpha training' });`,
      `const second = await tools.studio_start_task({ taskId: 'rc-2', projectId: 'proj-beta', title: 'Beta training', status: 'completed', surfaceId: 'rc-2', label: 'Open Beta training' });`,
      `await tools.studio_wait_gate({ startedFile: ${JSON.stringify(startedFile)}, gateFile: ${JSON.stringify(gateFile)} });`,
      `console.log(JSON.stringify({ first, second }));`,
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

    // Both tool calls have already committed x/core/turn-navigation-card, yet the turn is still running.
    await expect(runningTurn).toHaveAttribute('data-status', 'running')
    await expect(runningTurn.locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    expect((await ptcSession.navigationCards()).items).toEqual([])

    await writeFile(gateFile, 'release')
    await expect(runningTurn).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await assertValidNavigationCardDom(runningTurn, 'rc-1')
    await assertValidNavigationCardDom(runningTurn, 'rc-2')

    const rcOrder = await runningTurn.evaluate((turnNode) => {
      const first = turnNode.querySelector('[data-testid="navigation-card-rc-1"]')
      const second = turnNode.querySelector('[data-testid="navigation-card-rc-2"]')
      return Boolean(
        first && second && first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
      )
    })
    expect(rcOrder).toBe(true)

    const cellResult = await toolResult(ptcSession, 'run_code')
    const serializedCell = JSON.stringify(cellResult)
    expect(serializedCell).toContain('rc-1')
    expect(serializedCell).toContain('rc-2')
    expect(serializedCell).not.toContain('navigationCard')
    expect(serializedCell).not.toContain('Open Alpha training')
    expect(serializedCell).not.toContain(pageId)

    const projected = await ptcSession.navigationCards()
    expect(projected.items).toHaveLength(2)
    expect(projected.items.map((item) => item.packageId)).toEqual([packageId, packageId])
    expect(projected.items.map((item) => item.surface.id)).toEqual(['rc-1', 'rc-2'])
    expect(new Set(projected.items.map((item) => item.turnId)).size).toBe(1)
  })

  await test.step('Click, keyboard (Tab + Enter/Space), reload selection preservation, same-page switch, and return produce zero side effects', async () => {
    const sessionsBefore = (await client.session.list()).items.map(({ sessionId }) => sessionId).sort()
    const uiBefore = await ptcSession.projectUI(undefined, { surface: 'web' })
    const turnsBefore = uiBefore.turns.length
    const toolsBefore = uiBefore.nodes.filter((node) => node.kind === 'tool').length

    const trigger1 = page.getByTestId('navigation-card-trigger-rc-1')
    const trigger2 = page.getByTestId('navigation-card-trigger-rc-2')
    const expectedSelection1 = { kind: 'training', projectId: 'proj-alpha', taskId: 'rc-1' }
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

    // Reloading while on the plugin page preserves selection through history.state without leaking kind= into URL.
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

    // Close button returns to the original session conversation.
    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === ptcSession.id && !url.searchParams.has('page'),
    )
    await expect(page.getByTestId('navigation-card-rc-1')).toBeVisible()
    await expect(page.getByTestId('navigation-card-rc-2')).toBeVisible()

    // Keyboard Tab moves from card 1 trigger to card 2 trigger; Enter activates card 2.
    await trigger1.focus()
    await expect(trigger1).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(trigger2).toBeFocused()
    await page.keyboard.press('Enter')
    await expectSelection(page, expectedSelection2)
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('session') === ptcSession.id &&
        url.searchParams.get('page') === pageId &&
        url.searchParams.get('pagePackage') === packageId &&
        !url.searchParams.has('kind'),
    )

    // Browser back returns to the original session conversation.
    await page.goBack()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('session') === ptcSession.id && !url.searchParams.has('page'),
    )

    // Space activates card 1 (same-page switch back from card 2's selection to card 1's selection).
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

  await test.step('60-second idle window records zero app HTTP requests and zero polling WebSocket frames', async () => {
    // Give the demo-model session a persisted title so the shell's bounded untitled-session
    // titleRefresh poller is not active during the idle window.
    await client.session.rename(mainSession.id, 'Navigation cards main session')
    await page.goto(mainSessionUrl)
    await expect(page.getByTestId('navigation-card-direct-1')).toBeVisible()
    await expect(page.getByTestId('navigation-card-job42-started')).toBeVisible()
    await expect(page.getByTestId('navigation-card-job42-finished')).toBeVisible()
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
    await page.goto('about:blank')
    await runtime.restart()
    client = await runtime.connect('local', false)

    await page.goto(mainSessionUrl)
    const mainTurns = page.getByTestId('conversation-turn')
    await expect(mainTurns).toHaveCount(4)
    await expect(mainTurns.nth(0).getByTestId('navigation-card-direct-1')).toBeVisible()
    await expect(mainTurns.nth(1).getByTestId('navigation-card-job42-started')).toBeVisible()
    await expect(mainTurns.nth(2).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    await expect(mainTurns.nth(3).getByTestId('navigation-card-job42-finished')).toBeVisible()
    await mainTurns.nth(3).getByTestId('navigation-card-trigger-job42-finished').click()
    await expectSelection(page, {
      kind: 'training',
      projectId: 'proj-wake',
      taskId: 'job-42',
      phase: 'finished',
    })

    await page.goto(ptcSessionUrl)
    await expect(page.getByTestId('navigation-card-rc-1')).toBeVisible()
    await expect(page.getByTestId('navigation-card-rc-2')).toBeVisible()

    await page.goto(ordinarySessionUrl)
    await expect(page.getByTestId('conversation-turn')).toHaveCount(1)
    await expect(page.locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
  })

  await test.step('Revoking additive UI degrades historical cards to disabled read-only snapshots', async () => {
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
  })
})
