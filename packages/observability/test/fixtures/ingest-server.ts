import { createServer } from 'node:http'
import { INGEST_LIMITS } from '../../src/ingest-contract.js'
import { openUsageReceiverFixture } from './ingest-fixture.js'

const directory = process.argv[2]
if (!directory) throw new Error('fixtureDirectoryRequired')
const receiver = await openUsageReceiverFixture(directory)
const server = createServer(async (request, response) => {
  try {
    if (request.method !== 'POST' || request.url !== '/v1/observer/usage')
      throw new Error('invalidFixtureRoute')
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.byteLength
      if (size > INGEST_LIMITS.usageBodyBytes) throw new Error('invalidUsageRequest')
      chunks.push(chunk)
    }
    const header = request.headers['x-agh-observer-manifest']
    if (typeof header !== 'string') throw new Error('invalidUsageRequest')
    const accepted = await receiver.receive(header, Buffer.concat(chunks), {
      loseResponse: request.headers['x-fixture-drop-response'] === '1',
    })
    response.writeHead(accepted.status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(accepted.body))
  } catch {
    // A lost response deliberately closes the socket only after the receiver's durable acceptance.
    response.destroy()
  }
})
server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixtureListenerUnavailable')
  process.send?.({ port: address.port })
})
