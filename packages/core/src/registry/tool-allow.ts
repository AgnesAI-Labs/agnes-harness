import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type RegisteredTool, type RegistrySnapshot, resolveAutoDeferral, ToolRegistry } from './tools.js'

type EagerMatcher = ReadonlySet<string> | 'all' | Readonly<{ test: (tool: RegisteredTool) => boolean }>

function promoteTool(tool: RegisteredTool, eager: EagerMatcher): RegisteredTool {
  if (tool.meta.deferLoading === false) return tool
  if (eager === 'all' || ('test' in eager ? eager.test(tool) : eager.has(tool.name)))
    return Object.freeze({ ...tool, meta: Object.freeze({ ...tool.meta, deferLoading: false }) })
  return tool
}

const RESOLVE_UNSETTLED = Symbol('resolveUnsettled')
const RESOLVE_ALL_UNSETTLED = Symbol('resolveAllUnsettled')

function resolveFrom(registry: ToolRegistry, name: string): RegisteredTool | undefined {
  return registry instanceof ToolRegistryView ? registry[RESOLVE_UNSETTLED](name) : registry.resolve(name)
}

function resolveAllFrom(registry: ToolRegistry): Map<string, RegisteredTool> {
  if (registry instanceof ToolRegistryView) return registry[RESOLVE_ALL_UNSETTLED]()
  const result = new Map<string, RegisteredTool>()
  for (const tool of registry.list()) {
    const resolved = registry.resolve(tool.name)
    if (resolved) result.set(tool.name, resolved)
  }
  return result
}

/** A live catalog view. Tool policy still decides what each visible tool may do. */
export class ToolRegistryView extends ToolRegistry {
  private readonly allowed: () => ReadonlySet<string>
  private readonly eager: () => EagerMatcher
  constructor(
    source: ToolRegistry,
    names: readonly string[] | (() => readonly string[]),
    eager:
      | readonly string[]
      | (() => readonly string[])
      | 'all'
      | Readonly<{ test: (tool: RegisteredTool) => boolean }> = [],
  ) {
    super()
    this.source = source
    if (typeof eager === 'function') this.eager = () => new Set(eager())
    else if (eager === 'all' || (!Array.isArray(eager) && 'test' in eager)) this.eager = () => eager
    else {
      const fixed = new Set(eager)
      this.eager = () => fixed
    }
    this.add = source.add.bind(source)
    this.registrations = source.registrations.bind(source)
    this.onChange = source.onChange.bind(source)
    this.prepareOwnerReplacement = source.prepareOwnerReplacement.bind(source)
    const fixed = typeof names === 'function' ? undefined : new Set(names)
    this.allowed = () => fixed ?? new Set(typeof names === 'function' ? names() : names)
  }
  private readonly source: ToolRegistry
  override readonly add: ToolRegistry['add']
  override readonly registrations: ToolRegistry['registrations']
  override readonly onChange: ToolRegistry['onChange']
  override readonly prepareOwnerReplacement: ToolRegistry['prepareOwnerReplacement'];
  [RESOLVE_UNSETTLED](name: string): RegisteredTool | undefined {
    if (!this.allowed().has(name)) return undefined
    const base = resolveFrom(this.source, name)
    return base ? promoteTool(base, this.eager()) : undefined
  }
  [RESOLVE_ALL_UNSETTLED](): Map<string, RegisteredTool> {
    const allowed = this.allowed()
    const eager = this.eager()
    const result = new Map<string, RegisteredTool>()
    for (const [name, tool] of resolveAllFrom(this.source)) {
      if (!allowed.has(name)) continue
      result.set(name, promoteTool(tool, eager))
    }
    return result
  }
  override resolve(name: string) {
    return this.allowed().has(name) ? this.source.resolve(name) : undefined
  }
  override get size(): number {
    return this.list().length
  }
  override list(filter: Parameters<ToolRegistry['list']>[0] = {}) {
    if (filter.deferred === undefined) {
      const allowed = this.allowed()
      return this.source.list(filter).filter((tool) => allowed.has(tool.name))
    }
    const visible = [...this[RESOLVE_ALL_UNSETTLED]().values()]
    const names = filter.names ? new Set(filter.names) : undefined
    return resolveAutoDeferral(visible).filter(
      (tool) =>
        (filter.trust === undefined || tool.source.trust === filter.trust) &&
        (!names || names.has(tool.name)) &&
        (tool.meta.deferLoading === true) === filter.deferred,
    )
  }
  override snapshot(seq: number): RegistrySnapshot {
    const original = this.source.snapshot(seq)
    const unsettled = this[RESOLVE_ALL_UNSETTLED]()
    // Eager names affect disclosure only after the authoritative visibility filter.
    const candidates: RegisteredTool[] = []
    for (const { name } of original.defs) {
      const tool = unsettled.get(name)
      if (!tool) continue
      candidates.push(tool)
    }
    const defs = Object.freeze(resolveAutoDeferral(candidates))
    if (defs.length === original.defs.length && defs.every((tool, i) => tool === original.defs[i]))
      return original
    return Object.freeze({
      ...original,
      defs,
      byName: new Map(defs.map((tool) => [tool.name, tool])),
      hash: sha256Hex(canonicalJson(defs.map(({ name, parameters }) => ({ name, parameters })))),
    })
  }
}

/**
 * A live view of `source` without the tools named in `hidden`. Unlike a view by allowed names it
 * never lists its source to answer a lookup, and over the same tool objects as last time a snapshot
 * reuses the list and hash it computed then instead of filtering and hashing again.
 */
export class WithoutToolsView extends ToolRegistryView {
  private last?: Readonly<{ from: readonly unknown[]; narrowed: Omit<RegistrySnapshot, 'takenAtSeq'> }>
  constructor(
    private readonly base: ToolRegistry,
    private readonly hidden: ReadonlySet<string>,
  ) {
    super(base, () =>
      base
        .list()
        .map((tool) => tool.name)
        .filter((name) => !hidden.has(name)),
    )
  }
  override [RESOLVE_UNSETTLED](name: string): RegisteredTool | undefined {
    if (this.hidden.has(name)) return undefined
    return resolveFrom(this.base, name)
  }
  override [RESOLVE_ALL_UNSETTLED](): Map<string, RegisteredTool> {
    const result = new Map<string, RegisteredTool>()
    for (const [name, tool] of resolveAllFrom(this.base)) {
      if (!this.hidden.has(name)) result.set(name, tool)
    }
    return result
  }
  override resolve(name: string) {
    return this.hidden.has(name) ? undefined : this.base.resolve(name)
  }
  override list(filter: Parameters<ToolRegistry['list']>[0] = {}) {
    return this.base.list(filter).filter((tool) => !this.hidden.has(tool.name))
  }
  override snapshot(seq: number): RegistrySnapshot {
    const original = this.base.snapshot(seq)
    if (!original.defs.some((tool) => this.hidden.has(tool.name))) return original
    let last = this.last
    if (
      !last ||
      last.from.length !== original.defs.length ||
      last.from.some((tool, i) => tool !== original.defs[i])
    ) {
      const defs = Object.freeze(original.defs.filter((tool) => !this.hidden.has(tool.name)))
      last = {
        from: original.defs,
        narrowed: {
          defs,
          byName: new Map([...original.byName].filter(([name]) => !this.hidden.has(name))),
          hash: sha256Hex(canonicalJson(defs.map(({ name, parameters }) => ({ name, parameters })))),
        },
      }
      this.last = last
    }
    return Object.freeze({ ...last.narrowed, takenAtSeq: original.takenAtSeq })
  }
}
