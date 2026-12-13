import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PARSER_VERSION } from '@agnes/ai'
import { operations as codeOperations } from '@agnes/code'
import { fakeProvider, offlineBounds, textTurn, toolTurn } from '@agnes/core/testkit'
import type { CallContext } from '@agnes/daemon-foundation/local/endpoint'
import { MemorySessionWorkspaces } from '@agnes/daemon-foundation/storage/lister'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  MemoryWorkspaceStore,
  WorkspaceBindingIndex,
  WorkspaceCatalog,
} from '@agnes/daemon-foundation/storage/workspaces'
import { createSessionInternal, type LocalContext } from '@agnes/daemon-rpc/local/methods/acp'
import { configureContextQuota, createSqliteStorage, resolveWorkspaceDirectory } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import type { Provider, RequestBody } from '@agnes/protocol'
import { HostedSessions, SharedSessionChannel } from '@agnes/worker-runtime'
import { expect, it, vi } from 'vitest'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'

const principal = 'local'

/** A daemon-opened session on a preset that extends `standard`, so the real context hooks run. */
async function fixture(summary: 'structured-sync' | 'structured-async') {
  const pins = { results: 'typed', assembly: 'layered', refs: 'scoped-v1', summary } as const
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agh-cp-hooks-')))
  const storage = createSqliteStorage({ file: join(root, 'sessions.db') })
  const tables = adaptHostTables(storage.tables('@agnes/daemon'))
  const workspaces = new WorkspaceCatalog(
    new MemoryWorkspaceStore(),
    new MemorySessionWorkspaces(),
    resolveWorkspaceDirectory,
    () => Date.now(),
    new WorkspaceBindingIndex(tables.table('workspace_bindings')),
  )
  await workspaces.add(root)
  configureContextQuota(root, 2)
  const requests: RequestBody[] = []
  let scripted: ReturnType<typeof fakeProvider> | undefined
  const provider: Provider = {
    models: () => [
      {
        id: 'm1',
        name: 'm1',
        api: 'openai-completions',
        route: 'gw',
        baseUrl: 'https://fixture.invalid',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
        toolCallFormats: ['native'],
        thinkingReplay: 'native',
        contract_id: null,
      },
    ],
    async count(wire) {
      const text = wire.messages[0]?.content.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0)
      const content = Math.ceil((text ?? 0) / 4)
      return {
        source: 'local-tokenizer',
        modelSnapshot: 'fixture',
        boundHash: wire.derivedHash,
        tokens: Math.ceil(JSON.stringify(wire).length / 4),
        contentTokens: { input: content, output: content },
      }
    },
    localBounds: offlineBounds,
    catalogPricing: () => ({
      unit: 'USD/1M tokens' as const,
      rounding: 'nearest-microcredit' as const,
      creditsPerUsd: 1,
      rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    physicalSendGate: true,
    async *infer(wire, opts) {
      let done!: () => void
      const drained = new Promise<void>((resolve) => {
        done = resolve
      })
      try {
        const attemptId = `attempt-${requests.length}`
        const recheck = await opts.beforePhysicalSend!(
          {
            attemptId,
            model: wire.model,
            route: wire.route,
            sentHash: wire.derivedHash,
            outputTokens: wire.sampling?.maxTokens ?? null,
            pricing: provider.catalogPricing!(wire.route, wire.model)!,
          },
          { drained },
        )
        recheck?.()
        opts.onPhysicalDispatch?.()
        requests.push(wire)
        const summary = wire.kind === 'summary' || !!wire.timeoutMs
        const reply = summary
          ? 'Progress: the earlier inspections are recorded. [1]'
          : 'Inspected. '.repeat(700)
        const response = (!summary && scripted) || fakeProvider([textTurn(reply)], PARSER_VERSION)
        for await (const event of response.infer(wire, opts)) {
          if (event.type === 'done')
            opts.observeTerminal?.({
              attemptId,
              provider: 'fixture',
              account: 'isolated',
              finishReasons: [event.reason],
              inputTotal: 10,
              output: 5,
              buckets: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
            })
          yield event
        }
      } finally {
        done()
      }
    },
  }
  const { host } = await createTestHost({
    dataDir: root,
    allowed: ['standard', 'structured'],
    presets: { structured: { name: 'structured', extends: 'standard', contextPipeline: pins } },
    packages: { '@agnes/code': { operations: codeOperations } },
    packageDirs: {
      '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)),
      '@agnes/code': fileURLToPath(new URL('../../code', import.meta.url)),
    },
    profileInputs: { user: { name: 'local-dev', dataDir: root } },
    provider,
    disableSessionTitle: true,
  })
  const worker = new HostedSessions({
    host,
    workerGeneration: 1,
    workspaceRoot: root,
    send: () => undefined,
    channel: new SharedSessionChannel(() => undefined),
  })
  const cx = {
    auth: { config: { transport: 'unix' } },
    host,
    workspaces,
    sessionOwnership: new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership')),
    hasSessionLedger: async (id: string) => (await storage.scan(id, { limit: 1 })).length > 0,
    registry: {
      get: () => undefined,
      async open(o: { key: string; binding: never; preset?: string }) {
        await worker.open({
          kind: 'session.open',
          requestId: `open-${o.key}`,
          sessionKey: o.key,
          params: { binding: o.binding, ...(o.preset ? { preset: o.preset } : {}) },
        })
        return { key: o.key }
      },
    },
  } as unknown as LocalContext
  const call = {
    conn: { principalId: principal },
    signal: new AbortController().signal,
  } as unknown as CallContext
  await createSessionInternal(
    cx,
    {
      cwd: root,
      mcpServers: [],
      _meta: { 'ai.agnes.harness': { sessionKey: 'hooked', preset: 'structured' } },
    },
    call,
  )
  const session = host.kernel.get('hooked')!
  return {
    session,
    requests,
    search(name: string) {
      scripted = fakeProvider(
        [
          toolTurn('tool_describe', { name }),
          toolTurn(name, { query: 'whitethorn' }),
          toolTurn(name, { query: 'blackthorn' }),
          textTurn('Done.'),
        ],
        PARSER_VERSION,
      )
    },
    async close() {
      await worker.closeAll()
      await host.close()
      await storage.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

it.each(['structured-sync', 'structured-async'] as const)(
  'compacts and searches original history in a %s session with context hooks',
  async (summary) => {
    const f = await fixture(summary)
    try {
      const s = f.session
      expect(s.d.log.contextIdentity?.metadata.contextPipeline.summary).toBe(summary)
      expect(s.hooks.hasContextHooks?.()).toBe(true)
      s.preset.model.contextWindow = { primary: 24000 }
      s.preset.compaction.reserveTokens = 2000
      const signal = new AbortController().signal
      const reasons: string[] = []
      // The fourth turn crosses the threshold whatever this fixture's counts say.
      let force = false
      const shouldCompact = s.compaction.shouldCompact.bind(s.compaction)
      vi.spyOn(s.compaction, 'shouldCompact').mockImplementation((p) => force || shouldCompact(p))
      for (let i = 0; i < 8; i++) {
        force = i === 3
        await s.enqueue('next-turn', {
          // As `agnes -p` sends it: nobody attends the turn.
          actor: { ...s.d.actor, attrs: { ...s.d.actor.attrs, interaction: 'unattended' } },
          content: [
            {
              type: 'text',
              text:
                i === 0
                  ? 'The whitethorn specimen is beside the river.'
                  : `Inspect part ${i} of the workspace.`,
            },
          ],
        })
        const outcome = await s.run({ until: 'turn-end', signal })
        reasons.push(outcome.reason === 'completed' ? outcome.reason : JSON.stringify(outcome))
      }
      const failures = await s.scan({ type: 'x/core/compaction-failed', limit: 20 })
      expect(failures.map(({ data }) => data)).toEqual([])
      expect(reasons).toEqual(Array(8).fill('completed'))
      expect((await s.scan({ type: 'x/core/compaction-end', limit: 1 })).length).toBe(1)
      expect((await s.scan({ type: 'x/core/context-summary', limit: 1 })).length).toBe(1)
      expect(f.requests.some((wire) => wire.kind === 'summary' || !!wire.timeoutMs)).toBe(true)
      expect(s.surface().some(({ event }) => JSON.stringify(event.data).includes('whitethorn'))).toBe(false)

      for (const name of ['session_search', 'session_recall']) {
        f.search(name)
        const start = f.requests.length
        const fromSeq = s.lastSeq + 1
        await s.enqueue('next-turn', {
          actor: s.d.actor,
          content: [
            { type: 'text', text: 'Look up the earlier specimen. The current specimen is blackthorn.' },
          ],
        })
        const result = await s.run({ until: 'turn-end', signal })
        expect(result.reason, JSON.stringify({ name, result })).toBe('completed')
        const offered = f.requests.slice(start).filter((r) => r.kind === 'inference' && !r.timeoutMs)
        expect(offered[0]?.tools.map((t) => t.name)).not.toContain(name)
        expect(offered[1]?.tools.map((t) => t.name)).toEqual(
          expect.arrayContaining([name, 'session_event_read', 'session_event_search']),
        )
        const results = (await s.scan({ fromSeq, toSeq: s.lastSeq, type: 'tool/result' })).filter(
          ({ origin }) => origin === `tool:${name}`,
        )
        expect(results).toHaveLength(2)
        expect
          .soft(JSON.stringify(results[0]?.data))
          .toContain('match: The [whitethorn] specimen is beside the river.')
        expect(JSON.stringify(results[1]?.data)).toContain('No matching history.')
      }
    } finally {
      await f.close()
    }
  },
  60_000,
)
