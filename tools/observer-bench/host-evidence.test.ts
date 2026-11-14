import { expect, it } from 'vitest'
import {
  type CapturedHost,
  filterHostEvidence,
  HostSampling,
  parsePower,
  sameRuntimeInvocation,
} from './host-evidence-parse.js'

const salt = 'a'.repeat(32)
const facts = (): CapturedHost => ({
  node: { platform: 'darwin', arch: 'arm64', model: 'Apple M4', logicalCpus: 10, memoryBytes: 17179869184 },
  runtime: {
    version: 'v24.20.0',
    execPath: '/observer-fixture/private-account/toolchain/node',
    sha256: 'b'.repeat(64),
    home: '/observer-fixture/private-account',
  },
  osVersion: '15.6.1\n',
  osBuild: '24G90\n',
  roots: [
    {
      mapped: true,
      deviceKey: '99',
      storage: {
        DeviceIdentifier: 'disk3s5',
        FilesystemType: 'apfs',
        Internal: true,
        SolidState: true,
        BusProtocol: 'Apple Fabric',
        SMARTStatus: 'Verified',
        VolumeUUID: 'secret-uuid',
        MediaName: 'private-secret',
      },
    },
  ],
  power: parsePower(
    "Now drawing from 'AC Power'\nprivate-secret",
    'Battery Power:\n lowpowermode 0\nAC Power:\n lowpowermode 0\n',
  ),
})
it('projects only qualified host fields and redacts account/UUID/disk identifiers before emission', () => {
  const result = filterHostEvidence(facts(), salt)
  expect(result).toMatchObject({
    qualification: 'sampled-reference',
    runtime: { execPath: '<USER_HOME>/…/node', basename: 'node' },
    storage: [{ solidState: true, internal: true }],
  })
  const text = JSON.stringify(result)
  for (const secret of [
    'private-account',
    'private-secret',
    'secret-uuid',
    'disk3s5',
    'VolumeUUID',
    'MediaName',
  ])
    expect(text).not.toContain(secret)
})
it('refuses missing/shifted metadata or changed literal runtime paths despite matching hashes', () => {
  for (const change of [
    (f: CapturedHost) => {
      if (f.roots[0]) f.roots[0].mapped = false
    },
    (f: CapturedHost) => {
      if (f.roots[0]) delete (f.roots[0].storage as Record<string, unknown>).Internal
    },
    (f: CapturedHost) => {
      f.power = undefined
    },
    (f: CapturedHost) => {
      f.node.logicalCpus = 11
    },
  ]) {
    const input = facts()
    change(input)
    expect(filterHostEvidence(input, salt).qualification).toBe('unverified')
  }
  const a = facts().runtime,
    b = { ...a, execPath: `${a.execPath}x` }
  expect(sameRuntimeInvocation(a, b)).toBe(false)
  expect(parsePower("Now drawing from 'AC Powfr'", 'AC Power:\n lowpowermode 0')).toBeUndefined()
  expect(parsePower("Now drawing from 'AC Power'", 'AC Power:\n lowpowermode 2')).toBeUndefined()
})
it('keeps evidence gaps/transitions/saturation unverified without inventing continuous power proof', () => {
  const power = facts().power as NonNullable<CapturedHost['power']>,
    s = new HostSampling()
  expect(s.status().qualification).toBe('unverified')
  expect(s.observe(0, power)).toBe(true)
  expect(s.due(29999)).toBe(false)
  expect(s.due(30000)).toBe(true)
  expect(s.observe(33000, power)).toBe(false)
  expect(s.status()).toMatchObject({ qualification: 'unverified', continuousPower: 'unverified' })
  const transition = new HostSampling()
  transition.observe(0, power)
  expect(transition.observe(1, { ...power, source: 'Battery Power' })).toBe(false)
  const cap = new HostSampling()
  for (let i = 0; i < 128; i++) cap.observe(i, power)
  expect(cap.observe(128, power)).toBe(false)
})

it('never emits secret mutations as model/power/path metadata or raw command errors', () => {
  const input = facts()
  input.node.model = 'private-secret'
  input.power = { source: 'private-secret', lowPowerMode: 0 } as unknown as NonNullable<CapturedHost['power']>
  input.runtime.execPath = '/observer-fixture/private-account/private-secret/node'
  const result = filterHostEvidence(input, salt)
  expect(result.qualification).toBe('unverified')
  expect(JSON.stringify(result)).not.toContain('private-secret')
  expect(JSON.stringify(result)).not.toContain('private-account')
  input.osVersion = 'private-secret command error'
  expect(JSON.stringify(filterHostEvidence(input, salt))).not.toContain('private-secret')
})
