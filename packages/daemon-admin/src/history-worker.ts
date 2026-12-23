import { parentPort, workerData } from 'node:worker_threads'
import { createHistoryDirectoryReader, HistoryIndexError, type HistoryPage } from '@agnes/history-index'
import type { AdminHistoryParams } from '@agnes/protocol/gen/app-server'

const port = parentPort
if (!port || typeof workerData !== 'string') throw new HistoryIndexError('INDEX')
const reader = createHistoryDirectoryReader(workerData)

export type HistoryRead = {
  id: number
  input: AdminHistoryParams
  paths: readonly string[]
  cancel: SharedArrayBuffer
}
export type HistoryReply = { id: number } & ({ page: HistoryPage } | { code: HistoryIndexError['code'] })

port.on('message', (request: HistoryRead | null) => {
  if (request === null) {
    reader.close()
    port.close()
    return
  }
  const { id, input, paths, cancel } = request
  try {
    if ('view' in request || !Array.isArray(paths)) throw new HistoryIndexError('DENIED')
    const flag = new Int32Array(cancel)
    const page = reader.search(input, { workspaces: paths }, () => {
      if (Atomics.load(flag, 0)) throw new HistoryIndexError('DENIED')
    })
    port.postMessage({ id, page } satisfies HistoryReply)
  } catch (error) {
    const code = error instanceof HistoryIndexError ? error.code : 'INDEX'
    port.postMessage({ id, code } satisfies HistoryReply)
  }
})
