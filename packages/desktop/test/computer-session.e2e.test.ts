import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { desktopLocator } from '../../computer-use/computer-use/src/platforms/macos/approval.js'
import { macNativeAction } from '../../computer-use/computer-use/src/platforms/macos/index.js'
import { setup } from '../../computer-use/computer-use/test/fixtures/desktop.js'
import {
  activeMacPermissions,
  mockMacConnection,
} from '../../computer-use/computer-use/test/platforms/macos/fixtures/connection.js'
import { readCatalog } from '../../computer-use/cua-macos/src/catalog.js'
import { macDevelopmentDial } from '../../computer-use/cua-macos/src/index.js'
import { syntheticDesktop } from '../../computer-use/cua-testkit/src/index.js'
import { computerAccess } from '../src/computer-access.mjs'
import { computerTransport } from '../src/computer-transport.mjs'
import { bindSubmissionReview } from '../src/submission-preview.mjs'
import { platformInput, preload } from './computer-preload.js'

// Real Desktop owner socket and Host review. Only Electron and the OS-facing
// device boundary are substitutes. No Desktop runtime or live app is started.
vi.mock('electron', () => ({
  app: { setName() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => false, quit() {} },
}))
vi.mock('../../computer-use/cua-macos/src/index.js', async (load) => ({
  ...(await load<typeof import('../../computer-use/cua-macos/src/index.js')>()),
  macDevelopmentDial: vi.fn(),
}))
vi.mock('../../computer-use/cua-macos/src/catalog.js', async (load) => ({
  ...(await load<typeof import('../../computer-use/cua-macos/src/catalog.js')>()),
  readCatalog: vi.fn(),
}))
vi.mock('../../computer-use/cua-macos/src/device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { capabilitySet: 'macos-ax-v1', helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    inspect: activeMacPermissions,
    release() {},
  }),
}))
vi.mock('../../computer-use/cua-macos/src/install.js', () => ({
  macArchitecture: () => 'arm64',
}))

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
type Mode = 'app' | 'step'

