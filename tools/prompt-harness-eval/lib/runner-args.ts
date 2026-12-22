import { parseArgs } from 'node:util'
import { external } from './paths.js'

export function runnerArgs() {
  const { values, positionals } = parseArgs({
    options: { 'api-key-env': { type: 'string' } },
    allowPositionals: true,
  })
  return {
    outDir: external(positionals[0]),
    limit: positionals[1] ? Number(positionals[1]) : undefined,
    apiKeyEnv: values['api-key-env'],
  }
}
