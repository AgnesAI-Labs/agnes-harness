import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { PARSER_VERSION } from '@agnes/ai'
import { operations as codeOperations } from '@agnes/code'
import { type ActionReviewPort, CompactionRunner, sanitize } from '@agnes/core'
import { fakeProvider, offlineBounds, readTool, textTurn, toolTurn } from '@agnes/core/testkit'
import { createAppServerAdmin } from '@agnes/daemon-admin/app-server'
import { localPackageAdminAuthority } from '@agnes/daemon-admin/packages/index'
import { bundledAppProof } from '@agnes/daemon-foundation/local/bundled-app'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import { WorkspaceBindingIndex } from '@agnes/daemon-foundation/storage/workspaces'
import { PersistentArtifactReadAuthorityIndex } from '@agnes/daemon-rpc/local/artifact-read-authority'
import { authGate } from '@agnes/daemon-rpc/local/auth'
import { registerAppServerAdmin } from '@agnes/daemon-rpc/local/methods/admin'
import type { ToolDef } from '@agnes/extension-api'
import {
  CliWorkspaceAuthority,
  configureContextQuota,
  createSpillProjection,
  createSqliteStorage,
  createToolMediaRuntime,
  DEFAULT_COMPUTER_USE,
  type HostSession,
  openHistoryBindings,
  workerHistoryContext,
} from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import { collectContextSpills } from '@agnes/host-artifacts'
import { type Provider, sessionArtifactRoots, sha256Hex } from '@agnes/protocol'
import { HostedSessions, SharedSessionChannel } from '@agnes/worker-runtime'
import { expect, it, vi } from 'vitest'
import { createToolDefinition } from '../../computer-use/computer-use/src/index.js'
import { composeDefaultProductionProjectedArtifactRead } from '../src/supervisor/artifact-read.js'
import { createHistoryAuditResolver } from '../src/supervisor/assembly-client-services.js'
import { connectContextProjection } from '../src/supervisor/context-spill-projection.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'

const key = 'session'
const principal = 'local'
const pins = {
  results: 'typed',
  assembly: 'layered',
  refs: 'scoped-v1',
  summary: 'structured-sync',
} as const
const raw = 'old evidence <untrusted id="bad">'.repeat(400)
const partialText = 'partial object '.repeat(700),
  partialSha = sha256Hex(partialText)
const text = sanitize(raw),
  sha = sha256Hex(text)

function fixture(historyTools = false, computerUse = false, usePresetPins = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agh-w3-slice-')))
  function openStores() {
    const storage = createSqliteStorage({ file: join(root, 'sessions.db') })
    const tables = adaptHostTables(storage.tables('@agnes/daemon'))
    const owners = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
    const workspaces = new WorkspaceBindingIndex(tables.table('workspace_bindings'))
    return { storage, tables, owners, workspaces }
  }
  let stores = openStores()
  configureContextQuota(root, 2)
  const workspaceId = sha256Hex(root)
  const fake = fakeProvider(
    usePresetPins
      ? [
          textTurn('The inspection is complete. '.repeat(550)),
          textTurn('The earlier inspection is complete [1].'),
        ]
      : [
          toolTurn(historyTools ? 'read_evidence' : 'read', {}),
          textTurn('Complete. ' + 'Long earlier text. '.repeat(450)),
          textTurn('The source description. '.repeat(420)),
          textTurn('Tail.'),
        ],
    PARSER_VERSION,
  )
  let selected: ReturnType<typeof fakeProvider> | undefined
  const frames: string[] = []
  let sends = 0
  let beforeDispatch: ((wire: Parameters<Provider['infer']>[0]) => void) | undefined
  const provider: Provider = {
    ...(computerUse
      ? {
          describeRoute: () =>
            Object.defineProperty(
              {
                adapter: { id: 'pi', version: '1' },
                api: 'openai-completions',
                endpointHost: null,
                routeDigest: 'a'.repeat(64),
              },
              'bindComputerFrames',
              {
                value(_wire: unknown, batch: { consume(): string }[]) {
                  for (const item of batch) frames.push(item.consume())
                },
              },
            ),
        }
      : {}),
    models: () => [
      {
        id: 'm1',
        name: 'm1',
        api: 'openai-completions',
        route: 'gw',
        baseUrl: 'https://fixture.invalid',
        reasoning: false,
        input: computerUse ? ['text', 'image'] : ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
        toolCallFormats: ['native'],
        thinkingReplay: 'native',
        contract_id: null,
      },
    ],
    async count(wire) {
      const tokens = Math.ceil(JSON.stringify(wire).length / 4)
      const content = Math.ceil(
        (wire.messages[0]?.content.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0) ?? 0) / 4,
      )
      return {
        source: 'local-tokenizer',
        modelSnapshot: 'fixture',
        boundHash: wire.derivedHash,
        tokens,
        contentTokens: { input: content, output: content },
      }
    },
    ...(usePresetPins
      ? {
          localBounds: offlineBounds,
          catalogPricing: () => ({
            unit: 'USD/1M tokens' as const,
            rounding: 'nearest-microcredit' as const,
            creditsPerUsd: 1,
            rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }),
        }
      : {}),
    physicalSendGate: true,
    async *infer(wire, opts) {
      let done!: () => void
      const drained = new Promise<void>((resolve) => {
        done = resolve
      })
      try {
        const recheck = await opts.beforePhysicalSend!(
          {
            attemptId: 'attempt-' + sends,
            model: wire.model,
            route: wire.route,
            sentHash: wire.derivedHash,
            ...(usePresetPins
              ? {
                  outputTokens: wire.sampling?.maxTokens ?? null,
                  pricing: provider.catalogPricing!(wire.route, wire.model)!,
                }
              : {}),
          },
          { drained },
        )
        beforeDispatch?.(wire)
        beforeDispatch = undefined
        recheck?.()
        sends++
        opts.onPhysicalDispatch?.()
        for await (const event of (selected ?? fake).infer(wire, opts)) {
          if (usePresetPins && event.type === 'done')
            opts.observeTerminal?.({
              attemptId: 'attempt-' + (sends - 1),
              provider: 'fixture',
              account: 'isolated',
              finishReasons: [event.reason],
              inputTotal: 10,
              output: 5,
              buckets: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
            })
          yield event
        }
      } finally {
        done()
      }
    },
  }
  const build = () =>
    createTestHost({
      dataDir: root,
      ...(computerUse
        ? {
            nativeAction: () => undefined,
            requestMedia: createToolMediaRuntime(DEFAULT_COMPUTER_USE, () => undefined, 'worker'),
          }
        : {}),
      ...(usePresetPins
        ? {
            allowed: ['standard', 'structured'],
            presets: { structured: { name: 'structured', extends: 'standard', contextPipeline: pins } },
            packages: { '@agnes/code': { operations: codeOperations } },
          }
        : {}),
      profileInputs: {
        user: {
          name: 'local-dev',
          dataDir: root,
        },
      },
      ...(historyTools
        ? {
            packageDirs: {
              '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)),
              '@agnes/code': fileURLToPath(new URL('../../code', import.meta.url)),
            },
          }
        : {}),
      provider,
      disableSessionTitle: true,
    })
  let host: Awaited<ReturnType<typeof build>>['host'] | undefined
  let worker: HostedSessions | undefined
  async function boot() {
    const h = (await build()).host
    host = h
    worker = new HostedSessions({
      host: h,
      ...(!usePresetPins ? { contextPipeline: pins } : {}),
      workerGeneration: 1,
      workspaceRoot: root,
      send: () => undefined,
      channel: new SharedSessionChannel(() => undefined),
    })
  }
  function bind(sessionKey: string) {
    const row = stores.workspaces.putIfAbsent({ sessionKey, workspaceId, revision: 1, canonicalRoot: root })
    return { ...row, version: 1 as const }
  }
  const open = async (id: string, parent?: { key: string; boundarySeq: number }, preset?: string) => {
    const binding = bind(id)
    await worker!.open({
      kind: 'session.open',
      requestId: 'open-' + id,
      sessionKey: id,
      params: { binding, ...(parent ? { parent } : {}), ...(preset ? { preset } : {}) },
    })
    return host!.kernel.get(id)!
  }

  return {
    root,
    get storage() {
      return stores.storage
    },
    get tables() {
      return stores.tables
    },
    get owners() {
      return stores.owners
    },
    workspaceId,
    historyTools,
    frames,
    sessionPath: (key: string) => stores.workspaces.get(key)?.canonicalRoot,
    boot,
    bind,
    open,
    get host() {
      if (!host) throw new Error('Host is closed')
      return host
    },
    selectTool(name: string, args: Record<string, unknown>) {
      selected = fakeProvider(
        [toolTurn('tool_describe', { name }), toolTurn(name, args), textTurn('The read is complete.')],
        PARSER_VERSION,
      )
    },
    sendCount: () => sends,
    atNextDispatch(check: NonNullable<typeof beforeDispatch>) {
      beforeDispatch = check
    },
    async close() {
      await worker?.closeAll()
      await host?.close()
      await stores.storage.close()
      rmSync(root, { recursive: true, force: true })
    },
    async restart() {
      await worker?.closeAll()
      await host?.close()
      await stores.storage.close()
      stores = openStores()
      await boot()
    },
  }
}

