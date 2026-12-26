import { presetDefaults } from '@agnes/core-common/step/preset'
import { WorkspaceOpenRefusal } from '@agnes/core-effects/effects/fs-guard'
import {
  buildToolContext,
  type ChildHandle,
  type ChildrenFactory,
  fetchPorts,
} from '@agnes/core-effects/effects/tool-context'
import { dispatchTool } from '@agnes/core-effects/effects/tool-dispatch'
import { SeamRuntime } from '@agnes/core-effects/effects/wrap'
import type { PublicFetch } from '@agnes/extension-api'
import { describe, expect, it, vi } from 'vitest'
import { planPorts } from '../../src/execution/turn/plan.js'
import { fakeProvider } from '../helpers/fake-provider.js'
import { fakeSeams } from '../helpers/fake-seams.js'
import { actor, openSession } from '../helpers/open-session.js'

function setup(
  seams = fakeSeams(),
  publicFetch?: PublicFetch,
  over: {
    registerArtifact?: Parameters<typeof buildToolContext>[0]['registerArtifact']
    invoke?: Parameters<typeof buildToolContext>[0]['invoke']
    parentSignal?: AbortSignal
    netFetch?: Parameters<typeof buildToolContext>[0]['netFetch']
    boundResources?: ReadonlyMap<string, string>
    memory?: Parameters<typeof buildToolContext>[0]['memory']
    fsOps?: Partial<Parameters<typeof buildToolContext>[0]['fsOps']>
    workspaceRoot?: string
    remainingMs?: number
    defaultTimeoutMs?: number
    workspace?: Parameters<typeof buildToolContext>[0]['workspace']
    principal?: string
  } = {},
) {
  const created: unknown[] = []
  const run = vi.fn(async (input: string) => ({ text: `answer:${input}`, lastSeq: 1 }))
  const close = vi.fn(async () => undefined)
  const child: ChildHandle = {
    key: 'child-1',
    worktree: '/tmp/child-1',
    run,
    status: async () => ({ state: 'done', lastSeq: 1, text: 'done' }),
    close,
  }
  const children: ChildrenFactory = {
    create: async (opts) => {
      created.push(opts)
      return child
    },
  }
  const runtime = new SeamRuntime(seams, presetDefaults(), {
    clock: () => 0,
    onFailure: () => undefined,
  })
  const context = buildToolContext(
    {
      sessionKey: 'parent-1',
      lane: 'main',
      turn: 1,
      step: 1,
      depth: 0,
      generationDepth: 0,
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      cwd: '/workspace/parent',
      workspaceRoot: over.workspaceRoot ?? '/workspace/parent',
      runtime,
      preset: presetDefaults(),
      children,
      ...(over.boundResources ? { boundResources: over.boundResources } : {}),
      ...(over.memory ? { memory: over.memory } : {}),
      fsOps: {
        read: async () => new Uint8Array(),
        write: async () => undefined,
        list: async () => [],
        stat: async () => ({ kind: 'file', size: 0, mtimeMs: 0 }),
        ...over.fsOps,
      },
      netFetch: over.netFetch ?? (async () => new Response('')),
      ...(publicFetch ? { publicFetch } : {}),
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      invoke: over.invoke ?? (async () => ({ content: [] })),
      listTools: () => [],
      appendPlan: async () => 1,
      requestCompaction: () => undefined,
      progress: () => undefined,
      registerArtifact: over.registerArtifact ?? (async () => undefined),
      artifactJobEvent: async () => undefined,
      lease: { remainingMs: () => over.remainingMs ?? 1_000 },
      ...(over.workspace ? { workspace: over.workspace } : {}),
      ...(over.principal === undefined ? {} : { principal: over.principal }),
    },
    {
      toolUseId: 'tool-1',
      name: 'fixture',
      signal: over.parentSignal ?? new AbortController().signal,
      timeoutMs: 1_000,
      ...(over.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: over.defaultTimeoutMs }),
      outputMaxBytes: 32768,
    },
  )
  return { context, created, run, close }
}

describe('ToolContext session owner', () => {
  it('carries the Host-resolved principal and omits the key when it is unknown', () => {
    expect(setup(fakeSeams(), undefined, { principal: 'alice' }).context.session.principal).toBe('alice')
    expect('principal' in setup().context.session).toBe(false)
  })
})

