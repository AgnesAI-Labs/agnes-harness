// Compare fresh-session use of v1 after a v3 activation failure in each plugin kind.
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newRunBase, REAL_TMP } from '../driver.ts'
import { KINDS } from '../fixtures.ts'
import { Run, versionsOf } from '../harness.ts'
import { installV1, turnIn } from '../scenario-common.ts'

const base = newRunBase()
const restart: boolean[] = []
try {
  for (const kind of KINDS) {
    const run = new Run(
      base,
      `revert-${kind}`,
      process.env.AGNES_EVAL01_USER_HOME ?? join(REAL_TMP, 'ae01-userhome'),
    )
    try {
      await run.begin(false)
      await installV1(run, kind)
      if (process.env.RESTART === '1') await run.restart()
      await turnIn(run, 'before upgrade', 'A', [kind], true)
      const upgrade = await run.add(kind, 'v3')
      const fresh = await turnIn(run, 'after failed upgrade', 'B', [kind], true)
      const passed =
        upgrade.code !== 0 && upgrade.code !== 124 && fresh.ok && versionsOf(fresh, kind) === 'v1'
      restart.push(passed)
      console.log(`${kind} ${passed ? 'pass' : 'fail'}`)
    } finally {
      await run.finish(false)
    }
  }
} finally {
  rmSync(base, { recursive: true, force: true })
}
if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, JSON.stringify({ restart }) + '\n')
