import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function decodeXmlEntities(value) {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

export function resolveMacAppBundlePath(execPath) {
  if (typeof execPath !== 'string' || execPath.length === 0) return null
  let current = execPath
  for (;;) {
    if (basename(current).endsWith('.app')) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export async function inspectMacInstallTarget(appBundlePath, { accessImpl = access } = {}) {
  if (typeof appBundlePath !== 'string' || !appBundlePath.endsWith('.app')) {
    return { writable: false, reason: 'not-app-bundle' }
  }
  if (appBundlePath.includes('/AppTranslocation/')) {
    return { writable: false, reason: 'app-translocation' }
  }
  if (appBundlePath.startsWith('/Volumes/')) {
    return { writable: false, reason: 'read-only-volume' }
  }
  try {
    await accessImpl(dirname(appBundlePath), constants.W_OK)
    await accessImpl(appBundlePath, constants.W_OK)
    return { writable: true, targetAppPath: appBundlePath }
  } catch {
    return { writable: false, reason: 'not-writable' }
  }
}

export function parseHdiutilMountPoint(plistXml) {
  if (typeof plistXml !== 'string') return null
  const match = /<key>mount-point<\/key>\s*<string>([^<]+)<\/string>/u.exec(plistXml)
  if (!match?.[1]) return null
  return decodeXmlEntities(match[1].trim())
}

export function parseInfoPlistShortVersion(plistXml) {
  if (typeof plistXml !== 'string') return null
  const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(plistXml)
  if (!match?.[1]) return null
  return decodeXmlEntities(match[1].trim())
}

async function readPlistAsXml(plistPath, execFileImpl) {
  const raw = await readFile(plistPath)
  if (raw.subarray(0, 6).toString('ascii') === 'bplist') {
    const { stdout } = await execFileImpl('plutil', ['-convert', 'xml1', '-o', '-', plistPath], {
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    })
    return stdout
  }
  return raw.toString('utf8')
}

export async function stageMacAppFromDmg({
  dmgPath,
  expectedVersion,
  targetAppPath,
  appName = 'Agnes Harness.app',
  execFileImpl = execFileAsync,
}) {
  const parentDir = dirname(targetAppPath)
  const stageDir = join(parentDir, `.agh-update-stage-${randomUUID()}`)
  const stagedAppPath = join(stageDir, appName)
  const backupAppPath = join(parentDir, `.${basename(targetAppPath)}.bak.${process.pid}`)

  await mkdir(stageDir, { recursive: true })
  let mountPoint = null
  try {
    const attach = await execFileImpl('hdiutil', ['attach', '-nobrowse', '-readonly', '-plist', dmgPath], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    })
    mountPoint = parseHdiutilMountPoint(attach.stdout)
    if (!mountPoint) {
      throw new Error('Could not determine DMG mount point.')
    }
    const mountedAppPath = join(mountPoint, appName)
    await execFileImpl('ditto', [mountedAppPath, stagedAppPath], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    })
    const infoPlistXml = await readPlistAsXml(join(stagedAppPath, 'Contents', 'Info.plist'), execFileImpl)
    const stagedVersion = parseInfoPlistShortVersion(infoPlistXml)
    if (stagedVersion !== expectedVersion) {
      throw new Error(
        `Staged macOS app version mismatch (expected ${expectedVersion}, got ${stagedVersion ?? 'unknown'}).`,
      )
    }
    return { stageDir, stagedAppPath, backupAppPath }
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  } finally {
    if (mountPoint) {
      await execFileImpl('hdiutil', ['detach', '-force', mountPoint], {
        encoding: 'utf8',
      }).catch(() => undefined)
    }
  }
}

export function buildMacSwapScript({
  pid,
  targetAppPath,
  stagedAppPath,
  backupAppPath,
  stageDir,
  openApp = true,
  maxWaitTenths = 300,
}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('Swap script requires a positive integer PID.')
  }
  if (!Number.isInteger(maxWaitTenths) || maxWaitTenths <= 0) {
    throw new Error('Swap script requires a positive integer maxWaitTenths.')
  }
  const lines = [
    '#!/bin/sh',
    'set -eu',
    `PID=${pid}`,
    `TARGET=${shellQuote(targetAppPath)}`,
    `STAGED=${shellQuote(stagedAppPath)}`,
    `BACKUP=${shellQuote(backupAppPath)}`,
    `STAGE_DIR=${shellQuote(stageDir)}`,
    `WAIT_TENTHS=${maxWaitTenths}`,
    'while kill -0 "$PID" 2>/dev/null; do',
    '  if [ "$WAIT_TENTHS" -le 0 ]; then',
    '    rm -rf "$STAGE_DIR"',
    '    rm -f "$0" || true',
    '    exit 1',
    '  fi',
    '  WAIT_TENTHS=$((WAIT_TENTHS - 1))',
    '  sleep 0.1',
    'done',
    'rm -rf "$BACKUP"',
    'mv "$TARGET" "$BACKUP"',
    'if ! mv "$STAGED" "$TARGET"; then',
    '  mv "$BACKUP" "$TARGET" || true',
    '  rm -rf "$STAGE_DIR"',
    '  rm -f "$0" || true',
    '  exit 1',
    'fi',
    'rm -rf "$BACKUP" "$STAGE_DIR"',
    'rm -f "$0" || true',
  ]
  if (openApp) {
    lines.push('open -n "$TARGET"')
  }
  return `${lines.join('\n')}\n`
}

export async function launchMacSwapHelper({
  pid = process.pid,
  targetAppPath,
  stagedAppPath,
  backupAppPath,
  stageDir,
  scriptDir = tmpdir(),
  openApp = true,
  maxWaitTenths = 300,
  spawnImpl = spawn,
}) {
  const scriptPath = join(scriptDir, `agh-mac-swap-${randomUUID()}.sh`)
  const script = buildMacSwapScript({
    pid,
    targetAppPath,
    stagedAppPath,
    backupAppPath,
    stageDir,
    openApp,
    maxWaitTenths,
  })
  await writeFile(scriptPath, script, { mode: 0o700 })
  await chmod(scriptPath, 0o700)
  const child = spawnImpl('/bin/sh', [scriptPath], {
    detached: true,
    stdio: 'ignore',
    shell: false,
  })
  child.unref?.()
  return { scriptPath, child }
}
