import { bindPermissionScope, reservePermissionTurn } from '@agnes/daemon-foundation/registry'
import type { Host, WorkspaceBinding } from '@agnes/host'
import { describe, expect, it, vi } from 'vitest'
import { workspaceBinding } from '../../daemon-foundation/test/workspace-authority.js'
import { type SessionEntry, SessionRegistry } from '../src/local/sessions.js'
import { openTestHost } from './host.js'

const actor = { id: 'tester', org: 'local', role: 'owner', deptPath: [], attrs: {} }

describe('SessionRegistry', () => {
  it('evicts a writer after lease takeover and lets the owner append after release', async () => {
    const h = await openTestHost()
    const reg = new SessionRegistry(h.host, { clock: Date.now })
    try {
      const o = { key: 'lease-reopen', cwd: h.dataDir }
      const live = await reg.open(o)
      const original = h.host.kernel.get(live.session.key)!
      const storage = original.d.log.storage
      await storage.release(original.key, original.writerRunId)
      await storage.open(original.key, { writerRunId: 'peer', ttlMs: 10000 })
      const item = { content: [{ type: 'text' as const, text: 'retry' }], actor: original.d.actor }
      await expect(original.enqueue('next-turn', item)).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
      await storage.release(original.key, 'peer')
      const replacement = await reg.open(o)
      expect(replacement).not.toBe(live)
      await h.host.kernel.get(original.key)!.enqueue('next-turn', item)
    } finally {
      await reg.closeAll()
      await h.close()
    }
  })
  it('decodes and forwards daemon workspace authority for opens and forks', async () => {
    const stopped = new Error('stop after capture')
    const accept = vi.fn(
      (envelope: Awaited<ReturnType<typeof workspaceBinding>>, expectedSessionKey: string) =>
        ({
          sessionKey: expectedSessionKey,
          workspaceId: envelope.workspaceId,
          authorityRevision: envelope.revision,
          canonicalRoot: envelope.canonicalRoot,
        }) as WorkspaceBinding,
    )
    const create = vi.fn<Host['createSession']>(async () => {
      throw stopped
    })
    const host = { acceptWorkspaceBinding: accept, createSession: create } as unknown as Host
    const reg = new SessionRegistry(host, { clock: () => Date.now(), pollMs: 5 })
    const canonicalRoot = '/workspace'
    const parentKey = 'agnes:binding:parent'
    const parentEnvelope = await workspaceBinding(parentKey, canonicalRoot)
    await expect(reg.open({ key: parentKey, cwd: canonicalRoot, binding: parentEnvelope })).rejects.toBe(
      stopped,
    )
    expect(accept).toHaveBeenCalledWith(parentEnvelope, parentKey)
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      key: parentKey,
      binding: { sessionKey: parentKey, canonicalRoot, authorityRevision: 1 },
    })
    expect(create.mock.calls[0]?.[0].binding).not.toBe(parentEnvelope)

    ;(reg as unknown as { entries: Map<string, SessionEntry> }).entries.set(parentKey, {
      session: {
        d: { cwd: canonicalRoot, log: {} },
        projectUI: vi.fn(async () => ({ opState: null })),
        scan: vi.fn(async () => [{ seq: 7, type: 'turn/end', data: { reason: 'completed' } }]),
      },
    } as unknown as SessionEntry)
    const childKey = 'agnes:binding:child'
    const childEnvelope = await workspaceBinding(childKey, canonicalRoot)
    await expect(reg.fork({ parent: parentKey, at: 7, childKey, binding: childEnvelope })).rejects.toBe(
      stopped,
    )
    expect(accept).toHaveBeenCalledWith(childEnvelope, childKey)
    expect(create.mock.calls.at(-1)?.[0]).toMatchObject({
      key: childKey,
      binding: { sessionKey: childKey, canonicalRoot, authorityRevision: 1 },
      parent: { key: parentKey, boundarySeq: 7 },
    })
    expect(create.mock.calls.at(-1)?.[0].binding).not.toBe(childEnvelope)
  })

  it('opens, finds, subscribes and rejects unknown keys', async () => {
    const h = await openTestHost()
    const reg = new SessionRegistry(h.host, { clock: () => Date.now(), pollMs: 5 })
    const e = await reg.open({ cwd: h.dataDir })
    expect(reg.get(e.key)).toBe(e)
    expect(e.generation).toBe(1)
    expect(() => reg.require('agnes:nope')).toThrow(/SESSION_NOT_FOUND/)
    const got: string[] = []
    const off = reg.subscribe(e.key, (ev) => got.push(ev.type))
    await e.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await new Promise((r) => setTimeout(r, 60))
    expect(got).toContain('session/start')
    off()
    await reg.closeAll()
    await h.close()
  })

  it('one throwing listener does not stop the others, or the tail behind them', async () => {
    // The fan-out was a bare loop, so a listener that threw skipped every listener after it and then
    // left the tail that called it as an unhandled rejection.
    const h = await openTestHost()
    const reg = new SessionRegistry(h.host, { clock: () => Date.now(), pollMs: 5 })
    const e = await reg.open({ cwd: h.dataDir })
    const before: number[] = []
    const after: number[] = []
    const unhandled: unknown[] = []
    const onUnhandled = (x: unknown): void => {
      unhandled.push(x)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      reg.subscribe(e.key, (ev) => before.push(ev.seq))
      reg.subscribe(e.key, () => {
        throw new Error('listener blew up')
      })
      reg.subscribe(e.key, (ev) => after.push(ev.seq))
      await e.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      await new Promise((r) => setTimeout(r, 80))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
    // The one registered after the thrower saw exactly what the one registered before it saw.
    expect(before.length).toBeGreaterThan(0)
    expect(after).toEqual(before)
    // Contained is not swallowed: the failures are on the entry, one per event the thrower saw.
    expect(e.listenerErrors).toHaveLength(before.length)
    expect((e.listenerErrors[0] as Error).message).toBe('listener blew up')
    // Not detached: it is still called on the next event, holes and all.
    expect(e.listeners.size).toBe(3)
    // The tail is alive, which is what a killed loop would not be.
    expect(e.tailError).toBeNull()
    await reg.closeAll()
    await h.close()
  })

  it('holds rows appended before the first subscriber instead of dropping them', async () => {
    const h = await openTestHost()
    const reg = new SessionRegistry(h.host, { clock: () => Date.now(), pollMs: 5 })
    // open() starts the tail at once, so session/start is normally read before any handler has
    // subscribed. Wait past several poll intervals with no subscriber, then subscribe.
    const e = await reg.open({ cwd: h.dataDir })
    await new Promise((r) => setTimeout(r, 40))
    expect(e.backlog.length).toBeGreaterThan(0)
    const got: number[] = []
    reg.subscribe(e.key, (ev) => got.push(ev.seq))
    expect(got[0]).toBe(1)
    expect(e.backlog).toHaveLength(0)
    await reg.closeAll()
    await h.close()
  })

  it('evicts a faulted session and admits its replacement independently of healthy keys', async () => {
    const h = await openTestHost()
    const reg = new SessionRegistry(h.host, { clock: Date.now })
    try {
      const broken = await reg.open({ key: 'broken', cwd: h.dataDir })
      const healthy = await reg.open({ key: 'healthy', cwd: h.dataDir })
      vi.spyOn(broken.session.d.log.storage, 'commit').mockRejectedValueOnce(new Error('unknown commit'))
      await expect(
        broken.session.enqueue('next-turn', { content: [{ type: 'text', text: 'input' }], actor }),
      ).rejects.toThrow()
      expect(reg.get(broken.key)).toBeUndefined()
      expect(reg.require(healthy.key)).toBe(healthy)
      const reopened = await reg.open({ key: broken.key, cwd: h.dataDir })
      expect(reopened.session).not.toBe(broken.session)
    } finally {
      await reg.closeAll()
      await h.close()
    }
  })

  it('closing a key stops its tail and forgets it', async () => {
    const h = await openTestHost()
    const reg = new SessionRegistry(h.host, { clock: () => Date.now(), pollMs: 5 })
    const e = await reg.open({ cwd: h.dataDir })
    await reg.close(e.key)
    expect(reg.get(e.key)).toBeUndefined()
    expect(reg.keys()).toEqual([])
    expect(e.ac.signal.aborted).toBe(true)
    await h.close()
  })

  it('deduplicates same-key creation retries and rejects changed parameters', async () => {
    const h = await openTestHost()
    const reg = new SessionRegistry(h.host, { clock: () => Date.now(), pollMs: 5 })
    const request = { key: 'agnes:retry:stable', cwd: h.dataDir }

    const [first, retry] = await Promise.all([reg.open(request), reg.open(request)])
    expect(retry).toBe(first)
    await expect(reg.open({ ...request, cwd: `${h.dataDir}/different` })).rejects.toMatchObject({
      data: { code: 'ID_CONFLICT' },
    })
    await expect(reg.open({ ...request, preset: 'changed' })).rejects.toMatchObject({
      data: { code: 'ID_CONFLICT' },
    })
    await expect(reg.open({ ...request, systemPromptAppend: 'different' })).rejects.toMatchObject({
      data: { code: 'ID_CONFLICT' },
    })

    await reg.closeAll()
    await h.close()
  })

  it('forwards permission to the Host and never merges opens that differ only in permission', async () => {
    let stop!: (error: Error) => void
    const create = vi.fn<Host['createSession']>(
      () =>
        new Promise((_resolve, reject) => {
          stop = reject
        }),
    )
    const reg = new SessionRegistry({ createSession: create } as unknown as Host, { clock: () => Date.now() })
    const request = { key: 'agnes:retry:permission', cwd: '/workspace', preset: 'standard' }

    const first = reg.open({ ...request, permission: 'full-access' })
    const retry = reg.open({ ...request, permission: 'full-access' })
    await expect(reg.open(request)).rejects.toMatchObject({ data: { code: 'ID_CONFLICT' } })
    await expect(reg.open({ ...request, permission: 'read-only' })).rejects.toMatchObject({
      data: { code: 'ID_CONFLICT' },
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      key: request.key,
      preset: 'standard',
      permission: 'full-access',
    })
    stop(new Error('stop after capture'))
    await expect(first).rejects.toThrow('stop after capture')
    await expect(retry).rejects.toThrow('stop after capture')

    // An omitted permission is the same deployment-default request as explicit default.
    const omitted = reg.open(request)
    const followed = reg.open({ ...request, permission: 'default' })
    stop(new Error('stop after capture'))
    await expect(omitted).rejects.toThrow('stop after capture')
    await expect(followed).rejects.toThrow('stop after capture')
    expect(create.mock.calls[1]?.[0]).toHaveProperty('permission', 'default')

    // A live session conflicts only with a named level it does not run under.
    ;(reg as unknown as { entries: Map<string, SessionEntry> }).entries.set(request.key, {
      session: { d: { cwd: '/workspace' }, preset: { name: 'standard', permission: 'workspace-write' } },
    } as unknown as SessionEntry)
    await expect(reg.open({ ...request, permission: 'full-access' })).rejects.toMatchObject({
      data: { code: 'ID_CONFLICT' },
    })
    const live = reg.get(request.key)
    expect(await reg.open({ ...request, permission: 'workspace-write' })).toBe(live)
    expect(await reg.open({ ...request, permission: 'default' })).toBe(live)
    expect(await reg.open(request)).toBe(live)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('reports private occupancy for a reserved permission-scoped turn even while get() hides it', () => {
    const host = { createSession: vi.fn() } as unknown as Host
    const reg = new SessionRegistry(host, { clock: () => 0 })
    const ownerConn = {}
    bindPermissionScope(ownerConn, reg.permissionScope)
    const key = 'agnes:scoped:busy'
    expect(reg.isBusy(key)).toBe(false)
    const release = reservePermissionTurn(key, ownerConn)
    try {
      expect(reg.get(key)).toBeUndefined()
      expect(reg.isBusy(key)).toBe(true)
    } finally {
      release()
    }
    expect(reg.isBusy(key)).toBe(false)
  })
})
