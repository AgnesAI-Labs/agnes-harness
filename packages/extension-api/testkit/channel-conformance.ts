import type { JsonValue } from '@agnes/protocol'
import { parseSemver } from '../src/api-range.js'
import { type ChannelProvider, channelKind } from '../src/channel.js'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelEvent,
  ConnectOptions,
} from '../src/channel-contract.js'

export interface ChannelConformanceInboundMessage {
  eventId: string
  messageId?: string
  chatId: string
  chatType?: 'dm' | 'group' | 'thread'
  threadId?: string
  accountId?: string
  userId?: string
  displayName?: string
  text: string
  mentionsBot?: boolean
}

export interface ChannelConformanceGateway {
  /** Non-sensitive provider config passed to `provider.create({ config })`. Defaults to `{}`. */
  config?(instanceId: string): JsonValue
  /** Synthetic credentials matching `manifest.credentials.required` for `adapter.connect(...)`. */
  credentials?(instanceId: string): Record<string, string>
  /** Deliver an inbound message to the connected adapter for `instanceId`. */
  emitMessage(
    instanceId: string,
    message: ChannelConformanceInboundMessage,
    adapter: ChannelAdapter,
  ): Promise<void> | void
  /**
   * Optional: deliver a message onto a stale/disconnected handle of `instanceId` to verify
   * epoch fencing. Falls back to `emitMessage` after `disconnect()` / `signal.abort()`.
   */
  emitStaleMessage?(
    instanceId: string,
    message: ChannelConformanceInboundMessage,
    staleAdapter: ChannelAdapter,
  ): Promise<void> | void
  /** Optional: invoke a failing outbound operation to verify error paths never echo credentials. */
  triggerSendError?(adapter: ChannelAdapter, instanceId: string): Promise<void>
}

export interface ChannelConformanceOptions {
  createProvider: () => ChannelProvider
  fakeGateway: ChannelConformanceGateway
}

class ChannelConformanceError extends Error {
  constructor(testCase: string, detail: string) {
    super(`Channel conformance (${testCase}): ${detail}`)
    this.name = 'ChannelConformanceError'
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index]))
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  const keysB = Object.keys(recB)
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => Object.hasOwn(recB, key) && deepEqual(recA[key], recB[key]))
}

function assert(condition: unknown, testCase: string, detail: string): asserts condition {
  if (!condition) throw new ChannelConformanceError(testCase, detail)
}

function credentialsFor(provider: ChannelProvider, gateway: ChannelConformanceGateway, instanceId: string) {
  if (gateway.credentials) return { ...gateway.credentials(instanceId) }
  const result: Record<string, string> = {}
  for (const key of provider.manifest.credentials.required) {
    result[key] = ['conf', instanceId, key, 'val'].join('-')
  }
  return result
}

function configFor(gateway: ChannelConformanceGateway, instanceId: string): JsonValue {
  return gateway.config ? gateway.config(instanceId) : {}
}

function createLeakCheckingLogger(
  testCase: string,
  secrets: readonly string[],
  leaks: string[],
): ConnectOptions['log'] {
  const inspect = (level: string, message: string, meta?: Record<string, unknown>) => {
    const serialized = `${message} ${meta ? JSON.stringify(meta) : ''}`
    for (const secret of secrets) {
      if (secret.length > 0 && serialized.includes(secret)) {
        leaks.push(`${testCase}: credential value leaked to log.${level}`)
      }
    }
  }
  return {
    info: (message, meta) => inspect('info', message, meta),
    warn: (message, meta) => inspect('warn', message, meta),
    error: (message, meta) => inspect('error', message, meta),
  }
}

