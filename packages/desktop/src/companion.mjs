import { once } from 'node:events'
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

// Allow the companion to restart after macOS grants screen recording access.
const RESTART_WINDOW_MS = 60_000

function removeDirectory(directory) {
  try {
    if (directory) rmdirSync(directory)
  } catch {
    // Only an empty directory created by this listener can be removed.
  }
}

function unpublish(path, identity) {
  try {
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (entry?.isSocket() && entry.dev === identity.dev && entry.ino === identity.ino) unlinkSync(path)
  } catch {
    // Fail closed on subsequent binds if the name could not be removed.
  }
}

export function serveCompanionAttestations(child) {
  let active
  let pending = Promise.resolve()

  function close() {
    if (!active) return
    const { timer, path, identity, server, peers, directory } = active
    active = undefined
    clearTimeout(timer)
    unpublish(path, identity)
    server.close()
    for (const socket of peers) socket.destroy()
    removeDirectory(directory)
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
    let directory
    let identity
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
      directory = mkdtempSync('/tmp/agh-sp-private-')
      const local = join(directory, 'socket')
      await once(server.listen(local), 'listening')
      chmodSync(local, 0o600)
      identity = lstatSync(local, { bigint: true })
      if (!child.connected || !identity.isSocket() || (identity.mode & 0o777n) !== 0o600n) {
        throw new Error('Companion listener is unavailable')
      }
      // Publish the secured inode at the signed peer's fixed name, without replacing any entry.
      // Older instances left no ownership record for a socket found at that name.
      linkSync(local, path)
    } catch {
      server.close()
      removeDirectory(directory)
      return false
    }

    close()
    active = { digest, server, peers, directory, path, identity }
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
