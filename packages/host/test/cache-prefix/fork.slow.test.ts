import { closeSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PARSER_VERSION } from '@agnes/ai'
import { fakeModel } from '@agnes/ai/testkit'
import { buildCompactionPlan } from '@agnes/base'
import { fakeProvider, textTurn, toolTurn } from '@agnes/core/testkit'
import type { Provider, RequestBody } from '@agnes/protocol'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

const baseDir = fileURLToPath(new URL('../../../base/', import.meta.url))
const parentKey = 'prefix-parent'
afterEach(() => vi.unstubAllEnvs())

const toolName = (tool: unknown): string | undefined => (tool as { name?: string } | null)?.name

function setupDir() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agnes-fork-prefix-'))
  // These fixtures assert a full frozen request prefix beyond the fork trigger; live clock notes
  // are deliberately outside that inherited boundary and are covered by default-context tests.
  vi.stubEnv('AGH_HOME', dataDir)
  writeFileSync(join(dataDir, 'context.json'), JSON.stringify({ timeEnabled: false }))
  const credentials = join(dataDir, 'credentials')
  createPrivateDirectorySync(credentials)
  createPrivateDirectorySync(join(credentials, 'test'))
  const file = createPrivateFileSync(join(credentials, 'test', 'wire'))
  try {
    writeFileSync(file, 'synthetic-wire-capture')
  } finally {
    closeSync(file)
  }
  return { dataDir, credentials }
}

async function parentSession(host: Awaited<ReturnType<typeof createTestHost>>['host'], dataDir: string) {
  const binding = host.acceptWorkspaceBinding(
    {
      version: 1,
      sessionKey: parentKey,
      workspaceId: 'a'.repeat(64),
      revision: 1,
      canonicalRoot: realpathSync.native(dataDir),
    },
    parentKey,
  )
  return host.createSession({ key: parentKey, binding })
}

async function prompt(session: Awaited<ReturnType<typeof parentSession>>, text: string, untrusted = false) {
  await session.enqueue('next-turn', {
    content: [{ type: 'text', text }],
    actor: session.d.actor,
    kind: 'prompt',
    ...(untrusted ? { trust: 'untrusted' as const } : {}),
  })
  const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
  if (outcome.reason !== 'completed') throw new Error(JSON.stringify(outcome))
}

