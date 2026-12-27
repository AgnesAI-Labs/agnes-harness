import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostToolDispatchInput } from '@agnes/core'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import { privateArtifactDeleteAvailable } from '@agnes/system-node'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectComputerUseArtifacts } from '../../src/runtime/computer-use/index.js'
import {
  authorizedNativeDispatch,
  nativeDispatchCurrent,
} from '../../src/runtime/sessions/native-action-dispatch.js'

it.each(['current', 'revoked', 'cancelled'])(
  'limits a delayed native action to live worker authority (%s)',
  async (state) => {
    const controller = new AbortController()
    let late: (() => boolean) | undefined
    let revoked = false
    const dispatch = authorizedNativeDispatch({
      async dispatch() {
        expect(nativeDispatchCurrent()).toBe(true)
        late = AsyncLocalStorage.bind(nativeDispatchCurrent)
        await Promise.resolve()
        revoked = state === 'revoked'
        if (state === 'cancelled') controller.abort()
        expect(nativeDispatchCurrent()).toBe(state === 'current')
        return { phase: 'responded', result: { content: [] } }
      },
    })
    const context: Pick<HostToolDispatchInput['context'], 'signal' | 'nativeActionInvocation'> = {
      signal: controller.signal,
      nativeActionInvocation: { invoke: async () => [] },
    }
    const input: HostToolDispatchInput = {
      name: 'computer_use',
      args: { method: 'listApps', params: {} },
      attempt: 1,
      context: context as HostToolDispatchInput['context'],
      invoke: async () => ({ content: [] }),
    }
    const authorize = async () => () => {
      if (revoked) throw new Error('workspace revoked')
    }
    await expect(dispatch({ ...input, attempt: 2 }, authorize)).resolves.toMatchObject({ phase: 'not_sent' })
    await expect(dispatch(input, authorize)).resolves.toMatchObject({
      phase: state === 'current' ? 'responded' : 'may_have_sent',
    })
    expect(late?.()).toBe(false)
  },
)

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-cu-host-'))
  dirs.push(dir)
  return dir
}
const platform = (os: string, arch = 'arm64') => ({ os, snapshot: () => ({ arch }) })
const profile = (enabled: boolean) =>
  ({
    hash: 'h',
    computerUse: {
      enabled,
      appAccess: 'any',
      appAllowlist: [],
      retention: { maxRecentPerSession: 1 },
      capture: { maxImageDimension: 1, maxBytesPerImage: 1, maxCapturesPerHour: 1 },
    },
  }) as unknown as Pick<ResolvedProfile, 'computerUse' | 'hash'>
const log = { debug() {}, info() {}, warn() {}, error() {} }
const inspect = (dir: string, enabled: boolean, os = process.platform) =>
  inspectComputerUseArtifacts({
    profile: profile(enabled),
    dataDir: dir,
    platform: platform(os),
    nativePlatform: process.platform,
    clock: () => 0,
    log,
  })

describe('Computer Use artifact retention', () => {
  it('keeps shared CAS writes private independently of screenshot capture', () => {
    const retention = inspect(dataDir(), false)
    expect(retention.metadataPresent).toBe(false)
    expect('privateArtifactStore' in retention.contextFor({ privateArtifactStore: true })).toBe(
      privateArtifactDeleteAvailable(),
    )
  })

  it('keeps the writer and collector once screenshot metadata exists, even when disabled', () => {
    const dir = dataDir()
    mkdirSync(join(dir, 'artifacts', 'computer-use-meta'), { recursive: true })
    const retention = inspect(dir, false)
    expect(retention.metadataPresent).toBe(true)
  })

  it('hands the private artifact store only to the Host-granted artifacts seam', () => {
    const retention = inspect(dataDir(), true)
    expect(retention.contextFor({})).toEqual({})
  })

  it('never retains for a platform other than the one the process runs on', () => {
    const retention = inspect(dataDir(), true, process.platform === 'linux' ? 'darwin' : 'linux')
    expect(retention.contextFor({ privateArtifactStore: true })).toEqual({})
    expect(retention.startCollector()).toBeUndefined()
  })
})
