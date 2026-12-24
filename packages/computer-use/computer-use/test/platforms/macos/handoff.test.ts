import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { macControlStamp, macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../../../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../../../../desktop/src/computer-transport.mjs'
import { bindHandoffs } from '../../../../../desktop/src/handoff.mjs'
import { readCatalog } from '../../../src/runtime/mac-catalog.js'
import { chooseHandoff } from '../../../src/runtime/mac-handoff-control.js'
import { macNativeAction } from '../../../src/runtime/mac-row.js'
import { setup } from '../../fixtures/desktop.js'
import { activeMacPermissions, mockMacConnection } from '../../fixtures/mac-connection.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
  macControlStamp: vi.fn(),
}))
vi.mock('../../../src/runtime/mac-catalog.js', async (load) => ({
  ...(await load<typeof import('../../../src/runtime/mac-catalog.js')>()),
  readCatalog: vi.fn(),
}))
vi.mock('../../../src/runtime/mac-handoff-control.js', async (load) => ({
  ...(await load<typeof import('../../../src/runtime/mac-handoff-control.js')>()),
  chooseHandoff: vi.fn(),
}))
vi.mock('../../../src/runtime/mac-device.js', async (load) => ({
  ...(await load<typeof import('../../../src/runtime/mac-device.js')>()),
  acquireMacDevice: async () => ({
    verified: {
      app: '/fixture',
      desktopControl: { instance: '1.2.3.4', controlEpoch: 7 },
      helperBuild: 'fixture',
      manifestDigest: 'a'.repeat(64),
    },
    inspect: activeMacPermissions,
    release() {},
  }),
}))
vi.mock('../../../src/runtime/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))

// Real Desktop Unix socket, session gate, admission, SQLite and runtime.
// The UI, visibility, activation, TCC, control stamp and helper peer are synthetic.
it
  .skipIf(process.platform !== 'darwin')
  .each([
    'cancel',
    'reject',
    'switch',
    'continue',
    'recheck',
    'changed',
    'namesakes',
    'namesakes-group',
    'same-label-group',
    'off-space',
    'geometry-change',
    'unknown-running',
    'account-switch',
    'untrusted-login',
    'old-lease',
    'old-connection',
    'old-epoch',
    'expired-lease',
    'old-app',
    'other-identity',
    'duplicate-identity',
    'different-process',
    'changed-offer',
    'stopped-app',
    'multiple-apps',
    'old-window',
    'weak-app',
    'hidden-window',
    'replaced-window',
    'parent-instance',
    'parent-new-close',
    'parent-lost-close',
    'parent-malformed-close',
    'parent-old-close',
    'parent-cleanup',
    'parent-flight',
    'parent-cancel',
    'parent-revoke',
    'parent-stopped',
    'parent-hidden-second',
    'parent-left-space',
    'parent-window-switch',
    'parent-extra-window',
    'revoke-on-recheck',
    'disable',
    'revoke',
    'stop-after-discovery',
    'cancel-during-read',
    'desktop-disabled',
    'switch-during-check',
    'switch-after-confirm',
    'switch-after-discovery',
    'switch-after-instance',
    'switch-back',
    'switch-after-windows',
    'switch-on-close',
    'stop-during-check',
    'revoke-after-discovery',
    'stop-all-parked',
    'stop-all-after-discovery',
    'replace-control',
    'late-exit',
    'unexpected-exit',
    'same-session',
    'card-continue',
    'card-recheck',
    'card-cancel',
    'card-switch',
    'card-revoke',
    'card-disabled',
    'card-stop',
  ])('retires the original turn and exposes no login contents (%s)', async (scenario) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mac-control-'))
  const { origin, id } = setup()
  let stamp = { instance: '1.2.3.4', controlEpoch: 7 }
  vi.mocked(macControlStamp).mockImplementation(() => stamp)
  const cancel = new AbortController()
  const trace: string[] = []
  const cards: string[] = []
  let visible = true
  let enabled = true
  const sessionCard = scenario.startsWith('card-')
  const ipc = new EventEmitter()
  const shown: Array<{
    id: string
    revision: number
    state: string
    toolUseId: string
    appName: string
    closed?: boolean
  }> = []
  const contents = {
    isDestroyed: () => false,
    send(channel: string, card: (typeof shown)[number]) {
      expect(channel).toBe('agh:handoff:card')
      if (card.closed) return
      shown.push(card)
      trace.push(card.state)
      const respond = (choice: string, source = card) =>
        ipc.emit(
          'agh:handoff:answer',
          { sender: contents },
          { id: source.id, revision: source.revision, choice },
        )
      if (card.revision === 1 && scenario !== 'card-recheck') return respond('pause')
      if (shown[0] !== card) {
        respond('cancel', shown[0])
        respond('cancel', { ...card, revision: card.revision - 1 })
      }
      if (scenario === 'card-switch') {
        access.viewChanged('other')
        access.viewChanged(id.session)
      }
      if (scenario === 'card-revoke') access.stop()
      if (scenario === 'card-disabled') enabled = false
      if (scenario === 'card-stop') stamp = { ...stamp, controlEpoch: 8 }
      if (scenario === 'card-continue' && card.revision === 2) return respond('extend')
      respond(scenario === 'card-recheck' ? 'recheck' : scenario === 'card-cancel' ? 'cancel' : 'continue')
      respond('cancel')
    },
  }
  const visibleSession = (session: string) => visible && session === id.session
  const show = bindHandoffs(
    ipc,
    () => ({ webContents: contents, isFocused: () => true }),
    () => true,
    visibleSession,
    '',
  )
  const access = computerAccess(
    home,
    {
      isEncryptionAvailable: () => true,
      encryptString: (data: string) => Buffer.from(data),
      decryptString: (data: Buffer) => data.toString(),
    },
    () => {},
    async (card: { reason?: string }) => {
      cards.push(card.reason ?? 'unexpected')
      return { term: card.reason === 'app' ? 'session' : scenario === 'reject' ? 'cancel' : 'once' }
    },
    visibleSession,
    undefined,
    show,
  )
  if (process.env.AGNE21_TEST_MODE === 'step') access.mode('step')
  const close = access.listen(async () => {
    if (scenario === 'switch-after-confirm' && cards.at(-1) === 'login') visible = false
    if (scenario === 'stop-during-check' && trace.at(-1) === 'listApps') stamp = { ...stamp, controlEpoch: 8 }
    if (trace.at(-1) === 'listApps') {
      if (scenario === 'desktop-disabled') return false
      if (scenario === 'switch-during-check') visible = false
    }
    return enabled
  }, computerTransport('darwin'))
  onTestFinished(() => {
    close()
    rmSync(home, { recursive: true, force: true })
  })
  await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
  let connection = 0
  const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
  const withOther = scenario === 'multiple-apps' || scenario === 'other-identity'
  let original = ''
  let otherRef = ''
  const editor = {
    name: 'Editor',
    bundle: 'org.editor',
    strong: true,
    running: true,
    identity: hash('Editor'),
    binding: hash('process'),
  }
  const other = { ...editor, identity: hash('other'), binding: hash('other-process') }
  vi.mocked(readCatalog).mockImplementation(async (_app, _socket, action) => {
    trace.push(action)
    if (action === 'findApps') return withOther && !otherRef ? [other] : [editor]
    if (scenario === 'stop-after-discovery') enabled = false
    if (scenario === 'cancel-during-read') cancel.abort()
    if (scenario === 'switch-after-discovery') visible = false
    if (scenario === 'switch-back') {
      visible = false
      access.viewChanged('other')
      visible = true
      access.viewChanged(id.session)
    }
    if (scenario === 'same-session') access.viewChanged(id.session)
    if (scenario === 'revoke-after-discovery') access.stop()
    if (scenario === 'stop-all-after-discovery') stamp = { ...stamp, controlEpoch: 8 }

    if (scenario === 'multiple-apps') return [other, editor]
    if (scenario === 'other-identity') return [other]
    if (scenario === 'duplicate-identity') return [editor, { ...editor, binding: hash('second') }]
    if (scenario === 'different-process') return [{ ...editor, binding: hash('second') }]
    if (scenario === 'weak-app') return [{ ...editor, strong: false }]
    if (scenario === 'unknown-running') return [{ ...editor, running: 'unknown' as never }]
    if (scenario === 'stopped-app') return [{ ...editor, running: false }]
    return [editor]
  })
  vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async (spec, signal) => {
    if (target?.kind !== 'desktop' || !(original || otherRef)) throw Error('Selection before discovery')
    // Connection zero, when present, already holds a grant for an identically named installation.
    const n = ++connection - Number(withOther)
    const intended = n === 0 ? other : editor
    const [pipe, peer] = duplexPair()
    const request = once(peer, 'data', { signal })
    const paired = target.approve(pipe, signal)
    const unexpected = paired.then(() => {
      throw Error('Incomplete native handshake')
    })
    const [selection] = await Promise.race([request, unexpected])
    const { candidate: app, binding, running } = JSON.parse(String(selection))
    expect(binding).toBe(intended.binding)
    expect(running).toBe(1)
    if (n === 0) expect(app).toBe(otherRef)
    else if (n === 1) expect(app).toBe(original)
    else expect([original, otherRef]).not.toContain(app)
    const response = once(peer, 'data', { signal })
    peer.write(
      `${JSON.stringify({
        protocol: 4,
        challenge: hash(randomUUID()),
        candidate: n === 2 && scenario === 'old-app' ? original : app,
        apps: [n === 2 && scenario === 'changed-offer' ? other : intended],
      })}\n`,
    )
    const [reply] = await Promise.race([response, unexpected])
    const selected = JSON.parse(String(reply))
    expect(selected.mode).toBe(process.env.AGNE21_TEST_MODE === 'step' ? 'step' : 'app')
    expect(selected.index).toBe(0)
    expect(selected.grantRevision).toBeGreaterThan(0)
    expect(selected.launch).toBeUndefined()
    const channel = createConnection(selected.socket)
    const answer = once(channel, 'data')
    channel.write(`${JSON.stringify({ verify: hash(Buffer.from(selected.signature, 'base64')) })}\n`)
    expect(String((await answer)[0])).toBe('1')
    channel.destroy()
    await (await paired)()
    const { helper } = syntheticDesktop()
    const connectionId = `connection${scenario === 'old-connection' ? 1 : n}`
    helper.open = async (call) => ({
      id: `lease${scenario === 'old-lease' ? 1 : n}`,
      connection: connectionId,
      epoch: n === 2 && scenario === 'old-epoch' ? call.cancelEpoch - 1 : call.cancelEpoch,
      ttlMs: n === 2 && scenario === 'expired-lease' ? 0 : 15000,
    })
    let snapshots = 0
    const instance = `instance${scenario === 'parent-instance' ? 1 : n}`
    function duringRead(action: string) {
      if (n === 2 && scenario === 'late-exit') target.onExit()
      if (n === 2 && scenario === 'switch-after-instance' && action === 'getApp') visible = false
      if (n === 2 && scenario === 'switch-after-windows' && action === 'listWindows') visible = false
    }

    helper.operate = async (lease, call) => {
      expect(install.consumeMethod(lease, call)).toBe(true)
      expect(install.consumeMethod(lease, call)).toBe(false)
      const { method, params } = JSON.parse(call.request)
      trace.push(method)
      expect(call.grantRevision).toBe(selected.grantRevision)
      expect(install.grantCurrent(lease, call.grantRevision + 1)).toBe(false)
      duringRead(method)
      if (method === 'getApp' && params.selector === app)
        return { appHandle: instance, running: true, name: 'Editor' }
      if (method === 'listWindows' && params.appHandle === instance) {
        snapshots++
        const repeat = snapshots === 2
        if (repeat && scenario === 'revoke-on-recheck') access.stop()
        const window = {
          windowId:
            scenario === 'old-window' || (repeat && scenario === 'parent-window-switch')
              ? 'window1'
              : repeat && scenario === 'replaced-window'
                ? 'replacement'
                : 'window' + n,
          appName: 'Editor',
          title: n === 2 && scenario === 'changed' ? 'Other account, edited draft' : 'OTP-private',
          bounds: { x: 0, y: repeat && scenario === 'geometry-change' ? 1 : 0, width: 600, height: 450 },
          isOnScreen: !(
            (n === 2 && scenario === 'hidden-window') ||
            (repeat && scenario === 'parent-hidden-second')
          ),
          onCurrentSpace: !(
            (n === 2 && scenario === 'off-space') ||
            (repeat && scenario === 'parent-left-space')
          ),
        }
        if (scenario === 'account-switch') window.title = n === 1 ? 'Account A' : 'Account B'
        if (scenario.startsWith('namesakes') || scenario === 'same-label-group') window.title = '小林'
        const windows = [window]
        if ((repeat && scenario === 'parent-extra-window') || (n === 2 && scenario.startsWith('namesakes')))
          windows.push({ ...window, windowId: 'peer' })
        return windows
      }
      trace.push('unexpected')
      throw Error('unexpected method')
    }
    helper.close = async (closing) => {
      if (n === 2 && install.grantCurrent(closing, selected.grantRevision)) trace.push('grant-survived')
      trace.push('close')
      if (n === 2 && scenario === 'switch-on-close') visible = false
      if (n === 1 && scenario === 'unexpected-exit') target.onExit()
      if (n === 2) {
        if (scenario === 'parent-cancel') cancel.abort()
        if (scenario === 'parent-revoke') access.stop()
        if (scenario === 'parent-stopped') stamp = { ...stamp, controlEpoch: 8 }
        if (scenario === 'parent-malformed-close')
          return { epoch: closing.epoch, cleanup: 'clear', inFlight: '' as never }
        if (scenario === 'parent-lost-close') throw Error('lost')
        if (scenario === 'parent-new-close')
          return { epoch: closing.epoch + 1, cleanup: 'clear', inFlight: [] }
        if (scenario === 'parent-old-close')
          return { epoch: closing.epoch - 1, cleanup: 'clear', inFlight: [] }
        if (scenario === 'parent-cleanup') return { epoch: closing.epoch, cleanup: 'unknown', inFlight: [] }
        if (scenario === 'parent-flight')
          return { epoch: closing.epoch, cleanup: 'clear', inFlight: ['pending'] }
      }
      return { epoch: closing.epoch, cleanup: 'clear', inFlight: [] }
    }
    helper.dispose = async () => {
      pipe.destroy()
      peer.destroy()
      trace.push('exit')
      target.onExit()
    }
    return mockMacConnection(spec, helper, connectionId)
  })
  vi.mocked(chooseHandoff).mockImplementation(async (_app, _inspect, h) => {
    trace.push(h.state)
    if (scenario === 'switch') visible = false
    if (scenario === 'revoke') access.stop()
    if (scenario === 'stop-all-parked') stamp = { ...stamp, controlEpoch: 8 }
    if (scenario === 'replace-control') stamp = { ...stamp, instance: '5.6.7.8' }
    if (scenario === 'disable') enabled = false
    if (scenario === 'cancel') return 'cancel'
    if (scenario === 'continue') return h.revision === 1 ? 'pause' : h.revision === 2 ? 'extend' : 'continue'
    return 'recheck'
  })
  const signal = AbortSignal.timeout(8000)
  function mount() {
    const row = macNativeAction(
      { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
      'local-dev',
      home,
      sessionCard ? 'session' : undefined,
    )(origin, { integrity: 'trusted', current: () => enabled })
    if (!row) throw Error('missing row')
    onTestFinished(async () => {
      await row.lifecycle.close()
    })
    return row
  }
  const row = mount()
  await row.lifecycle.open(signal)

  const source = { seq: 11, text: 'inspect' }
  const handoffTool = randomUUID()
  async function run(request: Record<string, unknown>) {
    const review = row.review
    const call = {
      ...id,
      generation: review.generation,
      toolUseId: request.method === 'handoff' ? handoffTool : randomUUID(),
    }
    const ready = await review.prepare(call, request, signal, source)
    if (ready.kind === 'deny') throw Error(JSON.stringify(ready))
    const token = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        decisionId: randomUUID(),
        authorizationId: randomUUID(),
        effectId: randomUUID(),
        intentSeq: '1',
      },
      signal,
    )
    return review.invocation(token).invoke(call.toolUseId, request, AbortSignal.any([signal, cancel.signal]))
  }

  async function discover() {
    const apps = await run({ method: 'findApps', params: { query: 'Editor' } })
    expect(apps).toMatchObject([{ displayName: 'Editor', isRunning: true }])
    return (apps as { id: string }[])[0].id
  }
  const select = (selector: string) => run({ method: 'getApp', params: { selector } })
  if (withOther) {
    otherRef = await discover()
    await select(otherRef)
  }
  original = await discover()
  expect(connection).toBe(Number(withOther))
  expect(cards).toEqual(withOther ? ['app'] : [])
  expect(access.snapshot().grants).toHaveLength(Number(withOther))
  await select(original)
  expect(access.snapshot().grants).toHaveLength(1 + Number(withOther))

  const window = { appHandle: 'instance1', windowId: 'window1' }
  const listing = await run({ method: 'listWindows', params: { appHandle: window.appHandle } })
  expect(listing).toMatchObject([{ windowId: window.windowId }])
  const result = await run({ method: 'handoff', params: { ...window, reason: 'login' } })
  expect(result).toEqual({ handoffId: expect.any(String), state: 'waiting_for_user' })
  expect(JSON.stringify(result)).not.toMatch(
    /OTP-private|Other account|draft|window[12]|小林|Account [AB]|loggedIn|instance[12]|lease[12]/,
  )
  await expect.poll(() => trace.includes('exit')).toBe(true)
  if (
    scenario === 'recheck' ||
    scenario === 'same-session' ||
    scenario === 'card-recheck' ||
    scenario.startsWith('parent-') ||
    scenario === 'geometry-change' ||
    scenario === 'replaced-window'
  ) {
    await expect.poll(() => trace.filter((x) => x === 'exit').length).toBe(2)
    expect(trace.slice(-2)).toEqual(['close', 'exit'])
    expect(trace.filter((x) => x === 'listWindows')).toHaveLength(scenario === 'parent-instance' ? 1 : 3)
  }
  if (scenario === 'cancel' || scenario === 'card-cancel' || scenario === 'reject')
    expect(trace).not.toContain('listApps')
  if (sessionCard)
    await expect.poll(() => shown[0]).toMatchObject({ toolUseId: handoffTool, appName: 'Editor' })
  expect(trace).not.toContain('unexpected')
  expect(trace).not.toContain('grant-survived')
  await expect(run({ method: 'listWindows', params: { appHandle: window.appHandle } })).rejects.toThrow()
})
