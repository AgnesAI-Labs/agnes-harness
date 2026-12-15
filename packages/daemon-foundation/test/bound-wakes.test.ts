import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PluginWakeBinding } from '@agnes/host-extensions/profile/wakes'
import { type NavigationCardPayload, rpcError } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { BoundWakeService, deliverBoundWake } from '../src/jobs/bound-wakes.js'
import { JobsRepo } from '../src/jobs/repo.js'
import { JobsService } from '../src/jobs/service.js'
import { sqliteTables } from './sqlite-tables.js'

const binding: PluginWakeBinding = {
  bindingId: 'target',
  producerOwner: 'plugin/0123456789abcdef',
  producerIntegrity: 'snapshot',
  profileId: 'default',
  activationId: 'epoch',
  sessionId: 'original',
  laneId: 'analysis',
  generationId: 'gen-one',
  actorId: 'operator',
}
const input = {
  target: { bindingId: 'target' },
  idempotencyKey: 'operation-one/result-one',
  event: { name: 'report.done', summary: 'Synthetic report finished', data: { result: 'done' } },
}

function sampleNavigationCard(id = 'report-card'): NavigationCardPayload {
  return {
    surface: {
      id,
      revision: 1,
      title: 'Synthetic Report',
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'summary',
          kind: 'detail-card',
          dataKey: 'summary',
          fields: [{ key: 'status', label: 'Status' }],
        },
      ],
      data: { summary: { status: 'Ready' } },
      actions: [],
    },
    navigation: {
      label: 'Open Report',
      pageId: 'reports.detail',
      selection: { reportId: id },
    },
  }
}

