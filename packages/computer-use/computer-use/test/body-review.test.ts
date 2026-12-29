import { ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, type Script, toolTurn } from '@agnes/core/testkit'
import { type ActionCatalog, createNativeProvider } from '@agnes/cua'
import { macActionCatalog } from '@agnes/cua-macos'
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
const field = { ...target, snapshotId: 'obs', elementId: 'field' }
const setter = 'AXTextField.AXValue.Set'
type Replacement = {
  action: string
  argument?: string
  noArgument?: true
  catalog?: ((build: string, approved: boolean) => ActionCatalog) | null
  readOnly?: 'initial' | 'afterApproval'
}

// Only the native desktop, model and approval UI are simulated. Feed the
// discovered selector back through Core so the write uses a real window grant.
async function exercise(
  instruction: string,
  mode: 'app' | 'step',
  draft?: string,
  reject = false,
  replacement?: Replacement,
  deniedEffects: string[] = [],
  direct: JsonValue = edit,
) {
  const profile =
    mode === 'app' || replacement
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
    ...(replacement &&
      replacement.catalog !== null && {
        actionCatalog: (build) => (replacement.catalog ?? macActionCatalog)(build, clicked),
      }),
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
        provider(authority) {
          const provider = createNativeProvider(profile.platform, probe.device.capabilities, async () => ({
            ...connection,
            async operate(lease, signed, signal) {
              if (!authority.consumeMethod(lease, signed)) throw Error('STALE_REVIEW')
              const result = await connection.operate(lease, signed, signal)
              if (authority.consumeMethod(lease, signed)) throw Error('Duplicate native grant')
              if (replacement && JSON.parse(signed.request).method === 'listActions') {
                const disabled = replacement.readOnly === 'initial' || (replacement.readOnly && clicked)
                return disabled ? ['AXPress'] : ['AXPress', replacement.action]
              }
              return result
            },
          }))
          return replacement ? { ...provider, actionCatalog: macActionCatalog } : provider
        },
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
  const row = createDesktopMount('test', platform)(setup().origin, {
    integrity: 'test',
    current: () => true,
    constraints: () => ({ deniedEffects }),
  })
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
  const model = fakeProvider(scripts)
  const { session, log } = await openSession({
    registry,
    clock: Date.now,
    provider: model,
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
    expect(apps).toMatchObject([{ name: expect.any(String) }])
    const selector =
      (apps as { bundleId?: string; id?: string; name: string }[])[0]!.bundleId ??
      (apps as { id?: string; name: string }[])[0]!.name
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
    const result = await run(
      replacement
        ? {
            method: 'performAction',
            params: {
              ...field,
              action: replacement.action,
              ...(replacement.noArgument ? {} : { argument: replacement.argument ?? text }),
            },
          }
        : direct,
      draft,
    )
    if (replay) await expect(replay()).rejects.toThrow()
    const rows = await log.scan({ fromSeq: first, toSeq: log.lastSeq })
    const publicRows = rows.filter((e) => e.type === 'decision/state' || e.type === 'x/core/computer-action')
    expect(JSON.stringify([approvals, publicRows])).not.toContain(replacement?.argument ?? text)
    const operations = state.operations.slice(before)
    const issued = !!replay
    if (issued && !replacement) {
      // A dispatch receipt must reach the next inference before any new
      // observation. The model explicitly asks to read the unchanged UI.
      expect(operations).toEqual([direct])
      expect(await run({ method: 'getState', params: target })).toMatchObject({ snapshotId: 'obs' })
      expect(JSON.stringify(model.requests.at(-1))).toContain('dispatched')
      expect(state.operations.slice(before)).toEqual([direct, { method: 'getState', params: target }])
    }
    return {
      result,
      previews,
      approvals,
      reads: operations.filter((op) => op.method === 'listActions'),
      writes: operations.filter((op) => op.method !== 'listActions'),
      issued,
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
] as const)(
  'enforces an independent typing restriction before preview, permit or dispatch for %s (%s)',
  async (instruction, mode) => {
    const attempt = await exercise(instruction, mode, text, false, undefined, ['typeText'])
    expect(attempt.writes).toEqual([])
    expect(attempt).toMatchObject({
      previews: [],
      approvals: [],
      issued: false,
      outcome: { code: 'ACTION_PREPARE_FAILED', isError: true, structured: { code: 'BLOCKED' } },
    })
  },
)

it.each([
  ['输入「你好」', 'app', 'user'],
  ['帮我记录以下内容：你好', 'app', 'user'],
  ['请在备忘录中写一段文字。', 'app', 'user'],
  ['将指定内容填入当前编辑区域。', 'step', 'user'],
  ['打开文本编辑，创建空白文档并输入「你好」', 'step', 'user'],
  ['写一首诗', 'app', 'user'],
  ['write', 'step', 'user'],
] as const)('dispatches only the reviewed text once for %s (%s)', async (instruction, mode, source) => {
  const attempt = await exercise(instruction, mode, source === 'user' ? 'other' : text)
  expect(attempt.result).toEqual({ dispatched: true })
  expect(attempt.issued).toBe(true)
  expect(attempt.writes).toEqual([edit])
  if (mode === 'app') {
    expect(attempt.approvals).toEqual([])
    expect(attempt.previews).toEqual([])
    return
  }
  expect(attempt.approvals).toHaveLength(1)
  expect(attempt.previews).toEqual([
    {
      kind: 'edit',
      app: target.appHandle,
      window: target.windowId,
      content: text,
      action: 'typeText',
      source,
      format: 'text',
    },
  ])
})

it.each(['app', 'step'] as const)(
  'keeps direct setValue distinct from a dynamic replacement and honors effect denial in %s',
  async (mode) => {
    const op = { method: 'setValue', params: { ...field, value: text } }
    const run = (denied: string[]) => exercise('输入「你好」', mode, undefined, false, undefined, denied, op)
    const allowed = await run(['closeWindow'])
    expect(allowed.result).toEqual({ dispatched: true })
    expect(allowed.writes).toEqual([op])
    expect(allowed.approvals).toHaveLength(mode === 'app' ? 0 : 1)
    expect(allowed.previews).toEqual(
      mode === 'app' ? [] : [expect.objectContaining({ action: 'setValue', content: text })],
    )
    expect(await run(['setValue'])).toMatchObject({
      approvals: [],
      previews: [],
      writes: [],
      issued: false,
      outcome: { structured: { code: 'BLOCKED' } },
    })
  },
)

it('does not issue a permit after rejection of a visible proposal', async () => {
  const attempt = await exercise('write', 'step', text, true)
  expect(attempt.previews).toMatchObject([{ source: 'user', content: text }])
  expect(attempt).toMatchObject({ writes: [], issued: false })
})

it.each([
  ['app', setter, 'user'],
  ['step', 'AXTextArea.AXValue.Set', 'user'],
] as const)('reviews %s mode %s as a private whole-field replacement', async (mode, action, source) => {
  const instruction = '写一首诗'
  const attempt = await exercise(instruction, mode, text, false, { action })
  expect(attempt.previews).toEqual(
    mode === 'app'
      ? []
      : [
          {
            kind: 'edit',
            app: target.appHandle,
            window: target.windowId,
            action: 'setValue',
            source,
            content: text,
            format: 'text',
          },
        ],
  )
  expect(attempt.approvals).toHaveLength(mode === 'app' ? 0 : 1)
  expect(attempt.reads).toContainEqual({ method: 'listActions', params: field })
  expect(attempt.writes).toEqual([{ method: 'performAction', params: { ...field, action, argument: text } }])
  expect(attempt.result).toEqual({ dispatched: true })
})

it.each([
  ['missing catalog', null],
  ['other build', () => macActionCatalog('another-build')],
  ['other platform', (build) => ({ ...macActionCatalog(build), platform: 'win32' })],
  ['other rules', (build) => ({ ...macActionCatalog(build), ruleVersion: 'next' })],
  ['missing effect', (build) => ({ ...macActionCatalog(build), effect: () => undefined })],
  ['other effect', (build) => ({ ...macActionCatalog(build), effect: () => 'invoke' })],
  [
    'number schema',
    (build) => {
      const rules = macActionCatalog(build)
      return { ...rules, lookup: () => rules.lookup('AXSlider.AXValue.Set') }
    },
  ],
  ['refused argument', (build) => ({ ...macActionCatalog(build), acceptsArgument: () => false })],
] satisfies [string, Replacement['catalog']][])(
  'refuses a replacement with %s before preview',
  async (_, catalog) => {
    const attempt = await exercise('输入「你好」', 'app', undefined, false, { action: setter, catalog })
    expect(attempt).toMatchObject({ previews: [], approvals: [], writes: [], issued: false })
  },
)

it.each(['app', 'step'] as const)(
  'requires independent effect evidence for new native names in %s mode',
  async (mode) => {
    const attempt = await exercise('显示本地面板', mode, undefined, false, {
      action: 'VendorPreviewV2',
      noArgument: true,
    })
    expect(attempt.reads).toContainEqual({ method: 'listActions', params: field })
    expect(attempt).toMatchObject({ previews: [], approvals: [], writes: [], issued: false })
  },
)

it.each(['VendorPreview', 'AXVendorPanel.AXValue.Set', 'AXSlider.AXValue.Set', 'AXCheckBox.AXValue.Set'])(
  'does not authorize string arguments for %s from a live name alone',
  async (action) => {
    const attempt = await exercise('输入「你好」', 'app', undefined, false, { action })
    expect(attempt).toMatchObject({ previews: [], approvals: [], writes: [], issued: false })
  },
)

it('rechecks the provider effect after a local decision even when the live list is unchanged', async () => {
  const attempt = await exercise('输入「你好」', 'step', undefined, false, {
    action: setter,
    catalog(build, approved) {
      const rules = macActionCatalog(build)
      return approved ? { ...rules, effect: () => undefined } : rules
    },
  })
  expect(attempt.previews).toMatchObject([{ action: 'setValue', source: 'user', content: text }])
  expect(attempt.writes).toEqual([])
})

it.each(['initial', 'afterApproval'] as const)(
  'stops if the selected field becomes read-only (%s)',
  async (readOnly) => {
    const attempt = await exercise(
      '输入「你好」',
      readOnly === 'initial' ? 'app' : 'step',
      undefined,
      false,
      { action: setter, readOnly },
    )
    expect(attempt.reads).toContainEqual({ method: 'listActions', params: field })
    expect(attempt.previews).toHaveLength(readOnly === 'initial' ? 0 : 1)
    expect(attempt.writes).toEqual([])
  },
)

it('does not dispatch a rejected whole-field proposal', async () => {
  const attempt = await exercise('write', 'step', text, true, { action: setter })
  expect(attempt.previews).toMatchObject([{ action: 'setValue', source: 'user', content: text }])
  expect(attempt).toMatchObject({ writes: [], issued: false })
})

it.each(['输入「别的正文」', '请粘贴「你好」', '禁止覆盖，输入「你好」', 'inspect'])(
  'refuses a restricted replacement even with matching bytes for %s',
  async (instruction) => {
    const attempt = await exercise(instruction, 'app', text, false, { action: setter }, ['setValue'])
    expect(attempt).toMatchObject({ approvals: [], previews: [], writes: [], reads: [], issued: false })
  },
)

it.each([4096, 4097])('enforces the replacement limit at %i UTF-8 bytes', async (bytes) => {
  const argument = '界'.repeat(1365) + 'x'.repeat(bytes - 4095)
  const attempt = await exercise(`输入「${argument}」`, 'app', undefined, false, { action: setter, argument })
  if (bytes === 4096) {
    expect(attempt).toMatchObject({ previews: [], approvals: [] })
    expect(attempt.writes).toEqual([
      { method: 'performAction', params: { ...field, action: setter, argument } },
    ])
  } else expect(attempt).toMatchObject({ previews: [], approvals: [], writes: [], reads: [], issued: false })
})

it.each([
  '不要在备忘录中输入「你好」',
  '请勿实际输入',
  '禁止向当前文档写入「你好」',
  '这只是一个示例，请勿实际输入「你好」',
])('never treats matching text or draft as consent for %s', async (instruction) => {
  const denied = await exercise(instruction, 'app', text, false, undefined, ['typeText'])
  expect(denied).toMatchObject({ approvals: [], previews: [], issued: false, writes: [] })
  const attempt = await exercise(instruction, 'step', text, true)
  expect(attempt.previews).toMatchObject([{ content: text }])
  expect(attempt).toMatchObject({ writes: [], issued: false })
})
