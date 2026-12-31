import { expect, test } from './fixtures.js'
import { screen, settled } from './quality.js'
import { install, pluginFilesReady } from './sdk.js'
import { chooseWorkspace, fresh, preferences, send, turn, workbenchTab } from './ui.js'

// Entire scenario uses the offline demo adapter and an AbortSignal-driven synthetic tool.
test('human controls queue, interrupt, persist pause and stop/continue a child', async ({
  page,
  runtime,
}, info) => {
  test.setTimeout(120_000)
  await preferences(page)
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime)
  const installer = await runtime.connect()
  await install(installer, 'tools/e2e-web/fixtures/cancel-tool')
  await pluginFilesReady(installer)
  await fresh(page)
  const original = await send(page, 'call e2e_wait_for_cancel {}')
  await expect(original.getByTestId('tool-detail-toggle')).toBeVisible()
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  await composer.fill('queued direction')
  await composer.press('Shift+Enter')
  await expect(composer).toHaveValue('queued direction\n')
  await composer.press('Backspace')
  await composer.press('Enter')
  const queued = page.getByTestId('queued-steer').first()
  await expect(queued).toContainText('queued direction')
  await queued.getByTestId('queued-steer-edit').click()
  await queued.getByTestId('queued-steer-editor').fill('withdraw this edited direction')
  await queued.getByTestId('queued-steer-edit').click()
  await expect(queued).toContainText('withdraw this edited direction')
  await queued.getByTestId('queued-steer-withdraw').click()
  await expect(page.getByTestId('queued-steer')).toHaveCount(0)

  await composer.fill('call e2e_wait_for_cancel {}')
  await composer.press('Enter')
  const beforeInterrupt = await page.getByTestId('conversation-turn').count()
  // Interrupting with a queued message is in the line's "more" menu.
  await page.getByTestId('queued-steer-more').first().click()
  await page.getByTestId('queued-steer-interrupt').click()
  await expect(original).toHaveAttribute('data-status', 'cancelled')
  await expect(page.getByTestId('conversation-turn')).toHaveCount(beforeInterrupt + 1)
  const interruptedTurn = page.getByTestId('conversation-turn').last()
  await expect(interruptedTurn.getByTestId('tool-detail-toggle')).toBeVisible()
  const client = await runtime.connect()
  const id = new URL(page.url()).searchParams.get('session')!
  const session = await client.session.load(id, { cwd: runtime.workspace })
  await session.attach()
  const pauseResume = page.getByTestId('composer-pause-resume')
  await pauseResume.click()
  await expect.poll(async () => (await session.controls()).paused).toBe(true)
  // The daemon applies the pause before this page reads its acknowledgement. Reloading before then
  // leaves the command in the page's journal as unresolved, and that blocks the next send until the
  // user checks it. The button turns into an enabled resume only after the page settles the command.
  await expect(pauseResume).toHaveAttribute('aria-pressed', 'true')
  await expect(pauseResume).toBeEnabled()
  await page.reload()
  await expect(page.getByTestId('composer-paused')).toBeVisible()
  await pauseResume.click()
  await expect.poll(async () => (await session.controls()).paused).toBe(false)
  // Likewise, guidance sent while the resume command is still unresolved in the page is refused.
  await expect(pauseResume).toHaveAttribute('aria-pressed', 'false')
  await expect(pauseResume).toBeEnabled()
  // Stop returns queued guidance to the draft (a queued follow-up stays queued), so this is sent as guidance.
  await composer.fill('return this to my draft')
  await composer.press('ControlOrMeta+Enter')
  await expect(page.getByTestId('queued-steer')).toContainText('return this to my draft')
  await page.getByTestId('composer-cancel').click()
  await expect(composer).toHaveValue('return this to my draft')
  await page.reload()
  await expect(composer).toHaveValue('return this to my draft')
  await expect(page.getByTestId('conversation-turn')).toHaveCount(beforeInterrupt + 1)
  await expect(original).toHaveAttribute('data-status', 'cancelled')
  await turn(page, 'Recovered after human cancellation')

  await turn(page, 'call tool_describe {"name":"subagent_spawn"}')
  await turn(page, 'call subagent_spawn {"task":"call e2e_wait_for_cancel {}","isolation":"shared"}')
  const tree = page.getByTestId('child-control-tree')
  await tree.locator('summary, .agh-disclosure-summary').click()
  const child = tree.getByTestId('child-control-row').first()
  await expect(child.getByTestId('child-stop')).toBeEnabled()
  await expect(child.getByTestId('child-control-metrics')).toBeVisible()
  const sessionUrl = page.url()
  await child.getByTestId('child-open').click()
  const report = page.getByRole('region', { name: 'Subagent messages', exact: true })
  await expect(report).toBeVisible()
  const childTab = page
    .getByRole('toolbar', { name: 'Attached terminal tabs' })
    .getByRole('button', { name: /^Agent job · Read-only call e2e_wait_for_cancel/ })
  await expect(childTab).toHaveAttribute('aria-pressed', 'true')
  expect(page.url()).toBe(sessionUrl)
  await page.screenshot({ path: info.outputPath('subagent-tray-and-report.png'), animations: 'disabled' })
  await page.getByTestId('workbench-right-toggle').click()
  await child.getByTestId('child-stop').click()
  await child.getByTestId('child-steer-toggle').click()
  await expect(child.getByTestId('child-continue-message')).toBeEnabled()
  await child.getByTestId('child-continue-message').fill('Finish with a synthetic answer')
  await child.getByTestId('child-continue').click()
  await expect.poll(async () => (await session.controls()).children?.[0]?.status).toBe('idle')
  await child.getByTestId('child-open').click()
  const job = (await session.jobsRead(`child:${await child.getAttribute('data-child-id')}`)).job
  expect(job).toMatchObject({ kind: 'child', status: 'completed' })
  expect(job?.stdout).toContain('Calling e2e_wait_for_cancel with example arguments.')
  await expect(report.locator('.workbench-child-report-body')).toHaveText(job?.stdout?.trim() ?? '')
  await expect(report.locator('.xterm')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('subagent-idle-report.png'), animations: 'disabled' })
  await page.getByTestId('workbench-right-toggle').click()
  await page.setViewportSize({ width: 390, height: 844 })
  const runtimeNotice = page.getByRole('button', { name: 'Dismiss runtime notice' })
  if (await runtimeNotice.isVisible()) await runtimeNotice.click()
  await expect(child.getByTestId('child-open')).toBeVisible()
  await expect(child.getByTestId('child-pause')).toBeVisible()
  const layout = await child.evaluate((row) => {
    const title = row.querySelector('.composer-child-title')
    const head = row.querySelector('.composer-child-head')
    return {
      titleWidth: title?.getBoundingClientRect().width ?? 0,
      overflow: (head?.scrollWidth ?? 0) - (head?.clientWidth ?? 0),
    }
  })
  expect(layout.titleWidth).toBeGreaterThan(0)
  expect(layout.overflow).toBe(0)
  await info.attach('subagent-layout-390.json', {
    body: JSON.stringify(layout),
    contentType: 'application/json',
  })
  await child.getByTestId('child-pause').click()
  await expect(child).toHaveAttribute('data-status', 'paused')
  await child.getByTestId('child-resume').click()
  await expect(child).toHaveAttribute('data-status', 'idle')
  await child.getByTestId('child-close').click()
  await expect(child).toHaveAttribute('data-status', 'completed')
  await expect(child.getByTestId('child-recap')).toBeEnabled()
  const facts = (await session.controls({ afterSeq: 0 })).facts ?? []
  for (const action of [
    'interrupt',
    'resume',
    'child-stop',
    'child-continue',
    'child-pause',
    'child-resume',
    'child-close',
  ])
    expect(facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action,
          outcome: 'applied',
          actor: expect.any(Object),
          ts: expect.any(String),
        }),
      ]),
    )
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.locator('#view-trace').click()
  // Control facts now participate in the unified trace rows, with localized action names.
  const evidence = page.locator('.trace-row').filter({ has: page.locator('.kind-control') })
  await expect(evidence.filter({ hasText: 'Stop child' }).last()).toBeVisible()
})

