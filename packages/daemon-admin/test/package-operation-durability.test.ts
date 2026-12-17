import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { jcs, type PackageSource, validateAgainst, validatePackageAdminData } from '@agnes/protocol'
import { PackageOperation } from '@agnes/protocol/gen/package-admin'
import * as systemNode from '@agnes/system-node'
import { afterEach, expect, it, vi } from 'vitest'
import { createPackageAdminService } from '../src/packages/handler.js'
import {
  FilePackageOperationStore,
  packageOperationTerminal,
  withOperationState,
} from '../src/packages/operations.js'
import { PACKAGE_ADMIN_ALL_PERMISSIONS } from '../src/packages/permissions.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
function cancel(commandId: string, operationId = 'op-1') {
  const params = { profile: 'local-dev', operationId, clientId: 'client', commandId }
  const { clientId, commandId: command, ...payload } = params
  return {
    identity: { principalId: 'owner', clientId, commandId: command },
    operationId: params.operationId,
    params,
    payloadHash: createHash('sha256')
      .update(jcs({ method: '_agnes/v1/packages.operation.cancel', payload }))
      .digest('hex'),
  }
}
function inspect(operationId: string, at: string) {
  const params = {
    profile: 'local-dev',
    clientId: 'client',
    commandId: operationId,
    source: { type: 'file' as const, ref: 'file:./candidate' },
  }
  const { clientId, commandId, ...payload } = params
  return {
    operation: {
      operationId,
      profile: 'local-dev',
      operation: 'inspect' as const,
      state: 'received' as const,
      cancellable: true,
      retryable: false,
      progress: 0,
      startedAt: at,
      updatedAt: at,
    },
    identity: { principalId: 'owner', clientId, commandId },
    payloadHash: createHash('sha256')
      .update(jcs({ method: '_agnes/v1/packages.inspect', payload }))
      .digest('hex'),
    request: { kind: 'inspect' as const, params },
    now: at,
  }
}
it.each(['before', 'after'] as const)(
  'recovers a %s-rename failure without losing records or acknowledging an unflushed retry',
  async (phase) => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-operation-durability-'))
    roots.push(root)
    const directory = join(root, 'operations')
    const store = new FilePackageOperationStore(directory)
    expect(await store.pending()).toEqual([])
    expect(existsSync(directory)).toBe(false)
    // A cancel command is kept only while the operation it names is in the journal.
    await store.admit(inspect('op-1', new Date().toISOString()))
    await store.admitCancel(cancel('first'))
    const replace = systemNode.renameWriteThrough
    const fault = vi.spyOn(systemNode, 'renameWriteThrough').mockImplementation(async (...args) => {
      if (basename(args[1]) !== 'operations.json') return replace(...args)
      if (phase === 'after') await replace(...args)
      throw new Error('injected durability failure')
    })
    await expect(store.admitCancel(cancel('second'))).rejects.toThrow('injected durability failure')
    // Persistent failure must still reject even when a committed retry is already visible on disk.
    await expect(store.admitCancel(cancel('second'))).rejects.toThrow('injected durability failure')
    fault.mockRestore()
    expect((await store.admitCancel(cancel('second'))).state).toBe(phase === 'after' ? 'existing' : 'new')
    await store.admitCancel(cancel('third'))
    const reopened = new FilePackageOperationStore(directory)
    for (const id of ['first', 'second', 'third'])
      expect((await reopened.admitCancel(cancel(id))).state).toBe('existing')
    const saved = JSON.parse(await readFile(join(directory, 'operations.json'), 'utf8'))
    expect(saved.cancels.map((row: { identity: { commandId: string } }) => row.identity.commandId)).toEqual([
      'first',
      'second',
      'third',
    ])
  },
)

