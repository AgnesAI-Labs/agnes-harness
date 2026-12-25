import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { syntheticCall } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../../../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../../../../desktop/src/computer-transport.mjs'
import { workbenchPaths } from '../../../../../desktop/src/runtime.mjs'
import { bindSubmissionReview, reviewArgument } from '../../../../../desktop/src/submission-preview.mjs'
import { editPreview, preload, preview, ref, summary } from '../../../../../desktop/test/review-preload.js'
import { macApproval } from '../../../src/platforms/macos/approval.js'
import { setup } from '../../fixtures/desktop.js'

it.skipIf(process.platform !== 'darwin').each(['click', 'revoke', 'hidden', 'disabled'])(
  'binds one preload click to the real Desktop and Host socket (%s)',
  async (scenario) => {
    const { id } = setup()
    const home = mkdtempSync(join(tmpdir(), 'agh-sample-'))
    const ask = vi.fn()
    const stop = vi.fn()
    let visible = true
    const access = computerAccess(
      home,
      {},
      () => {},
      ask,
      (session: string) => visible && session === id.session,
    )
    const close = access.listen(() => true, computerTransport('darwin'), scenario !== 'disabled')
    onTestFinished(() => {
      close()
      rmSync(home, { recursive: true, force: true })
    })
    await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
    const route = macApproval(home, id, 'AGH Computer Use', 'fixture', stop)
    if (!route) throw Error('missing route')
    onTestFinished(() => route.close())
    const signal = AbortSignal.timeout(3000)
    if (scenario === 'disabled') {
      await expect(route.watchSample(signal)).rejects.toThrow()
      return
    }
    const { socket, challenge } = await route.watchSample(signal)
    // Stand in only for the OS-verified peer's one-byte acknowledgement.
    const hash = createHash('sha256').update(challenge, 'base64').digest('hex')
    const verify = (verify: string) =>
      new Promise<string>((resolve, reject) => {
        const peer = createConnection(socket)
        peer.once('error', reject)
        peer.once('data', (chunk) => resolve(chunk.toString()))
        peer.once('close', () => resolve(''))
        peer.write(JSON.stringify({ verify }) + '\n')
      })
    expect(await verify(hash)).toBe('')
    expect(await verify('sample:' + hash)).toBe('1')
    expect(await verify('sample:' + hash)).toBe('')
    await route.presentSample(preview(), signal)
    const key = { session: id.session, ...ref }
    expect(access.sampleClick(key)).toBe(false)
    for (const change of [{ session: 'other' }, { revision: 2 }, { summary: 'other' }, { id: 'other' }]) {
      expect(access.samplePreview({ ...key, ...change })).toBeUndefined()
    }
    const { press } = await preload(id.session, access.samplePreview, access.sampleClick)
    expect(access.samplePreview(key)).toBeUndefined()
    press('button:last-child')
    expect(access.sampleClick({ ...key, session: 'unrelated' })).toBe(false)
    expect(await route.takeSampleClick('one', signal, true)).toBe(false)
    press('span')
    expect(access.sampleClick(key)).toBe(false)
    expect(access.samplePreview(key)).toBeUndefined()
    expect(await route.takeSampleClick('other', signal, true)).toBe(false)
    expect(await route.takeSampleClick('one', signal, true)).toBe(true)
    if (scenario === 'click') {
      expect(await route.takeSampleClick('one', signal)).toBe(true)
      expect(await route.takeSampleClick('one', signal)).toBe(false)
    } else {
      if (scenario === 'hidden') visible = false
      else access.stop()
      await expect(route.takeSampleClick('one', signal)).rejects.toThrow()
      await expect.poll(() => stop.mock.calls.length).toBe(1)
      expect(route.current()).toBe(false)
    }
    expect(ask).not.toHaveBeenCalled()
    expect(access.snapshot().grants).toEqual([])
  },
)