function assertNoSecretLeak(text: string, secrets: readonly string[], testCase: string, where: string): void {
  for (const secret of secrets) {
    assert(!secret || !text.includes(secret), testCase, `credential value leaked in ${where}`)
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function checkManifest(provider: ChannelProvider): void {
  const testCase = 'manifest'
  try {
    channelKind.validate(provider)
  } catch (error) {
    throw new ChannelConformanceError(
      testCase,
      error instanceof Error ? error.message : 'invalid channel provider manifest',
    )
  }
  assert(parseSemver(provider.version) !== null, testCase, 'provider.version must be valid semver')
}

function checkCapabilities(provider: ChannelProvider, adapter: ChannelAdapter): ChannelCapabilities {
  const testCase = 'capabilities'
  const caps = adapter.capabilities()
  assert(caps && typeof caps === 'object', testCase, 'capabilities() must return an object')
  for (const required of ['edit', 'card', 'thread', 'attachment'] as const) {
    assert(typeof caps[required] === 'boolean', testCase, `capabilities().${required} must be boolean`)
  }
  for (const [key, value] of Object.entries(caps)) {
    if (key === 'read') continue
    if (value === true) {
      const declared = provider.manifest.capabilities[key as keyof typeof provider.manifest.capabilities]
      assert(declared === true, testCase, `capabilities().${key} exceeds provider.manifest.capabilities`)
    }
  }
  if (caps.read !== undefined) {
    assert(caps.read && typeof caps.read === 'object', testCase, 'capabilities().read must be an object')
    const readMethods: Readonly<Record<string, keyof ChannelAdapter>> = {
      messages: 'fetchMessages',
      threads: 'listThread',
      history: 'listHistory',
      chats: 'listChats',
      members: 'listMembers',
    }
    for (const [readKey, enabled] of Object.entries(caps.read)) {
      const method = readMethods[readKey]
      assert(method !== undefined, testCase, `unknown capabilities().read key: ${readKey}`)
      assert(typeof enabled === 'boolean', testCase, `capabilities().read.${readKey} must be boolean`)
      if (enabled) {
        assert(
          typeof adapter[method] === 'function',
          testCase,
          `capabilities().read.${readKey} requires adapter.${String(method)}()`,
        )
      }
    }
  }
  return caps
}

async function checkMultiInstanceIsolation(
  provider: ChannelProvider,
  gateway: ChannelConformanceGateway,
  leaks: string[],
): Promise<void> {
  const testCase = 'multi-instance-isolation'
  const adapterA = await provider.create({ config: configFor(gateway, 'instance-a') })
  const adapterB = await provider.create({ config: configFor(gateway, 'instance-b') })
  assert(adapterA !== adapterB, testCase, 'provider.create() must return distinct adapter instances')

  const abortA = new AbortController()
  const abortB = new AbortController()
  const credsA = credentialsFor(provider, gateway, 'instance-a')
  const credsB = credentialsFor(provider, gateway, 'instance-b')
  const eventsA: ChannelEvent[] = []
  const eventsB: ChannelEvent[] = []
  try {
    await adapterA.connect({
      credentials: credsA,
      signal: abortA.signal,
      onEvent: (event) => {
        eventsA.push(event)
      },
      log: createLeakCheckingLogger(testCase, Object.values(credsA), leaks),
    })
    await adapterB.connect({
      credentials: credsB,
      signal: abortB.signal,
      onEvent: (event) => {
        eventsB.push(event)
      },
      log: createLeakCheckingLogger(testCase, Object.values(credsB), leaks),
    })

    await gateway.emitMessage(
      'instance-a',
      { eventId: 'iso-a-1', chatId: 'chat-a', text: 'hello a' },
      adapterA,
    )
    await tick()
    assert(
      eventsA.some((event) => event.eventId === 'iso-a-1'),
      testCase,
      'instance-a did not receive its inbound message',
    )
    assert(eventsB.length === 0, testCase, 'instance-a inbound message bled into instance-b')

    await gateway.emitMessage(
      'instance-b',
      { eventId: 'iso-b-1', chatId: 'chat-b', text: 'hello b' },
      adapterB,
    )
    await tick()
    assert(
      eventsB.some((event) => event.eventId === 'iso-b-1'),
      testCase,
      'instance-b did not receive its inbound message',
    )
    assert(
      !eventsA.some((event) => event.eventId === 'iso-b-1'),
      testCase,
      'instance-b inbound message bled into instance-a',
    )

    await adapterA.disconnect()
    await gateway.emitMessage(
      'instance-b',
      { eventId: 'iso-b-2', chatId: 'chat-b', text: 'still alive' },
      adapterB,
    )
    await tick()
    assert(
      eventsB.some((event) => event.eventId === 'iso-b-2'),
      testCase,
      'disconnecting instance-a disrupted sibling instance-b',
    )
  } finally {
    await adapterA.disconnect().catch(() => {})
    await adapterB.disconnect().catch(() => {})
  }
}

async function checkEpochFencing(
  provider: ChannelProvider,
  gateway: ChannelConformanceGateway,
  leaks: string[],
): Promise<void> {
  const testCase = 'epoch-fencing'
  const adapter1 = await provider.create({ config: configFor(gateway, 'instance-epoch') })
  const adapter2 = await provider.create({ config: configFor(gateway, 'instance-epoch') })
  const abort1 = new AbortController()
  const abort2 = new AbortController()
  const creds = credentialsFor(provider, gateway, 'instance-epoch')
  const epoch1Events: ChannelEvent[] = []
  const epoch2Events: ChannelEvent[] = []
  const emitStale = gateway.emitStaleMessage ?? gateway.emitMessage
  try {
    await adapter1.connect({
      credentials: creds,
      signal: abort1.signal,
      onEvent: (event) => {
        epoch1Events.push(event)
      },
      log: createLeakCheckingLogger(testCase, Object.values(creds), leaks),
    })
    await gateway.emitMessage(
      'instance-epoch',
      { eventId: 'epoch-1-live', chatId: 'chat-epoch', text: 'first epoch' },
      adapter1,
    )
    await tick()
    assert(
      epoch1Events.some((event) => event.eventId === 'epoch-1-live'),
      testCase,
      'first epoch did not receive live event',
    )

    await adapter1.disconnect()
    await adapter1.disconnect() // disconnect must be idempotent
    await emitStale(
      'instance-epoch',
      { eventId: 'epoch-1-stale', chatId: 'chat-epoch', text: 'stale after disconnect' },
      adapter1,
    )
    await tick()
    assert(
      !epoch1Events.some((event) => event.eventId === 'epoch-1-stale'),
      testCase,
      'stale-epoch callback leaked to onEvent after disconnect()',
    )

    await adapter2.connect({
      credentials: creds,
      signal: abort2.signal,
      onEvent: (event) => {
        epoch2Events.push(event)
      },
      log: createLeakCheckingLogger(testCase, Object.values(creds), leaks),
    })
    await gateway.emitMessage(
      'instance-epoch',
      { eventId: 'epoch-2-live', chatId: 'chat-epoch', text: 'second epoch' },
      adapter2,
    )
    await tick()
    assert(
      epoch2Events.some((event) => event.eventId === 'epoch-2-live'),
      testCase,
      'reconnected epoch did not receive fresh event',
    )
    assert(
      !epoch1Events.some((event) => event.eventId === 'epoch-2-live'),
      testCase,
      'fresh-epoch event leaked to disconnected first-epoch handler',
    )

    abort2.abort()
    await tick()
    await emitStale(
      'instance-epoch',
      { eventId: 'epoch-2-after-abort', chatId: 'chat-epoch', text: 'stale after abort' },
      adapter2,
    )
    await tick()
    assert(
      !epoch2Events.some((event) => event.eventId === 'epoch-2-after-abort'),
      testCase,
      'stale-epoch callback leaked to onEvent after signal.abort()',
    )
  } finally {
    await adapter1.disconnect().catch(() => {})
    await adapter2.disconnect().catch(() => {})
  }
}

async function checkDuplicateEventId(
  provider: ChannelProvider,
  gateway: ChannelConformanceGateway,
  leaks: string[],
): Promise<void> {
  const testCase = 'duplicate-event-id'
  const adapter = await provider.create({ config: configFor(gateway, 'instance-dedupe') })
  const creds = credentialsFor(provider, gateway, 'instance-dedupe')
  const events: ChannelEvent[] = []
  try {
    await adapter.connect({
      credentials: creds,
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event)
      },
      log: createLeakCheckingLogger(testCase, Object.values(creds), leaks),
    })
    const duplicate: ChannelConformanceInboundMessage = {
      eventId: 'dup-evt-42',
      messageId: 'dup-msg-42',
      chatId: 'chat-dedupe',
      text: 'repeated delivery',
    }
    await gateway.emitMessage('instance-dedupe', duplicate, adapter)
    await gateway.emitMessage('instance-dedupe', duplicate, adapter)
    await tick()

    assert(events.length >= 2, testCase, 'expected both duplicate deliveries to reach onEvent')
    assert(
      events[0]?.eventId === 'dup-evt-42' && events[1]?.eventId === 'dup-evt-42',
      testCase,
      'adapter must preserve exact duplicate eventId instead of generating fresh IDs',
    )

    const sample = events[0]
    assert(sample !== undefined, testCase, 'expected sample event')
    const intent = adapter.toSession(sample, { tenant: 'conformance-tenant', agent: 'default' })
    assert(intent !== null, testCase, 'toSession() returned null for a valid text message')
    assert(intent.eventId === 'dup-evt-42', testCase, 'toSession() must preserve event.eventId')
    assert(
      typeof intent.sessionKey === 'string' && intent.sessionKey.includes(provider.id),
      testCase,
      'toSession() must return a valid sessionKey',
    )
    assert(Array.isArray(intent.content) && intent.content.length > 0, testCase, 'intent.content is empty')

    const scope = adapter.resolveScope(sample)
    assert(
      scope &&
        typeof scope.scope === 'string' &&
        scope.scope.length > 0 &&
        typeof scope.isDirectMessage === 'boolean',
      testCase,
      'resolveScope() must return { scope, isDirectMessage }',
    )

    const credential = adapter.credentialOf(sample)
    assert(
      credential.kind === 'channel' && credential.channel === provider.id,
      testCase,
      'credentialOf() must return a verified channel credential matching provider.id',
    )
    const allowedRaw = new Set(provider.manifest.credentials.exposes)
    for (const key of Object.keys(credential.raw ?? {})) {
      assert(
        allowedRaw.has(key),
        testCase,
        `credentialOf().raw leaked undeclared field "${key}" outside credentials.exposes`,
      )
    }
  } finally {
    await adapter.disconnect().catch(() => {})
  }
}

