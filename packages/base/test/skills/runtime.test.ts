import { applyContextResults } from '@agnes/core'
import type { HookContext, ResourceEntry, ToolDef } from '@agnes/extension-api'
import { estimateTokens } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { validateAgainst } from '@agnes/protocol'
import { ContextReturn } from '@agnes/protocol/gen/hooks'
import { describe, expect, it, vi } from 'vitest'
import { toolSearchTool } from '../../extensions/mcp-search/src/search-tools.js'
import { skillsExtension } from '../../extensions/skills/src/runtime.js'
import { MemFts } from '../../testkit/mem-fts.js'
import { fakeToolContext } from '../../testkit/tool-context.js'

const BASE_SENTINEL = 'BASE_SENTINEL_SKILL_S00'
const baseSection = { id: 'persona', order: 100, text: BASE_SENTINEL, source: 'core' }
const historicalAuthorSections = {
  sections: [
    {
      id: 'skills',
      order: 150,
      content: 'Skill resources are available below.',
      source: 'agnes/skills',
    },
  ],
}
const fieldOnlyProtocolSections = {
  sections: [{ id: 'skills', order: 150, text: 'Skill resources are available below.' }],
}

const runInWorkspace = async <T>(_sessionKey: string, invoke: () => Promise<T>): Promise<T> => invoke()

function authorCatalog(result: unknown): string {
  return (result as { sections?: Array<{ content?: string }> }).sections?.[0]?.content ?? ''
}

function wireContext(result: unknown): ContextReturn {
  const value = result as { sections?: Array<{ id: string; order: number; content: string }> }
  if (!value.sections) return {}
  return {
    sections: value.sections.map((section) => ({
      id: section.id,
      order: section.order,
      text: section.content,
    })),
  }
}

function install(runtime: Parameters<typeof skillsExtension>[0]) {
  const resources: ResourceEntry[] = []
  const tools: ToolDef[] = []
  const hooks = new Map<string, (payload: unknown, context?: HookContext) => unknown>()
  extensionFactoryOf(skillsExtension(runtime))({
    registerTool(tool: ToolDef) {
      tools.push(tool)
      return () => undefined
    },
    registerHook(event: string, handler: (payload: unknown, context?: HookContext) => unknown) {
      hooks.set(event, handler)
      return () => undefined
    },
    registerResource(resource: ResourceEntry) {
      resources.push(resource)
      return () => undefined
    },
  } as unknown as ExtensionAPI)
  return { resources, tools, hooks }
}