describe('ToolContext subagent options', () => {
  it('always propagates parent cancellation to nested tools while allowing a child to narrow it', async () => {
    const signals: AbortSignal[] = []
    const parent = new AbortController()
    const child = new AbortController()
    const { context } = setup(fakeSeams(), undefined, {
      workspaceRoot: '/workspace/identity',
      parentSignal: parent.signal,
      invoke: async (_name, _args, opts) => {
        if (opts.signal) signals.push(opts.signal)
        return { content: [] }
      },
    })
    expect(context.cwd).toBe('/workspace/parent')
    expect(context.session.workspaceRoot).toBe('/workspace/identity')
    await context.tools.invoke('a', {})
    await context.tools.invoke('b', {}, { signal: child.signal })
    expect(signals).toHaveLength(2)
    parent.abort()
    expect(signals.every((signal) => signal.aborted)).toBe(true)
  })

  it('binds public fetching to this tool cancellation and lease budget', async () => {
    const fetch = vi.fn<PublicFetch>().mockResolvedValue({
      url: 'https://example.com',
      statusCode: 200,
      contentType: 'text/plain',
      body: { kind: 'text', content: 'ok' },
      truncation: { bytes: false, decoded: false },
    })
    const { context } = setup(fakeSeams(), fetch)
    await context.net.fetchPublic?.('https://example.com')
    expect(fetch).toHaveBeenCalledWith('https://example.com', { signal: context.signal, timeoutMs: 1000 })
    const tool = {
      name: 'web_fetch',
      source: { source: 'agnes/tools-web', trust: 'builtin' },
      packageIdentity: '@agnes/base',
    }
    for (const [definition, granted] of [
      [tool, true],
      [{ ...tool, packageIdentity: 'external' }, false],
      [{ ...tool, name: 'other' }, false],
    ] as const) {
      const port = fetchPorts(fetch, definition).publicFetch
      const bound = setup(fakeSeams(), port).context
      await bound.net.fetchPublic?.('https://example.com', { publicHttpsRedirects: true } as never)
      expect(fetch).toHaveBeenLastCalledWith('https://example.com', {
        signal: bound.signal,
        timeoutMs: 1000,
        publicHttpsRedirects: granted,
      })
    }
    expect(setup().context.net.fetchPublic).toBeUndefined()
  })
  it.each(['parent', 'caller', 'default'] as const)(
    'bounds raw fetch by the lease/default deadline and cancels its body on %s cancellation',
    async (source) => {
      const parent = new AbortController(),
        caller = new AbortController()
      let input: Parameters<Parameters<typeof buildToolContext>[0]['netFetch']>[1]
      let cancelled!: () => void
      const bodyCancelled = new Promise<void>((resolve) => {
        cancelled = resolve
      })
      const { context } = setup(fakeSeams(), undefined, {
        parentSignal: parent.signal,
        remainingMs: source === 'default' ? 1000 : 25,
        ...(source === 'default' ? { defaultTimeoutMs: 10 } : {}),
        netFetch: async (_url, init) => {
          input = init
          return new Response(
            new ReadableStream({
              cancel: () => {
                cancelled()
              },
            }),
          )
        },
      })
      await context.net.fetch('https://example.com', {
        ...(source === 'default' ? {} : { timeoutMs: 100_000 }),
        signal: caller.signal,
      })
      expect(input?.timeoutMs).toBe(source === 'default' ? 10 : 25)
      expect(input?.signal?.aborted).toBe(false)
      if (source !== 'caller') parent.abort()
      else caller.abort()
      expect(input?.signal?.aborted).toBe(true)
      await bodyCancelled
      expect(parent.signal.aborted).toBe(source !== 'caller')
      expect(caller.signal.aborted).toBe(source === 'caller')
    },
  )
  it('refuses raw fetching with an expired lease before opening the provider', async () => {
    let opened = false
    const { context } = setup(fakeSeams(), undefined, {
      remainingMs: 0,
      netFetch: async () => {
        opened = true
        return new Response('')
      },
    })
    await expect(context.net.fetch('https://example.com')).rejects.toThrow()
    expect(opened).toBe(false)
  })
  it('passes fork model to the child factory and retains one-shot cleanup', async () => {
    const { context, created, run, close } = setup()

    await expect(context.subagent.fork('question', { model: 'provider/model' })).resolves.toBe(
      'answer:question',
    )
    expect(created).toEqual([
      {
        parent: 'parent-1',
        cwd: '/workspace/parent',
        model: 'provider/model',
        input: 'question',
        parentEffectId: 'tool-1',
      },
    ])
    expect(run).toHaveBeenCalledWith('question')
    expect(close).toHaveBeenCalledOnce()
  })

  it('passes every spawn override exactly, including a zero budget', async () => {
    const { context, created, run, close } = setup()

    await expect(
      context.subagent.spawn('task', {
        model: 'provider/model',
        budget: 0,
        cwd: '/workspace/child',
        isolation: 'worktree',
      }),
    ).resolves.toEqual({ childKey: 'child-1', worktree: '/tmp/child-1' })
    expect(created).toEqual([
      {
        parent: 'parent-1',
        cwd: '/workspace/child',
        model: 'provider/model',
        budget: 0,
        isolation: 'worktree',
        input: 'task',
        parentEffectId: 'tool-1',
      },
    ])
    expect(run).toHaveBeenCalledWith('task')
    expect(close).not.toHaveBeenCalled()
  })

  it('defaults spawn cwd without manufacturing absent optional fields', async () => {
    const { context, created } = setup()

    await context.subagent.spawn('task')
    expect(created).toEqual([
      { parent: 'parent-1', cwd: '/workspace/parent', input: 'task', parentEffectId: 'tool-1' },
    ])
    expect(Object.keys(created[0] as object).sort()).toEqual(['cwd', 'input', 'parent', 'parentEffectId'])
  })

  it('collect wait timeout does not cancel the child', async () => {
    const cancel = vi.fn(async () => undefined)
    const close = vi.fn(async () => undefined)
    const child: ChildHandle = {
      key: 'child-1',
      run: async () => ({ text: '', lastSeq: 1 }),
      status: async () => ({ state: 'running', lastSeq: 1 }),
      close,
      cancel,
    }
    const children: ChildrenFactory = {
      create: async () => child,
      get: () => child,
      inspect: async () => ({ state: 'running', lastSeq: 1 }),
    }
    const runtime = new SeamRuntime(fakeSeams(), presetDefaults(), {
      clock: () => 0,
      onFailure: () => undefined,
    })
    const context = buildToolContext(
      {
        sessionKey: 'parent-1',
        lane: 'main',
        turn: 1,
        step: 1,
        depth: 0,
        generationDepth: 0,
        actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        cwd: '/workspace/parent',
        workspaceRoot: '/workspace/parent',
        runtime,
        preset: presetDefaults(),
        children,
        fsOps: {
          read: async () => new Uint8Array(),
          write: async () => undefined,
          list: async () => [],
          stat: async () => ({ kind: 'file', size: 0, mtimeMs: 0 }),
        },
        netFetch: async () => new Response(''),
        log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
        invoke: async () => ({ content: [] }),
        listTools: () => [],
        appendPlan: async () => 1,
        requestCompaction: () => undefined,
        progress: () => undefined,
        artifactJobEvent: async () => undefined,
        lease: { remainingMs: () => 5 },
      },
      {
        toolUseId: 'tool-1',
        name: 'fixture',
        signal: new AbortController().signal,
        timeoutMs: 1_000,
        outputMaxBytes: 32768,
      },
    )
    await expect(context.subagent.collect('child-1', { wait: true })).resolves.toMatchObject({
      childKey: 'child-1',
      status: 'running',
      waitTimedOut: true,
    })
    expect(cancel).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })

  it.each(['waiting_approval', 'disconnected', 'interrupted', 'paused'] as const)(
    'surfaces explicit local %s status immediately without 20ms wait spinning (#15)',
    async (explicitStatus) => {
      const runtime = new SeamRuntime(fakeSeams(), presetDefaults(), {
        clock: () => 0,
        onFailure: () => undefined,
      })
      const inspect = vi.fn(async () => ({
        state: 'running' as const,
        status: explicitStatus,
        executionState: explicitStatus,
        lastSeq: 4,
      }))
      const children: ChildrenFactory = {
        create: async () => {
          throw new Error('unused')
        },
        inspect,
      }
      const context = buildToolContext(
        {
          sessionKey: 'parent-1',
          lane: 'main',
          turn: 1,
          step: 1,
          depth: 0,
          generationDepth: 0,
          actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
          cwd: '/workspace/parent',
          workspaceRoot: '/workspace/parent',
          runtime,
          preset: presetDefaults(),
          children,
          fsOps: {
            read: async () => new Uint8Array(),
            write: async () => undefined,
            list: async () => [],
            stat: async () => ({ kind: 'file', size: 0, mtimeMs: 0 }),
          },
          netFetch: async () => new Response(''),
          log: {
            debug: () => undefined,
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
          },
          invoke: async () => ({ content: [] }),
          listTools: () => [],
          appendPlan: async () => 1,
          requestCompaction: () => undefined,
          progress: () => undefined,
          artifactJobEvent: async () => undefined,
          lease: { remainingMs: () => 500 },
        },
        {
          toolUseId: 'tool-explicit',
          name: 'subagent_collect',
          signal: new AbortController().signal,
          timeoutMs: 1_000,
          outputMaxBytes: 32768,
        },
      )
      const res = await context.subagent.collect('child-1', { wait: true })
      expect(res).toMatchObject({
        childKey: 'child-1',
        status: explicitStatus,
        executionState: explicitStatus,
      })
      expect(res.waitTimedOut).toBeUndefined()
      expect(inspect).toHaveBeenCalledTimes(1)
    },
  )
})

