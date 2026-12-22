import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { discoverSkillRoot, skillRoots } from '@agnes/base'
import { BUNDLED_SKILL_HELPER_REF, bundledPluginSource } from '@agnes/package-manager'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSkillInstaller, type SkillInstallAuthority } from '../../src/resources/skill-install.js'
import type { SkillInstallInvocation } from '../../src/resources/skill-install-port.js'

const roots: string[] = []
const terminalWrite = vi.hoisted(() => ({
  block: undefined as ((from: string, to: string) => Promise<(() => void) | undefined>) | undefined,
}))
vi.mock('@agnes/system-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agnes/system-node')>()
  return {
    ...actual,
    renameWriteThrough: async (...args: Parameters<typeof actual.renameWriteThrough>) => {
      const completed = await terminalWrite.block?.(args[0], args[1])
      try {
        await actual.renameWriteThrough(...args)
      } finally {
        completed?.()
      }
    },
  }
})
const discovery = { roots: skillRoots, discover: discoverSkillRoot }
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('revalidates the commit lease after the asynchronous publish receipt before writing files', async () => {
  const s = setup()
  const proposal = await s.prepare()
  let revoked = false
  let entered!: () => void
  let release!: () => void
  const gap = new Promise<void>((resolve) => {
    entered = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const commitAuthority = {
    ...s.authority,
    verifyPermission: async () => {
      if (revoked) throw new Error('SKILL_INSTALL_PERMISSION_CHANGED')
    },
  }
  terminalWrite.block = async (from, to) => {
    if (to !== join(s.root, 'receipts', `${proposal.proposalId}.json`)) return
    if (JSON.parse(readFileSync(from, 'utf8')).result.phase !== 'publish') return
    entered()
    await held
  }
  try {
    await s.installer.request(
      { ...s.invocation, input: { action: 'commit', proposalId: proposal.proposalId } },
      commitAuthority,
      s.signal,
    )
    await gap
    revoked = true
    release()
    expect(await s.done(proposal.proposalId)).toMatchObject({ state: 'failed', phase: 'publish' })
    expect(existsSync(join(s.home, 'skills', 'demo'))).toBe(false)
    expect(s.resources.mock.calls.some(([method]) => method === '_agnes/v1/skills.refresh')).toBe(false)
  } finally {
    release()
    terminalWrite.block = undefined
  }
})

function setup(enable = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-skill-install-')))
  roots.push(root)
  const source = join(root, 'source', 'demo')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(source, { recursive: true })
  mkdirSync(workspace)
  const document = '---\nname: demo\ndescription: Fixture skill\n---\nUse this fixture.\n'
  writeFileSync(join(source, 'SKILL.md'), document)
  writeFileSync(join(source, 'requirements.txt'), 'never execute this')
  const installer = createSkillInstaller(join(root, 'receipts'), discovery)
  let revision = ''
  const resources = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === '_agnes/v1/resources.list') return { items: [] }
    if (method === '_agnes/v1/resources.operation.get') return { state: 'succeeded' }
    if (method === '_agnes/v1/resources.get')
      return {
        resourceId: params.resourceId,
        revision,
        stale: false,
        resolution: { winner: true },
        actual: 'ready',
        trust: 'trusted',
        desired: 'enabled',
      }
    return { operationId: String(params.commandId) }
  })
  const authority: SkillInstallAuthority = {
    principalId: 'local-user',
    profile: 'local-dev',
    workspaceRoot: workspace,
    agnesHome: home,
    assertActive: vi.fn(),
    ask: vi.fn(async () => true),
    resources,
  }
  const invocation: SkillInstallInvocation = {
    packageId: '@fixture/install',
    snapshotId: 'snapshot',
    leaseId: 'lease',
    rowId: 'ext:fixture/install',
    sessionKey: 'session',
    toolUseId: 'tool',
    deniedPaths: [],
    input: { action: 'prepare', sourceDirectory: source, scope: 'user', enable },
  }
  const signal = new AbortController().signal
  const request = (input: SkillInstallInvocation['input'], changes: Partial<SkillInstallInvocation> = {}) =>
    installer.request({ ...invocation, ...changes, input }, authority, signal)
  const prepare = async (input = invocation.input) => {
    const result = await request(input)
    revision = result.revision!
    return result
  }
  const done = async (proposalId: string) => {
    await expect
      .poll(async () => (await request({ action: 'status', proposalId })).state, { timeout: 5000 })
      .not.toBe('running')
    const result = await request({ action: 'status', proposalId })
    expect(JSON.parse(readFileSync(join(root, 'receipts', `${proposalId}.json`), 'utf8')).result).toEqual(
      result,
    )
    return result
  }
  return {
    root,
    source,
    home,
    workspace,
    document,
    authority,
    resources,
    installer,
    invocation,
    signal,
    request,
    prepare,
    done,
  }
}

