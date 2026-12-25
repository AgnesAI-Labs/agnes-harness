import { describe, expect, expectTypeOf, it } from 'vitest'
import { ContentBlock as ContentBlockSchema } from '../gen/ts/session-v1.js'
import type {
  AppServerParams as StandaloneParams,
  AppServerResult as StandaloneResult,
} from '../gen/types/app-server.js'
import {
  type AppServerParams,
  type AppServerResult,
  attachmentLink,
  canAccessResourceControl,
  fromAcpPrompt,
  type ManagedInputCountParams,
  type ManagedInputCountResult,
  METHOD_TIERS,
  METHODS,
  type SessionJob,
  type SessionWorkspaceChangeSummaryParams,
  type SessionWorkspaceChangeSummaryResult,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  type SessionWorkspaceListResult,
  toAcpPrompt,
  UI_PROJECTION_MAX_BYTES,
  type ValidationError,
  validateAgainst,
  validateMethod,
  validateUserAttachments,
} from '../src/index.js'

// One ledger row shaped exactly as EventEnvelope demands. `_agnes/v1/session.event` carries a whole
// row inside its params, so the row has to be spelled out here rather than reduced to a stub.
const ledgerRow = {
  seq: 5,
  ts: '2026-09-07T00:00:00Z',
  id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
  type: 'user/message',
  data: { content: [{ type: 'text', text: 'hi' }] },
  actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
  origin: 'principal',
  trust: 'trusted',
}
const harnessMeta = {
  promptTurnId: '5',
  eventSequence: 5,
  generation: 1,
  lane: 'main',
  phase: 'event',
}

// Every rejection below is asserted on *which* check fired, not merely on `ok === false`. A negative
// that only pins "something went wrong" stays green when the schema starts refusing for an unrelated
// reason — a dropped constraint elsewhere in the same object reads exactly the same from the outside.
function errorsOf(r: ReturnType<typeof validateMethod>): ValidationError[] {
  if (r.ok) throw new Error('expected the payload to be rejected, but it validated')
  return r.errors
}