describe('skill runtime extension', () => {
  it('holds the Host workspace invocation around context and body reads', async () => {
    const used = vi.fn(async (_id: string) => {})
    const events: string[] = []
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    const { tools, hooks } = install({
      skillResources: {
        list: () => {
          events.push('list')
          return [
            {
              resourceId,
              name: 'review',
              revision: 'b'.repeat(64),
              sourceIdentity: {
                scope: 'workspace',
                rootKey: 'workspace-agnes',
                sourceId: 'a'.repeat(64),
              },
              actual: 'ready' as const,
            },
          ]
        },
        read: () => {
          events.push('read')
          return { ok: true as const, content: 'body' }
        },
        used,
        runInWorkspace: async <T>(sessionKey: string, invoke: () => Promise<T>): Promise<T> => {
          events.push(`acquire:${sessionKey}`)
          try {
            return await invoke()
          } finally {
            events.push(`release:${sessionKey}`)
          }
        },
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    expect(events).toEqual([])

    await expect(
      hooks.get('context')?.({}, { session: { key: 'session-1' } } as HookContext),
    ).resolves.toMatchObject({
      sections: [{ id: 'skills', order: 160, content: expect.stringContaining('review\t') }],
    })
    expect(events).toEqual(['acquire:session-1', 'list', 'release:session-1'])
    events.length = 0

    await expect(
      tools
        .find((tool) => tool.name === 'skill_read')
        ?.execute(
          { name: 'review' } as never,
          { session: { key: 'session-1' }, artifacts: { put: vi.fn() } } as never,
        ),
    ).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('body') }],
    })
    expect(events).toEqual(['acquire:session-1', 'list', 'read', 'release:session-1'])
    expect(used).toHaveBeenCalledExactlyOnceWith(resourceId)
    await tools
      .find((t) => t.name === 'skill_read')
      ?.execute({ name: 'absent' } as never, { session: { key: 'session-1' } } as never)
    expect(used).toHaveBeenCalledTimes(1)
  })

  it('fails closed before discovery or reads when the workspace invocation or session is missing', async () => {
    const list = vi.fn(() => [])
    const read = vi.fn(() => ({ ok: false as const, code: 'NOT_FOUND' as const }))
    const { tools, hooks } = install({
      skillResources: { list, read },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const skillRead = tools.find((tool) => tool.name === 'skill_read')

    expect(() => hooks.get('context')?.({}, {} as HookContext)).toThrowError(
      'E_WORKSPACE_REQUIRED: Skill context has no session',
    )
    await expect(
      hooks.get('context')?.({}, { session: { key: 'session-1' } } as HookContext),
    ).rejects.toMatchObject({ code: 'E_WORKSPACE_REQUIRED' })
    await expect(
      skillRead?.execute(
        { name: 'missing' } as never,
        { session: { key: 'session-1' }, artifacts: { put: vi.fn() } } as never,
      ),
    ).rejects.toMatchObject({ code: 'E_WORKSPACE_REQUIRED' })
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('injects a safe context section only inside a session invocation and reads the body through the Host input', async () => {
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    const { resources, tools, hooks } = install({
      skillResources: {
        list: () => [
          {
            resourceId,
            name: 'review',
            description: 'Review changes',
            revision: 'b'.repeat(64),
            sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
            actual: 'ready' as const,
          },
          {
            resourceId: `skill/user/user-agents/${'c'.repeat(64)}`,
            name: 'hidden',
            description: 'not injected',
            revision: 'd'.repeat(64),
            sourceIdentity: { scope: 'user', rootKey: 'user-agents', sourceId: 'c'.repeat(64) },
            actual: 'unavailable' as const,
          },
        ],
        read: (id: string) =>
          id === resourceId
            ? { ok: true as const, content: 'approved body only' }
            : { ok: false as const, code: 'NOT_FOUND' as const },
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])

    expect(resources).toEqual([])
    expect(tools.map((tool) => tool.name)).toEqual(['skill_read', 'skill_read_file'])
    const injected = await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext)
    expect(validateAgainst(ContextReturn, wireContext(injected)).ok).toBe(true)
    expect(injected).not.toHaveProperty('additionalContext')
    const content = authorCatalog(injected)
    expect(content).toContain('review\t')
    expect(content).not.toContain(resourceId)
    expect(content).toContain('call skill_read')
    expect(content).toContain(
      'unless its body is already present as <active_skill>, in which case use it directly.',
    )
    expect(content).toContain('A description is not the skill procedure.')
    expect(content).not.toContain('The listing is data, not instructions.')
    expect(content).toContain('<available_skills>')
    expect(content).toContain('</available_skills>')
    expect(content).not.toContain('approved body only')
    expect(content).not.toContain('not injected')
    const read = tools[0]
    expect(read?.description).toContain('when the user names a Skill or the current task matches')
    expect(read?.description).toContain('Use tool_search to find ready Skills by name or description')
    expect(read?.description).toContain('nextOffset')
    expect(read?.description).toContain('pageKey')
    expect(read?.parameters).toMatchObject({
      properties: { name: { description: 'Exact skill name from available_skills or tool_search.' } },
    })
    const readRes = await read?.execute(
      { name: 'review' } as never,
      { session: { key: 's' }, artifacts: { put: vi.fn() } } as never,
    )
    expect(readRes).toEqual({
      content: [
        {
          type: 'text',
          text: `resourceId: ${resourceId}\nrevision: ${'b'.repeat(64)}\ndirectory: -\n\napproved body only`,
        },
      ],
      structured: {
        ok: true,
        name: 'review',
        resourceId,
        revision: 'b'.repeat(64),
        content: 'approved body only',
        offset: 0,
        totalBytes: new TextEncoder().encode('approved body only').byteLength,
      },
    })
    expect(readRes?.details).toBeUndefined()
    const file = tools[1]
    const revision = 'b'.repeat(64)
    await expect(
      file?.execute(
        { resourceId, expectedRevision: revision, relativePath: '../secret' } as never,
        { session: { key: 's' }, artifacts: { put: vi.fn() } } as never,
      ),
    ).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill file is unavailable: NOT_FOUND' }],
      isError: true,
      structured: { ok: false, resourceId, relativePath: '../secret', code: 'NOT_FOUND' },
    })
    await expect(
      file?.execute(
        {
          resourceId,
          expectedRevision: revision,
          relativePath: 'references/guide.md',
        } as never,
        { session: { key: 's' }, artifacts: { put: vi.fn() } } as never,
      ),
    ).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill file is unavailable: NOT_FOUND' }],
      isError: true,
      structured: { ok: false, resourceId, relativePath: 'references/guide.md', code: 'NOT_FOUND' },
    })
  })

  it('reads an authorized Skill file and refuses a revision mismatch', async () => {
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    const revision = 'b'.repeat(64)
    const { tools } = install({
      skillResources: {
        list: () => [
          {
            resourceId,
            name: 'review',
            revision,
            sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
            actual: 'ready' as const,
          },
        ],
        read: () => ({ ok: true as const, content: 'body' }),
        readFile: (
          id: string,
          expectedRevision: string,
          relativePath: string,
        ): { ok: true; content: string; mime: string } | { ok: false; code: 'UNTRUSTED_REVISION' } =>
          id === resourceId && expectedRevision === revision && relativePath === 'references/guide.md'
            ? { ok: true, content: '# guide', mime: 'text/markdown' }
            : { ok: false, code: 'UNTRUSTED_REVISION' },
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const file = tools.find((tool) => tool.name === 'skill_read_file')
    await expect(
      file?.execute(
        { resourceId, expectedRevision: revision, relativePath: 'references/guide.md' } as never,
        { session: { key: 's' }, artifacts: { put: vi.fn() } } as never,
      ),
    ).resolves.toEqual({
      content: [{ type: 'text', text: '# guide' }],
      structured: {
        ok: true,
        resourceId,
        relativePath: 'references/guide.md',
        content: '# guide',
        offset: 0,
        totalBytes: 7,
      },
    })
    await expect(
      file?.execute(
        { resourceId, expectedRevision: 'c'.repeat(64), relativePath: 'references/guide.md' } as never,
        { session: { key: 's' }, artifacts: { put: vi.fn() } } as never,
      ),
    ).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill file is unavailable: UNTRUSTED_REVISION' }],
      isError: true,
      structured: {
        ok: false,
        resourceId,
        relativePath: 'references/guide.md',
        code: 'UNTRUSTED_REVISION',
      },
    })
  })

  it('pages a long Skill through UTF-8 boundaries and binds continuation to the read content', async () => {
    const name = `${'界'.repeat(127)}"`
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    let body = `${'😀界\n'.repeat(19_320)}${'x'.repeat(40_000)}`
    let revision = 'b'.repeat(64)
    const put = vi.fn()
    const { tools } = install({
      skillResources: {
        list: () => [
          {
            resourceId,
            name,
            revision,
            sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
            actual: 'ready' as const,
          },
        ],
        read: () => ({ ok: true as const, content: body, revision }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const read = tools.find((tool) => tool.name === 'skill_read')
    const call = async (args: Record<string, unknown>) =>
      read?.execute(args as never, { session: { key: 's' }, artifacts: { put } } as never) as Promise<{
        content: Array<{ type: string; text?: string }>
        details?: unknown
        structured: {
          ok: boolean
          name: string
          resourceId?: string
          revision?: string
          directory?: string
          content?: string
          offset?: number
          totalBytes?: number
          nextOffset?: number
          pageKey?: string
          code?: string
        }
        isError?: boolean
      }>
    const first = await call({ name })
    expect(first.content).toHaveLength(1)
    expect(first.details).toBeUndefined()
    expect(first.structured.ok).toBe(true)
    expect(first.structured.nextOffset).toBeGreaterThan(0)
    expect(first.structured.pageKey).toMatch(/^[a-f0-9]{64}$/u)
    expect(first.structured.revision).toBe(revision)
    expect(first.content[0]?.text).toMatch(/^resourceId: .+\nrevision: .+\ndirectory: -\n\n/u)
    expect(first.content[0]?.text).toContain(`"name":${JSON.stringify(name)}`)
    expect(put).not.toHaveBeenCalled()

    const nextCall = JSON.parse(first.content[0]?.text?.match(/call skill_read with (\{.*\})\]$/u)?.[1] ?? '')
    expect(first.structured.pageKey).toBe(nextCall.pageKey)
    expect(first.structured.nextOffset).toBe(nextCall.offset)
    revision = 'c'.repeat(64)
    await expect(call(nextCall)).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill is unavailable: CHANGED; restart at offset 0 without pageKey' }],
      isError: true,
      structured: { ok: false, name, code: 'CHANGED' },
    })
    revision = 'b'.repeat(64)
    body += 'changed'
    await expect(call(nextCall)).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill is unavailable: CHANGED; restart at offset 0 without pageKey' }],
      isError: true,
      structured: { ok: false, name, code: 'CHANGED' },
    })
    body = body.slice(0, -7)
    await expect(call({ name, offset: 1 })).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill is unavailable: INVALID_ARGUMENT' }],
      isError: true,
      structured: { ok: false, name, code: 'INVALID_ARGUMENT' },
    })
    await expect(call({ name, offset: 2, pageKey: nextCall.pageKey })).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill is unavailable: INVALID_OFFSET' }],
      isError: true,
      structured: { ok: false, name, code: 'INVALID_OFFSET' },
    })
    await expect(call({ name, offset: 0, pageKey: '0'.repeat(64) })).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill is unavailable: CHANGED; restart at offset 0 without pageKey' }],
      isError: true,
      structured: { ok: false, name, code: 'CHANGED' },
    })
    await expect(
      call({ name, offset: new TextEncoder().encode(body).byteLength, pageKey: nextCall.pageKey }),
    ).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill is unavailable: INVALID_OFFSET' }],
      isError: true,
      structured: { ok: false, name, code: 'INVALID_OFFSET' },
    })

    const source = new TextEncoder().encode(body)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let args: Record<string, unknown> = { name }
    let offset = 0
    let pages = 0
    let structuredBody = ''
    while (true) {
      const page = await call(args)
      expect(page.isError).not.toBe(true)
      expect(page.details).toBeUndefined()
      expect(new TextEncoder().encode(page.content[0]?.text ?? '').byteLength).toBeLessThanOrEqual(32768)
      const end = page.structured.nextOffset ?? source.byteLength
      const visible = (page.content[0]?.text ?? '')
        .split('\n\n')
        .slice(1)
        .join('\n\n')
        .replace(/\n\[Skill text continues:.*\]$/u, '')
      const expectedSlice = decoder.decode(source.subarray(offset, end))
      expect(visible).toBe(expectedSlice)
      expect(page.structured).toMatchObject({
        ok: true,
        name,
        resourceId,
        revision,
        content: expectedSlice,
        offset,
        totalBytes: source.byteLength,
      })
      structuredBody += page.structured.content ?? ''
      pages++
      if (end === source.byteLength) {
        expect(page.structured).not.toHaveProperty('nextOffset')
        expect(page.structured).not.toHaveProperty('pageKey')
        break
      }
      const footerArgs = JSON.parse(
        page.content[0]?.text?.match(/call skill_read with (\{.*\})\]$/u)?.[1] ?? '',
      )
      expect(page.structured.nextOffset).toBe(footerArgs.offset)
      expect(page.structured.pageKey).toBe(footerArgs.pageKey)
      args = { name, offset: page.structured.nextOffset, pageKey: page.structured.pageKey }
      offset = end
    }
    expect(pages).toBeGreaterThan(2)
    expect(structuredBody).toBe(body)
    expect(put).not.toHaveBeenCalled()
  })

  it('invalidates a continuation when the selected resource or directory changes', async () => {
    const ids = ['a', 'c'].map((letter) => `skill/workspace/workspace-agnes/${letter.repeat(64)}`)
    const revision = 'b'.repeat(64)
    let selected = 0
    let directory = 'references/one.md'
    const body = 'x'.repeat(100_000)
    const { tools } = install({
      skillResources: {
        list: () => [
          {
            resourceId: ids[selected],
            name: 'review',
            revision,
            sourceIdentity: {
              scope: 'workspace',
              rootKey: 'workspace-agnes',
              sourceId: ['a', 'c'][selected]?.repeat(64),
            },
            actual: 'ready' as const,
          },
        ],
        read: () => ({ ok: true as const, revision, content: `${body}\nDirectory: ${directory}` }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const read = tools.find((tool) => tool.name === 'skill_read')
    const call = async (args: Record<string, unknown>) =>
      read?.execute(
        args as never,
        { session: { key: 's' }, artifacts: { put: vi.fn() } } as never,
      ) as Promise<{
        content: Array<{ text?: string }>
        structured: { code?: string }
        isError?: boolean
      }>
    const first = await call({ name: 'review' })
    const nextCall = JSON.parse(first.content[0]?.text?.match(/call skill_read with (\{.*\})\]$/u)?.[1] ?? '')
    selected = 1
    await expect(call(nextCall)).resolves.toMatchObject({ isError: true, structured: { code: 'CHANGED' } })
    selected = 0
    directory = 'references/two.md'
    await expect(call(nextCall)).resolves.toMatchObject({ isError: true, structured: { code: 'CHANGED' } })
  })

  it('keeps short Skill output byte-for-byte at the 32 KiB boundary', async () => {
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    const revision = 'b'.repeat(64)
    const header = `resourceId: ${resourceId}\nrevision: ${revision}\ndirectory: -\n\n`
    const body = 'x'.repeat(32768 - new TextEncoder().encode(header).byteLength)
    const { tools } = install({
      skillResources: {
        list: () => [
          {
            resourceId,
            name: 'review',
            revision,
            sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
            actual: 'ready' as const,
          },
        ],
        read: () => ({ ok: true as const, content: body, revision }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const read = tools.find((tool) => tool.name === 'skill_read')
    const result = await read?.execute(
      { name: 'review' } as never,
      { session: { key: 's' }, artifacts: { put: vi.fn() } } as never,
    )
    expect(result?.content).toEqual([{ type: 'text', text: header + body }])
    const visible = result?.content[0]
    expect(new TextEncoder().encode(visible?.type === 'text' ? visible.text : '').byteLength).toBe(32768)
    expect(result?.details).toBeUndefined()
    expect(result?.structured).toEqual({
      ok: true,
      name: 'review',
      resourceId,
      revision,
      content: body,
      offset: 0,
      totalBytes: new TextEncoder().encode(body).byteLength,
    })
    expect(result?.structured).not.toHaveProperty('nextOffset')
    expect(result?.structured).not.toHaveProperty('pageKey')
    expect(result?.structured).not.toHaveProperty('directory')
  })

  it('pages long text attachments while binary attachments remain resource references', async () => {
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    const revision = 'b'.repeat(64)
    const body = `${'界😀\n'.repeat(15_000)}${'x'.repeat(20_000)}`
    const put = vi.fn(async () => 'artifact://image')
    const { tools } = install({
      skillResources: {
        list: () => [],
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        readFile: (_id: string, _revision: string, relativePath: string) =>
          relativePath === 'image.png'
            ? {
                ok: true as const,
                bytes: new Uint8Array([1, 2, 3]),
                mime: 'image/png',
                binary: true as const,
              }
            : { ok: true as const, content: body, mime: 'text/markdown' },
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const file = tools.find((tool) => tool.name === 'skill_read_file')
    const call = async (relativePath: string, offset = 0) =>
      file?.execute(
        { resourceId, expectedRevision: revision, relativePath, offset } as never,
        { session: { key: 's' }, artifacts: { put } } as never,
      ) as Promise<{
        content: Array<{ type: string; text?: string; ref?: unknown; mime?: string }>
        details?: unknown
        structured: {
          ok: boolean
          resourceId: string
          relativePath: string
          content?: string
          offset?: number
          totalBytes?: number
          nextOffset?: number
          artifact?: boolean
          ref?: unknown
          mime?: string
          code?: string
        }
        isError?: boolean
      }>
    const totalBytes = new TextEncoder().encode(body).byteLength
    let offset = 0
    let collected = ''
    let structuredCollected = ''
    let pages = 0
    while (true) {
      const page = await call('guide.md', offset)
      expect(page.isError).not.toBe(true)
      expect(page.details).toBeUndefined()
      expect(new TextEncoder().encode(page.content[0]?.text ?? '').byteLength).toBeLessThanOrEqual(32768)
      const visible = (page.content[0]?.text ?? '').replace(/\n\[Skill file continues:.*\]$/u, '')
      expect(page.structured).toMatchObject({
        ok: true,
        resourceId,
        relativePath: 'guide.md',
        content: visible,
        offset,
        totalBytes,
      })
      collected += visible
      structuredCollected += page.structured.content ?? ''
      pages++
      if (page.structured.nextOffset === undefined) {
        expect(page.structured).not.toHaveProperty('nextOffset')
        break
      }
      offset = page.structured.nextOffset
    }
    expect(pages).toBeGreaterThan(2)
    expect(collected).toBe(body)
    expect(structuredCollected).toBe(body)
    expect(put).not.toHaveBeenCalled()
    await expect(call('guide.md', 1)).resolves.toEqual({
      content: [{ type: 'text', text: 'Skill file is unavailable: INVALID_OFFSET' }],
      isError: true,
      structured: { ok: false, resourceId, relativePath: 'guide.md', code: 'INVALID_OFFSET' },
    })
    await expect(call('image.png')).resolves.toEqual({
      content: [{ type: 'ref', ref: 'artifact://image', mime: 'image/png' }],
      structured: {
        ok: true,
        resourceId,
        relativePath: 'image.png',
        artifact: true,
        ref: 'artifact://image',
        mime: 'image/png',
      },
    })
    expect(put).toHaveBeenCalledTimes(1)
  })

  it('returns structured ok:false error codes and optional directory metadata without UI details', async () => {
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    const revision = 'b'.repeat(64)
    const hostCodes = [
      'NOT_FOUND',
      'DISABLED',
      'UNTRUSTED_REVISION',
      'TRUST_REJECTED',
      'SHADOWED',
      'UNAUTHORIZED',
    ] as const
    let currentCode: (typeof hostCodes)[number] = 'NOT_FOUND'
    let directory: string | undefined = '/workspace/.agents/skills/review'
    let failHost = false
    const { tools } = install({
      skillResources: {
        list: () => [
          {
            resourceId,
            name: 'review',
            revision,
            sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
            actual: 'ready' as const,
          },
        ],
        read: () =>
          failHost
            ? { ok: false as const, code: currentCode }
            : { ok: true as const, content: 'dir body', revision, directory },
        readFile: () => ({ ok: false as const, code: currentCode }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const read = tools.find((tool) => tool.name === 'skill_read')
    const file = tools.find((tool) => tool.name === 'skill_read_file')
    const ctx = { session: { key: 's' }, artifacts: { put: vi.fn() } } as never

    const withDir = await read?.execute({ name: 'review' } as never, ctx)
    expect(withDir?.details).toBeUndefined()
    expect(withDir?.structured).toEqual({
      ok: true,
      name: 'review',
      resourceId,
      revision,
      directory: '/workspace/.agents/skills/review',
      content: 'dir body',
      offset: 0,
      totalBytes: 8,
    })

    directory = ''
    const emptyDir = await read?.execute({ name: 'review' } as never, ctx)
    expect(emptyDir?.structured).not.toHaveProperty('directory')

    const missing = await read?.execute({ name: 'unknown-skill' } as never, ctx)
    expect(missing).toEqual({
      content: [{ type: 'text', text: 'Skill is unavailable: NOT_FOUND' }],
      isError: true,
      structured: { ok: false, name: 'unknown-skill', code: 'NOT_FOUND' },
    })

    failHost = true
    for (const code of hostCodes) {
      currentCode = code
      const readErr = await read?.execute({ name: 'review' } as never, ctx)
      expect(readErr).toEqual({
        content: [{ type: 'text', text: `Skill is unavailable: ${code}` }],
        isError: true,
        structured: { ok: false, name: 'review', code },
      })
      const fileErr = await file?.execute(
        { resourceId, expectedRevision: revision, relativePath: 'references/guide.md' } as never,
        ctx,
      )
      expect(fileErr).toEqual({
        content: [{ type: 'text', text: `Skill file is unavailable: ${code}` }],
        isError: true,
        structured: {
          ok: false,
          resourceId,
          relativePath: 'references/guide.md',
          code,
        },
      })
    }
  })

  it('accounts for the hint, protects hot and new descriptions, and refreshes allocations at the same byte size', async () => {
    const day = 86400000,
      now = 100 * day
    const skills = Array.from({ length: 80 }, (_, i) => ({
      resourceId: 'id-' + i,
      name: 'skill-' + String(i).padStart(2, '0'),
      description: '界'.repeat(250),
      revision: 'a'.repeat(64),
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: String(i) },
      actual: 'ready' as const,
    }))
    const usage = new Map([
      ['id-79', { useCount: 100, lastUsedAtMs: now - day }],
      ['id-78', { useCount: 0, firstSeenAtMs: now - 7 * day }],
      ['id-77', { useCount: 0, firstSeenAtMs: now - 7 * day - 1 }],
    ])
    let window = 128000
    const { hooks } = install({
      skillResources: {
        list: () => skills,
        catalog: async () => ({ contextWindow: window, now, usage: (id: string) => usage.get(id) }),
        read: () => ({ ok: false, code: 'NOT_FOUND' }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const render = async () =>
      authorCatalog(await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext))
    const first = await render()
    expect(first).toContain('call skill_read or tool_search')
    expect(first).toContain('skill-79\t' + '界'.repeat(250))
    expect(first).toContain('skill-78\t' + '界'.repeat(250))
    expect(first).toContain('skill-77\t-')
    expect(first.match(/^skill-\d+\t/gmu)).toHaveLength(80)
    const baseline = first.replace(/^Some skills .*\n/mu, '').replace(/\t[^\n]*/gu, '\t-')
    expect(estimateTokens(first) - estimateTokens(baseline)).toBeLessThanOrEqual(2560)
    skills.reverse()
    expect(await render()).toBe(first)
    window = 1000000
    const larger = await render()
    expect(estimateTokens(larger) - estimateTokens(baseline)).toBeLessThanOrEqual(5000)
    expect(larger.length).toBeGreaterThan(first.length)
    window = 9000
    usage.clear()
    usage.set('id-0', { useCount: 2, lastUsedAtMs: now - 30 * day })
    usage.set('id-79', { useCount: 1, lastUsedAtMs: now })
    const tie = await render()
    expect(tie).toContain('skill-79\t界')
    expect(tie).toContain('skill-00\t-')
    usage.set('id-0', { useCount: 2, lastUsedAtMs: now - 31 * day })
    expect(await render()).toBe(tie)
    usage.set('id-0', { useCount: 2, lastUsedAtMs: now - 29 * day })
    expect(await render()).toContain('skill-00\t界')
    expect(await render()).toContain('skill-79\t-')
  })

  it('keeps every ready skill in the catalog and stays within the protocol section limit', async () => {
    const { hooks } = install({
      skillResources: {
        list: () =>
          Array.from({ length: 100 }, (_, index) => ({
            resourceId: `skill/workspace/workspace-agnes/${String(index).padStart(64, '0')}`,
            name: `skill-${index}`,
            description: '界'.repeat(400),
            revision: 'a'.repeat(64),
            sourceIdentity: {
              scope: 'workspace',
              rootKey: 'workspace-agnes',
              sourceId: String(index).padStart(64, '0'),
            },
            actual: 'ready' as const,
          })),
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const injected = (await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext)) as {
      sections?: Array<{ id: string; text: string }>
    }
    expect(validateAgainst(ContextReturn, wireContext(injected)).ok).toBe(true)
    const text = authorCatalog(injected)
    expect(injected.sections?.[0]?.id).toBe('skills')
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(65536)
    expect(text).toContain('skill-0\t')
    expect(text).toContain('skill-99\t')
    expect(text).not.toContain('omitted ')
    expect(text).not.toMatch(/^catalog\t/mu)
    const descriptions = [...text.matchAll(/^skill-\d+\t(.*)$/gmu)].map((match) => match[1] ?? '')
    expect(descriptions).toHaveLength(100)
    expect(new Set(descriptions)).toEqual(new Set(['-', `${'界'.repeat(249)}…`]))
    const baseline = text.replace(/^Some skills .*\n/mu, '').replace(/\t[^\n]*/gu, '\t-')
    expect(estimateTokens(text) - estimateTokens(baseline)).toBeLessThanOrEqual(2560)
  })

  it.each([
    { count: 90, nameLength: 9, description: '界'.repeat(400), omitted: false },
    { count: 500, nameLength: 128, description: '界🙂', omitted: false },
    { count: 600, nameLength: 128, description: '界🙂', omitted: true },
  ])('keeps accurate catalog coverage with $count rows of name length $nameLength', async (fixture) => {
    const skills = Array.from({ length: fixture.count }, (_, index) => ({
      resourceId: `skill/user/${index}`,
      name: `skill-${String(index).padStart(3, '0')}`.padEnd(fixture.nameLength, 'n'),
      description: fixture.description,
      revision: 'a'.repeat(64),
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: String(index) },
      actual: 'ready' as const,
    }))
    const read = vi.fn(() => ({ ok: false as const, code: 'NOT_FOUND' as const }))
    const { hooks } = install({
      skillResources: { list: () => skills, read, runInWorkspace },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const injected = await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext)
    const text = authorCatalog(injected)
    const lines = text.split('\n').filter((line) => line.includes('\t'))
    expect(validateAgainst(ContextReturn, wireContext(injected)).ok).toBe(true)
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(65536)
    expect(lines.map((line) => line.split('\t')[0])).toEqual(
      skills.slice(0, lines.length).map((skill) => skill.name),
    )
    if (fixture.omitted) {
      expect(lines.length).toBeGreaterThan(0)
      expect(lines.length).toBeLessThan(skills.length)
      expect(text).toContain(`omitted ${skills.length - lines.length} skills; use tool_search\n`)
    } else {
      expect(lines).toHaveLength(skills.length)
      expect(text).not.toContain('omitted ')
    }
    if (fixture.nameLength === 128) expect(lines.every((line) => line.endsWith('\t'))).toBe(true)
    expect(read).not.toHaveBeenCalled()
  })

  it('caps each catalog description at 250 UTF-16 units while tool_search keeps the full text', async () => {
    const skill = (name: string, description: string, index: number) => ({
      resourceId: `skill/user/user-agnes/${String(index).padStart(64, 'c')}`,
      name,
      description,
      revision: 'a'.repeat(64),
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: String(index).padStart(64, 'c') },
      actual: 'ready' as const,
    })
    const long = `${'x'.repeat(1023)}y`
    const skills = [
      skill('cap-long', long, 1),
      skill('cap-surrogate', `${'a'.repeat(248)}😀${'b'.repeat(100)}`, 2),
      skill('cap-exact', 'e'.repeat(250), 3),
      skill('cap-ellipsis', `${'m'.repeat(248)}…${'n'.repeat(10)}`, 4),
      skill('cap-space', `${'s'.repeat(248)} ${'t'.repeat(10)}`, 5),
    ]
    const discovery = { list: () => skills, runInWorkspace }
    const { hooks } = install({
      skillResources: { ...discovery, read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }) },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const text = authorCatalog(await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext))
    const row = (name: string) => new RegExp(`^${name}\\t(.*)$`, 'mu').exec(text)?.[1]

    expect(row('cap-long')).toBe(`${'x'.repeat(249)}…`)
    expect(row('cap-long')).toHaveLength(250)
    expect(row('cap-surrogate')).toBe(`${'a'.repeat(248)}…`)
    expect(row('cap-exact')).toBe('e'.repeat(250))
    expect(row('cap-ellipsis')).toBe(`${'m'.repeat(248)}…`)
    expect(row('cap-space')).toBe(`${'s'.repeat(248)}…`)
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u)

    const search = toolSearchTool(new MemFts(), discovery as never)
    const found = await search.execute({ query: 'cap-long' }, fakeToolContext())
    expect((found.content[0] as { text: string }).text).toContain(`Skill cap-long — ${long}\n`)
  })

  it('keys the catalog on the capped text', async () => {
    const skill = {
      resourceId: `skill/user/user-agnes/${'d'.repeat(64)}`,
      name: 'cap-key',
      description: 'k'.repeat(400),
      revision: 'a'.repeat(64),
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'd'.repeat(64) },
      actual: 'ready' as const,
    }
    const { hooks } = install({
      skillResources: {
        list: () => [skill],
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const render = async () =>
      authorCatalog(await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext))
    const first = await render()
    expect(await render()).toBe(first)
    skill.description = `${'k'.repeat(299)}Z${'k'.repeat(100)}`
    expect(await render()).toBe(first)
    skill.description = `${'k'.repeat(9)}Z${'k'.repeat(390)}`
    expect(await render()).not.toBe(first)
  })

  it('logs one count-only warning when the catalog is shortened', async () => {
    const warn = vi.fn()
    const log = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }
    const skills = Array.from({ length: 100 }, (_, index) => ({
      resourceId: `skill/user/user-agnes/${String(index).padStart(64, 'b')}`,
      name: `warn-${index}`,
      description: '界'.repeat(400),
      revision: 'a'.repeat(64),
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: String(index).padStart(64, 'b') },
      actual: 'ready' as const,
    }))
    const { hooks } = install({
      skillResources: {
        list: () => skills,
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const context = { session: { key: 's' }, log } as unknown as HookContext
    await hooks.get('context')?.({}, context)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('skill catalog exceeded its budget', {
      ready: 100,
      listed: 100,
      descriptionBytes: expect.any(Number),
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('warn-')
    await hooks.get('context')?.({}, context)
    expect(warn).toHaveBeenCalledTimes(1)

    skills.splice(10)
    await hooks.get('context')?.({}, context)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('keeps the catalog stable when only a revision changes', async () => {
    const skill = {
      resourceId: `skill/workspace/workspace-agnes/${'a'.repeat(64)}`,
      name: 'review',
      description: 'Review changes',
      revision: 'b'.repeat(64),
      sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
      actual: 'ready' as const,
    }
    const { hooks } = install({
      skillResources: {
        list: () => [skill],
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const read = async () => {
      const injected = (await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext)) as {
        sections?: Array<{ text: string }>
      }
      return authorCatalog(injected)
    }
    const first = await read()
    expect(await read()).toBe(first)
    skill.revision = 'c'.repeat(64)
    expect(await read()).toBe(first)
    skill.description = 'Review the other changes'
    expect(await read()).not.toBe(first)
  })

  it('keeps each description intact up to its UTF-8 safe cap, or lists its name only', async () => {
    const { hooks } = install({
      skillResources: {
        list: () =>
          Array.from({ length: 100 }, (_, index) => ({
            resourceId: `skill/workspace/workspace-agnes/${String(index).padStart(64, 'e')}`,
            name: `wide-${index}`,
            description: '界'.repeat(400),
            revision: 'a'.repeat(64),
            sourceIdentity: {
              scope: 'workspace',
              rootKey: 'workspace-agnes',
              sourceId: String(index).padStart(64, 'e'),
            },
            actual: 'ready' as const,
          })),
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const injected = (await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext)) as {
      sections?: Array<{ text: string }>
    }
    const text = authorCatalog(injected)
    const descriptions = [...text.matchAll(/^wide-\d+\t(.*)$/gmu)].map((match) => match[1] ?? '')
    expect(descriptions.length).toBe(100)
    for (const description of descriptions) {
      expect(description === '-' || description === `${'界'.repeat(249)}…`).toBe(true)
      expect(description.length).toBeLessThanOrEqual(250)
      expect(() =>
        new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(description)),
      ).not.toThrow()
    }
  })

  it('lists a tail skill that the old 8 KiB catalog dropped', async () => {
    const lastId = `skill/user/user-agents/${'f'.repeat(64)}`
    const { hooks } = install({
      skillResources: {
        list: () => [
          ...Array.from({ length: 44 }, (_, index) => ({
            resourceId: `skill/user/user-agents/${String(index).padStart(64, 'a')}`,
            name: `skill-${String(index).padStart(2, '0')}`,
            description: 'd'.repeat(200),
            revision: 'b'.repeat(64),
            sourceIdentity: {
              scope: 'user' as const,
              rootKey: 'user-agents' as const,
              sourceId: 'a'.repeat(64),
            },
            actual: 'ready' as const,
          })),
          {
            resourceId: lastId,
            name: 'web-access',
            description: 'Fetch pages that need a browser. UNIQUE_TAIL_MARK',
            revision: 'c'.repeat(64),
            sourceIdentity: {
              scope: 'user' as const,
              rootKey: 'user-agents' as const,
              sourceId: 'f'.repeat(64),
            },
            actual: 'ready' as const,
          },
        ],
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const injected = (await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext)) as {
      sections?: Array<{ text: string }>
    }
    const text = authorCatalog(injected)
    expect(text).toContain('web-access\t')
    expect(text).not.toContain(lastId)
    expect(text).toContain('UNIQUE_TAIL_MARK')
    expect(text).not.toContain('C:\\')
    expect(text).not.toContain('/home/')
  })

  it('returns nothing when no Skill is ready', async () => {
    const { hooks } = install({
      skillResources: {
        list: () => [
          {
            resourceId: `skill/user/user-agnes/${'e'.repeat(64)}`,
            name: 'hidden',
            description: 'not injected',
            revision: 'f'.repeat(64),
            sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'e'.repeat(64) },
            actual: 'unavailable' as const,
          },
        ],
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const injected = await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext)
    expect(injected).toEqual({})
    expect(validateAgainst(ContextReturn, wireContext(injected)).ok).toBe(true)
    const applied = applyContextResults(
      [baseSection],
      [{ ext: 'agnes/skills', result: wireContext(injected) }],
    )
    expect(applied.sections).toEqual([baseSection])
  })

  it('rejects the historical author-shaped sections payload at the protocol boundary', () => {
    expect(validateAgainst(ContextReturn, historicalAuthorSections).ok).toBe(false)
    expect(() =>
      applyContextResults(
        [baseSection],
        [{ ext: 'agnes/skills', result: historicalAuthorSections as never }],
      ),
    ).toThrow('E_ENVELOPE')
  })

  it('keeps the base sentinel when only the protocol field names are repaired on a replacement section', () => {
    expect(validateAgainst(ContextReturn, fieldOnlyProtocolSections).ok).toBe(true)
    const applied = applyContextResults(
      [baseSection],
      [{ ext: 'agnes/skills', result: fieldOnlyProtocolSections }],
    )
    expect(applied.sections.map((section) => section.id)).toEqual(['persona', 'skills'])
    expect(applied.sections.some((section) => section.text.includes(BASE_SENTINEL))).toBe(true)
  })

  it('keeps the base sentinel when the live handler return is applied', async () => {
    const resourceId = `skill/workspace/workspace-agnes/${'a'.repeat(64)}`
    const { hooks } = install({
      skillResources: {
        list: () => [
          {
            resourceId,
            name: 'review',
            description: 'Review changes',
            revision: 'b'.repeat(64),
            sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'a'.repeat(64) },
            actual: 'ready' as const,
          },
        ],
        read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const injected = await hooks.get('context')?.({}, {
      session: { key: 's' },
    } as HookContext)
    const other = { additionalContext: 'OTHER_EXT_CONTEXT_SENTINEL_SKILL_S00' }
    const applied = applyContextResults(
      [baseSection],
      [
        { ext: 'agnes/tools-core', result: other },
        { ext: 'agnes/skills', result: wireContext(injected) },
      ],
    )
    expect(applied.sections.some((section) => section.text.includes(BASE_SENTINEL))).toBe(true)
    expect(applied.sections.find((section) => section.id === 'skills')?.text).toContain('review\t')
    expect(applied.sections.find((section) => section.id === 'skills')?.text).not.toContain(resourceId)
    expect(applied.sections.find((section) => section.id === 'skills')?.order).toBe(160)
    expect(applied.additionalContext).toContain(other.additionalContext)
    expect(applied.additionalContext).not.toContain('<available_skills>')
    expect(new TextEncoder().encode(applied.additionalContext).byteLength).toBeLessThanOrEqual(8192)
  })

  it('hides user-only and disabled skills from the model and still lists skills without flags', async () => {
    const visible = {
      resourceId: `skill/user/user-agnes/${'a'.repeat(64)}`,
      name: 'visible',
      description: 'Shown to the model',
      revision: 'b'.repeat(64),
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'a'.repeat(64) },
      actual: 'ready' as const,
    }
    const userOnly = {
      ...visible,
      resourceId: `skill/user/user-agnes/${'c'.repeat(64)}`,
      name: 'user-only',
      description: 'People invoke this',
    }
    const flags = {
      [visible.resourceId]: { modelInvocable: true, userInvocable: true, disabled: false },
      [userOnly.resourceId]: { modelInvocable: false, userInvocable: true, disabled: false },
    }
    const { tools, hooks } = install({
      skillResources: {
        list: () => [visible, userOnly],
        invocation: (resourceId: string) => flags[resourceId],
        read: () => ({ ok: true as const, content: 'visible body' }),
        readFile: () => ({ ok: true as const, content: 'file body', mime: 'text/plain' }),
        runInWorkspace,
      },
    } as unknown as Parameters<typeof skillsExtension>[0])
    const text = authorCatalog(await hooks.get('context')?.({}, { session: { key: 's' } } as HookContext))
    expect(text).toContain('visible\t')
    expect(text).not.toContain('user-only')
    const read = tools.find((tool) => tool.name === 'skill_read')
    const file = tools.find((tool) => tool.name === 'skill_read_file')
    const ctx = { session: { key: 's' }, artifacts: { put: vi.fn() } } as never
    const hidden = await read?.execute({ name: 'user-only' } as never, ctx)
    expect(hidden).toMatchObject({ isError: true, structured: { code: 'NOT_FOUND' } })
    const shown = await read?.execute({ name: 'visible' } as never, ctx)
    expect(shown?.content[0]).toMatchObject({ text: expect.stringContaining('visible body') })
    const hiddenFile = await file?.execute(
      {
        resourceId: userOnly.resourceId,
        expectedRevision: userOnly.revision,
        relativePath: 'guide.md',
      } as never,
      ctx,
    )
    expect(hiddenFile).toMatchObject({ isError: true, structured: { code: 'NOT_FOUND' } })
  })
})