// Transport contract only. The offer, helper acknowledgement, evidence source
// and IPC events are synthetic. No dispatch, grant to a real app or native read.
it
  .skipIf(process.platform !== 'darwin')
  .each([
    'once',
    'app',
    'app-edit',
    'step-edit',
    'weak',
    'missing',
    'changed',
    'revoke',
    'switch',
    'switchDuringCheck',
    'cancelBeforeRead',
    'disabledBeforeRead',
    'stoppedBeforeRead',
    'revokeBeforeRead',
    'switchBeforeRead',
    'cancelAfterRead',
    'disabledAfterRead',
    'cancelDuringRead',
    'cancelPendingDuringRead',
    'switchDuringRead',
    'revokeDuringRead',
    'disabledDuringRead',
    'errorDuringRead',
    'replaceDuringRead',
    'frameDuringRead',
    'cancelImmediately',
    'cancelAtReturn',
    'switchAtReturn',
    'revokeAtReturn',
    'disableAtReturn',
    'disableImmediately',
    'cancelAfterClick',
    'disabled',
    'expired',
    'incomplete',
    'stale',
  ])('keeps the release approval on its original paired connection (%s)', async (scenario) => {
  const { id } = setup()
  const resourcesPath = mkdtempSync(join(tmpdir(), 'agh-release-'))
  onTestFinished(() => rmSync(resourcesPath, { recursive: true, force: true }))
  const runtime = join(resourcesPath, 'runtime')
  mkdirSync(runtime)
  writeFileSync(
    join(runtime, 'desktop-runtime.json'),
    JSON.stringify({
      macCua: {
        channel: 'release',
        keyId: 'release-1',
        teamId: 'AAAAAAAAAA',
        releaseSequence: 1,
        helperBuild: 'fixture+release',
        manifestSha256: 'a'.repeat(64),
      },
    }),
  )
  const paths = workbenchPaths({
    packaged: true,
    resourcesPath,
    userData: resourcesPath,
    appPath: resourcesPath,
  })
  expect(reviewArgument(paths)).toBe('--agh-release-review')
  const { home } = paths
  mkdirSync(home)
  const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')]
  onTestFinished(() => {
    const output = JSON.stringify(logs.map((spy) => spy.mock.calls))
    for (const spy of logs) spy.mockRestore()
    expect(output).not.toContain(preview().fields.content)
  })
  const visible = (session: string) => session === id.session
  const changed = vi.fn()
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
  }
  const access = computerAccess(
    home,
    storage,
    () => {},
    async () => ({ index: 0, term: scenario === 'weak' ? 'session' : 'persistent' }),
    visible,
    changed,
  )
  if (scenario !== 'app' && scenario !== 'app-edit') access.mode('step')
  const ipc = new Map<string, (event: unknown, ref: unknown) => unknown>()
  const register = (name: string, fn: (event: unknown, ref: unknown) => unknown) => ipc.set(name, fn)
  let focused = true,
    enabled = true,
    local = true
  const status = vi.fn<() => boolean | Promise<boolean>>(() => enabled)
  const close = bindSubmissionReview(paths, { on: register, handle: register }, access, {
    enabled: status,
    transport: computerTransport('darwin'),
    local: (event: unknown) => local && event === 'main',
    visible,
    pending: () => false,
    focused: () => focused,
  })
  onTestFinished(close)
  expect(ipc.has('agh:control:sample-click')).toBe(false)
  const read = ipc.get('agh:control:preview')
  const click = ipc.get('agh:control:review-click')
  await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
  const record = {
    identity: 'b'.repeat(64),
    binding: 'c'.repeat(64),
    name: 'Editor',
    bundle: 'org.test',
    running: true,
    strong: scenario !== 'weak',
  }
  const candidate = { ...record, app: 'app:test', expires: performance.now() + 60_000 }
  const route = macApproval(home, id, 'Editor', 'build', () => {}, syntheticCall.profile, candidate)
  if (!route || !read || !click) throw Error('missing production route')
  const [host, helper] = duplexPair()
  const signal = AbortSignal.timeout(5000)
  onTestFinished(() => {
    route.close()
    host.destroy()
    helper.destroy()
  })
  await route.preflight(signal)
  const selection = once(helper, 'data', { signal })
  const ready = route.approve(host, signal)
  expect(JSON.parse((await selection)[0].toString())).toEqual({
    candidate: candidate.app,
    binding: record.binding,
    running: 1,
  })
  const signed = once(helper, 'data', { signal })
  helper.write(
    JSON.stringify({
      protocol: 4,
      candidate: candidate.app,
      challenge: 'a'.repeat(64),
      apps: [record],
    }) + '\n',
  )
  const reply = JSON.parse((await signed)[0].toString())
  const peer = createConnection(reply.socket)
  const ack = once(peer, 'data', { signal })
  peer.write(
    JSON.stringify({ verify: createHash('sha256').update(reply.signature, 'base64').digest('hex') }) + '\n',
  )
  expect((await ack)[0].toString()).toBe('1')
  peer.destroy()
  await (await ready)()

  const row = preview()
  await expect(route.presentSample(row, signal)).rejects.toThrow('PAIRING_INCOMPLETE')
  const key = { ...ref, session: id.session }
  const decision = { id: row.id, revision: row.revision, expires: row.expires }
  if (scenario === 'app-edit' || scenario === 'step-edit') {
    const edit = editPreview()
    const mode = scenario === 'app-edit' ? ('app' as const) : ('step' as const)
    const ready = {
      kind: 'write',
      mode,
      risk: 'critical',
      approval: 'human_once',
      localPreview: true,
      reviewId: 'edit',
      summary: edit.summary,
      operationId: 'op',
      actionId: 'action',
      cancelEpoch: 0,
      subjectRevision: 'subject',
      planRevision: 'plan',
      expiresAt: new Date(edit.expires).toISOString(),
    } as const
    const present = route.releasePresenter(
      { ...syntheticCall, permissionMode: mode },
      { preview: () => edit },
      { commitCheck: () => true, recheck: async () => ready },
      () => true,
    )
    const confirm = await present(id, ready, { ...decision, expires: edit.expires }, signal)
    const ref = { ...key, summary: edit.summary }
    expect(await read('main', key)).toBeUndefined()
    expect(await read('main', ref)).toMatchObject({ fields: edit.fields })
    expect(await read('main', ref)).toBeUndefined()
    expect(await confirm()).toBe(false)
    click('main', ref)
    expect(await confirm()).toBe(true)
    expect(await confirm()).toBe(false)
    return
  }
  const plan = {
    kind: 'write',
    mode: 'step',
    risk: 'outward',
    approval: 'outward_once',
    reviewId: 'review',
    summary,
    operationId: 'op',
    actionId: 'action',
    cancelEpoch: 0,
    subjectRevision: 'subject',
    planRevision: 'plan',
    expiresAt: new Date(row.expires).toISOString(),
  } as const
  let clicked = false
  let published = row
  const source = {
    preview() {
      if (scenario === 'missing') throw Error('STALE_REVIEW')
      if (scenario === 'stale') row.summary += 'changed'
      if (scenario === 'incomplete') row.fields.content = ''
      return published
    },
  }
  const present = route.releasePresenter(
    { ...syntheticCall, permissionMode: 'step' },
    source,
    {
      commitCheck: () => true,
      recheck: async () => {
        if (clicked && scenario === 'switchDuringCheck') {
          access.viewChanged('other')
          access.viewChanged(id.session)
        }
        return clicked && scenario === 'changed' ? { ...plan, subjectRevision: 'edited' } : plan
      },
    },
    () => true,
  )
  for (const other of [{ org: 'other' }, { actor: 'other' }, { session: 'other' }])
    await expect(present({ ...id, ...other }, plan, decision, signal)).rejects.toThrow()
  if (['app', 'weak', 'missing', 'incomplete', 'stale'].includes(scenario)) {
    await expect(present(id, plan, decision, signal)).rejects.toThrow('STALE_REVIEW')
    expect(read('main', key)).toBeUndefined()
    expect(changed).not.toHaveBeenCalledWith(row.id)
    return
  }
  const reviewController = new AbortController()
  const verify = await present(id, plan, decision, AbortSignal.any([signal, reviewController.signal]))
  if (scenario.endsWith('AtReturn')) {
    // Invalidate immediately before the asynchronous status probe completes.
    status.mockReturnValueOnce(true).mockImplementationOnce(async () => {
      await Promise.resolve()
      if (scenario === 'cancelAtReturn') reviewController.abort()
      if (scenario === 'switchAtReturn') {
        access.viewChanged('other')
        access.viewChanged(id.session)
      }
      if (scenario === 'revokeAtReturn') access.revoke(access.snapshot().grants[0].id)
      return scenario !== 'disableAtReturn'
    })
    expect(await read('main', key)).toBeUndefined()
    expect(await read('main', key)).toBeUndefined()
    expect(await verify().catch(() => false)).toBe(false)
    return
  }
  if (scenario.endsWith('DuringRead') || scenario.endsWith('Immediately')) {
    const gate = Promise.withResolvers<boolean>()
    if (scenario.endsWith('DuringRead')) status.mockImplementationOnce(() => gate.promise)
    const result = read('main', key)
    expect(result).toBeInstanceOf(Promise)
    if (scenario.startsWith('cancel')) reviewController.abort()
    if (scenario === 'disableImmediately') enabled = false
    if (scenario === 'frameDuringRead') local = false
    if (scenario === 'switchDuringRead') {
      access.viewChanged('other')
      access.viewChanged(id.session)
    }
    if (scenario === 'revokeDuringRead') access.revoke(access.snapshot().grants[0].id)
    if (scenario === 'replaceDuringRead') {
      published = { ...row, id: 'two', fields: { ...row.fields, content: 'second' } }
      const verifyNext = await present(id, plan, { ...decision, id: 'two' }, signal)
      changed.mockClear()
      reviewController.abort()
      gate.resolve(false)
      expect(await result).toBeUndefined()
      expect(await verify().catch(() => false)).toBe(false)
      const next = { ...key, id: 'two' }
      expect(await read('main', next)).toMatchObject({ fields: { content: 'second' } })
      expect(changed).not.toHaveBeenCalled()
      click('main', key)
      expect(await verifyNext()).toBe(false)
      click('main', next)
      expect(await verifyNext()).toBe(true)
      expect(await verifyNext()).toBe(false)
      return
    }
    if (scenario === 'cancelPendingDuringRead') {
      // A slow plugin status process must not hold the IPC request open.
      expect(await result).toBeUndefined()
      expect(await verify().catch(() => false)).toBe(false)
      gate.resolve(true)
      return
    }
    if (scenario === 'errorDuringRead') gate.reject(Error('unavailable'))
    else gate.resolve(scenario !== 'disabledDuringRead')
    expect(await result).toBeUndefined()
    local = enabled = true
    expect(await read('main', key)).toBeUndefined()
    expect(await verify().catch(() => false)).toBe(false)
    return
  }
  if (scenario.endsWith('BeforeRead')) {
    if (scenario === 'cancelBeforeRead') reviewController.abort()
    if (scenario === 'disabledBeforeRead') enabled = false
    if (scenario === 'stoppedBeforeRead') access.stop()
    if (scenario === 'revokeBeforeRead') access.revoke(access.snapshot().grants[0].id)
    if (scenario === 'switchBeforeRead') {
      access.viewChanged('other')
      access.viewChanged(id.session)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
    const readable = (await read('main', key)) !== undefined
    expect(await verify().catch(() => false)).toBe(false)
    expect(readable).toBe(false)
    return
  }
  expect(read('frame', key)).toBeUndefined()
  expect(access.samplePreview(key)).toBeUndefined()
  for (const other of [{ session: 'other' }, { id: 'other' }, { summary: 'other' }, { revision: 2 }])
    expect(read('main', { ...key, ...other })).toBeUndefined()
  const { press, update, displayed, send } = await preload(
    id.session,
    (r) => read('main', r),
    (r) => click('main', r),
    reviewArgument(paths),
  )
  expect(read('main', key)).toBeUndefined()
  if (scenario === 'cancelAfterRead' || scenario === 'disabledAfterRead') {
    expect(displayed()).toContain(row.fields.content)
    changed.mockClear().mockImplementation(update)
    if (scenario === 'cancelAfterRead') {
      reviewController.abort()
      expect(await verify().catch(() => false)).toBe(false)
    } else enabled = false
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(), {
      timeout: scenario === 'cancelAfterRead' ? 1000 : 2000,
    })
    expect(displayed()).not.toContain(row.fields.content)
    expect(await read('main', key)).toBeUndefined()
    press('span')
    expect(send).not.toHaveBeenCalled()
    expect(await verify().catch(() => false)).toBe(false)
    return
  }
  click('frame', key)
  click('main', { ...key, revision: 2 })
  focused = false
  click('main', key)
  focused = true
  expect(await verify()).toBe(false)
  press('span')
  press('span')
  clicked = true
  if (scenario === 'cancelAfterClick') reviewController.abort()
  if (scenario === 'revoke') access.revoke(access.snapshot().grants[0].id)
  if (scenario === 'switch') {
    access.viewChanged('different')
    access.viewChanged(id.session)
  }
  if (scenario === 'disabled') enabled = false
  const clock = scenario === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(row.expires) : undefined
  try {
    const answer = () => verify().catch(() => false)
    expect(await Promise.all([answer(), answer()])).toEqual([scenario === 'once', false])
    expect(await answer()).toBe(false)
    expect(JSON.stringify(changed.mock.calls)).not.toContain(row.fields.content)
    for (const file of readdirSync(home))
      expect(readFileSync(join(home, file), 'utf8')).not.toContain(row.fields.content)
  } finally {
    clock?.mockRestore()
  }
})
