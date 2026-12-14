import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { CompactionRunner } from '@agnes/core'
import { AGNES_ERRORS, publicErrorHelp } from '@agnes/protocol'
import { assert, expect, it, vi } from 'vitest'
import { openTestHost, say } from './host.js'

function barrier() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function open(provider = new ScriptedProvider({ scripts: [say('OK')] })) {
  const h = await openTestHost({ provider })
  await h.addWorkspace(h.dataDir)
  const endpoint = h.endpoint()
  let requestId = 0
  const call = (method: string, params: object) =>
    endpoint.handle({ jsonrpc: '2.0', id: ++requestId, method, params })
  await call('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    _meta: { 'ai.agnes.harness': { clientId: 'compact-test' } },
  })
  const created = (await call('session/new', { cwd: h.dataDir, mcpServers: [] })) as {
    result: { sessionId: string }
  }
  const { sessionId } = created.result
  const session = h.host.kernel.get(sessionId)
  assert(session)
  return {
    ...h,
    session,
    sessionId,
    prompt: (text: string) => call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    compact: (commandId = 'compact-while-busy') =>
      call('_agnes/v1/submit', {
        clientId: 'compact-test',
        commandId,
        kind: 'compact',
        payload: { sessionId },
      }),
    close: async () => {
      await endpoint.close()
      await h.close()
    },
  }
}

it('refuses manual compaction while the current turn owns the lane', async () => {
  const h = await open()
  try {
    await h.session.requestCompaction({ actor: h.session.d.actor, admissionId: 'first' })
    await expect(h.compact()).resolves.toMatchObject({
      error: { code: AGNES_ERRORS.SESSION_BUSY, data: { code: 'SESSION_BUSY' } },
    })
    expect(await h.session.scan({ type: 'x/core/manual-compaction', limit: 5 })).toHaveLength(1)
  } finally {
    await h.close()
  }
})

it('commits one replacement for overlapping manual compaction requests', async () => {
  const h = await open()
  const started = barrier()
  const summary = barrier()
  let first: ReturnType<typeof h.compact> | undefined
  try {
    await expect(h.prompt('Please keep the following note. '.repeat(100))).resolves.toHaveProperty('result')
    h.session.compaction = new CompactionRunner({
      engine: {
        shouldCompact: () => false,
        async compact({ conversation }) {
          started.release()
          await summary.promise
          // The prompt, which follows the session's context message.
          const source = conversation.find((node) => JSON.stringify(node).includes('Please keep'))
          assert(source)
          return {
            kind: 'replacement',
            mode: 'summary',
            text: 'A note was saved.',
            range: [source.seq, source.seq],
          }
        },
      },
      onCompact: async () => {},
    })
    first = h.compact('first')
    await Promise.race([started.promise, first])
    let refused: unknown
    const second = h.compact('second').then((reply) => {
      refused = reply
    })
    try {
      await vi.waitFor(() => expect(refused).toMatchObject({ error: { code: AGNES_ERRORS.SESSION_BUSY } }))
    } finally {
      summary.release()
      await second
    }
    await expect(first).resolves.toMatchObject({ result: { compact: { state: 'completed' } } })
    expect(await h.session.scan({ type: 'x/core/compaction-end', limit: 5 })).toHaveLength(1)
  } finally {
    summary.release()
    await first
    await h.close()
  }
})

it.each(['replace', 'delete'])('reports a corrupt live session after a ledger %s', async (fault) => {
  const provider = new ScriptedProvider({ scripts: [say('recorded')] })
  const h = await open(provider)
  try {
    await expect(h.prompt('Record the original fact.')).resolves.toHaveProperty('result')
    const [target] = await h.session.scan({ type: 'user/message', order: 'asc', limit: 1 })
    assert(target)
    await h.session.d.log.fullVerified()
    const raw = new DatabaseSync(join(h.dataDir, 'sessions.db'))
    try {
      const sql =
        fault === 'replace'
          ? "UPDATE events SET data = json_set(data, '$.content[0].text', 'Changed.')"
          : 'DELETE FROM events'
      raw.prepare(`${sql} WHERE session_key = ? AND seq = ?`).run(h.sessionId, target.seq)
    } finally {
      raw.close()
    }
    const step = h.session.step.bind(h.session)
    // Use a fresh ledger verification at the request boundary, as scoped history does.
    vi.spyOn(h.session, 'step').mockImplementationOnce(async () => {
      await h.session.d.log.auditHistory()
      return step()
    })
    await expect(h.prompt('Read the original fact.')).resolves.toMatchObject({
      error: { code: AGNES_ERRORS.SEMANTIC_REJECTED, data: { code: 'E_SESSION_CORRUPT' } },
    })
    expect(provider.calls).toHaveLength(1)
    await expect(h.prompt('Try again.')).resolves.toMatchObject({
      error: { code: AGNES_ERRORS.SEMANTIC_REJECTED, data: { code: 'E_SESSION_CORRUPT' } },
    })
  } finally {
    await h.close()
  }
})

it('returns a window refusal with instructions to split the input', async () => {
  const h = await open()
  try {
    vi.spyOn(h.session, 'run').mockResolvedValue({
      reason: 'error',
      lastSeq: h.session.lastSeq,
      error: { code: 'OVERFLOW', message: 'Input exceeds the model window.' },
    })
    const reply = await h.prompt('Check the window.')
    expect(reply).toMatchObject({
      error: { code: AGNES_ERRORS.SEMANTIC_REJECTED, data: { code: 'OVERFLOW' } },
    })
    expect(publicErrorHelp((reply as { error: unknown }).error, 'zh-CN')?.action).toContain('拆分')
  } finally {
    await h.close()
  }
})
