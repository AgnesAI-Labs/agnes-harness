import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { Dispatcher } from 'undici'
// Static, so a bundle or SEA inlines the manifest of the very undici it bundles; a runtime lookup
// finds no undici on disk there and would stop every importer of the deployment network at load.
import undiciPackage from 'undici/package.json' with { type: 'json' }

export type DeploymentExecution = { result: Promise<Response>; drained: Promise<void> }
export type DeploymentFetch = typeof globalThis.fetch & {
  execute?: (...args: Parameters<typeof globalThis.fetch>) => DeploymentExecution
}
type Admission = { trace: DeploymentExecutionTrace; open: boolean; count: number }
const admissions = new AsyncLocalStorage<Admission>()
const requests = new WeakMap<object, DeploymentExecutionTrace>()
const pinned = undiciPackage.version === '7.29.0'
channel('undici:request:create').subscribe((raw) => {
  const admission = admissions.getStore(),
    request = (raw as { request: object }).request
  if (!admission?.open) return
  admission.count++
  if (admission.count !== 1 || !request || typeof request !== 'object') {
    admission.trace.fail()
    return
  }
  requests.set(request, admission.trace)
})
channel('undici:request:bodySent').subscribe((raw) =>
  requests.get((raw as { request: object }).request)?.uploadSent(),
)
channel('undici:request:error').subscribe((raw) => requests.get((raw as { request: object }).request)?.fail())

/** Proof for the pinned HTTP/1 fixed-scalar POST path, never a substitute for ordinary fetch. */
export class DeploymentExecutionTrace {
  readonly drained: Promise<void>
  private resolve!: () => void
  private invalid: boolean
  private expectedHash = ''
  private expectedBytes = 0
  private bytes = 0
  private readonly hash = createHash('sha256')
  private normalEnd = false
  private sent = false
  private upload = false
  private response = false
  private body = false
  private result = false
  private active = 0
  constructor(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) {
    this.drained = new Promise((resolve) => {
      this.resolve = resolve
    })
    const body = init?.body
    this.invalid =
      !pinned ||
      !(typeof input === 'string' || input instanceof URL) ||
      init?.method?.toUpperCase() !== 'POST' ||
      init.redirect !== 'error' ||
      !(typeof body === 'string' || Buffer.isBuffer(body))
    if (!this.invalid && (typeof body === 'string' || Buffer.isBuffer(body))) {
      this.expectedBytes = Buffer.byteLength(body)
      this.expectedHash = createHash('sha256').update(body).digest('hex')
      if (!this.expectedBytes || this.expectedBytes > 1024 * 1024) this.invalid = true
    }
  }
  fail() {
    this.invalid = true
  }
  enter() {
    this.active++
    let finished = false
    return () => {
      if (!finished) {
        finished = true
        this.active--
        this.check()
      }
    }
  }
  observeResult(result: Promise<Response>) {
    void result.then(
      () => {
        this.result = true
        this.check()
      },
      () => this.fail(),
    )
  }
  bodyEnded() {
    this.body = true
    this.check()
  }
  uploadSent() {
    if (this.invalid || this.sent || !this.normalEnd || this.active) {
      this.fail()
      return
    }
    this.sent = true
    // Pinned client-h1 writeIterable: no await from onRequestSent through end/catch/finally.
    // This bound marker observes that exact synchronous unwind, not an elapsed-time heuristic.
    queueMicrotask(() => {
      if (!this.invalid && this.normalEnd && !this.active) {
        this.upload = true
        this.check()
      }
    })
  }
  private check() {
    if (!this.invalid && this.upload && this.response && this.body && this.result && !this.active)
      this.resolve()
  }
  wrap(delegate: Dispatcher): Dispatcher {
    if (this.invalid) return delegate
    return new ExecutionDispatcher(delegate, this)
  }
  handler(original: Dispatcher.DispatchHandler): Dispatcher.DispatchHandler {
    const methods = new Map<PropertyKey, unknown>(),
      trace = this
    return new Proxy(original, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (typeof value !== 'function') return value
        if (!methods.has(key))
          methods.set(key, (...args: unknown[]) => {
            const done = trace.enter()
            if (key === 'onError' || key === 'onResponseError') trace.fail()
            try {
              const result = Reflect.apply(value, target, args)
              if (result && typeof (result as { then?: unknown }).then === 'function') trace.fail()
              if (key === 'onComplete' || key === 'onResponseEnd') trace.response = true
              return result
            } catch (error) {
              trace.fail()
              throw error
            } finally {
              done()
            }
          })
        return methods.get(key)
      },
    })
  }
  iterable(body: Dispatcher.DispatchOptions['body']): Dispatcher.DispatchOptions['body'] {
    if (!body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') {
      this.fail()
      return body
    }
    const original = (body as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    const invoke = async (method: 'next' | 'return' | 'throw', args: unknown[]) => {
      const done = this.enter()
      try {
        if (method !== 'next') this.fail()
        const fn = original[method]
        if (!fn) {
          this.fail()
          return { done: true as const, value: undefined }
        }
        const row = (await Reflect.apply(fn, original, args)) as IteratorResult<unknown>
        if (row.done) {
          if (!this.normalEnd && method === 'next') {
            this.normalEnd = true
            if (this.bytes !== this.expectedBytes || this.hash.digest('hex') !== this.expectedHash)
              this.fail()
          }
        } else if (row.value instanceof Uint8Array || typeof row.value === 'string') {
          this.bytes += Buffer.byteLength(row.value)
          this.hash.update(row.value)
        } else this.fail()
        return row
      } catch (error) {
        this.fail()
        throw error
      } finally {
        done()
      }
    }
    const wrapped: AsyncIterableIterator<unknown> = {
      [Symbol.asyncIterator]() {
        return this
      },
      next: (...args: unknown[]) => invoke('next', args),
      return: (...args: unknown[]) => invoke('return', args),
      throw: (...args: unknown[]) => invoke('throw', args),
    }
    // The pinned dispatcher accepts iterables; its public DispatchOptions body type is narrower.
    return wrapped as unknown as NonNullable<Dispatcher.DispatchOptions['body']>
  }
}
class ExecutionDispatcher extends Dispatcher {
  constructor(
    private readonly delegate: Dispatcher,
    private readonly trace: DeploymentExecutionTrace,
  ) {
    super()
  }
  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const admission: Admission = { trace: this.trace, open: true, count: 0 }
    try {
      const body = this.trace.iterable(options.body)
      return admissions.run(admission, () =>
        this.delegate.dispatch(
          { ...options, ...(body === undefined ? {} : { body }) },
          this.trace.handler(handler),
        ),
      )
    } catch (error) {
      this.trace.fail()
      throw error
    } finally {
      admission.open = false
      if (admission.count !== 1) this.trace.fail()
    }
  }
}
