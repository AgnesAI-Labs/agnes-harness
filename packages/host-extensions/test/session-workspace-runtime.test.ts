import type { FsOps, FsPolicy } from '@agnes/core'
import { WorkspaceBindingAuthority } from '@agnes/host-common/workspace-authority'
import { SandboxReadinessManager } from '@agnes/host-infrastructure/sandbox-readiness-manager'
import {
  createSessionWorkspaceRuntime,
  SessionWorkspaceRuntimeTable,
} from '@agnes/host-infrastructure/session-workspace-runtime'
import type { SkillRuntimeInput } from '@agnes/resource-control-runtime'
import { describe, expect, it } from 'vitest'
import { bindSkillRuntimeToWorkspace, createSkillPromptPreloader } from '../src/resources/skill-preload.js'

const fs: FsOps = {
  read: async () => new Uint8Array(),
  write: async () => undefined,
  list: async () => [],
  stat: async () => ({ kind: 'file', size: 0, mtimeMs: 0 }),
}
const policy = (root = '/work'): FsPolicy => ({
  workspaceRoot: root,
  rules: [{ effect: 'allow', path: root, source: 'workspace', hard: false }],
  networkAllow: [],
  digest: 'a'.repeat(64),
})
const binding = (sessionKey: string) =>
  new WorkspaceBindingAuthority().accept(
    {
      version: 1,
      sessionKey,
      workspaceId: 'b'.repeat(64),
      revision: 1,
      canonicalRoot: '/work',
    },
    sessionKey,
  )

async function runtime(
  sessionKey: string,
  events: string[] = [],
  options: Readonly<{
    fs?: FsOps
    confine?: (request: Readonly<{ argv: readonly string[]; cwd: string }>) => Promise<readonly string[]>
    hooks?: unknown
    services?: unknown
    seam?: import('@agnes/core').SandboxSeam
    closeSandbox?: () => Promise<void> | void
  }> = {},
) {
  let digest: string | null = null
  const readiness = new SandboxReadinessManager(async () => ({
    confine: options.confine ?? (({ argv }) => argv),
    close: () => {
      events.push('backend')
    },
  }))
  const value = await createSessionWorkspaceRuntime({
    binding: binding(sessionKey),
    openWorkspace: async () => ({
      kind: 'local',
      root: '/work',
      close: () => {
        events.push('workspace')
      },
    }),
    openFence: async () => ({
      root: '/work',
      fs: options.fs ?? fs,
      bind: (next) => {
        digest = next.digest
      },
      policyDigest: () => digest,
      close: () => {
        events.push('fence')
      },
    }),
    compilePolicy: async () => ({
      policy: policy(),
      staticConfig: {
        level: 'L1',
        required: true,
        onUnavailable: 'deny',
        extraPaths: [],
        denyPaths: [],
        networkAllow: [],
      },
      staticConfigHash: 'c'.repeat(64),
      semantics: { flavor: 'posix', caseSensitive: true },
      backendOptions: { cwd: '/work', allowPaths: ['/work'], denyPaths: [], networkAllow: [] },
    }),
    bindReadiness: () =>
      readiness.bind({
        backendId: 'test',
        canonicalRoot: '/work',
        staticConfigHash: 'c'.repeat(64),
        caseSensitive: true,
      }),
    ...(options.seam ? { fitSandbox: async () => options.seam! } : {}),
    ...(options.closeSandbox ? { closeSandbox: options.closeSandbox } : {}),
    openHooks: async () => {
      events.push('hooks-open')
      return options.hooks ?? 'hooks'
    },
    closeHooks: () => {
      events.push('hooks')
    },
    openServices: async () => {
      events.push('services-open')
      return options.services ?? 'services'
    },
    closeServices: () => {
      events.push('services')
    },
  })
  return { value, readiness }
}

