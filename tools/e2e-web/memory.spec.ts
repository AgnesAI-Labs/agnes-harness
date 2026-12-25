import { realpath } from 'node:fs/promises'
import { expect, test } from './fixtures.js'
import { accessible, screen, translated } from './quality.js'
import {
  advanced,
  chooseWorkspace,
  closeSettings,
  fresh,
  preferences,
  section,
  selectValue,
  settings,
} from './ui.js'

for (const locale of ['en', 'zh-CN'])
  for (const theme of ['light', 'dark'])
    test(`approved file memory across sessions ${locale}/${theme}`, async ({
      page,
      runtime,
      expectedBrowserErrors,
    }, info) => {
      test.setTimeout(120_000)
      const cwd = await realpath(runtime.workspace)
      await preferences(page, locale, theme)
      await page.goto(runtime.url)
      await chooseWorkspace(page, runtime, locale)
      await settings(page, locale)
      await advanced(page)
      await section(page, 'memory')
      await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
      const memorySection = page.getByTestId('personalization-memory')
      const memoryDialog = page.getByRole('dialog').filter({ has: memorySection })
      // Memory is a page of General; with a single page the group shows no tab title, only the current rail entry.
      const currentGroup = memoryDialog.locator('.settings-nav-item[aria-current="page"]')
      await expect(currentGroup).toHaveAttribute('data-settings-group', 'general')
      await expect(currentGroup).toContainText(locale === 'en' ? 'General' : '通用')
      await expect(memorySection.getByTestId('settings-refresh')).toHaveCount(0)
      await selectValue(page, 'memory-workspace', cwd)
      await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
      await expect(page.getByTestId('memory-mode-off')).toBeChecked()
      await page.getByTestId('memory-mode-auto').click()
      await expect(page.getByTestId('memory-mode-auto')).toBeChecked()
      // Settings saves confirm inline beside the saved control rather than as a toast.
      const savedNotice = page.getByTestId('settings-saved-feedback').filter({
        hasText: locale === 'en' ? 'Settings saved.' : '设置已保存。',
      })
      await expect(savedNotice).toBeVisible()
      const client = await runtime.connect()
      await expect
        .poll(async () => (await client.request('_agnes/v1/admin.memory', { cwd })).inspection?.settings.mode)
        .toBe('auto')
      const state = await client.request('_agnes/v1/admin.memory', { cwd })
      const root = state.inspection!.root
      await expect(savedNotice).toBeHidden()
      await translated(page)
      await accessible(page, info, 'memory-settings')
      // Choosing the workspace and mode scrolls General only as far as each control needs, which
      // varies with when its rows load. Frame the reviewed view: General scrolled to its end.
      await memorySection.evaluate((node) => {
        for (let parent = node.parentElement; parent; parent = parent.parentElement)
          if (parent.scrollHeight > parent.clientHeight && getComputedStyle(parent).overflowY !== 'visible') {
            parent.scrollTo({ top: parent.scrollHeight, behavior: 'instant' })
            return
          }
      })
      await screen(page, info, `memory-${locale}-${theme}`, [
        page.getByTestId('memory-root'),
        // The workspace picker shows the disposable path on its custom trigger, not the hidden native select.
        page.locator('[id="memory-workspace-trigger"]'),
      ])
      await page.getByTestId('memory-open').click()
      await expect(page.getByTestId('memory-content')).toBeVisible()
      await expect(page.getByTestId('memory-content')).toBeEnabled()
      await expect(page.getByTestId('memory-usage')).toBeVisible()
      await expect(page.getByTestId('memory-size')).toHaveText(
        locale === 'en' ? '0 KB used / 16 KB · Up to 200 lines' : '已用 0 KB / 16 KB · 最多 200 行',
      )
      const positions = await page
        .getByTestId('memory-reload')
        .or(page.getByTestId('memory-save'))
        .evaluateAll((buttons) =>
          buttons.map((button) => ({
            x: button.getBoundingClientRect().x,
            y: button.getBoundingClientRect().y,
          })),
        )
      expect(positions).toHaveLength(2)
      const [first, second] = positions
      if (!first || !second) throw new Error('Expected two memory toolbar buttons')
      expect(second.x).toBeGreaterThan(first.x)
      expect(second.y).toBe(first.y)
      await expect(savedNotice).toBeHidden()
      await translated(page)
      await accessible(page, info, 'memory-settings')
      await page
        .getByTestId('memory-content')
        .evaluate((editor) => editor.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await screen(page, info, `memory-editor-${locale}-${theme}`, [page.getByTestId('memory-root')])
      await closeSettings(page, locale)
      await fresh(page, locale)
      async function send(text: string) {
        const input = page.getByRole('textbox', {
          name: locale === 'en' ? 'Task content' : '任务内容',
          exact: true,
        })
        const turns = page.getByTestId('conversation-turn')
        const before = await turns.count()
        await input.fill(text)
        await input.press('Enter')
        await expect(turns).toHaveCount(before + 1, { timeout: 25_000 })
        await expect(turns.last()).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
        return turns.last()
      }
      const path = `${root}/MEMORY.md`
      await send(`call write ${JSON.stringify({ path, content: 'Prefer concise synthetic summaries.' })}`)
      const saved = await client.request('_agnes/v1/admin.memory', { cwd, file: 'MEMORY.md' })
      expect(saved.file?.content).toBe('Prefer concise synthetic summaries.')
      expect(saved.inspection?.lastWriter?.turn).toBe(1)
      await fresh(page, locale)
      await expect(await send('show remembered preferences')).toContainText(
        'Prefer concise synthetic summaries.',
      )
      await settings(page, locale)
      await advanced(page)
      await section(page, 'memory')
      await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
      await selectValue(page, 'memory-workspace', cwd)
      await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
      await page.getByTestId('memory-open').click()
      // Establish the editor's old revision before the external edit; a pending read may otherwise
      // observe that edit and make the following save a valid CAS, rather than the intended conflict.
      await expect(page.getByTestId('memory-content')).toHaveValue('Prefer concise synthetic summaries.')
      await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
      await client.request('_agnes/v1/admin.memory', {
        cwd,
        file: 'MEMORY.md',
        content: 'Human edit outside this editor.',
        baseHash: saved.file!.hash,
      })
      await page.getByTestId('memory-content').fill('Stale editor draft must remain.')
      const conflict = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/memory' && response.status() === 400,
      )
      await page.getByTestId('memory-save').click()
      expect((await (await conflict).json()).error.data.cause.code).toBe('MEMORY_CONFLICT')
      expectedBrowserErrors.push(
        'console: Failed to load resource: the server responded with a status of 400 (Bad Request)',
      )
      await expect(page.getByTestId('memory-error')).toBeVisible()
      await expect(page.getByTestId('memory-content')).toHaveValue('Stale editor draft must remain.')
      expect((await client.request('_agnes/v1/admin.memory', { cwd, file: 'MEMORY.md' })).file?.content).toBe(
        'Human edit outside this editor.',
      )
      await page.getByTestId('memory-reload').click()
      await expect(page.getByTestId('memory-content')).toHaveValue('Human edit outside this editor.')
      await page.getByTestId('memory-content').fill('Prefer precise synthetic summaries.')
      await page.getByTestId('memory-save').click()
      await expect(savedNotice).toBeVisible()
      await expect(page.getByTestId('memory-save')).toBeDisabled()
      await closeSettings(page, locale)
      await expect(await send('show remembered preferences')).toContainText(
        'Prefer precise synthetic summaries.',
      )
      await settings(page, locale)
      await advanced(page)
      await section(page, 'memory')
      await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
      await selectValue(page, 'memory-workspace', cwd)
      await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
      await page.getByTestId('memory-mode-off').click()
      await expect(page.getByTestId('memory-mode-off')).toBeChecked()
      await expect(savedNotice).toBeVisible()
      await expect
        .poll(async () => (await client.request('_agnes/v1/admin.memory', { cwd })).inspection?.settings.mode)
        .toBe('off')
      await closeSettings(page, locale)
      await expect(await send('show remembered preferences')).not.toContainText(
        'Prefer precise synthetic summaries.',
      )
      for (const command of [
        `call read ${JSON.stringify({ path })}`,
        `call write ${JSON.stringify({ path, content: 'Forbidden replacement' })}`,
        `call edit ${JSON.stringify({ path, edits: [{ oldText: 'precise', newText: 'forbidden' }] })}`,
      ]) {
        // Declared paths are refused by Core preflight before the file tool executes.
        const refused = await send(command)
        await expect(refused).toContainText('E_FS_DENIED')
        await expect(refused).not.toContainText('Prefer precise synthetic summaries.')
        expect(
          (await client.request('_agnes/v1/admin.memory', { cwd, file: 'MEMORY.md' })).file?.content,
        ).toBe('Prefer precise synthetic summaries.')
      }
      expect((await client.request('_agnes/v1/admin.memory', { cwd, file: 'MEMORY.md' })).file?.content).toBe(
        'Prefer precise synthetic summaries.',
      )
    })

