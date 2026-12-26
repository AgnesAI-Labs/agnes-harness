import {
  type ManagedInputCountResult,
  type ManagedInputListResult,
  META_KEY,
  rpcError,
} from '@agnes/protocol'
import {
  type CallOptions,
  type Client,
  type InitializeInfo,
  JsonRpcError,
  ProtocolViolation,
  TransportClosed,
} from '@agnes/sdk/browser'

/**
 * Methods only the owner's own workbench page may call: listing, reviewing and deciding owner inputs. Plugin
 * code in the page shares that page's connection, so the page's client refuses them at the call site
 * (`reserveOwnerOnly`) and the host APIs handed to plugin code (the client module facade, plugin home
 * pages, workbench panels) refuse them again. Same-page code is not an isolated boundary; this closes
 * the plugin APIs, not a page that patches its own WebSocket or works around the SDK objects.
 */
export function isOwnerOnlyMethod(method: unknown): boolean {
  return typeof method === 'string' && method.startsWith('_agnes/v1/managedInput.')
}

function refuse(method: string): Promise<never> {
  return Promise.reject(
    new JsonRpcError(rpcError('CAPABILITY_DENIED', { method, reason: 'owner web page required' })),
  )
}

/** `call` with the owner-only methods refused before anything is sent. */
export function withoutOwnerOnly<A extends unknown[], R>(
  call: (method: string, ...rest: A) => Promise<R>,
): (method: string, ...rest: A) => Promise<R> {
  return (method, ...rest) => (isOwnerOnlyMethod(method) ? refuse(method) : call(method, ...rest))
}

/** The page's own way to call an owner-only method; only the code that reserved the client holds it. */
export type OwnerCall = <T>(method: string, params: unknown) => Promise<T>
const reserved = new WeakSet<object>()

function supportsInputCount({ capabilities }: InitializeInfo): boolean {
  const meta = capabilities._meta as Record<string, { managedInputCount?: unknown }> | undefined
  return meta?.[META_KEY]?.managedInputCount === true
}

/**
 * Make `client` refuse the owner-only methods wherever a call starts: its own `call` and `notify`
 * shadow the SDK's, so `request`, every `Session.client` and every facade over it hit the same check.
 * Returns the one caller that still reaches them. The page calls this once, before any plugin code
 * loads, and keeps the result private; a second reservation of the same client is refused.
 */
export function reserveOwnerOnly(client: Pick<Client, 'call' | 'notify' | 'initialize' | 'on' | 'isClosed'>) {
  if (reserved.has(client)) throw new Error('Owner-only methods are already reserved for this client')
  reserved.add(client)
  const call = client.call.bind(client)
  const notify = client.notify.bind(client)
  Object.defineProperty(client, 'call', { value: withoutOwnerOnly(call) })
  Object.defineProperty(client, 'notify', { value: withoutOwnerOnly(notify) })
  const ownerCall: OwnerCall = (method, params) => call(method, params)
  return Object.assign(ownerCall, {
    async readInputCount(canRead: () => boolean, publish: (count: number) => void): Promise<void> {
      let current = true
      // `reconnecting` fires for every transport drop, even during session recovery.
      const off = client.on('reconnecting', () => {
        current = false
      })
      const canPublish = () => current && !client.isClosed && canRead()
      let count = 0
      try {
        const selected = await client.initialize()
        if (!canPublish()) return
        const compact = supportsInputCount(selected)
        const options: CallOptions = {
          checkCapabilities(info) {
            // SDK call can finish waiting on a different handshake than the one we selected.
            if (info !== selected || !canPublish()) {
              current = false
              throw new TransportClosed({ reason: 'closed' })
            }
            if (supportsInputCount(info) !== compact)
              throw new ProtocolViolation('Owner input count capability changed during dispatch')
          },
        }
        if (compact) {
          count = (await call<ManagedInputCountResult>('_agnes/v1/managedInput.count', {}, options)).count
        } else {
          const list = await call<ManagedInputListResult>('_agnes/v1/managedInput.list', {}, options)
          count = list.inputs.length + list.parkedReceipts.length
        }
      } catch {
        // A failed current read clears the badge. Only initialize selects the legacy path.
      } finally {
        off()
      }
      if (canPublish()) publish(count)
    },
  })
}

