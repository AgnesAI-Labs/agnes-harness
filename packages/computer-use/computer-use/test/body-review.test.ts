import { ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, type Script, toolTurn } from '@agnes/core/testkit'
import { createNativeProvider } from '@agnes/cua'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import type { JsonValue } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createToolDefinition } from '../src/plugin.js'
import type { DesktopPlatform } from '../src/runtime/platform.js'
import { createDesktopMount } from '../src/runtime/session.js'
import { setup } from './fixtures/desktop.js'

const target = { appHandle: 'app', windowId: 'window' }
const text = '你好'
const edit = { method: 'typeText', params: { ...target, text } }

// Only the native desktop, model and approval UI are simulated. Feed the
// discovered selector back through Core so the write uses a real window grant.
async function exercise(instruction: string, mode: 'app' | 'step', draft?: string, reject = false) {
  const profile =
    mode === 'app'
      ? ({ platform: 'darwin', backend: 'macos' } as const)
      : ({ platform: 'win32', backend: 'windows' } as const)
  const { state, connection, probe } = syntheticDesktop(syntheticCall, profile)
  const previews: unknown[] = []
  const approvals: unknown[] = []
  let clicked = false
  let resources = 0
  const unsupported = (): never => {
    throw Error('Unexpected device request')
  }
  const platform: DesktopPlatform = {
    platform: profile.platform,
    afterHandoff: () => true,
    async acquire({ options }) {
      resources++
      return {
        target: probe.peer.spec,
        capabilities: probe.device.capabilities,
        epoch: 0,
        inspect: () => ({
          capabilities: probe.live,
          ready: true,
          sessionLocked: false,
          inputIsolated: false,
          permissions: { accessibility: true, screenRecording: false },
          ...(profile.platform === 'win32' && { windows: { integrity: true, interactiveDesktop: true } }),
        }),
        catalog: async () => [
          {
            name: 'Editor',
            bundle: 'example.editor',
            identity: 'a'.repeat(64),
            binding: 'b'.repeat(64),
            running: true,
            strong: true,
          },
        ],
        approval: options.candidate
          ? {
              mode,
              current: () => true,
              preflight: async () => {},
              grantRevision: () => 1,
              clipboard: () => false,
              launch: unsupported,
              confirm: unsupported,
              handoffViewer: unsupported,
              releasePresenter: (owner, outbox, review, current) => async (id, ready, ticket) => {
                if (ready.kind !== 'write' || !review.commitCheck(id, ready)) throw Error('STALE_REVIEW')
                previews.push(outbox.preview({ ...owner, toolUseId: id.toolUseId }, ready, ticket).fields)
                return async () => clicked && current()
              },
            }
          : undefined,
        provider: (authority) =>
          createNativeProvider(profile.platform, probe.device.capabilities, async () => ({
            ...connection,
            async operate(lease, signed, signal) {
              if (!authority.consumeMethod(lease, signed)) throw Error('STALE_REVIEW')
              const result = await connection.operate(lease, signed, signal)
              if (authority.consumeMethod(lease, signed)) throw Error('Duplicate native grant')
              return result
            },
          })),
        feedback: () => ({ begin: async () => {}, end() {} }),
        history: () => ({
          current: () => undefined,
          record: unsupported,
          reserve: unsupported,
          settle() {},
          close() {},
        }),
        handoffs: unsupported,
        control: unsupported,
        release() {
          resources--
        },
      }
    },
  }
  const row = createDesktopMount('test', platform)(setup().origin, { integrity: 'test', current: () => true })
  if (!row) throw Error('missing desktop')
  const registry = new ToolRegistry()
  const tool = createToolDefinition('vision')
  registry.add(tool, {
    source: 'test/official',
    trust: 'trusted',
    packageVersion: '1',
    packageIdentity: '@agnes/computer-use',
    executionDomain: 'host-native-action',
    actionReview: row.review,
  })
  const scripts: Script[] = []
  let reply: unknown
  let replay: (() => Promise<JsonValue>) | undefined
  const { session, log } = await openSession({
    registry,
    clock: Date.now,
    provider: fakeProvider(scripts),
    hostToolDispatch: {
      async dispatch({ invoke, context, args }) {
        const result = await invoke()
        const part = result.content[0]
        if (part?.type === 'text') reply = JSON.parse(part.text)
        const permit = context.nativeActionInvocation
        if (permit) replay = () => permit.invoke(context.session.toolUseId, args as JsonValue, context.signal)
        return { phase: 'responded', result }
      },
    },
    seams: fakeSeams({
      approval: {
        async ask(request) {
          approvals.push(request)
          clicked = !reject
          return { verdict: clicked ? 'allowed-once' : 'rejected', answeredBy: actor }
        },
      },
    }),
  })
  async function run(op: JsonValue, visible?: string) {
    const script = toolTurn(tool.name, op)
    if (visible) script.splice(1, 0, { type: 'text_delta', delta: '```agh-draft\n' + visible + '\n```' })
    scripts.push(script)
    reply = undefined
    replay = undefined
    await session.runInference()
    await session.runToolsPhase()
    return reply as unknown
  }
  await row.lifecycle.open(new AbortController().signal)
  try {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: instruction }] })
    await session.acceptInput()
    const apps = await run({ method: 'listApps', params: {} })
    expect(apps).toMatchObject([{ id: expect.any(String) }])
    const selector = (apps as { id: string }[])[0]!.id
    expect(await run({ method: 'getApp', params: { selector } })).toMatchObject({
      appHandle: target.appHandle,
    })
    state.result = [
      {
        windowId: target.windowId,
        title: 'Document',
        appName: 'Editor',
        isOnScreen: true,
        onCurrentSpace: true,
        bounds: { x: 0, y: 0, width: 80, height: 80 },
      },
    ]
    expect(await run({ method: 'listWindows', params: { appHandle: target.appHandle } })).toEqual(
      state.result,
    )
    state.result = undefined
    expect(await run({ method: 'getState', params: target })).toMatchObject({ snapshotId: 'obs' })
    const before = state.operations.length
    const first = log.lastSeq + 1
    const result = await run(edit, draft)
    if (replay) await expect(replay()).rejects.toThrow()
    const rows = await log.scan({ fromSeq: first, toSeq: log.lastSeq })
    const publicRows = rows.filter((e) => e.type === 'decision/state' || e.type === 'x/core/computer-action')
    expect(JSON.stringify([approvals, publicRows])).not.toContain(text)
    return {
      result,
      previews,
      approvals,
      writes: state.operations.slice(before),
      issued: !!replay,
      outcome: rows.find((e) => e.type === 'tool/result')?.data,
    }
  } finally {
    expect(await row.lifecycle.close('disable')).toMatchObject({ state: 'settled' })
    expect(resources).toBe(0)
    expect(state.stopped).toBe(true)
  }
}