it('reclaims a settled operation and its cancel commands seven days after it settles, never pending work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-operation-retention-'))
  roots.push(root)
  const store = new FilePackageOperationStore(join(root, 'operations'))
  const settledAt = '2026-09-13T00:00:00.000Z'
  const at = (offset: number) => new Date(Date.parse(settledAt) + offset).toISOString()
  await store.admit(inspect('op-settled', settledAt))
  await store.update('op-settled', (current) =>
    withOperationState(current, { state: 'completed', now: settledAt }),
  )
  await store.admitCancel({ ...cancel('cancel-settled', 'op-settled'), now: settledAt })
  await store.admit(inspect('op-pending', settledAt))

  // Inside the window a retried command still finds its record.
  const inside = at(7 * 86_400_000 - 1)
  expect((await store.admit(inspect('op-settled', inside))).state).toBe('existing')
  expect((await store.admitCancel({ ...cancel('cancel-settled', 'op-settled'), now: inside })).state).toBe(
    'existing',
  )

  // From seven days after it settled, the next admission reclaims the record and its cancel command.
  const after = at(7 * 86_400_000)
  expect((await store.admit(inspect('op-next', after))).state).toBe('new')
  expect(await store.get('local-dev', 'op-settled')).toBeUndefined()
  expect((await store.pending()).map((record) => record.operation.operationId)).toEqual([
    'op-pending',
    'op-next',
  ])
  const saved = JSON.parse(await readFile(join(root, 'operations', 'operations.json'), 'utf8'))
  expect(saved.cancels).toEqual([])
})

it('refuses historical operation results without rewriting them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-operation-upgrade-'))
  roots.push(root)
  const directory = join(root, 'operations')
  const store = new FilePackageOperationStore(directory)
  const now = new Date().toISOString()
  await store.admit(inspect('op-old', now))
  const file = join(directory, 'operations.json')
  const journal = JSON.parse(await readFile(file, 'utf8'))
  const metadata = {
    displayName: 'Legacy',
    summary: 'Synthetic operation result',
    description: 'Historical plugin metadata',
    category: 'example',
    exampleOf: 'acme/parent',
    launches: [
      {
        id: 'work',
        kind: 'business-agent',
        title: 'Work',
        bundle: 'acme/legacy#work',
        preset: 'safe',
        prompt: 'Synthetic draft',
      },
    ],
  }
  const operation = journal.operations[0].operation
  operation.state = 'completed'
  operation.installed = {
    id: 'acme/legacy',
    version: '1.0.0',
    source: { type: 'file', ref: 'file:./legacy' },
    integrity: `sha256-${'a'.repeat(64)}`,
    trusted: true,
    desired: 'enabled',
    actual: 'running',
    contributions: [],
    blockers: [],
    rollbackTarget: null,
    capabilityHash: 'b'.repeat(64),
    metadata,
    kinds: ['bundle'],
    presentation: {
      includes: { kinds: ['bundle'], counts: { bundles: 1 } },
      rows: [{ id: 'ext:acme/legacy', settings: false, metadata }],
    },
  }
  const original = JSON.stringify(journal)
  await writeFile(file, original)
  const reopened = new FilePackageOperationStore(directory)
  await expect(reopened.pending()).rejects.toMatchObject({
    code: 'E_PACKAGE_INTEGRITY',
    detail: { reason: 'clean-home-required' },
    message: expect.stringMatching(/Retired.*clean home/),
  })
  expect(await readFile(file, 'utf8')).toBe(original)
})

/** The closed PackageOperation contract of a release before the bundled-origin fact: this schema minus
 * that one optional property on the preview and installed descriptor and its definition, which is all
 * the fact added. An older daemon refuses its whole journal when one record breaks this contract. */
function contractBeforeBundledOrigin(): typeof PackageOperation {
  const defs = { ...PackageOperation.$defs } as unknown as Record<
    string,
    { properties: Record<string, unknown> }
  >
  delete defs.PackageBundledOrigin
  for (const name of ['PackagePreview', 'PackageInstalledDescriptor']) {
    const { bundledOrigin: _, ...properties } = defs[name]?.properties ?? {}
    defs[name] = { ...(defs[name] as object), properties } as (typeof defs)[string]
  }
  return { ...PackageOperation, $defs: defs } as unknown as typeof PackageOperation
}

