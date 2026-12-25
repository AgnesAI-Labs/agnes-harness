import { getEventListeners } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { HistoryIndexError } from '@agnes/history-index'
import { buildSync } from 'esbuild'
import { assert, expect, it, onTestFinished, vi } from 'vitest'

const query = { query: 'needle', title: '', workspace: '' }
const denied = { code: 'DENIED' }
const unavailable = { code: 'INDEX' }

function gate() {
  let open = () => {}
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, wait }
}

async function fixture(setup?: (worker: Worker) => void) {
  const { createHistoryThread } = await import('../src/history-thread.js')
  const { outputFiles } = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/history-worker.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  const bundle = outputFiles[0]
  assert(bundle)
  const url = new URL(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString('base64')}`)
  const dataDir = mkdtempSync(join(tmpdir(), 'agh-history-thread-'))
  const workspace = join(dataDir, 'allowed')
  const paths = async () => [workspace]
  const workers: Worker[] = []
  const thread = createHistoryThread(dataDir, (dir) => {
    const worker = new Worker(url, { workerData: dir, env: {}, execArgv: [] })
    workers.push(worker)
    setup?.(worker)
    return worker
  })
  onTestFinished(async () => {
    try {
      await thread.close()
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()))
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
  mkdirSync(join(dataDir, 'tables'))
  using db = new DatabaseSync(join(dataDir, 'sessions.db'))
  db.exec(`CREATE TABLE events(session_key,seq,ts,id,type,origin,trust,source_event_seqs,data);
    CREATE TABLE sessions(session_key PRIMARY KEY,parent_key,created_at);
    INSERT INTO sessions VALUES('one',NULL,'t');
    INSERT INTO events VALUES('one',1,'t','a','session/start','system','trusted',NULL,'{"key":"one"}');
    INSERT INTO events VALUES('one',2,'t','b','user/message','user','untrusted',NULL,'{"text":"needle"}')`)
  using side = new DatabaseSync(join(dataDir, 'tables/daemon.db'))
  side.exec('CREATE TABLE session_workspaces(session_key,cwd,title)')
  side.prepare("INSERT INTO session_workspaces VALUES('one',?,'first')").run(workspace)
  return { thread, workers, paths, workspace, dataDir }
}

it('refuses stale admin results at delivery, recovers on fresh grants and awaits worker shutdown', async () => {
  const { LocalEndpoint } = await import('@agnes/daemon-foundation/local/endpoint')
  let onReply = () => {}
  const { thread, workers, workspace, dataDir } = await fixture((worker) => {
    worker.on('message', () => onReply())
  })
  vi.doMock('../src/history-thread.js', () => ({ createBundledHistoryThread: () => thread }))
  onTestFinished(() => {
    vi.doUnmock('../src/history-thread.js')
  })
  const { createAppServerAdmin } = await import('../src/app-server.js')
  const endpoint = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
  onTestFinished(() => endpoint.close())
  let closeReader: (() => void | Promise<void>) | undefined
  let scope = [workspace]
  const historyPaths = vi.fn(async () => scope)
  const admin = createAppServerAdmin({
    home: dataDir,
    dataDir,
    profileDir: dataDir,
    resolveProfile: async () => {
      throw new Error('unused')
    },
    workspaces: async () => ({ items: [] }),
    historyPaths,
    historyAuditView: async () => undefined,
    ownHistoryReader: (close) => {
      closeReader = close
    },
  })
  const search = async (signal = new AbortController().signal) => {
    const handle = await admin.bindHistoryAudit({ conn: endpoint.conn, clock: Date.now, signal })
    return admin.history(query, handle)
  }
  const closed = { data: { code: 'INVALID_PARAMS', reason: 'INDEX' } }
  for (const change of ['revoke', 'principal', 'directory', 'close']) {
    expect((await search()).items.map((item) => item.sessionId)).toEqual(['one'])
    const ready = gate()
    const release = gate()
    onReply = () => {
      historyPaths.mockImplementationOnce(async () => {
        ready.open()
        await release.wait
        return scope
      })
    }
    const controller = new AbortController()
    const pending = search(controller.signal)
    await Promise.race([ready.wait, pending])
    onReply = () => {}
    if (change === 'revoke') controller.abort()
    if (change === 'principal') endpoint.establishPrincipal('other')
    if (change === 'directory') scope = []
    const closing = change === 'close' ? closeReader?.() : undefined
    release.open()
    await expect(pending).rejects.toMatchObject(
      change === 'close' ? closed : { data: { code: 'CAPABILITY_DENIED' } },
    )
    await closing
    scope = [workspace]
    endpoint.establishPrincipal('local')
  }
  expect(workers.map((worker) => worker.threadId)).toEqual([-1])
  await expect(search()).rejects.toMatchObject(closed)
})

it('isolates ordinary reads, snapshots only query fields and retries safe reader failures', async () => {
  const { thread, workers, paths } = await fixture()
  const audit = { ...query, view: undefined }
  const forbidden = vi.fn(paths)
  await expect(thread.search(audit, forbidden)).rejects.toMatchObject(denied)
  await expect(thread.search(query, forbidden, AbortSignal.abort())).rejects.toMatchObject(denied)
  expect(forbidden).not.toHaveBeenCalled()
  expect(workers).toHaveLength(0)
  const input = { ...query, connection: () => {}, credential: 'private' }
  const first = thread.search(input, paths)
  input.query = 'changed'
  expect((await first).items.map((row) => row.sessionId)).toEqual(['one'])
  await expect(thread.search({ ...query, cursor: 'bad' }, paths)).rejects.toMatchObject({
    code: 'INVALID_CURSOR',
  })
  expect((await thread.search(query, async () => [])).items).toEqual([])
  expect((await thread.search(query, paths)).items).toHaveLength(1)
  expect(workers).toHaveLength(1)
})

it('rejects audit input on the worker and keeps unknown errors private on both sides', async () => {
  const replies: unknown[] = []
  const { thread, paths } = await fixture((worker) => {
    worker.on('message', (reply) => replies.push(reply))
    const send = worker.postMessage.bind(worker)
    vi.spyOn(worker, 'postMessage')
      .mockImplementationOnce((request) => send({ ...request, input: { ...query, view: {} } }))
      .mockImplementationOnce((request) => send({ ...request, input: {} }))
      .mockImplementationOnce(({ id }) => {
        worker.emit('message', { id, code: 'private failure' })
      })
  })
  await expect(thread.search(query, paths)).rejects.toMatchObject(denied)
  await expect(thread.search(query, paths)).rejects.toMatchObject(unavailable)
  expect(replies).toEqual([
    { id: expect.any(Number), ...denied },
    { id: expect.any(Number), ...unavailable },
  ])
  await expect(thread.search(query, paths)).rejects.toMatchObject(unavailable)
  expect((await thread.search(query, paths)).items).toHaveLength(1)
})

it('requires the same workspace set and a current grant before delivery', async () => {
  const { thread, paths, workspace } = await fixture()
  const revoked = new Error('revoked')
  const check = vi.fn(paths).mockRejectedValueOnce(revoked)
  await expect(thread.search(query, check)).rejects.toBe(revoked)
  check.mockResolvedValueOnce([workspace]).mockRejectedValueOnce(revoked)
  await expect(thread.search(query, check)).rejects.toBe(revoked)
  const scope = [workspace]
  check.mockResolvedValueOnce(scope).mockImplementationOnce(async () => {
    scope.length = 0
    return scope
  })
  await expect(thread.search(query, check)).rejects.toMatchObject(denied)
  check.mockResolvedValueOnce([])
  await expect(thread.search(query, check)).rejects.toMatchObject(denied)
  check.mockResolvedValueOnce([workspace, '/other']).mockResolvedValueOnce(['/other', workspace, workspace])
  expect((await thread.search(query, check)).items).toHaveLength(1)
})

it('reserves one active slot, frees cancelled waiters immediately and closes without waiting for discovery', async () => {
  const { thread, workers, paths } = await fixture()
  const hold = gate()
  const queued = vi.fn(paths)
  const controller = new AbortController()
  const active = thread.search(query, async () => {
    await hold.wait
    return paths()
  })
  const cancelled = thread.search(query, queued, controller.signal)
  const waiting = Array.from({ length: 7 }, () => thread.search(query, queued))
  const pending = Promise.allSettled([active, cancelled, ...waiting])
  await expect(thread.search(query, queued)).rejects.toMatchObject({ data: { code: 'OVERLOADED' } })
  controller.abort()
  const replacement = new AbortController()
  const admitted = thread.search(query, queued, replacement.signal)
  replacement.abort()
  await expect(admitted).rejects.toMatchObject(denied)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  expect(queued).not.toHaveBeenCalled()
  await Promise.all([thread.close(), thread.close()])
  hold.open()
  const closed = { status: 'rejected', reason: unavailable }
  expect(await pending).toMatchObject([
    closed,
    { status: 'rejected', reason: denied },
    ...waiting.map(() => closed),
  ])
  await expect(thread.search(query, queued)).rejects.toMatchObject(unavailable)
  expect(queued).not.toHaveBeenCalled()
  expect(workers).toHaveLength(0)
})

it('closes a busy worker before resolving the lifetime and removes abort listeners', async () => {
  const posted = gate()
  const { thread, workers, paths } = await fixture((worker) => {
    const send = worker.postMessage.bind(worker)
    vi.spyOn(worker, 'postMessage').mockImplementationOnce((request) => {
      send(request)
      posted.open()
    })
  })
  const controller = new AbortController()
  const active = thread.search(query, paths, controller.signal)
  await posted.wait
  await Promise.all([thread.close(), thread.close(), expect(active).rejects.toMatchObject(unavailable)])
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  expect(workers.map((worker) => worker.threadId)).toEqual([-1])
})

it('marks an in-flight read, drains its refusal and never delivers a stale reply to the next job', async () => {
  const posted = gate()
  const release = gate()
  const replies: unknown[] = []
  const { thread, paths, workers } = await fixture((worker) => {
    worker.on('message', (reply) => replies.push(reply))
    const send = worker.postMessage.bind(worker)
    vi.spyOn(worker, 'postMessage')
      .mockImplementationOnce((message) => {
        posted.open()
        void release.wait.then(() => send(message))
      })
      .mockImplementationOnce((message) => {
        worker.emit('message', replies[0])
        send(message)
      })
  })
  const controller = new AbortController()
  const first = thread.search(query, paths, controller.signal)
  await posted.wait
  controller.abort()
  await expect(first).rejects.toMatchObject(denied)
  const nextPaths = vi.fn(paths)
  const second = thread.search(query, nextPaths)
  expect(nextPaths).not.toHaveBeenCalled()
  release.open()
  expect((await second).items).toHaveLength(1)
  expect(replies[0]).toMatchObject(denied)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  await Promise.all([thread.close(), thread.close()])
  expect(workers.map((worker) => worker.threadId)).toEqual([-1])
})

it('fails the interrupted job without replay and starts a replacement only for new work', async () => {
  let interrupt = true
  const { thread, workers, paths } = await fixture((worker) => {
    if (!interrupt) return
    interrupt = false
    vi.spyOn(worker, 'postMessage').mockImplementationOnce(() => {
      void worker.terminate()
    })
  })
  await expect(thread.search(query, paths)).rejects.toEqual(new HistoryIndexError('INDEX'))
  expect(workers).toHaveLength(1)
  expect((await thread.search(query, paths)).items).toHaveLength(1)
  expect(workers).toHaveLength(2)
})