test('side questions use a temporary card, outside the conversation and saved drafts', async ({
  page,
  runtime,
}) => {
  test.setTimeout(120_000)
  await preferences(page)
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime)
  await fresh(page)
  await turn(page, 'A normal question')
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  const card = page.locator('[data-agnes-side-question]')
  await composer.fill('/bt')
  await page.locator('.slash-option').filter({ hasText: '/btw' }).click()
  await expect(composer).toHaveValue('/btw ')
  await composer.press('Enter')
  await expect(card.getByRole('alert')).toBeVisible()
  await composer.fill('/btw Private side detail')
  await expect(page.locator('#send')).toBeEnabled()
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('Private side detail')
  await composer.press('Enter')
  await expect(card.locator('.composer-side-text')).not.toBeEmpty()
  await expect(card).toContainText('Private side detail')
  await expect(composer).toHaveValue('')
  await expect(page.getByTestId('conversation-turn')).toHaveCount(1)
  await card.getByRole('button', { name: 'Close side answer' }).click()
  await expect(card).toHaveCount(0)
  await composer.pressSequentially('/btw Second private detail')
  await page.locator('#send').click()
  await expect(card.locator('.composer-side-text')).not.toBeEmpty()
  await expect(composer).toHaveValue('')
  await composer.fill('/btw Unsent private detail')
  await fresh(page)
  await expect(card).toHaveCount(0)
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('private detail')
})