it('keeps the derived bundled-origin fact out of the journal so an older daemon can still load it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-operation-derived-'))
  roots.push(root)
  const rows = (await readFile('packages/protocol/fixtures/package-admin/package-admin.jsonl', 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { name: string; kind: string; target: string; payload: unknown })
  const valid = (name: string) =>
    structuredClone(rows.find((row) => row.target === 'config' && row.name === name && row.kind === 'valid'))
      ?.payload as Record<string, unknown>
  const fact = { ownerApplication: true as const }
  const preview = { ...valid('PackagePreview'), bundledOrigin: fact }
  const installed = { ...valid('PackageInstalledDescriptor'), bundledOrigin: fact }
  const store = new FilePackageOperationStore(root)
  const now = new Date().toISOString()
  await store.admit(inspect('op-derived', now))
  await store.update('op-derived', (current) =>
    withOperationState(current, {
      state: 'completed',
      progress: 100,
      now,
      preview: preview as never,
      installed: installed as never,
    }),
  )
  // This process still answers with the fact it derived.
  const live = await store.get('local-dev', 'op-derived')
  expect(live?.operation.preview?.bundledOrigin).toEqual(fact)
  expect(live?.operation.installed?.bundledOrigin).toEqual(fact)
  expect(validatePackageAdminData('PackageOperation', live?.operation).ok).toBe(true)
  const text = await readFile(join(root, 'operations.json'), 'utf8')
  expect(text).not.toContain('bundledOrigin')
  const before = contractBeforeBundledOrigin()
  // The older contract is closed: the fact is exactly what it would refuse, and the stored record passes.
  expect(validateAgainst(before, live?.operation).ok).toBe(false)
  expect(validateAgainst(before, JSON.parse(text).operations[0].operation).ok).toBe(true)
  // Read back after a restart, the record omits the fact: the ordinary source review.
  const reread = await new FilePackageOperationStore(root).get('local-dev', 'op-derived')
  expect(reread?.operation.preview).toEqual(valid('PackagePreview'))
  expect(reread?.operation.installed).toEqual(valid('PackageInstalledDescriptor'))
})

it('keeps required MCP facts and the status naming them out of the journal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-operation-mcp-'))
  roots.push(root)
  const rows = (await readFile('packages/protocol/fixtures/package-admin/package-admin.jsonl', 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { name: string; kind: string; target: string; payload: unknown })
  const valid = (name: string) =>
    structuredClone(rows.find((row) => row.target === 'config' && row.name === name && row.kind === 'valid'))
      ?.payload as Record<string, unknown>
  const mcp = {
    presentation: { rows: [], requiredMcp: [{ id: 'career-map', bundles: ['@fixture/career#workflow'] }] },
    mcpRequirements: [{ id: 'career-map', bundles: ['@fixture/career#workflow'], configured: false }],
  }
  const status = {
    state: 'ready',
    reasonCode: 'mcp-required',
    nextAction: 'configure-mcp',
    reason: { en: 'Needs setup.', 'zh-CN': '需要配置。' },
  }
  const store = new FilePackageOperationStore(root)
  const now = new Date().toISOString()
  await store.admit(inspect('op-mcp', now))
  await store.update('op-mcp', (current) =>
    withOperationState(current, {
      state: 'completed',
      progress: 100,
      now,
      preview: { ...valid('PackagePreview'), ...mcp } as never,
      installed: { ...valid('PackageInstalledDescriptor'), ...mcp, primaryStatus: status } as never,
    }),
  )
  const live = await store.get('local-dev', 'op-mcp')
  expect(live?.operation.preview?.mcpRequirements).toEqual(mcp.mcpRequirements)
  expect(validatePackageAdminData('PackageOperation', live?.operation).ok).toBe(true)
  const text = await readFile(join(root, 'operations.json'), 'utf8')
  for (const word of ['requiredMcp', 'mcpRequirements', 'mcp-required']) expect(text).not.toContain(word)
  const reread = await new FilePackageOperationStore(root).get('local-dev', 'op-mcp')
  expect(reread?.operation.preview).toEqual({ ...valid('PackagePreview'), presentation: { rows: [] } })
  expect(reread?.operation.installed).toEqual({
    ...valid('PackageInstalledDescriptor'),
    presentation: { rows: [] },
  })
})

