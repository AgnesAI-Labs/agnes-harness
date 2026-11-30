import { expect, it, vi } from 'vitest'
import { observe, observedVersion } from '../extensions/tools-core/src/guards/observed.js'
import { normalizeWorkspacePath } from '../extensions/tools-core/src/paths.js'
import { memoryDeleteTool } from '../extensions/tools-core/src/tools/memory-delete.js'
import { fakeToolContext } from '../testkit/tool-context.js'

it('preserves workspace and case-variant observations when deleting a memory topic', async () => {
  const ctx = fakeToolContext({ sessionKey: 'memory-delete-bare' })
  const path = 'prefs.md'
  const abs = normalizeWorkspacePath(path, ctx.cwd).abs
  const memoryTopic = '/memory/workspaces/ws/prefs.md'
  const caseVariant = '/memory/workspaces/ws/Prefs.md'
  const unrelatedTopic = '/memory/elsewhere/prefs.md'
  const topics = new Set([memoryTopic, caseVariant, unrelatedTopic])
  observe(ctx.session.key, abs, 'before')
  observe(ctx.session.key, memoryTopic, 'sha256:v1')
  observe(ctx.session.key, caseVariant, 'sha256:v2')
  observe(ctx.session.key, unrelatedTopic, 'sha256:v3')
  observe('other-session', memoryTopic, 'sha256:v1')
  const remove = vi.fn(async () => {
    topics.delete(memoryTopic)
  })
  const revision = async (target: string) => {
    if (target === memoryTopic && !topics.has(target))
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return topics.has(target) ? 'rev-1' : undefined
  }
  const result = await memoryDeleteTool.execute({ path }, { ...ctx, fs: { ...ctx.fs, remove, revision } })
  expect(remove).toHaveBeenCalledWith(path)
  expect(observedVersion(ctx.session.key, abs)).toBe('before')
  expect(observedVersion(ctx.session.key, memoryTopic)).toBeUndefined()
  expect(observedVersion(ctx.session.key, caseVariant)).toBe('sha256:v2')
  expect(observedVersion(ctx.session.key, unrelatedTopic)).toBe('sha256:v3')
  // Deleting in one session never clears another session's stale-read observation.
  expect(observedVersion('other-session', memoryTopic)).toBe('sha256:v1')
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining('immediately hidden') })
})

it.each(['unavailable', 'confirmed', 'unconfirmed'] as const)(
  'handles full-path deletion with %s revision support and retains observations after refusals',
  async (confirmation) => {
    const ctx = fakeToolContext({ sessionKey: `memory-delete-${confirmation}` })
    const memoryTopic = '/memory/workspaces/ws/notes.md'
    observe(ctx.session.key, memoryTopic, 'sha256:v1')
    let deleted = false
    const revision = () => {
      if (confirmation === 'confirmed' && deleted)
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return Promise.resolve('rev-1')
    }
    const fs = { ...ctx.fs, ...(confirmation === 'unavailable' ? {} : { revision }) }
    const refusedError = Object.assign(new Error('linked'), {
      name: 'ToolPreEffectRefusal',
      code: 'MEMORY_TOPIC_REFERENCED',
    })
    const refused = await memoryDeleteTool.execute(
      { path: memoryTopic },
      {
        ...ctx,
        fs: {
          ...fs,
          remove: async () => {
            throw refusedError
          },
        },
      },
    )
    expect(refused).toMatchObject({ isError: true, structured: { code: 'MEMORY_TOPIC_REFERENCED' } })
    expect(observedVersion(ctx.session.key, memoryTopic)).toBe('sha256:v1')

    const removed = await memoryDeleteTool.execute(
      { path: memoryTopic },
      {
        ...ctx,
        fs: {
          ...fs,
          remove: async () => {
            deleted = true
          },
        },
      },
    )
    expect(removed.isError).toBeUndefined()
    expect(observedVersion(ctx.session.key, memoryTopic)).toBe(
      confirmation === 'unconfirmed' ? 'sha256:v1' : undefined,
    )
  },
)

