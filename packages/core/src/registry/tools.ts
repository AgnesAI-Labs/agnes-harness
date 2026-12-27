import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Disposer, type Seq } from '@agnes/core-common/types'
import { OwnedRegistryTable } from '@agnes/core-ledger/registry/owner-batch'
import {
  checkToolDef,
  estimateTokens,
  TOOL_DESCRIPTION_MAX_LENGTH,
  type ToolDef,
  type ToolMeta,
} from '@agnes/extension-api'
import type { ActionReviewPort } from '../execution/turn/action-review.js'
import { sanitize } from '../request/derive.js'
import { modelToolSchema, prepareToolSchema } from '../request/tool-schema.js'

export type TrustTier = 'builtin' | 'trusted'
export type ExecutionDomain = 'workspace' | 'host-computer-use' | 'host-native-action'
const reviews = new WeakMap<RegisteredTool, () => ActionReviewPort | undefined>()
export function actionReviewFor(tool: RegisteredTool) {
  return reviews.get(tool)?.()
}
/** Execution provenance is set by Host registration, never by a ToolDef or model argument. */
export type ToolExecutionBinding = Readonly<{
  rowId: string
  exportName: string
  snapshotId: string
  configDigest: string
}>
/** Host adapter for a literal write. Receipt paths address the tool's structured business result. */
export type ActionRoles = Readonly<{
  /** Host attests that this adapter implements the physical ActionDispatch contract. */
  physicalReceiver?: true
  verb: string
  target: string
  body: string
  receipt?: Readonly<{
    target: string
    body: string
    state?: Readonly<{ field: string; equals: string | boolean }>
  }>
  readSource?: Readonly<{ tool: string; argument: string; resource: string; body: string; complete: string }>
}>
/**
 * Host's live check that a plugin may still call models. `check` throws when it cannot tell, which
 * refuses one call and ends none. `signal` aborts once the plugin may not; read it after `check`,
 * because a plugin the owner enables again gets a new one.
 */
export type SideCallAuthority = Readonly<{ check(): boolean; signal: AbortSignal }>
export type ToolSource = {
  action?: ActionRoles
  source: string
  /** Canonical installed row identity supplied only by Host assembly, distinct from internal owner. */
  pluginRowId?: string
  /** Invocation-scoped port authorized by Host; never copied from a tool definition. */
  sideCall?: true
  /** Present when the port depends on the owner still trusting the plugin; a release grant has none. */
  sideCallAuthority?: SideCallAuthority
  trust: TrustTier
  /** Host-attested package identity and manifest version; never copied from classifier output. */
  packageIdentity?: string
  packageVersion?: string
  executionBinding?: ToolExecutionBinding
  /** Only Host assembly may request this, and the registry verifies the Host attestation shape. */
  executionDomain?: ExecutionDomain
  /** Private Host assembly capability. Neither the visible definition nor its source carries it. */
  actionReview?: ActionReviewPort
  /** Only the issuing Host can attest that the original profile service is still mounted. */
  actionReviewCurrent?: () => boolean
  /**
   * Fixed dispatch position among the built-in hook layer (third-party-transform-directive-hooks
   * design §3). Only Host assembly may set this, and only for a registration it has attested as
   * `trust: 'builtin'` (or a plugin row that legitimately replaced one) — a plugin can never reach
   * this field itself. Unset means the third-party layer: registered after every ranked entry, in
   * registration order. Meaningless for tool registrations; only `HookRegistry` reads it.
   */
  hookRank?: number
  /** Per-registration time limit validated and supplied only by Host assembly. */
  hookTimeoutMs?: number
  /** Host-attested permission to convert context hook refusal into a blocked turn. */
  contextBlocking?: boolean
}
export type RegisteredTool = ToolDef & {
  source: ToolSource
  packageIdentity?: string
  packageVersion?: string
  executionDomain: ExecutionDomain
  definitionFingerprint: string
  disclosureIssue?: string | undefined
  executionBinding?: ToolExecutionBinding | undefined
}
export type RegistrySnapshot = {
  readonly defs: ReadonlyArray<ToolDef>
  readonly byName: ReadonlyMap<string, RegisteredTool>
  readonly hash: string
  readonly takenAtSeq: Seq
}