async function checkOutboundAndSafeErrors(
  provider: ChannelProvider,
  gateway: ChannelConformanceGateway,
  leaks: string[],
): Promise<void> {
  const testCase = 'outbound-and-safe-errors'
  const adapter = await provider.create({ config: configFor(gateway, 'instance-send') })
  const creds = credentialsFor(provider, gateway, 'instance-send')
  const secrets = Object.values(creds).filter((value) => value.length > 0)
  try {
    await adapter.connect({
      credentials: creds,
      signal: new AbortController().signal,
      onEvent: () => {},
      log: createLeakCheckingLogger(testCase, secrets, leaks),
    })
    const caps = adapter.capabilities()
    const rendered = adapter.render(
      { kind: 'assistant', id: 'n-1', seq: 1, text: 'hello conformance' },
      { sessionKey: `agnes:t:a:${provider.id}:dm:chat-send`, caps, locale: 'en' },
    )
    if (rendered !== null) {
      assert(Array.isArray(rendered.blocks), testCase, 'render() must return { blocks } or null')
    }
    const approval = adapter.renderApproval({
      summary: 'Confirm test action',
      risk: 'destructive',
      options: ['allow_once', 'reject_once'],
    })
    assert(
      approval && Array.isArray(approval.blocks) && approval.blocks.length > 0,
      testCase,
      'renderApproval() must return at least one block',
    )

    const ref = await adapter.send(
      { chatId: 'chat-send', chatType: 'dm' },
      { blocks: [{ kind: 'text', markdown: 'hello outbound' }] },
    )
    assert(
      ref &&
        typeof ref.chatId === 'string' &&
        ref.chatId.length > 0 &&
        typeof ref.messageId === 'string' &&
        ref.messageId.length > 0,
      testCase,
      'send() must return a MessageRef with non-empty chatId and messageId',
    )

    if (!caps.edit) {
      let rejected = false
      try {
        await adapter.update(ref, { blocks: [{ kind: 'text', markdown: 'edited' }] })
      } catch (error) {
        rejected = true
        assertNoSecretLeak(
          error instanceof Error ? `${error.message} ${error.stack ?? ''}` : String(error),
          secrets,
          testCase,
          'update() error',
        )
      }
      assert(rejected, testCase, 'update() must reject when capabilities().edit is false')
    }

    if (gateway.triggerSendError) {
      let rejected = false
      try {
        await gateway.triggerSendError(adapter, 'instance-send')
      } catch (error) {
        rejected = true
        assertNoSecretLeak(
          error instanceof Error ? `${error.message} ${error.stack ?? ''}` : String(error),
          secrets,
          testCase,
          'send error',
        )
      }
      assert(rejected, testCase, 'triggerSendError() was expected to reject')
    }
  } finally {
    await adapter.disconnect().catch(() => {})
  }
  assert(leaks.length === 0, testCase, leaks[0] ?? 'credential value leaked to logger')
}