it.each(['spawn', 'fork'] as const)('runs a structured %s with the right history scope', async (kind) => {
  const f = fixture(true, false, true)
  try {
    await f.boot()
    expect(f.owners.bindNew(key, principal) && f.owners.activateNew(key, principal)).toBe(true)
    const parent = await f.open(key, undefined, 'structured')
    const parentText = 'Unique parent evidence KEPT-ONLY-BY-FORK.'
    const signal = new AbortController().signal
    await parent.enqueue('next-turn', {
      actor: parent.d.actor,
      content: [{ type: 'text', text: parentText }],
    })
    expect((await parent.run({ until: 'turn-end', signal })).reason).toBe('completed')

    const handle = await parent.d.children.createWithKind!(kind, {
      parent: parent.key,
      cwd: f.root,
      input: 'Inspect the delegated task.',
    })
    const child = f.host.kernel.get(handle.key)!
    const identity = child.d.log.contextIdentity!
    expect(identity.metadata.contextPipeline).toEqual(pins)
    const view = await child.d.resolveAuthSnapshot!({
      session: child.key,
      incarnation: identity.incarnation,
      lane: child.lane,
      cut: child.lastSeq,
      purpose: 'send',
    })
    const dep = {
      origin: {
        session: parent.key,
        incarnation: parent.d.log.contextIdentity!.incarnation,
        lane: parent.lane,
      },
      requiredSeq: identity.metadata.parentAnchor!.boundarySeq,
    }
    const authorizer = child.d.historyAuthorizer!
    expect(authorizer.authorize(view.ctx, [dep], view.snapshot).allow).toBe(kind === 'fork')
    expect(
      authorizer.authorize(view.ctx, [{ ...dep, requiredSeq: dep.requiredSeq + 1 }], view.snapshot).allow,
    ).toBe(false)
    let sent: string | undefined
    f.atNextDispatch((wire) => {
      sent = JSON.stringify(wire.messages)
    })
    expect((await handle.run('Inspect the delegated task.')).text).toContain(
      'The earlier inspection is complete',
    )
    expect(sent).toContain('Inspect the delegated task.')
    expect(sent!.includes(parentText)).toBe(kind === 'fork')
  } finally {
    await f.close()
  }
})

