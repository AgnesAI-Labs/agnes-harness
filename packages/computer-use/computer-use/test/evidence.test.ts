import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { syntheticCall as call } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { createDesktopEvidence } from '../src/runtime/evidence.js'
import { historyIndex } from '../src/runtime/history-index.js'
import { projectDesktopRecord } from '../src/runtime/record.js'

const image = () =>
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
const signal = new AbortController().signal
const step = {
  toolUseId: 'private-invocation',
  operationId: 'operation',
  actionId: 'action',
  phase: 'before',
  observation: 'snapshot',
  geometryRevision: 1,
  grantRevision: 2,
  controlEpoch: 1,
  appIdentity: 'private-application',
  targetDigest: 'bound-window',
} as const

it('retains only authorized masked pixels, seals ownership and consumes each delivery once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-evidence-'))
  const file = join(dir, 'private.db')
  let db = new DatabaseSync(file)
  let now = 1000
  let visible = true
  let revision = 1
  const key = randomBytes(32)
  const open = () =>
    createDesktopEvidence({
      db,
      key,
      now: () => now,
      visible: () => visible,
      authorize: () => ({
        revision,
        grantRevision: 2,
        historyScreenshots: true,
        readPixels: true,
        retentionMs: 60000,
      }),
    })
  try {
    let history = open()
    const source = image()
    await history.record(call, step, async () => source, signal)
    expect(source.every((b) => b === 0)).toBe(true)
    await history.record(
      call,
      step,
      async () => {
        throw new Error('duplicate')
      },
      signal,
    )
    const [shot] = await history.list(call, step.toolUseId)
    expect(shot).toMatchObject({ state: 'available', phase: 'before' })
    expect(await history.list({ ...call, lane: 'wrong' }, step.toolUseId)).toEqual([])
    db.close()
    const disk = readFileSync(file)
    expect(disk.includes('private-')).toBe(false)
    expect(disk.includes(image())).toBe(false)
    db = new DatabaseSync(file)
    history = open()
    expect(await history.list(call, step.toolUseId)).toEqual([shot])
    const index = historyIndex(db, key)
    for (const dispatched of [true, false, undefined]) {
      const toolUseId = `write-${dispatched}`
      const owner = { ...call, toolUseId }
      index.settle(owner, toolUseId, 'invoke', dispatched)
      // A later duplicate cannot replace an uncertain record with a successful one.
      index.settle(owner, toolUseId, 'invoke', true)
      const entry = index.resolve(owner.session, toolUseId)
      if (!entry) throw Error('missing sealed entry')
      const { record } = entry
      const view = await projectDesktopRecord(history, owner, toolUseId, () => ({ ...record, callSeq: 13 }))
      for (const value of [record, view.snapshot]) {
        expect(value).not.toHaveProperty('outcome')
        if (dispatched === undefined) expect(value).not.toHaveProperty('dispatched')
        else expect(value.dispatched).toBe(dispatched)
      }
    }
    const record = {
      toolUseId: step.toolUseId,
      operationId: step.operationId,
      actionId: step.actionId,
      callSeq: 12,
      ref: 'opaque',
      revision: 1,
      way: 'background',
      dispatched: true,
      title: 'Edit text',
    } as const
    let current = { ...record, revision: 1 }
    const project = () => projectDesktopRecord(history, call, step.toolUseId, () => current)
    const view = await project()
    expect(view.fill.payload).toEqual({
      title: 'Edit text',
      desktopRecord: { v: 1, ref: 'opaque', revision: 1 },
    })
    expect(view.snapshot.dispatched).toBe(true)
    expect(view.snapshot).not.toHaveProperty('outcome')
    expect(view.snapshot.shots).toEqual([{ state: 'available', phase: 'before', expiresAt: shot.expiresAt }])
    expect(JSON.stringify(view)).not.toContain(shot.id)
    const selection = { phase: 'before', variant: 'thumb', markers: false } as const
    expect(Buffer.from((await view.read(selection, signal)).bytes)).toEqual(image())
    await expect(view.read({ ...selection, phase: 'after' }, signal)).rejects.toThrow()
    current = { ...record, revision: 2 }
    await expect(view.read(selection, signal)).rejects.toThrow()
    await expect(
      projectDesktopRecord(history, call, step.toolUseId, () => ({ ...record, actionId: 'other' })),
    ).rejects.toThrow()
    const ticket = history.issue(call, shot.id, 'thumb')
    const response = history.redeem(call, ticket, signal)
    expect(response.headers['Cache-Control']).toBe('no-store')
    expect(Buffer.from(response.bytes)).toEqual(image())
    expect(() => history.redeem(call, ticket, signal)).toThrow()
    await expect(history.fetch({ ...call, actor: 'other' }, shot.id, 'detail', signal)).rejects.toThrow()
    const revoked = history.issue(call, shot.id, 'detail')
    visible = false
    expect(() => history.redeem(call, revoked, signal)).toThrow()
    await expect(history.list(call, step.toolUseId)).rejects.toThrow()
    visible = true
    const pending = history.issue(call, shot.id, 'thumb')
    await history.invalidate(call, revision)
    revision++
    expect(() => history.redeem(call, pending, signal)).toThrow()
    expect(await history.list(call, step.toolUseId)).toMatchObject([{ state: 'revoked' }])
    await history.record(call, { ...step, phase: 'after' }, async () => image(), signal)
    const last = (await history.list(call, step.toolUseId))[1]
    now += 60001
    await expect(history.fetch(call, last.id, 'detail', signal)).rejects.toThrow()
    expect(await history.list(call, step.toolUseId)).toMatchObject([
      { state: 'revoked' },
      { state: 'expired' },
    ])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('skips capture without independent consent and discards bytes if revoked during capture', async () => {
  const db = new DatabaseSync(':memory:')
  let allowed = false
  let captured = false
  const history = createDesktopEvidence({
    db,
    key: randomBytes(32),
    visible: () => true,
    authorize: () => ({ revision: 1, grantRevision: 2, historyScreenshots: allowed, readPixels: true }),
  })
  try {
    const bytes = image()
    const take = async () => {
      captured = true
      allowed = false
      return bytes
    }
    await history.record(call, step, take, signal)
    expect(captured).toBe(false)
    allowed = true
    await history.record(call, { ...step, phase: 'after' }, take, signal)
    expect(captured).toBe(true)
    expect(bytes.every((v) => v === 0)).toBe(true)
    expect(await history.list(call, step.toolUseId)).toMatchObject([
      { state: 'not_authorized' },
      { state: 'revoked' },
    ])
  } finally {
    db.close()
  }
})