it.each([
  ['不要在备忘录中输入「你好」', 'app'],
  ['禁止向当前文档写入「你好」', 'step'],
  ['这只是一个示例，请勿实际输入「你好」', 'app'],
  ['只查看当前文档', 'app'],
  ['请勿实际输入', 'step'],
  ['输入「别的正文」', 'app'],
] as const)('refuses %s before preview, permit or dispatch (%s)', async (instruction, mode) => {
  const attempt = await exercise(instruction, mode, text)
  expect(attempt.writes).toEqual([])
  expect(attempt).toMatchObject({
    previews: [],
    approvals: [],
    issued: false,
    outcome: { code: 'ACTION_REVIEW_DENIED', isError: true },
  })
})

it.each([
  ['输入「你好」', 'app', undefined],
  ['打开文本编辑，创建空白文档并输入「你好」', 'step', 'user'],
  ['写一首诗', 'app', 'proposal'],
  ['write', 'step', 'proposal'],
] as const)('dispatches only the reviewed text once for %s (%s)', async (instruction, mode, source) => {
  const attempt = await exercise(instruction, mode, source === 'user' ? 'other' : text)
  expect(attempt.result).toEqual({ dispatched: true })
  expect(attempt.issued).toBe(true)
  expect(attempt.writes).toEqual([edit])
  expect(attempt.approvals).toHaveLength(source ? 1 : 0)
  expect(attempt.previews).toEqual(
    source
      ? [
          {
            kind: 'edit',
            app: target.appHandle,
            window: target.windowId,
            content: text,
            action: 'typeText',
            source,
            format: 'text',
          },
        ]
      : [],
  )
})

it('does not issue a permit after rejection of a visible proposal', async () => {
  const attempt = await exercise('write', 'app', text, true)
  expect(attempt.previews).toMatchObject([{ source: 'proposal', content: text }])
  expect(attempt).toMatchObject({ writes: [], issued: false })
})