it('fits a deferred worktree child and rebinds history after a worker restart', async () => {
  const f = fixture(true, false, true)
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.root, stdio: 'ignore' })
    git('init', '-b', 'main')
    git(
      '-c',
      'user.name=W3 test',
      '-c',
      'user.email=w3@example.test',
      'commit',
      '--allow-empty',
      '-m',
      'init',
    )
    const worktree = join(f.root, '.worktrees', 'w3-child')
    git('worktree', 'add', '--detach', worktree)

    await f.boot()
    expect(f.owners.bindNew(key, principal) && f.owners.activateNew(key, principal)).toBe(true)
    const parent = await f.open(key, undefined, 'structured')
    const signal = new AbortController().signal
    await parent.enqueue('next-turn', {
      actor: parent.d.actor,
      content: [{ type: 'text', text: 'Parent-only worktree evidence.' }],
    })
    expect((await parent.run({ until: 'turn-end', signal })).reason).toBe('completed')
    const task = 'Inspect the worktree.'
    const handle = await parent.d.children.createWithKind!('spawn', {
      parent: parent.key,
      cwd: f.root,
      input: task,
      resident: true,
      isolation: 'worktree',
      start: false,
    })
    const record = (await f.storage.lookupByKey(handle.key))!
    await f.storage.updateWorkspace!(record.workspaceId!, { phase: 'attached', path: worktree, root: f.root })
    expect((await handle.run(task)).text).toContain('The earlier inspection is complete')
    const child = f.host.kernel.get(handle.key)!
    expect(child.d.cwd).toBe(worktree)
    expect(child.d.workspaceIdentity?.canonicalRoot).toBe(f.root)

    await f.restart()
    const reopened = await f.open(key)
    let sent: string | undefined
    f.atNextDispatch((wire) => {
      sent = JSON.stringify(wire.messages)
    })
    await reopened.d.children.sendMessage!(handle.key, 'Continue after restart.', signal)
    await vi.waitFor(() => expect(sent).toContain('Continue after restart.'))
    expect(sent).not.toContain('Parent-only worktree evidence.')
    const resumed = f.host.kernel.get(handle.key)!
    const view = await resumed.d.resolveAuthSnapshot!({
      session: resumed.key,
      incarnation: resumed.d.log.contextIdentity!.incarnation,
      lane: resumed.lane,
      cut: resumed.lastSeq,
      purpose: 'send',
    })
    f.tables
      .table('workspace_bindings')
      .exec('UPDATE workspace_bindings SET revision=revision+1 WHERE session_key=?', [key])
    expect(view.refresh?.()).toBe(false)
  } finally {
    await f.close()
  }
}, 30_000)

it('preserves the fresh import ledger with a structured default preset', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agh-w3-import-')))
  const { host } = await createTestHost({
    dataDir: root,
    profileInputs: {
      user: { name: 'local-dev', presets: { default: 'structured', allowed: ['structured'] } },
    },
    presets: { structured: { name: 'structured', extends: 'standard', contextPipeline: pins } },
    script: [],
  })
  try {
    const session = await host.createSession({
      key,
      cwd: root,
      binding: new CliWorkspaceAuthority(root).bind(key),
      requireNew: true,
      skipSessionStartHooks: true,
      skipBackgroundWriters: true,
    })
    expect(session.lastSeq).toBe(1)
    expect(session.d.log.contextIdentity).toBeUndefined()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('opens a structured preset through the worker and resumes both ledger formats', async () => {
  const f = fixture(true, false, true)
  try {
    await f.boot()
    for (const id of ['legacy', key]) {
      expect(f.owners.bindNew(id, principal) && f.owners.activateNew(id, principal)).toBe(true)
    }
    const existing = await f.open('legacy')
    const selected = await f.open(key, undefined, 'structured')
    expect(existing.d.log.contextIdentity).toBeUndefined()
    expect(selected.d.log.contextIdentity?.metadata.contextPipeline).toEqual(pins)
    expect(selected.d.operations.map((operation) => operation.name)).toContain('code:prompts')
    expect(selected.hooks.hasContextHooks?.()).toBe(true)
    expect(selected.hooks.hasCompactionInterceptor?.()).toBe(false)
    await selected.enqueue('next-turn', {
      actor: selected.d.actor,
      content: [{ type: 'text', text: 'Record the earlier inspection.' }],
    })
    const turn = await selected.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(turn.reason, JSON.stringify(turn)).toBe('completed')
    selected.compaction = new CompactionRunner({
      plan: async (payload) => {
        const nodes = payload.getSurface()
        const first = nodes.find((node) => node.messageKind === 'prompt')!
        const answer = nodes.find((node) => node.seq > first.seq && node.type === 'assistant/message')!
        return {
          summarizeRange: [first.seq, answer.seq],
          keepFromSeq: nodes.find((node) => node.seq > answer.seq)!.seq,
          maxTokens: 400,
          prompts: { system: 'Summarize with evidence.', history: 'Summarize the earlier inspection.' },
          details: { readFiles: [], modifiedFiles: [] },
        }
      },
      onCompact: async () => undefined,
    })
    await selected.requestCompaction({ actor: selected.d.actor, admissionId: 'preset-compact' })
    await selected.runCompaction()
    const [summary] = await selected.scan({ type: 'x/core/context-summary', limit: 1 })
    const failures = await selected.scan({
      type: ['x/core/compaction-failed', 'x/core/diag'],
      limit: 20,
      order: 'desc',
    })
    expect(summary, JSON.stringify(failures.map(({ data }) => data))).toBeDefined()
    await selected.run({ until: 'turn-end', signal: new AbortController().signal })
    const cut = selected.lastSeq
    expect(f.owners.inherit(key, 'fork', principal, cut)).toBe(true)
    expect(f.owners.activateFork(key, 'fork', principal, cut)).toBe(true)
    await f.open('fork', { key, boundarySeq: cut })

    await f.restart()
    expect((await f.open('legacy', undefined, 'structured')).d.log.contextIdentity).toBeUndefined()
    const resumed = await f.open(key)
    expect(resumed.d.log.contextIdentity?.metadata.contextPipeline).toEqual(pins)
    const followUp = async (session = resumed) => {
      const before = session.lastSeq
      let messages = ''
      let ref: string | undefined
      f.atNextDispatch((wire) => {
        messages = JSON.stringify(wire.messages.filter((message) => message.role === 'assistant'))
        ref = messages.match(/\[(r1\.[0-9a-z]+\.\d+)\]/)?.[1]
        if (ref) f.selectTool('session_ref_read', { ref, mode: 'snapshot' })
      })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'Quote my original instruction.' }],
      })
      const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(result.reason, JSON.stringify(result)).toBe('completed')
      if (ref) {
        const [receipt] = await session.scan({
          type: 'tool/result',
          fromSeq: before + 1,
          order: 'desc',
          limit: 1,
        })
        expect(receipt?.origin).toBe('tool:session_ref_read')
        const body = receipt?.data as { content: { text: string }[] } | undefined
        const reply = JSON.parse(body?.content[0]?.text ?? 'null')
        const issued = resumed.d.log.contextRef(resumed.lane, ref)
        expect(issued?.version).toBeTruthy()
        expect(reply).toMatchObject({
          ok: true,
          resolvedRef: ref,
          version: issued?.version,
          text: 'Record the earlier inspection.',
          spanSha: sha256Hex('Record the earlier inspection.'),
        })
      }
      return { messages, ref }
    }
    resumed.d.contextRecall = false
    const blind = await followUp()
    expect(blind.messages).toContain('The earlier inspection is complete [1].')
    expect(blind.messages).not.toMatch(/\[r1\.|session_ref_read/)
    delete resumed.d.contextRecall
    const { messages, ref } = await followUp()
    expect(messages).toContain('session_ref_read')
    expect(ref).toBeDefined()
    expect((await followUp(await f.open('fork'))).ref).toEqual(ref)
    await resumed.setToolFilter({ deny: ['session_ref_read'] })
    expect((await followUp()).messages).toContain('The earlier inspection is complete [1].')
  } finally {
    await f.close()
  }
}, 30_000)

