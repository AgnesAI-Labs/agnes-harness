import type { ChannelConfiguration, PersistenceMetadataPort } from '@agnes/extension-api'
import type { ChannelAuthProviderEntry } from '@agnes/host-extensions/profile/channel-auth'
import type { PermissionEffectAdmission } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { channelAuthCredentialStages } from '../../src/runtime/assemble/channel-auth-credentials.js'

it('recovers stale scoped credentials after reopening without losing references or a concurrent claim', async () => {
  const cases = ['abandoned', 'live', 'stored', 'recent', 'late', 'committed', 'retirement'] as const
  const refFor = (key: (typeof cases)[number]) =>
    `secret://wechat/ch-wechat-${'a'.repeat(16)}-${key}-01234567`
  const databases = new Map<string, Map<string, unknown>>()
  const metadata: PersistenceMetadataPort = {
    namespace(owner, name) {
      const key = JSON.stringify([owner, name])
      const map = databases.get(key) ?? new Map<string, unknown>()
      databases.set(key, map)
      return {
        get: (name) => map.get(name),
        set: (name, value) => void map.set(name, value),
        delete: (name) => void map.delete(name),
        entries: () => [...map].map(([name, value]) => ({ key: name, value })),
        transaction: (work) => work(),
      }
    },
  }
  const configuration = (account: string): ChannelConfiguration => ({
    instances: [{ id: 'qr', credentialRefs: { account }, allowFrom: [], requireMention: false }],
  })
  let current = configuration(refFor('live'))
  let providerActive = true
  const entry = {
    extension: 'plugin/wechat',
    packageId: '@acme/wechat',
    manifest: { id: 'wechat' },
    assertCurrent() {
      if (!providerActive) throw new Error('Channel retired')
    },
    sessionBinding: { configuration: () => current },
  } as ChannelAuthProviderEntry
  const files = new Set(cases.map(refFor))
  const log = { debug() {}, info() {}, error() {}, warn: vi.fn() }
  const remove = async (ref: string, admission: PermissionEffectAdmission) => {
    await admission.verify()
    if (ref === refFor('late')) current = configuration(ref)
    if (ref === refFor('retirement')) providerActive = false
    admission.assertActive()
    files.delete(ref)
  }
  const profile = 'local'
  const scope = { metadata, profile, storeIdentity: 'fixture-store', log, clock: () => 100, remove }
  const before = channelAuthCredentialStages(scope)
  metadata.namespace('host:channels', 'profile:local').set('another-channel', ['other'])
  metadata
    .namespace('other', 'profile:local:managed:channel')
    .set('managed-config:channel', configuration(refFor('stored')))
  for (const [index, key] of cases.entries()) {
    const attemptId = (index + 1).toString().repeat(32)
    before.reserve({
      attemptId,
      extension: entry.extension,
      packageId: entry.packageId,
      expiresAt: key === 'recent' ? 110 : 90,
      refs: [refFor(key)],
    })
    if (key === 'committed') before.finish(attemptId, true)
  }
  const signal = new AbortController().signal
  await before.reap(entry, signal)
  expect(files).toEqual(new Set(cases.map(refFor)))
  const reopened = channelAuthCredentialStages(scope)
  await reopened.reap({ ...entry, packageId: '@acme/another-wechat' }, signal)
  expect(files).toEqual(new Set(cases.map(refFor)))
  await reopened.reap(entry, signal)
  expect(files).toEqual(new Set(cases.filter((key) => key !== 'abandoned').map(refFor)))
})