describe('createSessionWorkspaceRuntime', () => {
  it('constructs in the fixed order and closes session resources in reverse order', async () => {
    const events: string[] = []
    const built = await runtime('session-a', events)
    const table = new SessionWorkspaceRuntimeTable()
    let suppliedPort: ReturnType<typeof table.invocation> | undefined
    const opened = await table.open(built.value.binding, async (invocation) => {
      suppliedPort = invocation
      return built.value
    })
    expect(opened.invocation).toBe(suppliedPort)
    expect(opened.invocation).toBe(table.invocation('session-a'))
    expect(events).toEqual(['hooks-open', 'services-open'])
    await table.close('session-a')
    expect(events).toEqual(['hooks-open', 'services-open', 'services', 'hooks', 'fence', 'workspace'])
    await built.readiness.revoke()
    expect(events).toContain('backend')
  })

  it('rolls back already-created resources when a later stage fails', async () => {
    const events: string[] = []
    let digest: string | null = null
    const manager = new SandboxReadinessManager(async () => ({ confine: ({ argv }) => argv }))
    await expect(
      createSessionWorkspaceRuntime({
        binding: binding('session-a'),
        openWorkspace: async () => ({
          kind: 'local',
          root: '/work',
          close: () => {
            events.push('workspace')
          },
        }),
        openFence: async () => ({
          root: '/work',
          fs,
          bind: (next) => {
            digest = next.digest
          },
          policyDigest: () => digest,
          close: () => {
            events.push('fence')
          },
        }),
        compilePolicy: async () => ({
          policy: policy(),
          staticConfig: {
            level: 'L0',
            required: false,
            onUnavailable: 'deny',
            extraPaths: [],
            denyPaths: [],
            networkAllow: [],
          },
          staticConfigHash: 'c'.repeat(64),
          semantics: { flavor: 'posix', caseSensitive: true },
          backendOptions: { cwd: '/work', allowPaths: ['/work'], denyPaths: [], networkAllow: [] },
        }),
        bindReadiness: () =>
          manager.bind({
            backendId: 'test',
            canonicalRoot: '/work',
            staticConfigHash: 'c'.repeat(64),
            caseSensitive: true,
          }),
        openHooks: async () => {
          throw new Error('hooks failed')
        },
      }),
    ).rejects.toThrow('hooks failed')
    expect(events).toEqual(['fence', 'workspace'])
    await manager.revoke()
  })
})

describe('workspace resource consumers', () => {
  it('keeps an in-flight Skill call on A leased while B continues independently', async () => {
    const eventsA: string[] = []
    const eventsB: string[] = []
    const builtA = await runtime('session-a', eventsA)
    const builtB = await runtime('session-b', eventsB)
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(builtA.value.binding, async () => builtA.value)
    await table.open(builtB.value.binding, async () => builtB.value)
    const resources: SkillRuntimeInput = {
      list: () => [
        {
          kind: 'skill',
          resourceId: 'skill:review',
          name: 'review',
          description: 'review',
          revision: 'a'.repeat(64),
          sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'source' },
          priority: 1,
          resolution: { winner: true, shadowed: [] },
          trust: 'trusted',
          desired: 'enabled',
          actual: 'ready',
          stale: false,
        },
      ],
      read: (_id, session) => ({ ok: true, content: `loaded:${session.sessionKey}` }),
      readFile: () => ({ ok: false, code: 'NOT_FOUND' }),
    }
    const resolve = (key: string) => table.invocation(key)
    const bound = bindSkillRuntimeToWorkspace(resources, resolve)
    const preload = createSkillPromptPreloader(resources, resolve)
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolveStarted) => {
      entered = resolveStarted
    })
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld
    })
    const activeA = bound.runInWorkspace('session-a', async () => {
      entered()
      await held
      return 'done'
    })
    await started
    const closeA = table.close('session-a')
    expect(() => bound.runInWorkspace('session-a', async () => undefined)).toThrow('E_WORKSPACE_REQUIRED')
    await expect(
      preload({ sessionKey: 'session-b', prompt: 'Use the review Skill.' }),
    ).resolves.toMatchObject({
      note: expect.stringContaining('loaded:session-b'),
    })
    expect(eventsA).not.toContain('workspace')
    expect(eventsB).not.toContain('workspace')
    release()
    await expect(activeA).resolves.toBe('done')
    await closeA
    expect(eventsA.filter((event) => event === 'workspace')).toHaveLength(1)
    expect(eventsB).not.toContain('workspace')
    await table.close('session-b')
    await Promise.all([builtA.readiness.revoke(), builtB.readiness.revoke()])
  })
})

