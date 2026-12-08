import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  bwrapConfine,
  SEATBELT_BACKEND,
  SEATBELT_COMPAT_BACKEND,
  seatbeltConfine,
  winConfine,
} from '../src/backends.js'

const options = {
  cwd: '/work/proj',
  allowPaths: ['/work/proj', '/tmp/explicit'],
  denyPaths: ['/work/proj/secret'],
  networkAllow: [] as string[],
}

describe('closed-network backend compilers', () => {
  it('builds a shell-free bwrap argv with deny mounts after writable mounts', () => {
    const confined = bwrapConfine(['--hostile-looking-executable', '-c', 'literal $HOME; touch /x'], options)
    expect(confined[0]).toBe('bwrap')
    expect(() => bwrapConfine(['true'], { ...options, loopbackServe: true })).toThrow(
      'loopback serving is unavailable on Linux',
    )
    expect(confined).toEqual(
      expect.arrayContaining([
        '--ro-bind',
        '/',
        '/',
        '--unshare-pid',
        '--unshare-net',
        '--bind',
        '/work/proj',
        '/work/proj',
        '--tmpfs',
        '/work/proj/secret',
        '--chdir',
        '/work/proj',
        '--',
      ]),
    )
    expect(confined.indexOf('--tmpfs')).toBeGreaterThan(confined.lastIndexOf('--bind'))
    const online = bwrapConfine(['true'], { ...options, networkAllow: ['*'] })
    expect(online).not.toContain('--unshare-net')
    expect(online.slice(0, 4)).toEqual(['bwrap', '--ro-bind', '/', '/'])
    expect(online).toEqual(expect.arrayContaining(['--bind', '/work/proj', '/work/proj', '--tmpfs']))
    expect(bwrapConfine(['true'], { ...options, networkAllow: ['*'], network: 'deny' })).toContain(
      '--unshare-net',
    )
    const full = bwrapConfine(['true'], { ...options, fullAccess: true, allowPaths: ['/'], network: 'allow' })
    expect(full.slice(0, 4)).toEqual(['bwrap', '--bind', '/', '/'])
    expect(full.lastIndexOf('/')).toBeLessThan(full.indexOf('--dev'))
    expect(full.indexOf('--dev')).toBeGreaterThan(full.indexOf('--bind'))
    expect(full.indexOf('--tmpfs')).toBeGreaterThan(full.indexOf('--proc'))
    expect(full).not.toContain('--unshare-net')
    expect(() =>
      bwrapConfine(['true'], { ...options, fullAccess: true, allowPaths: ['/'], denyPaths: [] }),
    ).toThrow(/private deny floor/)
    expect(confined.slice(-3)).toEqual(['--hostile-looking-executable', '-c', 'literal $HOME; touch /x'])
    const partitioned = bwrapConfine(['true'], {
      ...options,
      readPaths: ['/usr', '/work/proj'],
      denyPaths: ['/not-mounted/future-memory', '/work/proj/.agh/secrets'],
    })
    expect(partitioned).not.toContain('/not-mounted/future-memory')
    const ancestor = partitioned.indexOf('/work/proj/.agh')
    expect(partitioned[ancestor - 1]).toBe('--bind')
    expect(ancestor).toBeLessThan(partitioned.indexOf('--tmpfs'))
    expect(partitioned).toEqual(expect.arrayContaining(['--tmpfs', '/work/proj/.agh/secrets']))
    expect(partitioned.slice(partitioned.lastIndexOf('--remount-ro'), -4)).toEqual(['--remount-ro', '/'])
    const nested = bwrapConfine(['true'], {
      ...options,
      fullAccess: true,
      allowPaths: ['/'],
      denyPaths: ['/installation/profiles/local-dev', '/installation/profiles'],
    })
    expect(nested.filter((part) => part === '--tmpfs')).toHaveLength(1)
    expect(nested).toEqual(expect.arrayContaining(['--tmpfs', '/installation/profiles', '--remount-ro']))
    expect(nested).not.toContain('/installation/profiles/local-dev')
    const fileMask = bwrapConfine(['true'], {
      ...options,
      fullAccess: true,
      allowPaths: ['/'],
      denyPaths: ['/installation/cloud-key'],
      fileDenyPaths: ['/installation/cloud-key'],
    })
    expect(fileMask).toEqual(expect.arrayContaining(['--ro-bind', '/dev/null', '/installation/cloud-key']))
    expect(fileMask).not.toContain('--tmpfs')
    expect(() => bwrapConfine(['true'], { ...options, fileDenyPaths: ['/not-denied'] })).toThrow(
      /file mask must name a denied path/,
    )
  })

  it('rejects lexical aliases, controls, NUL argv and unsafe writable kernel trees', () => {
    for (const path of ['relative', '/work/../etc', '/work//x', '/bad\npath']) {
      expect(() => bwrapConfine(['true'], { ...options, allowPaths: [path] })).toThrow(
        /E_SANDBOX_BACKEND_POLICY/,
      )
    }
    for (const path of ['/', '/proc', '/dev/fd', '/sys/kernel']) {
      expect(() => bwrapConfine(['true'], { ...options, allowPaths: [path] })).toThrow(
        /E_SANDBOX_BACKEND_POLICY/,
      )
    }
    expect(() => bwrapConfine(['bad\0command'], options)).toThrow(/E_SANDBOX_BACKEND_POLICY/)
  })

  it.each([bwrapConfine, seatbeltConfine])(
    'refuses a host allowlist instead of silently opening the network',
    (confine) => {
      expect(() => confine(['true'], { ...options, networkAllow: ['api.example.com'] })).toThrow(
        /E_SANDBOX_NETWORK_ALLOWLIST_UNSUPPORTED/,
      )
      expect(() => confine(['true'], { ...options, networkAllow: ['*', 'api.example.com'] })).toThrow(
        /E_SANDBOX_NETWORK_ALLOWLIST_UNSUPPORTED/,
      )
    },
  )

  it('escapes Seatbelt strings and preserves denies with only literal standard device grants', () => {
    const confined = seatbeltConfine(['echo', 'a b'], {
      ...options,
      allowPaths: ['/work/quote" and \\ slash'],
      denyPaths: ['/work/quote" and \\ slash/secret'],
    })
    const profile = confined[2]
    expect(confined.slice(-2)).toEqual(['echo', 'a b'])
    expect(profile).toContain('(allow file-write* (subpath "/work/quote\\" and \\\\ slash"))')
    expect(profile).toContain(
      '(deny file-read* file-write* (subpath "/work/quote\\" and \\\\ slash/secret"))',
    )
    expect(profile).toContain('(deny network*)')
    expect(profile).not.toContain('(allow file-write* (subpath "/private/tmp"))')
    expect(profile).toContain('(ioctl-command TIOCSPGRP)')
    expect(profile).toContain('(allow file-read* file-write* (literal "/dev/null"))')
    for (const device of ['zero', 'random', 'urandom']) {
      expect(profile).toContain(`(allow file-read* (literal "/dev/${device}"))`)
    }
    expect(profile).not.toMatch(/\(allow [^\n]*\(subpath "\/dev(?:\/|"|\))/)
  })

  it('gives a session on an open network the certificate trust services through either macOS backend', () => {
    // A full-access session compiles `network: 'allow'`; HTTPS clients verify certificates through trustd.
    const trust =
      '(allow mach-lookup (global-name "com.apple.trustd.agent") (global-name "com.apple.trustd"))'
    for (const backend of [SEATBELT_BACKEND, SEATBELT_COMPAT_BACKEND]) {
      expect(backend.confine(['true'], { ...options, network: 'allow' })[2]).toContain(trust)
      expect(backend.confine(['true'], { ...options, networkAllow: ['*'] })[2]).toContain(trust)
      expect(backend.confine(['true'], options)[2]).not.toContain('mach-lookup')
      const build = ['dotnet', 'build', 'app.csproj']
      expect(backend.confine(build, { ...options, network: 'allow' }).slice(3)).toEqual(build)
      const app = ['sh', '-c', 'dotnet app.dll']
      expect(backend.confine(app, options).slice(3)).toEqual(app)
    }
  })

  it('does not return raw argv for a Windows backend it cannot enforce', () => {
    expect(() => winConfine(['cmd.exe', '/c', 'echo unsafe'], options)).toThrow(
      /E_SANDBOX_HOST_ENFORCEMENT_REQUIRED/,
    )
  })
})

