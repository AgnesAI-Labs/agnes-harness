import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import type { InferenceEvent, JsonValue, Provider, RequestBody } from '@agnes/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostSession } from '../../src/runtime/lifecycle/host.js'
import { createTestHost } from '../../testkit/index.js'

const baseDir = fileURLToPath(new URL('../../../base', import.meta.url))
const PARENT = 'subagent-parent'
const WORKSPACE_TURN_TIMEOUT = 45_000

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

type Script = InferenceEvent[] | ((req: RequestBody) => InferenceEvent[])

const toolCall = (name: string, args: Record<string, JsonValue>): InferenceEvent[] => [
  { type: 'toolcall_end', call: { toolUseId: '', name, args, ordinal: 0 }, via: 'native' },
  { type: 'done', reason: 'toolUse' },
]
const text = (value: string): InferenceEvent[] => [
  { type: 'text_delta', delta: value },
  { type: 'done', reason: 'stop' },
]

/**
 * Parent and child share one provider and may run concurrently (spawn), so requests are routed by
 * session key instead of by global call order.
 */
class RoutedProvider implements Provider {
  private readonly parent: ScriptedProvider
  private readonly child: ScriptedProvider
  readonly childKeys: string[] = []
  readonly childRequests: RequestBody[] = []

  /** Holds every child model request until released. */
  childGate: Promise<void> = Promise.resolve()

  constructor(parent: Script[], child: Script[]) {
    const models = [fakeModel({ route: 'gw', id: 'm1' })]
    this.parent = new ScriptedProvider({
      models,
      scripts: parent,
      onExhausted: 'error',
    })
    this.child = new ScriptedProvider({ models, scripts: child, onExhausted: 'error' })
  }

  models() {
    return this.parent.models()
  }

  infer(req: RequestBody, opts: { signal: AbortSignal; toolNames: string[] }) {
    if (req.sessionKey === PARENT) return this.parent.infer(req, opts)
    this.childKeys.push(req.sessionKey)
    this.childRequests.push(req)
    const gate = this.childGate
    const inner = this.child.infer(req, opts)
    return (async function* () {
      await gate
      yield* inner
    })()
  }
}

async function workspaceHost(provider: Provider) {
  const dataDir = tempDir('agnes-subagent-workspace-')
  const root = realpathSync.native(dataDir)
  // The production sandbox seam: unbound at the Kernel level, fitted per workspace by the Host.
  const { host } = await createTestHost({
    dataDir,
    packageDirs: { '@agnes/base': baseDir },
    provider,
    disableSessionTitle: true,
    sandboxSeam: createSandboxSeam(),
  })
  // The shape a shared worker opens: an authenticated binding and a stable key, no cwd override.
  const binding = host.acceptWorkspaceBinding(
    { version: 1, sessionKey: PARENT, workspaceId: 'a'.repeat(64), revision: 1, canonicalRoot: root },
    PARENT,
  )
  const session = await host.createSession({ key: PARENT, binding })
  return { host, session, dataDir, root }
}

async function prompt(session: HostSession, value: string) {
  await session.enqueue('next-turn', {
    content: [{ type: 'text', text: value }],
    actor: session.d.actor,
    kind: 'prompt',
  })
  return session.run({ until: 'turn-end', signal: new AbortController().signal })
}

type ToolResult = {
  toolUseId?: string
  code?: string
  isError?: boolean
  content?: Array<{ type: string; text?: string }>
}

async function toolResults(session: HostSession): Promise<ToolResult[]> {
  const rows = await session.scan({ type: 'tool/result', limit: 50 })
  return rows.map((row) => row.data as ToolResult)
}

const textOf = (result: ToolResult | undefined): string =>
  (result?.content ?? []).map((block) => block.text ?? '').join('')

async function childRecord(dataDir: string, childKey: string) {
  const storage = createSqliteStorage({
    file: join(dataDir, 'sessions.db'),
    tablesDir: join(dataDir, 'inspect-tables'),
  })
  try {
    return await storage.lookupByKey(childKey)
  } finally {
    await storage.close()
  }
}