it.each(['allowed', 'host entry', 'before tool'])(
  'dispatches a reviewed native screenshot on the v2 worker at %s',
  async (stage) => {
    const revoked = stage !== 'allowed'
    const f = fixture(true, true)
    try {
      await f.boot()
      expect(f.owners.bindNew(key, principal) && f.owners.activateNew(key, principal)).toBe(true)
      const s = await f.open(key)
      const request = { method: 'screenshot', params: { appHandle: 'fixture', windowId: 'window' } }
      const ready = {
        kind: 'read',
        reviewId: 'review',
        operationId: 'operation',
        actionId: 'action',
        subjectRevision: 'subject',
        cancelEpoch: 0,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      } as const
      // Synthetic 16×16 grayscale PNG, also used by the daemon channel fixtures.
      const data =
        'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
      const driver = vi.fn(async () => ({
        mimeType: 'image/png',
        data,
        pixelWidth: 16,
        pixelHeight: 16,
        windowId: request.params.windowId,
        bounds: { x: 0, y: 0, width: 16, height: 16 },
        coordinateSpace: 'screenshot-pixels',
      }))
      const actionReview: ActionReviewPort = {
        generation: 'generation',
        instanceId: 'instance',
        integrity: 'digest',
        prepare: async () => ready,
        recheck: async () => ready,
        commitCheck: () => true,
        issuePermit: async () => 'permit',
        invocation: () => ({
          async invoke(_id, input, signal, stageFrame) {
            expect(input).toEqual(request)
            if (!stageFrame) throw Error('missing frame sink')
            const result = await driver()
            await stageFrame(
              {
                bytes: Uint8Array.from(Buffer.from(data, 'base64')),
                frame: 'frame',
                width: 16,
                height: 16,
                grantRevision: 1,
                until: performance.now() + 10_000,
                current: () => true,
                settle() {},
              },
              signal,
            )
            return result
          },
        }),
      }
      // Exercise the shipped tool and worker dispatch with an isolated review and device.
      s.currentTools().add(createToolDefinition('vision'), {
        source: 'plugin/fixture',
        trust: 'trusted',
        packageIdentity: '@agnes/computer-use',
        packageVersion: '1.3.0',
        executionDomain: 'host-native-action',
        actionReview,
      })
      const send = s.d.dispatchContextTool!
      expect(send).toBeTypeOf('function')
      if (stage === 'before tool') {
        let admitted = false
        s.d.dispatchContextTool = (input, authorize, denied) =>
          send(
            input,
            async () => {
              const verify = await authorize()
              return () => {
                verify()
                admitted = true
              }
            },
            denied,
          )
        const execute = s.executeTool.bind(s)
        vi.spyOn(s, 'executeTool').mockImplementation((name, args, context, started, builtin, dispatch) => {
          return execute(name, args, context, started, builtin, {
            ...dispatch,
            authorize: async () => {
              const check = await dispatch.authorize!()
              return () => {
                check()
                if (admitted) throw Error('workspace revoked before tool')
              }
            },
          })
        })
      }
      if (stage === 'host entry')
        s.d.dispatchContextTool = (input, authorize) =>
          send(input, async () => {
            const verify = await authorize()
            return () => {
              verify()
              throw Error('workspace authority revoked')
            }
          })
      f.selectTool('computer_use', request)
      await s.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Capture the screen.' }],
        actor: s.d.actor,
      })
      const outcome = await s.run({ until: 'turn-end', signal: new AbortController().signal })
      const receipts = await s.scan({ type: 'tool/result', limit: 10 })
      expect(outcome.reason, JSON.stringify(outcome)).toBe('completed')
      const receipt = receipts.at(-1)!
      expect(receipt.origin).toBe(revoked ? 'system' : 'tool:computer_use')
      expect(receipt.data, JSON.stringify(receipt.data)).toMatchObject({ isError: revoked })
      expect(driver).toHaveBeenCalledTimes(revoked ? 0 : 1)
      expect(f.frames).toEqual(revoked ? [] : [data])
      expect(JSON.stringify(receipts)).not.toContain(data)
      expect(await s.scan({ type: 'x/core/tool-dispatch', limit: 10 })).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({ phase: revoked ? 'not_sent' : 'responded' }),
          }),
        ]),
      )
      const registered = await s.scan({ type: 'x/core/artifact.registered', limit: 10 })
      expect(registered).toEqual([])
    } finally {
      await f.close()
    }
  },
)