describe('ToolContext platform view and sandbox enforcement (spec 2026-09-15 §4 rows 1 and 9)', () => {
  it('copies the four platform facts from seams.platform and freezes them', () => {
    const { context } = setup()
    expect(context.platform.shell).toBe('posix')
    expect(context.platform.fs).toEqual({ caseSensitive: true, pathSep: '/' })
    expect(context.platform.terminal).toEqual({ color: false })
    expect(Object.isFrozen(context.platform)).toBe(true)
    expect(Object.isFrozen(context.platform.fs)).toBe(true)
    expect(Object.keys(context.platform.terminal)).toEqual(['color'])
  })

  it('probes capability through the seam at call time and returns a frozen copy', () => {
    const seen: string[] = []
    const { context } = setup(
      fakeSeams({
        platform: {
          capability: (id) => {
            seen.push(id)
            return { level: 'partial', scope: ['probe'], reason: 'fixture' }
          },
        },
      }),
    )
    const report = context.platform.capability('sandbox.l1')
    expect(seen).toEqual(['sandbox.l1'])
    expect(report).toEqual({ level: 'partial', scope: ['probe'], reason: 'fixture' })
    expect(Object.isFrozen(report)).toBe(true)
    expect(Object.isFrozen(report.scope)).toBe(true)
  })

  it('degrades capability() to unavailable/threw instead of throwing when the seam throws (fail-closed, C2)', () => {
    // The public contract (extension-api/src/common.ts) declares capability(id: string) total over
    // any string; the real host backends throw for any id outside their fixed CAPABILITY_IDS list.
    // A third-party author probing an id the host does not recognize must get a report back, not an
    // uncaught exception.
    const { context } = setup(
      fakeSeams({
        platform: {
          capability: () => {
            throw new Error('backend down')
          },
        },
      }),
    )
    expect(() => context.platform.capability('made-up-id')).not.toThrow()
    expect(context.platform.capability('made-up-id')).toEqual({
      level: 'unavailable',
      scope: [],
      reason: 'threw',
    })
  })

  it('fails sandbox closed without an invocation capability and exposes only the public sandbox window', async () => {
    const { context } = setup(
      fakeSeams({ sandbox: { enforcement: () => ({ level: 'partial', scope: ['file'] }) } }),
    )
    expect(context.sandbox.enforcement()).toEqual({ level: 'none', scope: [] })
    expect(Object.isFrozen(context.sandbox.enforcement())).toBe(true)
    expect(Object.keys(context.sandbox).sort()).toEqual(['confine', 'enforcement'])
    await expect(context.sandbox.confine(['echo'])).rejects.toThrow('E_WORKSPACE_CLOSED')
    await expect(context.exec(['echo'])).rejects.toThrow('E_WORKSPACE_CLOSED')
  })

  it('keeps the Windows boundary of the workspace sandbox, so a partial contract is not read as degraded', () => {
    const boundary = {
      contract: 'windows-write-restricted-v1',
      fileWrite: 'acl-partial',
      fileRead: 'unrestricted',
      network: 'unrestricted',
      processTree: 'job-object',
    } as const
    const sandbox = { enforcement: () => ({ level: 'partial' as const, scope: ['file' as const], boundary }) }
    const { context } = setup(fakeSeams(), undefined, {
      workspace: {
        sandbox,
        confine: async (argv: readonly string[]) => argv,
        checkpoint: {},
      } as unknown as Parameters<typeof buildToolContext>[0]['workspace'],
    })
    expect(context.sandbox.enforcement()).toEqual({ level: 'partial', scope: ['file'], boundary })
    expect(Object.isFrozen(context.sandbox.enforcement().boundary)).toBe(true)
  })

  it('degrades sandbox.enforcement() to none/[] instead of throwing when the seam throws (fail-closed regression, I4)', () => {
    // Regression coverage for Task 2's fix: tool-context.ts's enforcement() routes through
    // SeamRuntime.enforcement() specifically so a throwing sandbox backend cannot crash into tool
    // code. Reverting that call to the raw seam (d.runtime.seams.sandbox.enforcement()) makes this
    // test fail - see the execution record for the observed RED transcript.
    const { context } = setup(
      fakeSeams({
        sandbox: {
          enforcement: () => {
            throw new Error('backend down')
          },
        },
      }),
    )
    expect(() => context.sandbox.enforcement()).not.toThrow()
    expect(context.sandbox.enforcement()).toEqual({ level: 'none', scope: [] })
  })

  it('exposes exactly the contracted key set and no closed seam (spec §6.1)', () => {
    const { context } = setup()
    expect(Object.keys(context).sort()).toEqual([
      'actor',
      'artifacts',
      'authorize',
      'collapseRepeatedOutput',
      'cwd',
      'decisions',
      'exec',
      'fs',
      'lease',
      'log',
      'net',
      'outputMaxBytes',
      'plan',
      'platform',
      'progress',
      'projections',
      'requestCompaction',
      'sandbox',
      'session',
      'signal',
      'subagent',
      'timeoutMs',
      'tools',
    ])
  })
})