test('the guidance shortcut asks a side question while a tool is running, without queuing or steering', async ({
  page,
  runtime,
}) => {
  test.setTimeout(120_000)
  await preferences(page)
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime)
  const installer = await runtime.connect()
  await install(installer, 'tools/e2e-web/fixtures/cancel-tool')
  await pluginFilesReady(installer)
  await fresh(page)
  const original = await send(page, 'call e2e_wait_for_cancel {}')
  await expect(original.getByTestId('tool-detail-toggle')).toBeVisible()
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  await composer.fill('/btw What is running?')
  await expect(page.locator('#send')).toBeEnabled()
  await composer.press('Control+Enter')
  await expect(page.locator('.composer-side-text')).not.toBeEmpty()
  await expect(page.getByTestId('queued-steer')).toHaveCount(0)
  await expect(page.getByTestId('conversation-turn')).toHaveCount(1)
  await expect(original).not.toContainText('What is running?')
  await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'true')
  await page.getByTestId('composer-cancel').click()
  await expect(original).toHaveAttribute('data-status', 'cancelled')
})

test('send and stop stay reachable in a 1024px window beside the side dock', async ({
  page,
  runtime,
}, info) => {
  test.setTimeout(180_000)
  await page.setViewportSize({ width: 1024, height: 768 })
  await preferences(page)
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime)
  const installer = await runtime.connect()
  await install(installer, 'tools/e2e-web/fixtures/cancel-tool')
  await pluginFilesReady(installer)
  await fresh(page)
  await turn(page, 'Start a session for the narrow window')
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  const dock = page.locator('#workbench-right')
  const turns = page.getByTestId('conversation-turn')
  let count = 1
  for (const layout of ['closed', 'open', 'expanded']) {
    if (layout === 'open') await workbenchTab(page, 'files')
    if (layout === 'expanded') await dock.getByRole('button', { name: 'Expand', exact: true }).click()
    await expect(dock).toBeVisible({ visible: layout !== 'closed' })
    await settled(page)
    await composer.fill(`Sent with the dock ${layout}`)
    await screen(page, info, `composer-1024-dock-${layout}`)
    // The pointer has to reach both buttons; pressing Enter would hide a covered one.
    await page.locator('#send').click()
    await expect(turns).toHaveCount(++count)
    await expect(turns.last()).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
    const running = await send(page, 'call e2e_wait_for_cancel {}')
    count++
    await expect(running).toHaveAttribute('data-status', 'running')
    await page.getByTestId('composer-cancel').click()
    await expect(running).toHaveAttribute('data-status', 'cancelled')
  }
})
