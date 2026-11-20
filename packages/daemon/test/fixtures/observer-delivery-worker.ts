import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { defaultLoopPlugin } from '@agnes/base'
import { createTestHost } from '@agnes/host/testkit'
import { observabilityPlugin } from '@agnes/observability'
import { normalizePluginExport } from '@agnes/plugin-runtime/host'
import type { InferenceEvent, Provider } from '@agnes/protocol'
import { runWorkerExecutable } from '@agnes/worker-runtime'

/**
 * Real Base subagent tools on the real default loop. The parent model follows the steps the test writes
 * to `parent-script.json`; each child answers with text and records its key once, in first-seen order.
 * A step marked `hold` is answered only once the test removes `hold-parent-step`.
 */
async function childFixtureProvider(root: string): Promise<Provider> {
  // Loaded only for the child fixture, so every other case starts its Worker exactly as before.
  const { fakeModel, ScriptedProvider } = await import('@agnes/ai/testkit')
  const models = [fakeModel({ route: 'gw', id: 'm1' })]
  const file = (name: string) => join(root, name)
  const next = (): InferenceEvent[] => {
    const steps = JSON.parse(readFileSync(file('parent-script.json'), 'utf8')) as {
      tool?: string
      args?: Record<string, string | boolean>
      text?: string
    }[]
    const step = steps.shift() ?? { text: 'parent idle' }
    writeFileSync(file('parent-script.json'), JSON.stringify(steps))
    return step.tool
      ? [
          {
            type: 'toolcall_end',
            call: { toolUseId: '', name: step.tool, args: step.args ?? {}, ordinal: 0 },
            via: 'native',
          },
          { type: 'done', reason: 'toolUse' },
        ]
      : [
          { type: 'text_delta', delta: step.text ?? 'parent idle' },
          { type: 'done', reason: 'stop' },
        ]
  }
  const parent = new ScriptedProvider({ models, scripts: [() => next()], onExhausted: 'repeat-last' })
  const child = new ScriptedProvider({
    models,
    scripts: [
      (request) => {
        const known = existsSync(file('children.json'))
          ? (JSON.parse(readFileSync(file('children.json'), 'utf8')) as string[])
          : []
        if (!known.includes(request.sessionKey))
          writeFileSync(file('children.json'), JSON.stringify([...known, request.sessionKey]))
        return [
          { type: 'text_delta', delta: 'child turn' },
          { type: 'done', reason: 'stop' },
        ]
      },
    ],
    onExhausted: 'repeat-last',
  })
  return {
    models: () => models,
    infer: (request, options) =>
      request.sessionKey === 's'
        ? (async function* () {
            const [step] = JSON.parse(readFileSync(file('parent-script.json'), 'utf8')) as {
              hold?: boolean
            }[]
            while (step?.hold && existsSync(file('hold-parent-step'))) await pause(10)
            yield* parent.infer(request, options)
          })()
        : child.infer(request, options),
  }
}

await runWorkerExecutable({
  async buildHost(profile, _prompter, resources) {
    const root = dirname(dirname(profile.dataDir))
    let host: Awaited<ReturnType<typeof createTestHost>>['host']
    const observer = resources.observer!
    const children = existsSync(join(root, 'child-otlp-fixture')),
      otel = existsSync(join(root, 'enable-otel-fixture'))
    host = (
      await createTestHost({
        dataDir: profile.dataDir,
        // The daemon's home and profile, as in production: the Host reads the same owner policy.
        homeDir: dirname(profile.dataDir),
        profileInputs: { user: { name: profile.name } },
        workspaceRoot: root,
        disableSessionTitle: true,
        // Children use the real Base package (its subagent extension, default loop and OTLP provider).
        ...(children
          ? {
              packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
              provider: await childFixtureProvider(root),
              limits: { 'lease.ttl_ms': 14_400_000 },
            }
          : {}),
        ...(otel
          ? {
              packages: {
                '@agnes/base': {
                  plugins: [
                    {
                      declaration: {
                        id: 'loop:agnes.default',
                        export: 'defaultLoopPlugin',
                        apiRange: '^5.0.0',
                        default: true,
                        inject: ['loops'],
                        provide: [],
                        runtime: 'in-process' as const,
                      },
                      entry: normalizePluginExport(defaultLoopPlugin),
                    },
                    {
                      declaration: {
                        id: 'observability:otel',
                        export: 'observabilityPlugin',
                        apiRange: '^5.0.0',
                        default: true,
                        inject: ['providers'],
                        provide: [],
                        runtime: 'in-process' as const,
                      },
                      entry: normalizePluginExport(observabilityPlugin),
                    },
                  ],
                },
              },
            }
          : {}),
        observer: {
          ...observer,
          privateRoot: join(root, 'witness'),
          async authorize(id, credential, signal, command) {
            if (command?.operation === 'activate' && existsSync(join(root, 'hold-owner-authorization'))) {
              await writeFile(join(root, 'owner-authorization-entered'), JSON.stringify(command))
              while (existsSync(join(root, 'hold-owner-authorization'))) await pause(10)
            }
            return observer.authorize(id, credential, signal, command)
          },
          continuity: {
            ...observer.continuity,
            async inspect(id, signal) {
              if (existsSync(join(root, 'source-witness-unavailable')))
                return { state: 'continuityUnavailable' }
              return observer.continuity.inspect(id, signal)
            },
            async enroll(id, streamId, signal) {
              if (existsSync(join(root, 'source-witness-unavailable')))
                throw Error('syntheticSourceWitnessUnavailable')
              return observer.continuity.enroll(id, streamId, signal)
            },
            async witness(id, input, signal) {
              if (existsSync(join(root, 'source-witness-unavailable')))
                throw Error('syntheticSourceWitnessUnavailable')
              const rows = await host.readSessionRows(id, { fromSeq: input.seq, toSeq: input.seq, limit: 1 })
              if (rows[0]?.type === 'x/observer/prepared' && existsSync(join(root, 'hold-prepared'))) {
                await writeFile(join(root, 'writer-entered'), 'synthetic')
                // Test an uncooperative trusted write: cancellation must still drain this exact work.
                while (existsSync(join(root, 'hold-prepared'))) await pause(10)
              }
              if (rows[0]?.type === 'x/observer/receipt' && existsSync(join(root, 'fail-receipt')))
                throw Error('syntheticReceiptWitnessFailure')
              await observer.continuity.witness(id, input, signal)
            },
          },
        },
      })
    ).host
    return host
  },
})
