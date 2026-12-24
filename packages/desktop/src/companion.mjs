import { once } from 'node:events'
import { chmodSync } from 'node:fs'
import { createServer } from 'node:net'

// Allow the companion to restart after macOS grants screen recording access.
const RESTART_WINDOW_MS = 60_000

export function serveCompanionAttestations(child) {
  let active
  let pending = Promise.resolve()

  function close() {
    if (!active) return
    clearTimeout(active.timer)
    active.server.close()
    for (const socket of active.peers) socket.destroy()
    active = undefined
  }

  function expireWhenIdle() {
    if (active.peers.size) return
    clearTimeout(active.timer)
    active.timer = setTimeout(close, RESTART_WINDOW_MS).unref()
  }

  async function attest(digest) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return false
    if (active?.digest === digest) {
      expireWhenIdle()
      return true
    }

    const path = `/tmp/agh-sp-${digest}.sock`
    const server = createServer()
    const peers = new Set()
    server.on('error', () => {
      if (active?.server === server) close()
    })
    // The native peer checks Desktop's signature and holds this read-only connection until exit.
    server.on('connection', (socket) => {
      if (active?.server !== server) return socket.destroy()
      clearTimeout(active.timer)
      peers.add(socket)
      socket.once('data', () => socket.destroy())
      socket.on('error', () => socket.destroy())
      socket.once('close', () => {
        peers.delete(socket)
        if (active?.server === server) expireWhenIdle()
      })
      socket.write(`${digest}\n`)
    })
    try {
      await once(server.listen(path), 'listening')
      chmodSync(path, 0o600)
    } catch {
      server.close()
      return false
    }

    close()
    active = { digest, server, peers }
    expireWhenIdle()
    return true
  }

  // A failed reply must not block subsequent requests or retire a live listener on a transient write error.
  function onReply(error) {
    if (error && !child.connected) close()
  }

  child.on('message', (message) => {
    if (message?.type !== 'companion-attest') return
    const { digest } = message
    pending = pending
      .then(async () => {
        if (!child.connected) return
        const ok = await attest(digest)
        if (!child.connected) return close()
        child.send({ type: 'companion-attested', digest, ok }, onReply)
      })
      .catch(onReply)
  })
  child.once('disconnect', close)
  child.once('exit', close)
}