async function desktop(home: string, mode: Mode) {
  const { bindComputerCards } = await import('../src/main.mjs')
  const { dom, send, receive, refresh, shadow } = preload()
  const region = dom.document.getElementById('approval')
  if (!region) throw Error('Missing approval region')
  const ipc = new EventEmitter()
  const displayed: string[] = []
  const selections: {
    id: string
    revision: number
    viewGeneration: number
    deadline: number
    toolUseId: string
  }[] = []
  const sender = {
    mainFrame: {},
    isDestroyed: () => false,
    send(
      name: string,
      card: { phase: string; session: string; reason: string; mode: Mode } & (typeof selections)[number],
    ) {
      if (name !== 'agh:control:card') return
      if (card.phase === 'pending') {
        expect(card.mode).toBe(mode)
        if (card.reason === 'app' || card.reason === 'newInstance') selections.push(card)
        displayed.push([card.session, card.reason].join('/'))
      }
      receive(null, structuredClone(card))
    },
  }
  const win = { webContents: sender, isVisible: () => true, isFocused: () => true, isMinimized: () => false }
  const event = { sender, senderFrame: sender.mainFrame }
  const visible = (session: string) => new URL(dom.location.href).searchParams.get('session') === session
  const cards = bindComputerCards(
    ipc,
    () => win,
    (source: unknown) => source === event,
    visible,
  )
  const forward = (name: string, value: unknown) => ipc.emit(name, event, value)
  send.mockImplementation(forward)
  for (const [name, value] of send.mock.calls) forward(name, value)
  const access = computerAccess(home, () => {}, cards.ask, visible)
  access.mode(mode)
  const handle = vi.fn<(name: string, read: (source: unknown, ref: unknown) => unknown) => void>()
  const stop = bindSubmissionReview({ macRelease: true }, Object.assign(ipc, { handle }), access, {
    enabled: () => true,
    transport: computerTransport(process.platform),
    local: (source: unknown) => source === event,
    visible,
    pending: cards.pending,
    focused: win.isFocused,
  })
  const preview = handle.mock.calls.find(([name]) => name === 'agh:control:preview')?.[1]
  if (!preview) throw Error('Missing Desktop preview handler')
  const read = (ref: unknown) => preview(event, ref)
  const click = (ref: unknown) => ipc.emit('agh:control:review-click', event, ref)
  let stopped = false
  function disconnect() {
    if (stopped) return
    stopped = true
    stop()
  }
  onTestFinished(() => {
    disconnect()
    cards.close()
  })
  await expect.poll(() => desktopLocator(home)?.mode).toBe(mode)
  const socket = desktopLocator(home)?.socket
  if (!socket) throw Error('Missing Desktop socket')
  const switchTo = async (session: string) => {
    dom.history.replaceState(null, '', `/?session=${session}`)
    cards.navigate()
    access.viewChanged(session)
    refresh()
    region.dataset.computerSession = session
    const slot = dom.document.createElement('div')
    slot.dataset.computerApproval = session
    region.replaceChildren(slot)
    await vi.waitFor(() => expect(send.mock.calls.at(-1)).toEqual(['agh:control:view', session]))
  }
  async function action(text: string) {
    const find = () =>
      Array.from(shadow()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text)
    await vi.waitFor(() => expect(find()?.disabled).toBe(false), { timeout: 3000 })
    const button = find()
    if (!button) throw Error('Approval action missing')
    expect(shadow().host.shadowRoot).toBeNull()
    expect(shadow().querySelector('[data-kind="computer-access"]')).toBeTruthy()
    expect(shadow().textContent).toContain('Fixture Signer')
    return platformInput(dom, shadow(), button, 'mouse')
  }
  const answers = () =>
    send.mock.calls.filter(([channel]) => channel === 'agh:control:answer').map(([, answer]) => answer.term)
  return { switchTo, action, displayed, selections, disconnect, socket, access, shadow, answers, read, click }
}

