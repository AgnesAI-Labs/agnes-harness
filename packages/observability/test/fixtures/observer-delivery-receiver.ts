import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { openUsageReceiverFixture } from './ingest-fixture.js'

const directory = process.argv[2]!
let drop = process.argv[3] === 'drop',
  partial = process.argv[3] === 'partial'
const receiver = await openUsageReceiverFixture(directory)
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
      if (request.method !== 'POST' || request.url !== '/v1/observer/usage') throw Error('fixtureRoute')
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 256 * 1024) throw Error('fixtureBody')
        chunks.push(chunk)
      }
      const header = request.headers['x-agh-observer-manifest']
      if (typeof header !== 'string') throw Error('fixtureManifest')
      const body = Buffer.concat(chunks),
        loseResponse = drop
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