/**
 * Black-box conformance suite for `ChannelProvider` / `ChannelAdapter` implementations.
 * Verifies manifest validity, manifest identity, capability ceiling, multi-instance isolation,
 * abort/disconnect epoch fencing, duplicate `eventId` preservation, and safe outbound/error handling.
 */
export async function channelConformance(options: ChannelConformanceOptions): Promise<readonly string[]> {
  const { createProvider, fakeGateway } = options
  const provider = createProvider()
  const leaks: string[] = []
  const passed: string[] = []

  checkManifest(provider)
  passed.push('manifest')

  const initialAdapter = await provider.create({ config: configFor(fakeGateway, 'instance-manifest') })
  try {
    assert(
      initialAdapter.manifest.id === provider.id && deepEqual(initialAdapter.manifest, provider.manifest),
      'manifest-identity',
      'adapter.manifest must deep-equal provider.manifest',
    )
    passed.push('manifest-identity')

    checkCapabilities(provider, initialAdapter)
    passed.push('capabilities')
  } finally {
    await initialAdapter.disconnect().catch(() => {})
  }

  await checkMultiInstanceIsolation(provider, fakeGateway, leaks)
  passed.push('multi-instance-isolation')

  await checkEpochFencing(provider, fakeGateway, leaks)
  passed.push('epoch-fencing')

  await checkDuplicateEventId(provider, fakeGateway, leaks)
  passed.push('duplicate-event-id')

  await checkOutboundAndSafeErrors(provider, fakeGateway, leaks)
  passed.push('outbound-and-safe-errors')

  return Object.freeze(passed)
}
