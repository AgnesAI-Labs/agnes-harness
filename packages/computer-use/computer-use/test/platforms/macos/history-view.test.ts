import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ownerRef } from '@agnes/cua/owner'
import { syntheticCall } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../../../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../../../../desktop/src/computer-transport.mjs'
import { desktopHistoryPorts } from '../../../src/runtime/history-store.js'
import { desktopHistoryRoute } from '../../../src/runtime/history-view.js'
import { epochFor, home, png } from '../../fixtures/history.js'

it.skipIf(process.platform !== 'darwin')(
  'checks the visible owner and ledger on the loopback stream and removes withdrawn or deleted evidence',
  async () => {
    const dir = home()
    const scope = { home: dir, dataDir: dir, profile: 'local-dev' }
    mkdirSync(join(dir, 'tables'))
    const log = new DatabaseSync(join(dir, 'sessions.db'))
    const owners = new DatabaseSync(join(dir, 'tables', '_40agnes_2fdaemon.db'))
    log.exec(`CREATE TABLE sessions(session_key); INSERT INTO sessions VALUES ('one');
    CREATE TABLE events(session_key,seq,type,id,lane,origin,actor,data);
    INSERT INTO events VALUES ('one',12,'tool/call','id',x'6d61696e','model','{"id":"tester","org":"local"}','{"name":"computer_use","toolUseId":"call"}')`)
    owners.exec(
      "CREATE TABLE session_principal_ownership(session_id,principal_id,reservation_state); INSERT INTO session_principal_ownership VALUES('one','local','active')",
    )
    const call = { ...syntheticCall, session: 'one', actor: 'tester', profile: scope.profile }
    let active = 'one'
    const access = computerAccess(
      dir,
      {},
      () => {},
      async () => ({ index: 0, term: 'session' }),
      (session: string) => active === session,
    )
    let close = access.listen(() => true, computerTransport('darwin'))
    const server = createServer((req, res) => void route.handle(req, res))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('fixture')
    const origin = 'http://127.0.0.1:' + address.port
    const route = desktopHistoryRoute(scope, origin)
    onTestFinished(() => {
      route.close()
      server.closeAllConnections()
      server.close()
      log.close()
      owners.close()
      close()
    })
    await expect.poll(() => existsSync(join(dir, 'desktop-access.json'))).toBe(true)
    const actor = JSON.stringify(['local', 'tester', 'bundle'])
    const identity = 'f'.repeat(64)
    const signal = AbortSignal.timeout(8000)
    const choice = await access.authorize(
      {
        session: call.session,
        actor,
        query: 'Lab',
        profile: scope.profile,
        toolUseId: 'call',
        revision: 1,
        offer: JSON.stringify({
          protocol: 4,
          candidate: 'candidate-1',
          apps: [{ name: 'Lab', bundle: 'fixture', strong: true, running: true, identity }],
          challenge: randomBytes(32).toString('hex'),
        }),
      },
      signal,
    )
    choice.commit()
    await expect(choice.confirm('pixels')).resolves.toBe(true)
    expect(choice).not.toHaveProperty('historyReceipt')
    expect(existsSync(join(dir, 'desktop-history.json'))).toBe(false)
    // A v4 application grant cannot mint evidence. Reconstruct a legacy record
    // with its own independently revocable receipt and chat deletion binding.
    async function seedLegacy(toolUseId: string) {
      const receipt = randomBytes(32).toString('hex')
      const legacy = epochFor(dir, call.profile, call)
      const app = legacy.app
      const chat = createHash('sha256')
        .update(JSON.stringify([ownerRef(scope), call.session]))
        .digest('hex')
      writeFileSync(
        join(dir, 'desktop-history.json'),
        JSON.stringify([
          {
            ...legacy,
            id: receipt,
            chat,
            revision: 1,
            duration: 3600000,
            until: Date.now() + 3600000,
          },
        ]),
        { mode: 0o600 },
      )
      const writer = desktopHistoryPorts(
        dir,
        () => true,
        () => receipt,
        () => true,
        () => app,
      )
      try {
        const step = {
          toolUseId,
          appIdentity: app,
          phase: 'observation',
          observation: 'obs',
          targetDigest: 'target',
          operationId: 'op',
          grantRevision: 1,
          geometryRevision: 1,
          controlEpoch: 0,
          markers: { width: 32, height: 24, boxes: [[0, 0, 32, 24]] },
        } as const
        await writer.record(call, step, async () => png(), signal)
        writer.settle({ ...call, toolUseId }, 'op', 'screenshot')
      } finally {
        writer.close()
      }
    }
    const read = (selection: string, proof = access.viewerProof(active, selection), from = origin) =>
      fetch(origin + '/api/desktop-evidence', {
        method: 'POST',
        signal,
        headers: {
          origin: from,
          'Sec-Fetch-Site': 'same-origin',
          'X-AGH-Selection': selection,
          'X-AGH-View': proof,
        },
      })
    await seedLegacy('call')
    const projection = await read('12')
    expect(projection.status).toBe(200)
    const card = await projection.json()
    expect(card.snapshot).toMatchObject({
      toolUseId: 'call',
      callSeq: 12,
      session: 'one',
      shots: [{ state: 'available' }],
    })
    expect(card.snapshot).not.toHaveProperty('dispatched')
    expect(card.snapshot).not.toHaveProperty('outcome')
    expect(JSON.stringify(card)).not.toMatch(/consent|generation|privateRegions|pixels|\.sqlite/)
    const detail = '12/' + card.snapshot.ref + '/observation/detail/1'
    const proof = access.viewerProof(active, detail)
    const image = await read(detail, proof)
    expect(image.headers.get('cache-control')).toBe('no-store')
    expect(image.headers.get('x-agh-regions')).toBeTruthy()
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png())
    expect((await read(detail, proof)).status).toBe(404)
    expect((await read(detail, undefined, 'https://example.invalid')).status).toBe(404)
    expect((await read(detail.replace('12/', '13/'))).status).toBe(404)
    expect((await read(detail + '/other')).status).toBe(404)
    const expired = access.viewerProof(active, detail)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try {
      expect((await read(detail, expired)).status).toBe(404)
    } finally {
      clock.mockRestore()
    }
    const abandoned = access.viewerProof(active, detail)
    active = 'two'
    expect((await read(detail, abandoned)).status).toBe(404)
    expect((await read(detail)).status).toBe(404)
    active = 'one'
    owners.exec("UPDATE session_principal_ownership SET principal_id='other'")
    expect((await read(detail)).status).toBe(404)
    owners.exec("UPDATE session_principal_ownership SET principal_id='local'")
    log.exec(`UPDATE events SET actor='{"id":"other","org":"local"}'`)
    expect((await read(detail)).status).toBe(404)
    log.exec(`UPDATE events SET actor='{"id":"tester","org":"local"}'`)
    const disconnected = await read('watch')
    const orphan = access.viewerProof(active, detail)
    close()
    expect(await disconnected.text()).toBe('ready\n')
    close = access.listen(() => true, computerTransport('darwin'))
    await expect.poll(() => existsSync(join(dir, 'desktop-access.json'))).toBe(true)
    expect((await read(detail, orphan)).status).toBe(404)
    expect((await read(detail)).status).toBe(200)
    const watch = await read('watch')
    const pending = access.viewerProof(active, detail)
    access.revoke(access.snapshot().history[0].id)
    expect(await watch.text()).toBe('ready\n')
    await seedLegacy('next')
    log.exec(
      `INSERT INTO events VALUES ('one',14,'tool/call','next-id',x'6d61696e','model','{"id":"tester","org":"local"}','{"name":"computer_use","toolUseId":"next"}')`,
    )
    const next = await (await read('14')).json()
    const thumbnail = '14/' + next.snapshot.ref + '/observation/thumb/0'
    const renewed = await read(thumbnail)
    expect(renewed.status).toBe(200)
    expect(renewed.headers.has('x-agh-regions')).toBe(false)
    expect(Buffer.from(await renewed.arrayBuffer())).toEqual(png())
    expect((await read(detail, pending)).status).toBe(404)
    expect((await read(detail)).status).toBe(404)
    const db = new DatabaseSync(join(dir, 'mac-history', 'history.sqlite'))
    onTestFinished(() => db.close())
    const count = () => db.prepare('SELECT count(pixels) n FROM desktop_history').get()?.n
    route.sweep()
    expect(count()).toBe(1)
    db.exec('UPDATE desktop_history SET expires=1 WHERE pixels IS NOT NULL')
    route.sweep()
    expect(count()).toBe(0)
    expect((await read(thumbnail)).status).toBe(404)
    await seedLegacy('last')
    expect(count()).toBe(1)
    log.exec('DELETE FROM sessions')
    expect((await read('12')).status).toBe(404)
    route.sweep()
    expect(count()).toBe(0)
    await expect.poll(() => access.snapshot().history).toBeUndefined()
    await expect.poll(() => db.prepare('SELECT count(*) n FROM desktop_records').get()?.n).toBe(0)
  },
)
