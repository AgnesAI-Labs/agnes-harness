import { createHash } from 'node:crypto'
import { utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { META_KEY, type SessionWorkspaceReadResult } from '@agnes/protocol'
import {
  createClient,
  type JsonRpcRequest,
  type JsonRpcResponse,
  memoryJournal,
  ProtocolViolation,
  RpcConnection,
  TransportClosed,
  unixTransport,
} from '@agnes/sdk'
import { MAX_READ_BYTES } from '@agnes/worker-runtime'
import { expect, vi } from 'vitest'
import type {
  SessionCommandFrame,
  SupervisorToWorker,
  WorkerReplyFrame,
  WorkerToSupervisor,
} from '../src/supervisor/frames.js'
import { JsonlDecoder } from '../src/supervisor/framing.js'
import { localSdkTransport } from './local-socket-path.js'

export function observingClient(
  path: string,
  clientId: string,
  onRequest: (request: JsonRpcRequest) => void,
  onResponse?: (response: JsonRpcResponse) => void,
) {
  return createClient({
    transport: localSdkTransport(path),
    journal: memoryJournal(clientId),
    transportFactories: {
      unix: (options) => async (handlers) => {
        if (options.kind !== 'unix') throw new Error('expected a local transport')
        const wire = await unixTransport(options)({
          ...handlers,
          onMessage(message) {
            if ('id' in message && !('method' in message)) onResponse?.(message)
            handlers.onMessage(message)
          },
        })
        return {
          ...wire,
          send(message) {
            const sent = wire.send(message)
            if ('id' in message && 'method' in message) onRequest(message)
            return sent
          },
        }
      },
    },
  })
}

const readMethod = '_agnes/v1/session.workspace.read'
const conditionalMethod = '_agnes/v1/session.workspace.readIfChanged'
const cancelMethod = '_agnes/v1/session.read.cancel'
const readMethods = new Set([readMethod, conditionalMethod, cancelMethod])
const capability = ['_meta', META_KEY, 'workspaceReadIfChanged']
const cancellation = ['_meta', META_KEY, 'sessionReadCancellation']
const refusal = (code: string) => ({ message: 'SEMANTIC_REJECTED', data: { code } })
const unavailable = refusal('SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE')
const revisionOf = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')
const requestFrame = (method: string, params: unknown) => ({
  jsonrpc: '2.0',
  id: expect.any(Number),
  method,
  params,
})

type WorkerReadFrame = SessionCommandFrame | Extract<SupervisorToWorker, { kind: 'session.read.cancel' }>

function observeWorker(socket: Duplex) {
  const writes = vi.spyOn(socket, 'write')
  const decoder = new JsonlDecoder()
  const replies = new Map<string, WorkerReplyFrame>()
  const receive = (chunk: Buffer) => {
    for (const frame of decoder.feed(chunk) as WorkerToSupervisor[]) {
      if ('kind' in frame && frame.kind === 'reply') replies.set(frame.requestId, frame)
    }
  }
  socket.on('data', receive)
  return {
    replies,
    reads: () =>
      writes.mock.calls
        .map(([bytes]) => JSON.parse(String(bytes)) as SupervisorToWorker)
        .filter(
          (frame): frame is WorkerReadFrame =>
            'kind' in frame &&
            (frame.kind === 'session.read.cancel' ||
              (frame.kind === 'command' &&
                'sessionKey' in frame &&
                (frame.method === 'workspaceFiles' || frame.method === 'workspaceReadIfChanged'))),
        ),
    clear: () => writes.mockClear(),
    [Symbol.dispose]() {
      socket.off('data', receive)
      writes.mockRestore()
    },
  }
}

export async function checkConditionalWorkspaceReads(
  supervisor: { socketPath: string; retireSharedWorkerNow: () => boolean },
  workspace: string,
  workerSocket: () => Duplex | undefined,
) {
  const clients: ReturnType<typeof createClient>[] = []
  const connect = (id: string) => {
    const requests: JsonRpcRequest[] = []
    const replies = new Map<JsonRpcRequest['id'], JsonRpcResponse>()
    const client = observingClient(
      supervisor.socketPath,
      id,
      (request) => {
        if (readMethods.has(request.method)) requests.push(request)
      },
      (response) => replies.set(response.id, response),
    )
    clients.push(client)
    return { client, requests, replies }
  }

  try {
    const cold = connect('conditional-cold')
    expect((await cold.client.initialize()).capabilities).not.toHaveProperty(capability)
    const path = 'note.txt'
    const text = 'original'
    const edited = 'modified'
    const revision = revisionOf(text)
    const editedRevision = revisionOf(edited)
    const note = join(workspace, path)
    const fixedTime = new Date('2026-01-01T00:00:00Z')
    writeFileSync(note, text)
    utimesSync(note, fixedTime, fixedTime)
    const coldSession = await cold.client.session.new({ cwd: workspace })
    const { id: sessionId } = coldSession
    const socket = workerSocket()
    if (!socket) throw new Error('expected an admitted shared worker')
    using worker = observeWorker(socket)
    const command = (method: SessionCommandFrame['method'], params: unknown, cancellable = false) => ({
      kind: 'command',
      sessionKey: sessionId,
      requestId: expect.any(String),
      method,
      params,
      ...(cancellable ? { cancellableRead: true } : {}),
    })
    const onlyRead = (expected: ReturnType<typeof command>, wire = worker) => {
      const reads = wire.reads()
      expect(reads).toEqual([expected])
      wire.clear()
      return reads[0]?.requestId ?? ''
    }
    const plain = command('workspaceFiles', { operation: 'read', browse: false, path })
    const ordinary = requestFrame(readMethod, { sessionId, path })
    const coldResult = await coldSession.workspaceReadIfChanged(path, revision)
    const originalFile = {
      path,
      text,
      revision,
      size: text.length,
      binary: false,
      truncated: false,
      observedAt: expect.any(String),
    }
    expect(coldResult).toEqual({ unchanged: false, file: originalFile })
    expect(cold.requests.splice(0)).toEqual([ordinary])
    expect(worker.replies.get(onlyRead(plain))).toHaveProperty('result', originalFile)

    const hot = connect('conditional-hot')
    const info = await hot.client.initialize()
    expect(info.capabilities).toHaveProperty(capability, true)
    expect(info.capabilities).toHaveProperty(cancellation, expect.arrayContaining(['session.workspace.read']))
    expect(info.capabilities).toHaveProperty(
      cancellation,
      expect.not.arrayContaining(['session.workspace.readIfChanged']),
    )
    const hotSession = await hot.client.session.load(sessionId, { cwd: workspace, history: 'none' })
    const oldClientFile = await hot.client.call(readMethod, { sessionId, path })
    expect(oldClientFile).toEqual(originalFile)
    expect(hot.requests.splice(0)).toEqual([ordinary])
    expect(worker.replies.get(onlyRead(plain))).toHaveProperty('result', oldClientFile)

    const condition = (file: string, revision: string) => ({ path: file, revision })
    const conditionalFrame = (input: ReturnType<typeof condition>) =>
      requestFrame(conditionalMethod, { sessionId, ...input })
    const compact = (input: ReturnType<typeof condition>) => command('workspaceReadIfChanged', input, true)
    const checkedRead = async (file: string, token: string, expected: unknown) => {
      const input = condition(file, token)
      const result = await hotSession.workspaceReadIfChanged(file, token)
      expect(result).toEqual(expected)
      expect(hot.requests.splice(0)).toEqual([conditionalFrame(input)])
      expect(worker.replies.get(onlyRead(compact(input)))).toHaveProperty('result', result)
    }
    const match = condition(path, revision)
    const unchanged = { unchanged: true, ...match }
    await expect(cold.client.call(conditionalMethod, { sessionId, ...match })).rejects.toMatchObject({
      rpc: unavailable,
    })
    expect(cold.requests.splice(0)).toEqual([conditionalFrame(match)])
    expect(worker.reads()).toEqual([])
    await checkedRead(path, revision, unchanged)
    writeFileSync(note, edited)
    utimesSync(note, fixedTime, fixedTime)
    const editedFile = { ...originalFile, text: edited, revision: editedRevision, size: edited.length }
    await checkedRead(path, revision, { unchanged: false, file: editedFile })
    const updated = condition(path, editedRevision)
    const updatedHit = { unchanged: true, ...updated }
    await checkedRead(path, editedRevision, updatedHit)

    const empty = 'empty.txt'
    writeFileSync(join(workspace, empty), '')
    const emptyRevision = revisionOf('')
    await checkedRead(empty, revision, {
      unchanged: false,
      file: { ...originalFile, path: empty, text: '', size: 0, revision: emptyRevision },
    })
    await checkedRead(empty, emptyRevision, { unchanged: true, path: empty, revision: emptyRevision })

    const binary = Buffer.from([0, 1, 2])
    const large = Buffer.alloc(MAX_READ_BYTES + 1, 97)
    for (const [file, bytes, truncated] of [
      ['binary.bin', binary, false],
      ['large.txt', large, true],
    ] as const) {
      writeFileSync(join(workspace, file), bytes)
      const token = revisionOf(bytes)
      const revision = truncated ? expect.stringMatching(/^weak:/) : token
      await checkedRead(file, token, {
        unchanged: false,
        file: {
          path: file,
          observedAt: expect.any(String),
          size: bytes.length,
          binary: !truncated,
          truncated,
          revision,
        },
      })
      if (truncated) {
        const weak = await hot.client.call<SessionWorkspaceReadResult>(readMethod, { sessionId, path: file })
        expect(hot.requests.splice(0)).toEqual([requestFrame(readMethod, { sessionId, path: file })])
        onlyRead(command('workspaceFiles', { operation: 'read', browse: false, path: file }))
        expect(weak.revision).toMatch(/^weak:/)
        await expect(hotSession.workspaceReadIfChanged(file, weak.revision)).rejects.toBeInstanceOf(
          ProtocolViolation,
        )
        expect(hot.requests).toEqual([])
        const raw = new RpcConnection(unixTransport(localSdkTransport(supervisor.socketPath)), {
          requestTimeoutMs: 10_000,
        })
        try {
          await raw.connect()
          expect(await raw.request('initialize', { protocolVersion: 1 })).toHaveProperty(
            ['agentCapabilities', ...capability],
            true,
          )
          await expect(
            raw.request(conditionalMethod, { sessionId, path: file, revision: weak.revision }),
          ).rejects.toMatchObject({
            rpc: { message: 'INVALID_PARAMS' },
          })
        } finally {
          await raw.close()
        }
        expect(worker.reads()).toEqual([])
      }
    }

    const alias = condition(`./${path}`, editedRevision)
    await expect(hotSession.workspaceReadIfChanged(alias.path, alias.revision)).rejects.toBeInstanceOf(
      ProtocolViolation,
    )
    const [aliasRequest] = hot.requests.splice(0)
    expect(aliasRequest).toEqual(conditionalFrame(alias))
    const aliasResponse = hot.replies.get(aliasRequest?.id ?? '')
    expect(aliasResponse).toHaveProperty('result', { unchanged: false, file: editedFile })
    expect(worker.replies.get(onlyRead(compact(alias)))).toHaveProperty('result', aliasResponse?.result)

    const invalid = condition(`../${path}`, editedRevision)
    await expect(hotSession.workspaceReadIfChanged(invalid.path, invalid.revision)).rejects.toMatchObject({
      rpc: refusal('WORKSPACE_PATH_DENIED'),
    })
    expect(hot.requests.splice(0)).toEqual([conditionalFrame(invalid)])
    expect(worker.replies.get(onlyRead(compact(invalid)))?.error).toMatchObject(
      refusal('WORKSPACE_PATH_DENIED'),
    )

    const abort = new AbortController()
    const reason = new Error('conditional read no longer needed')
    // Keep daemon-side dispatch unsettled until the real command and cancellation are observed.
    socket.pause()
    try {
      const pending = hotSession
        .workspaceReadIfChanged(path, editedRevision, { signal: abort.signal })
        .catch((error: unknown) => error)
      await expect.poll(worker.reads, { timeout: 10_000 }).toEqual([compact(updated)])
      const commandId = worker.reads()[0]?.requestId
      abort.abort(reason)
      expect(await pending).toBe(reason)
      await expect.poll(() => hot.requests.length, { timeout: 10_000 }).toBe(2)
      const [read, cancel] = hot.requests
      const meta = read?._meta?.[META_KEY] as { readRequestId: string } | undefined
      expect(hot.requests).toEqual([
        { ...conditionalFrame(updated), _meta: { [META_KEY]: { readRequestId: expect.any(String) } } },
        requestFrame(cancelMethod, { sessionId, requestId: meta?.readRequestId }),
      ])
      await expect
        .poll(() => hot.replies.get(read?.id ?? '')?.error, { timeout: 10_000 })
        .toMatchObject(refusal('SESSION_READ_CANCELLED'))
      await expect.poll(() => hot.replies.get(cancel?.id ?? '')?.result, { timeout: 10_000 }).toEqual({})
      expect(worker.reads()).toEqual([
        compact(updated),
        { kind: 'session.read.cancel', sessionKey: sessionId, requestId: commandId },
      ])
      hot.requests.length = 0
      worker.clear()
    } finally {
      socket.resume()
    }
    await checkedRead(path, editedRevision, updatedHit)

    expect(supervisor.retireSharedWorkerNow()).toBe(true)
    await cold.client.session.load(sessionId, { cwd: workspace, history: 'none' })
    const replacement = connect('conditional-replacement')
    expect((await replacement.client.initialize()).capabilities).toHaveProperty(capability, true)
    const replacementSession = await replacement.client.session.load(sessionId, {
      cwd: workspace,
      history: 'none',
    })
    const replacementSocket = workerSocket()
    if (!replacementSocket || replacementSocket === socket) throw new Error('expected a replacement worker')
    using newWorker = observeWorker(replacementSocket)
    await expect(hot.client.request(conditionalMethod, { sessionId, ...updated })).rejects.toMatchObject({
      rpc: unavailable,
    })
    expect(hot.requests.splice(0)).toEqual([conditionalFrame(updated)])
    expect(newWorker.reads()).toEqual([])
    await expect(hotSession.workspaceReadIfChanged(path, editedRevision)).resolves.toEqual({
      unchanged: false,
      file: editedFile,
    })
    expect(hot.requests.splice(0)).toEqual([
      conditionalFrame(updated),
      requestFrame(readMethod, { sessionId, path }),
    ])
    await expect(hotSession.workspaceReadIfChanged(path, editedRevision)).resolves.toEqual({
      unchanged: false,
      file: editedFile,
    })
    expect(hot.requests.splice(0)).toEqual([requestFrame(readMethod, { sessionId, path })])
    newWorker.clear()

    replacementSocket.pause()
    try {
      const pending = replacementSession
        .workspaceReadIfChanged(path, editedRevision, {
          signal: new AbortController().signal,
        })
        .catch((error: unknown) => error)
      await expect.poll(newWorker.reads, { timeout: 10_000 }).toEqual([compact(updated)])
      const commandId = newWorker.reads()[0]?.requestId
      await replacement.client.close()
      expect(await pending).toBeInstanceOf(TransportClosed)
      await expect
        .poll(newWorker.reads, { timeout: 10_000 })
        .toEqual([
          compact(updated),
          { kind: 'session.read.cancel', sessionKey: sessionId, requestId: commandId },
        ])
      expect(replacement.requests).toEqual([
        { ...conditionalFrame(updated), _meta: { [META_KEY]: { readRequestId: expect.any(String) } } },
      ])
      newWorker.clear()
    } finally {
      replacementSocket.resume()
    }
    const reconnected = connect('conditional-reconnected')
    const reattached = await reconnected.client.session.load(sessionId, { cwd: workspace, history: 'none' })
    await expect(reattached.workspaceReadIfChanged(path, editedRevision)).resolves.toEqual(updatedHit)
    expect(reconnected.requests).toEqual([conditionalFrame(updated)])
    expect(newWorker.replies.get(onlyRead(compact(updated), newWorker))).toHaveProperty('result', updatedHit)
  } finally {
    await Promise.all(clients.map((client) => client.close()))
  }
}
