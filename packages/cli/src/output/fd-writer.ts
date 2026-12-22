import { type ChildProcess, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolveLaunchResources } from '../../launch/resources.js'

// libuv waits for its worker pool even during process.exit(). A blocking write to a borrowed open
// file description must run in a process we can terminate without closing the host's descriptor.
const writerProgram = `
  const fs = require('node:fs')
  let addon
  if (process.argv[1]) try {
    addon = require(process.argv[1])
  } catch {}
  let fd = 4, openError
  if (process.argv[2] === 'linux-fifo') {
    // Opening the procfs link creates an independent open file description.
    // Node opens descriptors close-on-exec; O_NONBLOCK belongs only to this helper.
    try { fd = fs.openSync('/proc/self/fd/4', fs.constants.O_WRONLY | fs.constants.O_NONBLOCK) }
    catch (error) { if (error.code === 'ENXIO') openError = { code: 'EPIPE' } }
  }
  let writing = false
  process.on('message', bytes => {
    writing = true
    const reply = (error, count) => {
      writing = false
      if (process.connected) process.send(error ? { errno: error.code } : count)
    }
    try {
      if (process.argv[2] === 'diagnostic') fs.write(4, bytes, 0, bytes.length, null, reply)
      else if (openError) reply(openError)
      else if (addon?.tryWritePipeNonBlocking) reply(null, addon.tryWritePipeNonBlocking(fd, bytes, 0, bytes.length))
      else {
        // A blocking FIFO waits for the entire atomic write. Report each accepted byte
        // when the borrowed flags are blocking or the installed addon cannot read them.
        if (addon?.getFdBlocking?.(4) === false) fs.write(4, bytes, 0, bytes.length, null, reply)
        else {
          // Batch fast acknowledgements, never the blocking syscall. The first
          // completed byte after a slow read returns control to the parent's timer.
          const until = performance.now() + 8
          let accepted = 0
          const next = () => fs.write(4, bytes, accepted, 1, null, (error, n) => {
            accepted += n || 0
            if (error || !n || accepted === bytes.length || performance.now() >= until)
              reply(accepted ? null : error, accepted)
            else next()
          })
          next()
        }
      }
    } catch (error) { reply(error) }
  })
  process.once('disconnect', () => {
    if (writing) process.kill(process.pid, 'SIGKILL')
    if (fd !== 4) fs.closeSync(fd)
  })
`

// Only errors reported by the destination syscall belong to the borrowed stream.
export class SinkWriteError extends Error {
  constructor(
    readonly code: string,
    cause?: unknown,
  ) {
    super(`writing redirected output: ${code}`, { cause })
  }
}

type Reply = number | { errno: string } | 'EIO' | 'ECANCELED'

export class FdWriter {
  private child: ChildProcess
  private disconnected = false
  private reply?: ((result: Reply) => void) | undefined

  constructor(
    fd: number,
    mode: 'linux-fifo' | 'portable' | 'diagnostic',
    onIdleFailure: (error: Error) => void,
  ) {
    const executable = process.getBuiltinModule('node:sea').isSea()
      ? resolveLaunchResources().runtimeNode
      : process.execPath
    if (!executable) throw new Error('Missing bundled Node runtime for redirected output')
    let addon = ''
    try {
      if (mode !== 'diagnostic') addon = createRequire(import.meta.url).resolve('@agnes/system-node/native')
    } catch {
      // Older installations can still write through the disposable fs.write worker.
    }
    this.child = spawn(executable, ['-e', writerProgram, addon, mode], {
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', 'ipc', fd],
      serialization: 'advanced',
    })
    this.child.on('message', (result) => this.reply?.(result as Reply))
    const lost = () => {
      if (this.disconnected) return
      this.disconnected = true
      if (this.reply) this.reply('EIO')
      else onIdleFailure(new Error('redirected output writer disconnected'))
    }
    this.child.on('error', lost)
    this.child.once('disconnect', lost)
    this.child.once('exit', lost)
  }

  write(bytes: Buffer): Promise<number> {
    return new Promise((resolve, reject) => {
      const complete = (result: Reply) => {
        this.reply = undefined
        if (typeof result === 'number') resolve(result)
        else if (typeof result === 'string')
          reject(Object.assign(new Error(`redirected output writer: ${result}`), { code: result }))
        else if (['EAGAIN', 'EWOULDBLOCK', 'EINTR'].includes(result.errno)) resolve(0)
        else reject(new SinkWriteError(result.errno))
      }
      if (this.disconnected) return complete('EIO')
      this.reply = complete
      this.child.send(bytes, (error) => {
        if (error && this.reply === complete) complete('EIO')
      })
    })
  }

  close(force = false) {
    this.disconnected = true
    if (force || this.reply) {
      this.reply?.('ECANCELED')
      this.child.kill('SIGKILL')
    } else if (this.child.connected) this.child.disconnect()
  }
}
