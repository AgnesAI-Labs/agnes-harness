import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { root } from '../../../tools/toolchain/check.mjs'
import { PUBLIC_PACKAGE_VERSION } from '../../cli/tools/release-version.mjs'

export function defaultHelper(platform, arch, mode) {
  if (mode !== undefined) return
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) return 'mac'
  if (platform === 'win32' && arch === 'x64') return 'windows'
}

// Keep the preview runtime intact. Build a separate CLI/worker pair because the
// native pins and the trusted plugin digest are compiled into both entrypoints.
export function bundleWithHelper(target, version) {
  const dist = join(root, 'packages/desktop/dist')
  mkdirSync(dist, { recursive: true })
  const work = mkdtempSync(join(dist, '.desktop-cu-'))
  try {
    const env = {
      ...process.env,
      AGH_CU_DESKTOP_RUNTIME: join(work, 'runtime'),
      AGH_CU_DESKTOP_VERSION: version === PUBLIC_PACKAGE_VERSION ? '' : version,
      // Seconds since 2020 fit the nine-digit CFBundleVersion contract.
      AGH_CU_RELEASE_SEQUENCE:
        process.env.AGH_CU_RELEASE_SEQUENCE ?? String(Math.floor(Date.now() / 1000) - 1577836800),
    }
    const run = (bin, args) => execFileSync(bin, args, { cwd: root, env, stdio: 'inherit' })
    if (target === 'mac') {
      env.AGH_CU_LOCAL_KEYS ??= process.env.RUNNER_TEMP
        ? join(process.env.RUNNER_TEMP, 'agh-desktop-signing')
        : join(homedir(), '.local/share/agnes-local-cu')
      run('/bin/bash', ['packages/desktop/scripts/package-local-cu.sh'])
    } else {
      run('pwsh', [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        'packages/desktop/scripts/package-windows-cu.ps1',
      ])
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