test('full access auto-allows memory while a confined session keeps the private store out of reach', async ({
  runtime,
}) => {
  const { symlink } = await import('node:fs/promises')
  const { randomUUID } = await import('node:crypto')
  const { prompt } = await import('./sdk.js')
  const client = await runtime.connect('web')
  const cwd = await realpath(runtime.workspace)
  const owner = await runtime.connect()
  const state = await owner.request('_agnes/v1/admin.memory', { cwd, settings: { mode: 'ask' } })
  const path = `${state.inspection!.root}/MEMORY.md`
  const alias = `${cwd}/memory-alias`
  await symlink(state.inspection!.root, alias)
  const session = await client.session.new({
    sessionKey: randomUUID(),
    cwd,
    preset: 'standard',
    permission: 'full-access',
  })
  let reviews = 0
  const verdict: 'rejected' | 'allowed-once' = 'rejected'
  session.onPermissionRequest(async (request) => {
    reviews++
    expect(request.options.map((option) => option.kind)).toEqual(['allow_once', 'reject_once'])
    expect(request.toolCall.rawInput).toMatchObject({
      path,
      baseHash: expect.any(String),
      newHash: expect.any(String),
      diff: expect.stringContaining('+Prefer concise synthetic summaries.'),
      source: { turn: 1 },
    })
    return { verdict }
  })
  await session.attach()
  const tools = (target: typeof session) => {
    let requestedTool = ''
    let lastResultSeq = 0
    return {
      send: async (name: string, args: Record<string, unknown>) => {
        requestedTool = name
        await prompt(target, `call ${name} ${JSON.stringify(args)}`)
      },
      last: async () => {
        const view = await target.projectUI(undefined, { surface: 'web' })
        const node = view.nodes.findLast((node) => node.kind === 'tool')
        if (node?.kind !== 'tool' || node.resultSeq === undefined) throw new Error('missing tool result')
        expect(node.name).toBe(requestedTool)
        expect(node.resultSeq).toBeGreaterThan(lastResultSeq)
        lastResultSeq = node.resultSeq
        return (await target.readToolDetail(node.seq, node.resultSeq)).result
      },
    }
  }
  const { send, last } = tools(session)
  await send('write', { path, content: 'Prefer concise synthetic summaries.' })
  expect(await last()).toMatchObject({ isError: false })
  expect(reviews).toBe(0)
  expect((await owner.request('_agnes/v1/admin.memory', { cwd, file: 'MEMORY.md' })).file?.content).toBe(
    'Prefer concise synthetic summaries.',
  )
  expect((await session.projectUI(undefined, { surface: 'web' })).nodes).toContainEqual(
    expect.objectContaining({
      kind: 'approval',
      state: 'decided',
      decision: expect.objectContaining({ reason: 'full-access' }),
    }),
  )
  // Human editing uses the supported SDK owner path; no candidate enters context before approval.
  const empty = await owner.request('_agnes/v1/admin.memory', { cwd, file: 'MEMORY.md' })
  await owner.request('_agnes/v1/admin.memory', {
    cwd,
    file: 'MEMORY.md',
    content: 'PRIVATE_MEMORY_E2E',
    baseHash: empty.file!.hash,
  })
  await send('skill_read', { name: 'remembering' })
  expect(JSON.stringify(await last())).toContain('Consolidate')
  const confined = await client.session.new({
    sessionKey: randomUUID(),
    cwd,
    preset: 'standard',
    permission: 'workspace-write',
  })
  // Approving the command does not lift the operating system boundary around the private store.
  confined.onPermissionRequest(async () => ({ verdict: 'allowed-once' }))
  await confined.attach()
  const restricted = tools(confined)
  for (const mode of ['ask', 'off'] as const) {
    await owner.request('_agnes/v1/admin.memory', { cwd, settings: { mode } })
    // Confirmed full access gives the shell the account's own reach (docs/guide/memory.md).
    await send('shell', { command: `cat '${path}'` })
    const open = await last()
    expect(open).toMatchObject({ isError: false })
    expect(JSON.stringify(open)).toContain('PRIVATE_MEMORY_E2E')
    for (const target of [path, `${alias}/MEMORY.md`]) {
      await restricted.send('shell', { command: `cat '${target}'` })
      const denied = await restricted.last()
      expect(denied).toMatchObject({ isError: true })
      expect(JSON.stringify(denied)).not.toContain('PRIVATE_MEMORY_E2E')
      // bubblewrap hides the entire tree; its absent descendant is an ENOENT refusal.
      expect(JSON.stringify(denied)).toMatch(
        /Operation not permitted|Permission denied|No such file or directory|Directory nonexistent|unconfined.*refused|denied|EACCES|EPERM/,
      )
      await restricted.send('shell', { command: `printf bypass > '${target}'` })
      const writeDenied = await restricted.last()
      expect(writeDenied).toMatchObject({ isError: true })
      expect(JSON.stringify(writeDenied)).toMatch(
        /Operation not permitted|Permission denied|No such file or directory|Directory nonexistent|unconfined.*refused|denied|EACCES|EPERM/,
      )
      expect((await owner.request('_agnes/v1/admin.memory', { cwd, file: 'MEMORY.md' })).file?.content).toBe(
        'PRIVATE_MEMORY_E2E',
      )
    }
    for (const { send, last } of [tools(session), restricted]) {
      await send('read', { path: `${alias}/MEMORY.md` })
      expect(await last()).toMatchObject({ isError: true })
    }
  }
  // Includes an active-memory turn and any later echo, even after settings are off.
  expect(await runtime.diagnostics()).not.toContain('PRIVATE_MEMORY_E2E')
})

