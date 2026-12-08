/**
 * AGH Harness — tool:surfaces.mounts
 *
 * 能力名：tool:surfaces.mounts
 *
 * 它做什么：
 *   把「工作台面板（surface）」按插槽（slot）挂载到 AGH Harness 工作台上，并提供
 *   列表、挂载、卸载、调整顺序与可见性四个动作。工具本身只负责登记挂载关系，
 *   真正的渲染由工作台在读取挂载表后完成；因此同一个面板可以被多个会话复用，
 *   也不会因为会话切换而丢失挂载状态。
 *
 * 源码里的调用形态：
 *   ctx.tools.register({
 *     name: 'surfaces.mounts',
 *     description: '...',
 *     parameters: { ... },
 *     async execute(args, exec) { ... },
 *   })
 *   也就是插件在 apply(ctx) 里通过 ctx.tools.register 注册一个名为 surfaces.mounts
 *   的工具，模型侧以 action / surfaceId / slot / order / visible 五个字段调用它。
 *
 * 为什么现有插件面替代不了：
 *   现有插件面只能声明「本插件自带哪些面板」，声明是静态的、随插件加载即固定，
 *   既不能在运行时按会话增删，也没有跨插件共享的插槽排序概念；而本能力需要的是
 *   运行时可变的挂载表（同一插槽内多来源面板共存、可调序、可隐藏），并在无面板
 *   服务时退化为进程内挂载表。静态插件清单无法表达这层运行时状态，所以必须新增
 *   一个独立的工具能力面，而不是复用已有的插件声明能力。
 *
 * Summary (EN): Adds the surfaces.mounts tool so plugins can list, mount, unmount and
 * re-order workbench panels at runtime instead of relying on static plugin manifests.
 */

/** 工具注册所依赖的最小上下文形状；只声明本文件真正用到的成员。 */
export interface AghToolExecution {
  signal?: { aborted: boolean }
}

export interface AghTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>, exec?: AghToolExecution) => Promise<unknown> | unknown
}

export interface AghToolService {
  register: (tool: AghTool) => unknown
}

export interface AghContext {
  tools: AghToolService
  surfaces?: { mounts?: SurfacesMountService }
}

/** 一条挂载记录。surfaceId + slot 唯一确定一条记录。 */
export interface SurfaceMountRecord {
  surfaceId: string
  slot: string
  order: number
  visible: boolean
  updatedAt: number
}

export interface MountInput {
  surfaceId: string
  slot: string
  order?: number
  visible?: boolean
}

export interface UnmountInput {
  surfaceId: string
  slot?: string
}

export interface UpdateInput {
  surfaceId: string
  slot?: string
  order?: number
  visible?: boolean
}

/** 挂载表读写接口。宿主若已提供 surfaces.mounts 服务则直接复用，否则使用本文件的进程内实现。 */
export interface SurfacesMountService {
  list: (filter?: { slot?: string }) => SurfaceMountRecord[]
  mount: (input: MountInput) => SurfaceMountRecord
  unmount: (input: UnmountInput) => SurfaceMountRecord[]
  update: (input: UpdateInput) => SurfaceMountRecord
}

export const SURFACE_MOUNTS_TOOL_NAME = 'surfaces.mounts'

const SURFACE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SLOT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MAX_MOUNTS_PER_SLOT = 64
const MIN_ORDER = -10000
const MAX_ORDER = 10000

export type SurfaceMountErrorCode =
  | 'INVALID_SURFACE_ID'
  | 'INVALID_SLOT'
  | 'INVALID_ORDER'
  | 'SLOT_FULL'
  | 'NOT_MOUNTED'
  | 'MISSING_FIELD'
  | 'UNKNOWN_ACTION'

export class SurfaceMountError extends Error {
  readonly code: SurfaceMountErrorCode

  constructor(code: SurfaceMountErrorCode, message: string) {
    super(message)
    this.name = 'SurfaceMountError'
    this.code = code
  }
}

function assertSurfaceId(value: unknown): string {
  if (typeof value !== 'string' || !SURFACE_ID_PATTERN.test(value)) {
    throw new SurfaceMountError(
      'INVALID_SURFACE_ID',
      'surfaceId must match /^[a-z0-9][a-z0-9._-]{0,63}$/ (lowercase, 1-64 chars)',
    )
  }
  return value
}