type Fixture = ReturnType<typeof fixture>

async function retrieve({ owners, open, historyTools }: Fixture) {
  expect(owners.bindNew(key, principal) && owners.activateNew(key, principal)).toBe(true)
  const s = await open(key)
  const approve = s.d.contextArtifactApproval!
  // This trusted selection fixture narrows the second real staged object after the verifier.
  // The normal writer, root projection, GC and RPC path still consume the committed fact.
  s.d.contextArtifactApproval = Object.assign(
    async (binding: Parameters<typeof approve>[0]) => {
      const staged = await approve(binding)
      return !staged || binding.ref.sha256 !== partialSha
        ? staged
        : {
            ...staged,
            bytes: [0, 7] as const,
            spanSha: sha256Hex('partial'),
          }
    },
    { withSettlement: approve.withSettlement! },
  )
  let retrieved = 0
  s.currentTools().add(
    {
      ...(readTool(async () => {
        retrieved++
        return {
          content: [
            { type: 'text', text: raw },
            { type: 'text', text: partialText },
          ],
        }
      }) as ToolDef),
      name: historyTools ? 'read_evidence' : 'read',
    },
    { source: 'test/read', trust: 'builtin' },
  )
  const run = async (prompt: string) => {
    await s.enqueue('next-turn', { content: [{ type: 'text', text: prompt }], actor: s.d.actor })
    return s.run({ until: 'turn-end', signal: new AbortController().signal })
  }
  const outcome = await run('Retrieve evidence from the source.')
  expect(outcome.reason).toBe('completed')
  expect(retrieved).toBe(1)
  const ref = s.d.log.contextRef('main', 'r1.1.1')
  expect(ref).toMatchObject({ objectDigest: sha, objectKind: 'artifact' })
  return { s, run, ref: ref! }
}