describe('controlled Skill installer', () => {
  it('installs a complete code-bearing Skill without executing its scripts and hashes every resource', async () => {
    const s = setup()
    mkdirSync(join(s.source, 'bin'))
    mkdirSync(join(s.source, 'renderers'))
    writeFileSync(
      join(s.source, 'bin', 'fixture.mjs'),
      "import '../renderers/render.mjs'; throw Error('must not execute during installation')",
    )
    writeFileSync(
      join(s.source, 'renderers', 'render.mjs'),
      'export const separator = "\0"; export const version = 1',
    )
    writeFileSync(join(s.source, 'LICENSE'), 'Synthetic fixture license')
    mkdirSync(join(s.source, 'src'))
    writeFileSync(join(s.source, 'src', 'a.tsx'), 'export const A = () => null')
    // VCS and OS metadata never block or enter the bundle, even when unreadable as a Skill file.
    mkdirSync(join(s.source, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(s.source, '.github', 'workflows', 'x.yml'), 'on: push')
    writeFileSync(join(s.source, '.gitignore'), 'node_modules')
    writeFileSync(join(s.source, '.DS_Store'), '\0\0')
    const first = await s.prepare({
      action: 'prepare-bundle',
      sourceDirectory: s.source,
      scope: 'user',
      enable: true,
    })
    expect(first.files).toEqual(
      expect.arrayContaining([
        'AGH-SKILL.json',
        'LICENSE',
        'bin/fixture.mjs',
        'renderers/render.mjs',
        'src/a.tsx',
      ]),
    )
    expect((first.files ?? []).filter((file) => file.includes('.git') || file.includes('.DS_Store'))).toEqual(
      [],
    )
    writeFileSync(join(s.source, 'renderers', 'render.mjs'), 'export const version = 2')
    const second = await s.prepare({
      action: 'prepare-bundle',
      sourceDirectory: s.source,
      scope: 'user',
      enable: true,
    })
    expect(second.revision).not.toBe(first.revision)
    await s.request({ action: 'commit', proposalId: second.proposalId })
    expect(await s.done(second.proposalId)).toMatchObject({ state: 'ready' })
    expect(readFileSync(join(s.home, 'skills/demo/bin/fixture.mjs'), 'utf8')).toContain('must not execute')
    const exclusive = await s.prepare({
      action: 'prepare-bundle',
      sourceDirectory: s.source,
      scope: 'user',
      enable: false,
      exclusive: true,
    })
    await s.request({ action: 'commit', proposalId: exclusive.proposalId })
    expect(await s.done(exclusive.proposalId)).toMatchObject({
      state: 'failed',
      message: 'SKILL_TARGET_CONFLICT',
    })
    expect(readFileSync(join(s.home, 'skills/demo/renderers/render.mjs'), 'utf8')).toBe(
      'export const version = 2',
    )
  })

  it.each(['payload.exe', 'escape.node', 'payload.wasm'])(
    'refuses unsupported complete bundle resource %s',
    async (name) => {
      const s = setup()
      writeFileSync(join(s.source, name), 'not a supported script')
      await expect(
        s.prepare({ action: 'prepare-bundle', sourceDirectory: s.source, scope: 'user', enable: true }),
      ).rejects.toThrow('SKILL_FILE_REFUSED')
      expect(existsSync(join(s.home, 'skills/demo'))).toBe(false)
    },
  )
  it('prepares portable attachment names and names an oversized file', async () => {
    const s = setup()
    mkdirSync(join(s.source, 'notes'))
    writeFileSync(join(s.source, 'notes', 'Quick Start (1).md'), '# start\n')
    writeFileSync(join(s.source, 'view.vue'), '<template><p>inert</p></template>\n')
    writeFileSync(join(s.source, 'experiment.ipynb'), '{}\n')
    writeFileSync(join(s.source, 'graph.dot'), 'digraph { a -> b }\n')
    writeFileSync(join(s.source, 'templates.tar.gz'), Buffer.from([1, 2, 3]))
    const prepared = await s.prepare({
      action: 'prepare-bundle',
      sourceDirectory: s.source,
      scope: 'user',
      enable: false,
    })
    expect(prepared.files).toEqual(
      expect.arrayContaining([
        'notes/Quick Start (1).md',
        'view.vue',
        'experiment.ipynb',
        'graph.dot',
        'templates.tar.gz',
      ]),
    )
    expect(prepared.fileCount).toBe(prepared.files?.length)
    const limit = 8 * 1024 * 1024
    writeFileSync(join(s.source, 'blob.txt'), Buffer.alloc(limit + 1))
    await expect(
      s.prepare({ action: 'prepare-bundle', sourceDirectory: s.source, scope: 'user', enable: false }),
    ).rejects.toMatchObject({
      code: 'SKILL_FILE_REFUSED',
      skillFile: 'blob.txt',
      actual: limit + 1,
      limit,
      unit: 'bytes',
    })
  })
  it('names a..b.bin and reports depth and path length in their own units', async () => {
    const accepted = setup()
    writeFileSync(join(accepted.source, 'a..b.txt'), 'kept\n')
    const prepared = await accepted.prepare({
      action: 'prepare-bundle',
      sourceDirectory: accepted.source,
      scope: 'user',
      enable: false,
    })
    expect(prepared.files).toContain('a..b.txt')
    const refused = setup()
    writeFileSync(join(refused.source, 'a..b.bin'), 'no')
    await expect(
      refused.prepare({
        action: 'prepare-bundle',
        sourceDirectory: refused.source,
        scope: 'user',
        enable: false,
      }),
    ).rejects.toMatchObject({ code: 'SKILL_FILE_REFUSED', skillFile: 'a..b.bin' })
    const oversized = setup()
    const fileLimit = 8 * 1024 * 1024
    writeFileSync(join(oversized.source, 'a..b.txt'), Buffer.alloc(fileLimit + 1))
    await expect(
      oversized.prepare({
        action: 'prepare-bundle',
        sourceDirectory: oversized.source,
        scope: 'user',
        enable: false,
      }),
    ).rejects.toMatchObject({
      code: 'SKILL_FILE_REFUSED',
      skillFile: 'a..b.txt',
      actual: fileLimit + 1,
      limit: fileLimit,
      unit: 'bytes',
    })
    const deep = setup()
    let directory = deep.source
    for (let depth = 1; depth <= 16; depth += 1) {
      directory = join(directory, `d${depth}`)
      mkdirSync(directory)
    }
    await expect(
      deep.prepare({ action: 'prepare-bundle', sourceDirectory: deep.source, scope: 'user', enable: false }),
    ).rejects.toMatchObject({
      code: 'SKILL_SIZE_LIMIT',
      skillFile: Array.from({ length: 16 }, (_, index) => `d${index + 1}`).join('/'),
      actual: 16,
      limit: 15,
      unit: 'depth',
    })
    expect(directory.startsWith(deep.source)).toBe(true)
    const paths = setup()
    const segments = Array.from({ length: 4 }, () => 'p'.repeat(100))
    const file = `${'f'.repeat(111)}.txt`
    mkdirSync(join(paths.source, ...segments), { recursive: true })
    writeFileSync(join(paths.source, ...segments, file), 'x')
    const relative = [...segments, file].join('/')
    expect(relative).toHaveLength(519)
    await expect(
      paths.prepare({
        action: 'prepare-bundle',
        sourceDirectory: paths.source,
        scope: 'user',
        enable: false,
      }),
    ).rejects.toMatchObject({
      code: 'SKILL_PATH_INVALID',
      skillFile: relative,
      actual: 519,
      limit: 512,
      unit: 'path',
    })
  })
  it('refuses an unsupported file nested in a complete bundle', async () => {
    const s = setup()
    mkdirSync(join(s.source, 'bin'))
    writeFileSync(join(s.source, 'bin', 'tool.exe'), 'not a supported script')
    await expect(
      s.prepare({ action: 'prepare-bundle', sourceDirectory: s.source, scope: 'user', enable: true }),
    ).rejects.toThrow('SKILL_FILE_REFUSED')
  })
  it.each(['workspace', 'user'] as const)(
    'statically prepares authored instructions in %s and installs after exactly one content-bound confirmation',
    async (scope) => {
      const s = setup()
      const input = {
        action: 'prepare-content' as const,
        name: 'math-teacher',
        scope,
        enable: true,
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: 数学老师skill\ndescription: Explain mathematics\n---\nTeach step by step.\n',
          },
          { path: 'references/examples.md', content: '# Examples\n1 + 1 = 2' },
          { path: 'references/lesson.json', content: '{"answer":2}' },
        ],
      }
      const helperSource = bundledPluginSource(BUNDLED_SKILL_HELPER_REF)
      if (!helperSource) throw Error('missing shipped helper')
      const helperDirectory = join(helperSource.root, helperSource.path)
      const manifest = JSON.parse(readFileSync(join(helperDirectory, 'package.json'), 'utf8'))
      expect(manifest.exports).toBe('./index.mjs')
      const { createTools } = await import(pathToFileURL(join(helperDirectory, manifest.exports)).href)
      const helperContext = { session: { depth: 0 }, signal: s.signal, skillInstall: { request: s.prepare } }
      const create = createTools().find((tool: { name: string }) => tool.name === 'skill_helper_create')
      const install = createTools().find((tool: { name: string }) => tool.name === 'skill_helper_install')
      // Only the real controlled install port is supplied: no plugin manager, FS staging or exec port.
      const { structured: p } = await create.execute(
        { name: input.name, files: input.files, ...(scope === 'user' ? { scope } : {}) },
        helperContext,
      )
      expect(p).toMatchObject({
        state: 'prepared',
        name: '数学老师skill',
        description: 'Explain mathematics',
        files: ['SKILL.md', 'references/examples.md', 'references/lesson.json'],
        fileCount: 3,
      })
      expect(s.authority.ask).not.toHaveBeenCalled()
      const first = input.files[0]
      if (!first) throw Error('missing fixture document')
      first.content = 'mutated after static validation'
      await install.execute({ action: 'commit', proposalId: p.proposalId }, helperContext)
      const result = await s.done(p.proposalId)
      expect(result).toMatchObject({ state: 'ready', revision: p.revision, effective: 'next-turn' })
      expect(s.authority.ask).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('files ["SKILL.md","references/examples.md","references/lesson.json"]'),
        p.digest,
        expect.any(AbortSignal),
      )
      expect(vi.mocked(s.authority.ask).mock.calls[0]?.[0]).toContain('Explain mathematics')
      const installed =
        scope === 'workspace'
          ? join(s.workspace, '.agh', 'skills', 'math-teacher')
          : join(s.home, 'skills', 'math-teacher')
      expect(readdirSync(installed).sort()).toEqual(['SKILL.md', 'references'])
      expect(readFileSync(join(installed, 'SKILL.md'), 'utf8')).toContain('Teach step by step.')
      const installedRoot = skillRoots({
        workspaceRoot: s.workspace,
        agnesHomeDir: s.home,
        osHomeDir: s.home,
      }).find((root) => root.rootKey === (scope === 'workspace' ? 'workspace-agnes' : 'user-agnes'))
      if (!installedRoot) throw Error('missing fixture root')
      const scan = await discoverSkillRoot(
        {
          async list(path) {
            return readdirSync(path, { withFileTypes: true }).map((entry) => ({
              name: entry.name,
              kind: entry.isDirectory() ? ('dir' as const) : ('file' as const),
            }))
          },
          async stat(path) {
            const { statSync } = await import('node:fs')
            const value = statSync(path)
            return { kind: value.isDirectory() ? 'dir' : 'file', size: value.size, mtimeMs: value.mtimeMs }
          },
          async read(path) {
            return readFileSync(path)
          },
        },
        installedRoot,
      )
      expect(scan.ok && scan.candidates).toEqual([
        expect.objectContaining({ name: p.name, revision: p.revision }),
      ])
      expect(
        JSON.parse(readFileSync(join(s.root, 'receipts', `${p.proposalId}.json`), 'utf8')).origin,
      ).toMatchObject({
        sessionKey: 'session',
        packageId: '@fixture/install',
        snapshotId: 'snapshot',
        toolUseId: 'tool',
      })
      expect(
        JSON.parse(readFileSync(join(s.root, 'receipts', `${p.proposalId}.json`), 'utf8')).review,
      ).toMatchObject({ principalId: 'local-user', digest: p.digest, at: expect.any(String) })
    },
  )

  it.each([
    ['missing description', '---\nname: demo\n---\nBody', 'SKILL.md'],
    ['duplicate YAML key', '---\nname: demo\nname: other\ndescription: text\n---\nBody', 'SKILL.md'],
    ['invalid flag', '---\nname: demo\ndescription: text\nuser-invocable: maybe\n---\nBody', 'SKILL.md'],
    ['traversal', 'text', '../escape.md'],
    ['absolute', 'text', '/escape.md'],
    ['backslash', 'text', 'a\\escape.md'],
    ['script', 'throw Error()', 'scripts/lesson.js'],
    ['unknown resource', 'data', 'package.json'],
    ['oversized resource', 'x'.repeat(256 * 1024 + 1), 'large.md'],
    ['file collision', 'text', 'skill.md'],
  ])(
    'refuses invalid authored content before confirmation or publication: %s',
    async (_label, content, path) => {
      const s = setup()
      const files =
        path === 'SKILL.md'
          ? [{ path, content }]
          : [
              { path: 'SKILL.md', content: s.document },
              { path, content },
            ]
      await expect(
        s.request({ action: 'prepare-content', name: 'demo', scope: 'user', enable: true, files }),
      ).rejects.toThrow(/SKILL_/)
      expect(s.authority.ask).not.toHaveBeenCalled()
      expect(existsSync(join(s.home, 'skills', 'demo'))).toBe(false)
    },
  )

  it('refuses authored name collisions, rejected installation and revoked ownership', async () => {
    for (const mode of ['collision', 'rejected', 'revoked', 'path-denied']) {
      const s = setup()
      const input = {
        action: 'prepare-content' as const,
        name: 'demo',
        scope: 'user' as const,
        enable: true,
        files: [{ path: 'SKILL.md', content: s.document }],
      }
      if (mode === 'collision') {
        s.resources.mockResolvedValue({ items: [{ name: ' DEMO ' }] })
        await expect(s.request(input)).rejects.toThrow('SKILL_TARGET_CONFLICT')
      } else if (mode === 'path-denied') {
        await expect(s.request(input, { deniedPaths: [s.home] })).rejects.toThrow('SKILL_PATH_DENIED')
      } else {
        const p = await s.prepare(input)
        if (mode === 'rejected') vi.mocked(s.authority.ask).mockResolvedValue(false)
        else
          vi.mocked(s.authority.assertActive).mockImplementation(() => {
            throw Error('revoked')
          })
        await expect(s.request({ action: 'commit', proposalId: p.proposalId })).rejects.toThrow()
      }
      expect(existsSync(join(s.home, 'skills', 'demo'))).toBe(false)
    }
  })

  it('imports skills with native script and reference paths', async () => {
    const s = setup()
    mkdirSync(join(s.source, 'scripts'))
    mkdirSync(join(s.source, 'references'))
    writeFileSync(join(s.source, 'scripts', 'demo.py'), 'print("fixture")\r\n')
    writeFileSync(join(s.source, 'references', 'guide.md'), '# Reference\r\n')
    const prepared = await s.prepare()
    expect(prepared.fileCount).toBe(4)
    await s.request({ action: 'commit', proposalId: prepared.proposalId })
    expect((await s.done(prepared.proposalId)).state).toBe('ready')
    expect(readFileSync(join(s.home, 'skills', 'demo', 'scripts', 'demo.py'))).toEqual(
      readFileSync(join(s.source, 'scripts', 'demo.py')),
    )
  })

  it('requires content-bound approval, uses frozen bytes, then verifies resource ready', async () => {
    const s = setup()
    const proposal = await s.prepare()
    expect(s.resources).not.toHaveBeenCalled()
    expect(existsSync(join(s.home, 'skills', 'demo'))).toBe(false)
    writeFileSync(join(s.source, 'SKILL.md'), 'changed after preparation')
    await s.request({ action: 'commit', proposalId: proposal.proposalId })
    const result = await s.done(proposal.proposalId)
    expect(result).toMatchObject({ state: 'ready', effective: 'next-turn' })
    expect(readFileSync(join(s.home, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe(s.document)
    expect(s.authority.ask).toHaveBeenCalledTimes(2)
    expect(vi.mocked(s.authority.ask).mock.calls[1]?.[1]).toBe(proposal.digest)
    expect(s.resources.mock.calls.filter(([method]) => method === '_agnes/v1/skills.trust.set')).toHaveLength(
      1,
    )
    expect(
      s.resources.mock.calls.find(([method]) => method === '_agnes/v1/skills.refresh')?.[1],
    ).toMatchObject({
      reinstall: { expectedRevision: proposal.revision, resourceId: expect.stringMatching(/^skill\/user\//) },
    })
  })

  it.each(['read', 'commit'])('refuses %s rejection without publishing', async (phase) => {
    const s = setup()
    if (phase === 'read') {
      vi.mocked(s.authority.ask).mockResolvedValue(false)
      await expect(s.prepare()).rejects.toThrow('SKILL_READ_REJECTED')
    } else {
      const p = await s.prepare()
      vi.mocked(s.authority.ask).mockResolvedValue(false)
      await expect(s.request({ action: 'commit', proposalId: p.proposalId })).rejects.toThrow(
        'SKILL_INSTALL_REJECTED',
      )
    }
    expect(existsSync(join(s.home, 'skills', 'demo'))).toBe(false)
    expect(s.resources).not.toHaveBeenCalled()
  })

  it('honours filesystem denials before source approval or file reads', async () => {
    const s = setup()
    await expect(s.request(s.invocation.input, { deniedPaths: [s.source] })).rejects.toThrow(
      'SKILL_PATH_DENIED',
    )
    expect(s.authority.ask).not.toHaveBeenCalled()
  })

  it('rejects a linked source', async () => {
    const s = setup()
    const link = join(s.root, 'link')
    symlinkSync(s.source, link, 'junction')
    await expect(
      s.request({ action: 'prepare', sourceDirectory: link, scope: 'user', enable: true }),
    ).rejects.toThrow('SKILL_LINK_REFUSED')
  })

  it('refuses unknown fields and another session or revoked row lease', async () => {
    const s = setup()
    await expect(s.request({ ...s.invocation.input, confirmed: true } as never)).rejects.toThrow(
      'SKILL_INSTALL_INVALID',
    )
    const p = await s.prepare()
    await expect(
      s.request({ action: 'commit', proposalId: p.proposalId }, { sessionKey: 'other' }),
    ).rejects.toThrow('SKILL_PROPOSAL_UNAVAILABLE')
    await expect(
      s.request({ action: 'commit', proposalId: p.proposalId }, { leaseId: 'new' }),
    ).rejects.toThrow('SKILL_INSTALL_LEASE_CHANGED')
    expect(s.resources).not.toHaveBeenCalled()
  })

  it('preserves a conflicting target', async () => {
    const s = setup()
    const p = await s.prepare()
    const target = join(s.home, 'skills', 'demo')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'SKILL.md'), s.document + 'existing work')
    await s.request({ action: 'commit', proposalId: p.proposalId })
    expect(await s.done(p.proposalId)).toMatchObject({ state: 'failed', message: 'SKILL_TARGET_CONFLICT' })
    expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toContain('existing work')
    expect(s.resources).not.toHaveBeenCalled()
  })

  it('never trusts a different or shadowed revision after refresh', async () => {
    const s = setup()
    const p = await s.prepare()
    s.resources.mockImplementation(async (method) =>
      method === '_agnes/v1/resources.get'
        ? { revision: 'other', stale: false, resolution: { winner: true } }
        : method === '_agnes/v1/resources.operation.get'
          ? { state: 'succeeded' }
          : { operationId: 'operation' },
    )
    let enter!: () => void
    let release!: () => void
    let complete!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const completed = new Promise<void>((resolve) => {
      complete = resolve
    })
    // Hold the real persistence boundary: a terminal status must not precede its durable receipt.
    terminalWrite.block = async (from, to) => {
      if (to !== join(s.root, 'receipts', `${p.proposalId}.json`)) return
      if (JSON.parse(readFileSync(from, 'utf8')).result.state !== 'failed') return
      enter()
      await held
      return complete
    }
    try {
      await s.request({ action: 'commit', proposalId: p.proposalId })
      await entered
      expect(await s.request({ action: 'status', proposalId: p.proposalId })).toMatchObject({
        state: 'running',
      })
      release()
      expect(await s.done(p.proposalId)).toMatchObject({ state: 'failed', phase: 'refresh' })
      expect(s.resources.mock.calls.some(([m]) => m === '_agnes/v1/skills.trust.set')).toBe(false)
    } finally {
      release()
      await completed
      terminalWrite.block = undefined
    }
  })

  it('deduplicates commit and reports restart interruption without automatic effects', async () => {
    const s = setup()
    const p = await s.prepare()
    const restarted = createSkillInstaller(join(s.root, 'receipts'), discovery)
    const status = await restarted.request(
      { ...s.invocation, input: { action: 'status', proposalId: p.proposalId } },
      s.authority,
      s.signal,
    )
    expect(status.state).toBe('interrupted')
    await Promise.all([
      s.request({ action: 'commit', proposalId: p.proposalId }),
      s.request({ action: 'commit', proposalId: p.proposalId }),
    ])
    expect((await s.done(p.proposalId)).state).toBe('ready')
    expect(s.resources.mock.calls.filter(([m]) => m === '_agnes/v1/skills.refresh')).toHaveLength(1)
  })

  it.each(['disk', 'instructions'])(
    'aborts a pending %s installation approval and never publishes after cancellation',
    async (kind) => {
      const s = setup()
      const p = await s.prepare(
        kind === 'disk'
          ? s.invocation.input
          : {
              action: 'prepare-content',
              name: 'demo',
              scope: 'user',
              enable: true,
              files: [{ path: 'SKILL.md', content: s.document }],
            },
      )
      let approvalSignal: AbortSignal | undefined
      vi.mocked(s.authority.ask).mockImplementationOnce(async (_summary, _hash, signal) => {
        approvalSignal = signal
        return new Promise<boolean>((resolve) =>
          signal.addEventListener('abort', () => resolve(true), { once: true }),
        )
      })
      const commit = s.request({ action: 'commit', proposalId: p.proposalId }).catch((error) => error)
      await expect.poll(() => approvalSignal !== undefined).toBe(true)
      const cancelled = await s.request({ action: 'cancel', proposalId: p.proposalId })
      expect(cancelled.state).toBe('cancelled')
      expect(approvalSignal?.aborted).toBe(true)
      expect((await commit).message).toBe('SKILL_INSTALL_CANCELLED')
      expect((await s.request({ action: 'status', proposalId: p.proposalId })).state).toBe('cancelled')
      expect(s.resources.mock.calls.every(([method]) => method === '_agnes/v1/resources.list')).toBe(true)
      expect(existsSync(join(s.home, 'skills', 'demo'))).toBe(false)
    },
  )

  it('honors allowed children of soft denials, but preserves hard and nested denials', async () => {
    const s = setup()
    const pathPolicy = {
      caseSensitive: false,
      policy: {
        workspaceRoot: s.source,
        networkAllow: [],
        digest: '0'.repeat(64),
        rules: [
          { effect: 'deny' as const, path: s.root, hard: false, source: 'data' as const },
          { effect: 'allow' as const, path: s.source, hard: false, source: 'workspace' as const },
        ],
      },
    }
    const prepared = await s.request(s.invocation.input, { deniedPaths: [s.root], pathPolicy })
    expect(prepared.state).toBe('prepared')
    const hard = structuredClone(pathPolicy)
    for (const rule of hard.policy.rules) if (rule.effect === 'deny') rule.hard = true
    await expect(s.request(s.invocation.input, { pathPolicy: hard })).rejects.toThrow('SKILL_PATH_DENIED')
    const nested = structuredClone(pathPolicy)
    nested.policy.rules.push({
      effect: 'deny',
      path: join(s.source, 'requirements.txt'),
      hard: false,
      source: 'data',
    })
    await expect(s.request(s.invocation.input, { pathPolicy: nested })).rejects.toThrow('SKILL_PATH_DENIED')
    await expect(
      s.request({ action: 'commit', proposalId: prepared.proposalId }, { pathPolicy: nested }),
    ).rejects.toThrow('SKILL_PATH_DENIED')
    expect(s.resources).not.toHaveBeenCalled()
  })

  it('cancels a prepared proposal without installing anything', async () => {
    const s = setup()
    const p = await s.prepare()
    expect((await s.request({ action: 'cancel', proposalId: p.proposalId })).state).toBe('cancelled')
    await expect(s.request({ action: 'commit', proposalId: p.proposalId })).rejects.toThrow(
      'SKILL_PROPOSAL_TERMINAL',
    )
    expect(s.resources).not.toHaveBeenCalled()
  })

  it.each(['malformed', 'too-large', 'too-many', 'too-many-directories'])(
    'refuses %s source before install approval',
    async (kind) => {
      const s = setup()
      if (kind === 'malformed') writeFileSync(join(s.source, 'SKILL.md'), 'not a Skill document')
      if (kind === 'too-large') writeFileSync(join(s.source, 'large.txt'), Buffer.alloc(1024 * 1024 + 1))
      if (kind === 'too-many') for (let i = 0; i < 65; i++) writeFileSync(join(s.source, `file-${i}.txt`), '')
      if (kind === 'too-many-directories') for (let i = 0; i < 129; i++) mkdirSync(join(s.source, `dir-${i}`))
      await expect(s.prepare()).rejects.toThrow(/^SKILL_/)
      expect(s.authority.ask).toHaveBeenCalledTimes(1)
      expect(s.resources).not.toHaveBeenCalled()
    },
  )

  it.each(['disk', 'instructions'])(
    'publishes a complete %s directory and install-only records a disable instead of enabling',
    async (kind) => {
      const s = setup(false)
      const p = await s.prepare(
        kind === 'disk'
          ? s.invocation.input
          : {
              action: 'prepare-content',
              name: 'demo',
              scope: 'user',
              enable: false,
              files: [{ path: 'SKILL.md', content: s.document }],
            },
      )
      await s.request({ action: 'commit', proposalId: p.proposalId })
      expect((await s.done(p.proposalId)).state).toBe('installed')
      const calls = s.resources.mock.calls as unknown as Array<[string, Record<string, unknown>]>
      expect(calls.some(([m]) => m.includes('trust.set'))).toBe(false)
      expect(calls.filter(([m]) => m.includes('desired.set')).map(([, params]) => params.state)).toEqual([
        'disabled',
      ])
      expect(readdirSync(s.home).filter((name) => name.startsWith('.skill-install-'))).toEqual([])
    },
  )

  it.runIf(process.platform === 'win32')(
    'Windows directory rename cannot replace even an empty existing target',
    () => {
      const s = setup()
      const occupied = join(s.root, 'occupied')
      mkdirSync(occupied)
      expect(() => renameSync(s.source, occupied)).toThrow()
      expect(readdirSync(occupied)).toEqual([])
      expect(existsSync(join(s.source, 'SKILL.md'))).toBe(true)
    },
  )
})
