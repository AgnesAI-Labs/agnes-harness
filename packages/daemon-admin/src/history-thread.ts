import { Worker } from 'node:worker_threads'
import { HistoryIndexError, type HistoryPage } from '@agnes/history-index'
import { rpcError } from '@agnes/protocol'
import type { AdminHistoryParams } from '@agnes/protocol/gen/app-server'
import type { HistoryRead, HistoryReply } from './history-worker.js'

export function createBundledHistoryThread(dataDir: string) {
  const url = (import.meta as ImportMeta & { readonly AGNES_HISTORY_WORKER_URL?: string })
    .AGNES_HISTORY_WORKER_URL
  if (url === undefined) return undefined
  if (!/^data:text\/javascript;base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) throw new HistoryIndexError('INDEX')
  return createHistoryThread(
    dataDir,
    (dir) => new Worker(new URL(url), { workerData: dir, env: {}, execArgv: [] }),
  )
}

const historyCodes = new Set<HistoryIndexError['code']>([
  'LEDGER',
  'INDEX',
  'INVALID_QUERY',
  'INVALID_REQUEST',
  'STALE_CURSOR',
  'INVALID_CURSOR',
  'MULTIPLE_OWNERS',
  'DENIED',
  'NOT_FOUND',
  'UNMOUNTED',
  'FAILED',
])

type Paths = () => Promise<readonly string[]>
type Job = {
  input: AdminHistoryParams
  paths: Paths
  flag: Int32Array<SharedArrayBuffer>
  resolve(page: HistoryPage): void
  reject(error: unknown): void
  detach(): void
}

function snapshot({
  query,
  title,
  workspace,
  workspaceMatch,
  cursor,
}: AdminHistoryParams): AdminHistoryParams {
  return {
    query,
    title,
    workspace,
    ...(workspaceMatch === undefined ? {} : { workspaceMatch }),
    ...(cursor === undefined ? {} : { cursor }),
  }
}

function connect(worker: Worker, disconnected: () => void) {
  let pending: { id: number; resolve(page: HistoryPage): void; reject(error: unknown): void } | undefined
  function receive(reply: HistoryReply) {
    if (!pending || reply?.id !== pending.id) return
    const current = pending
    pending = undefined
    if ('page' in reply) current.resolve(reply.page)
    else current.reject(new HistoryIndexError(historyCodes.has(reply.code) ? reply.code : 'INDEX'))
  }
  function stop() {
    void worker.terminate()
  }
  const exited = new Promise<void>((resolve) => {
    worker.on('message', receive).on('error', stop).on('messageerror', stop)
    worker.once('exit', () => {
      worker.off('message', receive).off('error', stop).off('messageerror', stop)
      disconnected()
      pending?.reject(new HistoryIndexError('INDEX'))
      pending = undefined
      resolve()
    })
  })
  return {
    read(request: HistoryRead) {
      return new Promise<HistoryPage>((resolve, reject) => {
        pending = { id: request.id, resolve, reject }
        try {
          worker.postMessage(request)
        } catch {
          pending = undefined
          reject(new HistoryIndexError('INDEX'))
        }
      })
    },
    async close() {
      const timeout = setTimeout(stop, 5000).unref()
      try {
        worker.postMessage(null)
      } catch {
        stop()
      }
      await exited
      clearTimeout(timeout)
    },
  }
}

export function createHistoryThread(dataDir: string, spawn: (dataDir: string) => Worker) {
  const queue: Job[] = []
  let active: Job | undefined
  let channel: ReturnType<typeof connect> | undefined
  let closing: Promise<void> | undefined
  let sequence = 0

  function reader() {
    try {
      channel ??= connect(spawn(dataDir), () => {
        channel = undefined
      })
      return channel
    } catch {
      throw new HistoryIndexError('INDEX')
    }
  }

  async function drain() {
    if (active || closing) return
    for (let job = queue.shift(); job; job = queue.shift()) {
      active = job
      try {
        const paths = [...(await job.paths())]
        if (Atomics.load(job.flag, 0)) continue
        const page = await reader().read({ id: ++sequence, input: job.input, paths, cancel: job.flag.buffer })
        if (Atomics.load(job.flag, 0)) continue
        const current = new Set(await job.paths())
        if (current.size !== new Set(paths).size || paths.some((path) => !current.has(path)))
          throw new HistoryIndexError('DENIED')
        job.resolve(page)
      } catch (error) {
        job.reject(error)
      } finally {
        job.detach()
        active = undefined
      }
    }
  }

  function cancel(job: Job, code: 'DENIED' | 'INDEX') {
    Atomics.store(job.flag, 0, 1)
    job.detach()
    job.reject(new HistoryIndexError(code))
  }

  return {
    search(input: AdminHistoryParams, paths: Paths, signal?: AbortSignal): Promise<HistoryPage> {
      if (signal?.aborted || 'view' in input) return Promise.reject(new HistoryIndexError('DENIED'))
      if (closing) return Promise.reject(new HistoryIndexError('INDEX'))
      if (queue.length >= 8) return Promise.reject(rpcError('OVERLOADED'))
      return new Promise((resolve, reject) => {
        const job: Job = {
          input: snapshot(input),
          paths,
          resolve,
          reject,
          flag: new Int32Array(new SharedArrayBuffer(4)),
          detach: () => signal?.removeEventListener('abort', abort),
        }
        function abort() {
          const index = queue.indexOf(job)
          if (index >= 0) queue.splice(index, 1)
          cancel(job, 'DENIED')
        }
        signal?.addEventListener('abort', abort, { once: true })
        queue.push(job)
        void drain()
      })
    },
    close(): Promise<void> {
      if (closing) return closing
      if (active) cancel(active, 'INDEX')
      for (const job of queue.splice(0)) cancel(job, 'INDEX')
      closing = channel?.close() ?? Promise.resolve()
      return closing
    },
  }
}