describe('SessionWorkspaceRuntimeTable', () => {
  it('acquires exactly one lease before scheduling the invocation callback', async () => {
    const events: string[] = []
    const built = await runtime('session-a', events)
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(built.value.binding, async () => built.value)
    const internal = table as unknown as {
      acquire(sessionKey: string): { runtime: unknown; release(): void }
    }
    const originalAcquire = internal.acquire.bind(table)
    let acquisitions = 0
    internal.acquire = (sessionKey) => {
      acquisitions++
      return originalAcquire(sessionKey)
    }
    let callbackStarted = false
    let releaseCallback!: () => void
    const callbackHeld = new Promise<void>((resolve) => {
      releaseCallback = resolve
    })

    const running = table.invocation('session-a').run(async () => {
      callbackStarted = true
      await callbackHeld
    })

    expect(acquisitions).toBe(1)
    expect(callbackStarted).toBe(false)
    const closing = table.close('session-a')
    await Promise.resolve()
    expect(callbackStarted).toBe(true)
    expect(events).not.toContain('workspace')
    releaseCallback()
    await running
    await closing
    expect(acquisitions).toBe(1)
    expect(events.filter((event) => event === 'workspace')).toHaveLength(1)
    await built.readiness.revoke()
  })

  it('waits for unawaited descendants and revokes every leaked capability after callback return', async () => {
    const starts: string[] = []
    let releaseDescendants!: () => void
    const descendantsHeld = new Promise<void>((resolve) => {
      releaseDescendants = resolve
    })
    const invocationFs: FsOps = {
      ...fs,
      read: async () => {
        starts.push('fs')
        await descendantsHeld
        return new Uint8Array([1])
      },
    }
    const built = await runtime('session-a', [], {
      fs: invocationFs,
      confine: async ({ argv }) => {
        starts.push('confine')
        await descendantsHeld
        return argv
      },
      hooks: {
        async snapshot() {
          starts.push('hook')
          await descendantsHeld
          return Object.freeze({
            workspaceDigest: 'a'.repeat(64),
            policyRevision: 'revision-1',
            hooks: [],
          })
        },
      },
      services: {
        approval: {
          async ask() {
            starts.push('approval')
            await descendantsHeld
            return 'rejected' as const
          },
        },
        checkpoint: {
          async snapshot() {
            return { id: 'checkpoint' }
          },
          async rewind() {},
          async list() {
            starts.push('checkpoint')
            await descendantsHeld
            return []
          },
        },
      },
    })
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(built.value.binding, async () => built.value)
    let leakedView: Parameters<Parameters<ReturnType<typeof table.invocation>['run']>[0]>[0] | undefined
    const lateCalls: Array<() => Promise<unknown>> = []
    const descendants: Promise<unknown>[] = []

    const running = table.invocation('session-a').run(async (view) => {
      leakedView = view
      const leakedFs = view.fs()
      const leakedSandbox = await view.ready()
      const leakedApproval = view.approvalContext()
      const leakedCheckpoint = view.checkpointContext()
      lateCalls.push(
        () => leakedFs.read('late'),
        () => leakedSandbox.confine(['late']),
        () => view.hookSnapshot(),
        () => leakedApproval.ask({} as never),
        () => leakedCheckpoint.list(),
      )
      descendants.push(
        leakedFs.read('file'),
        leakedSandbox.confine(['tool']),
        view.hookSnapshot(),
        leakedApproval.ask({} as never),
        leakedCheckpoint.list(),
      )
    })
    let settled = false
    void running.then(() => {
      settled = true
    })
    for (let index = 0; index < 10 && starts.length < 5; index++) await Promise.resolve()

    expect(starts).toEqual(['fs', 'confine', 'hook', 'approval', 'checkpoint'])
    expect(settled).toBe(false)
    releaseDescendants()
    const outcomes = await Promise.allSettled(descendants)
    expect(outcomes.map(({ status }) => status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'rejected',
      'fulfilled',
    ])
    expect(outcomes[3]).toMatchObject({ reason: { code: 'E_WORKSPACE_CLOSED' } })
    await running

    expect(() => leakedView?.fs()).toThrow('E_WORKSPACE_CLOSED')
    expect(lateCalls).toHaveLength(5)
    for (const call of lateCalls) await expect(call()).rejects.toThrow('E_WORKSPACE_CLOSED')
    await table.close('session-a')
    await built.readiness.revoke()
  })

  it('removes a closing session immediately and waits for its invocation lease', async () => {
    const events: string[] = []
    const built = await runtime('session-a', events)
    const table = new SessionWorkspaceRuntimeTable()
    expect(table.isIdle).toBe(true)
    await table.open(built.value.binding, async () => built.value)
    expect(table.isIdle).toBe(false)
    let releaseInvocation!: () => void
    const held = new Promise<void>((resolve) => {
      releaseInvocation = resolve
    })
    const port = table.invocation('session-a')
    const invocation = port.run(async () => held)
    const closing = table.close('session-a')
    expect(table.peek('session-a')).toEqual({
      root: '/work',
      policyDigest: 'a'.repeat(64),
      state: 'closing',
    })
    expect(() => port.run(async () => undefined)).toThrow('E_WORKSPACE_CLOSED')
    let settled = false
    void closing.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(table.isIdle).toBe(false)
    releaseInvocation()
    await invocation
    await closing
    expect(table.isIdle).toBe(true)
    expect(table.close('session-a')).toBe(closing)
    expect(events).toContain('workspace')
    await built.readiness.revoke()
  })

  it('does not publish a same-key reopen until the previous invocation lease drains', async () => {
    const oldEvents: string[] = []
    const nextEvents: string[] = []
    const oldRuntime = await runtime('session-a', oldEvents)
    const nextRuntime = await runtime('session-a', nextEvents)
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(oldRuntime.value.binding, async () => oldRuntime.value)
    let releaseInvocation!: () => void
    const held = new Promise<void>((resolve) => {
      releaseInvocation = resolve
    })
    const oldPort = table.invocation('session-a')
    const invocation = oldPort.run(async () => held)
    const closing = table.close('session-a')
    let created = false
    const reopening = table.open(nextRuntime.value.binding, async () => {
      created = true
      return nextRuntime.value
    })
    await Promise.resolve()
    expect(created).toBe(false)
    expect(table.peek('session-a')).toMatchObject({ state: 'closing' })
    releaseInvocation()
    await invocation
    await closing
    await expect(reopening).resolves.toMatchObject({
      binding: nextRuntime.value.binding,
      invocation: table.invocation('session-a'),
    })
    expect(() => oldPort.run(async () => undefined)).toThrow('E_WORKSPACE_CLOSED')
    expect(created).toBe(true)
    await table.close('session-a')
    await Promise.all([oldRuntime.readiness.revoke(), nextRuntime.readiness.revoke()])
  })

  it('lets close take ownership of an opening key without publishing or reviving it', async () => {
    const events: string[] = []
    const built = await runtime('session-a', events)
    const table = new SessionWorkspaceRuntimeTable()
    let createEntered!: () => void
    let finishCreate!: () => void
    const createStarted = new Promise<void>((resolve) => {
      createEntered = resolve
    })
    const createHeld = new Promise<void>((resolve) => {
      finishCreate = resolve
    })
    const opening = table.open(built.value.binding, async () => {
      createEntered()
      await createHeld
      return built.value
    })
    void opening.catch(() => undefined)
    await createStarted

    const firstClose = table.close('session-a')
    expect(table.close('session-a')).toBe(firstClose)
    let closeSettled = false
    void firstClose.then(() => {
      closeSettled = true
    })
    await Promise.resolve()
    expect(closeSettled).toBe(false)
    expect(table.peek('session-a')).toBeUndefined()

    finishCreate()
    await expect(opening).rejects.toThrow('E_WORKSPACE_CLOSED')
    await firstClose
    expect(table.peek('session-a')).toBeUndefined()
    expect(events).toEqual(['hooks-open', 'services-open', 'services', 'hooks', 'fence', 'workspace'])
    expect(() => table.invocation('session-a').run(async () => undefined)).toThrow('E_WORKSPACE_REQUIRED')

    const reopened = await runtime('session-a')
    await expect(table.open(reopened.value.binding, async () => reopened.value)).resolves.toBeDefined()
    await table.close('session-a')
    await Promise.all([built.readiness.revoke(), reopened.readiness.revoke()])
  })

  it('shares one owner with a committed child and closes it exactly once in either order', async () => {
    const events: string[] = []
    const built = await runtime('parent', events)
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(built.value.binding, async () => built.value)
    const unbound = table.invocation('child')
    const child = await table.reserve('parent', 'child')
    expect(table.retirementStatus('missing')).toBeUndefined()
    expect(table.retirementStatus('parent')).toBe('idle')
    expect(table.retirementStatus('child')).not.toBe('idle')
    expect(child.invocation).toBe(table.invocation('child'))
    expect(child.invocation).not.toBe(unbound)
    expect(() => unbound.run(async () => undefined)).toThrow('E_WORKSPACE_CLOSED')
    expect(child.commit()).toBe(true)
    expect(table.retirementStatus('child')).toBe('idle')
    expect(child.invocation).toBe(table.invocation('child'))
    expect(child.commit()).toBe(false)
    await table.close('parent')
    expect(events).not.toContain('workspace')
    const firstClose = child.close()
    expect(table.retirementStatus('child')).not.toBe('idle')
    expect(child.close()).toBe(firstClose)
    await firstClose
    expect(events.filter((event) => event === 'workspace')).toHaveLength(1)
    await built.readiness.revoke()
  })

  it('never revives a pending child that loses close/commit', async () => {
    const built = await runtime('parent')
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(built.value.binding, async () => built.value)
    const child = await table.reserve('parent', 'child')
    const closing = child.close()
    expect(child.commit()).toBe(false)
    await closing
    expect(table.peek('child')).toBeUndefined()
    await table.close('parent')
    await built.readiness.revoke()
  })

  it('does not consume an owner ref when an invalid child key is rejected', async () => {
    const events: string[] = []
    const parent = await runtime('parent', events)
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(parent.value.binding, async () => parent.value)

    await expect(table.reserve('parent', 'invalid\0child')).rejects.toThrow('E_WORKSPACE_UNTRUSTED')
    await table.closeAll()
    expect(events.filter((event) => event === 'workspace')).toHaveLength(1)
    expect(table.peek('parent')).toBeUndefined()
    await parent.readiness.revoke()
  })

  it('rejects reserve and commit while the same child key is closing', async () => {
    const parent = await runtime('parent')
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(parent.value.binding, async () => parent.value)
    const pending = await table.reserve('parent', 'child')
    await expect(table.reserve('parent', 'child')).rejects.toThrow('E_WORKSPACE_UNTRUSTED')

    let releaseInvocation!: () => void
    const held = new Promise<void>((resolve) => {
      releaseInvocation = resolve
    })
    const invocation = pending.invocation.run(async () => held)
    const closing = table.close('child')
    expect(pending.commit()).toBe(false)
    await expect(table.reserve('parent', 'child')).rejects.toThrow('E_WORKSPACE_UNTRUSTED')

    releaseInvocation()
    await invocation
    await closing
    await pending.close()
    await table.close('parent')
    await parent.readiness.revoke()
  })

  it('rejects a pending child commit after its parent starts closing', async () => {
    const events: string[] = []
    const parent = await runtime('parent', events)
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(parent.value.binding, async () => parent.value)
    const pending = await table.reserve('parent', 'child')

    await table.close('parent')
    expect(pending.commit()).toBe(false)
    expect(table.peek('child')).toBeUndefined()
    await pending.close()
    expect(events.filter((event) => event === 'workspace')).toHaveLength(1)
    await parent.readiness.revoke()
  })

  it('beginClose rejects open/reserve/acquire and closeAll drains pending tokens', async () => {
    const built = await runtime('parent')
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(built.value.binding, async () => built.value)
    const pending = await table.reserve('parent', 'child')
    table.beginClose()
    expect(() => table.invocation('parent').run(async () => undefined)).toThrow('E_WORKSPACE_CLOSED')
    await expect(table.reserve('parent', 'another')).rejects.toThrow('E_WORKSPACE_CLOSED')
    await expect(table.open(binding('late'), async () => built.value)).rejects.toThrow('E_WORKSPACE_CLOSED')
    await table.finishCloseAll()
    expect(pending.commit()).toBe(false)
    await built.readiness.revoke()
  })

  it('two-phase shutdown drains pending children, committed sessions, and an in-flight invocation', async () => {
    const events: string[] = []
    const built = await runtime('parent', events)
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(built.value.binding, async () => built.value)
    const committed = await table.reserve('parent', 'child')
    expect(committed.commit()).toBe(true)
    const pending = await table.reserve('parent', 'pending-child')
    let releaseInvocation!: () => void
    const held = new Promise<void>((resolve) => {
      releaseInvocation = resolve
    })
    const childPort = table.invocation('child')
    const invocation = childPort.run(async () => held)

    table.beginClose()
    const closing = table.finishCloseAll()
    let settled = false
    void closing.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(() => childPort.run(async () => undefined)).toThrow('E_WORKSPACE_CLOSED')
    expect(pending.commit()).toBe(false)

    releaseInvocation()
    await invocation
    await closing
    expect(events.filter((event) => event === 'workspace')).toHaveLength(1)
    expect(table.peek('parent')).toBeUndefined()
    expect(table.peek('child')).toBeUndefined()
    expect(table.peek('pending-child')).toBeUndefined()
    await built.readiness.revoke()
  })
})

