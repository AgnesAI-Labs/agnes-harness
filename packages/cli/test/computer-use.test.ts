import { describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/args.js'
import { validateNativeCommand } from '../src/commands/computer-use.js'
import { UsageError } from '../src/errors.js'

describe('computer-use CLI status', () => {
  it.each(['debug', 'release'])('advertises only the %s Mac commands in shell completion', async (build) => {
    vi.stubGlobal('__AGH_LOCAL_MAC_CUA__', build === 'debug')
    vi.stubGlobal('__AGH_RELEASE_MAC_CUA__', build === 'release')
    vi.resetModules()
    try {
      const { completionSpec } = await import('../src/completion-spec.js')
      const spec = completionSpec()
      expect(spec.commands).toContain('computer-use')
      expect(spec.subcommands.doctor).toContain('computer-use')
      expect(spec.valueFlags).toContain('--bundle')
      const verbs = ['install', 'status', 'stop-all', 'permissions', 'uninstall']
      if (build === 'debug') verbs.push('native', 'app', 'demo', 'start')
      expect(spec.subcommands['computer-use']?.toSorted()).toEqual(verbs.toSorted())
    } finally {
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  })

  it('validates native commands before touching the desktop or starting a daemon', () => {
    const command = (...args: string[]) => validateNativeCommand(parseArgs(['computer-use', ...args]))
    expect(command('native', 'status', '--json')).toBe('status')
    expect(command('native', 'stop-all', '--json')).toBe('stop-all')
    expect(() => command('stop-all', '--connect', 'other')).toThrow(UsageError)
    expect(() => command('stop-all', 'grant')).toThrow(UsageError)
    expect(command('native', 'app', 'list', '--json')).toEqual({ method: 'list', params: {} })
    for (const action of ['find', 'open', 'new', 'activate', 'hide', 'restore', 'quit'])
      expect(command('app', action, 'Example Editor')).toEqual({
        method: action,
        params: { query: 'Example Editor' },
      })
    for (const args of [
      ['list', 'extra'],
      ['activate'],
      ['quit', 'a', 'b'],
      ['open', 'x', '--force'],
      ['new', '/Applications/A.app'],
      ['find', 'a\nb'],
      ['hide', ' '],
      ['quit', 'a'.repeat(129)],
      ['find', 'a', '--connect', 'remote'],
      ['force-quit', 'x'],
    ])
      expect(() => command('app', ...args)).toThrow(UsageError)
    expect(command('install')).toBe('install')
    expect(command('permissions')).toBe('permissions')
    for (const pane of ['accessibility', 'screenRecording'])
      expect(command('permissions', pane)).toBe(`permissions ${pane}`)
    for (const args of [
      ['native', 'start', '--connect', 'other'],
      ['status', '--bundle', '@agnes/fusion-x#fusion-x'],
      ['demo', 'unexpected'],
      ['uninstall', '--force'],
      ['start', '--permission', 'full-access'],
      ['native', 'restart'],
      ['rescue', 'repair'],
      ['permissions', 'grant'],
      ['permissions', 'inputMonitoring'],
      ['operation'],
    ]) {
      expect(() => command(...args)).toThrow(UsageError)
    }
  })
})
