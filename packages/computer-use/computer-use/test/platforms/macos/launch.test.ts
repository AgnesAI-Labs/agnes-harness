import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { readCatalog } from '@agnes/cua-macos/catalog'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../../../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../../../../desktop/src/computer-transport.mjs'
import { macNativeAction } from '../../../src/platforms/macos/index.js'
import { setup } from '../../fixtures/desktop.js'
import { activeMacPermissions, mockMacConnection } from './fixtures/connection.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
vi.mock('@agnes/cua-macos/catalog', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos/catalog')>()),
  readCatalog: vi.fn(),
}))
vi.mock('@agnes/cua-macos/device', () => ({
  acquireMacDevice: async () => ({
    inspect: activeMacPermissions,
    verified: {
      capabilitySet: 'macos-ax-v1',
      app: '/fixture',
      helperBuild: 'fixture',
      manifestDigest: 'a'.repeat(64),
    },
    release() {},
  }),
}))
vi.mock('@agnes/cua-macos/install', () => ({ macArchitecture: () => 'arm64' }))

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

// Real Desktop socket, signing, admission, grant and permit. The native peer
// and OS effects are synthetic so these cases never touch another application.
const scenarios = [
  'running',
  'launch',
  'concurrentOpen',
  'resume',
  'cancel',
  'cancelInstance',
  'lost',
  'readback',
  'stale',
  'instance',
  'singleton',
  'cold',
  'declinedInstance',
  'lostInstance',
  'unsupported',
]
it.skipIf(process.platform !== 'darwin').each(scenarios)(
  'binds launch to one approved selection (%s)',
  async (scenario) => {
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'agh-launch-'))
    const { origin, id } = setup()
    const cards: string[] = []
    const cancelling = scenario === 'cancel' || scenario === 'cancelInstance'
    const access = computerAccess(
      home,
      {},
      () => {},
      async (card: { reason: string }) => {
        cards.push(card.reason)
        expect(card).toMatchObject({
          app: { name: 'Editor', bundle: 'org.editor', publisher: 'Fixture Signer', strong: true },
          allowedTerms: card.reason === 'app' ? ['cancel', 'session'] : ['cancel', 'once'],
        })
        if (scenario === 'cancel' || (scenario === 'cancelInstance' && card.reason === 'newInstance'))
          return { term: 'cancel' }
        return { term: card.reason === 'app' ? 'session' : 'once' }
      },
      (session: string) => session === id.session,
    )
    const close = access.listen(() => true, computerTransport('darwin'))
    onTestFinished(() => {
      close()
      rmSync(home, { recursive: true, force: true })
    })
    await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
    const explicit = [
      'instance',
      'cancelInstance',
      'singleton',
      'declinedInstance',
      'lostInstance',
      'unsupported',
    ].includes(scenario)
    let running = scenario === 'running' || explicit
    let launches = 0
    let app = ''
    const record = () => ({
      binding: 'a'.repeat(64),
      name: 'Editor',
      bundle: 'org.editor',
      publisher: 'Fixture Signer',
      strong: true,
      running,
      identity: hash('installed'),
    })
    vi.mocked(readCatalog).mockImplementation(async () => [record()])
    let pairings = 0
    vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async (spec, signal) => {
      if (target?.kind !== 'desktop' || !app) throw Error('Selection before discovery')
      pairings++
      const [pipe, peer] = duplexPair()
      const sent = once(peer, 'data', { signal })
      const pending = target.approve(pipe, signal)
      const unexpected = pending.then(() => {
        throw Error('Incomplete native handshake')
      })
      const [selectionRequest] = await Promise.race([sent, unexpected])
      const selected = JSON.parse(String(selectionRequest))
      expect(selected).toEqual({ candidate: app, binding: record().binding, running: Number(running) })
      const offer = JSON.stringify({
        protocol: 4,
        candidate: app,
        newInstance: scenario !== 'unsupported',
        resume: scenario === 'resume' || undefined,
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
        const channel = createConnection(selection.socket)
        const answer = once(channel, 'data')
        channel.write(`${JSON.stringify({ verify: hash(bytes) })}\n`)
        expect(String((await answer)[0])).toBe('1')
        channel.destroy()
      }
      expect(selection.launch).toBe(running ? undefined : false)
      expect(selection).toMatchObject({
        index: 0,
        mode: 'app',
        term: 'session',
        grantRevision: expect.any(Number),
      })
      expect(selection.grantRevision).toBeGreaterThan(0)
      const subject = [hash(offer), 0, 'app', 'session', selection.grantRevision].join('|')
      if (!running) expect(selection.query).toBe(record().bundle)
      const input = running
        ? `agh-desktop-v4|${subject}`
        : `agh-desktop-select-v4|${subject}|${record().bundle}`
      await redeem((scenario === 'resume' ? 'agh-resume-v1|' : '') + input, selection.signature)
      expect(access.snapshot().grants).toMatchObject([{ term: 'session', revision: selection.grantRevision }])
      await (await pending)()
      const approval = running && (!explicit || scenario === 'unsupported') ? undefined : once(peer, 'data')
      const { helper, probe } = syntheticDesktop()

      helper.operate = async (lease, op) => {
        expect(install.consumeMethod(lease, op)).toBe(true)
        expect(install.consumeMethod(lease, op)).toBe(false)
        const input = JSON.parse(op.request)
        const selectedApp = {
          appHandle: 'instance',
          name: 'Editor',
          bundleId: record().bundle,
          running: true,
        }
        if (input.method === 'getApp' && running) return selectedApp
        if (input.method === 'listWindows') {
          expect(input.params).toEqual({ appHandle: selectedApp.appHandle })
          return []
        }
        expect(input.method).toBe(explicit ? 'launchApp' : 'getApp')
        if (!approval) throw Error('No launch approval expected')
        const signed = JSON.parse(String((await approval)[0]))
        expect(signed).toMatchObject({ launch: true, operation: hash(op.operationId) })
        await redeem(
          (explicit ? 'agh-desktop-instance-v1|' : 'agh-desktop-launch-v3|') +
            selection.signature +
            '|' +
            hash(op.operationId),
          signed.signature,
        )

        if (scenario === 'stale') throw Error('STALE_TARGET')
        if (scenario !== 'concurrentOpen') launches++
        if (['lost', 'lostInstance'].includes(scenario)) throw Error('UNKNOWN_OUTCOME')
        if (['readback', 'singleton'].includes(scenario)) throw Error('READBACK_FAILED')
        if (scenario === 'declinedInstance') throw Error('UNSUPPORTED')
        running = true
        return explicit ? { dispatched: true } : selectedApp
      }
      helper.dispose = async () => {
        pipe.destroy()
        peer.destroy()
        target.onExit()
      }
      return mockMacConnection(spec, helper, probe.peer.connection)
    })
    const mount = macNativeAction(
      { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
      'local-dev',
      home,
    )
    const row = mount(origin, { integrity: 'trusted', current: () => true })
    if (!row) throw Error('Missing row')
    const { review, lifecycle } = row
    const signal = AbortSignal.timeout(5000)
    await lifecycle.open(signal)
    onTestFinished(async () => {
      await lifecycle.close('exit')
    })
    const run = async (request: Record<string, unknown>) => {
      const call = { ...id, generation: review.generation, toolUseId: randomUUID() }
      const input = request
      const ready = await review.prepare(call, input, signal, { seq: 1, text: 'Open Editor' })
      if (!('reviewId' in ready)) return ready
      expect(await review.recheck(call, ready.reviewId, signal)).toEqual(ready)
      const handle = await review.issuePermit(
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
      return review.invocation(handle).invoke(call.toolUseId, input, signal)
    }

    const find = { method: 'findApps', params: { query: 'Editor' } }
    const discovery = await run(find)
    expect(discovery).toMatchObject([
      { displayName: 'Editor', isRunning: running, identity: record().bundle },
    ])
    app = (discovery as { id: string }[])[0].id
    expect(access.snapshot().grants).toEqual([])
    const get = { method: 'getApp', params: { selector: app } }
    const newInstance = { method: 'launchApp', params: { appHandle: 'instance' } }
    expect(await run({ ...get, params: { selector: 'unapproved' } })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    expect(await run(newInstance)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(cards).toEqual([])
    expect(pairings).toBe(0)
    if (explicit) expect(await run(get)).toMatchObject({ appHandle: 'instance', running: true })
    const result = await run(explicit ? newInstance : get).catch((e) => e)
    expect(pairings).toBe(scenario === 'cancel' ? 0 : 1)
    if (scenario === 'cancel') {
      expect(result).toMatchObject({ kind: 'deny', code: 'ACCESS_CANCELLED' })
      expect(await run(get)).toMatchObject({ kind: 'deny', code: 'ACCESS_CANCELLED' })
      expect(access.snapshot().grants).toEqual([])
    } else if (cancelling || scenario === 'unsupported' || scenario === 'stale') {
      expect(result).toBeInstanceOf(Error)
      expect(launches).toBe(0)
    } else if (['lost', 'lostInstance', 'readback', 'singleton', 'declinedInstance'].includes(scenario)) {
      expect(result).toBeInstanceOf(Error)
      expect(await run(find)).toBeInstanceOf(Array)
      expect(await run(get)).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
      expect(launches).toBe(1)
    } else {
      expect(result).toMatchObject(explicit ? { dispatched: true } : { appHandle: 'instance', running: true })
      expect(launches).toBe(scenario === 'running' || scenario === 'concurrentOpen' ? 0 : 1)
      if (explicit) {
        const original = { method: 'listWindows', params: { appHandle: 'instance' } }
        expect(await run(original)).toEqual([])
        expect(await run({ ...original, params: { appHandle: 'unselected' } })).toMatchObject({
          kind: 'deny',
          code: 'STALE_TARGET',
        })
        expect(await run(newInstance)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
        expect(await run(original)).toEqual([])
        expect(launches).toBe(1)
        expect(pairings).toBe(1)
      }
    }
    expect(existsSync(join(home, 'desktop-history.json'))).toBe(false)
    expect(cards).toEqual([
      'app',
      ...(scenario === 'resume' ? ['resume'] : []),
      ...(explicit && scenario !== 'unsupported' ? ['newInstance'] : []),
    ])
  },
)
