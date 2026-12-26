import type { EventEmitter } from 'node:events'

type DesktopChannel = EventEmitter & {
  connected: boolean
  send?(message: { type: string; digest: string }, callback: (error: Error | null) => void): unknown
}

// Only the CLI child of the Desktop main process can ask it to attest a managed instance.
// The digest is public. Its random preimage stays in the worker and the native launch pipe.
export async function attestDesktopLaunch(digest: string, ipc: DesktopChannel = process): Promise<void> {
  if (!ipc.connected || !ipc.send || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Desktop unavailable')
  const send = ipc.send.bind(ipc)
  await new Promise<void>((resolve, reject) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer)
      ipc.off('message', receive)
      ipc.off('disconnect', disconnected)
      if (ok) resolve()
      else reject(new Error('Desktop attestation failed'))
    }
    const disconnected = () => finish(false)
    const receive = (reply: { type?: string; digest?: string; ok?: boolean }) => {
      if (reply?.type === 'companion-attested' && reply.digest === digest) finish(reply.ok === true)
    }
    const timer = setTimeout(disconnected, 3000)
    ipc.on('message', receive)
    ipc.once('disconnect', disconnected)
    send({ type: 'companion-attest', digest }, (error) => {
      if (error) disconnected()
    })
  })
}