function assertSlot(value: unknown): string {
  if (typeof value !== 'string' || !SLOT_PATTERN.test(value)) {
    throw new SurfaceMountError(
      'INVALID_SLOT',
      'slot must match /^[a-z0-9][a-z0-9._-]{0,63}$/ (lowercase, 1-64 chars)',
    )
  }
  return value
}

function normalizeOrder(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_ORDER || value > MAX_ORDER) {
    throw new SurfaceMountError(
      'INVALID_ORDER',
      `order must be an integer between ${MIN_ORDER} and ${MAX_ORDER}`,
    )
  }
  return value
}

function normalizeVisible(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  return Boolean(value)
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new SurfaceMountError('MISSING_FIELD', `${key} is required`)
  }
  return value
}

function cloneRecord(record: SurfaceMountRecord): SurfaceMountRecord {
  return { ...record }
}

/**
 * 进程内挂载表：宿主没有提供 surfaces.mounts 服务时使用。
 * 行为与宿主服务保持一致，便于在没有工作台渲染层的环境（例如无头 CLI）里先跑通链路。
 */
export function createMemorySurfacesMountService(): SurfacesMountService {
  const table = new Map<string, SurfaceMountRecord>()

  const keyOf = (slot: string, surfaceId: string) => `${slot}::${surfaceId}`

  const countInSlot = (slot: string) => {
    let total = 0
    for (const record of table.values()) {
      if (record.slot === slot) total += 1
    }
    return total
  }

  const sorted = (records: SurfaceMountRecord[]) =>
    records.sort((a, b) => (a.order === b.order ? a.surfaceId.localeCompare(b.surfaceId) : a.order - b.order))

  return {
    list(filter) {
      const slot = filter?.slot === undefined ? undefined : assertSlot(filter.slot)
      const records: SurfaceMountRecord[] = []
      for (const record of table.values()) {
        if (slot !== undefined && record.slot !== slot) continue
        records.push(cloneRecord(record))
      }
      return sorted(records)
    },

    mount(input) {
      const surfaceId = assertSurfaceId(input.surfaceId)
      const slot = assertSlot(input.slot)
      const key = keyOf(slot, surfaceId)
      const existing = table.get(key)
      const order = normalizeOrder(input.order, existing?.order ?? 0)
      const visible = normalizeVisible(input.visible, existing?.visible ?? true)

      if (!existing && countInSlot(slot) >= MAX_MOUNTS_PER_SLOT) {
        throw new SurfaceMountError(
          'SLOT_FULL',
          `slot ${slot} already holds ${MAX_MOUNTS_PER_SLOT} mounts`,
        )
      }

      const record: SurfaceMountRecord = { surfaceId, slot, order, visible, updatedAt: Date.now() }
      table.set(key, record)
      return cloneRecord(record)
    },

    unmount(input) {
      const surfaceId = assertSurfaceId(input.surfaceId)
      const slot = input.slot === undefined ? undefined : assertSlot(input.slot)
      const removed: SurfaceMountRecord[] = []
      for (const [key, record] of table.entries()) {
        if (record.surfaceId !== surfaceId) continue
        if (slot !== undefined && record.slot !== slot) continue
        removed.push(cloneRecord(record))
        table.delete(key)
      }
      if (removed.length === 0) {
        throw new SurfaceMountError('NOT_MOUNTED', `surface ${surfaceId} is not mounted`)
      }
      return sorted(removed)
    },

    update(input) {
      const surfaceId = assertSurfaceId(input.surfaceId)
      const slot = input.slot === undefined ? undefined : assertSlot(input.slot)
      const matches: SurfaceMountRecord[] = []
      for (const record of table.values()) {
        if (record.surfaceId !== surfaceId) continue
        if (slot !== undefined && record.slot !== slot) continue
        matches.push(record)
      }
      if (matches.length === 0) {
        throw new SurfaceMountError('NOT_MOUNTED', `surface ${surfaceId} is not mounted`)
      }
      const target = matches[0]
      const order = normalizeOrder(input.order, target.order)
      const visible = normalizeVisible(input.visible, target.visible)
      const updated: SurfaceMountRecord = {
        surfaceId: target.surfaceId,
        slot: target.slot,
        order,
        visible,
        updatedAt: Date.now(),
      }
      table.set(keyOf(updated.slot, updated.surfaceId), updated)
      return cloneRecord(updated)
    },
  }
}

