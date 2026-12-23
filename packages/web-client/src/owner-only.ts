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

function view<T extends object>(
  cache: WeakMap<object, object>,
  target: T,
  get: (target: T, key: string | symbol) => unknown,
): T {
  const cached = cache.get(target)
  if (cached) return cached as T
  const proxy = new Proxy(target, {
    get(inner, key) {
      const own = get(inner, key)
      if (own !== undefined) return own
      const value = Reflect.get(inner, key, inner)
      return typeof value === 'function' ? value.bind(inner) : value
    },
  })
  cache.set(target, proxy)
  return proxy
}

/** An SDK client as plugin code sees it: owner-only methods refused, the raw connection hidden. */
export function pluginClient<C extends object>(client: C): C {
  return view(clients, client, (inner, key) => {
    if (key === 'conn') return null
    if (key === 'call' || key === 'notify') {
      const send = Reflect.get(inner, key, inner) as (method: string, ...rest: unknown[]) => Promise<unknown>
      return withoutOwnerOnly(send.bind(inner))
    }
    return undefined
  })
}

/** An SDK session as plugin code sees it: its `client` is the plugin view of the client. */
export function pluginSession<S extends object>(session: S): S {
  return view(sessions, session, (inner, key) => {
    if (key !== 'client') return undefined
    const client = Reflect.get(inner, key, inner)
    return client && typeof client === 'object' ? pluginClient(client) : client
  })
}
