import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const packArchive = promisify(execFile)
const clientFixturePath = fileURLToPath(
  new URL('./fixtures/session-navigation-cards/client.mjs', import.meta.url),
)
const cardRendererFixturePath = fileURLToPath(
  new URL('./fixtures/session-navigation-cards/card-renderer.mjs', import.meta.url),
)

const packageId = '@fixture/studio-nav-cards'
const rowId = 'ext:fixture/studio-nav'
const clientId = 'studio-nav-client'
const cardRowId = 'ext:fixture/studio-nav-cards-ui'
const cardClientId = 'studio-nav-card-renderer'
const customComponentKind = `${packageId}/task-card@1`
const customComponentFallback = '请打开工作台查看任务详情。'
const pageId = 'studio-workbench'
const rowOwner = `plugin/${createHash('sha256').update(rowId).digest('hex').slice(0, 16)}`
const unavailableCopy =
  'Target page is currently unavailable (plugin disabled, UI access revoked, or page removed).'

export const STUDIO_NAV_FIXTURE = {
  packageId,
  rowId,
  clientId,
  cardRowId,
  cardClientId,
  customComponentKind,
  customComponentFallback,
  pageId,
  rowOwner,
  unavailableCopy,
} as const

const emptyObjectSchema = { type: 'object', properties: {}, additionalProperties: false } as const

function managedCapabilities(id: string) {
  return (['status', 'configuration', 'check', 'retry', 'reconcile', 'configure'] as const).map((method) => {
    const common = {
      name: `${id}.${method}`,
      scope: 'profile' as const,
      inputSchema: emptyObjectSchema,
      outputSchema: {},
      timeoutMs: 30_000,
      maxResultBytes: 65_536,
    }
    return method === 'retry' || method === 'reconcile' || method === 'configure'
      ? {
          ...common,
          kind: 'effect' as const,
          effectPolicy: {
            isDestructive: true,
            isOpenWorld: true,
            replay: 'never' as const,
            requiresApproval: 'always' as const,
            approvalScopes: [],
          },
        }
      : { ...common, kind: 'query' as const }
  })
}