it('runs an update that only changes the source, and finds it done after a crash once the lock names the target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-operation-source-'))
  roots.push(root)
  const integrity = `sha256-${'a'.repeat(64)}`
  const target: PackageSource = { type: 'file', ref: 'file:./bundled-plugins/superagent' }
  let locked: PackageSource = { type: 'file', ref: 'file:/opt/agh/bundled-plugins/superagent' }
  const update = vi.fn(async (_directory: string, _id: string, source: PackageSource) => {
    locked = source
  })
  const inventory = async () => ({
    packages: [
      {
        id: '@agnes/superagent',
        trusted: true,
        enabled: true,
        blockers: [],
        contributions: [],
        capabilityHash: 'c'.repeat(64),
        entry: { version: '1.0.0', source: locked, integrity, trust: 'trusted' },
      },
    ],
  })
  const manager = new Proxy({ inventory, update } as Record<string, unknown>, {
    get: (fields, key) => fields[key as string] ?? (async () => undefined),
  })
  const service = () =>
    createPackageAdminService({
      manager: manager as never,
      profileDirectory: async () => root,
      operations: new FilePackageOperationStore(join(root, 'operations')),
      activation: { actual: async () => 'running', reconcile: async () => ({ actual: 'running' }) },
    })
  const authority = {
    audience: 'admin' as const,
    principalId: 'owner',
    clientId: 'client',
    permissions: PACKAGE_ADMIN_ALL_PERMISSIONS,
  }
  const settled = async (admin: ReturnType<typeof service>, operationId: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const value = (await admin.call(
        '_agnes/v1/packages.operation.get',
        { profile: 'local-dev', operationId },
        authority,
      )) as { state: string }
      if (packageOperationTerminal(value.state as never)) return value
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`operation did not settle: ${operationId}`)
  }
  const params = (commandId: string) => ({
    profile: 'local-dev',
    clientId: 'client',
    commandId,
    id: '@agnes/superagent',
    source: target,
    expectedIntegrity: integrity,
  })
  // Same bytes, new source: the lock still names the old source, so the update runs.
  const admin = service()
  const { operationId } = (await admin.call(
    '_agnes/v1/packages.update',
    params('source-only'),
    authority,
  )) as { operationId: string }
  expect(await settled(admin, operationId)).toMatchObject({ state: 'completed' })
  expect(update).toHaveBeenCalledOnce()
  expect(locked).toEqual(target)
  // A crash after the manager wrote the target source: the restarted daemon replays the received
  // record, finds the lock holding the source it journaled before the commit, and does not run the
  // update again.
  const { clientId, commandId, ...payload } = params('source-crash')
  const journal = new FilePackageOperationStore(join(root, 'operations'))
  await journal.admit({
    operation: {
      operationId: 'op-source-crash',
      profile: 'local-dev',
      operation: 'update',
      state: 'received',
      cancellable: true,
      retryable: false,
      progress: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    identity: { principalId: 'owner', clientId, commandId },
    payloadHash: createHash('sha256')
      .update(jcs({ method: '_agnes/v1/packages.update', payload }))
      .digest('hex'),
    request: { kind: 'update', params: params('source-crash') },
  })
  await journal.update('op-source-crash', (current) => ({
    ...current,
    recovery: {
      updateTargets: [
        {
          id: '@agnes/superagent',
          source: target,
          identity: createHash('sha256')
            .update(jcs([target.type, target.ref, null]))
            .digest('hex'),
        },
      ],
    },
  }))
  const restarted = service()
  await restarted.recover()
  expect(await settled(restarted, 'op-source-crash')).toMatchObject({ state: 'completed' })
  expect(update).toHaveBeenCalledOnce()
})
