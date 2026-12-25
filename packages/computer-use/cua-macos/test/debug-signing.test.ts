import { expect, it, vi } from 'vitest'
import { debugInputs, signDebug } from '../scripts/debug.mjs'

const native = vi.hoisted(() => ({ signer: '', installed: false }))
vi.mock('node:child_process', () => ({
  spawnSync(command: string, args: string[]) {
    if (command !== '/usr/bin/codesign') throw new Error('Unexpected command')
    const identity = 'B'.repeat(40)
    if (args.includes('--sign')) {
      expect(args).toContain('--entitlements')
      expect(args[args.indexOf('--entitlements') + 1]).toMatch(/Automation\.entitlements$/)
      const value = args[args.indexOf('--sign') + 1]
      if (
        value === '-' ||
        (native.installed &&
          value === identity &&
          args[args.indexOf('--keychain') + 1] === '/fixture/keychain')
      ) {
        native.signer = value
        return { status: 0 }
      }
      return { status: 1 }
    }
    if (args.includes('--display'))
      return { status: 0, stderr: native.signer === '-' ? 'Signature=adhoc' : '' }
    const requirement =
      '=identifier "ai.agnes.computer-use.debug"' +
      (native.signer === '-' ? '' : ` and certificate leaf = H"${identity}"`)
    return { status: args.includes('--verify') && args.includes(requirement) ? 0 : 1 }
  },
}))

it('uses only the selected private keychain and never retries a missing key with ad hoc signing', () => {
  const local = debugInputs({
    AGH_CU_DEBUG_IDENTITY: 'B'.repeat(40),
    AGH_CU_DEBUG_KEYCHAIN: '/fixture/keychain',
  })
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(() => signDebug('/fixture/app', local)).toThrow('AGH_CU_DEBUG_IDENTITY')
    expect(native.signer).toBe('')
    native.installed = true
    signDebug('/fixture/app', local)
    expect(native.signer).toBe('B'.repeat(40))
    expect(warning).not.toHaveBeenCalled()
    signDebug('/fixture/app', debugInputs({}))
    expect(native.signer).toBe('-')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Screen Recording'))
  } finally {
    warning.mockRestore()
  }
})