describe('delegated child wire prefixes', () => {
  it('a child agent preserves the parent tools and system on the child first request', async () => {
    const { dataDir } = setupDir()
    const requests: RequestBody[] = []
    const model = fakeModel({ route: 'gw', id: 'm1' })
    const parentProvider = fakeProvider(
      [toolTurn('agent', { task: 'child task' }), textTurn('parent answer')],
      PARSER_VERSION,
    )
    const childProvider = fakeProvider([textTurn('child answer')], PARSER_VERSION)
    const provider: Provider = {
      models: () => [model],
      async *infer(request, options) {
        requests.push(request)
        yield* (request.sessionKey === parentKey ? parentProvider : childProvider).infer(request, options)
      },
    }
    try {
      const { host } = await createTestHost({
        dataDir,
        packageDirs: { '@agnes/base': baseDir },
        provider,
        disableSessionTitle: true,
      })
      try {
        const session = await parentSession(host, dataDir)
        await prompt(session, 'Start a helper')
        await expect.poll(() => requests.some((request) => request.sessionKey !== parentKey)).toBe(true)
        const parent = requests.find((request) => request.sessionKey === parentKey)
        const child = requests.find((request) => request.sessionKey !== parentKey)
        expect(parent).toBeDefined()
        expect(child).toBeDefined()
        expect(parent?.tools.some((tool) => toolName(tool) === 'agent')).toBe(true)
        expect(child?.tools).toEqual(parent?.tools.filter((tool) => toolName(tool) !== 'agent'))
        const deliveryGuidance =
          '\n\nYour final answer is delivered automatically to the parent. The parent does not see your intermediate tool outputs. Include findings, evidence, and verified file paths in your final answer. Name risks and unfinished work. Batch related shell checks into one script instead of many small commands, stop retrying blocked or captcha-gated sources, and return a concise answer as soon as key facts are verified.'
        expect(child?.system).toContain(deliveryGuidance)
        expect(child?.system?.replace(deliveryGuidance, '')).toBe(parent?.system)
      } finally {
        await host.close()
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('uses the Base update plan when a child compacts an inherited parent summary', async () => {
    const { dataDir } = setupDir()
    const model = fakeModel({ route: 'gw', id: 'm1', contextWindow: 100_000 })
    const summaryModel = fakeModel({ route: 'gw', id: 'summary-model', contextWindow: 100_000 })
    const ordinary = fakeProvider([textTurn('short answer')], PARSER_VERSION)
    const parentSummary = fakeProvider([textTurn('PARENT SUMMARY')], PARSER_VERSION)
    const childSummary = fakeProvider([textTurn('CHILD SUMMARY')], PARSER_VERSION)
    const requests: RequestBody[] = []
    const plans: Array<{ reason: string; previousSummarySeq?: number }> = []
    let primaryWindow = 100_000
    const provider: Provider = {
      models: () => [{ ...model, contextWindow: primaryWindow }, summaryModel],
      infer: (request, options) => {
        requests.push(request)
        if (request.kind === 'summary' && request.sessionKey !== parentKey) primaryWindow = 100_000
        return request.kind === 'summary'
          ? (request.sessionKey === parentKey ? parentSummary : childSummary).infer(request, options)
          : ordinary.infer(request, options)
      },
    }
    try {
      const { host } = await createTestHost({
        dataDir,
        packageDirs: { '@agnes/base': baseDir },
        provider,
        disableSessionTitle: true,
        profileInputs: {
          user: {
            name: 'child-compaction',
            provider: {
              package: '@agnes/ai',
              routes: [
                {
                  route: 'gw',
                  api: 'openai-completions',
                  baseUrl: model.baseUrl,
                  models: [model, summaryModel],
                },
              ],
            },
          },
        },
        packages: {
          '@agnes/base': {
            buildCompactionPlan: (payload, config) => {
              plans.push({
                reason: payload.reason,
                ...(payload.previousSummarySeq === undefined
                  ? {}
                  : { previousSummarySeq: payload.previousSummarySeq }),
              })
              return buildCompactionPlan(payload, config)
            },
          },
        },
        presets: {
          standard: {
            name: 'standard',
            extends: 'base',
            disclosure: 'standard',
            model: {
              route: { primary: 'gw', compaction: { route: 'gw', model: 'summary-model' } },
            },
            compaction: { enabled: true, reserve_tokens: 100, keep_recent_tokens: 0, agent_callable: true },
          },
        },
      })
      try {
        const parent = await parentSession(host, dataDir)
        await prompt(parent, `parent first ${'a'.repeat(800)}`)
        await prompt(parent, `parent second ${'b'.repeat(800)}`)
        await parent.requestCompaction({ actor: parent.d.actor, admissionId: 'parent-initial-summary' })
        expect((await parent.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
          'completed',
        )
        const inherited = parent.surface()[0]
        expect(inherited?.kind).toBe('summary')
        if (!inherited) throw new Error('missing parent summary')
        await prompt(parent, 'inherited parent tail')

        const child = await host.createSession({
          cwd: dataDir,
          key: 'prefix-child',
          parent: { key: parent.key, boundarySeq: parent.lastSeq },
        })
        expect(child.surface()[0]?.seq).toBe(inherited.seq)
        expect(child.preset.compaction.enabled).toBe(true)
        await prompt(child, 'child first task')
        // A session keeps the context window it was given, so the child's own window shrinks along with
        // what the provider advertises. The smallest one the budget check accepts still has to hold the
        // fixed instructions and tools, so the prompt that crosses the threshold is long instead.
        primaryWindow = 16384
        child.preset = {
          ...child.preset,
          model: {
            ...child.preset.model,
            contextWindow: { ...child.preset.model.contextWindow, primary: 16384 },
          },
        }
        await prompt(child, `child threshold ${'c'.repeat(80_000)}`)

        expect(plans).toContainEqual({ reason: 'threshold', previousSummarySeq: inherited.seq })
        const summaryRequest = requests.findLast(
          (request) => request.kind === 'summary' && request.sessionKey === child.key,
        )
        expect(summaryRequest).toBeDefined()
        expect(JSON.stringify(summaryRequest?.messages)).toContain('PARENT SUMMARY')
        expect(JSON.stringify(summaryRequest?.messages)).toContain(
          'Update the existing summary with the new conversation segment.',
        )
        expect(JSON.stringify(summaryRequest?.messages)).toContain('inherited parent tail')
        const childRows = await child.scan({ fromSeq: parent.lastSeq + 1, toSeq: child.lastSeq })
        expect(childRows.some((row) => row.type === 'x/core/compaction-failed')).toBe(false)
        expect(
          childRows.find((row) => typeof row.surfaceOp === 'object' && row.surfaceOp.op === 'replace')
            ?.surfaceOp,
        ).toMatchObject({ op: 'replace', start: inherited.seq })
        expect(child.surface()[0]?.kind).toBe('summary')
        expect(child.surface()[0]?.seq).not.toBe(inherited.seq)
      } finally {
        await host.close()
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