test('manages ordinary entry expiry and deletes topics through owner and agent controls', async ({
  page,
  runtime,
  expectedBrowserErrors,
}) => {
  test.setTimeout(120_000)
  const cwd = await realpath(runtime.workspace)
  const owner = await runtime.connect()
  const read = async (file: string) => (await owner.request('_agnes/v1/admin.memory', { cwd, file })).file!
  const save = async (file: string, content: string) =>
    owner.request('_agnes/v1/admin.memory', {
      cwd,
      file,
      content,
      baseHash: (await read(file)).hash,
    })
  const index = 'MEMORY.md'
  const topic = 'conventions.md'
  const note = 'Prefer short summaries.'
  const link = '[[conventions.md]]'
  await save(topic, 'Use tables.')
  await save(index, note)
  await preferences(page, 'en')
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime, 'en')
  await settings(page, 'en')
  await advanced(page)
  await section(page, 'memory')
  await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
  await selectValue(page, 'memory-workspace', cwd)
  await expect(page.getByTestId('memory-panel')).toHaveAttribute('aria-busy', 'false')
  await page.getByTestId('memory-open').click()
  const entries = page.getByTestId('memory-entries')
  const editor = page.getByTestId('memory-content')
  const indexContent = async () => (await read(index)).content
  await entries.getByRole('button', { name: 'Set expiry' }).click()
  await entries.getByRole('button', { name: '+7d', exact: true }).click()
  await expect.poll(indexContent).toMatch(/^<!-- expires_at: [^\n]+Z -->\nPrefer short summaries\.$/)
  await entries.getByRole('button', { name: 'Clear expiry' }).click()
  await expect.poll(indexContent).toBe(note)
  await entries.getByRole('button', { name: 'Delete entry' }).click()
  await expect.poll(indexContent).toBe('')
  await editor.fill(link)
  await page.getByTestId('memory-save').click()
  await expect.poll(indexContent).toBe(link)
  await page.getByTestId('memory-open-file').click()
  await expect(editor).toHaveValue('Use tables.')
  const remove = async () => {
    await page.getByTestId('memory-delete-file').click()
    await page.getByTestId('memory-delete-confirm').click()
  }
  const refusal = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/memory' && response.status() === 400,
  )
  await remove()
  expect((await (await refusal).json()).error.data.cause.code).toBe('MEMORY_TOPIC_REFERENCED')
  expectedBrowserErrors.push(
    'console: Failed to load resource: the server responded with a status of 400 (Bad Request)',
  )
  await expect(page.getByTestId('memory-error')).toContainText('MEMORY.md still links')
  await expect(editor).toHaveValue('Use tables.')
  expect((await read(topic)).content).toBe('Use tables.')
  await page.getByTestId('memory-open-index').click()
  await expect(editor).toHaveValue(link)
  await editor.fill('Index')
  await page.getByTestId('memory-save').click()
  await expect.poll(indexContent).toBe('Index')
  await remove()
  await expect(page.getByTestId('memory-files')).not.toContainText(topic)
  const files = async () =>
    (await owner.request('_agnes/v1/admin.memory', { cwd })).inspection!.files.map((file) => file.path)
  expect(await files()).not.toContain(topic)

  const { startProviderFixture } = await import('../acceptance/provider-fixture.js')
  const { prompt, toolResult } = await import('./sdk.js')
  const state = await owner.request('_agnes/v1/admin.memory', { cwd, settings: { mode: 'auto' } })
  const root = state.inspection!.root
  const agentTopic = 'agent-note.md'
  const path = `${root}/${agentTopic}`
  const fixture = await startProviderFixture('Done', undefined, 'deepseek-flash')
  try {
    await owner.config.save({
      providerId: 'deepseek',
      model: 'deepseek-flash',
      baseUrl: fixture.baseUrl,
      apiKey: fixture.apiKey,
      accountId: 'memory-test',
      label: 'Memory test',
      makeDefault: true,
      expectedRevision: (await owner.config.get()).revision,
    })
    const client = await runtime.connect('web')
    const session = await client.session.new({
      cwd,
      preset: 'standard',
      sessionKey: crypto.randomUUID(),
      permission: 'full-access',
    })
    await session.attach()
    await session.setModel({ slot: 'primary', route: 'account-memory-test', model: 'deepseek-flash' })
    fixture.queueTool({ name: 'tool_describe', args: { name: 'memory_delete' } })
    fixture.queueTool({ name: 'write', args: { path, content: 'Use quartz.' } })
    await prompt(session, 'Prepare a temporary topic.')
    expect((await read(agentTopic)).content).toBe('Use quartz.')
    fixture.queueTool({ name: 'tool_describe', args: { name: 'memory_recall' } })
    fixture.queueTool({ name: 'memory_recall', args: { query: 'quartz' } })
    await prompt(session, 'Find the temporary topic.')
    expect(JSON.stringify((await toolResult(session, 'memory_recall'))?.content)).toContain('Use quartz.')
    fixture.queueTool({ name: 'memory_delete', args: { path } })
    fixture.queueTool({ name: 'memory_recall', args: { query: 'quartz' } })
    await prompt(session, 'Delete the temporary topic and search for it again.')
    expect(JSON.stringify(await toolResult(session, 'memory_delete'))).toContain('Deleted memory topic')
    expect(JSON.stringify((await toolResult(session, 'memory_recall'))?.content)).toContain(
      'No matching memory.',
    )
    expect(await files()).not.toContain(agentTopic)

    fixture.queueTool({ name: 'write', args: { path, content: 'Keep this topic.' } })
    await prompt(session, 'Create a topic to keep.')
    expect((await read(agentTopic)).content).toBe('Keep this topic.')
    await owner.request('_agnes/v1/admin.memory', { cwd, settings: { mode: 'off' } })
    fixture.queueTool({ name: 'memory_delete', args: { path } })
    await prompt(session, 'Try deleting the topic with memory off.')
    const timeline = await session.projectUI(undefined, { surface: 'web' })
    const last = timeline.nodes.findLast((node) => node.kind === 'tool')
    if (last?.kind !== 'tool' || last.resultSeq === undefined) throw new Error('Missing deletion result')
    expect(last.name).toBe('memory_delete')
    const denied = (await session.readToolDetail(last.seq, last.resultSeq)).result
    expect(denied?.isError).toBe(true)
    expect(JSON.stringify(denied)).toContain('E_FS_DENIED')
    expect((await read(agentTopic)).content).toBe('Keep this topic.')
  } finally {
    await fixture.close()
  }
})
