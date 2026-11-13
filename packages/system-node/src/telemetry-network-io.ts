import type { ClientRequest, IncomingMessage } from 'node:http'
import { Agent, request } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity, connect, type TLSSocket } from 'node:tls'
import { sameTelemetryPeer, type TelemetryAddress } from './telemetry-address.js'
import type {
  TelemetryAdmission,
  TelemetryFailureCode,
  TelemetryPost,
  TelemetryResult,
} from './telemetry-network.js'

type Exchange = {
  origin: string
  input: TelemetryPost
  pin: TelemetryAddress
  secret: string
  signal: AbortSignal
  beforeSend: (admission: TelemetryAdmission) => boolean
}

function retryAfter(response: IncomingMessage): number | undefined {
  if (response.statusCode !== 429 && response.statusCode !== 503) return undefined
  const value = response.headers['retry-after']
  if (typeof value !== 'string' || value.length > 64) return undefined
  if (/^\d{1,9}$/.test(value)) return Math.min(Number(value) * 1000, 300_000)
  if (
    !/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      value,
    )
  )
    return undefined
  const time = Date.parse(value)
  if (!Number.isFinite(time) || new Date(time).toUTCString() !== value) return undefined
  return Math.min(Math.max(time - Date.now(), 0), 300_000)
}

function readResponse(response: IncomingMessage, finish: (result: TelemetryResult) => void) {
  const fail = () => finish({ kind: 'failure', code: 'E_TELEMETRY_RESPONSE' })
  response.on('error', fail)
  response.on('aborted', fail)
  const status = response.statusCode ?? 0
  if (status >= 300 && status < 400) {
    finish({ kind: 'failure', code: 'E_TELEMETRY_REDIRECT' })
    return
  }
  if (status >= 400 && status <= 599) {
    const hint = retryAfter(response)
    finish({
      kind: 'response',
      status,
      ack: new Uint8Array(),
      ...(hint === undefined ? {} : { retryAfterMs: hint }),
    })
    return
  }
  const declared = response.headers['content-length']
  if (
    status < 200 ||
    status > 599 ||
    (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > 65536))
  ) {
    fail()
    return
  }
  const chunks: Buffer[] = []
  let length = 0
  response.on('data', (chunk: Buffer) => {
    if (chunk.byteLength > 65536 - length) {
      fail()
      return
    }
    length += chunk.byteLength
    chunks.push(Buffer.from(chunk))
  })
  response.on('end', () => {
    if (!response.complete) {
      fail()
      return
    }
    const hint = retryAfter(response)
    finish({
      kind: 'response',
      status,
      ack: new Uint8Array(Buffer.concat(chunks, length)),
      ...(hint === undefined ? {} : { retryAfterMs: hint }),
    })
  })
}

/** No HTTP request exists until the numeric peer, certificate chain and original identity pass. */
export function telemetryExchange(options: Exchange): Promise<TelemetryResult> {
  const { input, signal, pin } = options
  if (signal.aborted) return Promise.resolve({ kind: 'failure', code: signal.reason as TelemetryFailureCode })
  return new Promise<TelemetryResult>((resolve) => {
    let socket: TLSSocket | undefined
    let req: ClientRequest | undefined
    let response: IncomingMessage | undefined
    let agent: Agent | undefined
    let settled = false
    let socketClosed: Promise<void> = Promise.resolve()
    const finish = (result: TelemetryResult) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      response?.destroy()
      req?.destroy()
      agent?.destroy()
      socket?.destroy()
      // close() and post() release only after the owned socket closes.
      void socketClosed.then(() => resolve(result))
    }
    const fail = (code: TelemetryFailureCode) => finish({ kind: 'failure', code })
    const abort = () => fail(signal.reason as TelemetryFailureCode)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const url = new URL(options.origin)
      const hostname = url.hostname.replace(/^\[|\]$/g, '')
      socket = connect({
        host: pin.address,
        port: Number(url.port || 443),
        ...(isIP(hostname) ? {} : { servername: hostname }),
        rejectUnauthorized: true,
        checkServerIdentity: (_hostname, certificate) => checkServerIdentity(hostname, certificate),
        ALPNProtocols: ['http/1.1'],
      })
      const owned = socket
      socketClosed = new Promise<void>((done) => owned.once('close', () => done()))
      owned.on('error', () => fail(req ? 'E_TELEMETRY_NETWORK' : 'E_TELEMETRY_TLS'))
      owned.on('close', () => {
        if (!settled) fail(req ? 'E_TELEMETRY_NETWORK' : 'E_TELEMETRY_TLS')
      })
      owned.once('secureConnect', () => {
        if (settled || signal.aborted) {
          abort()
          return
        }
        if (!owned.authorized || checkServerIdentity(hostname, owned.getPeerCertificate())) {
          fail('E_TELEMETRY_TLS')
          return
        }
        if (!sameTelemetryPeer(owned.remoteAddress, pin)) {
          fail('E_TELEMETRY_PEER')
          return
        }
        owned.disableRenegotiation()
        try {
          // The owner checks CURRENT authorization after all asynchronous preparation. An opaque
          // caller ID is only a lookup key for that trusted check, never an authorization claim.
          const admission = Object.freeze({
            destinationId: input.destinationId,
            channel: input.channel,
            admissionId: input.admissionId,
          })
          const decision = typeof options.beforeSend === 'function' ? options.beforeSend(admission) : false
          if (decision !== true) {
            // Refuse thenables without allowing a rejected trusted callback to escape diagnostics.
            void Promise.resolve(decision).catch(() => undefined)
            fail('E_TELEMETRY_ADMISSION')
            return
          }
          if (signal.aborted || settled) {
            abort()
            return
          }
          agent = new Agent({ keepAlive: false, maxCachedSessions: 0 })
          agent.createConnection = () => owned
          req = request(
            {
              hostname,
              port: Number(url.port || 443),
              path: `/v1/observer/${input.channel}`,
              method: 'POST',
              agent,
              maxHeaderSize: 16 * 1024,
              headers: {
                host: url.host,
                authorization: `Bearer ${options.secret}`,
                'content-type':
                  input.channel === 'usage' ? 'application/x-ndjson' : 'application/octet-stream',
                'content-length': input.body.byteLength,
                'x-agh-observer-manifest': Buffer.from(input.manifest).toString('base64url'),
                connection: 'close',
              },
            },
            (incoming) => {
              response = incoming
              readResponse(incoming, finish)
            },
          )
          req.on('error', () => fail('E_TELEMETRY_NETWORK'))
          req.end(input.body)
        } catch {
          fail('E_TELEMETRY_ADMISSION')
        }
      })
      if (signal.aborted) abort()
    } catch {
      fail('E_TELEMETRY_TLS')
    }
  })
}