it('indexes a dynamic conditional create checkpoint under both spellings', async () => {
  const dynamic = setup(fakeSeams(), undefined, {
    fsOps: {
      resolveResource: async () => '/workspace/parent/new.txt',
      writeVersioned: async () => 'created',
    },
  })
  await dynamic.context.fs.writeVersioned!('new.txt', new Uint8Array(), null)
  await expect(
    dynamic.context.fs.writeVersioned!('/workspace/other', new Uint8Array(), null, 'new.txt'),
  ).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  expect(dynamic.context.fs.checkpointOf?.('/workspace/other')).toBeUndefined()
  const canonical = dynamic.context.fs.checkpointOf?.('/workspace/parent/new.txt')
  expect(canonical).toEqual(expect.any(String))
  expect(dynamic.context.fs.checkpointOf?.('new.txt')).toBe(canonical)
})

it('names the checkpoint taken before a write, per path', async () => {
  const ids = ['cp-a', 'cp-b', 'cp-c']
  const snapshots: string[][] = []
  const owners: unknown[] = []
  const { context } = setup(
    fakeSeams({
      checkpoint: {
        snapshot: async (_paths, _step, options) => {
          snapshots.push([..._paths])
          owners.push(options?.owner)
          return { id: ids.shift() ?? 'none' }
        },
      },
    }),
    undefined,
    {
      boundResources: new Map([['c.txt', '/workspace/parent/c.txt']]),
      fsOps: { writeVersioned: async () => 'version' },
    },
  )
  expect(context.fs.checkpointOf?.('a.txt')).toBeUndefined()
  await context.fs.write('a.txt', 'x')
  await context.fs.write('b.txt', 'y')
  expect(context.fs.checkpointOf?.('a.txt')).toBe('cp-a')
  expect(context.fs.checkpointOf?.('b.txt')).toBe('cp-b')
  await context.fs.writeVersioned!('c.txt', new Uint8Array(), null)
  expect(snapshots.at(-1)).toEqual(['/workspace/parent/c.txt'])
  expect(context.fs.checkpointOf?.('/workspace/parent/c.txt')).toBe('cp-c')
  expect(context.fs.checkpointOf?.('c.txt')).toBe('cp-c')
  expect(owners).toEqual(['parent-1', 'parent-1', 'parent-1'])
  await expect(
    context.fs.writeVersioned!('/workspace/other', new Uint8Array(), null, 'c.txt'),
  ).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  expect(snapshots).toHaveLength(3)
  // A memory provider written against the three-argument API can transparently delegate a create.
  const legacy = setup(fakeSeams(), undefined, {
    boundResources: new Map([['note', '/workspace/parent/note']]),
    fsOps: {
      writeVersioned: async (path, _data, _expected, lexical) => {
        expect({ path, lexical }).toEqual({ path: '/workspace/parent/note', lexical: 'note' })
        return 'version'
      },
    },
    memory: {
      session: {
        files: (fallback) => ({
          ...fallback,
          writeVersioned: (path, data, expected) => {
            expect(path).toBe('note')
            return fallback.writeVersioned!(path, data, expected)
          },
        }),
      },
      approve: async () => ({ status: 'approved' }),
    },
  })
  await legacy.context.fs.writeVersioned!('note', new Uint8Array(), null)
  for (const refuseAt of ['admission', 'mutation']) {
    const taken: string[][] = []
    const refuse = () => {
      throw WorkspaceOpenRefusal.denied(new Error('E_FS_DENIED: bound target changed'))
    }
    const { context } = setup(
      fakeSeams({
        checkpoint: {
          snapshot: async (paths) => {
            taken.push([...paths])
            return { id: 'check' }
          },
        },
      }),
      undefined,
      {
        boundResources: new Map([['note', '/workspace/parent/note']]),
        fsOps: {
          authorizeWrite: async (_name, createTarget) => {
            if (createTarget !== undefined && refuseAt === 'admission') refuse()
          },
          writeVersioned: async () => refuse(),
        },
      },
    )
    const observation = await dispatchTool({
      context,
      name: 'write',
      args: { path: 'note' },
      executionDomain: 'workspace',
      attempt: 1,
      invoke: async () => {
        await context.fs.writeVersioned!('note', new Uint8Array(), null)
        return { content: [] }
      },
    })
    expect(observation).toMatchObject({ phase: 'rejected_before_effect', error: { code: 'E_FS_DENIED' } })
    expect(taken).toEqual(refuseAt === 'admission' ? [] : [['/workspace/parent/note']])
  }
})