describe('sandbox resources of a runtime', () => {
  it('are released only when the runtime owner is really released, after hooks and services', async () => {
    const events: string[] = []
    const built = await runtime('owner', events, { closeSandbox: () => void events.push('sandbox') })
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(built.value.binding, async () => built.value)
    // A finished call (a reply completing) returns its invocation lease and keeps the runtime.
    await table.invocation('owner').run(async () => undefined)
    // A child sharing the runtime closes without touching the owner's sandbox resources.
    const child = await table.reserve('owner', 'owner-child')
    expect(child.commit()).toBe(true)
    await child.close()
    expect(events).not.toContain('sandbox')
    await table.close('owner')
    expect(events).toEqual([
      'hooks-open',
      'services-open',
      'services',
      'hooks',
      'sandbox',
      'fence',
      'workspace',
    ])
    await built.readiness.revoke()
  })

  it('reports the actual enforcement with its Windows boundary, per session', async () => {
    const boundary = {
      contract: 'windows-write-restricted-v1',
      fileWrite: 'acl-partial',
      fileRead: 'unrestricted',
      network: 'unrestricted',
      processTree: 'job-object',
    } as const
    const seam = (enforcement: import('@agnes/core').Enforcement): import('@agnes/core').SandboxSeam => ({
      enforcement: () => enforcement,
      forWorkspace: async () => {
        throw new Error('not used')
      },
      confine: async (argv) => argv,
      exec: async () => ({ code: 0, stdout: '', stderr: '', truncated: false }),
      fsPolicy: () => policy(),
    })
    const acl = await runtime('acl', [], { seam: seam({ level: 'partial', scope: ['file'], boundary }) })
    const open = await runtime('open', [], { seam: seam({ level: 'none', scope: [] }) })
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(acl.value.binding, async () => acl.value)
    await table.open(open.value.binding, async () => open.value)
    expect(table.securityStatus('acl')?.enforcement).toEqual({ level: 'partial', scope: ['file'], boundary })
    expect(table.securityStatus('open')?.enforcement).toEqual({ level: 'none', scope: [] })
    await table.closeAll()
    await Promise.all([acl.readiness.revoke(), open.readiness.revoke()])
  })

  it('keeps another session resources when one session is released', async () => {
    const events: string[] = []
    const a = await runtime('session-a', [], { closeSandbox: () => void events.push('a') })
    const b = await runtime('session-b', [], { closeSandbox: () => void events.push('b') })
    const table = new SessionWorkspaceRuntimeTable()
    await table.open(a.value.binding, async () => a.value)
    await table.open(b.value.binding, async () => b.value)
    await table.close('session-a')
    expect(events).toEqual(['a'])
    await table.invocation('session-b').run(async () => undefined)
    await table.closeAll()
    expect(events).toEqual(['a', 'b'])
    await Promise.all([a.readiness.revoke(), b.readiness.revoke()])
  })

  it('are released when a later construction step fails', async () => {
    const events: string[] = []
    const manager = new SandboxReadinessManager(async () => ({ confine: ({ argv }) => argv }))
    let digest: string | null = null
    await expect(
      createSessionWorkspaceRuntime({
        binding: binding('session-a'),
        openWorkspace: async () => ({
          kind: 'local',
          root: '/work',
          close: () => void events.push('workspace'),
        }),
        openFence: async () => ({
          root: '/work',
          fs,
          bind: (next) => {
            digest = next.digest
          },
          policyDigest: () => digest,
          close: () => void events.push('fence'),
        }),
        compilePolicy: async () => ({
          policy: policy(),
          staticConfig: {
            level: 'L0',
            required: false,
            onUnavailable: 'deny',
            extraPaths: [],
            denyPaths: [],
            networkAllow: [],
          },
          staticConfigHash: 'c'.repeat(64),
          semantics: { flavor: 'posix', caseSensitive: true },
          backendOptions: { cwd: '/work', allowPaths: ['/work'], denyPaths: [], networkAllow: [] },
        }),
        bindReadiness: () =>
          manager.bind({
            backendId: 'test',
            canonicalRoot: '/work',
            staticConfigHash: 'c'.repeat(64),
            caseSensitive: true,
          }),
        closeSandbox: () => void events.push('sandbox'),
        openHooks: async () => {
          throw new Error('hooks failed')
        },
      }),
    ).rejects.toThrow('hooks failed')
    expect(events).toEqual(['sandbox', 'fence', 'workspace'])
    await manager.revoke()
  })
})

