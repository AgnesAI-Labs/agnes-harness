import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { authorizedDriverCommand } from './dispatch-authorization.js'

const execute = promisify(execFile)

export async function inspectPosixDriverArchive(archive: string) {
  const options = { timeout: 20_000, maxBuffer: 128 * 1024, env: { PATH: '/usr/bin:/bin' } }
  const [names, verbose] = await Promise.all([
    authorizedDriverCommand(() => execute('/usr/bin/tar', ['-tzf', archive], options)),
    authorizedDriverCommand(() => execute('/usr/bin/tar', ['-tvzf', archive], options)),
  ])
  return {
    names: names.stdout.trimEnd().split(/\r?\n/u),
    verbose: verbose.stdout.trimEnd().split(/\r?\n/u),
  }
}
