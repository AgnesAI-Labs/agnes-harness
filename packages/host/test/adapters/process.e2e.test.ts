import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { createExec, createPolicyOpenProcess } from '@agnes/host-infrastructure/adapters/exec'
import { openLocalProcess } from '@agnes/host-infrastructure/adapters/process'
import { describe, expect, it, vi } from 'vitest'

describe.skipIf(process.platform === 'win32')('Host interactive processes', () => {
  it.each(existsSync('/bin/zsh') ? ['bash', 'zsh'] : ['bash'])(
    'provides %s a controlling PTY, input, resize, interruption and joined cleanup',
    async (shell) => {
      const handle = await openLocalProcess({
        argv: shell === 'zsh' ? ['/bin/zsh', '-f', '-i'] : ['bash', '--noprofile', '--norc', '-i'],
        cwd: tmpdir(),
        pty: { columns: 80, rows: 24 },
      })
      let output = ''
      handle.onOutput((chunk) => {
        output += chunk.text
      })
      const pollOutput = () => expect.poll(() => stripVTControlCharacters(output), { timeout: 5_000 })
      try {
        await handle.write('test -t 0 && printf "real-%s\\n" tty; stty size\r')
        await pollOutput().toContain('real-tty')
        await pollOutput().toContain('24 80')
        // Some tty implementations omit the newline. Frame both values and wait for the whole line.
        await handle.write('printf "tty:%s tpgid:%s\\n" "$(tty)" "$(ps -o tpgid= -p "$$")"\r')
        await pollOutput().toMatch(/(?:^|[\r\n])tty:\/dev\/\S+ tpgid:[ \t]*[1-9]\d*\r?\n/)
        expect(output).not.toMatch(/can't set tty pgrp|no job control|not a tty/i)
        await handle.resize(91, 31)
        await handle.write('stty size\r')
        await pollOutput().toContain('31 91')
        await handle.write('sh -c \'printf "sleep-%s\\n" started; exec sleep 30\'\r')
        await pollOutput().toContain('sleep-started')
        await handle.signal('SIGINT')
        await handle.write('printf "sleep-exit:%s\\n" "$?"\r')
        await pollOutput().toMatch(/(?:^|[\r\n])sleep-exit:130\r?\n/)
        await handle.close()
        expect((await handle.exited).code).not.toBeNull()
        await handle.close()
      } finally {
        await handle.close()
      }
    },
    30_000,
  )
  it.runIf(existsSync('/usr/bin/sandbox-exec')).each([false, true])(
    'retains read-only confinement through the %s PTY mode and its descendants',
    async (pty) => {
      const root = mkdtempSync(join(tmpdir(), 'agnes-pty-policy-'))
      const target = join(root, 'forbidden')
      const profile =
        '(version 1)(deny default)(allow process*)(allow sysctl-read)(allow file-read*)(deny file-write*)(deny network*)'
      const handle = await openLocalProcess({
        argv: [
          '/usr/bin/sandbox-exec',
          '-p',
          profile,
          '/bin/sh',
          '-c',
          `/bin/sh -c 'printf forbidden > "$1"' child "$1"; printf "policy-%s\\n" done`,
          'parent',
          target,
        ],
        cwd: root,
        ...(pty ? { pty: { columns: 80, rows: 24 } } : {}),
      })
      let output = ''
      handle.onOutput((chunk) => {
        output += chunk.text
      })
      try {
        await handle.exited
        expect(output).toContain('policy-done')
        expect(existsSync(target)).toBe(false)
      } finally {
        await handle.close()
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
  it('refuses missing/stale policy and disallowed cwd before creating an interactive process', async () => {
    const exec = createExec()
    const open = createPolicyOpenProcess(exec, {
      boundDigest: () => 'bound',
      state: () => ({ backend: 'none', onUnavailable: 'deny' }),
      authorizeCwd: async () => {
        throw new Error('E_FS_DENIED')
      },
    })
    const args = ['bash', '-s']
    await expect(open(args, { cwd: tmpdir() })).rejects.toThrow('no sandbox binding')
    await expect(
      open(args, { cwd: tmpdir(), sandbox: { policyDigest: 'stale', backend: 'none' } }),
    ).rejects.toThrow('valid sandbox binding')
    await expect(
      open(args, { cwd: tmpdir(), sandbox: { policyDigest: 'bound', backend: 'none' } }),
    ).rejects.toThrow('E_FS_DENIED')
    await exec.killAll()
  })
  // A daemon such as nginx forks, moves to its own session and keeps the command's output open.
  // Stopping the process group cannot reach it, and 'close' waited for its end of file forever.
  it.each([
    ['ends by itself', ''],
    ['is closed while running', '; sleep 30'],
  ])(
    'lets go of output a detached daemon still holds when the command %s',
    async (_case, rest) => {
      const daemon = `perl -e 'use POSIX; $| = 1; if (my $pid = fork) { print "daemon:$pid\\n"; exit 0 } POSIX::setsid(); sleep 30'`
      const handle = await openLocalProcess({ argv: ['/bin/sh', '-c', `${daemon}${rest}`], cwd: tmpdir() })
      let output = ''
      handle.onOutput((chunk) => {
        output += chunk.text
      })
      try {
        await expect.poll(() => output, { timeout: 5_000 }).toMatch(/daemon:\d+/)
        const started = Date.now()
        if (rest) await handle.close()
        expect(await handle.exited).toMatchObject({ detachedOutput: true })
        await handle.close()
        expect(Date.now() - started).toBeLessThan(2_500)
      } finally {
        const pid = Number(/daemon:(\d+)/.exec(output)?.[1])
        try {
          if (pid) process.kill(pid, 'SIGKILL')
        } catch {
          /* Already gone. */
        }
        await handle.close()
      }
    },
    10_000,
  )
  // A closed read end killed a daemon that logged after the drain (SIGPIPE; EPIPE in Node).
  it('keeps a detached daemon that logs after the drain alive, and forwards none of it', async () => {
    const daemon = `perl -e 'use POSIX; $| = 1; if (my $pid = fork) { print "daemon:$pid\\n"; exit 0 } POSIX::setsid(); for (1..150) { print STDERR "tick\\n"; select(undef, undef, undef, 0.2) }'`
    const handle = await openLocalProcess({ argv: ['/bin/sh', '-c', daemon], cwd: tmpdir() })
    let output = ''
    handle.onOutput((chunk) => {
      output += chunk.text
    })
    let pid = 0
    try {
      expect(await handle.exited).toMatchObject({ code: 0, detachedOutput: true })
      pid = Number(/daemon:(\d+)/.exec(output)?.[1])
      expect(pid).toBeGreaterThan(0)
      await handle.close()
      const forwarded = output
      await new Promise((r) => setTimeout(r, 2_000))
      expect(() => process.kill(pid, 0)).not.toThrow()
      expect(output).toBe(forwarded)
    } finally {
      try {
        if (pid) process.kill(pid, 'SIGKILL')
      } catch {
        /* Already gone. */
      }
      await handle.close()
    }
  }, 10_000)
  // The Host lets go of a running tree: it is not stopped, `exited` says so, and its later writes
  // to the pipes the Host closed do not kill it.
  it('lets go of a running process tree without stopping it, and its later output does not kill it', async () => {
    const handle = await openLocalProcess({
      argv: ['/bin/sh', '-c', 'echo pid:$$; while :; do echo tick; sleep 0.1; done'],
      cwd: tmpdir(),
    })
    let output = ''
    handle.onOutput((chunk) => {
      output += chunk.text
    })
    let pid = 0
    try {
      await expect.poll(() => /pid:(\d+)/.test(output), { timeout: 5_000 }).toBe(true)
      pid = Number(/pid:(\d+)/.exec(output)?.[1])
      await Promise.all([handle.release?.(), handle.release?.()])
      expect(await handle.exited).toMatchObject({ code: null, released: true })
      await handle.close()
      await new Promise((r) => setTimeout(r, 1_500))
      expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      try {
        if (pid) process.kill(pid, 'SIGKILL')
      } catch {
        /* Already gone. */
      }
      await handle.close()
    }
  }, 10_000)
  it('keeps a process under Host control if its output drain cannot start', async () => {
    const handle = await openLocalProcess({ argv: ['/bin/sleep', '10'], cwd: tmpdir() })
    try {
      vi.stubEnv('PATH', join(tmpdir(), 'missing-drain-tools'))
      await expect(handle.release?.()).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      vi.unstubAllEnvs()
      await handle.close()
      const exit = await handle.exited
      if (exit.released && handle.pid) process.kill(handle.pid, 'SIGKILL')
    }
    expect(await handle.exited).toMatchObject({ signal: 'SIGKILL' })
    await handle.release?.()
    await handle.close()
  })
})
