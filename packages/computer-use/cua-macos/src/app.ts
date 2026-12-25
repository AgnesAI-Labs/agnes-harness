import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import type { macControlStamp } from './index.js'

export type AppCommand =
  | { method: 'list'; params: Record<string, never> }
  | { method: 'find' | 'open' | 'new' | 'activate' | 'hide' | 'restore' | 'quit'; params: { query: string } }

// One request per verified local helper. Pairing material stays out of argv and JSON results.
export async function runAppCommand(
  bin: string,
  executableSha256: string,
  command: AppCommand,
  stamp: ReturnType<typeof macControlStamp>,
  diagnostics: NodeJS.WritableStream,
  signal: AbortSignal,
) {
  const code = randomBytes(4).toString('hex')
  if (command.method !== 'find') diagnostics.write(`请核对本机弹窗的配对码 ${code} 和操作目标。\n`)
  signal.throwIfAborted()
  const result = promisify(execFile)(bin, ['--launch', '--app-pair', executableSha256], {
    signal,
    env: {},
    timeout: 90000,
    maxBuffer: 512 * 1024,
  })
  result.child.stdin
    ?.on('error', () => result.child.kill())
    .end(JSON.stringify({ v: 2, ...command, stamp, code }))
  const { stdout } = await result.catch((error) => {
    if (signal.aborted) throw error
    throw new Error('CHECK_EFFECT')
  })
  const receipt = JSON.parse(stdout)
  if (receipt?.v !== 2 || receipt.method !== command.method || typeof receipt.code !== 'string')
    throw Error('CHECK_EFFECT')
  if (receipt.code !== 'OK') throw new Error(receipt.code)
  return receipt
}
