import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { prepareReleaseFixture } from './release.js'
import { importPublic } from './revision.js'

it('builds the ordinary fixture and SDK from the selected checkout public exports with provenance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'observer-release-fixture-'))
  try {
    const prepared = await prepareReleaseFixture(process.cwd(), root)
    expect(prepared.imports.map((i) => i.specifier)).toEqual(['@agnes/sdk', '@agnes/protocol/gen/model'])
    expect(prepared.imports.every((i) => i.path.startsWith(process.cwd()))).toBe(true)
    expect(prepared.schema.observation).toBe('supported')
    expect(prepared.plugin.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(
      JSON.parse(readFileSync(join(root, 'plugin/package.json'), 'utf8')).agnes.plugins[0],
    ).toMatchObject({ export: 'main', apiRange: '^5.0.0' })
    expect(prepared.sdk.sha256).toMatch(/^[a-f0-9]{64}$/)
    const pkg = JSON.parse(readFileSync(join(root, 'plugin/package.json'), 'utf8'))
    const { parseAgnesPluginEntries } = await importPublic(process.cwd(), '@agnes/package-manager')
    expect(() => parseAgnesPluginEntries(pkg.name, pkg.agnes.plugins)).not.toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('uses the actual public SDK transport and model-selection contracts', async () => {
  const { selectFixedModel, releaseTransport } = await import('./release.js')
  const { importPublic } = await import('./revision.js')
  const sdk = await importPublic(process.cwd(), '@agnes/sdk')
  const protocol = await importPublic(process.cwd(), '@agnes/protocol')
  let selected: unknown
  const session = new sdk.Session(
    {
      async call(method: string, params: unknown) {
        const checked = protocol.validateMethod(method, 'params', params)
        if (!checked.ok) throw new Error('public model selection rejected')
        selected = params
        return {}
      },
    },
    's',
  )
  const socket = () =>
    sdk.unixTransport(
      releaseTransport({ socketPath: '/tmp/synthetic.sock', pid: 45, processStartId: 'synthetic' }),
    )
  // On Windows the daemon listens only on a pipe and the SDK refuses every unverified local path.
  if (process.platform === 'win32') expect(socket).toThrow('Windows pipe requires a verified server identity')
  else expect(socket).not.toThrow()
  expect(() =>
    sdk.unixTransport(
      releaseTransport({ socketPath: '\\\\.\\pipe\\synthetic', pid: 45, processStartId: 'synthetic' }),
    ),
  ).not.toThrow()
  await selectFixedModel(session)
  expect(selected).toEqual({ sessionId: 's', slot: 'primary', route: 'observer-bench', model: 'fixed' })
})

it('retains unpublished release probes as unknown rather than completed ownership evidence', async () => {
  const { releaseProbeCleanup } = await import('./release.js')
  const root = mkdtempSync(join(tmpdir(), 'observer-provisional-probe-'))
  try {
    writeFileSync(join(root, '42-release.jsonl.pending'), '{"partial')
    writeFileSync(join(root, 'foreign.txt'), 'ignored')
    const result = await releaseProbeCleanup(root, async () => ({ state: 'dead' }))
    expect(result).toMatchObject({
      observedArtifactCount: 1,
      status: 'unverified',
      processes: [
        {
          claimedPid: 42,
          artifactState: 'pending-unverified',
          identityAfter: { state: 'unknown' },
        },
      ],
    })
    expect(result.processes[0]).not.toHaveProperty('pid')
    expect(result.processes[0]).not.toHaveProperty('sha256')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
