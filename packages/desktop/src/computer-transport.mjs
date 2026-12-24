// Only registered transports may publish a Desktop endpoint. A Windows pipe
// and a Linux runtime socket require their own access and peer checks.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

export function computerTransport(platform) {
  if (platform !== 'darwin') return undefined
  return {
    bind(accept, ready, failed) {
      const directory = mkdtempSync('/tmp/agh-control-')
      const address = join(directory, 'owner.sock')
      let closed = false
      const server = createServer(accept)
      const close = () => {
        if (closed) return
        closed = true
        server.close()
        rmSync(directory, { recursive: true, force: true })
      }
      const fail = () => {
        if (closed) return
        close()
        failed()
      }
      server.once('error', fail)
      server.listen(address, () => {
        if (closed) return
        try {
          chmodSync(address, 0o600)
          ready({ kind: 'macos-unix', address })
        } catch {
          fail()
        }
      })
      return close
    },
  }
}
