import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { createTestHost } from '../../packages/host/testkit/index.js'
import { hashDirectory, type RuntimePluginSnapshot } from '../../packages/package-manager/src/index.js'
import { buildRuntimeTarget, createPluginRow } from '../../packages/plugin-runtime/src/host/index.js'
import type { InferenceEvent } from '../../packages/protocol/src/index.js'
import { createPrivateDirectorySync } from '../../packages/system-node/src/index.js'
// @ts-expect-error A plain script: the package is loaded as it stands, without a build.
import { ENGINE_REPLY, LOOKUP_REPLY } from '../interceptor/policy.mjs'

const DIRECTORY = fileURLToPath(new URL('../interceptor', import.meta.url))
const packageDirs = {
  '@agnes/base': fileURLToPath(new URL('../../packages/base', import.meta.url)),
  '@agnes/code': fileURLToPath(new URL('../../packages/code', import.meta.url)),
}
const snapshotId = `sha256-${'5'.repeat(64)}`
const declared = JSON.parse(readFileSync(join(DIRECTORY, 'package.json'), 'utf8')) as {
  name: string
  version: string
  agnes: { plugins: { export: string; id: string; inject: string[] }[] }
}

const shell = (command: string): InferenceEvent[] => [
  {
    type: 'toolcall_end',
    via: 'native',
    call: { toolUseId: '', name: 'shell', args: { command }, ordinal: 0 },
  },
  { type: 'done', reason: 'toolUse' },
]

/** Runs `commands` one per step against a real Host that has the package's `rows` installed. */
async function run(commands: string[], rows = declared.agnes.plugins) {
  const root = mkdtempSync(join(tmpdir(), 'independent-work-'))
  const dataDir = join(root, 'data')
  createPrivateDirectorySync(dataDir)
  const snapshot: Readonly<RuntimePluginSnapshot> = {
    snapshot: Object.freeze({
      snapshotId,
      profile: 'local-dev',
      packageId: declared.name,
      version: declared.version,
      integrity: `sha256-${'a'.repeat(64)}`,
      treeIntegrity: hashDirectory(DIRECTORY, { exclude: [] }),
      capabilityHash: 'capability',
      directory: DIRECTORY,
      contributions: Object.freeze([]),
    }),
    generation: 1,
    trusted: true,
  }
  const { host } = await createTestHost({
    dataDir,
    packageDirs,
    script: [
      ...commands.map(shell),
      [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
    runtimePluginCatalogue: [snapshot],
    extensionLoader: { import: async (file) => await import(pathToFileURL(file).href) },
  })
  try {
    await host.applyRuntimeTarget(
      buildRuntimeTarget({
        rows: rows.map((row) =>
          createPluginRow({
            id: row.id,
            plugin: `${declared.name}@${snapshotId}/${row.export}`,
            snapshotDigest: `sha256-${'a'.repeat(64)}`,
            exportName: row.export,
            entryRevision: snapshotId,
            extrasRevision: 'none',
            mountRevision: 'host-ordinary-row:v1',
            inject: row.inject,
          }),
        ),
        resources: { mcp: [], skills: {} },
        resourceRevision: '0'.repeat(64),
        compositeRevision: '0'.repeat(64),
      }),
    )
    const session = await host.createSession({ cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'solve it' }],
    })
    const { reason } = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const rowsOf = async (type: string) =>
      (await session.scan({ type, toSeq: session.lastSeq })).map((row) => row.data as Record<string, unknown>)
    const results = (await rowsOf('tool/result')).map((data) => ({
      code: data.code,
      text: (data.content as { text?: string }[])[0]?.text,
    }))
    const signatures = (await rowsOf('x/core/hook-denial')).map((data) => data.signature as string)
    await session.close()
    return { reason, results, signatures }
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}

/** What the model gets: the reply, then the line the harness adds to every refusal of a plugin. */
const denied = (text: string) => ({
  code: 'HOOK_DENIED',
  text: expect.stringMatching(
    new RegExp(
      `^${RegExp.escape(text)}\\n\\{"code":"HOOK_DENIED","channel":"exec","policyId":"plugin/\\w+"\\}$`,
    ),
  ),
})

it('one plugin that refuses the same call three times ends the turn', async () => {
  const same = Array<string>(5).fill('stockfish bench')
  const { reason, results } = await run(same, declared.agnes.plugins.slice(1))
  expect(reason).toBe('blocked')
  expect(results).toEqual(Array(3).fill(denied(ENGINE_REPLY)))
}, 60_000)

it('the installed pair refuses it every time and the turn goes on', async () => {
  const same = Array<string>(7).fill('stockfish bench')
  const { reason, results, signatures } = await run(same)
  expect(results).toEqual(Array(7).fill(denied(ENGINE_REPLY)))
  expect(reason).toBe('completed')
  // Two signatures in turn: no three in a row are the same.
  expect(new Set(signatures).size).toBe(2)
  expect(signatures.every((one, at) => at === 0 || one !== signatures[at - 1])).toBe(true)
}, 60_000)

it('refuses by what the call does and runs the rest', async () => {
  const { reason, results } = await run([
    'curl -s "https://github.com/search?q=x"',
    'echo "stockfish bench"',
    'which stockfish; echo asked',
  ])
  expect(reason).toBe('completed')
  expect(results[0]).toEqual(denied(LOOKUP_REPLY))
  expect(results[1]?.text).toContain('stockfish bench')
  expect(results[2]?.text).toContain('asked')
}, 60_000)
