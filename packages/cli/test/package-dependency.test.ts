import { Writable } from 'node:stream'
import type { PackageInstalledDescriptor, PackageOperation } from '@agnes/protocol'
import type { NodeClient } from '@agnes/sdk'
import { expect, it } from 'vitest'
import { parseArgs } from '../src/args.js'
import { reportCommandFailure } from '../src/command-failure.js'
import { runPackageCommand } from '../src/commands/package.js'

const installed: PackageInstalledDescriptor = {
  id: 'service-consumer',
  version: '1.0.0',
  source: { type: 'npm', ref: 'npm:service-consumer@1.0.0' },
  integrity: `sha256-${'a'.repeat(64)}`,
  trusted: true,
  capabilityHash: 'b'.repeat(64),
  desired: 'enabled',
  actual: 'failed',
  actualReason: 'Missing required plugin services: fixtureStore.',
  contributions: [],
  blockers: [],
  primaryStatus: {
    state: 'blocked',
    reasonCode: 'dependency-missing',
    nextAction: 'install-dependency',
    reason: { en: 'Missing dependency: fixtureStore.', 'zh-CN': '缺少依赖：fixtureStore。' },
  },
}
const operation: PackageOperation = {
  operationId: 'enable',
  operation: 'enable',
  profile: 'local-dev',
  state: 'failed',
  progress: 100,
  startedAt: '2026-09-13T00:00:00.000Z',
  updatedAt: '2026-09-13T00:00:00.000Z',
  installed,
  error: {
    code: 'E_PACKAGE_STATE',
    safeMessage: 'The package operation cannot run in the current state.',
    blockers: [],
    fixHint: 'Missing required plugin services: fixtureStore. Install and enable the provider plugin.',
  },
}
const client = {
  clientId: async () => 'client',
  packages: {
    list: async () => ({ packages: [installed] }),
    enable: async () => ({ operationId: operation.operationId, profile: operation.profile }),
    operation: { get: async () => operation },
  },
} as unknown as NodeClient

it('names the missing service in package status', async () => {
  const written: string[] = []
  await runPackageCommand(parseArgs(['package', 'status']), client, {
    write: (line) => written.push(line),
    confirm: async () => false,
  })
  expect(written.join('')).toContain('fixtureStore')
})

it.each([false, true])(
  'names the missing service on stderr when package enable fails (JSON: %s)',
  async (json) => {
    const caught = await runPackageCommand(parseArgs(['package', 'enable', installed.id, '--yes']), client, {
      write: () => {},
      confirm: async () => false,
    }).catch((error: unknown) => error)
    let output = ''
    const stderr = new Writable({
      write(chunk, _encoding, done) {
        output += String(chunk)
        done()
      },
    })
    expect(reportCommandFailure(caught, 'package', { env: {}, stderr }, json)).toBe(1)
    expect(output).toContain('E_PACKAGE_STATE')
    expect(output).toContain('fixtureStore')
  },
)
