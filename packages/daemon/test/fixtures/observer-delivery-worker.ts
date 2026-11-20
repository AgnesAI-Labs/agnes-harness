import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { defaultLoopPlugin } from '@agnes/base'
import { createTestHost } from '@agnes/host/testkit'
import { observabilityPlugin } from '@agnes/observability'
import { normalizePluginExport } from '@agnes/plugin-runtime/host'
import { runWorkerExecutable } from '@agnes/worker-runtime'

await runWorkerExecutable({
  async buildHost(profile, _prompter, resources) {
    const root = dirname(dirname(profile.dataDir))
    let host: Awaited<ReturnType<typeof createTestHost>>['host']
    const observer = resources.observer!
    host = (
      await createTestHost({
        dataDir: profile.dataDir,
        // The daemon's home and profile, as in production: the Host reads the same owner policy.
        homeDir: dirname(profile.dataDir),
        profileInputs: { user: { name: profile.name } },
        workspaceRoot: root,
        disableSessionTitle: true,
        ...(existsSync(join(root, 'enable-otel-fixture'))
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