it.each<[string, string[], string | null]>([
  ['size limit', [], 'file exceeds checkpoint size limit'],
  ['binary', [], 'checkpoint does not support binary content'],
  ['legacy', [], 'checkpoint unavailable'],
  ['message only', [], 'checkpoint unavailable'],
  ['code getter', [], 'checkpoint unavailable'],
  ['reason getter', [], 'checkpoint unavailable'],
  ['write failure', ['note'], null],
  ['prior write', ['other'], null],
  ['custom memory', [], null],
])(
  'attests only a trusted checkpoint refusal before any overwrite effect: %s',
  async (scenario, expectedWrites, expectedReason) => {
    const failure = new Error('E_CHECKPOINT_UNRESTORABLE: private detail')
    const getter = vi.fn(() => 'size')
    if (scenario !== 'message only') {
      Object.assign(failure, { code: 'E_CHECKPOINT_UNRESTORABLE' })
      if (scenario !== 'legacy')
        Object.assign(failure, { checkpointReason: scenario === 'binary' ? 'binary' : 'size' })
    }
    if (scenario === 'code getter') Object.defineProperty(failure, 'code', { get: getter })
    if (scenario === 'reason getter') Object.defineProperty(failure, 'checkpointReason', { get: getter })
    const writes: string[] = []
    const seams = fakeSeams({
      checkpoint: {
        snapshot: async ([path]) => {
          if (path === 'note' && scenario !== 'write failure') throw failure
          return { id: 'check' }
        },
      },
    })
    const { context } = setup(seams, undefined, {
      fsOps: {
        write: async (path) => {
          writes.push(path)
        },
        writeVersioned: async (path) => {
          writes.push(path)
          throw failure
        },
      },
      memory:
        scenario === 'custom memory'
          ? {
              session: {
                files: (fallback) => ({
                  ...fallback,
                  writeVersioned: (path, data, expected) => {
                    if (!fallback.writeVersioned) throw new Error('Missing fallback writeVersioned')
                    return fallback.writeVersioned(path, data, expected)
                  },
                }),
              },
              approve: async () => ({ status: 'approved' }),
            }
          : undefined,
    })
    const observation = await dispatchTool({
      context,
      name: 'write',
      args: { path: 'note', content: 'new' },
      executionDomain: 'workspace',
      attempt: 1,
      invoke: async () => {
        if (scenario === 'prior write') await context.fs.write('other', 'first')
        if (!context.fs.writeVersioned) throw new Error('Missing context.fs.writeVersioned')
        await context.fs.writeVersioned('note', new TextEncoder().encode('new'), 'v1')
        return { content: [] }
      },
    })
    expect(writes).toEqual(expectedWrites)
    if (!expectedReason) {
      expect(observation.phase).toBe('may_have_sent')
      return
    }
    if (observation.phase !== 'rejected_before_effect')
      throw new Error(`Expected rejected_before_effect, got ${observation.phase}`)
    expect(getter).not.toHaveBeenCalled()
    expect(observation.error.code).toBe(
      scenario === 'message only' || scenario === 'code getter'
        ? 'E_SEAM_MISSING'
        : 'E_CHECKPOINT_UNRESTORABLE',
    )
    expect(observation.error.message).toBe(`File not written: ${expectedReason}.`)
  },
)

