import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPreset } from '@agnes/code'
import { ownedStore } from '@agnes/host-extensions/profile/owned-store'
import { sqlitePersistenceProvider } from '@agnes/host-infrastructure/adapters/storage-provider'
import type { InferenceEvent } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { baseSeamFactories, createTestHost } from '../testkit/index.js'

it('business consent: narrowing before commit and revocation inside SQLite roll back the signed write', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-business-commit-')))
  const h = await createTestHost({
    dataDir,
    allowed: ['standard'],
    presets: {
      'permission-full-access': loadPreset('permission-full-access'),
    },
  })
  mkdirSync(join(dataDir, 'business'))
  const persistence = await sqlitePersistenceProvider.open({ dataDir: join(dataDir, 'business') })
  if (!persistence.metadata) throw new Error('Missing fixture metadata')
  const store = ownedStore(persistence.metadata.namespace('@fixture/business', 'quality'), () => {}, true)
  try {
    for (const gap of ['before-transaction', 'inside-transaction']) {
      const session = await h.host.createSession({
        key: gap,
        cwd: dataDir,
        preset: 'standard',
        permission: 'full-access',
      })
      const port = session.decisions.port({
        owner: '@fixture/business',
        sourcePackage: '@fixture/business',
        packageVersion: '1',
        operationId: 'release',
        alive() {},
      })
      const handle = await port.request({
        key: 'release',
        purpose: 'business.confirm',
        subject: { object: 'B-001', revision: 1, evidence: ['EV-001'] },
        prompt: 'Sign release?',
        options: ['allowed-once', 'rejected'],
        responseSchema: { type: 'string', const: 'I approve release.' },
        presentation: { en: { title: 'Release', fields: [], responseValue: 'I approve release.' } },
      })
      const pending = await port.get(handle)
      expect(pending.result).toBeNull()
      await session.decisions.answer(
        {
          handle,
          revision: pending.revision,
          commandId: 'sign-release',
          response: { option: 'allowed-once', value: 'I approve release.' },
        },
        { actor: session.d.actor, category: 'human', authorize() {} },
      )
      expect((await port.get(handle)).result).toMatchObject({
        answeredBy: { id: session.d.actor.id, role: session.d.actor.role },
      })
      const admission = await port.admit!(handle)
      await admission.verify()
      if (gap === 'before-transaction') await session.setPreset(h.host.validatePresetSwitch('standard').view)
      expect(() =>
        store.transaction(() => {
          store.set('certificate', { signer: session.d.actor.id, decisionId: handle.id })
          if (gap === 'inside-transaction') session.revokeAutomaticPermissions()
        }, admission),
      ).toThrow()
      expect(store.get('certificate')).toBeUndefined()
      expect((await port.get(handle)).consumption).not.toBeNull()
    }
  } finally {
    await persistence.close()
    await h.host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('review: a genuinely forked child narrowed from a full-access parent has no automatic permission', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-full-access-child-')))
  const h = await createTestHost({
    dataDir,
    allowed: ['standard'],
    presets: {
      'permission-full-access': loadPreset('permission-full-access'),
      'permission-read-only': loadPreset('permission-read-only'),
    },
    script: [
      () => [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  try {
    const parent = await h.host.createSession({
      key: 'review-parent',
      cwd: dataDir,
      preset: 'standard',
      permission: 'full-access',
    })
    const parentPermissions = parent.decisions.port({
      permission: true,
      owner: 'core/review',
      sourcePackage: '@agnes/core',
      packageVersion: '1',
      operationId: 'parent',
      alive() {},
    })
    const inherited = await parentPermissions.request({
      key: 'inherited',
      purpose: 'tool.permission',
      subject: { call: 'parent' },
      prompt: 'Allow?',
      options: ['allowed-once', 'rejected'],
    })
    await parent.enqueue('next-turn', {
      content: [{ type: 'text', text: 'establish boundary' }],
      actor: parent.d.actor,
    })
    await parent.run({ until: 'turn-end', signal: new AbortController().signal })
    const [end] = await parent.scan({ type: 'turn/end', order: 'desc', limit: 1 })
    if (!end) throw new Error('No parent turn boundary')
    const child = await h.host.createSession({
      key: 'review-child',
      cwd: dataDir,
      parent: { key: parent.key, boundarySeq: end.seq },
    })
    const readOnly = h.host.validatePresetSwitch('standard').view
    await child.setPreset({
      ...readOnly,
      permission: 'read-only',
      approval: { ...readOnly.approval, policy: 'read-only' },
    })
    expect((await parentPermissions.get(inherited)).invalidation).toBeNull()
    const inheritedRows = (await child.scan({ type: 'decision/state', limit: 20 })).filter(
      (row) => (row.data as { handle: { id: string } }).handle.id === inherited.id,
    )
    expect(inheritedRows.length).toBeGreaterThan(0)
    expect(inheritedRows.every((row) => !(row.data as { invalidation: unknown }).invalidation)).toBe(true)
    const port = child.decisions.port({
      owner: 'fixture/review',
      sourcePackage: '@fixture/review',
      packageVersion: '1.0.0',
      operationId: 'child-operation',
      alive() {},
    })
    const handle = await port.request({
      key: 'child-permission',
      purpose: 'tool.permission',
      subject: { call: 'child' },
      prompt: 'Allow?',
      options: ['allowed-once', 'rejected'],
    })
    expect(parent.preset.permission).toBe('full-access')
    expect(child.preset.permission).toBe('read-only')
    expect((await port.get(handle)).result).toBeNull()
  } finally {
    await h.host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('review: full access protects private paths and blind overwrites while admitting anchored edits', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-full-access-hard-refusals-')))
  writeFileSync(join(dataDir, 'existing.txt'), 'original content')
  const h = await createTestHost({
    dataDir,
    allowed: ['standard'],
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    presets: {
      'permission-full-access': loadPreset('permission-full-access'),
    },
    approval: async () => {
      throw new Error('Unexpected human permission request')
    },
    script: [
      () => [
        {
          type: 'toolcall_end',
          call: {
            toolUseId: '',
            name: 'write',
            args: { path: 'existing.txt', content: 'replacement' },
            ordinal: 0,
          },
          via: 'native',
        },
        {
          type: 'toolcall_end',
          call: {
            toolUseId: '',
            name: 'edit',
            args: { path: 'existing.txt', old_string: 'original', new_string: 'replacement' },
            ordinal: 1,
          },
          via: 'native',
        },
        { type: 'done', reason: 'toolUse' },
      ],
      () => [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  try {
    const session = await h.host.createSession({
      cwd: dataDir,
      preset: 'standard',
      permission: 'full-access',
    })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'exercise hard refusals' }],
      actor: session.d.actor,
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const results = await session.scan({ type: 'tool/result', limit: 10 })
    expect(results).toHaveLength(2)
    expect(results.map((result) => result.data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          isError: true,
          content: expect.arrayContaining([
            {
              type: 'text',
              text: 'write refused: read "existing.txt" with the read tool in this session before overwriting it',
            },
          ]),
        }),
        expect.objectContaining({
          isError: false,
          content: expect.arrayContaining([
            { type: 'text', text: 'applied 1 edit(s) to existing.txt (+0 lines)' },
          ]),
        }),
      ]),
    )
    expect(readFileSync(join(dataDir, 'existing.txt'), 'utf8')).toBe('replacement content')
    const port = session.d.workspaceInvocation
    if (!port) throw new Error('No workspace invocation')
    await port.run(async (view) => {
      for (const directory of ['secrets', 'auth', 'profiles']) {
        mkdirSync(join(dataDir, directory), { recursive: true })
        const relative = `${directory}/review-synthetic`
        writeFileSync(join(dataDir, relative), 'synthetic-private-value')
        await expect(view.fs().read(relative)).rejects.toThrow(/E_FS_DENIED/)
        await expect(view.fs().write(relative, new TextEncoder().encode('changed'))).rejects.toThrow(
          /E_FS_DENIED/,
        )
        expect(readFileSync(join(dataDir, relative), 'utf8')).toBe('synthetic-private-value')
      }
    })
  } finally {
    await h.host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('reports both refused overwrites after a read when the original exceeds the checkpoint limit', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-checkpoint-overwrite-')))
  const original = 'text over the checkpoint limit\n'.padEnd(10 * 1024 * 1024 + 5, `${'x'.repeat(127)}\n`)
  const utf16 = Buffer.from('\uFEFFhello', 'utf16le')
  writeFileSync(join(dataDir, 'large.txt'), original)
  writeFileSync(join(dataDir, 'small.txt'), 'short')
  writeFileSync(join(dataDir, 'utf16.txt'), utf16)
  const call = (name: 'read' | 'write', args: Record<string, string | number>): InferenceEvent[] => [
    { type: 'toolcall_end', call: { toolUseId: '', name, args, ordinal: 0 }, via: 'native' },
    { type: 'done', reason: 'toolUse' },
  ]
  const h = await createTestHost({
    dataDir,
    allowed: ['standard'],
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    presets: { 'permission-full-access': loadPreset('permission-full-access') },
    seamFactories: { checkpoint: baseSeamFactories.checkpoint },
    script: [
      call('read', { path: 'large.txt', limit: 2 }),
      call('write', { path: 'large.txt', content: 'first attempt' }),
      call('write', { path: 'large.txt', content: 'second attempt' }),
      call('read', { path: 'small.txt' }),
      call('write', { path: 'small.txt', content: 'updated' }),
      call('read', { path: 'utf16.txt' }),
      call('write', { path: 'utf16.txt', content: 'replacement' }),
      [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  try {
    const session = await h.host.createSession({
      cwd: dataDir,
      preset: 'standard',
      permission: 'full-access',
    })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'read and replace the sample files' }],
      actor: session.d.actor,
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const results = await session.scan({ type: 'tool/result', limit: 10 })
    const result = (isError: boolean, text: RegExp) => ({
      isError,
      content: expect.arrayContaining([{ type: 'text', text: expect.stringMatching(text) }]),
    })
    const refused = result(true, /^(?!.*binary).*File not written: file exceeds checkpoint size limit\./is)
    expect(results.map((row) => row.data)).toMatchObject([
      result(false, /text over the checkpoint limit/),
      refused,
      refused,
      result(false, /short/),
      result(false, /overwrote small\.txt/),
      result(true, /binary file/i),
      result(true, /read "utf16\.txt" .*before overwriting/i),
    ])
    expect(readFileSync(join(dataDir, 'large.txt'), 'utf8')).toBe(original)
    expect(readFileSync(join(dataDir, 'small.txt'), 'utf8')).toBe('updated')
    expect(readFileSync(join(dataDir, 'utf16.txt'))).toEqual(utf16)
  } finally {
    await h.host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('round6: nested signed writes retain admission until the outer SQLite commit', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-business-commit-')))
  const h = await createTestHost({
    dataDir,
    allowed: ['standard'],
    presets: {
      'permission-full-access': loadPreset('permission-full-access'),
    },
  })
  mkdirSync(join(dataDir, 'business'))
  const persistence = await sqlitePersistenceProvider.open({ dataDir: join(dataDir, 'business') })
  if (!persistence.metadata) throw new Error('Missing fixture metadata')
  const store = ownedStore(persistence.metadata.namespace('@fixture/business', 'quality'), () => {}, true)
  try {
    for (const gap of ['after-inner-transaction']) {
      const session = await h.host.createSession({
        key: gap,
        cwd: dataDir,
        preset: 'standard',
        permission: 'full-access',
      })
      const port = session.decisions.port({
        owner: '@fixture/business',
        sourcePackage: '@fixture/business',
        packageVersion: '1',
        operationId: 'release',
        alive() {},
      })
      const handle = await port.request({
        key: 'release',
        purpose: 'business.confirm',
        subject: { object: 'B-001', revision: 1, evidence: ['EV-001'] },
        prompt: 'Sign release?',
        options: ['allowed-once', 'rejected'],
        responseSchema: { type: 'string', const: 'I approve release.' },
        presentation: { en: { title: 'Release', fields: [], responseValue: 'I approve release.' } },
      })
      const pending = await port.get(handle)
      expect(pending.result).toBeNull()
      await session.decisions.answer(
        {
          handle,
          revision: pending.revision,
          commandId: 'sign-release',
          response: { option: 'allowed-once', value: 'I approve release.' },
        },
        { actor: session.d.actor, category: 'human', authorize() {} },
      )
      expect((await port.get(handle)).result).toMatchObject({
        answeredBy: { id: session.d.actor.id, role: session.d.actor.role },
      })
      const admission = await port.admit!(handle)
      await admission.verify()
      if (gap === 'before-transaction') await session.setPreset(h.host.validatePresetSwitch('standard').view)
      let refused = false
      try {
        store.transaction(() => {
          store.transaction(() => {
            store.set('certificate', { signer: session.d.actor.id, decisionId: handle.id })
          }, admission)
          session.revokeAutomaticPermissions()
        })
      } catch {
        refused = true
      }
      expect.soft(store.get('certificate')).toBeUndefined()
      expect.soft(refused).toBe(true)
      expect((await port.get(handle)).consumption).not.toBeNull()
    }
  } finally {
    await persistence.close()
    await h.host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it.each([
  ['full-access', false],
  ['workspace-write', true],
] as const)(
  'an unattended run asked for its result under %s: shell description shown %s, accepted either way',
  async (permission, described) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-result-only-')))
    const shown: unknown[] = []
    const h = await createTestHost({
      dataDir,
      allowed: ['standard'],
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      presets: {
        standard: { name: 'standard', extends: 'base', model: { unattended: 'result' } },
        [`permission-${permission}`]: loadPreset(`permission-${permission}`),
      },
      script: [
        (request) => {
          shown.push(request.tools.find((tool) => tool.name === 'shell')?.parameters)
          const args = { command: 'echo served', description: 'Say one word' }
          return [
            { type: 'toolcall_end', call: { toolUseId: '', name: 'shell', args, ordinal: 0 }, via: 'native' },
            { type: 'done', reason: 'toolUse' },
          ]
        },
        () => [
          { type: 'text_delta', delta: 'done' },
          { type: 'done', reason: 'stop' },
        ],
      ],
    })
    try {
      const session = await h.host.createSession({
        key: 'result',
        cwd: dataDir,
        preset: 'standard',
        permission,
      })
      await session.enqueue('next-turn', {
        actor: { ...session.d.actor, attrs: { ...session.d.actor.attrs, interaction: 'unattended' } },
        content: [{ type: 'text', text: 'Say it' }],
      })
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(Object.hasOwn((shown[0] as { properties: object }).properties, 'description')).toBe(described)
      expect(session.toolCatalog().tools.find((tool) => tool.name === 'shell')?.parameters).toHaveProperty(
        'properties.description',
      )
      const calls = await session.scan({ type: 'tool/result', limit: 5 })
      expect(calls).toHaveLength(1)
      expect(JSON.stringify(calls[0]?.data)).not.toContain('TOOL_ARGS')
      if (permission === 'full-access') expect(JSON.stringify(calls[0]?.data)).toContain('served')
    } finally {
      await h.host.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  },
)