it('keeps session process activity across invocation return, including cleanup failure and owner isolation', async () => {
  let finish!: (value: import('@agnes/extension-api').ProcessExit) => void
  let opened!: (value: import('@agnes/extension-api').SandboxProcess) => void
  const opening = new Promise<import('@agnes/extension-api').SandboxProcess>((resolve) => {
    opened = resolve
  })
  let cleanupFails = true
  const built = await runtime('process-owner', [], {
    seam: {
      enforcement: () => ({ level: 'none', scope: [] }),
      forWorkspace: async () => {
        throw new Error('not used')
      },
      confine: async (argv) => argv,
      exec: async () => ({ code: 0, stdout: '', stderr: '', truncated: false }),
      fsPolicy: () => policy(),
      openProcess: () => opening,
    },
  })
  const other = await runtime('other-owner')
  const table = new SessionWorkspaceRuntimeTable()
  const owner = await table.open(built.value.binding, async () => built.value)
  const foreign = await table.open(other.value.binding, async () => other.value)
  const reserved = await table.reserve('process-owner', 'process-child')
  expect(reserved.commit()).toBe(true)
  const launch = table
    .invocation('process-owner')
    .run((view) => view.hookSandbox().openProcess!({ argv: ['shell'], cwd: '/work' }))
  await Promise.resolve()
  expect(owner.hasActiveProcesses?.()).toBe(true)
  expect(foreign.hasActiveProcesses?.()).toBe(false)
  expect(table.retirementStatus('process-owner')).toBe('busy')
  expect(table.retirementStatus('process-child')).toBe('idle')
  opened({
    enforcement: { level: 'none', scope: [] },
    exited: new Promise((resolve) => {
      finish = resolve
    }),
    onOutput: () => () => {},
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => {
      if (cleanupFails) throw new Error('cleanup failed')
    },
  })
  const process = await launch
  expect(owner.hasActiveProcesses?.()).toBe(true)
  finish({ code: 0, error: new Error('cleanup failed') })
  await Promise.resolve()
  expect(owner.hasActiveProcesses?.()).toBe(true)
  await expect(process.close()).rejects.toThrow('cleanup failed')
  cleanupFails = false
  await process.close()
  await process.close()
  expect(owner.hasActiveProcesses?.()).toBe(false)
  const childProcess = await reserved.invocation.run(async (view) => {
    const sandbox = view.hookSandbox()
    if (!sandbox.openProcess) throw new Error('process opening is unavailable')
    return sandbox.openProcess({ argv: ['shell'], cwd: '/work' })
  })
  expect(table.retirementStatus('process-child')).toBe('busy')
  expect(table.retirementStatus('process-owner')).toBe('idle')
  await childProcess.close()
  expect(table.retirementStatus('process-child')).toBe('idle')
  await table.closeAll()
  await built.readiness.revoke()
  await other.readiness.revoke()
})

