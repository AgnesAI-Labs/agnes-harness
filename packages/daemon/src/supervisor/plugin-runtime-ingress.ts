import type { PackageAdminService } from '@agnes/daemon-admin/packages/index'
import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { CompositeTargetStore } from '@agnes/daemon-foundation/storage/composite-target-store'
import { rpcError } from '@agnes/protocol'
import type { WorkerPool } from './worker-pool.js'

/** Private Unix ingress for the trusted launcher; these capabilities never travel over Web RPC. */
export function registerPluginRuntimeIngress(
  ep: LocalEndpoint,
  pool: WorkerPool,
  transport: 'unix' | 'ws',
  profile: string,
  admin: PackageAdminService | undefined,
  store: CompositeTargetStore | undefined,
) {
  let streamWorkerGeneration: number | undefined
  let globalEpoch = 0
  const invalidate = (packageId?: string) => {
    if (packageId === undefined) globalEpoch++
    const worker = pool.businessWorker()
    if (worker && worker.generation === streamWorkerGeneration)
      void worker.link
        .command('profileStreams.invalidate', packageId === undefined ? { globalEpoch } : { packageId })
        .catch(() => undefined)
  }
  const release =
    transport === 'unix' && admin && store
      ? [
          admin.subscribeClientModules((event) => {
            if (event.profile === profile) invalidate(event.packageId)
          }),
          store.onDesired(() => invalidate()),
          store.onReport(() => invalidate()),
        ]
      : []
  const authorize = (call: Parameters<Parameters<LocalEndpoint['register']>[1]>[1]) => {
    if (transport !== 'unix' || call.conn.authKind !== 'local' || call.conn.credentialKind !== 'local')
      throw rpcError('CAPABILITY_DENIED')
  }
  ep.register('_agnes/v1/pluginRuntime.status', async (params, call) => {
    authorize(call)
    const link = await pool.acquireSharedWorker()
    return link.command('profileManaged.status', { packageId: (params as { packageId: string }).packageId })
  })
  ep.register('_agnes/v1/pluginStreams.endpoint', async (params, call) => {
    authorize(call)
    const origin = String((params as { origin: string }).origin),
      url = new URL(origin)
    if (
      url.origin !== origin ||
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    )
      throw rpcError('CAPABILITY_DENIED')
    const link = await pool.acquireSharedWorker()
    const selector =
      params && typeof params === 'object' && 'additive' in params ? params.additive : undefined
    if (selector !== undefined) {
      if (
        !admin?.authorizeAdditiveStream ||
        !store ||
        !selector ||
        typeof selector !== 'object' ||
        !('rowId' in selector) ||
        typeof selector.rowId !== 'string' ||
        !('revision' in selector) ||
        typeof selector.revision !== 'string' ||
        !('contentDigest' in selector) ||
        typeof selector.contentDigest !== 'string' ||
        !('bindingDigest' in selector) ||
        typeof selector.bindingDigest !== 'string' ||
        !('owner' in selector) ||
        typeof selector.owner !== 'string' ||
        !('name' in selector) ||
        typeof selector.name !== 'string'
      )
        throw rpcError('CAPABILITY_DENIED')
      const artifact = store.lastGood()
      const worker = pool.businessWorker()
      if (!artifact || worker?.link !== link) throw rpcError('CAPABILITY_DENIED')
      const { rowId, revision, contentDigest, bindingDigest, owner, name } = selector
      const authorizedEpoch = globalEpoch
      const additive = await admin.authorizeAdditiveStream({
        profile,
        rowId,
        revision,
        contentDigest,
        bindingDigest,
        owner,
        name,
      })
      const ack = store.acknowledged()
      if (
        pool.businessWorker()?.link !== link ||
        store.desired()?.digest !== artifact.digest ||
        store.lastGood()?.digest !== artifact.digest ||
        ack?.generation !== worker.generation ||
        ack.digest !== artifact.digest
      )
        throw rpcError('CAPABILITY_DENIED')
      call.signal.throwIfAborted()
      if (globalEpoch !== authorizedEpoch) throw rpcError('CAPABILITY_DENIED')
      streamWorkerGeneration = worker.generation
      // WorkerLink writes both this frame and invalidations synchronously to the same socket.
      return link.command('profileStreams.endpoint', {
        origin,
        additive: { ...additive, target: artifact.identity, name, globalEpoch: authorizedEpoch },
      })
    }
    return link.command('profileStreams.endpoint', { origin })
  })
  return () => {
    for (const stop of release) stop()
  }
}
