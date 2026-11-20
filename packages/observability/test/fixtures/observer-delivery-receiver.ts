import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { openUsageReceiverFixture } from './ingest-fixture.js'
import { openTrajectoryReceiverFixture } from './trajectory-fixture.js'

const directory = process.argv[2]!
const mode = process.argv[3]
let drop = mode === 'drop',
  partial = mode === 'partial'
// Channel 3 faults: the first trajectory request answers 429 or 503, or the first durable
// acceptance loses its response; `tconflict` answers every trajectory request with 409.
let trajectoryStatus = mode === 't429' ? 429 : mode === 't503' ? 503 : undefined,
  trajectoryDrop = mode === 'tdrop'
const receiver = await openUsageReceiverFixture(directory)
const trajectory = await openTrajectoryReceiverFixture(join(directory, 'trajectory'))
async function readBody(request: import('node:http').IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 256 * 1024) throw Error('fixtureBody')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
const server = createServer(
  {
    key: readFileSync(
      new URL('../../../../tools/test-fixtures/tls/telemetry-receiver-key.pem', import.meta.url),
    ),
    cert: readFileSync(
      new URL('../../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    ),
    maxHeaderSize: 32 * 1024,
  },
  async (request, response) => {
    try {
      const header = request.headers['x-agh-observer-manifest']
      if (request.method === 'POST' && request.url === '/v1/observer/trajectory') {
        if (typeof header !== 'string') throw Error('fixtureManifest')
        const body = await readBody(request)
        const report = (status: number, lost = false) =>
          process.send?.({
            kind: 'request',
            channel: 'trajectory',
            header,
            body: body.toString('base64url'),
            authorizationLength: request.headers.authorization?.length,
            status,
            ...(lost ? { lost: true } : {}),
          })
        const fault = mode === 'tconflict' ? 409 : trajectoryStatus
        trajectoryStatus = undefined
        if (fault) {
          report(fault)
          response.writeHead(fault, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: fault === 409 ? 'identityConflict' : 'unavailable' }))
          return
        }
        const result = await trajectory.receive(header, body)
        if (trajectoryDrop && result.status === 200) {
          // The batch is already durable; only its response is lost.
          trajectoryDrop = false
          report(result.status, true)
          response.destroy()
          return
        }
        report(result.status)
        response.writeHead(result.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(result.body))
        return
      }
      if (request.method !== 'POST' || request.url !== '/v1/observer/usage') throw Error('fixtureRoute')
      const body = await readBody(request)
      if (typeof header !== 'string') throw Error('fixtureManifest')
      const loseResponse = drop
      drop = false
      try {
        const result = await receiver.receive(header, body, {
          loseResponse,
          ...(partial ? { acceptIndices: [0] } : {}),
        })
        partial = false
        process.send?.({
          kind: 'request',
          header,
          body: body.toString('base64url'),
          authorizationLength: request.headers.authorization?.length,
          durable: true,
        })
        response.writeHead(result.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(result.body))
      } catch (error) {
        if (loseResponse)
          process.send?.({
            kind: 'request',
            header,
            body: body.toString('base64url'),
            authorizationLength: request.headers.authorization?.length,
            durable: true,
            lost: true,
          })
        throw error
      }
    } catch {
      response.destroy()
    }
  },
)
server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('fixtureListener')
  process.send?.({ kind: 'ready', port: address.port, runtime: process.version })
})
