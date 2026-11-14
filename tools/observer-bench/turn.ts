import { performance } from 'node:perf_hooks'
import { type Preview, type Row, TurnClock } from './methodology.js'

export type SessionPort = {
  id: string
  lastServerSeq: number
  attach(options: { filter: { acpUpdates: false; preview: true; types: string[] } }): Promise<unknown>
  detach(): Promise<unknown>
  onPreview(listener: (preview: Preview) => void): () => void
  onPermissionRequest(listener: () => Promise<{ verdict: 'rejected' }>): () => void
  events(options: { types: string[]; preview: true }): AsyncIterable<Row>
  prompt(
    input: string,
    options: { unattended: true; signal: AbortSignal },
  ): Promise<{ reason: string; lastSeq: number }>
  cancel(): Promise<unknown>
}
/** Public preview/prompt boundary. No ledger timestamps or model enqueue times are latency clocks. */
export async function measureTurn(session: SessionPort, now = () => performance.now()) {
  const types = ['turn/start', 'turn/end', 'tool/call', 'tool/result', 'cost/ledger', 'x/core/empty-response']
  const offPermission = session.onPermissionRequest(async () => ({ verdict: 'rejected' }))
  const lifetime = AbortSignal.timeout(30_000)
  let offPreview: (() => void) | undefined
  let iterator: AsyncIterator<Row> | undefined
  let collecting: Promise<void> | undefined
  let failure: unknown
  let toolErrors = 0
  let toolCalls = 0,
    toolResults = 0,
    usageRecords = 0,
    textBytes = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await session.attach({ filter: { types, acpUpdates: false, preview: true } })
    const watermark = session.lastServerSeq
    const clock = new TurnClock(session.id, watermark)
    offPreview = session.onPreview((p) => {
      clock.preview(p, now())
      if (p.sessionId === session.id && p.lane === 'main' && p.stream === 'text')
        textBytes += Buffer.byteLength(p.delta)
    })
    const current = session.events({ types, preview: true })[Symbol.asyncIterator]()
    iterator = current
    collecting = (async () => {
      for (;;) {
        const next = await current.next()
        if (next.done) break
        const row = next.value
        if (row.seq <= watermark) continue
        if (row.type === 'x/core/empty-response' && row.lane === 'main')
          throw new Error('fixed fixture empty final is unsupported by the default Core turn contract')
        clock.event(row)
        if (row.lane !== 'main') continue
        if (row.type === 'tool/call') toolCalls++
        if (row.type === 'tool/result') {
          toolResults++
          if (row.data.isError === true) toolErrors++
        }
        if (row.type === 'cost/ledger') usageRecords++
        if (row.type === 'turn/end') break
      }
    })().catch(async (error: unknown) => {
      failure = error
      await session.cancel().catch(() => undefined)
    })
    const startedMs = now()
    clock.start(startedMs)
    const result = await session.prompt('synthetic benchmark turn', { unattended: true, signal: lifetime })
    const finished = now()
    await Promise.race([
      collecting,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('terminal event drain unavailable')), 1000)
      }),
    ])
    if (failure) throw failure
    return {
      ...clock.finish(result, finished),
      startedMs,
      finishedMs: finished,
      toolCalls,
      toolResults,
      toolErrors,
      usageRecords,
      textBytes,
    }
  } catch (error) {
    await session.cancel().catch(() => undefined)
    throw failure ?? error
  } finally {
    clearTimeout(timer)
    offPreview?.()
    offPermission()
    await iterator?.return?.()
    await collecting
    await session.detach()
  }
}