it('clears symlink or case-variant full-path observations confirmed missing while preserving surviving files', async () => {
  const ctx = fakeToolContext({ sessionKey: 'memory-delete-alias-spelling' })
  const workspaceAbs = normalizeWorkspacePath('prefs.md', ctx.cwd).abs
  const canonicalTopic = '/private/var/memory/workspaces/ws/prefs.md'
  const symlinkSpelling = '/var/memory/workspaces/ws/prefs.md'
  const survivingCaseVariant = '/private/var/memory/workspaces/ws/Prefs.md'
  let deleted = false
  observe(ctx.session.key, workspaceAbs, 'ws-v1')
  observe(ctx.session.key, canonicalTopic, 'sha256:v1')
  observe(ctx.session.key, survivingCaseVariant, 'sha256:v2')
  const revision = async (target: string) => {
    if (target === canonicalTopic || target === symlinkSpelling) {
      if (deleted) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return 'rev-1'
    }
    if (target === survivingCaseVariant) return 'rev-2'
    return undefined
  }
  const result = await memoryDeleteTool.execute(
    { path: symlinkSpelling },
    {
      ...ctx,
      fs: {
        ...ctx.fs,
        revision,
        remove: async () => {
          deleted = true
        },
      },
    },
  )
  expect(result.isError).toBeUndefined()
  expect(observedVersion(ctx.session.key, canonicalTopic)).toBeUndefined()
  expect(observedVersion(ctx.session.key, survivingCaseVariant)).toBe('sha256:v2')
  expect(observedVersion(ctx.session.key, workspaceAbs)).toBe('ws-v1')
})

it.each(['omit-revision', 'undefined-on-missing', 'undefined-always'] as const)(
  'clears bare-name deleted topic observation for custom providers (%s) without affecting workspace or surviving variants',
  async (mode) => {
    const workspaceAbs = '/work/proj/prefs.md'
    const memoryRoot = '/memory/workspaces/ws'
    const memoryTopic = `${memoryRoot}/prefs.md`
    const survivingCaseVariant = `${memoryRoot}/Prefs.md`
    const ctx = fakeToolContext({
      sessionKey: `memory-delete-custom-${mode}`,
      files: {
        [workspaceAbs]: 'workspace prefs',
        [memoryTopic]: 'memory prefs',
        [survivingCaseVariant]: 'memory Prefs',
      },
    })
    observe(ctx.session.key, workspaceAbs, 'ws-v1')
    observe(ctx.session.key, memoryTopic, 'sha256:v1')
    observe(ctx.session.key, survivingCaseVariant, 'sha256:v2')
    const remove = async () => {
      ctx.mem.files.delete(memoryTopic)
      // Simulate an unrelated workspace file disappearing concurrently during remove/approval.
      ctx.mem.files.delete(workspaceAbs)
    }
    const revision =
      mode === 'undefined-on-missing'
        ? async (target: string) =>
            target === workspaceAbs ? undefined : ctx.mem.files.has(target) ? 'rev-1' : undefined
        : mode === 'undefined-always'
          ? async () => undefined
          : undefined
    const result = await memoryDeleteTool.execute(
      { path: 'prefs.md' },
      {
        ...ctx,
        fs: {
          ...ctx.fs,
          [Symbol.for('agnes.fs.memoryRoot')]: memoryRoot,
          remove,
          ...(revision ? { revision } : {}),
        },
      },
    )
    expect(result.isError).toBeUndefined()
    expect(observedVersion(ctx.session.key, memoryTopic)).toBeUndefined()
    expect(observedVersion(ctx.session.key, survivingCaseVariant)).toBe('sha256:v2')
    // Workspace stale-read observation stays intact even when the workspace file disappears concurrently.
    expect(observedVersion(ctx.session.key, workspaceAbs)).toBe('ws-v1')
  },
)

it('reports unavailable and attested refusals, and propagates ambiguous failures', async () => {
  const ctx = fakeToolContext()
  const args = { path: 'prefs.md' }
  expect(await memoryDeleteTool.execute(args, ctx)).toMatchObject({
    isError: true,
    structured: { code: 'MEMORY_DELETE_UNAVAILABLE' },
  })
  const error = Object.assign(new Error('private hidden paragraph'), {
    name: 'ToolPreEffectRefusal',
    code: 'MEMORY_TOPIC_REFERENCED',
  })
  const failed = {
    ...ctx,
    fs: {
      ...ctx.fs,
      remove: async () => {
        throw error
      },
    },
  }
  const refused = await memoryDeleteTool.execute(args, failed)
  expect(JSON.stringify(refused)).not.toContain('private hidden paragraph')
  expect(refused).toMatchObject({
    isError: true,
    structured: { code: 'MEMORY_TOPIC_REFERENCED' },
  })
  error.name = 'Error'
  await expect(memoryDeleteTool.execute(args, failed)).rejects.toBe(error)
})
