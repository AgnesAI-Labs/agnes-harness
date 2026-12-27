import { pairedPolicy } from './comparison.js'
import { check } from './evidence.js'
import { pins } from './freeze.js'
import { initialize, initializeComparison, load, openJournal } from './journal.js'
import { deck, policy } from './plan.js'

function main([action, dir, file, extra, ...rest]: string[]) {
  if (action === 'comparison-policy' && !dir) return pairedPolicy
  if (action === 'plan' && !file && (dir === 'darwin' || dir === 'win32'))
    return { policy, samples: deck(dir) }
  check(dir && file && rest.length === 0, 'command arguments')
  if (action === 'freeze-comparison' && !extra) return initializeComparison(dir, load(file))
  const cfg = pins(load(file))
  if (action === 'freeze') return initialize(dir, cfg, extra)
  const run = openJournal(dir, cfg)
  if (action === 'record' && extra) return run.record(load(extra))
  if (action === 'start' && extra === '--attended') return run.start()
  check(extra === undefined, 'extra arguments')
  if (action === 'next') return run.next
  if (action === 'report') return run.report
  if (action === 'form') return run.form()
  throw new Error('05A: expected plan, freeze, next, start --attended, form, record or report')
}
try {
  const result = main(process.argv.slice(2))
  if ('command' in result) {
    const { command, ...card } = result
    console.log(JSON.stringify(card, null, 2))
    console.log(command)
  } else console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error(
    error instanceof Error && error.message.startsWith('05A:')
      ? error.message
      : '05A: cannot read or create private evidence. Check JSON, path and existing trial.',
  )
  process.exitCode = 1
}