/**
 * The tools one assembled session can call, and the frozen view of that table a request is derived
 * against. The table is live — an extension may register and dispose while a session runs — so a
 * request records the snapshot it was built from rather than reading the table twice.
 */
export class ToolRegistry {
  readonly #issuer = crypto.randomUUID()
  #issue = 0
  readonly #table = new OwnedRegistryTable<RegisteredTool>(true)

  get size(): number {
    return this.#table.size
  }

  /** Called after every change to the live tool set; returns the unsubscribe function. */
  onChange(listener: () => void): () => void {
    return this.#table.onChange(listener)
  }

  add(def: ToolDef, meta: ToolSource): Disposer {
    // Materialize the two caller-owned records exactly once. Accessor-backed definitions and Host
    // metadata must not be able to answer validation, fingerprinting and ownership with different
    // values during one registration.
    const input = { ...def } as ToolDef
    const source = { ...meta }
    const materializedMeta = materializeToolMeta(input.meta)
    const candidateDefinition: ToolDef = {
      ...input,
      parameters: cloneFrozenSchema(input.parameters),
      ...(input.modelParameters === undefined
        ? {}
        : { modelParameters: cloneFrozenSchema(input.modelParameters) }),
      meta: materializedMeta as ToolMeta,
    }
    const registeredSource = Object.freeze({
      ...source,
      ...(source.action ? { action: freezeActionRoles(source.action, candidateDefinition) } : {}),
    })
    // The author-facing package owns what "well formed" means: the name grammar, required safety
    // keys, the replay and requiresApproval enums, the per-key costHint shape and the four
    // booleans. Re-stating any of it here would let a tool that fails the author-facing check still
    // register in the kernel, and the two gates would drift apart one key at a time.
    const check = checkToolDef(candidateDefinition)
    const name = (candidateDefinition as { name?: unknown }).name
    // Derivation sanitizes the description before it ships, and the markers it writes are longer than
    // what they replace; bounding the sanitized text too keeps every registered tool inside the wire.
    const problems = !check.ok
      ? check.problems
      : sanitize(candidateDefinition.description).length > TOOL_DESCRIPTION_MAX_LENGTH
        ? [`description: exceeds ${TOOL_DESCRIPTION_MAX_LENGTH} after sanitization`]
        : []
    if (problems.length)
      throw new CoreError(
        'E_TOOLDEF_META',
        `${registeredSource.source}: ${String(name)}: ${problems.join('; ')}`,
        {
          name,
          source: registeredSource.source,
          problems,
        },
      )
    const registeredDefinition: ToolDef = {
      ...candidateDefinition,
      meta: snapshotToolMeta(candidateDefinition.meta),
    }
    const executionDomain = attestExecutionDomain(registeredSource)
    const definitionFingerprint = fingerprintToolDefinition(registeredDefinition, registeredSource)
    if (this.#table.get(registeredDefinition.name))
      throw new CoreError('E_REGISTRY_DUPLICATE', registeredDefinition.name)
    const entry: RegisteredTool = Object.freeze({
      ...registeredDefinition,
      // Scope authorization comes only from Host metadata. Package provenance remains separate
      // attestation data and must not leak into hook/resource registrations that share ToolSource.
      source: Object.freeze({
        source: registeredSource.source,
        trust: registeredSource.trust,
        ...(registeredSource.action ? { action: registeredSource.action } : {}),
        ...(registeredSource.pluginRowId ? { pluginRowId: registeredSource.pluginRowId } : {}),
        ...(registeredSource.sideCall === true ? { sideCall: true as const } : {}),
        ...(registeredSource.sideCallAuthority
          ? { sideCallAuthority: registeredSource.sideCallAuthority }
          : {}),
      }),
      ...(registeredSource.packageIdentity === undefined
        ? {}
        : { packageIdentity: registeredSource.packageIdentity }),
      ...(registeredSource.packageVersion === undefined
        ? {}
        : { packageVersion: registeredSource.packageVersion }),
      executionDomain,
      definitionFingerprint,
      disclosureIssue: this.#issuer + '/' + ++this.#issue,
      // Explicitly overwrite a same-named property smuggled into a plugin's ToolDef.
      executionBinding: registeredSource.executionBinding
        ? Object.freeze({ ...registeredSource.executionBinding })
        : undefined,
    })
    const { actionReview, actionReviewCurrent } = registeredSource
    if (actionReview) {
      const { instanceId, generation, integrity } = actionReview
      reviews.set(entry, () => {
        if (actionReviewCurrent && !actionReviewCurrent()) return
        if (
          actionReview.instanceId === instanceId &&
          actionReview.generation === generation &&
          actionReview.integrity === integrity
        )
          return actionReview
      })
    }
    prepareToolSchema(entry)
    const dispose = this.#table.add(registeredSource.source, registeredDefinition.name, entry)
    return dispose
  }

  /** Publish the owner's immutable registration, including its issuance and execution lease. */
  copyRegistration(source: ToolRegistry, name: string) {
    const entry = source.resolve(name)
    if (!entry) throw new CoreError('E_RELATION', 'Tool registration was withdrawn')
    return this.#table.add(entry.source.source, name, entry)
  }

  /** Preserve the original immutable registration and its private review on a generation copy.
   * A structural clone or author-supplied ToolDef carries no authority. */
  adoptNative(registration: RegisteredTool): Disposer {
    if (!actionReviewFor(registration) || registration.executionDomain !== 'host-native-action')
      throw new CoreError('E_TOOLDEF_META', 'missing Host registration')
    if (this.#table.get(registration.name)) throw new CoreError('E_REGISTRY_DUPLICATE', registration.name)
    return this.#table.add(registration.source.source, registration.name, registration)
  }

  prepareOwnerReplacement(owner: string, candidate: ToolRegistry) {
    return this.#table.prepare(owner, candidate.#table)
  }

  registrations(owner: string): string[] {
    return this.#table
      .values()
      .filter((entry) => entry.source.source === owner)
      .map((entry) => `tool:${entry.name}`)
  }

  resolve(name: string): RegisteredTool | undefined {
    return this.#table.get(name)
  }

  list(filter: { trust?: TrustTier; names?: Iterable<string>; deferred?: boolean } = {}): ToolDef[] {
    const names = filter.names ? new Set(filter.names) : undefined
    return [...this.#table.values()].filter(
      (d) =>
        (filter.trust === undefined || d.source.trust === filter.trust) &&
        (!names || names.has(d.name)) &&
        (filter.deferred === undefined || (d.meta.deferLoading === true) === filter.deferred),
    )
  }

  /**
   * The table as of one seq. Sorted by name so the hash does not depend on registration order, and
   * hashed over names and parameter schemas — the two things a model actually sees, and therefore
   * the two whose change makes a cached prefix no longer describe the tools on offer.
   */
  snapshot(seq: Seq): RegistrySnapshot {
    const defs = Object.freeze(
      resolveAutoDeferral([...this.#table.values()]).sort((a, b) => a.name.localeCompare(b.name)),
    )
    const byName = new Map(defs.map((d) => [d.name, d]))
    const hash = sha256Hex(canonicalJson(defs.map((d) => ({ name: d.name, parameters: d.parameters }))))
    // Shallow on purpose: the snapshot and its list are immutable, while the ToolDef objects inside
    // still belong to whoever registered them — freezing those would change an object the caller is
    // still holding.
    return Object.freeze({ defs, byName, hash, takenAtSeq: seq })
  }
}

/** `deferLoading: 'auto'` tools stay visible up to this many in one turn catalog. Measured: one
 * typical MCP server of 15 tools costs about 2,750 schema tokens on every request. */
export const AUTO_DEFER_MAX_TOOLS = 15
/** ...and up to this many estimated schema tokens, so a few huge schemas also defer. */
export const AUTO_DEFER_MAX_TOKENS = 4000

/** Estimated schema size of one tool as the model would receive it. */
const estimates = new WeakMap<object, number>()
function schemaTokens(def: ToolDef, modelProjection: boolean): number {
  const schema = modelProjection ? modelToolSchema(def) : def
  const cached = estimates.get(schema)
  if (cached !== undefined) return cached
  const size = estimateTokens(schema.name + schema.description + JSON.stringify(schema.parameters))
  if (Object.isFrozen(schema)) estimates.set(schema, size)
  return size
}

/**
 * Settles `deferLoading: 'auto'` for one snapshot, so every reader of a turn catalog sees a plain
 * boolean. Auto tools are judged together: while the model-visible ones are few and small enough
 * they stay visible as eager tools, and past either limit they are all deferred and found through
 * `tool_search` when both discovery tools are reachable eagerly; otherwise auto stays visible.
 * One shared decision keeps the cached request prefix stable until the auto set
 * itself changes. A tool loaded by `tool_describe` stays loaded through core's disclosure record.
 */
const autoDecisions = new WeakSet<ToolDef>()
export function resolveAutoDeferral<T extends ToolDef>(defs: readonly T[], modelProjection = false): T[] {
  const auto = defs.filter((def) => def.meta.deferLoading === 'auto' || autoDecisions.has(def))
  if (auto.length === 0) return [...defs]
  const counted = auto.filter((def) => def.meta.modelVisible !== false)
  let tokens = 0
  for (const def of counted) tokens += schemaTokens(def, modelProjection)
  // Auto is a payload optimization, not permission to hide capabilities in a distribution
  // without a reachable discovery path. Explicit author choices remain untouched.
  const discoveryReady = ['tool_search', 'tool_describe'].every((name) =>
    defs.some(
      (def) =>
        def.name === name &&
        def.meta.modelVisible !== false &&
        def.meta.requiresImageInput !== true &&
        def.meta.deferLoading !== true &&
        def.meta.deferLoading !== 'auto',
    ),
  )
  const defer = discoveryReady && (counted.length > AUTO_DEFER_MAX_TOOLS || tokens > AUTO_DEFER_MAX_TOKENS)
  const selected = new Set(auto)
  return defs.map((def) => {
    if (!selected.has(def) || def.meta.deferLoading === defer) return def
    const projected = { ...def, meta: Object.freeze({ ...def.meta, deferLoading: defer }) }
    autoDecisions.add(projected)
    return projected
  })
}

function materializeToolMeta(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const materialized = { ...(value as Record<string, unknown>) }
  if (
    Object.hasOwn(materialized, 'costHint') &&
    materialized.costHint !== null &&
    typeof materialized.costHint === 'object' &&
    !Array.isArray(materialized.costHint)
  )
    materialized.costHint = { ...(materialized.costHint as Record<string, unknown>) }
  if (
    materialized.presentation &&
    typeof materialized.presentation === 'object' &&
    !Array.isArray(materialized.presentation)
  )
    materialized.presentation = { ...materialized.presentation }
  if (materialized.resultPolicy !== undefined)
    materialized.resultPolicy = cloneFrozenSchema(materialized.resultPolicy)
  if (Array.isArray(materialized.paths))
    materialized.paths = materialized.paths.map((path) =>
      path && typeof path === 'object'
        ? {
            ...path,
            ...(Array.isArray(path.nonWorkspaceSchemes)
              ? { nonWorkspaceSchemes: [...path.nonWorkspaceSchemes] }
              : {}),
          }
        : path,
    )
  return materialized
}

function snapshotToolMeta(meta: ToolMeta): ToolMeta {
  const costHint = meta.costHint === undefined ? undefined : Object.freeze({ ...meta.costHint })
  return Object.freeze({
    ...(meta.resultPolicy ? { resultPolicy: meta.resultPolicy } : {}),
    ...(meta.attestsHistory === true ? { attestsHistory: true } : {}),
    isReadOnly: meta.isReadOnly,
    isDestructive: meta.isDestructive,
    ...(meta.isPresentational === true ? { isPresentational: true } : {}),
    ...(meta.invalidArgumentLimit === undefined ? {} : { invalidArgumentLimit: meta.invalidArgumentLimit }),
    isConcurrencySafe: meta.isConcurrencySafe,
    isOpenWorld: meta.isOpenWorld,
    replay: meta.replay,
    ...(meta.presentation
      ? {
          presentation: Object.freeze({
            title: meta.presentation.title,
            description: meta.presentation.description,
            ...(meta.presentation.summary === undefined ? {} : { summary: meta.presentation.summary }),
          }),
        }
      : {}),
    ...(costHint === undefined ? {} : { costHint }),
    ...(meta.deferLoading === undefined ? {} : { deferLoading: meta.deferLoading }),
    ...(meta.discoveryGroup === undefined ? {} : { discoveryGroup: meta.discoveryGroup }),
    ...(meta.requiresApproval === undefined ? {} : { requiresApproval: meta.requiresApproval }),
    ...(meta.modelVisible === undefined ? {} : { modelVisible: meta.modelVisible }),
    ...(meta.requiresImageInput === undefined ? {} : { requiresImageInput: meta.requiresImageInput }),
    ...(meta.requiresUser === true ? { requiresUser: true } : {}),
    ...(meta.commandArg === undefined ? {} : { commandArg: meta.commandArg }),
    ...(meta.outward === true ? { outward: true } : {}),
    ...(meta.paths
      ? {
          paths: Object.freeze(
            meta.paths.map((path) =>
              Object.freeze({
                ...path,
                ...(path.nonWorkspaceSchemes
                  ? { nonWorkspaceSchemes: Object.freeze([...path.nonWorkspaceSchemes]) }
                  : {}),
              }),
            ),
          ),
        }
      : {}),
  })
}

/**
 * TypeBox schemas carry symbol keys, so structuredClone would silently drop part of the schema.
 * Copy every own property descriptor, including symbols, and freeze only the registry-owned copy.
 */
function cloneFrozenSchema<T>(value: T, seen = new WeakMap<object, object>()): T {
  if (value === null || typeof value !== 'object') return value
  const source = value as object
  const prior = seen.get(source)
  if (prior) return prior as T
  const array = Array.isArray(source)
  const prototype = Object.getPrototypeOf(source)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    throw new CoreError('E_TOOLDEF_META', 'tool parameter schema must contain only plain data')
  const clone: object = array ? [] : Object.create(prototype)
  seen.set(source, clone)
  for (const key of Reflect.ownKeys(source)) {
    if (array && key === 'length') continue
    const descriptor = Object.getOwnPropertyDescriptor(source, key)
    if (!descriptor) continue
    if (!('value' in descriptor))
      throw new CoreError('E_TOOLDEF_META', 'tool parameter schema must contain only plain data')
    Object.defineProperty(clone, key, {
      value: cloneFrozenSchema(descriptor.value, seen),
      enumerable: descriptor.enumerable === true,
      configurable: true,
      writable: true,
    })
  }
  if (array) (clone as unknown[]).length = (source as unknown[]).length
  return Object.freeze(clone) as T
}

const IDENTITY_LIMIT = 256
const VERSION_LIMIT = 128

function presentString(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
}

function attestExecutionDomain(meta: ToolSource): ExecutionDomain {
  const domain = meta.executionDomain ?? 'workspace'
  const port = meta.actionReview
  if (domain === 'host-native-action') {
    if (
      (meta.trust !== 'builtin' && meta.trust !== 'trusted') ||
      !presentString(meta.packageVersion, VERSION_LIMIT) ||
      !port ||
      ![meta.source, meta.packageIdentity, port.generation, port.integrity, port.instanceId].every((v) =>
        presentString(v, IDENTITY_LIMIT),
      ) ||
      ![port.prepare, port.recheck, port.commitCheck, port.issuePermit, port.invocation].every(
        (v) => typeof v === 'function',
      )
    )
      throw new CoreError('E_TOOLDEF_META', 'host-native-action requires authenticated Host review')
    return domain
  }
  // The legacy domain remains readable on persisted calls only.
  if (port !== undefined || meta.actionReviewCurrent !== undefined || domain !== 'workspace')
    throw new CoreError('E_TOOLDEF_META', 'invalid execution domain')
  return domain
}

export function fingerprintToolDefinition(def: ToolDef, meta: ToolSource): string {
  if (meta.executionDomain === 'host-native-action') {
    const { actionReview, executionDomain, ...source } = meta
    if (!actionReview) throw new CoreError('E_TOOLDEF_META', 'missing review port')
    const { generation, instanceId, integrity } = actionReview
    return sha256Hex(
      canonicalJson({
        executionDomain,
        source: meta.source,
        generation,
        instanceId,
        integrity,
        definition: fingerprintToolDefinition(def, source),
      }),
    )
  }
  if (def.classify) {
    if (
      !presentString(meta.packageIdentity, IDENTITY_LIMIT) ||
      !presentString(meta.packageVersion, VERSION_LIMIT)
    )
      throw new CoreError(
        'E_TOOLDEF_META',
        'classified tools require Host-attested package identity and version',
        {
          name: def.name,
          source: meta.source,
        },
      )
    return sha256Hex(
      canonicalJson({
        packageIdentity: meta.packageIdentity,
        packageVersion: meta.packageVersion,
        name: def.name,
        parametersHash: sha256Hex(canonicalJson(def.parameters)),
        ...(def.meta.paths ? { paths: def.meta.paths } : {}),
        ...(def.meta.requiresImageInput === true ? { requiresImageInput: true } : {}),
        ...(def.meta.modelVisible === false ? { modelVisible: false } : {}),
        ...(def.meta.attestsHistory === true ? { attestsHistory: true } : {}),
        policyVersion: def.policyVersion,
        isConcurrencySafe: def.meta.isConcurrencySafe,
        isOpenWorld: def.meta.isOpenWorld,
      }),
    )
  }
  // Legacy static tools have no author-managed policyVersion. Include precisely the safety fields
  // that are converted into their persisted call policy so a change parks an old open call.
  return sha256Hex(
    canonicalJson({
      packageIdentity: meta.packageIdentity ?? meta.source,
      packageVersion: meta.packageVersion ?? 'legacy',
      name: def.name,
      parametersHash: sha256Hex(canonicalJson(def.parameters)),
      ...(def.meta.paths ? { paths: def.meta.paths } : {}),
      ...(def.meta.requiresImageInput === true ? { requiresImageInput: true } : {}),
      ...(def.meta.modelVisible === false ? { modelVisible: false } : {}),
      ...(def.meta.attestsHistory === true ? { attestsHistory: true } : {}),
      policyVersion: 'static-v1',
      policy: {
        isReadOnly: def.meta.isReadOnly,
        isDestructive: def.meta.isDestructive,
        // False is the historical default, so only an explicit declaration changes this fingerprint.
        ...(def.meta.isPresentational === true ? { isPresentational: true } : {}),
        isConcurrencySafe: def.meta.isConcurrencySafe,
        isOpenWorld: def.meta.isOpenWorld,
        replay: def.meta.replay,
        requiresApproval: def.meta.requiresApproval ?? (def.meta.isDestructive ? 'destructive' : 'never'),
        approvalScopes: [],
      },
    }),
  )
}

function freezeActionRoles(input: ActionRoles, def: ToolDef): ActionRoles {
  const { verb, target, body, receipt, readSource, physicalReceiver } = structuredClone(input)
  const field = (value: string) => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value)
  if (
    !verb ||
    !/^[\p{L}][\p{L} _-]{0,63}$/u.test(verb) ||
    !field(target) ||
    !field(body) ||
    target === body ||
    def.meta.isReadOnly ||
    ![target, body].every(
      (k) =>
        Object.hasOwn(def.parameters.properties ?? {}, k) && def.parameters.properties[k].type === 'string',
    ) ||
    (readSource &&
      ![
        readSource.tool,
        readSource.argument,
        readSource.resource,
        readSource.body,
        readSource.complete,
      ].every(field)) ||
    (receipt &&
      (!field(receipt.target) ||
        !field(receipt.body) ||
        receipt.target === receipt.body ||
        (receipt.state &&
          (!field(receipt.state.field) || !['boolean', 'string'].includes(typeof receipt.state.equals)))))
  ) {
    throw new CoreError(
      'E_TOOLDEF_META',
      'literal action roles must bind distinct string fields on a writing tool',
    )
  }
  return Object.freeze({
    ...(physicalReceiver === true ? { physicalReceiver } : {}),
    verb,
    target,
    body,
    ...(receipt
      ? {
          receipt: Object.freeze({
            ...receipt,
            ...(receipt.state ? { state: Object.freeze(receipt.state) } : {}),
          }),
        }
      : {}),
    ...(readSource ? { readSource: Object.freeze(readSource) } : {}),
  })
}