const verse = '山间明月起\n风吹一池星\n👩🏽‍🔬\ne\u0301'
function nativePeer(mode: Mode, socket: string) {
  // The simulated helper validates both the selection and the operation,
  // redeeming each signature through this test's private Desktop socket.
  const changes: string[] = []
  const presses: string[] = []
  let document = ''
  const identity = hash('editor')
  const record = () => ({
    // ApplicationTarget.catalogApp binds the installation to its process generation.
    binding: hash(`${identity}|${changes.length ? '17|42' : '0|0'}`),
    identity,
    strong: true,
    running: changes.length > 0,
    name: 'Editor',
    bundle: 'org.editor',
    publisher: 'Fixture Signer',
  })
  vi.mocked(readCatalog).mockImplementation(async () => [record()])
  const disposed: string[] = []
  vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async (spec, signal) => {
    if (target?.kind !== 'desktop') throw Error('Selection before discovery')
    const running = record().running
    const [pipe, peer] = duplexPair()
    const sent = once(peer, 'data', { signal })
    const pending = target.approve(pipe, signal)
    const unexpected = pending.then(() => {
      throw Error('Incomplete native handshake')
    })
    const [selectionRequest] = await Promise.race([sent, unexpected])
    const selected = JSON.parse(String(selectionRequest))
    const app = selected.candidate
    expect(selected).toEqual({
      candidate: expect.stringMatching(/^[a-f0-9-]{36}$/),
      binding: record().binding,
      running: Number(running),
    })
    const offer = JSON.stringify({
      protocol: 4,
      candidate: app,
      clipboard: true,
      newInstance: true,
      challenge: hash(randomUUID()),
      apps: [record()],
    })
    const response = once(peer, 'data', { signal })
    peer.write(`${offer}\n`)
    const [reply] = await Promise.race([response, unexpected])
    const selection = JSON.parse(String(reply))
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from('302a300506032b6570032100', 'hex'),
        Buffer.from(selection.publicKey, 'base64'),
      ]),
      format: 'der',
      type: 'spki',
    })
    async function redeem(subject: string, signature: string) {
      const bytes = Buffer.from(signature, 'base64')
      expect(verify(null, Buffer.from(subject), key, bytes)).toBe(true)

      expect(selection.socket).toBe(socket)
      const channel = createConnection(socket)
      try {
        const answer = once(channel, 'data', { signal })
        channel.write(`${JSON.stringify({ verify: hash(bytes) })}\n`)
        expect(String((await answer)[0])).toBe('1')
      } finally {
        channel.destroy()
      }
    }
    expect(selection.launch).toBe(running ? undefined : false)
    expect(selection).toMatchObject({
      index: 0,
      mode,
      term: 'session',
      grantRevision: expect.any(Number),
    })
    expect(selection.grantRevision).toBeGreaterThan(0)
    const subject = [hash(offer), 0, mode, 'session', selection.grantRevision].join('|')
    if (!running) expect(selection.query).toBe(record().bundle)
    const input = running
      ? `agh-desktop-v4|${subject}`
      : `agh-desktop-select-v4|${subject}|${record().bundle}`

    await redeem(input, selection.signature)
    await (await pending)()
    const approval = running && mode === 'step' ? undefined : once(peer, 'data')
    const { helper, probe } = syntheticDesktop()
    const surface = { appHandle: 'editor-1', windowId: 'w' }
    const windows = [
      {
        windowId: 'w',
        appName: 'Editor',
        title: 'Editor',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        isOnScreen: true,
        onCurrentSpace: true,
      },
    ]
    helper.operate = async (lease, op) => {
      expect(install.consumeMethod(lease, op)).toBe(true)
      expect(install.consumeMethod(lease, op)).toBe(false)
      const { method, params } = JSON.parse(op.request)
      if (method === 'getApp') {
        expect(params).toEqual({ selector: app })
        if (!record().running) {
          if (!approval) throw Error('No launch approval expected')
          const signed = JSON.parse(String((await approval)[0]))
          expect(signed).toMatchObject({ launch: true, operation: hash(op.operationId) })
          await redeem(
            `agh-desktop-launch-v3|${selection.signature}|${hash(op.operationId)}`,
            signed.signature,
          )
          changes.push(app)
        }
        return { appHandle: surface.appHandle, name: 'Editor', bundleId: record().bundle, running: true }
      }
      expect(params.appHandle).toBe(surface.appHandle)
      if (method === 'launchApp') {
        if (!approval) throw Error('Missing instance launch')
        const signed = JSON.parse(String((await approval)[0]))
        expect(signed).toMatchObject({ launch: true, operation: hash(op.operationId) })
        await redeem(
          `agh-desktop-instance-v1|${selection.signature}|${hash(op.operationId)}`,
          signed.signature,
        )
        return { dispatched: true }
      }
      if (method === 'listWindows') return windows
      expect(params.windowId).toBe(method === 'sendKeyEvent' ? undefined : surface.windowId)
      if (method === 'getState')
        return {
          ...surface,
          windows,
          snapshotId: 'obs',
          truncated: false,
          tree: JSON.stringify({
            elementId: 'body',
            role: 'AXTextArea',
            focused: true,
            characterCount: document.length,
          }),
        }
      if (method === 'sendKeyEvent') {
        expect(params.key).toBe('shift')
        presses.push(params.direction)
      } else {
        expect(['typeText', 'paste']).toContain(method)
        expect(params.text).toBe(verse)
        document += params.text
        presses.push(method)
      }
      return { dispatched: true }
    }
    helper.dispose = async () => {
      pipe.destroy()
      peer.destroy()
      disposed.push(app)
      target.onExit()
    }
    return mockMacConnection(spec, helper, probe.peer.connection)
  })
  return { changes, disposed, presses }
}