describe('durable bound notifications', () => {
  it('reuses jobs across enqueue/claim/input/settle crashes and binds the original target', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agh-bound-wake-'))
    let now = 1000,
      active = true
    let tables = sqliteTables(join(directory, 'jobs.sqlite'))
    const resolve = async (bindingId: string, credential: unknown) => {
      if (credential !== 'producer' || bindingId !== binding.bindingId) throw rpcError('CAPABILITY_DENIED')
      return { binding, active }
    }
    const make = (profileHash = 'profile') => {
      const repo = new JobsRepo(tables.table('jobs'), () => now)
      return {
        repo,
        service: new BoundWakeService({ repo, profileHash, clock: () => now, resolve }),
      }
    }
    let { repo, service } = make()
    try {
      const queued = await service.enqueue(input, 'producer')
      expect(queued.state).toBe('queued')
      expect(await service.enqueue(input, 'producer')).toEqual(queued)
      await expect(
        service.enqueue({ ...input, event: { ...input.event, summary: 'Changed' } }, 'producer'),
      ).rejects.toMatchObject({ data: { reason: 'JOB_IDENTITY_CONFLICT' } })
      await expect(
        service.enqueue({ ...input, sessionId: 'forged' } as never, 'producer'),
      ).rejects.toMatchObject({ data: { code: 'INVALID_PARAMS' } })
      await expect(service.read(queued.wakeId, 'other-owner')).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      repo.claimDue(now, 'dead-owner', 10, 1)
      await tables.close()
      tables = sqliteTables(join(directory, 'jobs.sqlite'))
      ;({ repo, service } = make())
      now += 11
      repo.reclaimStalled(now, 5)
      const committed = new Map<string, number>()
      let crashAfterInput = true
      const dispatch = (job: ReturnType<JobsRepo['claimDue']>[number]) =>
        deliverBoundWake(job, new AbortController().signal, {
          requireTarget: async () => {
            if (!active) throw rpcError('CAPABILITY_DENIED')
            return binding
          },
          deliver: async (target, commandId, event) => {
            expect(target).toMatchObject({
              sessionId: 'original',
              laneId: 'analysis',
              generationId: 'gen-one',
            })
            expect(event.name).toBe('report.done')
            if (!committed.has(commandId)) committed.set(commandId, 42)
            if (crashAfterInput) {
              crashAfterInput = false
              throw new Error('lost reply after input commit')
            }
            return committed.get(commandId)!
          },
        })
      let job = repo.claimDue(now, 'first', 10, 1)[0]!
      await expect(dispatch(job)).rejects.toThrow('lost reply')
      await tables.close()
      tables = sqliteTables(join(directory, 'jobs.sqlite'))
      ;({ repo, service } = make())
      now += 11
      repo.reclaimStalled(now, 5)
      job = repo.claimDue(now, 'second', 10, 1)[0]!
      const outcome = await dispatch(job)
      expect(outcome).toMatchObject({ reason: 'delivered', seq: 42 })
      repo.settle(job.idempotencyKey, { status: 'completed', result: outcome })
      expect(committed.size).toBe(1)
      expect(await service.read(queued.wakeId, 'producer')).toMatchObject({ state: 'delivered' })
      ;({ repo, service } = make('changed-profile-settings'))
      expect(await service.enqueue(input, 'producer')).toMatchObject({ state: 'delivered' })
      active = false
      expect(await service.enqueue({ ...input, idempotencyKey: 'revoked' }, 'producer')).toMatchObject({
        state: 'refused',
      })
      expect(await service.enqueue(input, 'producer')).toMatchObject({ state: 'delivered' })
    } finally {
      await tables.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
  it('refuses revocation at claim/delivery and never allows notification payloads through arbitrary jobs enqueue', async () => {
    const tables = sqliteTables(),
      repo = new JobsRepo(tables.table('jobs'), () => 1000)
    const service = new BoundWakeService({
      repo,
      profileHash: 'profile',
      clock: () => 1000,
      resolve: async () => ({ binding, active: true }),
    })
    try {
      const receipt = await service.enqueue(input, 'producer'),
        job = repo.get(receipt.wakeId)!
      expect(
        await deliverBoundWake(job, new AbortController().signal, {
          requireTarget: async () => {
            throw rpcError('CAPABILITY_DENIED')
          },
          deliver: async () => {
            throw new Error('must never deliver')
          },
        }),
      ).toEqual({ reason: 'refused', code: 'TARGET_REVOKED' })
      expect(
        await deliverBoundWake(job, new AbortController().signal, {
          requireTarget: async () => binding,
          deliver: async () => {
            throw rpcError('CAPABILITY_DENIED')
          },
        }),
      ).toEqual({ reason: 'refused', code: 'TARGET_REVOKED' })
      const jobs = new JobsService({ repo, profileHash: 'profile', clock: () => 1000 })
      await expect(
        jobs.enqueue(
          { idempotencyKey: 'forged', sessionKey: 'other', payload: job.payload, schedule: { kind: 'once' } },
          { local: true },
        ),
      ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    } finally {
      await tables.close()
    }
  })

  it('validates, preserves wakeId, omits absent navigationCard, and delivers or safely ignores cards', async () => {
    const tables = sqliteTables()
    const repo = new JobsRepo(tables.table('jobs'), () => 1000)
    const service = new BoundWakeService({
      repo,
      profileHash: 'profile',
      clock: () => 1000,
      resolve: async () => ({ binding, active: true }),
    })
    const card = sampleNavigationCard('wake-card-1')
    try {
      // Without navigationCard: payload omits navigationCard key entirely.
      const plain = await service.enqueue({ ...input, idempotencyKey: 'plain-key' }, 'producer')
      const plainJob = repo.get(plain.wakeId)
      if (!plainJob) throw new Error('missing plain wake job')
      expect(
        'pluginNotification' in plainJob.payload && plainJob.payload.pluginNotification,
      ).not.toHaveProperty('navigationCard')
      let seenPlainCard: NavigationCardPayload | undefined = card
      expect(
        await deliverBoundWake(plainJob, new AbortController().signal, {
          requireTarget: async () => binding,
          deliver: async (_target, _cmd, _event, _signal, deliveredCard) => {
            seenPlainCard = deliveredCard
            return 11
          },
        }),
      ).toEqual({ reason: 'delivered', seq: 11 })
      expect(seenPlainCard).toBeUndefined()

      // Same idempotencyKey with a navigationCard produces the exact same wakeId hash and conflicts with plain.
      await expect(
        service.enqueue({ ...input, idempotencyKey: 'plain-key', navigationCard: card }, 'producer'),
      ).rejects.toMatchObject({ data: { reason: 'JOB_IDENTITY_CONFLICT' } })

      // With valid navigationCard: enqueues cleanly, retries idempotently, and delivers the parsed card.
      const withCard = await service.enqueue(
        { ...input, idempotencyKey: 'card-key', navigationCard: card },
        'producer',
      )
      expect(
        await service.enqueue({ ...input, idempotencyKey: 'card-key', navigationCard: card }, 'producer'),
      ).toEqual(withCard)
      const cardJob = repo.get(withCard.wakeId)
      if (!cardJob) throw new Error('missing card wake job')
      let deliveredCard: NavigationCardPayload | undefined
      expect(
        await deliverBoundWake(cardJob, new AbortController().signal, {
          requireTarget: async () => binding,
          deliver: async (_target, _cmd, _event, _signal, navCard) => {
            deliveredCard = navCard
            return 12
          },
        }),
      ).toEqual({ reason: 'delivered', seq: 12 })
      expect(deliveredCard).toEqual(card)

      // Invalid navigationCard payloads (schema-valid UiSurface that fail card rules) are rejected on enqueue.
      const invalidWorkbench: NavigationCardPayload = {
        ...card,
        surface: { ...card.surface, placement: { inline: true, workbench: true } },
      }
      await expect(
        service.enqueue(
          { ...input, idempotencyKey: 'bad-placement', navigationCard: invalidWorkbench },
          'producer',
        ),
      ).rejects.toMatchObject({
        data: { code: 'INVALID_PARAMS', reason: expect.stringContaining('inline-only') },
      })
      const invalidSecret: NavigationCardPayload = {
        ...card,
        navigation: { ...card.navigation, selection: { access_token: 'sensitive-value' } },
      }
      await expect(
        service.enqueue(
          { ...input, idempotencyKey: 'bad-secret', navigationCard: invalidSecret },
          'producer',
        ),
      ).rejects.toMatchObject({
        data: { code: 'INVALID_PARAMS', reason: expect.stringContaining('credential') },
      })

      // Damaged queued job with invalid navigationCard still delivers the wake (drops only the card).
      const damagedJob = {
        ...cardJob,
        payload: {
          pluginNotification: {
            ...('pluginNotification' in cardJob.payload ? cardJob.payload.pluginNotification : {}),
            navigationCard: invalidWorkbench,
          },
        },
      } as typeof cardJob
      let damagedDeliveredCard: NavigationCardPayload | undefined = card
      expect(
        await deliverBoundWake(damagedJob, new AbortController().signal, {
          requireTarget: async () => binding,
          deliver: async (_target, _cmd, _event, _signal, navCard) => {
            damagedDeliveredCard = navCard
            return 13
          },
        }),
      ).toEqual({ reason: 'delivered', seq: 13 })
      expect(damagedDeliveredCard).toBeUndefined()
    } finally {
      await tables.close()
    }
  })
})
