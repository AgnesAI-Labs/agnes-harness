import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { VerifiedAuthSnapshot } from '@agnes/core-common/context-pipeline'
import type { ToolDef } from '@agnes/extension-api'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { InferenceEvent, Provider } from '@agnes/protocol'
import { afterEach } from 'vitest'
import { type ActionRoles, ToolRegistry } from '../../src/registry/tools.js'
import { fakeProvider, offlinePricing, type Script, textTurn } from './fake-provider.js'
import { actor, openSession, readTool } from './open-session.js'
import { record } from './side-call-session.js'
export const pins = {
  assembly: 'layered',
  results: 'typed',
  summary: 'structured-sync',
  refs: 'scoped-v1',
} as const
export const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})
export async function fixture(
  scripts: Script[] = [textTurn('done')],
  options: {
    assembly?: 'legacy' | 'layered'
    summary?: 'legacy' | 'structured-sync' | 'structured-async'
    rawReason?: string
    missingUsage?: boolean
    cachedRead?: number
    buckets?: import('@agnes/protocol').TokenCounts
    tool?: ToolDef
    action?: ActionRoles
    readSource?: ToolDef
    afterEvent?(event: InferenceEvent): Promise<void> | void
    deps?: Partial<Parameters<typeof openSession>[0]>
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'agh-context-core-'))
  const storage = createSqliteStorage({ file: join(dir, 'ledger.db') })
  cleanup.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let epoch = 'a'.repeat(64)
  const fake = fakeProvider(scripts)
  let calls = 0
  const provider: Provider = {
    models: () => [record()],
    async count(wire) {
      const block = wire.messages[0]?.content[0]
      const content = block?.type === 'text' ? Math.ceil(Array.from(block.text).length / 4) : 0
      return {
        source: 'local-tokenizer',
        modelSnapshot: 'offline',
        boundHash: wire.derivedHash,
        tokens: Math.max(1, Math.ceil(JSON.stringify([wire.system, wire.messages, wire.tools]).length / 4)),
        contentTokens: { input: content, output: content },
      }
    },
    localBounds: (wire) => ({
      inputTokens: Infinity,
      requestBytes: Infinity,
      outputTokens: wire.sampling?.maxTokens ?? null,
    }),
    physicalSendGate: true,
    async *infer(wire, transport) {
      const attemptId = 'attempt-' + ++calls
      const pricing = provider.catalogPricing?.(wire.route, wire.model)
      const check = await transport.beforePhysicalSend!({
        ...(pricing ? { pricing } : {}),
        attemptId,
        route: wire.route,
        model: wire.model,
        sentHash: wire.derivedHash,
        outputTokens: wire.sampling?.maxTokens ?? null,
      })
      check?.()
      transport.onPhysicalDispatch?.()
      for await (const event of fake.infer(wire, transport)) {
        if (event.type === 'done')
          transport.observeTerminal?.({
            attemptId,
            provider: 'fixture',
            account: 'default',
            finishReasons: [options.rawReason ?? event.reason],
            inputTotal: options.missingUsage ? null : 10,
            ...(options.cachedRead === undefined ? {} : { cachedRead: options.cachedRead }),
            ...(options.buckets ? { buckets: options.buckets } : {}),
            output: 5,
          })
        yield event
        await options.afterEvent?.(event)
      }
    },
  }
  provider.catalogPricing = offlinePricing(provider)
  const contextPipeline = {
    ...pins,
    assembly: options.assembly ?? pins.assembly,
    summary: options.summary ?? pins.summary,
  }
  const start = {
    type: 'session/start',
    origin: 'system' as const,
    trust: 'trusted' as const,
    actor,
    data: { key: 'k', contextPipeline, agnesVersion: 'test', resolvedProfileHash: null, preset: null },
  }
  function rebuildRegistry() {
    const registry = new ToolRegistry()
    registry.add(options.tool ?? readTool(), {
      source: 'agnes/base',
      trust: 'builtin',
      ...(options.action ? { action: options.action } : {}),
    })
    if (options.readSource) registry.add(options.readSource, { source: 'fixture/reader', trust: 'builtin' })
    return registry
  }
  const owner = rebuildRegistry()
  function publishedRegistry() {
    const registry = new ToolRegistry()
    for (const tool of owner.list()) registry.copyRegistration(owner, tool.name)
    return registry
  }
  const open = (registry = publishedRegistry()) =>
    openSession({
      ...options.deps,
      provider: options.deps?.provider ?? provider,
      registry: options.deps?.registry ?? registry,
      clock: options.deps?.clock ?? Date.now,
      tracked: { storage, contextPipeline, contextStart: [start] },
      historyAuthorizer: { authorize: () => ({ allow: true, authEpoch: epoch }) },
      resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => {
        const frozen = epoch
        return {
          ctx: {
            principal: 'p',
            workspace: 'w',
            workspaceBindingHash: 'f'.repeat(64),
            viewSession: session,
            viewIncarnation: incarnation,
            lane,
            purpose,
          },
          current: () => frozen === epoch,
          snapshot: {} as VerifiedAuthSnapshot,
          deps: [],
        }
      },
    })
  const opened = await open(owner)
  cleanup.push(() => opened.session.close())
  return {
    ...opened,
    open,
    revoke: () => {
      epoch = 'b'.repeat(64)
    },
    fake,
    provider,
  }
}