const customServiceDefs = [
  {
    name: 'studio.info',
    scope: 'profile' as const,
    kind: 'query' as const,
    inputSchema: emptyObjectSchema,
    outputSchema: { type: 'object' },
    timeoutMs: 5_000,
    maxResultBytes: 4_096,
  },
  {
    name: 'studio.bind',
    scope: 'session' as const,
    kind: 'effect' as const,
    effectPolicy: {
      isDestructive: false,
      isOpenWorld: false,
      replay: 'idempotent' as const,
      requiresApproval: 'never' as const,
      approvalScopes: [],
    },
    inputSchema: emptyObjectSchema,
    outputSchema: { type: 'object' },
    timeoutMs: 5_000,
    maxResultBytes: 4_096,
  },
  {
    name: 'studio.wake',
    scope: 'profile' as const,
    kind: 'effect' as const,
    effectPolicy: {
      isDestructive: false,
      isOpenWorld: false,
      replay: 'idempotent' as const,
      requiresApproval: 'never' as const,
      approvalScopes: [],
    },
    inputSchema: {
      type: 'object',
      properties: {
        bindingId: { type: 'string', minLength: 1 },
        idempotencyKey: { type: 'string', minLength: 1 },
        summary: { type: 'string', minLength: 1 },
        withCard: { type: 'boolean' },
        surfaceId: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string' },
        projectId: { type: 'string' },
        taskId: { type: 'string' },
        label: { type: 'string' },
        phase: { type: 'string' },
        cardMode: { type: 'string' },
        taskName: { type: 'string' },
        fallback: { type: 'string' },
        catchError: { type: 'boolean' },
      },
      required: ['bindingId', 'idempotencyKey', 'summary', 'withCard'],
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    timeoutMs: 10_000,
    maxResultBytes: 4_096,
  },
  {
    name: 'studio.assist.prepare',
    scope: 'profile' as const,
    kind: 'query' as const,
    inputSchema: {
      type: 'object',
      properties: {
        taskRef: { type: 'string', minLength: 1 },
        locale: { type: 'string' },
        cardMode: { type: 'string' },
      },
      required: ['taskRef'],
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    timeoutMs: 5_000,
    maxResultBytes: 8_192,
  },
  {
    name: 'studio.assist.start',
    scope: 'session' as const,
    kind: 'effect' as const,
    effectPolicy: {
      isDestructive: false,
      isOpenWorld: false,
      replay: 'idempotent' as const,
      requiresApproval: 'never' as const,
      approvalScopes: [],
    },
    inputSchema: {
      type: 'object',
      properties: {
        taskRef: { type: 'string', minLength: 1 },
        locale: { type: 'string' },
        cardMode: { type: 'string' },
      },
      required: ['taskRef'],
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    timeoutMs: 10_000,
    maxResultBytes: 4_096,
  },
] as const

export async function buildStudioPluginArchive(workspace: string): Promise<{ archivePath: string }> {
  const root = join(workspace, 'studio-nav-cards-fixture')
  const directory = join(root, 'package')
  const archivePath = join(root, 'studio-nav-cards.tgz')
  const homeEntries = [{ id: pageId, placement: 'primary' as const }]
  const manifest = {
    name: packageId,
    version: '1.0.0',
    type: 'module',
    license: 'MIT',
    exports: './index.mjs',
    agnes: {
      provides: ['ui', 'tool', 'service', 'bundle'],
      sharedTools: ['studio_start_task', 'studio_wait_gate'],
      plugins: [
        {
          id: rowId,
          export: 'main',
          apiRange: '^5.32.0',
          runtime: 'in-process',
          inject: ['tools', 'services', 'profileRuntime'],
          capabilities: {
            ui: true,
            store: true,
            wake: true,
            managedServices: [
              {
                id: 'studio',
                scope: 'profile',
                artifact: { kind: 'in-process' },
                healthPath: '/health',
                listeners: [],
                startupTimeoutMs: 30_000,
                shutdownTimeoutMs: 5_000,
                apiVersion: '1.0.0',
                requires: [],
              },
            ],
            services: [...managedCapabilities('studio'), ...customServiceDefs],
          },
        },
        {
          id: cardRowId,
          export: 'cardUi',
          apiRange: '^5.32.0',
          runtime: 'in-process',
          inject: [],
          capabilities: {
            ui: true,
          },
        },
      ],
      bundles: {
        assistant: {
          launch: {
            title: { en: 'Studio assistant' },
            description: { en: 'Assists with studio navigation card handoffs.' },
            preset: 'standard',
          },
        },
      },
      clientDescriptors: [
        { rowId, path: './agnes.client.json' },
        { rowId: cardRowId, path: './cards/agnes.client.json' },
      ],
    },
  }
  const descriptor = {
    client: {
      id: clientId,
      entry: './client.mjs',
      lifetime: 'profile',
      supportsAdditiveUi: true,
      homeEntries,
      services: ['studio.info', 'studio.bind', 'studio.wake'],
      handoffs: [
        {
          id: 'assist',
          workspace: 'StudioHandoff',
          agent: `${packageId}#assistant`,
          prepare: 'studio.assist.prepare',
          start: 'studio.assist.start',
        },
      ],
    },
  }
  const cardDescriptor = {
    client: {
      id: cardClientId,
      entry: './card-renderer.mjs',
      lifetime: 'session',
      intelligentComponents: [
        {
          kind: customComponentKind,
          propsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['status', 'name'],
            properties: {
              status: { type: 'string', minLength: 1, maxLength: 64 },
              name: { type: 'string', minLength: 1, maxLength: 120 },
            },
          },
          maxPropsBytes: 1024,
          fallback: customComponentFallback,
          accessibility: {
            label: 'Task status summary',
            keyboard: true,
          },
        },
      ],
    },
  }
  const backendSource = `
import { access, writeFile } from 'node:fs/promises'

const Kind = Symbol.for('TypeBox.Kind')
const emptySchema = ${JSON.stringify(emptyObjectSchema)}
const serviceDefs = Object.fromEntries(${JSON.stringify(customServiceDefs)}.map((def) => [def.name, def]))

function buildCard({
  surfaceId,
  title,
  summary,
  status,
  projectId,
  taskId,
  label,
  phase,
  cardMode = 'native',
  taskName,
  fallback,
}) {
  const selection = phase === undefined
    ? { kind: 'training', projectId, taskId }
    : { kind: 'training', projectId, taskId, phase }
  const navigation = {
    label,
    pageId: ${JSON.stringify(pageId)},
    selection,
  }
  if (cardMode === 'native') {
    return {
      surface: {
        id: surfaceId,
        revision: 1,
        title,
        summary,
        placement: { inline: true, workbench: false, preferred: 'inline' },
        components: [
          {
            id: 'detail',
            kind: 'detail-card',
            dataKey: 'summary',
            statusKey: 'status',
            fields: [
              { key: 'projectId', label: 'Project' },
              { key: 'taskId', label: 'Task' },
            ],
          },
        ],
        data: {
          summary: { status, projectId, taskId },
        },
        actions: [],
      },
      navigation,
    }
  }
  const resolvedKind =
    cardMode === 'invalid-cross-package'
      ? '@other/pkg/task-card@1'
      : cardMode === 'undeclared'
        ? ${JSON.stringify(`${packageId}/undeclared-card@1`)}
        : ${JSON.stringify(customComponentKind)}
  const resolvedFallback =
    cardMode === 'invalid-fallback'
      ? 'Tampered fallback text'
      : (fallback ?? ${JSON.stringify(customComponentFallback)})
  const resolvedActionIds = cardMode === 'invalid-actions' ? ['forged'] : []
  const resolvedData =
    cardMode === 'invalid-schema'
      ? { status, extraDisallowed: true }
      : { status, name: taskName ?? title }
  return {
    surface: {
      id: surfaceId,
      revision: 1,
      title,
      summary,
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'summary',
          kind: resolvedKind,
          dataKey: 'summary',
          fallback: resolvedFallback,
          actionIds: resolvedActionIds,
        },
      ],
      data: {
        summary: resolvedData,
      },
      actions: [],
    },
    navigation,
  }
}

const startTaskParams = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    taskId: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 64 },
    projectId: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 64 },
    title: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 120 },
    status: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 40 },
    surfaceId: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 64 },
    label: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 120 },
    cardMode: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 40 },
    taskName: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 120 },
    fallback: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 200 },
  },
  required: ['taskId', 'projectId'],
  additionalProperties: false,
}

const waitGateParams = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    startedFile: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 512 },
    gateFile: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 512 },
  },
  required: ['startedFile', 'gateFile'],
  additionalProperties: false,
}

const safeToolMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  deferLoading: false,
  requiresApproval: 'never',
}

let activeProfileRuntime = null

export const cardUi = {
  inject: [],
  apply() {},
}

export const main = {
  inject: ['tools', 'services', 'profileRuntime'],
  apply(ctx) {
    const managed = ctx.profileRuntime.register({
      id: 'studio',
      configSchema: emptySchema,
      defaultConfig: {},
      async start(init) {
        if (init.wakes.supportsNavigationCard !== true) {
          throw new Error('Expected init.wakes.supportsNavigationCard === true')
        }
        if (init.wakes.supportsCustomNavigationCard !== true) {
          throw new Error('Expected init.wakes.supportsCustomNavigationCard === true')
        }
        const instance = {
          wakes: init.wakes,
          store: init.store,
          supportsNavigationCard: init.wakes.supportsNavigationCard === true,
          supportsCustomNavigationCard: init.wakes.supportsCustomNavigationCard === true,
        }
        activeProfileRuntime = instance
        init.onShutdown(async () => {
          if (activeProfileRuntime === instance) activeProfileRuntime = null
          return { state: 'settled' }
        })
        init.ready()
        return instance
      },
    })

    ctx.tools.register({
      name: 'studio_start_task',
      description: 'Start a synthetic studio task and return a navigation card.',
      parameters: startTaskParams,
      meta: safeToolMeta,
      async execute(args) {
        const surfaceId = args.surfaceId ?? ('card-' + args.taskId)
        const title = args.title ?? ('Training ' + args.taskId)
        const status = args.status ?? 'running'
        const label = args.label ?? ('Open ' + args.taskId)
        const card = buildCard({
          surfaceId,
          title,
          summary: 'Project ' + args.projectId,
          status,
          projectId: args.projectId,
          taskId: args.taskId,
          label,
          cardMode: args.cardMode ?? 'native',
          taskName: args.taskName,
          fallback: args.fallback,
        })
        return {
          content: [{ type: 'text', text: 'Started task ' + args.taskId + ' in ' + args.projectId }],
          structured: { taskId: args.taskId, projectId: args.projectId, accepted: true },
          details: { navigationCard: card },
        }
      },
    })

    ctx.tools.register({
      name: 'studio_wait_gate',
      description: 'Signal that prior calls completed and wait for a release marker file.',
      parameters: waitGateParams,
      meta: safeToolMeta,
      async execute({ startedFile, gateFile }, toolCtx) {
        await writeFile(startedFile, 'ready')
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          toolCtx.signal.throwIfAborted()
          try {
            await access(gateFile)
            return {
              content: [{ type: 'text', text: 'Gate released' }],
              structured: { released: true },
            }
          } catch {
            await new Promise((done) => setTimeout(done, 50))
          }
        }
        throw new Error('Gate release timed out')
      },
    })

    ctx.services.register({
      ...serviceDefs['studio.info'],
      async handler() {
        const runtime = await managed.get()
        return {
          supportsNavigationCard: runtime.supportsNavigationCard,
          supportsCustomNavigationCard: runtime.supportsCustomNavigationCard,
        }
      },
    })

    ctx.services.register({
      ...serviceDefs['studio.bind'],
      async handler(_input, serviceCtx) {
        if (!serviceCtx.wake) throw new Error('Expected session wake binding port')
        const target = await serviceCtx.wake.bind()
        return { bindingId: target.bindingId }
      },
    })

    ctx.services.register({
      ...serviceDefs['studio.wake'],
      async handler(input) {
        const runtime = await managed.get()
        const navigationCard = input.withCard
          ? buildCard({
              surfaceId: input.surfaceId ?? ('wake-' + input.idempotencyKey),
              title: input.title ?? 'Task update',
              summary: input.summary,
              status: input.status ?? 'running',
              projectId: input.projectId ?? 'proj-wake',
              taskId: input.taskId ?? 'job-42',
              label: input.label ?? 'Open task in Studio',
              phase: input.phase,
              cardMode: input.cardMode ?? 'native',
              taskName: input.taskName,
              fallback: input.fallback,
            })
          : undefined
        const request = {
          target: { bindingId: input.bindingId },
          idempotencyKey: input.idempotencyKey,
          event: { name: 'studio.task.update', summary: input.summary },
          ...(navigationCard ? { navigationCard } : {}),
        }
        if (input.catchError) {
          try {
            const receipt = await runtime.wakes.enqueue(request)
            return { ok: true, wakeId: receipt.wakeId, state: receipt.state }
          } catch (error) {
            const err = error && typeof error === 'object' ? error : {}
            return {
              ok: false,
              errorCode: err.code ?? null,
              errorMessage: typeof err.message === 'string' ? err.message : String(error),
              errorData: err.data ?? null,
            }
          }
        }
        const receipt = await runtime.wakes.enqueue(request)
        return { wakeId: receipt.wakeId, state: receipt.state }
      },
    })

    ctx.services.register({
      ...serviceDefs['studio.assist.prepare'],
      async handler(input) {
        return {
          title: 'Studio handoff ' + input.taskRef,
          input: {
            taskRef: input.taskRef,
            locale: input.locale ?? 'en',
            cardMode: input.taskRef.includes('custom') ? 'custom' : 'native',
          },
        }
      },
    })

    ctx.services.register({
      ...serviceDefs['studio.assist.start'],
      async handler(input, serviceCtx) {
        if (!serviceCtx.handoff) throw new Error('Expected handoff wake binding port')
        const target = await serviceCtx.handoff.bindWake()
        const runtime = activeProfileRuntime ?? (await managed.get())
        const cardMode = input.cardMode ?? (input.taskRef.includes('custom') ? 'custom' : 'native')
        const receipt = await runtime.wakes.enqueue({
          target,
          idempotencyKey: 'handoff-start-' + input.taskRef,
          event: { name: 'studio.handoff.started', summary: 'Handoff started for ' + input.taskRef },
          navigationCard: buildCard({
            surfaceId: 'handoff-' + input.taskRef + '-started',
            title: 'Handoff ' + input.taskRef,
            summary: 'Started from Studio workbench',
            status: 'started',
            projectId: 'proj-handoff',
            taskId: input.taskRef,
            label: 'Return to handoff task',
            cardMode,
            taskName: 'Handoff task ' + input.taskRef,
          }),
        })
        return { wakeId: receipt.wakeId, state: receipt.state }
      },
    })
  },
}
`
  const [clientSource, cardRendererSource] = await Promise.all([
    readFile(clientFixturePath, 'utf8'),
    readFile(cardRendererFixturePath, 'utf8'),
  ])

  await mkdir(join(directory, 'cards'), { recursive: true })
  await Promise.all([
    writeFile(join(directory, 'package.json'), JSON.stringify(manifest, null, 2)),
    writeFile(join(directory, 'index.mjs'), backendSource),
    writeFile(join(directory, 'agnes.client.json'), JSON.stringify(descriptor, null, 2)),
    writeFile(join(directory, 'client.mjs'), clientSource),
    writeFile(join(directory, 'cards', 'agnes.client.json'), JSON.stringify(cardDescriptor, null, 2)),
    writeFile(join(directory, 'cards', 'card-renderer.mjs'), cardRendererSource),
  ])
  await packArchive('tar', ['-czf', archivePath, '-C', root, 'package'])
  return { archivePath }
}