const childEnded = (dataDir: string, provider: RoutedProvider) =>
  expect
    .poll(async () => (await childRecord(dataDir, provider.childKeys[0] ?? ''))?.state, { timeout: 20_000 })
    .toBe('idle')

describe('child agents in a workspace-bound Host session', () => {
  it('runs agent and delivers the whole child result to the parent on its next turn', {
    timeout: WORKSPACE_TURN_TIMEOUT,
  }, async () => {
    let delivered = ''
    const provider = new RoutedProvider(
      [
        toolCall('agent', { task: 'count the files' }),
        text('parent waiting'),
        (req) => {
          delivered = JSON.stringify(req.messages)
          return text('parent has the result')
        },
      ],
      [
        toolCall('read', { path: 'probe.txt' }),
        (req) => {
          expect(JSON.stringify(req.messages)).toContain('child workspace input')
          return text('three files')
        },
      ],
    )
    const { host, session, dataDir, root } = await workspaceHost(provider)
    try {
      writeFileSync(join(root, 'probe.txt'), 'child workspace input')
      expect((await prompt(session, 'delegate the count')).reason).toBe('completed')
      const [started] = await toolResults(session)
      expect(started?.isError).not.toBe(true)
      expect(textOf(started)).toMatch(/^started child agent t\d+\. /)
      await childEnded(dataDir, provider)
      const childKey = provider.childKeys[0] as string
      expect(textOf(started)).not.toContain(childKey)
      // The notice is the input of the parent's next turn.
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(delivered).toContain('three files')
      expect(delivered).toMatch(
        /<harness kind=\\"task\\" id=\\"t\d+\\" status=\\"completed\\" steps=\\"2\\">/,
      )

      const req = provider.childRequests[0]
      if (!req) throw new Error('missing child request')
      expect(req.tools.some((tool) => tool.name === 'read')).toBe(true)
      expect(req.tools.some((tool) => tool.name === 'agent')).toBe(false)
      expect(req.messages.some((message) => message.role === 'assistant')).toBe(false)
      expect(JSON.stringify(req.messages)).not.toContain('delegate the count')
      expect(JSON.stringify(req.messages)).toContain('count the files')
      expect(await childRecord(dataDir, childKey)).toMatchObject({
        cwd: root,
        isolation: 'shared',
        creationPhase: 'committed',
        state: 'idle',
      })
    } finally {
      await host.close()
    }
  })

  it('holds an extension activation until an in-flight child turn has ended', {
    timeout: WORKSPACE_TURN_TIMEOUT,
  }, async () => {
    let release!: () => void
    const provider = new RoutedProvider(
      [toolCall('agent', { task: 'slow work' }), text('parent done'), text('parent read it')],
      [text('slow answer')],
    )
    provider.childGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { host, session, dataDir } = await workspaceHost(provider)
    try {
      expect((await prompt(session, 'start and move on')).reason).toBe('completed')
      await expect.poll(() => provider.childKeys.length).toBe(1)
      const childKey = provider.childKeys[0] as string
      expect(host.activationBarrier.snapshot().active.turn).toBe(1)
      let switchedWith: unknown
      const activation = host.activationBarrier.quiesce('test.child-turn', async () => {
        switchedWith = (await childRecord(dataDir, childKey))?.state
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(switchedWith).toBeUndefined()
      release()
      await activation
      expect(switchedWith).toBe('idle')
    } finally {
      release()
      await host.close()
    }
  })

  it('queues a child started while an activation is quiescing instead of failing it', {
    timeout: WORKSPACE_TURN_TIMEOUT,
  }, async () => {
    let host!: Awaited<ReturnType<typeof workspaceHost>>['host']
    let activation: Promise<unknown> | undefined
    let childAtSwitch: unknown
    const provider = new RoutedProvider(
      [
        () => {
          // The activation starts while the parent turn is live, before its agent call runs.
          activation = host.activationBarrier.quiesce('test.start-during-switch', async () => {
            childAtSwitch = { requests: provider.childKeys.length }
          })
          return toolCall('agent', { task: 'queued work' })
        },
        text('parent done'),
        text('parent read it'),
      ],
      [text('queued answer')],
    )
    const opened = await workspaceHost(provider)
    host = opened.host
    try {
      expect((await prompt(opened.session, 'start during a switch')).reason).toBe('completed')
      await activation
      expect(childAtSwitch).toEqual({ requests: 0 })
      await childEnded(opened.dataDir, provider)
    } finally {
      await host.close()
    }
  })

  it.each([false, true])(
    'bounds child file access by the parent permission switch (%s)',
    async (fullAccess) => {
      const outside = realpathSync.native(tempDir('agnes-subagent-outside-'))
      const escapePath = join(outside, 'escape.txt')
      let host!: Awaited<ReturnType<typeof workspaceHost>>['host']
      let direct: Promise<unknown> | undefined
      const provider = new RoutedProvider(
        [
          toolCall('write', { path: escapePath, content: 'parent' }),
          toolCall('agent', { task: 'write two files' }),
          text('parent done'),
          text('parent read it'),
        ],
        [
          (req) => {
            // The child's own workspace capability, asked directly while the child is live.
            const child = host.kernel.get(req.sessionKey)
            direct = child?.d.workspaceInvocation?.run((view) =>
              view.fs().write(escapePath, new TextEncoder().encode('direct')),
            )
            provider.childGate =
              direct?.then(
                () => undefined,
                () => undefined,
              ) ?? Promise.resolve()
            return toolCall('write', { path: 'inside.txt', content: 'inside' })
          },
          toolCall('read', { path: escapePath }),
          toolCall('write', { path: escapePath, content: 'child' }),
          text('child done'),
        ],
      )
      const opened = await workspaceHost(provider)
      host = opened.host
      const { session, root, dataDir } = opened
      try {
        await session.setYolo(fullAccess, session.d.actor)
        expect((await prompt(session, 'delegate writes')).reason).toBe('completed')
        const [parentWrite, started] = await toolResults(session)
        expect(started?.isError).not.toBe(true)
        await childEnded(dataDir, provider)

        const child = provider.childKeys[0] as string
        const childRows = await session.d.log.storage.scan(child, { type: 'tool/result', limit: 10 })
        // A child's log view begins with the rows its parent had written before starting it.
        const [inside, _readOutside, outsideWrite] = childRows
          .map((row) => row.data as ToolResult & { code?: string })
          .filter((row) => row.toolUseId !== parentWrite?.toolUseId)
        expect(inside?.isError).not.toBe(true)
        expect(readFileSync(join(root, 'inside.txt'), 'utf8')).toBe('inside')
        // The user's full-access choice governs descendants too; standard still stays fenced.
        expect(parentWrite?.isError === true).toBe(!fullAccess)
        expect(outsideWrite?.isError === true).toBe(!fullAccess)
        if (fullAccess) {
          await expect(direct).resolves.toBeUndefined()
          expect(readFileSync(escapePath, 'utf8')).toBe('child')
        } else {
          expect(textOf(parentWrite)).toContain('E_FS_DENIED')
          expect(textOf(outsideWrite)).toBe(textOf(parentWrite))
          expect(outsideWrite?.code).toBe(parentWrite?.code)
          expect(outsideWrite).toMatchObject({
            enforcement: (parentWrite as { enforcement?: unknown }).enforcement,
          })
          expect(outsideWrite).toMatchObject({ enforcement: { level: 'full' } })
          await expect(direct).rejects.toMatchObject({ code: 'E_FS_DENIED' })
          expect(existsSync(escapePath)).toBe(false)
        }
      } finally {
        await host.close()
      }
    },
    30_000,
  )
})
