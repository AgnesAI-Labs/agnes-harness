// Forwards requests to an OpenRouter address and adds the one provider that may serve them:
//
//   node pin.mjs <base url> <provider>[,<provider>...]
//
// Prints the local address to use instead and runs until it is stopped. The key passes through in the
// request's own header; nothing is stored or logged.
import { createServer, request as plain } from 'node:http'
import { request as secure } from 'node:https'

const [base, providers] = process.argv.slice(2)
if (!base || !providers) {
  console.error('usage: node pin.mjs <base url> <provider>[,<provider>...]')
  process.exit(2)
}
const target = new URL(base)
const provider = { only: providers.split(','), allow_fallbacks: false }

const server = createServer(async (incoming, outgoing) => {
  const chunks = []
  try {
    for await (const chunk of incoming) chunks.push(chunk)
  } catch {
    // Given up before it was complete: there is nobody left to answer.
    return
  }
  let body = Buffer.concat(chunks)
  if (incoming.method === 'POST')
    try {
      body = Buffer.from(JSON.stringify({ ...JSON.parse(body.toString()), provider }))
    } catch {
      // Not JSON: passed on as it is, for the provider to refuse.
    }
  const {
    host: _host,
    'content-length': _length,
    'transfer-encoding': _encoding,
    ...headers
  } = incoming.headers
  const send = target.protocol === 'https:' ? secure : plain
  const path = `${target.pathname.replace(/\/$/, '')}${incoming.url}`
  // No timeout of its own: a model can think for minutes before it sends a byte.
  const onward = send(
    target,
    { path, method: incoming.method, headers: { ...headers, 'content-length': body.length } },
    (reply) => {
      outgoing.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.pipe(outgoing)
      reply.on('aborted', () => outgoing.destroy())
    },
  )
  onward.on('error', () => (outgoing.headersSent ? outgoing.destroy() : outgoing.writeHead(502).end()))
  outgoing.on('close', () => onward.destroy())
  onward.end(body)
})
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`))
