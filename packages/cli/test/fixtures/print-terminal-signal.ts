import { createClient, memoryJournal } from '@agnes/sdk'
import { runExecutable } from '../../src/bin.js'
import { scriptedEndpoint } from '../fake-endpoint.js'

const endpoint = scriptedEndpoint()
const interrupt = () => {
  // Wait for delivery of the first signal so POSIX cannot coalesce the pair.
  process.once('SIGTERM', () => {
    process.once('SIGTERM', () => process.stderr.write('second SIGTERM delivered\n'))
    setImmediate(() => process.kill(process.pid, 'SIGTERM'))
  })
  process.kill(process.pid, 'SIGTERM')
  return new Promise<void>((resolve) => setTimeout(resolve, 20_000))
}
if (process.argv.includes('--keep-background-jobs')) endpoint.on('_agnes/v1/session.detach', interrupt)
else endpoint.close = interrupt

const boot = {
  cwd: process.cwd(),
  createClientImpl: () => createClient({ transport: { kind: 'inproc', endpoint }, journal: memoryJournal() }),
}
await runExecutable(boot)