function resolveService(ctx: AghContext): SurfacesMountService {
  const provided = ctx.surfaces?.mounts
  if (
    provided &&
    typeof provided.list === 'function' &&
    typeof provided.mount === 'function' &&
    typeof provided.unmount === 'function' &&
    typeof provided.update === 'function'
  ) {
    return provided
  }
  return createMemorySurfacesMountService()
}

function toToolError(error: unknown): Record<string, unknown> {
  if (error instanceof SurfaceMountError) {
    return { ok: false, code: error.code, message: error.message }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, code: 'INTERNAL_ERROR', message }
}

export const surfacesMountsTool: AghTool = {
  name: SURFACE_MOUNTS_TOOL_NAME,
  description:
    'Manage workbench panel mounts (surfaces.mounts). Actions: list, mount, unmount, update. ' +
    'A mount is keyed by (slot, surfaceId) and carries an integer order plus a visible flag.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'mount', 'unmount', 'update'],
        description: 'Operation to perform on the mount table.',
      },
      surfaceId: {
        type: 'string',
        description: 'Panel identifier, lowercase, matches /^[a-z0-9][a-z0-9._-]{0,63}$/.',
      },
      slot: {
        type: 'string',
        description: 'Target slot identifier, same character rules as surfaceId.',
      },
      order: {
        type: 'integer',
        minimum: MIN_ORDER,
        maximum: MAX_ORDER,
        description: 'Sort order inside the slot; lower renders first.',
      },
      visible: {
        type: 'boolean',
        description: 'Whether the panel is rendered while staying mounted.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    if (exec?.signal?.aborted) {
      return { ok: false, code: 'ABORTED', message: 'execution aborted before dispatch' }
    }
    const service = (this as unknown as { service?: SurfacesMountService })?.service
    const mounts = service ?? mountServiceFromScope.get(exec as object | undefined) ?? fallbackService
    const action = requireString(args, 'action')

    try {
      switch (action) {
        case 'list': {
          const filter = args.slot === undefined ? undefined : { slot: requireString(args, 'slot') }
          return { ok: true, action, mounts: mounts.list(filter) }
        }
        case 'mount': {
          const record = mounts.mount({
            surfaceId: requireString(args, 'surfaceId'),
            slot: requireString(args, 'slot'),
            order: args.order as number | undefined,
            visible: args.visible as boolean | undefined,
          })
          return { ok: true, action, mount: record }
        }
        case 'unmount': {
          const removed = mounts.unmount({
            surfaceId: requireString(args, 'surfaceId'),
            slot: args.slot === undefined ? undefined : requireString(args, 'slot'),
          })
          return { ok: true, action, removed }
        }
        case 'update': {
          const record = mounts.update({
            surfaceId: requireString(args, 'surfaceId'),
            slot: args.slot === undefined ? undefined : requireString(args, 'slot'),
            order: args.order as number | undefined,
            visible: args.visible as boolean | undefined,
          })
          return { ok: true, action, mount: record }
        }
        default:
          return { ok: false, code: 'UNKNOWN_ACTION', message: `unsupported action: ${action}` }
      }
    } catch (error) {
      return toToolError(error)
    }
  },
}

const fallbackService = createMemorySurfacesMountService()

/** 允许宿主把挂载表绑定到一次执行作用域上，避免全局单例串味。 */
const mountServiceFromScope = new WeakMap<object, SurfacesMountService>()

export function bindMountService(scope: object, service: SurfacesMountService): void {
  mountServiceFromScope.set(scope, service)
}

/**
 * 插件入口：注册 surfaces.mounts 工具。
 * 该入口只注册一项能力，不与其它工具面混装。
 */
export function apply(ctx: AghContext): void {
  const service = resolveService(ctx)
  ctx.tools.register({
    ...surfacesMountsTool,
    async execute(args, exec) {
      return surfacesMountsTool.execute.call({ service } as unknown as object, args, exec)
    },
  })
}

export default apply
