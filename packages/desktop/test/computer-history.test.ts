import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  desktopHistoryPorts,
  openDesktopHistory,
} from '../../computer-use/computer-use/src/runtime/history-store.js'
import { epochFor, home as historyHome, png } from '../../computer-use/computer-use/test/fixtures/history.js'
import { syntheticCall } from '../../computer-use/cua-testkit/src/index.js'
import { computerAccess } from '../src/computer-access.mjs'

// Protocol 4 grants no longer issue history receipts. Seed an old receipt on
// disk to exercise the same offline reader and Desktop revocation boundary.
it('binds legacy Desktop history to the original app, actor and chat across revocation', async () => {
  const home = historyHome()
  const owner = syntheticCall
  const access = computerAccess(
    home,
    {},
    () => {},
    async () => {
      throw Error('Unexpected new approval')
    },
    () => true,
  )
  const signal = AbortSignal.timeout(4000)
  function seed(id: string) {
    const scope = epochFor(home, owner.profile, owner)
    writeFileSync(
      join(home, 'desktop-history.json'),
      JSON.stringify([{ ...scope, id, revision: 1, duration: 3600000, until: Date.now() + 3600000 }]),
      { mode: 0o600 },
    )
    return { history: () => id, historyApp: () => scope.app }
  }
  const one = seed('1'.repeat(64))
  const two = { ...one, historyApp: () => '2'.repeat(64) }
  const capture = vi.fn(async (check: () => void) => {
    check()
    return png()
  })
  const step = {
    toolUseId: 'tool',
    operationId: 'op',
    actionId: 'action',
    phase: 'before',
    observation: 'obs',
    geometryRevision: 1,
    grantRevision: 1,
    controlEpoch: 0,
    appIdentity: 'local',
    targetDigest: 'target',
  } as const
  const write = async (p: typeof owner, route: typeof one, selected = route, toolUseId = 'tool') => {
    const store = desktopHistoryPorts(
      home,
      () => true,
      route.history,
      (x) => x === 'local',
      selected.historyApp,
    )
    try {
      await store.evidence.record!(p, { ...step, toolUseId }, capture, signal)
      return await store.evidence.list(p, toolUseId)
    } finally {
      store.close()
    }
  }
  for (const p of [
    { ...owner, actor: 'other' },
    { ...owner, session: 'other' },
    { ...owner, profile: 'other' },
  ]) {
    expect(await write(p, one)).toEqual([])
  }
  expect(await write(owner, one, two)).toEqual([])
  expect(capture).not.toHaveBeenCalled()
  const [shot] = await write(owner, one)
  expect(shot.state).toBe('available')

  const offline = openDesktopHistory(home, () => true)
  try {
    expect(await offline.fetch(owner, shot.id, 'thumb', signal)).toHaveLength(68)
    const ticket = offline.issue(owner, shot.id, 'detail')
    access.revoke(access.snapshot().history[0].id)
    expect(() => offline.redeem(owner, ticket, signal)).toThrow()
    const renewed = seed('3'.repeat(64))
    expect(await write(owner, renewed, renewed, 'new')).toMatchObject([{ state: 'available' }])
    expect(await offline.list(owner, 'tool')).toMatchObject([{ state: 'revoked' }])
    await expect(offline.fetch(owner, shot.id, 'thumb', signal)).rejects.toThrow()
    expect(capture).toHaveBeenCalledTimes(2)
  } finally {
    offline.close()
  }
})

it.each(['session', 'persistent'])(
  'never upgrades an old %s accessor after revoke, cancellation, session switch or regrant',
  async (term) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agn-grant-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    let session = 'one'
    const access = computerAccess(
      dir,
      { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value) },
      () => {},
      async () => ({ term, index: 0, readPixels: true, historyHours: 1 }),
      (id: string) => id === session,
    )
    const authorize = async (signal = new AbortController().signal) => {
      const choice = await access.authorize(
        {
          session: 'one',
          actor: JSON.stringify(['org', 'tester', 'fixture']),
          query: 'Lab',
          history: true,
          historyOwner: 'b'.repeat(64),
          offer: JSON.stringify({
            protocol: 4,
            candidate: 'app-1',
            apps: [
              {
                name: 'Lab',
                bundle: 'org.example.editor',
                strong: true,
                running: true,
                identity: 'f'.repeat(64),
              },
            ],
            challenge: randomBytes(32).toString('hex'),
          }),
        },
        signal,
      )
      choice.commit()
      return choice
    }
    const first = await authorize()
    expect(first).not.toHaveProperty('historyReceipt')
    expect(existsSync(join(dir, 'desktop-history.json'))).toBe(false)
    await expect(first.confirm('pixels')).resolves.toBe(true)
    access.revoke(access.snapshot().grants[0].id)
    await expect(first.confirm('pixels')).rejects.toThrow()
    const second = await authorize()
    expect(second.grantRevision).not.toBe(first.grantRevision)
    await expect(first.confirm('pixels')).rejects.toThrow()
    const controller = new AbortController()
    const remembered = await authorize(controller.signal)
    expect(remembered.grantRevision).toBe(second.grantRevision)
    controller.abort()
    await expect(remembered.confirm('pixels')).rejects.toThrow()
    session = 'other'
    await expect(second.confirm('pixels')).rejects.toThrow()
    expect(existsSync(join(dir, 'desktop-history.json'))).toBe(false)
  },
)
