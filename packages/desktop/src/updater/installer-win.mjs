import { spawn } from 'node:child_process'

export const WINDOWS_INSTALLER_ARGS = Object.freeze([
  '/VERYSILENT',
  '/SUPPRESSMSGBOXES',
  '/NORESTART',
  '/CLOSEAPPLICATIONS',
  '/FORCECLOSEAPPLICATIONS',
  '/RESTARTAPP',
])

function isAbsoluteInstallerPath(value) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\')
}

export function launchWindowsInstaller(installerPath, { spawnImpl = spawn } = {}) {
  if (
    typeof installerPath !== 'string' ||
    !isAbsoluteInstallerPath(installerPath) ||
    !installerPath.toLowerCase().endsWith('.exe')
  ) {
    throw new Error('Windows installer path must be an absolute .exe path.')
  }
  const child = spawnImpl(installerPath, [...WINDOWS_INSTALLER_ARGS], {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
  })
  child.unref?.()
  return child
}