describe('methods (I1 set)', () => {
  it('uses a closed owner input count request and a bounded integer response', () => {
    const method = '_agnes/v1/managedInput.count'
    const params = {} satisfies ManagedInputCountParams
    expect(METHODS[method]).toMatchObject({ kind: 'request', direction: 'c2s' })
    expect(METHOD_TIERS[method]).toBe('admin')
    expect(validateMethod(method, 'params', params).ok).toBe(true)
    for (const invalid of [{ sessionId: 'owned' }, { owner: 'plugin' }, [], null])
      expect(validateMethod(method, 'params', invalid).ok).toBe(false)
    for (const count of [0, 256, 512]) {
      const result = { count } satisfies ManagedInputCountResult
      expect(validateMethod(method, 'result', result).ok).toBe(true)
    }
    for (const invalid of [
      {},
      { count: 2, inputs: [] },
      { count: -1 },
      { count: 513 },
      { count: 1.5 },
      { count: '1' },
    ])
      expect(validateMethod(method, 'result', invalid).ok).toBe(false)
  })

  it('accepts a standalone memory deletion and preserves legacy memory management', () => {
    const method = '_agnes/v1/admin.memory'
    const deleteFile = { path: 'prefs.md', baseHash: '0'.repeat(64) }
    for (const request of [{ cwd: '.' }, { cwd: '.', file: 'prefs.md' }, { cwd: '.', deleteFile }])
      expect(validateMethod(method, 'params', request).ok).toBe(true)
    expect(validateMethod(method, 'params', { cwd: '.', deleteFile, settings: {} }).ok).toBe(false)
  })

  it('accepts profile decision invalidation and refuses decision payloads on that notice', () => {
    const notice = {
      kind: 'decisions_changed',
      at: '2026-10-17T00:00:00Z',
      detail: { profile: 'default', principal: { id: 'operator', org: 'local' } },
    }
    expect(validateMethod('_agnes/v1/daemon.notice', 'params', notice).ok).toBe(true)
    for (const field of ['decisions', 'id', 'prompt', 'subject', 'response', 'count'])
      expect(
        validateMethod('_agnes/v1/daemon.notice', 'params', {
          ...notice,
          detail: { ...notice.detail, [field]: 'private' },
        }).ok,
        field,
      ).toBe(false)
    expect(
      validateMethod('_agnes/v1/daemon.notice', 'params', {
        ...notice,
        detail: { profile: 'default' },
      }).ok,
    ).toBe(false)
  })

  it('accepts optional runtime diagnostics without changing the legacy request', () => {
    for (const params of [{}, { runtimeLog: true }, { runtimeLog: false }])
      expect(validateMethod('_agnes/v1/diagnostics.collect', 'params', params)?.ok).toBe(true)
    expect(validateMethod('_agnes/v1/diagnostics.collect', 'params', { runtimeLog: 'yes' })?.ok).toBe(false)
  })

  it('carries file originals through standard ACP embedded resources and the submit envelope', () => {
    const blocks = [
      { type: 'file' as const, name: '资料 #%../video.mp4', mimeType: 'video/mp4', data: 'AAAAAA==' },
    ]
    const prompt = toAcpPrompt(blocks)
    expect(validateMethod('session/prompt', 'params', { sessionId: 's', prompt }).ok).toBe(true)
    expect(fromAcpPrompt(prompt)).toEqual(blocks)
    const embedded = fromAcpPrompt([
      {
        type: 'resource',
        resource: { uri: 'file:///报告.txt', text: '正文 🐇', mimeType: ' text/plain; charset=utf-8 ' },
      },
      { type: 'resource', resource: { uri: 'https://test.invalid/video', blob: '', mimeType: null } },
    ])
    expect(embedded).toEqual([
      {
        type: 'file',
        name: 'file:///报告.txt',
        mimeType: 'text/plain',
        data: Buffer.from('正文 🐇').toString('base64'),
      },
      { type: 'file', name: 'https://test.invalid/video', mimeType: 'application/octet-stream', data: '' },
    ])
    expect(() => validateUserAttachments(embedded)).not.toThrow()
    const stored = attachmentLink({ sha256: 'b'.repeat(64), size: 3, mime: 'text/plain' }, 'report.txt', {
      receiptId: '00000000-0000-4000-8000-000000000001',
    })
    const submit = (content: unknown[]) =>
      validateMethod('_agnes/v1/submit', 'params', {
        clientId: 'protocol-test',
        kind: 'followUp',
        commandId: 'c',
        payload: { sessionId: 's', content },
      })
    expect(submit([stored]).ok).toBe(true)
    expect(fromAcpPrompt(toAcpPrompt([stored]))).toEqual([stored])
    expect(
      validateMethod('session/prompt', 'params', { sessionId: 's', prompt: toAcpPrompt([stored]) }).ok,
    ).toBe(true)
    expect(
      validateAgainst(ContentBlockSchema, {
        ...stored,
        attachment: { artifact: { ...stored.attachment.artifact, size: -1 } },
      }).ok,
    ).toBe(false)
    expect(JSON.stringify(stored)).not.toContain('base64')
    const uploaded = {
      type: 'resource_link' as const,
      name: '../contract.pdf',
      mimeType: 'application/pdf',
      uri: `agnes-upload://${'a'.repeat(64)}/${'b'.repeat(64)}/536870912/00000000-0000-4000-8000-000000000001`,
    }
    expect(() => validateUserAttachments([uploaded])).not.toThrow()
    expect(fromAcpPrompt(toAcpPrompt([uploaded]))).toEqual([uploaded])
    for (const block of [
      { ...uploaded, uri: uploaded.uri.replace('536870912', '9007199254740992') },
      { ...uploaded, name: 'bad\nname' },
      { ...uploaded, mimeType: 'bad' },
    ])
      expect(() => validateUserAttachments([block])).toThrow('invalid')
    expect(() => validateUserAttachments(Array.from({ length: 51 }, () => uploaded))).toThrow(
      'ATTACHMENT_COUNT',
    )
    expect(
      validateMethod('_agnes/v1/submit', 'params', {
        clientId: 'protocol-test',
        kind: 'followUp',
        commandId: 'c',
        payload: { sessionId: 's', content: blocks },
      }).ok,
    ).toBe(true)
    expect(() =>
      fromAcpPrompt([
        { type: 'resource', resource: { uri: 'agnes-attachment:%ZZ', blob: '', mimeType: 'text/plain' } },
      ]),
    ).toThrow()
  })
  it('lists the I1 methods with kind and direction', () => {
    expect(Object.keys(METHODS).sort()).toEqual(
      [
        '_agnes/v1/additiveUi.approve',
        '_agnes/v1/additiveUi.confirm',
        '_agnes/v1/additiveUi.list',
        '_agnes/v1/additiveUi.preview',
        '_agnes/v1/additiveUi.revoke',
        '_agnes/v1/admin.feedback',
        '_agnes/v1/admin.triggers',
        '_agnes/v1/admin.managedWorkspaces.list',
        '_agnes/v1/admin.managedWorkspaces.grant',
        '_agnes/v1/admin.managedWorkspaces.revoke',
        '_agnes/v1/agents.resolve',
        '_agnes/v1/applications.adopt',
        '_agnes/v1/applications.clear',
        '_agnes/v1/applications.get',
        '_agnes/v1/applications.preview',
        '_agnes/v1/plugins.config.get',
        '_agnes/v1/plugins.config.validate',
        '_agnes/v1/plugins.config.save',
        '_agnes/v1/profile.decisions.answer',
        '_agnes/v1/profile.decisions.list',
        '_agnes/v1/session.control',
        '_agnes/v1/session.controls',
        '_agnes/v1/ui.action',
        '_agnes/v1/ui.read',
        '_agnes/v1/ui.refresh',
        '_agnes/v1/autoReview.get',
        '_agnes/v1/autoReview.save',
        '_agnes/v1/channels.catalog',
        '_agnes/v1/channels.pairing',
        '_agnes/v1/channels.auth.start',
        '_agnes/v1/channels.auth.poll',
        '_agnes/v1/channels.auth.submitCode',
        '_agnes/v1/channels.auth.cancel',
        '_agnes/v1/session.channels.list',
        '_agnes/v1/session.channels.bind',
        '_agnes/v1/session.channels.update',
        '_agnes/v1/session.channels.unbind',
        '_agnes/v1/systemPrompt.get',
        '_agnes/v1/systemPrompt.save',
        '_agnes/v1/session.share.create',
        '_agnes/v1/session.share.open',
        '_agnes/v1/session.share.revoke',
        '_agnes/v1/session.share.audit',
        '_agnes/v1/session.resumePermission',
        '_agnes/v1/session.promptWithPermission',
        '_agnes/v1/session.treeUsage',
        '_agnes/v1/session.factChain',
        '_agnes/v1/managedInput.list',
        '_agnes/v1/managedInput.count',
        '_agnes/v1/managedInput.get',
        '_agnes/v1/managedInput.decide',
        '_agnes/v1/trace.request',
        '_agnes/v1/trace.clear',
        '_agnes/v1/admin.credentials.list',
        '_agnes/v1/admin.cloud.authorize',
        '_agnes/v1/admin.credentials.create',
        '_agnes/v1/admin.credentials.set',
        '_agnes/v1/admin.credentials.rename',
        '_agnes/v1/admin.credentials.delete',
        '_agnes/v1/admin.bundles.get',
        '_agnes/v1/admin.bundles.save',
        '_agnes/v1/admin.composition.get',
        '_agnes/v1/admin.search.get',
        '_agnes/v1/admin.search.save',
        '_agnes/v1/admin.search.test',
        '_agnes/v1/admin.context',
        '_agnes/v1/admin.memory',
        '_agnes/v1/admin.observability',
        '_agnes/v1/admin.telemetry',
        '_agnes/v1/admin.history.search',
        '_agnes/v1/admin.history.searchCancelable',
        '_agnes/v1/admin.history.cancel',
        '_agnes/v1/admin.plan',
        '_agnes/v1/admin.mcp.oauth.get',
        '_agnes/v1/admin.mcp.oauth.complete',
        '_agnes/v1/admin.mcp.oauth.refresh',
        '_agnes/v1/admin.mcp.oauth.logout',

        '_agnes/v1/apis.list',
        '_agnes/v1/approval.decide',
        '_agnes/v1/decision.list',
        '_agnes/v1/approval.withdraw',
        '_agnes/v1/approvalGrants.list',
        '_agnes/v1/approvalGrants.forSession',
        '_agnes/v1/approvalGrants.revoke',
        '_agnes/v1/approvalGrants.revokeForSession',
        '_agnes/v1/artifact.job.status',
        '_agnes/v1/artifact.read',
        '_agnes/v1/auth.claim',
        '_agnes/v1/clientModules.callEffect',
        '_agnes/v1/clientModules.callService',
        '_agnes/v1/clientModules.frontendPublication',
        '_agnes/v1/clientModules.handoff',
        '_agnes/v1/clientModules.list',
        '_agnes/v1/clientModules.listAdditive',
        '_agnes/v1/clientModules.read',
        '_agnes/v1/clientModules.uiEntries',
        '_agnes/v1/computerUse.doctor',
        '_agnes/v1/runtime.version.get',
        '_agnes/v1/runtime.update.check',
        '_agnes/v1/doctor.run',
        '_agnes/v1/computerUse.operation.cancel',
        '_agnes/v1/computerUse.operation.start',
        '_agnes/v1/computerUse.operation.status',
        '_agnes/v1/computerUse.permissions.grant',
        '_agnes/v1/computerUse.permissions.status',
        '_agnes/v1/computerUse.status',
        '_agnes/v1/config.account',
        '_agnes/v1/config.childEngines.get',
        '_agnes/v1/config.childEngines.save',
        '_agnes/v1/config.modelSlots.get',
        '_agnes/v1/config.modelSlots.save',
        '_agnes/v1/config.get',
        '_agnes/v1/config.oauth',
        '_agnes/v1/config.providers',
        '_agnes/v1/config.save',
        '_agnes/v1/config.test',
        '_agnes/v1/daemon.notice',
        '_agnes/v1/diagnostics.export',
        '_agnes/v1/diagnostics.collect',
        '_agnes/v1/diagnostics.events',
        '_agnes/v1/directory.upsert',
        '_agnes/v1/ext.ui.response',
        '_agnes/v1/extension.ack',
        '_agnes/v1/extension.call',
        '_agnes/v1/extension.callScoped',
        '_agnes/v1/extension.readOperation',
        '_agnes/v1/extension.wakes.enqueue',
        '_agnes/v1/extension.wakes.read',
        '_agnes/v1/jobs.cancel',
        '_agnes/v1/jobs.enqueue',
        '_agnes/v1/jobs.poll',
        '_agnes/v1/mcp.servers.create',
        '_agnes/v1/mcp.servers.disable',
        '_agnes/v1/mcp.servers.enable',
        '_agnes/v1/mcp.servers.get',
        '_agnes/v1/mcp.servers.list',
        '_agnes/v1/mcp.servers.oauth.signOut',
        '_agnes/v1/mcp.servers.oauth.status',
        '_agnes/v1/mcp.servers.oauth.status.set',
        '_agnes/v1/mcp.servers.reconnect',
        '_agnes/v1/mcp.servers.remove',
        '_agnes/v1/mcp.servers.status',
        '_agnes/v1/mcp.servers.test',
        '_agnes/v1/mcp.servers.tools.list',
        '_agnes/v1/mcp.servers.trust.set',
        '_agnes/v1/mcp.servers.update',
        '_agnes/v1/packages.catalog.get',
        '_agnes/v1/plugins.candidates.list',
        '_agnes/v1/plugins.candidates.show',
        '_agnes/v1/plugins.candidates.create',
        '_agnes/v1/plugins.candidates.write',
        '_agnes/v1/plugins.candidates.test',
        '_agnes/v1/plugins.candidates.submit',
        '_agnes/v1/plugins.candidates.approve',
        '_agnes/v1/plugins.candidates.reject',
        '_agnes/v1/packages.catalog.list',
        '_agnes/v1/packages.catalog.refresh',
        '_agnes/v1/packages.disable',
        '_agnes/v1/packages.docs.get',
        '_agnes/v1/packages.enable',
        '_agnes/v1/packages.inspect',
        '_agnes/v1/packages.install',
        '_agnes/v1/packages.list',
        '_agnes/v1/packages.modelUsage',
        '_agnes/v1/packages.operation.cancel',
        '_agnes/v1/packages.operation.get',
        '_agnes/v1/packages.pins.inspect',
        '_agnes/v1/packages.pins.release',
        '_agnes/v1/packages.provenance',
        '_agnes/v1/packages.sourcePolicy',
        '_agnes/v1/packages.remove',
        '_agnes/v1/packages.rollback',
        '_agnes/v1/packages.skillImport',
        '_agnes/v1/packages.trust',
        '_agnes/v1/packages.trustWorkspace',
        '_agnes/v1/packages.untrust',
        '_agnes/v1/packages.update',
        '_agnes/v1/participant.join',
        '_agnes/v1/participant.leave',
        '_agnes/v1/participant.list',
        '_agnes/v1/plugins.generations',
        '_agnes/v1/plugins.publicationStatus',
        '_agnes/v1/plugins.tree.apply',
        '_agnes/v1/plugins.tree.get',
        '_agnes/v1/plugins.tree.list',
        '_agnes/v1/plugins.tree.rollback',
        '_agnes/v1/resources.desired.set',
        '_agnes/v1/resources.get',
        '_agnes/v1/resources.list',
        '_agnes/v1/resources.operation.cancel',
        '_agnes/v1/resources.operation.get',
        '_agnes/v1/schedules.archive',
        '_agnes/v1/schedules.control',
        '_agnes/v1/schedules.history',
        '_agnes/v1/schedules.list',
        '_agnes/v1/schedules.receipt',
        '_agnes/v1/schedules.upsert',
        '_agnes/v1/session.archive',
        '_agnes/v1/session.attach',
        '_agnes/session/btw',
        '_agnes/v1/session.btw',
        '_agnes/v1/session.refine',
        '_agnes/v1/session.refine.rollback',
        '_agnes/v1/session.refine.save',
        '_agnes/v1/session.voice.transcribe',
        '_agnes/v1/session.voice.speak',
        '_agnes/v1/session.bookmarks.set',
        '_agnes/v1/session.budget',
        '_agnes/v1/session.deliverables',
        '_agnes/v1/session.navigationCards',
        '_agnes/v1/session.detach',
        '_agnes/v1/session.event',
        '_agnes/v1/session.loading',
        '_agnes/v1/session.loadingCancel',
        '_agnes/v1/session.open',
        '_agnes/v1/session.pin',
        '_agnes/v1/session.fileUpload',
        '_agnes/v1/session.fork',
        '_agnes/v1/session.activity',
        '_agnes/v1/session.groups',
        '_agnes/v1/session.list',
        '_agnes/v1/session.preview',
        '_agnes/v1/session.projectUI',
        '_agnes/v1/session.projectUIHistory',
        '_agnes/v1/session.projectUIOpening',
        '_agnes/v1/session.projectUIPatch',
        '_agnes/v1/session.readToolDetail',
        '_agnes/v1/session.rename',
        '_agnes/v1/session.setModel',
        '_agnes/v1/session.setPreset',
        '_agnes/v1/session.setYolo',
        '_agnes/v1/session.setToolFilter',
        '_agnes/v1/session.revealWorkspace',
        '_agnes/v1/session.runtime',
        '_agnes/v1/session.integrity',
        '_agnes/v1/session.view',
        '_agnes/v1/session.tools',
        '_agnes/v1/session.jobs.read',
        '_agnes/v1/session.jobs.readIfChanged',
        '_agnes/v1/session.jobs.control',
        '_agnes/v1/session.workspace.list',
        '_agnes/v1/session.workspace.listBatch',
        '_agnes/v1/session.workspace.browse',
        '_agnes/v1/session.read.cancel',
        '_agnes/v1/session.references.search',
        '_agnes/v1/session.references.searchCancelable',
        '_agnes/v1/session.references.cancel',
        '_agnes/v1/session.workspace.read',
        '_agnes/v1/session.workspace.readIfChanged',
        '_agnes/v1/session.workspace.changes',
        '_agnes/v1/session.workspace.changeSummary',
        '_agnes/v1/session.undo.preview',
        '_agnes/v1/session.undo',
        '_agnes/v1/sessionSelection.defaults.get',
        '_agnes/v1/sessionSelection.defaults.save',
        '_agnes/v1/sessionSelection.loops',
        '_agnes/v1/sessionSelection.modelAdapters',
        '_agnes/v1/sessionSelection.reloadLocal',
        '_agnes/v1/sessionSelection.runtime',
        '_agnes/v1/sessions.migrate',
        '_agnes/v1/skills.priority.set',
        '_agnes/v1/skills.refresh',
        '_agnes/v1/skills.remove',
        '_agnes/v1/skills.trust.set',
        '_agnes/v1/skins.list',
        '_agnes/v1/skins.read',
        '_agnes/v1/skins.select',
        '_agnes/v1/submit',
        '_agnes/v1/submit.ack',
        '_agnes/v1/pluginRuntime.status',
        '_agnes/v1/superagent.sessions.upgrade',
        '_agnes/v1/pluginStreams.endpoint',
        '_agnes/v1/surfaces.mounts',
        '_agnes/v1/voice.status',
        '_agnes/v1/voice.settings.get',
        '_agnes/v1/voice.settings.save',
        '_agnes/v1/refinement.get',
        '_agnes/v1/refinement.models',
        '_agnes/v1/refinement.save',
        '_agnes/v1/refinement.skills',
        '_agnes/v1/workspace.add',
        '_agnes/v1/workspace.ensure',
        '_agnes/v1/workspace.list',
        '_agnes/v1/workspace.reveal',
        '_agnes/v1/workspace.remove',
        'authenticate',
        'initialize',
        'session/cancel',
        'session/load',
        'session/new',
        'session/prompt',
        'session/request_permission',
        'session/set_mode',
        'session/update',
      ].sort(),
    )
    for (const name of [
      '_agnes/v1/admin.history.searchCancelable',
      '_agnes/v1/admin.history.cancel',
    ] as const)
      expect(METHODS[name]).toMatchObject({ kind: 'request', direction: 'c2s' })
    expect(METHODS['_agnes/v1/packages.docs.get']).toMatchObject({
      kind: 'request',
      direction: 'c2s',
      administration: { execution: 'read', permission: 'packages.read', identity: 'none' },
    })
    expect(METHOD_TIERS['_agnes/v1/packages.docs.get']).toBe('admin')
    expect(METHOD_TIERS['_agnes/v1/session.jobs.readIfChanged']).toBe('client')
    expect(METHODS['_agnes/v1/session.jobs.readIfChanged']).toMatchObject({
      kind: 'request',
      direction: 'c2s',
    })
    expect(METHOD_TIERS['_agnes/v1/session.workspace.readIfChanged']).toBe('client')
    expect(METHODS['_agnes/v1/session.workspace.readIfChanged']).toMatchObject({
      kind: 'request',
      direction: 'c2s',
    })
    expect(METHOD_TIERS['_agnes/v1/session.workspace.changeSummary']).toBe('client')
    expect(METHODS['_agnes/v1/session.workspace.changeSummary']).toMatchObject({
      kind: 'request',
      direction: 'c2s',
    })
    expect(METHODS['_agnes/v1/session.integrity']).toMatchObject({ kind: 'request', direction: 'c2s' })
    expect(METHODS['_agnes/v1/session.loading']).toMatchObject({ kind: 'notification', direction: 's2c' })
    expect(METHODS['_agnes/v1/session.loadingCancel']).toMatchObject({
      kind: 'notification',
      direction: 'c2s',
    })
    expect(METHODS['session/cancel']).toMatchObject({ kind: 'notification', direction: 'c2s' })
    expect(METHODS['session/request_permission']).toMatchObject({ kind: 'request', direction: 's2c' })
  })

  it('keeps unknown method names outside the closed method table', () => {
    expect(Object.hasOwn(METHODS, '_agnes/v1/not-a-method')).toBe(false)
  })

  it('keeps summary variants exclusive and the original workspace changes contract strict', () => {
    const summary = '_agnes/v1/session.workspace.changeSummary'
    const changes = '_agnes/v1/session.workspace.changes'
    const params = { sessionId: 's', mode: 'count' } satisfies SessionWorkspaceChangeSummaryParams
    const count = {
      mode: 'count',
      count: 0,
      truncated: false,
      unrecorded: true,
    } satisfies SessionWorkspaceChangeSummaryResult
    const marks = {
      ...count,
      mode: 'marks',
      count: 1,
      files: [{ path: 'report.md', kind: 'modified', added: 0 }],
    } satisfies SessionWorkspaceChangeSummaryResult
    expect(validateMethod(changes, 'params', { sessionId: params.sessionId }).ok).toBe(true)
    expect(validateMethod(changes, 'params', params).ok).toBe(false)
    expect(validateMethod(summary, 'params', params).ok).toBe(true)
    for (const result of [count, { ...marks, count: 0, files: [] }, marks])
      expect(validateMethod(summary, 'result', result).ok).toBe(true)
    for (const result of [count, marks]) expect(validateMethod(changes, 'result', result).ok).toBe(false)
  })

  it('registers the bounded batch as a separate client request and preserves the single-directory contract', () => {
    const batch = '_agnes/v1/session.workspace.listBatch'
    const list = '_agnes/v1/session.workspace.list'
    const params = {
      sessionId: 's',
      items: [
        { path: '', requestId: 'root' },
        { path: 'src/docs', requestId: 'docs' },
      ],
    } satisfies SessionWorkspaceListBatchParams
    const root = {
      path: '',
      gitStatus: 'not-repository',
      revision: 'r',
      observedAt: '2026-10-08T00:00:00Z',
      truncated: false,
      entries: [],
    } satisfies SessionWorkspaceListResult
    const result = {
      items: [
        { index: 0, result: root },
        { index: 1, error: 'SESSION_READ_CANCELLED' },
      ],
    } satisfies SessionWorkspaceListBatchResult
    expect(METHOD_TIERS[batch]).toBe('client')
    expect(METHODS[batch]).toMatchObject({ kind: 'request', direction: 'c2s' })
    expect(validateMethod(batch, 'params', params).ok).toBe(true)
    expect(validateMethod(batch, 'params', { ...params, items: params.items.slice(0, 1) }).ok).toBe(true)
    expect(validateMethod(batch, 'result', result).ok).toBe(true)
    expect(validateMethod(batch, 'result', { items: result.items.slice(0, 1) }).ok).toBe(true)
    expect(validateMethod(list, 'params', { sessionId: 's' }).ok).toBe(true)
    expect(validateMethod(list, 'params', params).ok).toBe(false)
    expect(validateMethod(list, 'result', root).ok).toBe(true)
    expect(validateMethod(list, 'result', result).ok).toBe(false)
  })

  it('keeps the conditional job result variants exclusive and preserves the ordinary job contract', () => {
    const read = '_agnes/v1/session.jobs.read'
    const conditional = '_agnes/v1/session.jobs.readIfChanged'
    const params = { sessionId: 's', jobId: 'j' } satisfies AppServerParams<typeof read>
    const snapshot = { jobs: [], completions: [] } satisfies AppServerResult<typeof read>
    const version = 'a'.repeat(64)
    const changed = { changed: true, version, snapshot } satisfies AppServerResult<typeof conditional>
    const unchanged = { changed: false, version } satisfies AppServerResult<typeof conditional>
    type ReadParams = { sessionId: string; jobId?: string }
    type ReadResult = { jobs: SessionJob[]; completions: SessionJob[]; job?: SessionJob }
    expectTypeOf<AppServerParams<typeof read>>().toEqualTypeOf<ReadParams>()
    expectTypeOf<AppServerResult<typeof read>>().toEqualTypeOf<ReadResult>()
    expectTypeOf<StandaloneParams<typeof read>>().toEqualTypeOf<ReadParams>()
    expectTypeOf<StandaloneResult<typeof read>>().toEqualTypeOf<ReadResult>()

    expect(validateMethod(read, 'params', params).ok).toBe(true)
    expect(validateMethod(read, 'params', { ...params, ifVersion: version }).ok).toBe(false)
    expect(validateMethod(read, 'result', snapshot).ok).toBe(true)
    for (const result of [{ jobs: [] }, { completions: [] }, changed, unchanged])
      expect(validateMethod(read, 'result', result).ok).toBe(false)

    expect(validateMethod(conditional, 'params', params).ok).toBe(true)
    expect(validateMethod(conditional, 'params', { ...params, ifVersion: version }).ok).toBe(true)
    expect(validateMethod(conditional, 'result', changed).ok).toBe(true)
    expect(validateMethod(conditional, 'result', unchanged).ok).toBe(true)
    for (const result of [{ ...unchanged, snapshot }, { changed: true, version }, snapshot])
      expect(validateMethod(conditional, 'result', result).ok).toBe(false)
  })

  it('keeps the conditional result variants exclusive and preserves the ordinary file contract', () => {
    const read = '_agnes/v1/session.workspace.read'
    const conditional = '_agnes/v1/session.workspace.readIfChanged'
    const params = { sessionId: 's', path: 'report.md' }
    const file = {
      revision: 'weak-revision',
      observedAt: '2026-09-18T00:00:00.000Z',
      path: params.path,
      size: 12,
      binary: true,
      truncated: false,
    }
    const changed = { unchanged: false, file }
    const unchanged = { unchanged: true, path: params.path, revision: 'a'.repeat(64) }
    expect(validateMethod(read, 'params', params).ok).toBe(true)
    expect(validateMethod(read, 'params', { ...params, revision: unchanged.revision }).ok).toBe(false)
    expect(validateMethod(read, 'result', file).ok).toBe(true)
    expect(validateMethod(read, 'result', changed).ok).toBe(false)
    expect(validateMethod(conditional, 'result', changed).ok).toBe(true)
    expect(validateMethod(conditional, 'result', unchanged).ok).toBe(true)
    for (const result of [{ ...unchanged, file }, { ...changed, revision: unchanged.revision }, file])
      expect(validateMethod(conditional, 'result', result).ok).toBe(false)
  })

  it('bounds on-demand tool detail reads and validates base64 chunks', () => {
    const method = '_agnes/v1/session.readToolDetail'
    expect(
      validateMethod(method, 'params', {
        sessionId: 'session-a',
        callSeq: 3,
        resultSeq: 7,
        offset: 262144,
        maxBytes: 262144,
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(validateMethod(method, 'params', { sessionId: 'session-a', callSeq: 3, maxBytes: 262145 })),
    ).toContainEqual(expect.objectContaining({ path: '/maxBytes', code: 'RANGE' }))
    expect(
      errorsOf(validateMethod(method, 'params', { sessionId: 'session-a', callSeq: 3, path: '/secret' })),
    ).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_KEY' }))
    expect(
      validateMethod(method, 'result', {
        sessionId: 'session-a',
        callSeq: 3,
        resultSeq: 7,
        offset: 0,
        totalBytes: 2,
        data: 'e30=',
        nextOffset: null,
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod(method, 'result', {
          sessionId: 'session-a',
          callSeq: 3,
          offset: 0,
          totalBytes: 2,
          data: 'invalid!',
          nextOffset: null,
        }),
      ),
    ).toContainEqual(expect.objectContaining({ path: '/data', code: 'PATTERN' }))
  })

  it('bounds deliverable source pages and keeps each item closed', () => {
    const method = '_agnes/v1/session.deliverables'
    expect(validateMethod(method, 'params', { sessionId: 'session-a', afterSeq: 0, limit: 200 }).ok).toBe(
      true,
    )
    expect(validateMethod(method, 'params', { sessionId: 'session-a' }).ok).toBe(true)
    expect(errorsOf(validateMethod(method, 'params', { sessionId: 'session-a', limit: 201 }))).toContainEqual(
      expect.objectContaining({ path: '/limit', code: 'RANGE' }),
    )
    expect(
      errorsOf(validateMethod(method, 'params', { sessionId: 'session-a', afterSeq: -1 })),
    ).toContainEqual(expect.objectContaining({ path: '/afterSeq', code: 'RANGE' }))
    const item = {
      callSeq: 3,
      resultSeq: 5,
      toolUseId: 'call-1',
      turnId: 'turn:1',
      structured: { deliverables: [] },
    }
    expect(
      validateMethod(method, 'result', { sessionId: 'session-a', upto: 5, items: [item], nextAfterSeq: 5 })
        .ok,
    ).toBe(true)
    expect(
      validateMethod(method, 'result', {
        sessionId: 'session-a',
        upto: 5,
        items: [{ ...item, structured: null }],
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod(method, 'result', {
          sessionId: 'session-a',
          upto: 5,
          items: [{ ...item, args: { files: [] } }],
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_KEY' }))
    expect(
      errorsOf(
        validateMethod(method, 'result', {
          sessionId: 'session-a',
          upto: 5,
          items: Array.from({ length: 201 }, () => item),
        }),
      ),
    ).not.toEqual([])
  })

  it('bounds navigation card pages and keeps tool/wake sources closed', () => {
    const method = '_agnes/v1/session.navigationCards'
    expect(METHOD_TIERS[method]).toBe('client')
    expect(validateMethod(method, 'params', { sessionId: 'session-a', afterSeq: 0, limit: 100 }).ok).toBe(
      true,
    )
    expect(validateMethod(method, 'params', { sessionId: 'session-a' }).ok).toBe(true)
    expect(errorsOf(validateMethod(method, 'params', { sessionId: 'session-a', limit: 0 }))).toContainEqual(
      expect.objectContaining({ path: '/limit', code: 'RANGE' }),
    )
    expect(errorsOf(validateMethod(method, 'params', { sessionId: 'session-a', limit: 101 }))).toContainEqual(
      expect.objectContaining({ path: '/limit', code: 'RANGE' }),
    )
    expect(
      errorsOf(validateMethod(method, 'params', { sessionId: 'session-a', afterSeq: -1 })),
    ).toContainEqual(expect.objectContaining({ path: '/afterSeq', code: 'RANGE' }))
    const surface = {
      id: 'card-1',
      revision: 1,
      title: 'Summary',
      placement: { inline: true, workbench: false },
      components: [
        { id: 'detail', kind: 'detail-card', dataKey: 'item', fields: [{ key: 'status', label: 'Status' }] },
      ],
      data: { item: { status: 'ok' } },
      actions: [],
    }
    const toolItem = {
      seq: 3,
      completedSeq: 5,
      turnId: 'turn:1',
      packageId: 'acme/board',
      source: { kind: 'tool', toolUseId: 'call-1', callSeq: 3 },
      surface,
      navigation: { label: 'Open', pageId: 'acme.board', selection: { id: '1' } },
    }
    const wakeItem = {
      seq: 8,
      completedSeq: 8,
      turnId: 'turn:2',
      packageId: 'acme/board',
      source: { kind: 'wake', commandId: 'cmd-1', messageId: 'msg-1' },
      surface,
      navigation: { label: 'Inspect', pageId: 'acme.board' },
    }
    expect(
      validateMethod(method, 'result', {
        sessionId: 'session-a',
        upto: 8,
        items: [toolItem, wakeItem],
        nextAfterSeq: 8,
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod(method, 'result', {
          sessionId: 'session-a',
          upto: 8,
          items: [{ ...toolItem, extra: true }],
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_KEY' }))
    expect(
      errorsOf(
        validateMethod(method, 'result', {
          sessionId: 'session-a',
          upto: 8,
          items: Array.from({ length: 101 }, () => toolItem),
        }),
      ),
    ).not.toEqual([])
  })

  it('binds artifact reads to a complete ref and one bounded range without path or owner authority', () => {
    const artifact = {
      sha256: 'a'.repeat(64),
      size: 2_000_000,
      mime: 'image/png',
    }
    expect(
      validateMethod('_agnes/v1/artifact.read', 'params', {
        sessionId: 'session-a',
        laneId: 'lane-a',
        artifact,
        range: 'bytes=0-1048575',
      }).ok,
    ).toBe(true)
    for (const extra of [{ ownerId: 'attacker' }, { path: '/tmp/secret' }, { timeoutMs: 0 }])
      expect(
        errorsOf(
          validateMethod('_agnes/v1/artifact.read', 'params', {
            sessionId: 'session-a',
            laneId: 'lane-a',
            artifact,
            ...extra,
          }),
        ),
      ).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_KEY' }))
    expect(
      errorsOf(
        validateMethod('_agnes/v1/artifact.read', 'params', {
          sessionId: 'session-a',
          laneId: 'lane-a',
          artifact,
          range: 'bytes=0-1,4-5',
        }),
      ),
    ).toContainEqual(expect.objectContaining({ path: '/range', code: 'PATTERN' }))
    expect(
      errorsOf(
        validateMethod('_agnes/v1/artifact.read', 'params', {
          sessionId: 'session-a',
          laneId: 'lane-a',
          artifact,
          range: 'bytes=-',
        }),
      ),
    ).toContainEqual(expect.objectContaining({ path: '/range', code: 'PATTERN' }))

    expect(
      validateMethod('_agnes/v1/artifact.read', 'result', {
        ok: true,
        status: 206,
        artifact,
        acceptRanges: 'bytes',
        contentLength: 3,
        etag: `"${artifact.sha256}"`,
        contentRange: 'bytes 0-2/2000000',
        base64: 'AQID',
      }).ok,
    ).toBe(true)
    for (const mismatched of [
      {
        ok: true,
        status: 200,
        artifact,
        acceptRanges: 'bytes',
        contentLength: 3,
        etag: `"${artifact.sha256}"`,
        contentRange: 'bytes 0-2/2000000',
        base64: 'AQID',
      },
      {
        ok: true,
        status: 206,
        artifact,
        acceptRanges: 'bytes',
        contentLength: 3,
        etag: `"${artifact.sha256}"`,
        base64: 'AQID',
      },
    ])
      expect(validateMethod('_agnes/v1/artifact.read', 'result', mismatched).ok).toBe(false)
    expect(
      validateMethod('_agnes/v1/artifact.read', 'result', {
        ok: false,
        status: 403,
        code: 'artifact_forbidden',
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/artifact.read', 'result', {
        ok: false,
        status: 404,
        code: 'artifact_forbidden',
      }).ok,
    ).toBe(false)
    const leaked = validateMethod('_agnes/v1/artifact.read', 'result', {
      ok: false,
      status: 500,
      code: 'artifact_unavailable',
      message: 'Bearer secret',
    })
    expect(leaked.ok).toBe(false)
    expect(JSON.stringify(errorsOf(leaked))).not.toContain('secret')
  })

  it('keeps computer-use status read-only, closed, and explicitly P0-blocked', () => {
    expect(METHODS['_agnes/v1/computerUse.status']).toMatchObject({
      kind: 'request',
      direction: 'c2s',
    })
    expect(validateMethod('_agnes/v1/computerUse.status', 'params', {}).ok).toBe(true)
    expect(
      errorsOf(validateMethod('_agnes/v1/computerUse.status', 'params', { start: true })),
    ).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_KEY', key: 'start' }))
    const blocked = {
      schemaVersion: 1,
      status: 'blocked',
      admission: { state: 'blocked', reason: 'p0-evidence-incomplete' },
      runtime: { state: 'not-started', startAttempted: false },
      blockers: [
        'release-provenance-incomplete',
        'compatibility-evidence-incomplete',
        'platform-acceptance-incomplete',
      ],
    }
    expect(validateMethod('_agnes/v1/computerUse.status', 'result', blocked).ok).toBe(true)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/computerUse.status', 'result', {
          ...blocked,
          runtime: { state: 'running', startAttempted: true },
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'ENUM' }))
    expect(
      errorsOf(validateMethod('_agnes/v1/computerUse.status', 'result', { ...blocked, platform: 'darwin' })),
    ).toContainEqual(expect.objectContaining({ path: '/platform', key: 'platform', code: 'UNKNOWN_KEY' }))
    expect(
      validateMethod('_agnes/v1/computerUse.status', 'result', {
        schemaVersion: 1,
        status: 'ready',
        admission: { state: 'ready', reason: 'windows-verified-driver' },
        runtime: { state: 'idle', startAttempted: false, activeSessions: 0 },
        blockers: [],
        driver: { platform: 'win32', version: '0.28.1', publisher: 'Cua AI, Inc.' },
      }).ok,
    ).toBe(true)
  })

  it('keeps computer-use permissions and doctor authenticated but driver-dormant while P0 is blocked', () => {
    const admission = { state: 'blocked', reason: 'p0-evidence-incomplete' }
    const notRun = { state: 'not-run', reason: 'production-driver-admission-disabled' }
    expect(validateMethod('_agnes/v1/computerUse.permissions.status', 'params', {}).ok).toBe(true)
    expect(
      validateMethod('_agnes/v1/computerUse.permissions.status', 'result', {
        schemaVersion: 1,
        status: 'unavailable',
        admission,
        probe: notRun,
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/computerUse.doctor', 'params', {
        include: ['binary', 'display'],
        skip: ['display'],
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/computerUse.doctor', 'params', {
          include: ['binary=credential'],
        }),
      ),
    ).toContainEqual(expect.objectContaining({ path: '/include/0', code: 'PATTERN' }))
    expect(
      validateMethod('_agnes/v1/computerUse.doctor', 'result', {
        schemaVersion: 1,
        status: 'blocked',
        admission,
        checks: notRun,
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/computerUse.doctor', 'result', {
        schemaVersion: 1,
        status: 'failed',
        admission: { state: 'ready', reason: 'windows-verified-driver' },
        checks: { state: 'failed', reason: 'windows-driver-health-or-identity-failed' },
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/computerUse.doctor', 'result', {
        schemaVersion: 1,
        status: 'unreachable',
        admission: { state: 'ready', reason: 'macos-verified-driver' },
        checks: { state: 'unavailable', reason: 'live-driver-doctor-unavailable' },
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/computerUse.doctor', 'result', {
          schemaVersion: 1,
          status: 'failed',
          admission: { state: 'ready', reason: 'windows-verified-driver' },
          checks: { state: 'failed', reason: 'driver-health-or-identity-failed' },
        }),
      ),
    ).not.toHaveLength(0)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/computerUse.doctor', 'result', {
          schemaVersion: 1,
          status: 'failed',
          admission: { state: 'ready', reason: 'windows-verified-driver' },
          checks: { state: 'failed', reason: 'macos-driver-health-or-identity-failed' },
        }),
      ),
    ).not.toHaveLength(0)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/computerUse.doctor', 'result', {
          schemaVersion: 1,
          status: 'unreachable',
          admission: { state: 'ready', reason: 'macos-verified-driver' },
          checks: { state: 'failed', reason: 'live-driver-doctor-unavailable' },
        }),
      ),
    ).not.toHaveLength(0)
  })

  it('binds computer-use operation kind, phase, and terminal outcome on the wire', () => {
    const method = '_agnes/v1/computerUse.operation.status' as const
    expect(validateMethod('_agnes/v1/computerUse.operation.start', 'params', { kind: 'update' }).ok).toBe(
      true,
    )
    expect(validateMethod(method, 'params', {}).ok).toBe(true)
    expect(validateMethod(method, 'params', { operationId: 'cu-update-1' }).ok).toBe(true)
    expect(
      validateMethod(method, 'result', {
        schemaVersion: 1,
        status: 'found',
        operationId: 'cu-update-1',
        kind: 'update',
        state: 'succeeded',
        phase: 'complete',
        startedAtMs: 1,
        updatedAtMs: 2,
        outcome: 'repaired',
      }).ok,
    ).toBe(true)
    for (const contradictory of [
      { kind: 'restart', state: 'running', phase: 'installing' },
      { kind: 'restart', state: 'succeeded', phase: 'complete', outcome: 'installed' },
      { kind: 'install', state: 'succeeded', phase: 'complete', outcome: 'restarted' },
      { kind: 'update', state: 'cancelled', phase: 'complete', failure: 'operation-failed' },
    ])
      expect(
        validateMethod(method, 'result', {
          schemaVersion: 1,
          status: 'found',
          operationId: 'cu-invalid-1',
          startedAtMs: 1,
          updatedAtMs: 2,
          ...contradictory,
        }).ok,
      ).toBe(false)
  })

  it('records only the primary MCP permission; SecretRef use remains a daemon payload check', () => {
    // `mcp.manage` admits the method table's primary capability. The Daemon must inspect a submitted
    // definition and require `secrets.use` when it carries a SecretRef; that conditional cannot be
    // inferred from this method-only helper and must not be mistaken for an authorization grant.
    expect(
      canAccessResourceControl('_agnes/v1/mcp.servers.create', {
        audience: 'admin',
        permissions: ['mcp.manage'],
      }),
    ).toBe(true)
    expect(
      canAccessResourceControl('_agnes/v1/mcp.servers.create', {
        audience: 'admin',
        permissions: ['secrets.use'],
      }),
    ).toBe(false)
  })

  it('accepts the workspace read opt-in without changing cursor or legacy attach diagnostics', () => {
    const method = '_agnes/v1/session.attach'
    const params = { sessionId: 's', cursor: { fromSeq: 0, generation: 1 }, filter: { preview: false } }
    expect(validateMethod(method, 'params', params).ok).toBe(true)
    const optedIn = { ...params, workspaceReadOnAttach: true }
    expect(validateMethod(method, 'params', optedIn).ok).toBe(true)
    for (const request of [params, optedIn]) {
      expect(errorsOf(validateMethod(method, 'params', { ...request, seams: {} }))[0]).toMatchObject({
        code: 'UNKNOWN_KEY',
        key: 'seams',
        path: '/seams',
      })
      const badCursor = { ...request, cursor: { ...request.cursor, generation: 0 } }
      expect(errorsOf(validateMethod(method, 'params', badCursor))[0]).toMatchObject({
        code: 'RANGE',
        key: 'generation',
        path: '/cursor/generation',
      })
    }
  })

  it('validates submit Ack', () => {
    expect(validateMethod('_agnes/v1/submit', 'result', { replayed: true, seq: 3 }).ok).toBe(true)
    expect(
      validateMethod('_agnes/v1/submit', 'result', {
        replayed: true,
        seq: 3,
        compact: { state: 'completed', endSeq: 3 },
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/submit', 'result', {
        replayed: true,
        seq: 3,
        compact: { state: 'completed' },
      }).ok,
    ).toBe(false)
    expect(validateMethod('_agnes/v1/submit', 'result', { replayed: true, status: 'maybe' }).ok).toBe(false)
  })

  it('validates incremental UI patches and rejects ambiguous changes', () => {
    for (const yolo of [undefined, true, false, 'true', 1]) {
      const fields = {
        sessionId: 's',
        generation: 1,
        upto: 9,
        opState: null,
        ...(yolo === undefined ? {} : { yolo }),
      }
      const valid = yolo === undefined || typeof yolo === 'boolean'
      expect(
        validateMethod('_agnes/v1/session.projectUI', 'result', { ...fields, nodes: [], turns: [] }).ok,
      ).toBe(valid)
      expect(
        validateMethod('_agnes/v1/session.projectUIPatch', 'result', {
          kind: 'patch',
          patch: { ...fields, from: 7, changes: [], turnChanges: [] },
        }).ok,
      ).toBe(valid)
    }
    expect(
      validateMethod('_agnes/v1/session.projectUIPatch', 'params', {
        sessionId: 's',
        after: 7,
        upto: 9,
        surface: 'tui',
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(validateMethod('_agnes/v1/session.projectUIPatch', 'params', { sessionId: 's', after: -1 })),
    ).toContainEqual(expect.objectContaining({ code: 'RANGE', key: 'after' }))
    expect(
      validateMethod('_agnes/v1/session.projectUIPatch', 'result', {
        kind: 'patch',
        patch: {
          sessionId: 's',
          generation: 1,
          from: 7,
          upto: 9,
          opState: null,
          changes: [{ op: 'upsert', index: 0, node: { ...ledgerRow, kind: 'user', content: [] } }],
          turnChanges: [],
        },
      }).ok,
    ).toBe(false)
    expect(
      validateMethod('_agnes/v1/session.projectUIPatch', 'result', {
        kind: 'patch',
        patch: {
          sessionId: 's',
          generation: 1,
          from: 7,
          upto: 9,
          opState: null,
          changes: [{ op: 'remove', id: 'node-1' }],
          turnChanges: [],
        },
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/session.projectUIPatch', 'result', {
          kind: 'patch',
          patch: {
            sessionId: 's',
            generation: 1,
            from: 7,
            upto: 9,
            opState: null,
            changes: [{ op: 'upsert', index: -1, node: { kind: 'user', id: 'u', seq: 8, content: [] } }],
            turnChanges: [],
          },
        }),
      ),
    ).toContainEqual(expect.objectContaining({ path: '/patch/changes/0/index', code: 'RANGE' }))
  })

  it('validates bounded UI opening and opaque history page contracts', () => {
    expect(
      validateMethod('_agnes/v1/session.projectUIOpening', 'params', {
        sessionId: 's',
        surface: 'tui',
        maxNodes: 200,
        maxBytes: 2 * 1024 * 1024,
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/session.projectUIOpening', 'params', {
          sessionId: 's',
          maxBytes: UI_PROJECTION_MAX_BYTES + 1,
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'RANGE', key: 'maxBytes' }))
    expect(
      errorsOf(
        validateMethod('_agnes/v1/session.projectUIOpening', 'params', {
          sessionId: 's',
          maxNodes: 501,
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'RANGE', key: 'maxNodes' }))
    expect(
      validateMethod('_agnes/v1/session.projectUIOpening', 'result', {
        timeline: {
          sessionId: 's',
          upto: 9,
          generation: 2,
          opState: null,
          nodes: [{ kind: 'user', id: 'u9', seq: 9, content: [] }],
          turns: [],
        },
        history: { hasEarlier: true, cursor: 'opaque-page-1', startIndex: 8, totalNodes: 9 },
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/session.projectUIOpening', 'result', {
        timeline: { sessionId: 's', upto: 0, generation: 1, opState: null, nodes: [], turns: [] },
        history: { hasEarlier: true, startIndex: 0, totalNodes: 0 },
      }).ok,
    ).toBe(false)

    expect(
      validateMethod('_agnes/v1/session.projectUIHistory', 'params', {
        sessionId: 's',
        cursor: 'opaque-page-1',
        limit: 100,
        maxBytes: 2 * 1024 * 1024,
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/session.projectUIHistory', 'params', {
          sessionId: 's',
          cursor: 'opaque-page-1',
          maxBytes: UI_PROJECTION_MAX_BYTES + 1,
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'RANGE', key: 'maxBytes' }))
    expect(
      errorsOf(
        validateMethod('_agnes/v1/session.projectUIHistory', 'params', {
          sessionId: 's',
          cursor: '',
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'RANGE', key: 'cursor' }))
    expect(
      validateMethod('_agnes/v1/session.projectUIHistory', 'result', {
        sessionId: 's',
        generation: 2,
        cut: 9,
        nodes: [{ kind: 'user', id: 'u1', seq: 1, content: [] }],
        turns: [],
        hasEarlier: false,
        startIndex: 0,
        totalNodes: 9,
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/session.projectUIHistory', 'result', {
        sessionId: 's',
        generation: 2,
        cut: 9,
        nodes: [],
        turns: [],
        hasEarlier: false,
        cursor: 'must-not-be-present',
        startIndex: 0,
        totalNodes: 9,
      }).ok,
    ).toBe(false)
  })

  it('validates ACP initialize params through the vendored schema', () => {
    expect(
      validateMethod('initialize', 'params', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      }).ok,
    ).toBe(true)
  })

  // Ack.result? carries the {sessionId} returned by submit{kind:'fork'} and the {jobId} returned by
  // kind:'jobs.enqueue'; steer/followUp return only seq and no result. JsonValue is an open shape, so
  // both {sessionId:...} and {jobId:...} payloads pass legitimately.
  it('Ack.result carries fork/jobs.enqueue payloads', () => {
    expect(
      validateMethod('_agnes/v1/submit', 'result', { replayed: false, seq: 1, result: { sessionId: 's-1' } })
        .ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/submit', 'result', { replayed: false, seq: 1, result: { jobId: 'j-1' } }).ok,
    ).toBe(true)
  })

  // The two outbound notifications daemon sends. They have params and no result; asserting the shape
  // here is what makes the daemon side validated rather than merely spelled the same way.
  it('session.event and daemon.notice are s2c notifications', () => {
    expect(METHODS['_agnes/v1/session.event']).toMatchObject({ kind: 'notification', direction: 's2c' })
    expect(METHODS['_agnes/v1/daemon.notice']).toMatchObject({ kind: 'notification', direction: 's2c' })
    expect(
      validateMethod('_agnes/v1/session.event', 'params', {
        sessionId: 's',
        event: ledgerRow,
        _meta: { 'ai.agnes.harness': harnessMeta },
      }).ok,
    ).toBe(true)
    for (const type of ['x/acme/budget', 'x/acme/planner', 'x/acme/report.ready']) {
      expect(
        validateMethod('_agnes/v1/session.event', 'params', {
          sessionId: 's',
          event: { ...ledgerRow, type, data: { value: 1 }, ignorable: true },
          _meta: { 'ai.agnes.harness': harnessMeta },
        }).ok,
        type,
      ).toBe(true)
    }
    // A row cut down to its seq: the envelope's other seven required fields are what should be
    // reported, starting with `ts`.
    expect(
      errorsOf(validateMethod('_agnes/v1/session.event', 'params', { sessionId: 's', event: { seq: 5 } })),
    ).toContainEqual(expect.objectContaining({ path: '/event', code: 'MISSING', key: 'ts' }))
  })

  it('a session.event row missing its actor is rejected as a missing key, not waved through', () => {
    const { actor: _actor, ...noActor } = ledgerRow
    expect(
      errorsOf(validateMethod('_agnes/v1/session.event', 'params', { sessionId: 's', event: noActor })),
    ).toContainEqual(expect.objectContaining({ path: '/event', code: 'MISSING', key: 'actor' }))
  })

  it('daemon.notice.kind is a closed set and is required', () => {
    expect(
      validateMethod('_agnes/v1/daemon.notice', 'params', {
        kind: 'overloaded',
        sessionId: 's',
        detail: { code: 'OVERLOADED', retryAfterMs: 500 },
        at: '2026-09-07T00:00:00Z',
      }).ok,
    ).toBe(true)
    // `rebooted` is not one of the seven, and the consumer of this notification (sdk's
    // `Client.on('notice')`) declares its payload as `unknown`, so `kind` is the only thing telling it
    // what arrived. An open `kind` would make that consumer unable to tell anything at all.
    expect(
      errorsOf(
        validateMethod('_agnes/v1/daemon.notice', 'params', { kind: 'rebooted', detail: {}, at: 't' }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'ENUM' }))
    expect(
      errorsOf(validateMethod('_agnes/v1/daemon.notice', 'params', { detail: {}, at: 't' })),
    ).toContainEqual(expect.objectContaining({ path: '', key: 'kind', code: 'MISSING' }))
  })

  it('validates the packages_changed profile invalidation payload as a closed contract', () => {
    expect(
      validateMethod('_agnes/v1/daemon.notice', 'params', {
        kind: 'packages_changed',
        detail: {
          profile: 'local-dev',
          revision: `sha256-${'a'.repeat(64)}`,
          reason: 'activation',
          packageId: '@agnes/example',
        },
        at: '2026-09-18T00:00:00.000Z',
      }).ok,
    ).toBe(true)
    expect(
      validateMethod('_agnes/v1/daemon.notice', 'params', {
        kind: 'packages_changed',
        detail: { profile: 'local-dev', reason: 'activation' },
        at: '2026-09-18T00:00:00.000Z',
      }).ok,
    ).toBe(false)
    expect(
      validateMethod('_agnes/v1/daemon.notice', 'params', {
        kind: 'packages_changed',
        detail: { profile: 'local-dev', revision: 'r1', reason: 'unknown' },
        at: '2026-09-18T00:00:00.000Z',
      }).ok,
    ).toBe(false)
  })

  it('validates auth.claim in both of its two shapes and rejects a mixture', () => {
    expect(validateMethod('_agnes/v1/auth.claim', 'params', { kind: 'channel-event', value: 'm1' }).ok).toBe(
      true,
    )
    expect(
      validateMethod('_agnes/v1/auth.claim', 'params', {
        kind: 'send',
        value: 'u1',
        limit: 2,
        windowMs: 1000,
      }).ok,
    ).toBe(true)
    // A window-shaped claim missing `windowMs`: the once-only branch refuses `limit` as an undeclared
    // key and the windowed branch refuses the missing `windowMs`, so neither branch of the oneOf is
    // satisfied and the union itself is what reports.
    expect(
      errorsOf(validateMethod('_agnes/v1/auth.claim', 'params', { kind: 'send', value: 'u1', limit: 2 })),
    ).toContainEqual(expect.objectContaining({ path: '', code: 'ENUM' }))
    expect(validateMethod('_agnes/v1/auth.claim', 'result', { granted: true, slot: 1 }).ok).toBe(true)
    expect(errorsOf(validateMethod('_agnes/v1/auth.claim', 'result', { slot: 1 }))).toContainEqual(
      expect.objectContaining({ code: 'MISSING', key: 'granted' }),
    )
  })

  it('detach takes a session id and returns an empty object', () => {
    expect(validateMethod('_agnes/v1/session.detach', 'params', { sessionId: 's' }).ok).toBe(true)
    expect(
      errorsOf(validateMethod('_agnes/v1/session.detach', 'params', { sessionId: 's', extra: 1 })),
    ).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_KEY', key: 'extra' }))
    expect(validateMethod('_agnes/v1/session.detach', 'result', {}).ok).toBe(true)
    // Empty really is empty: a result carrying anything at all is a different shape.
    expect(errorsOf(validateMethod('_agnes/v1/session.detach', 'result', { ok: true }))).toContainEqual(
      expect.objectContaining({ code: 'UNKNOWN_KEY', key: 'ok' }),
    )
  })

  it('validates the three ACP methods pulled forward with it', () => {
    expect(validateMethod('authenticate', 'params', { methodId: 'oauth' }).ok).toBe(true)
    expect(errorsOf(validateMethod('authenticate', 'params', {}))).toContainEqual(
      expect.objectContaining({ code: 'MISSING', key: 'methodId' }),
    )
    expect(validateMethod('authenticate', 'result', {}).ok).toBe(true)

    expect(
      validateMethod('session/load', 'params', { sessionId: 's1', cwd: '/work', mcpServers: [] }).ok,
    ).toBe(true)
    expect(errorsOf(validateMethod('session/load', 'params', { sessionId: 's1' }))).toContainEqual(
      expect.objectContaining({ code: 'MISSING', key: 'mcpServers' }),
    )
    expect(validateMethod('session/load', 'result', {}).ok).toBe(true)

    expect(validateMethod('session/set_mode', 'params', { sessionId: 's1', modeId: 'ask' }).ok).toBe(true)
    expect(errorsOf(validateMethod('session/set_mode', 'params', { sessionId: 's1' }))).toContainEqual(
      expect.objectContaining({ code: 'MISSING', key: 'modeId' }),
    )
    expect(validateMethod('session/set_mode', 'result', {}).ok).toBe(true)
  })

  // The four methods daemon's Task 10 needs and could not reach: they had no entry anywhere in this
  // table until now, so daemon's set_mode/budget/projectUI handlers registered but list/fork/
  // setPreset/setModel could not.
  it('fork takes a sessionId and a seq to fork from, and returns a new session id', () => {
    expect(validateMethod('_agnes/v1/session.fork', 'params', { sessionId: 's', at: 12 }).ok).toBe(true)
    expect(
      validateMethod('_agnes/v1/session.fork', 'params', { sessionId: 's', at: 12, childKey: 'k' }).ok,
    ).toBe(true)
    expect(errorsOf(validateMethod('_agnes/v1/session.fork', 'params', { sessionId: 's' }))).toContainEqual(
      expect.objectContaining({ code: 'MISSING', key: 'at' }),
    )
    expect(validateMethod('_agnes/v1/session.fork', 'result', { sessionId: 's-2' }).ok).toBe(true)
  })

  it.each([
    ['_agnes/v1/session.references.search', { sessionId: 's', query: '' }],
    ['_agnes/v1/session.references.searchCancelable', { sessionId: 's', query: 'file src/', requestId: 'r' }],
  ] as const)('%s accepts the legacy and folder-selection wire shapes', (method, params) => {
    expect(validateMethod(method, 'params', params).ok).toBe(true)
    expect.soft(validateMethod(method, 'params', { ...params, includeFolders: true }).ok).toBe(true)
    for (const includeFolders of [false, null, 'true', 1])
      expect.soft(validateMethod(method, 'params', { ...params, includeFolders }).ok).toBe(false)

    const legacy = { items: [{ source: 'file', id: 'src/a.ts', label: 'src/a.ts' }], truncated: false }
    const fullPaths = Array.from({ length: 40 }, (_, index) => `src/dir-${index}`)
    for (const result of [
      legacy,
      { ...legacy, folders: { paths: [], truncated: false } },
      { ...legacy, folders: { paths: fullPaths, truncated: true } },
      { ...legacy, truncated: true, folders: { paths: ['src/资料', 'a'.repeat(4096)], truncated: false } },
    ])
      expect.soft(validateMethod(method, 'result', result).ok).toBe(true)
  })

  it('list pages SessionMeta and accepts an optional query', () => {
    const sidebar = { groupId: 'unassigned' }
    const exact = { exactSessionId: 's' }
    const archive = { archivedOnly: true }
    const paramsOk = (params: unknown) => validateMethod('_agnes/v1/session.list', 'params', params).ok
    for (const input of [
      {},
      { q: {}, cursor: '' },
      { q: { cwd: '/work', prefix: 'x', text: 'hello' }, cursor: 'c1', limit: 20, includePromptTitles: true },
      { sidebar, limit: 5 },
      { q: exact },
      { q: exact, limit: 1, includePromptTitles: false },
      { q: { exactSessionId: 's'.repeat(512) }, limit: 500, includePromptTitles: true },
      { q: archive, cursor: '' },
      {
        q: { ...archive, cwd: '/work', prefix: 'x', text: 'hello' },
        cursor: 'opaque😀',
        limit: 500,
        includePromptTitles: false,
      },
    ])
      expect.soft(paramsOk(input), JSON.stringify(input)).toBe(true)
    for (const input of [
      { limit: 0 },
      { sidebar, limit: 0 },
      { sidebar, limit: 6 },
      { sidebar, q: { cwd: '/work' } },
      { sidebar, q: exact },
      { sidebar, q: archive },
      { q: { ...exact, ...archive } },
      { q: { ...archive, unknown: true } },
      { archivedOnly: true },
      ...[false, null, 'true', 1, {}].map((archivedOnly) => ({ q: { archivedOnly } })),
      { q: { exactSessionId: '' } },
      { q: { exactSessionId: 's'.repeat(513) } },
      { q: { exactSessionId: 1 } },
      { q: exact, limit: 0 },
      { q: exact, limit: 501 },
      { q: exact, cursor: '' },
      { q: exact, cursor: 'c1' },
      { q: { ...exact, cwd: '' } },
      { q: { ...exact, prefix: '' } },
      { q: { ...exact, text: '' } },
      { q: { ...exact, unknown: true } },
      { q: exact, unknown: true },
    ])
      expect(paramsOk(input)).toBe(false)
    const meta = {
      sessionId: 's'.repeat(512),
      createdAt: '2026-09-10T00:00:00.000Z',
      lastSeq: 3,
      generation: 1,
      preset: 'code',
    }
    expect(validateMethod('_agnes/v1/session.list', 'result', { items: [meta] }).ok).toBe(true)
    const cursor = JSON.stringify([meta.createdAt, meta.sessionId])
    expect(cursor).toHaveLength(543)
    for (const next of [cursor, 'c'.repeat(4096)]) {
      const page = { items: [meta], next }
      expect(validateMethod('_agnes/v1/session.list', 'result', page).ok).toBe(true)
      expect(paramsOk({ cursor: page.next })).toBe(true)
      expect.soft(paramsOk({ q: archive, cursor: page.next })).toBe(true)
    }
    const oversized = 'c'.repeat(4097)
    expect(paramsOk({ cursor: oversized })).toBe(false)
    expect(paramsOk({ q: archive, cursor: oversized })).toBe(false)
    expect(validateMethod('_agnes/v1/session.list', 'result', { items: [meta], next: oversized }).ok).toBe(
      false,
    )
    expect(
      errorsOf(validateMethod('_agnes/v1/session.list', 'result', { items: [{ sessionId: 's' }] })),
    ).toContainEqual(expect.objectContaining({ path: '/items/0', code: 'MISSING', key: 'createdAt' }))
  })

  it('setPreset takes a sessionId and a preset name and returns the seq it takes effect from', () => {
    expect(
      validateMethod('_agnes/v1/session.setPreset', 'params', { sessionId: 's', preset: 'code' }).ok,
    ).toBe(true)
    expect(
      errorsOf(validateMethod('_agnes/v1/session.setPreset', 'params', { sessionId: 's' })),
    ).toContainEqual(expect.objectContaining({ code: 'MISSING', key: 'preset' }))
    expect(validateMethod('_agnes/v1/session.setPreset', 'result', { effectiveFromSeq: 9 }).ok).toBe(true)
  })

  // slot is the same closed seven-value SlotName enum model.json already declares; retyping it here
  // would risk the two copies drifting apart, so this schema $refs model.json's definition instead.
  it('setModel.slot is the closed SlotName set', () => {
    expect(
      validateMethod('_agnes/v1/session.setModel', 'params', {
        sessionId: 's',
        slot: 'primary',
        route: 'r1',
        model: 'claude-sonnet-5',
      }).ok,
    ).toBe(true)
    expect(
      errorsOf(
        validateMethod('_agnes/v1/session.setModel', 'params', {
          sessionId: 's',
          slot: 'primary2',
          route: 'r1',
          model: 'claude-sonnet-5',
        }),
      ),
    ).toContainEqual(expect.objectContaining({ code: 'ENUM', key: 'slot' }))
    expect(validateMethod('_agnes/v1/session.setModel', 'result', { effectiveFromSeq: 1 }).ok).toBe(true)
    const selection = { sessionId: 's', slot: 'primary', route: 'r1', model: 'm' }
    const modelSwitch = { seq: 2, id: '01JABCDEFGHJKMNPQRSTVWXYZ0' }
    const result = { effectiveFromSeq: 2, modelSwitch }
    expect(validateMethod('_agnes/v1/session.setModel', 'result', result).ok).toBe(true)
    for (const method of ['_agnes/v1/session.setPreset', '_agnes/v1/session.setYolo'] as const)
      expect(validateMethod(method, 'result', result).ok).toBe(false)
    for (const invalid of [
      { seq: 2 },
      { ...modelSwitch, id: '' },
      { ...modelSwitch, extra: 1 },
      ...[0, 1.5, Number.MAX_SAFE_INTEGER + 1].map((seq) => ({ ...modelSwitch, seq })),
    ]) {
      expect(
        validateMethod('_agnes/v1/session.setModel', 'params', { ...selection, ifModelSwitch: invalid }).ok,
      ).toBe(false)
      expect(
        validateMethod('_agnes/v1/session.setModel', 'result', { ...result, modelSwitch: invalid }).ok,
      ).toBe(false)
    }
    for (const settings of [
      { ifModelSwitch: null },
      { ifModelSwitch: modelSwitch },
      { thinking: 'high', contextWindow: 32000 },
      { thinking: null, contextWindow: null },
    ])
      expect(validateMethod('_agnes/v1/session.setModel', 'params', { ...selection, ...settings }).ok).toBe(
        true,
      )
    for (const settings of [
      { thinking: 'unknown' },
      { contextWindow: 0 },
      { contextWindow: 1.5 },
      { contextWindow: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(validateMethod('_agnes/v1/session.setModel', 'params', { ...selection, ...settings }).ok).toBe(
        false,
      )
  })

  it('setYolo takes a sessionId and a boolean and returns the seq it takes effect from', () => {
    expect(validateMethod('_agnes/v1/session.setYolo', 'params', { sessionId: 's', enabled: true }).ok).toBe(
      true,
    )
    expect(
      errorsOf(validateMethod('_agnes/v1/session.setYolo', 'params', { sessionId: 's' })),
    ).toContainEqual(expect.objectContaining({ code: 'MISSING', key: 'enabled' }))
    expect(validateMethod('_agnes/v1/session.setYolo', 'result', { effectiveFromSeq: 9 }).ok).toBe(true)
  })

  it('jobs.control run takes a bounded command and timeout and nothing else', () => {
    const run = { sessionId: 's', commandId: 'c', operation: 'run' }
    const ok = (extra: Record<string, unknown>) =>
      validateMethod('_agnes/v1/session.jobs.control', 'params', { ...run, ...extra }).ok
    expect(ok({ command: 'ls' })).toBe(true)
    expect(ok({ command: 'x'.repeat(8192), timeoutMs: 1000 })).toBe(true)
    expect(ok({ command: 'ls', timeoutMs: 600000 })).toBe(true)
    for (const bad of [
      {},
      { command: '' },
      { command: 'x'.repeat(8193) },
      { command: 'a\0b' },
      { command: 'ls', timeoutMs: 999 },
      { command: 'ls', timeoutMs: 600001 },
      { command: 'ls', timeoutMs: 1.5 },
      { command: 'ls', jobId: 'j' },
      { command: 'ls', shell: 'bash' },
    ])
      expect(ok(bad)).toBe(false)
  })

  it('setToolFilter takes exact names in bounded lists and returns the merged filter', () => {
    const call = (extra: Record<string, unknown>) =>
      validateMethod('_agnes/v1/session.setToolFilter', 'params', {
        sessionId: 's',
        commandId: 'c',
        ...extra,
      })
    expect(call({ deny: ['bash'], allow: ['bash', 'grep'] }).ok).toBe(true)
    expect(call({ deny: ['bash*'] }).ok).toBe(false)
    expect(call({ allow: [] }).ok).toBe(false)
    expect(call({ deny: Array.from({ length: 129 }, (_, n) => `t${n}`) }).ok).toBe(false)
    expect(
      errorsOf(validateMethod('_agnes/v1/session.setToolFilter', 'params', { sessionId: 's', deny: ['a'] })),
    ).toContainEqual(expect.objectContaining({ code: 'MISSING', key: 'commandId' }))
    expect(
      validateMethod('_agnes/v1/session.setToolFilter', 'result', {
        effectiveFromSeq: 9,
        filter: { allow: [], deny: ['bash'] },
      }).ok,
    ).toBe(true)
  })
})

it('publishes explicit snapshot sharing and tree usage contracts', () => {
  for (const name of [
    'session.share.create',
    'session.share.open',
    'session.share.revoke',
    'session.share.audit',
    'session.treeUsage',
  ])
    expect(Object.hasOwn(METHODS, '_agnes/v1/' + name)).toBe(true)
})
