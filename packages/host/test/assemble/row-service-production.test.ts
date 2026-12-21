import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { enqueueSystemInput } from '@agnes/host'
import { pluginRowSource } from '@agnes/host-extensions/ext-host/row-extension-host'
import { hashDirectory, type RuntimePluginSnapshot } from '@agnes/package-manager'
import { buildRuntimeTarget, createPluginRow } from '@agnes/plugin-runtime/host'
import { expect, it } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

it('keeps a pinned row query service and denies it to new sessions when disabled', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agnes-row-service-'))
  const packageDirectory = resolve(dataDir, 'panel')
  await cp(
    fileURLToPath(new URL('../../../../examples/packages/client-service-panel/v1/', import.meta.url)),
    packageDirectory,
    { recursive: true },
  )
  const manifestPath = join(packageDirectory, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.agnes.plugins[0].capabilities = { wake: true }
  await writeFile(manifestPath, JSON.stringify(manifest))
  const entry = join(packageDirectory, 'extensions/main/index.mjs')
  await writeFile(
    entry,
    (await readFile(entry, 'utf8')).replace(
      '    ctx.services.register({',
      "    ctx.services.register({ name: 'panel.start', scope: 'session', kind: 'effect', effectPolicy: { isDestructive: false, isOpenWorld: false, replay: 'idempotent', requiresApproval: 'never', approvalScopes: [] }, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, outputSchema: { type: 'object' }, timeoutMs: 1000, maxResultBytes: 1024, async handler(_input, c) { if (!c.wake) throw Error('wake absent'); return await c.wake.bind() } })\n    ctx.services.register({ name: 'panel.report', scope: 'profile', kind: 'query', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, outputSchema: { type: 'object' }, timeoutMs: 1000, maxResultBytes: 1024, async handler() { return { sessionless: true } } })\n    ctx.services.register({",
    ),
  )
  const packageId = '@agnes-examples/client-service-panel'
  const rowId = 'ext:examples/client-service-panel/runtime'
  const snapshotId = `sha256-${'8'.repeat(64)}`
  const source: RuntimePluginSnapshot = {
    snapshot: {
      snapshotId,
      profile: 'local-dev',
      packageId,
      version: '1.0.0',
      integrity: snapshotId,
      treeIntegrity: hashDirectory(packageDirectory, { exclude: [] }),
      capabilityHash: 'fixture',
      directory: packageDirectory,
      contributions: [],
    },
    generation: 1,
    trusted: true,
  }
  const owner = pluginRowSource(rowId)
  const row = createPluginRow({
    id: rowId,
    plugin: `${packageId}@${snapshotId}/runtime`,
    snapshotDigest: snapshotId,
    exportName: 'runtime',
    entryRevision: snapshotId,
    extrasRevision: 'none',
    mountRevision: 'host-ordinary-row:v1',
    runtime: 'in-process',
  })
  const target = (disabled: boolean) =>
    buildRuntimeTarget({
      rows: [{ ...row, disabled }],
      resources: { mcp: [], skills: {} },
      resourceRevision: '0'.repeat(64),
      compositeRevision: '0'.repeat(64),
    })
  try {
    const { host } = await createTestHost({
      dataDir,
      script: [
        [
          { type: 'text_delta', delta: 'I will track this accepted task.' },
          { type: 'done', reason: 'stop' },
        ],
      ],
      runtimePluginCatalogue: [source],
      extensionLoader: {
        import: async (file) => (await import(pathToFileURL(file).href)) as Record<string, unknown>,
      },
      serviceAuthority: {
        async resolve() {
          return {
            source: 'client-web',
            subjectCredential: { kind: 'local' },
            grants: ['panel.version', 'panel.report', 'panel.start'].map((name) => ({
              extension: owner,
              name,
              range: '*',
            })),
          }
        },
      },
    })
    try {
      await host.applyRuntimeTarget(target(false))
      const report = { extension: owner, service: 'panel.report', input: {} }
      await expect(host.profileServices?.call(report, { kind: 'local' })).resolves.toMatchObject({
        output: { sessionless: true },
      })
      const session = await host.createSession({ cwd: dataDir, key: 'row-service' })
      await expect(host.resolveService(session.key, ['panel.version'])).resolves.toMatchObject({
        extension: owner,
        packageId,
        workspaceRoot: session.workspaceRoot,
      })
      await expect(host.resolveService(session.key, ['absent.service'])).resolves.toBeUndefined()
      await expect(
        host.callService(
          { sessionId: session.key, extension: owner, service: 'panel.version', input: {} },
          { kind: 'local' },
        ),
      ).resolves.toEqual({ output: { version: '1.0.0' } })
      const start = {
        sessionId: session.key,
        extension: owner,
        service: 'panel.start',
        input: {},
        commandId: 'native-start',
      }
      await expect(host.callService(start, { kind: 'local' })).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      const firstStart = await host.callService(start, { kind: 'local' }, undefined, {
        commandId: 'native-start',
      })
      expect(firstStart.output).toMatchObject({ bindingId: expect.any(String) })
      expect(
        await host.callService(start, { kind: 'local' }, undefined, { commandId: 'native-start' }),
      ).toEqual(firstStart)
      const binding = host.profileServices!.readWake((firstStart.output as { bindingId: string }).bindingId)
      expect(binding).toMatchObject({
        sessionId: session.key,
        laneId: 'main',
        producerOwner: owner,
        producerIntegrity: snapshotId,
      })
      expect(await session.scan({ type: 'user/message', lane: 'main', limit: 1 })).toHaveLength(0)
      const system = {
        source: owner,
        type: 'task.accepted',
        summary: 'Task assistance started',
        data: { taskId: 'synthetic-task' },
      }
      const signal = new AbortController().signal
      const seq = await enqueueSystemInput(
        session,
        'start-event-one',
        system,
        { id: owner, org: 'local', role: 'extension', deptPath: [], attrs: {} },
        signal,
      )
      expect(
        await enqueueSystemInput(
          session,
          'start-event-one',
          system,
          { id: owner, org: 'local', role: 'extension', deptPath: [], attrs: {} },
          signal,
        ),
      ).toBe(seq)
      await session.run({ until: 'turn-end', signal })
      const inputs = await session.scan({ type: 'user/message', lane: 'main', limit: 10 })
      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toMatchObject({ origin: 'system', trust: 'untrusted', data: { system } })
      const replies = await session.scan({ type: 'assistant/message', lane: 'main', limit: 10 })
      expect(JSON.stringify(replies)).toContain('I will track this accepted task.')
      await host.applyRuntimeTarget(target(true))
      await expect(host.profileServices?.call(report, { kind: 'local' })).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      await expect(
        host.callService(
          { sessionId: session.key, extension: owner, service: 'panel.version', input: {} },
          { kind: 'local' },
        ),
      ).resolves.toEqual({ output: { version: '1.0.0' } })
      await expect(host.resolveService(session.key, ['panel.version'])).resolves.toMatchObject({
        extension: owner,
      })
      const disabled = await host.createSession({ cwd: dataDir, key: 'row-service-disabled' })
      await expect(host.resolveService(disabled.key, ['panel.version'])).resolves.toBeUndefined()
      await expect(
        host.callService(
          { sessionId: disabled.key, extension: owner, service: 'panel.version', input: {} },
          { kind: 'local' },
        ),
      ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      await disabled.close()
      await host.applyRuntimeTarget(target(false))
      await expect(host.profileServices?.call(report, { kind: 'local' })).resolves.toMatchObject({
        output: { sessionless: true },
      })
      await expect(
        host.callService(
          { sessionId: session.key, extension: owner, service: 'panel.version', input: {} },
          { kind: 'local' },
        ),
      ).resolves.toEqual({ output: { version: '1.0.0' } })
      await session.close()
    } finally {
      await host.close()
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})