function run(argv: string[]) {
  const [file, ...args] = argv
  if (!file) throw new Error('missing executable')
  return new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile(file, args, { timeout: 3000 }, (error, stdout) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout })
    })
  })
}

// Actual acceptance evidence on macOS. Other platforms retain an explicit OS-matrix boundary.
const seatbelt = it.runIf(existsSync('/usr/bin/sandbox-exec'))
seatbelt('blocks real files, a descendant process and a symlink target', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-i6-seatbelt-')))
  const allowed = join(root, 'allow " \\ unicode-中')
  const denied = join(allowed, 'secret')
  mkdirSync(allowed)
  mkdirSync(denied)
  const secret = join(denied, 'value')
  writeFileSync(secret, 'private')
  symlinkSync(secret, join(allowed, 'link'))
  const confine = (source: string, ...args: string[]) =>
    seatbeltConfine(['/bin/sh', '-c', source, 'probe', ...args], {
      cwd: allowed,
      allowPaths: [allowed],
      denyPaths: [denied],
      networkAllow: [],
    })
  try {
    expect(await run(confine('printf ok > "$1"; cat "$1"', join(allowed, 'ok')))).toEqual({
      code: 0,
      stdout: 'ok',
    })
    expect((await run(confine('printf bad > "$1"', join(root, 'outside')))).code).not.toBe(0)
    expect((await run(confine('cat "$1"', secret))).code).not.toBe(0)
    expect((await run(confine('printf bad > "$1"', secret))).code).not.toBe(0)
    expect((await run(confine('cat "$1"', join(allowed, 'link')))).code).not.toBe(0)
    expect((await run(confine('/bin/sh -c \'cat "$1"\' child "$1"', secret))).code).not.toBe(0)
    expect(readFileSync(secret, 'utf8')).toBe('private')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

seatbelt('blocks a real loopback request whose unconfined control succeeds', async () => {
  let requests = 0
  const server = createServer((_request, response) => {
    requests++
    response.end('reachable')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  const argv = [
    '/usr/bin/curl',
    '--silent',
    '--show-error',
    '--max-time',
    '1',
    '--noproxy',
    '*',
    `http://127.0.0.1:${address.port}/`,
  ]
  try {
    expect(await run(argv)).toEqual({ code: 0, stdout: 'reachable' })
    expect(requests).toBe(1)
    const confined = seatbeltConfine(argv, {
      cwd: '/tmp',
      allowPaths: [],
      denyPaths: [],
      networkAllow: [],
    })
    expect((await run(confined)).code).not.toBe(0)
    expect(requests).toBe(1)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