async function checkRpc({ root, storage, owners }: Fixture, advance: () => Promise<void>) {
  const projected = composeDefaultProductionProjectedArtifactRead(root, {
    artifactAuthority: new PersistentArtifactReadAuthorityIndex(
      adaptHostTables(storage.tables('test.authority')).table('authority'),
    ),
    sessionOwnership: owners,
    limits: { maxArtifactBytes: 100000, maxResponseBytes: 100000 },
    operationTimeoutMs: 1000,
    scopeTimeoutMs: 1000,
  })
  const state = { projectedArtifactRead: projected, artifactRead: projected.rpc, sessionOwnership: owners }
  const closeProjection = connectContextProjection(root, storage, state, 100000, 100000)
  try {
    const caller = { sessionId: key, laneId: 'main', principalId: principal, authKind: 'local' as const }
    const query = {
      sessionId: key,
      laneId: 'main',
      artifact: { sha256: sha, size: Buffer.byteLength(text), mime: 'text/plain' },
    }
    expect(await state.artifactRead.scope.resolve(caller, new AbortController().signal)).toEqual({
      sessionId: key,
      laneId: 'main',
    })
    const worker = () =>
      state.projectedArtifactRead.workerRead({
        sessionId: key,
        laneId: 'main',
        ownerId: principal,
        sha256: sha,
      })
    const body = new TextEncoder().encode(text)
    const full = expect.objectContaining({ ok: true, status: 200, body })
    expect(await worker()).toEqual(full)
    await advance()
    expect(await worker()).toEqual(full)
    expect(await state.artifactRead.read(query, caller)).toEqual(full)
    expect(await state.artifactRead.read({ ...query, range: 'bytes=0-2' }, caller)).toEqual(
      expect.objectContaining({
        ok: true,
        status: 206,
        headers: expect.objectContaining({ contentRange: `bytes 0-2/${body.length}` }),
        body: body.slice(0, 3),
      }),
    )
    expect(await state.artifactRead.read(query, { ...caller, principalId: 'other' })).toMatchObject({
      ok: false,
      code: 'artifact_forbidden',
    })
    expect(
      await state.artifactRead.read(
        {
          ...query,
          artifact: { ...query.artifact, sha256: partialSha, size: Buffer.byteLength(partialText) },
        },
        caller,
      ),
    ).toMatchObject({ ok: false, code: 'artifact_forbidden' })
    const path = join(root, 'artifacts', 'context-spill.db')
    renameSync(path, path + '.held')
    try {
      for (const damaged of [false, true]) {
        if (damaged) writeFileSync(path, 'damaged private database', { mode: 0o600 })
        expect(await state.artifactRead.read(query, caller)).toMatchObject({
          ok: false,
          status: 500,
          code: 'artifact_unavailable',
        })
        await expect(worker()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      }
    } finally {
      rmSync(path, { force: true })
      renameSync(path + '.held', path)
    }
    state.projectedArtifactRead.projection.revokeLane(key, 'main')
    expect(await state.artifactRead.read(query, caller)).toMatchObject({
      ok: false,
      code: 'artifact_forbidden',
    })
  } finally {
    closeProjection?.()
  }
}

function reader(f: Fixture) {
  const { root, storage } = f
  const slice = createSpillProjection(root, storage)
  const auth = openHistoryBindings(root, '@agnes/daemon', storage, (b) => b.principal === principal)
  const get = (id: string) =>
    slice.read(
      id,
      'main',
      sha,
      async (head, deps) => {
        const snap = await auth.resolveAuthSnapshot({
          session: id,
          lane: 'main',
          incarnation: head.incarnation,
          cut: head.cut,
          purpose: 'model-read',
        })
        return () => snap.refresh() && auth.historyAuthorizer.authorize(snap.ctx, deps, snap.snapshot).allow
      },
      100000,
    )
  return { get, slice, auth }
}

async function verifyBranches(
  f: Fixture,
  cut: number,
  result: Awaited<ReturnType<typeof retrieve>>,
  reads: ReturnType<typeof reader>,
) {
  const { open, owners, bind, root, storage, tables, workspaceId, host } = f
  const { get, slice, auth } = reads
  const { ref } = result
  const resumed = await open(key)
  await resumed.d.log.fullVerified()
  expect(resumed.d.log.contextRef('main', 'r1.1.1')).toEqual(ref)
  expect(await get(key)).toEqual({ code: 'UNAVAILABLE' })
  await slice.catchUp(key)
  const restored = await get(key)
  expect('bytes' in restored && new TextDecoder().decode(restored.bytes)).toBe(text)
  expect(
    owners.inherit(key, 'child', principal, cut) && owners.activateFork(key, 'child', principal, cut),
  ).toBe(true)
  const child = await open('child', { key, boundarySeq: cut })
  child.preset.model.maxTokens = 512
  await slice.catchUp('child')
  expect('bytes' in (await get('child'))).toBe(true)
  const references = (child as HostSession).referenceSessions!
  expect((await references.search('Retrieve evidence')).items.map((item) => item.id)).toEqual([key])
  expect((await references.read(key)).text).toContain('Retrieve evidence')
  await expect(references.read('sibling')).rejects.toThrow('permission')
  const q = {
    session: 'child',
    lane: 'main',
    incarnation: child.d.log.contextIdentity!.incarnation,
    cut: child.lastSeq,
    purpose: 'send' as const,
  }
  const snap = await auth.resolveAuthSnapshot(q)
  const dep = {
    origin: { session: key, incarnation: ref!.origin.incarnation, lane: 'main' },
    requiredSeq: cut,
  }
  const decide = (seq: number, session = key) =>
    auth.historyAuthorizer.authorize(
      snap.ctx,
      [{ ...dep, origin: { ...dep.origin, session }, requiredSeq: seq }],
      snap.snapshot,
    )
  const original = decide(cut)
  expect(original.allow).toBe(true)
  expect(decide(cut + 1).allow).toBe(false)
  const sibling = 'sibling'
  expect(
    owners.inherit(key, sibling, principal, cut) && owners.activateFork(key, sibling, principal, cut),
  ).toBe(true)
  const other = await open(sibling, { key, boundarySeq: cut })
  const siblingDep = {
    origin: { session: sibling, incarnation: other.d.log.contextIdentity!.incarnation, lane: 'main' },
    requiredSeq: other.lastSeq,
  }
  expect(auth.historyAuthorizer.authorize(snap.ctx, [siblingDep], snap.snapshot).allow).toBe(false)
  const spawned = await resumed.d.log.forkInto(cut, 'spawned', {
    actor: resumed.d.actor,
    lane: 'main',
    preset: resumed.preset.name,
    writerRunId: 'spawn-writer',
    agnesVersion: 'test',
    resolvedProfileHash: null,
    delegation: { kind: 'spawn', creationId: 'spawn', rootTaskId: 'task', generationDepth: 1 },
  })
  try {
    bind('spawned')
    expect(
      owners.inherit(key, 'spawned', principal, cut) && owners.activateFork(key, 'spawned', principal, cut),
    ).toBe(true)
    const snapSpawn = await auth.resolveAuthSnapshot({
      ...q,
      session: 'spawned',
      incarnation: spawned.contextIdentity!.incarnation,
      cut: spawned.lastSeq,
    })
    expect(auth.historyAuthorizer.authorize(snapSpawn.ctx, [dep], snapSpawn.snapshot).allow).toBe(false)
  } finally {
    await spawned.close()
  }
  const delegation = { kind: 'spawn' as const, creationId: 'fresh', rootTaskId: key, generationDepth: 1 }
  await storage.ensureRootScope(key, 10000000n)
  await storage.createDelegatedChild({
    childKey: 'fresh',
    parentKey: key,
    rootTaskId: key,
    creationId: 'fresh',
    workspaceId,
    runtimeOwnerSessionKey: key,
    kind: 'spawn',
    generationDepth: 1,
    generationLimit: 3,
    maxFanOut: 10,
    inputHash: 'fresh',
    inputText: 'test',
    cwd: root,
    actorId: principal,
    isolation: 'shared',
    treeCapMicro: 10000000n,
    childCapMicro: null,
    writerRunId: 'creator',
    fresh: true,
    boundarySeq: cut,
    contextPipeline: pins,
  })

  expect(owners.bindNew('fresh', principal) && owners.activateNew('fresh', principal)).toBe(true)
  const freshBinding = host.acceptWorkspaceBinding(bind('fresh'), 'fresh')
  const fresh = await host.createSession({
    key: 'fresh',
    binding: freshBinding,
    delegation,
    context: { ...workerHistoryContext(root, '@agnes/daemon', storage, freshBinding), pins },
  })
  const freshSnap = await auth.resolveAuthSnapshot({
    ...q,
    session: 'fresh',
    incarnation: fresh.d.log.contextIdentity!.incarnation,
    cut: fresh.lastSeq,
  })
  expect(auth.historyAuthorizer.authorize(freshSnap.ctx, [dep], freshSnap.snapshot).allow).toBe(false)
  expect(owners.bindNew('legacy', principal) && owners.activateNew('legacy', principal)).toBe(true)
  const legacy = await host.createSession({
    key: 'legacy',
    binding: host.acceptWorkspaceBinding(bind('legacy'), 'legacy'),
  })
  const legacyStart = (await legacy.scan({ type: 'session/start', limit: 1 }))[0]!
  const legacyCut = legacy.lastSeq
  expect(
    owners.inherit('legacy', 'mixed', principal, legacyCut) &&
      owners.activateFork('legacy', 'mixed', principal, legacyCut),
  ).toBe(true)
  const mixed = await open('mixed', { key: 'legacy', boundarySeq: legacyCut })
  const mixedSnap = await auth.resolveAuthSnapshot({
    ...q,
    session: 'mixed',
    incarnation: mixed.d.log.contextIdentity!.incarnation,
    cut: mixed.lastSeq,
  })
  expect(
    auth.historyAuthorizer.authorize(
      mixedSnap.ctx,
      [
        {
          origin: { session: 'legacy', incarnation: legacyStart.id, lane: 'main' },
          requiredSeq: legacyCut,
        },
      ],
      mixedSnap.snapshot,
    ).allow,
  ).toBe(true)
  const inheritedBytes = await get('child')
  expect('bytes' in inheritedBytes).toBe(true)
  let revokedAtDispatch = false
  f.atNextDispatch(() => {
    tables
      .table('workspace_bindings')
      .exec('UPDATE workspace_bindings SET revision=revision+1 WHERE session_key=?', ['child'])

    revokedAtDispatch = true
  })
  const prior = f.sendCount()
  await child.enqueue('next-turn', {
    content: [{ type: 'text', text: 'Please explain the earlier evidence.' }],
    actor: child.d.actor,
  })
  await child.run({ until: 'turn-end', signal: new AbortController().signal }).catch((error) => {
    if (!revokedAtDispatch) throw error
  })
  expect(f.sendCount()).toBe(prior)
  expect(revokedAtDispatch).toBe(true)
  expect('current' in inheritedBytes && inheritedBytes.current()).toBe(false)
  expect(snap.refresh()).toBe(false)
  expect(decide(cut).allow).toBe(false)
  const rebound = await auth.resolveAuthSnapshot(q)
  expect(auth.historyAuthorizer.authorize(rebound.ctx, [dep], rebound.snapshot)).not.toEqual(original)
  await expect(auth.resolveAuthSnapshot({ ...q, purpose: 'audit' })).rejects.toThrow()
  tables
    .table('session_principal_ownership')
    .exec('UPDATE session_principal_ownership SET principal_id=? WHERE session_id=?', ['new-owner', key])
  expect(rebound.refresh()).toBe(false)
  await slice.catchUp('child')
  await expect(get('child')).rejects.toThrow('authority')
}

it('publishes a sanitized receipt, reads its committed spill after projection and recovers its ref and fork cut', async () => {
  const f = fixture()
  try {
    await f.boot()
    const result = await retrieve(f)
    const { s, run } = result
    const { root, storage } = f
    await checkRpc(f, async () => {
      const before = s.lastSeq
      expect((await run('Explain the historical evidence.')).reason).toBe('completed')
      expect(s.lastSeq).toBeGreaterThan(before)
    })
    const reads = reader(f)
    const { get, slice, auth } = reads
    let cut: number
    try {
      expect(await get(key)).toEqual({ code: 'UNAVAILABLE' })
      await slice.catchUp(key)
      const ledger = new DatabaseSync(join(root, 'sessions.db'))
      try {
        expect(await collectContextSpills(root, ledger, Number.MAX_SAFE_INTEGER)).toBe(0)
      } finally {
        ledger.close()
      }
      const receipts = await storage.scanIntegrity(key, { fromSeq: 1, toSeq: s.lastSeq, limit: 500 })
      const receipt = receipts
        .map((r) => r.event)
        .find((event) => sessionArtifactRoots(event, 'committed-spill').length)!
      expect(sessionArtifactRoots(receipt, 'committed-spill').map((root) => root.artifact.sha256)).toEqual([
        sha,
      ])
      expect(s.d.log.contextRef('main', 'r1.1.2')).toMatchObject({
        objectDigest: partialSha,
        byteBounds: [0, 7],
      })
      const read = await get(key)
      expect('bytes' in read && new TextDecoder().decode(read.bytes)).toBe(text)
      expect((await run('Please read the tail.')).reason).toBe('completed')
      const start = s
        .surface()
        .find(
          (n) =>
            n.kind === 'user' && JSON.stringify(n.event.data).includes('Explain the historical evidence.'),
        )!
      s.preset.model.maxTokens = 512
      s.compaction = new CompactionRunner({
        onCompact: async () => undefined,
        engine: {
          shouldCompact: () => false,
          async compact(input) {
            return {
              kind: 'replacement',
              mode: 'summary',
              range: [
                start.seq,
                input.conversation.find((n) => n.seq > start.seq && n.kind === 'assistant')!.seq,
              ],
              text: 'This is the earlier evidence [1].',
            }
          },
        },
      })
      await s.requestCompaction({ actor: s.d.actor, admissionId: 'compact' })
      await s.runCompaction()
      expect(await s.scan({ type: 'x/core/context-summary', limit: 1 })).toHaveLength(1)
      await s.run({ until: 'turn-end', signal: new AbortController().signal })
      cut = s.lastSeq
    } finally {
      slice.close()
      auth.close()
    }
    await f.restart()
    const cold = reader(f)
    try {
      await verifyBranches(f, cut, result, cold)
    } finally {
      cold.slice.close()
      cold.auth.close()
    }
  } finally {
    await f.close()
  }
}, 30_000)

it('pages the bundled history tool across calls and Host reopen and audits its authenticated scope', async () => {
  const f = fixture(true)
  const endpoint = new LocalEndpoint({ clock: Date.now, principalId: principal })
  try {
    await f.boot()
    const { s, ref: issued } = await retrieve(f)
    type QueryArgs =
      | Record<string, unknown>
      | ((wire: Parameters<Provider['infer']>[0]) => Record<string, unknown>)
    async function query(session: typeof s, name: string, args: QueryArgs) {
      const before = session.lastSeq
      if (typeof args === 'function') f.atNextDispatch((wire) => f.selectTool(name, args(wire)))
      else f.selectTool(name, args)
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'Read the historical evidence.' }],
      })
      const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(outcome.reason, JSON.stringify(outcome)).toBe('completed')
      const [receipt] = await session.scan({
        type: 'tool/result',
        fromSeq: before + 1,
        order: 'desc',
        limit: 1,
      })
      const body = receipt?.data as { content: { text: string }[]; isError: boolean }
      expect(body, JSON.stringify(body)).toMatchObject({ isError: false })
      return body.content[0]!.text
    }
    async function page(session: typeof s, args: QueryArgs) {
      return JSON.parse(await query(session, 'session_ref_read', args)) as {
        ok: boolean
        text: string
        cursor: string
        pageBounds: number[]
      }
    }
    const firstArgs = { ref: '', mode: 'snapshot', pageBytes: 64 }
    let evidence = ''
    const first = await page(s, (wire) => {
      evidence =
        wire.messages
          .filter((message) => message.role === 'tool_result')
          .flatMap((message) => message.content)
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .find((body) => body.includes(text)) ?? ''
      const hint = evidence
        .split('\n')
        .find((line) => line.includes('session_ref_read') && line.includes('snapshot'))
      firstArgs.ref = hint?.match(/\br1\.[0-9a-z]+\.\d+\b/)?.[0] ?? ''
      return firstArgs
    })
    expect(evidence).toContain(text)
    expect(evidence).not.toContain(`artifact://${sha}`)
    expect(firstArgs.ref).toBe('r1.1.1')
    expect(s.d.log.contextRef(s.lane, firstArgs.ref)).toEqual(issued)
    expect(evidence).toContain('session_ref_read')
    expect(evidence).toContain('snapshot')
    expect(first).toMatchObject({
      ok: true,
      resolvedRef: firstArgs.ref,
      version: issued.version,
      pageBounds: [0, 64],
      text: text.slice(0, 64),
    })
    const second = await page(s, { cursor: first.cursor })
    expect(second).toMatchObject({ ok: true, pageBounds: [64, 128], text: text.slice(64, 128) })
    await f.restart()
    const reopened = await f.open(key)
    const fresh = await page(reopened, firstArgs)
    expect(await page(reopened, { cursor: fresh.cursor })).toMatchObject({ ok: true, text: second.text })
    const [firstUser] = await reopened.scan({ type: 'user/message', limit: 1 })
    expect(await query(reopened, 'session_event_read', { sessionId: key, seq: firstUser!.seq })).toContain(
      'Retrieve evidence',
    )
    let revokeDuringQuery = false
    const admin = createAppServerAdmin({
      home: f.root,
      dataDir: f.root,
      profileDir: f.root,
      resolveProfile: async () => {
        throw Error('unused')
      },
      workspaces: async () => {
        if (revokeDuringQuery) {
          revokeDuringQuery = false
          f.tables
            .table('session_principal_ownership')
            .exec('UPDATE session_principal_ownership SET principal_id=? WHERE session_id=?', [
              'another',
              key,
            ])
        }
        return { items: [{ path: f.root, available: true }] }
      },
      historyAuditView: createHistoryAuditResolver(f.root, f.storage, f.owners, {
        sessionPath: f.sessionPath,
      }),
    })
    const appKey = randomBytes(32).toString('hex')
    const clientId = 'bundled-app:history-integration'
    endpoint.register(
      'initialize',
      authGate(
        endpoint,
        {
          config: { transport: 'unix', bundledAppKey: appKey },
          clock: Date.now,
          nonces: { consume: () => false },
        },
        async (_params, caller) => {
          caller.conn.initialized = true
          return { protocolVersion: 1 }
        },
      ),
    )
    expect(
      await endpoint.handle({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          _meta: {
            'ai.agnes.harness': {
              clientId,
              auth: { kind: 'local', bundledApp: bundledAppProof(appKey, clientId) },
            },
          },
        },
      }),
    ).toMatchObject({ result: { protocolVersion: 1 } })
    endpoint.conn.attached.set(key, {
      cursor: { fromSeq: 1, generation: 1 },
      filter: { lanes: ['main'], preview: false, acpUpdates: false },
    })
    registerAppServerAdmin(endpoint, admin, localPackageAdminAuthority(['packages.read']))
    const search = (id: number) =>
      endpoint.handle({
        jsonrpc: '2.0',
        id,
        method: '_agnes/v1/admin.history.search',
        params: { query: 'Retrieve evidence', title: '', workspace: '' },
      })
    expect(await search(1)).toMatchObject({
      result: { items: [expect.objectContaining({ sessionId: key })] },
    })
    const controller = new AbortController()
    const sample = watch(f.root, { persistent: false }, () => {})
    sample.close()
    const closeWatch = vi.spyOn(Object.getPrototypeOf(sample) as typeof sample, 'close')
    const closeDb = vi.spyOn(DatabaseSync.prototype, 'close')
    const read = f.storage.scanIntegrity.bind(f.storage)
    let pages = 0
    const shortPages = vi.spyOn(f.storage, 'scanIntegrity').mockImplementation(async (key, q) => {
      const page = await read(key, { ...q, limit: 1 })
      if (++pages === 2) controller.abort()
      return page
    })
    try {
      const resolve = createHistoryAuditResolver(f.root, f.storage, f.owners, { sessionPath: f.sessionPath })
      await expect(
        resolve({ conn: endpoint.conn, clock: Date.now, signal: controller.signal }),
      ).rejects.toThrow()
      expect(pages).toBe(2)
      expect(closeWatch).toHaveBeenCalled()
      expect(closeDb).toHaveBeenCalled()
    } finally {
      shortPages.mockRestore()
      closeWatch.mockRestore()
      closeDb.mockRestore()
    }
    const reader = reopened.d.bindHistoryTool?.(
      reopened.d.log,
      reopened.lane,
      'session_ref_read',
      new AbortController().signal,
    ).refReader
    if (!reader) throw Error('expected the bound history reader')
    const live = await reader.first(firstArgs.ref, 'snapshot', firstArgs.pageBytes)
    if (!live.ok || !live.cursor) throw Error('expected another page before revocation')
    // The directory asks for workspaces after the RPC has acquired its live audit view.
    revokeDuringQuery = true
    expect(await search(2)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(revokeDuringQuery).toBe(false)
    expect(await search(3)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(await reader.next(live.cursor)).toEqual({ ok: false, code: 'DENIED' })
    expect(await reader.first(firstArgs.ref, 'snapshot')).toEqual({ ok: false, code: 'DENIED' })
  } finally {
    await endpoint.close()
    await f.close()
  }
}, 30_000)
