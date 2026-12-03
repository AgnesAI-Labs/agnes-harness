import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hashDirectory, type RuntimePluginSnapshot } from '@agnes/package-manager'
import { expect, it, vi } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

it('does not register an intrinsic MCP tool without an installed plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agh-mcp-tool-'))
  const bridge = vi.fn(async () => ({ host: 'Agnes Harness', items: [] }))
  const h = await createTestHost({ dataDir: dir, mcpManage: bridge })
  try {
    expect(h.host.kernel.tools.list().map((t) => t.name)).not.toContain('mcp_manage')
    expect(h.host.extensionRows.current().map((r) => r.id)).not.toContain('ext:agnes/mcp-manage')
  } finally {
    await h.host.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('settles a daemon definition conflict as refused before any effect, without asking what happened', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-mcp-refusal-'))
  // The bundled helper's own tool, installed as a third-party snapshot so its row gets the MCP port.
  const helper = await import(
    new URL('../../../package-manager/bundled-plugins/mcp-helper/index.mjs', import.meta.url).href
  )
  const packageId = 'fixture/mcp-helper'
  const directory = join(root, 'plugin')
  await mkdir(directory)
  await writeFile(join(directory, 'index.mjs'), 'synthetic mcp helper')
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      name: packageId,
      version: '1.0.0',
      type: 'module',
      exports: './index.mjs',
      agnes: { plugins: [{ export: 'mcpHelper', apiRange: '^5.0.0', default: true, inject: ['tools'] }] },
    }),
  )
  const source: RuntimePluginSnapshot = {
    generation: 1,
    trusted: true,
    snapshot: {
      packageId,
      version: '1.0.0',
      snapshotId: `sha256-${'1'.repeat(64)}`,
      integrity: `sha256-${'2'.repeat(64)}`,
      treeIntegrity: hashDirectory(directory, { exclude: [] }),
      capabilityHash: 'fixture',
      directory,
      profile: 'local-dev',
      contributions: [],
    },
  }
  // The reply the supervisor sends for a prepare whose serverId exists with another definition.
  const bridge = vi.fn(async () => {
    throw {
      code: 'MCP_DEFINITION_CONFLICT',
      message: 'The AGH extension operation did not finish. Check its status or policy in Settings.',
    }
  })
  const definition = {
    serverId: 'docs',
    displayName: 'Docs',
    transport: { kind: 'stdio', executable: 'node', args: ['server.mjs'] },
    secretBinding: { kind: 'none' },
  }
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    mcpManage: bridge,
    // The base package's bundled tool search supplies tool_describe, which loads the deferred tool.
    packageDirs: {
      '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)),
      [packageId]: directory,
    },
    presets: {
      standard: { name: 'standard', extends: 'base', tools: { core: ['tool_describe', 'mcp_manage'] } },
    },
    lock: {
      packages: Object.fromEntries(
        ['@agnes/ai', '@agnes/base', '@agnes/code', packageId].map((id) => [
          id,
          {
            version: id === packageId ? '1.0.0' : '0.1.0',
            integrity: id === packageId ? source.snapshot.integrity : 'builtin:0.1.0',
            source:
              id === packageId
                ? { type: 'file' as const, ref: 'file:fixture' }
                : { type: 'builtin' as const, ref: 'builtin' },
            trust: id === packageId ? 'trusted' : 'builtin',
            enabled: true,
          },
        ]),
      ),
    },
    profileInputs: {
      user: { name: 'local-dev', packages: [{ id: packageId, source: `file:${directory}` }] },
    },
    runtimePluginSnapshots: [source],
    runtimePluginCatalogue: [source],
    runtimePluginSources: async () => [source],
    extensionLoader: { import: async () => helper },
    approval: async () => ({
      verdict: 'allowed-once',
      answeredBy: { id: 'reviewer', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    }),
    script: [
      [
        {
          type: 'toolcall_end',
          via: 'native',
          call: { toolUseId: '', name: 'tool_describe', args: { name: 'mcp_manage' }, ordinal: 0 },
        },
        { type: 'done', reason: 'toolUse' },
      ],
      [
        {
          type: 'toolcall_end',
          via: 'native',
          call: { toolUseId: '', name: 'mcp_manage', args: { action: 'prepare', definition }, ordinal: 0 },
        },
        { type: 'done', reason: 'toolUse' },
      ],
      [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  try {
    const session = await host.createSession({ cwd: root, key: 'mcp-refusal' })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'add docs' }],
    })
    const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
    expect(outcome, JSON.stringify(results)).toMatchObject({ reason: 'completed' })
    expect(bridge, JSON.stringify(results)).toHaveBeenCalledOnce()
    const refused = results
      .map((row) => row.data as { code?: string; content?: Array<{ text?: string }> })
      .find((data) => data.code === 'TOOL_REJECTED_BEFORE_EFFECT')
    expect(refused, JSON.stringify(results)).toMatchObject({
      isError: true,
      structured: { code: 'MCP_DEFINITION_CONFLICT', effect: 'none' },
    })
    expect(refused?.content?.[0]?.text).toContain('Inspect it with list or status')
    expect(
      (await session.decisions.list()).filter((value) => value.request.spec.purpose === 'unknown-outcome'),
    ).toEqual([])
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