it.skipIf(process.platform !== 'darwin').each(['app', 'step'] as const)(
  'desktopJourneyA and journeyB join conversation approvals, socket and readback (%s)',
  async (mode) => {
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'agh-session-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const ui = await desktop(home, mode)
    const peer = nativePeer(mode, ui.socket)
    const { origin, id } = setup()
    const row = macNativeAction(
      {
        manifest: '',
        signature: '',
        archive: '',
        publicKey: '',
        contractSha256: '',
        channel: 'release',
        keyId: 'release-1',
        releaseSequence: 1,
        helperBuild: 'fixture',
        teamId: 'fixture',
        manifestSha256: 'a'.repeat(64),
      },
      'local-dev',
      home,
    )(origin, { integrity: 'trusted', current: () => true })
    if (!row) throw Error('Missing native row')
    const { review, lifecycle } = row
    const signal = AbortSignal.timeout(12000)
    await lifecycle.open(signal)
    onTestFinished(async () => {
      expect(await lifecycle.close('exit')).toEqual({ state: 'settled' })
    })
    // Core assigns a correlation ID before the prompt. This is distinct
    // from the independent decisionId required for a reviewed write.
    const prompt = () => ({
      toolUseId: randomUUID(),
      approvalDecisionId: randomUUID(),
      approvalRevision: 1,
      approvalExpiresAt: Date.now() + 60000,
    })
    const waits: string[] = []
    async function run(
      session: string,
      request: { method: string; params: Record<string, unknown> },
      cancel = signal,
      pending = prompt(),
      paste = false,
    ) {
      const call = { ...id, session, generation: review.generation, ...pending }
      const input = request
      const ready = await review.prepare(
        call,
        input,
        cancel,
        { seq: 1, text: `${paste ? '粘贴' : '输入'}「${verse}」` },
        async (state) => {
          if (state === 'waiting') waits.push(call.toolUseId)
        },
      )
      if (!('reviewId' in ready)) return ready
      expect(await review.recheck(call, ready.reviewId, cancel)).toEqual(ready)
      const needsStep =
        mode === 'step' &&
        request.params.direction !== 'up' &&
        ['typeText', 'paste', 'sendKeyEvent', 'launchApp'].includes(request.method)
      if (ready.kind === 'write') expect(ready.approval).toBe(needsStep ? 'human_once' : 'covered')
      const decisionId = needsStep ? randomUUID() : undefined
      if (needsStep && (request.method === 'paste' || request.method === 'typeText')) {
        if (ready.kind !== 'write' || !ready.localPreview || !review.present || !decisionId)
          throw Error('Missing body review')
        const decision = { id: decisionId, revision: 1, expires: Date.parse(ready.expiresAt) }
        const before = [...peer.presses]
        const confirm = await review.present(call, ready, decision, cancel)
        const ref = { session, id: decisionId, revision: decision.revision, summary: ready.summary }
        expect(await ui.read({ ...ref, session: 'other' })).toBeUndefined()
        expect(await ui.read(ref)).toMatchObject({
          application: { bundle: 'org.editor' },
          fields: {
            kind: 'edit',
            source: 'user',
            action: request.method,
            content: verse,
            format: 'text',
            app: request.params.appHandle,
            window: request.params.windowId,
          },
        })
        expect(await ui.read(ref)).toBeUndefined()
        expect(await confirm()).toBe(false)
        ui.click(ref)
        expect(await confirm()).toBe(true)
        expect(await confirm()).toBe(false)
        expect(peer.presses).toEqual(before)
      }
      const token = await review.issuePermit(
        call,
        {
          ...ready,
          ...(decisionId && { decisionId }),
          generation: call.generation,
          attempt: 1,
          authorizationId: randomUUID(),
          effectId: randomUUID(),
          intentSeq: '1',
        },
        cancel,
      )
      return review.invocation(token).invoke(call.toolUseId, input, cancel)
    }
    async function discover(session: string) {
      const found = await run(session, { method: 'findApps', params: { query: 'Editor' } })
      expect(found).toMatchObject([{ displayName: 'Editor', identity: 'org.editor' }])
      const app = (found as { id: string }[])[0].id
      return { method: 'getApp', params: { selector: app } }
    }
    const a = await discover('one')
    expect(ui.displayed).toEqual([])
    // A background request survives a switch. Stale and aborted buttons
    // must not send answers, even if the app and the user are identical.
    const first = prompt()
    const opening = run('one', a, signal, first)
    const stale = await ui.action('Allow for this session')
    await ui.switchTo('two')
    const b = await discover('two')
    expect(b.params.selector).not.toBe(a.params.selector)
    expect(await run('two', a)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    const abort = new AbortController()
    const cancelled = run('two', b, AbortSignal.any([signal, abort.signal]))
    const late = await ui.action('Allow for this session')
    stale()
    const rejection = expect(cancelled).rejects.toThrow('Cancelled by session two')
    abort.abort(new Error('Cancelled by session two'))
    await rejection
    await vi.waitFor(() => expect(ui.shadow().querySelector('button')).toBeNull())
    late()
    expect(ui.answers()).toEqual([])
    expect(ui.access.snapshot().grants).toEqual([])
    expect(peer.changes).toEqual([])
    await ui.switchTo('one')
    const accept = await ui.action('Allow for this session')
    expect(ui.shadow().textContent).toContain(mode === 'step' ? 'Each change' : 'without asking again')
    const [original, other, resumed] = ui.selections
    expect(original).toMatchObject({
      id: first.approvalDecisionId,
      revision: first.approvalRevision,
      deadline: first.approvalExpiresAt,
      toolUseId: first.toolUseId,
    })
    expect(waits).toContain(first.toolUseId)
    expect(other.id).not.toBe(original.id)
    expect(resumed).toMatchObject({ ...original, viewGeneration: expect.any(Number) })
    expect(resumed.viewGeneration).toBeGreaterThan(original.viewGeneration)
    accept()
    expect(peer.changes).toEqual([])
    const appHandle = 'editor-1'
    expect(await opening).toMatchObject({ appHandle, running: true })
    expect(await run('one', a)).toMatchObject({ appHandle, running: true })
    expect(peer.changes).toEqual([a.params.selector])
    expect(ui.displayed).toEqual(['one/app', 'two/app', 'one/app'])
    expect(ui.access.snapshot().grants).toMatchObject([{ term: 'session', bundle: 'org.editor' }])
    expect(lifecycle.snapshot()).toMatchObject({ paired: true })

    const surface = { appHandle, windowId: 'w' }
    expect(await run('one', { method: 'listWindows', params: { appHandle } })).toMatchObject([
      { windowId: 'w' },
    ])
    const read = await run('one', { method: 'getState', params: surface })
    expect(read).toMatchObject({ snapshotId: 'obs', tree: expect.stringContaining('AXTextArea') })
    expect(JSON.stringify(read)).not.toContain(verse)
    // The macOS provider advertises app-scoped key events only.
    expect(
      await run('one', {
        method: 'sendKeyEvent',
        params: { ...surface, key: 'shift', direction: 'down' },
      }),
    ).toMatchObject({ kind: 'deny', code: 'UNSUPPORTED' })
    for (const direction of ['down', 'up']) {
      expect(
        await run('one', { method: 'sendKeyEvent', params: { appHandle, key: 'shift', direction } }),
      ).toEqual({ dispatched: true })
    }
    expect(peer.presses).toEqual(['down', 'up'])
    let expectedLength = 0
    for (const method of ['typeText', 'paste', 'paste']) {
      const paste = method === 'paste'
      const snapshot = await run('one', { method: 'getState', params: surface }, signal, prompt(), paste)
      expect(snapshot).toMatchObject({ snapshotId: 'obs' })
      expect(JSON.parse((snapshot as { tree: string }).tree)).toMatchObject({
        characterCount: expectedLength,
      })
      expect(
        await run(
          'one',
          { method, params: { ...surface, text: verse, ...(paste ? { format: 'text' } : {}) } },
          signal,
          prompt(),
          paste,
        ),
      ).toEqual({ dispatched: true })
      expectedLength += verse.length
    }
    expect(peer.presses).toEqual(['down', 'up', 'typeText', 'paste', 'paste'])
    const final = await run('one', { method: 'getState', params: surface })
    expect(JSON.parse((final as { tree: string }).tree)).toMatchObject({ characterCount: expectedLength })
    expect(JSON.stringify(final)).not.toContain(verse)

    // Access to an app must not stand in for a separate step decision.
    const call = { ...id, session: 'one', generation: review.generation, ...prompt() }
    const restore = await review.prepare(call, { method: 'show', params: { appHandle } }, signal, {
      seq: 2,
      text: 'Show Editor',
    })
    expect(restore).toMatchObject({ kind: 'write', approval: mode === 'step' ? 'human_once' : 'covered' })
    if (restore.kind === 'write' && mode === 'step') {
      await expect(
        review.issuePermit(
          call,
          {
            ...restore,
            generation: call.generation,
            attempt: 1,
            authorizationId: randomUUID(),
            effectId: randomUUID(),
            intentSeq: '2',
          },
          signal,
        ),
      ).rejects.toThrow('STALE_REVIEW')
    }

    // The other session must approve its own selection, even for a running app.
    await ui.switchTo('two')
    const running = await discover('two')
    expect(running.params.selector).not.toBe(b.params.selector)
    expect(await run('two', b)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    const selecting = run('two', running)
    const grant = await ui.action('Allow for this session')
    grant()
    expect(await selecting).toMatchObject({ appHandle, running: true })
    expect(ui.access.snapshot().grants).toHaveLength(2)
    const launchPrompt = prompt()
    const launch = run('two', { method: 'launchApp', params: { appHandle } }, signal, launchPrompt)
    if (mode === 'app') {
      await expect(launch).resolves.toEqual({ dispatched: true })
      expect(waits).not.toContain(launchPrompt.toolUseId)
    } else {
      const declined = expect(launch).rejects.toThrow('ACCESS_CANCELLED')
      const reject = await ui.action('Reject')
      expect(ui.shadow().textContent).toContain('Allow once')
      reject()
      await declined
      expect(waits.at(-1)).toBe(launchPrompt.toolUseId)
      expect(ui.selections.at(-1)).toMatchObject({
        id: launchPrompt.approvalDecisionId,
        revision: launchPrompt.approvalRevision,
        toolUseId: launchPrompt.toolUseId,
        deadline: launchPrompt.approvalExpiresAt,
      })
    }

    // Disconnect with both a live grant and an unanswered selection.
    await ui.switchTo('three')
    const c = await discover('three')
    const interrupted = run('three', c)
    const lost = await ui.action('Allow for this session')
    expect(ui.displayed).toEqual([
      'one/app',
      'two/app',
      'one/app',
      'two/app',
      ...(mode === 'step' ? ['two/newInstance'] : []),
      'three/app',
    ])
    ui.disconnect()
    expect(await interrupted).toMatchObject({ kind: 'deny', code: 'PAIRING_INCOMPLETE' })
    await vi.waitFor(() => expect(ui.shadow().querySelector('button')).toBeNull())
    lost()
    expect(ui.answers()).toEqual(mode === 'step' ? ['session', 'session', 'cancel'] : ['session', 'session'])
    expect(desktopLocator(home)).toBeUndefined()
    expect(peer.changes).toEqual([a.params.selector])
    await vi.waitFor(() => expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' }))
    await vi.waitFor(() =>
      expect(peer.disposed.sort()).toEqual([a.params.selector, running.params.selector].sort()),
    )
    expect(existsSync(ui.socket)).toBe(false)
    expect(ui.access.snapshot().grants).toEqual([])
  },
  20000,
)
