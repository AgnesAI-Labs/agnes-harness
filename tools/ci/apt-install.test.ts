import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const script = new URL('./apt-install.sh', import.meta.url).pathname
const posixIt = it.skipIf(process.platform === 'win32')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// A runner without apt: stub sudo, dpkg and apt-get on PATH and point the script at a fake /etc/apt.
function runner(sources: string, mirrors = '') {
  const root = mkdtempSync(join(tmpdir(), 'agnes-apt-install-'))
  roots.push(root)
  const apt = join(root, 'apt')
  const bin = join(root, 'bin')
  mkdirSync(join(apt, 'sources.list.d'), { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(apt, 'sources.list.d', 'ubuntu.sources'), sources)
  writeFileSync(
    join(apt, 'sources.list.d', 'microsoft-prod.list'),
    'deb [arch=amd64] https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n',
  )
  if (mirrors) writeFileSync(join(apt, 'apt-mirrors.txt'), mirrors)
  writeFileSync(join(root, 'os-release'), 'NAME="Ubuntu"\nVERSION_CODENAME=resolute\n')
  const stubs = {
    sudo: 'exec "$@"',
    dpkg: 'echo amd64',
    'apt-get': `echo "$*" >> '${join(root, 'apt-get.log')}'`,
  }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const run = () =>
    execFileSync('bash', [script, 'bubblewrap', 'zsh'], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        AGNES_APT_DIR: apt,
        AGNES_OS_RELEASE: join(root, 'os-release'),
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const sourcesNow = () => readFileSync(join(apt, 'sources.list.d', 'ubuntu.sources'), 'utf8')
  const aptCalls = () => readFileSync(join(root, 'apt-get.log'), 'utf8').trim().split('\n')
  return { run, sourcesNow, aptCalls }
}

posixIt('restores the Ubuntu archive when ubuntu.sources is empty, preferring the runner mirrors', () => {
  const { run, sourcesNow, aptCalls } = runner('', 'http://us-west-2.ec2.archive.ubuntu.com/ubuntu/\n')
  run()
  const restored = sourcesNow()
  expect(restored).toMatch(/^URIs: mirror\+file:.*\/apt-mirrors\.txt$/m)
  expect(restored).toContain('Suites: resolute resolute-updates resolute-backports')
  expect(restored).toContain('URIs: http://security.ubuntu.com/ubuntu/\nSuites: resolute-security')
  expect(restored).toContain('Components: main restricted universe multiverse')
  expect(aptCalls()).toEqual(['update', 'install -y bubblewrap zsh'])
})

posixIt('falls back to the global archive when the runner lists no mirrors', () => {
  const { run, sourcesNow } = runner('')
  run()
  expect(sourcesNow()).toContain('URIs: http://archive.ubuntu.com/ubuntu/\nSuites: resolute resolute-updates')
})

posixIt('leaves a healthy runner untouched', () => {
  const healthy =
    'Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute resolute-updates\nComponents: main universe\n'
  const { run, sourcesNow, aptCalls } = runner(healthy, 'http://azure.archive.ubuntu.com/ubuntu/\n')
  run()
  expect(sourcesNow()).toBe(healthy)
  expect(aptCalls()).toEqual(['update', 'install -y bubblewrap zsh'])
})

it('routes every workflow apt install through the script', () => {
  const dir = new URL('../../.github/workflows/', import.meta.url)
  const direct = readdirSync(dir)
    .filter((file) => file.endsWith('.yml'))
    .filter((file) => /apt-get install/.test(readFileSync(new URL(file, dir), 'utf8')))
  expect(direct).toEqual([])
})