it('passes a process release through, so a kept job outlives the session instead of being stopped', async () => {
  let released = 0
  const built = await runtime('release-owner', [], {
    seam: {
      enforcement: () => ({ level: 'none', scope: [] }),
      forWorkspace: async () => {
        throw new Error('not used')
      },
      confine: async (argv) => argv,
      exec: async () => ({ code: 0, stdout: '', stderr: '', truncated: false }),
      fsPolicy: () => policy(),
      openProcess: async () => ({
        enforcement: { level: 'none', scope: [] },
        exited: new Promise(() => undefined),
        onOutput: () => () => {},
        write: async () => {},
        resize: async () => {},
        signal: async () => {},
        close: async () => {},
        release: async () => {
          released++
        },
      }),
    },
  })
  const table = new SessionWorkspaceRuntimeTable()
  const owner = await table.open(built.value.binding, async () => built.value)
  const process = await table
    .invocation('release-owner')
    .run((view) => view.hookSandbox().openProcess!({ argv: ['shell'], cwd: '/work' }))
  expect(owner.hasActiveProcesses?.()).toBe(true)
  expect(process.release).toBeTypeOf('function')
  await process.release!()
  expect(released).toBe(1)
  // A released tree is no longer the session's: it does not hold the session busy.
  expect(owner.hasActiveProcesses?.()).toBe(false)
  await table.closeAll()
  await built.readiness.revoke()
})

it('preserves snapshot ownership through the Host and Core invocation wrappers', async () => {
  let saved: unknown
  const built = await runtime('owner-session', [], {
    services: {
      checkpoint: {
        snapshot: async (_paths: string[], _step: string, options?: { owner?: string }) => {
          saved = options
          return { id: 'c' }
        },
        list: async () => [],
        rewind: async () => undefined,
      },
    },
  })
  const table = new SessionWorkspaceRuntimeTable()
  await table.open(built.value.binding, async () => built.value)
  try {
    await table.invocation('owner-session').run(async (view) => {
      await view.checkpointContext().snapshot(['a.txt'], '1/1', { owner: 'owner-session' })
    })
    expect(saved).toEqual({ owner: 'owner-session' })
  } finally {
    await table.close('owner-session')
  }
})
