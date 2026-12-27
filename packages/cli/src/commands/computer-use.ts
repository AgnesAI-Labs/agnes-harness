import type { ParsedArgs } from '../args.js'
import { UsageError } from '../errors.js'

const localCommands = [
  'status',
  'stop-all',
  'install',
  'uninstall',
  'permissions',
  'permissions accessibility',
  'permissions screenRecording',
  'start',
  'demo',
] as const
export function validateNativeCommand(parsed: ParsedArgs) {
  const args = parsed.positional[0] === 'native' ? parsed.positional.slice(1) : parsed.positional
  const name = args.join(' ') || 'status'
  const command = localCommands.find((item) => item === name)
  const unsupported = Object.entries(parsed).some(
    ([key, value]) =>
      !['positional', 'command', 'json', 'rest'].includes(key) && value !== undefined && value !== false,
  )
  if (
    parsed.command === 'computer-use' &&
    !unsupported &&
    !parsed.json &&
    !parsed.rest.length &&
    args.length === 2 &&
    args[0] === 'actions' &&
    args[1] &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(args[1])
  )
    return { actions: args[1] } as const
  if (parsed.command === 'computer-use' && !unsupported && !parsed.rest.length && args[0] === 'app') {
    if (args.length === 2 && args[1] === 'list') return { method: 'list', params: {} } as const
    const method = (['find', 'open', 'new', 'activate', 'hide', 'restore', 'quit'] as const).find(
      (item) => item === args[1],
    )
    const query = args[2]
    if (
      method &&
      args.length === 3 &&
      query?.trim() &&
      query.length <= 128 &&
      !/[/:\\\p{C}\p{Zl}\p{Zp}]/u.test(query)
    )
      return { method, params: { query } }
  }
  if (
    parsed.command !== 'computer-use' ||
    !command ||
    unsupported ||
    parsed.rest.length ||
    args.some((x) => !x || /\s/.test(x)) ||
    (parsed.json && (command.startsWith('permissions') || ['start', 'uninstall'].includes(command)))
  )
    throw new UsageError(
      'agh computer-use [native] install | status | stop-all | permissions | start | demo | app | uninstall',
    )
  return command
}