it('returns an artifact only after its session registration commits and refuses cancelled or failed registration', async () => {
  const rows: unknown[] = []
  const ref = { sha256: 'a'.repeat(64), size: 3, mime: 'text/plain' }
  const seams = fakeSeams({ artifacts: { put: async () => ref } })
  const { context } = setup(seams, undefined, {
    registerArtifact: async (artifact) => {
      rows.push(artifact)
    },
  })
  expect(await context.artifacts.put(new Uint8Array([1, 2, 3]), { mime: 'text/plain' })).toEqual(ref)
  expect(rows).toEqual([ref])
  const failed = setup(seams, undefined, {
    registerArtifact: async () => {
      throw new Error('ledger unavailable')
    },
  })
  await expect(failed.context.artifacts.put(new Uint8Array([1, 2, 3]))).rejects.toThrow('ledger unavailable')
  const cancelled = new AbortController()
  const delayed = setup(
    fakeSeams({
      artifacts: {
        put: async () => {
          cancelled.abort()
          return ref
        },
      },
    }),
    undefined,
    {
      parentSignal: cancelled.signal,
      registerArtifact: async (value) => {
        rows.push(value)
      },
    },
  )
  await expect(delayed.context.artifacts.put(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  expect(rows).toEqual([ref])
})

it('reads legacy plans and orders replacements and revocations using durable revisions', async () => {
  const { session } = await openSession({ provider: fakeProvider([]) })
  await session.enqueue('next-turn', { content: [{ type: 'text', text: 'plan' }], actor })
  await session.acceptInput()
  const p = planPorts(session)
  const initial = [{ id: 'x', text: 'Draft report', status: 'doing' as const }]
  const first = await p.appendPlan(initial)
  const change = { goal: 'Released modules', reason: 'Scope narrowed' }
  const next = await p.appendPlan(initial, change)
  expect(await p.appendPlan(initial, change)).toBe(next)
  expect((await p.planHistory!(true)).at(-1)).toMatchObject({ items: initial, goal: 'Released modules' })
  const last = await p.appendPlan([], { revoked: true, reason: 'Report withdrawn' })
  expect(await planPorts(session).planHistory!()).toEqual([
    { version: first, goal: 'Draft report', status: 'replaced' },
    { version: next, goal: 'Released modules', reason: 'Scope narrowed', status: 'replaced' },
    { version: last, goal: 'Released modules', reason: 'Report withdrawn', status: 'revoked' },
  ])
})
