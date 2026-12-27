import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

// Build the standalone drawing process for the Host's own platform into native/bin/<triple>.
// It is deliberately outside the signed platform helpers so animation failures cannot affect them.
export function buildAnimator({ outputDirectory, platform = process.platform, arch = process.arch } = {}) {
  if (platform !== 'darwin' && platform !== 'win32') return
  const triple = `${platform}-${arch}`
  const destination = outputDirectory ?? join(root, 'native', 'bin', triple)
  mkdirSync(destination, { recursive: true })
  if (platform === 'darwin') {
    const project = join(root, 'native', 'animator', 'macos')
    const scratch = mkdtempSync(join(tmpdir(), 'agh-animator-swift-'))
    try {
      const targetArch = arch === 'x64' ? 'x86_64' : arch
      execFileSync(
        '/usr/bin/xcrun',
        [
          'swift',
          'build',
          '--package-path',
          project,
          '--scratch-path',
          scratch,
          '--configuration',
          'release',
          '--product',
          'agh-cua-animator',
          '--arch',
          targetArch,
        ],
        { stdio: 'inherit' },
      )
      const built = join(scratch, 'release', 'agh-cua-animator')
      assert.ok(existsSync(built), 'Missing built macOS animator executable')
      const staging = mkdtempSync(join(destination, '.animator-'))
      try {
        const next = join(staging, 'agh-cua-animator')
        cpSync(built, next)
        renameSync(next, join(destination, 'agh-cua-animator'))
      } finally {
        rmSync(staging, { recursive: true, force: true })
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
    writeFileSync(join(destination, 'animator.json'), `${JSON.stringify({ platform: triple })}\n`)
    return
  }
  const project = join(root, 'native', 'animator', 'windows', 'animator', 'CuaAnimator.csproj')
  const scratch = mkdtempSync(join(tmpdir(), 'agh-animator-dotnet-'))
  try {
    execFileSync(
      'dotnet',
      ['publish', project, '--configuration', 'Release', '--output', scratch, '--disable-build-servers'],
      { stdio: 'inherit' },
    )
    assert.ok(existsSync(join(scratch, 'agh-cua-animator.exe')), 'Missing built Windows animator executable')
    const staged = mkdtempSync(join(destination, '.animator-'))
    try {
      for (const name of readdirSync(scratch)) {
        if (name.endsWith('.pdb')) continue
        cpSync(join(scratch, name), join(staged, name), { recursive: true })
      }
      for (const name of readdirSync(staged)) {
        rmSync(join(destination, name), { recursive: true, force: true })
        renameSync(join(staged, name), join(destination, name))
      }
    } finally {
      rmSync(staged, { recursive: true, force: true })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  writeFileSync(join(destination, 'animator.json'), `${JSON.stringify({ platform: triple })}\n`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) buildAnimator()
