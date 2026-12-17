import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { JsonValue } from '@agnes/protocol'
import { expect, test } from './fixtures.js'
import { settled } from './quality.js'
import { install, prompt, toolResult } from './sdk.js'
import { buildStudioPluginArchive, STUDIO_NAV_FIXTURE } from './session-navigation-cards-fixture.js'
import {
  approveAdditiveUi,
  assertCustomCardHitTargets,
  assertCustomCardRendered,
  assertCustomCardThemeToggle,
  assertHandoffSessionCard,
  assertNoSideEffects,
  assertRevokedNavigationCard,
  assertValidNavigationCardDom,
  assertZeroIdlePolling,
  captureSideEffectBaseline,
  createIdleTrafficRecorder,
  enqueueStudioWake,
  expectSelection,
  expectSessionUrl,
  revokeAdditiveUi,
  startStudioHandoff,
} from './session-navigation-cards-helpers.js'
import { openWorkspace, preferences, send, turn } from './ui.js'

const profile = 'local-dev'
const desktop = { width: 1280, height: 900 }
const { customComponentFallback, packageId, pageId, rowOwner, unavailableCopy } = STUDIO_NAV_FIXTURE

// Playwright's SW-block init script reads navigator.serviceWorker in opaque sandbox frames.
test.use({ serviceWorkers: 'allow' })

test('session navigation cards cover dual-module custom cards, themes, tools, run_code, wakes, handoffs, security, persistence, revocation, and 60s zero-polling', async ({
  page,
  runtime,
}, info) => {
  test.setTimeout(300_000)
  await page.setViewportSize(desktop)
  const idleRecorder = createIdleTrafficRecorder(page)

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
  await approveAdditiveUi(page, packageId)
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
    await assertCustomCardThemeToggle(
      page,
      customTurn,
      'direct-custom-1',
      { status: 'running', name: 'Custom GPU training job' },
      info,
    )

    const baseline = await captureSideEffectBaseline(client, mainSession)
    await assertCustomCardHitTargets(
      page,
      customTurn.getByTestId('navigation-card-direct-custom-1'),
      'direct-custom-1',
      {
        sessionId: mainSession.id,
        pageId,
        packageId,
        expectedSelection: { kind: 'training', projectId: 'proj-custom', taskId: 'custom-1' },
      },
    )
    await assertNoSideEffects(page, client, mainSession, baseline)
  })

  await test.step('Custom renderer action-forging, error fallback, and direct invalid cross-package rejection stay fail-closed', async () => {
    await page.goto(probeSessionUrl)
    await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'false')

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

    handoffSessionId = await startStudioHandoff(page, 'studio-start-handoff')
    customHandoffSessionId = await startStudioHandoff(page, 'studio-start-custom-handoff', handoffSessionId)

    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expectSessionUrl(page, mainSession.id)

    const enqueueWake = (input: Record<string, JsonValue>) => enqueueStudioWake(client, rowOwner, input)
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

    await enqueueWake({
      bindingId: boundBindingId,
      idempotencyKey: 'wake-job42-progress',
      summary: 'Job 42 intermediate checkpoint 50%',
      withCard: false,
    })
    await expect(turns).toHaveCount(5, { timeout: 25_000 })
    await expect(turns.nth(4)).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    await expect(turns.nth(4).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)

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

    await enqueueWake(customWakeInput)
    await page.waitForTimeout(500)
    await expect(turns).toHaveCount(7)
    await expect(page.getByTestId('navigation-card-job42-custom-finished')).toHaveCount(1)

    await expect(turns.nth(3).getByTestId('navigation-card-job42-started')).toBeVisible()
    await expect(turns.nth(4).locator('[data-testid^="navigation-card-"]')).toHaveCount(0)
    await expect(turns.nth(5).getByTestId('navigation-card-job42-finished')).toBeVisible()
    await expect(turns.nth(6).getByTestId('navigation-card-job42-custom-finished')).toBeVisible()

    await assertHandoffSessionCard(page, runtime.url, handoffSessionId, 'handoff-handoff-88-started', {
      kind: 'training',
      projectId: 'proj-handoff',
      taskId: 'handoff-88',
    })
    await assertHandoffSessionCard(
      page,
      runtime.url,
      customHandoffSessionId,
      'handoff-handoff-custom-99-started',
      { kind: 'training', projectId: 'proj-handoff', taskId: 'handoff-custom-99' },
      { status: 'started', name: 'Handoff task handoff-custom-99', theme: 'light' },
    )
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
    const baseline = await captureSideEffectBaseline(client, ptcSession)
    const trigger1 = page.getByTestId('navigation-card-trigger-rc-1')
    const triggerCustom = page.getByTestId('navigation-card-trigger-rc-custom-1')
    const trigger2 = page.getByTestId('navigation-card-trigger-rc-2')
    const expectedSelection1 = { kind: 'training', projectId: 'proj-alpha', taskId: 'rc-1' }
    const expectedSelectionCustom = { kind: 'training', projectId: 'proj-gamma', taskId: 'rc-custom-1' }
    const expectedSelection2 = { kind: 'training', projectId: 'proj-beta', taskId: 'rc-2' }

    await trigger1.click()
    await expectSelection(page, expectedSelection1)
    await expectSessionUrl(page, ptcSession.id, { pageId, packageId, forbidKind: true })

    await page.reload()
    await expectSelection(page, expectedSelection1)
    await expectSessionUrl(page, ptcSession.id, { pageId, packageId, forbidKind: true })

    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expectSessionUrl(page, ptcSession.id)
    await expect(page.getByTestId('navigation-card-rc-1')).toBeVisible()
    await expect(page.getByTestId('navigation-card-rc-custom-1')).toBeVisible()
    await expect(page.getByTestId('navigation-card-rc-2')).toBeVisible()

    await trigger1.focus()
    await expect(trigger1).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(triggerCustom).toBeFocused()
    await page.keyboard.press('Enter')
    await expectSelection(page, expectedSelectionCustom)

    await page.goBack()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expectSessionUrl(page, ptcSession.id)

    await triggerCustom.focus()
    await expect(triggerCustom).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(trigger2).toBeFocused()
    await page.keyboard.press('Enter')
    await expectSelection(page, expectedSelection2)

    await page.goBack()
    await expect(page.getByTestId('studio-workbench-page')).toBeHidden()
    await expectSessionUrl(page, ptcSession.id)

    await trigger1.focus()
    await expect(trigger1).toBeFocused()
    await page.keyboard.press('Space')
    await expectSelection(page, expectedSelection1)
    await page.getByTestId('studio-close').click()
    await expect(page.getByTestId('navigation-card-rc-1')).toBeVisible()

    await assertNoSideEffects(page, client, ptcSession, baseline)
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
    await assertZeroIdlePolling(page, idleRecorder, runtime.url, info)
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
    await revokeAdditiveUi(page, packageId)
    await expect(page.getByTestId(`home-entry-${pageId}`)).toHaveCount(0)

    await page.goto(mainSessionUrl)
    await assertRevokedNavigationCard(page, {
      surfaceId: 'direct-1',
      sessionId: mainSession.id,
      unavailableCopy,
      expectedTexts: ['Direct training job', 'queued', 'proj-direct', 'direct-1'],
    })
    await assertRevokedNavigationCard(page, {
      surfaceId: 'direct-custom-1',
      sessionId: mainSession.id,
      unavailableCopy,
      customExpected: { status: 'running', name: 'Custom GPU training job', theme: 'light' },
    })
  })
})