const clients = new WeakMap<object, object>()
const sessions = new WeakMap<object, object>()

type SessionHandle = Awaited<ReturnType<Client['createSession']>>

// Keep the SDK's live map semantics across reconnects. No iterator or callback receives a host handle.
function sessionList(source: Client['sessions']): Client['sessions'] {
  const view: ReadonlyMap<string, SessionHandle> = {
    get size() {
      return source.size
    },
    has: (id) => source.has(id),
    get(id) {
      const session = source.get(id)
      return session && pluginSession(session)
    },
    keys: () => source.keys(),
    *values(): Generator<SessionHandle, undefined> {
      for (const session of source.values()) yield pluginSession(session)
    },
    *entries(): Generator<[string, SessionHandle], undefined> {
      for (const [id, session] of source) yield [id, pluginSession(session)] as [string, SessionHandle]
    },
    [Symbol.iterator]() {
      return this.entries()
    },
    forEach(fn, receiver) {
      source.forEach((session, id) => {
        fn.call(receiver, pluginSession(session), id, view)
      })
    },
  }
  return Object.freeze(view)
}

function sessionMethods(api: Client['session']) {
  const methods = { ...api }
  for (const key of ['new', 'open', 'load', 'attach', 'fork'] as const) {
    const send = api[key]
    if (send)
      Object.defineProperty(methods, key, {
        value: async (...args: unknown[]) => pluginSession(await Reflect.apply(send, api, args)),
      })
  }
  return Object.freeze(methods)
}

// Expose public SDK members by name. In particular, do not inherit from the host client.
const clientKeys = [
  'journal',
  'timeouts',
  'locale',
  'bufferLimit',
  'claim',
  'text',
  'shuttingDown',
  'isClosed',
  'connectionState',
  'sessionSelection',
  'autoReview',
  'refinement',
  'systemPrompt',
  'factChain',
  'requestTrace',
  'credentials',
  'config',
  'workspace',
  'surfaces',
  'skins',
  'clientModules',
  'agents',
  'approval',
  'restoreSession',
  'clientId',
  'initialize',
  'request',
  'call',
  'notify',
  'resendPending',
  'apis',
  'branding',
  'on',
  'emit',
  'notice',
  'close',
] as const satisfies readonly (keyof Client)[]

/** An SDK client as plugin code sees it. Its methods still run with the original SDK receiver. */
export function pluginClient<C extends object>(client: C): C {
  const cached = clients.get(client)
  if (cached) return cached as C
  const sdk = client as unknown as Client
  const view = Object.create(null)
  Object.defineProperty(view, 'conn', { value: null })
  for (const name of clientKeys) {
    const value = sdk[name]
    if (typeof value !== 'function') {
      Object.defineProperty(view, name, { get: () => sdk[name] })
      continue
    }
    const send = value.bind(sdk)
    Object.defineProperty(view, name, {
      value:
        name === 'call' || name === 'notify' || name === 'request'
          ? withoutOwnerOnly(send as Client['call'])
          : send,
    })
  }
  if (sdk.sessions) Object.defineProperty(view, 'sessions', { value: sessionList(sdk.sessions) })
  if (sdk.session) Object.defineProperty(view, 'session', { value: sessionMethods(sdk.session) })
  if (sdk.createSession)
    Object.defineProperty(view, 'createSession', {
      value: async (options: Parameters<Client['createSession']>[0]) =>
        pluginSession(await sdk.createSession(options)),
    })
  clients.set(client, view)
  return Object.freeze(view)
}

/** Use a separate target so the session's own properties remain on the host. */
export function pluginSession<S extends object>(session: S): S {
  const cached = sessions.get(session)
  if (cached) return cached as S
  const view = new Proxy(Object.create(null), {
    has: (_, key) => key in session,
    get(_, key, receiver) {
      if (Object.hasOwn(Object.prototype, key)) return Reflect.get(Object.prototype, key, receiver)
      const value = Reflect.get(session, key, session)
      if (key === 'client' && value && typeof value === 'object') return pluginClient(value)
      return typeof value === 'function' ? value.bind(session) : value
    },
  })
  sessions.set(session, view)
  return view
}
