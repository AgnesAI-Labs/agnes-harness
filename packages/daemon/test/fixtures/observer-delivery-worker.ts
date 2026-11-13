import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { createTestHost } from '@agnes/host/testkit'
import { runWorkerExecutable } from '@agnes/worker-runtime'

await runWorkerExecutable({
  async buildHost(profile, _prompter, resources) {
    const root = dirname(dirname(profile.dataDir))
    let host: Awaited<ReturnType<typeof createTestHost>>['host']
    const observer = resources.observer!
    host = (
      await createTestHost({
        dataDir: profile.dataDir,
        workspaceRoot: root,
        disableSessionTitle: true,
        observer: {
          ...observer,
          privateRoot: join(root, 'witness'),
          continuity: {
            ...observer.continuity,
            async witness(id, input, signal) {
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
