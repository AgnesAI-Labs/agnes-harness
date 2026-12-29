#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEVELOPER_ID_RE = /^Developer ID Application: [^\r\n]+ \([A-Z0-9]{10}\)$/u

const ENTITLEMENTS_DIR = fileURLToPath(new URL('./entitlements/', import.meta.url))
export const DEFAULT_APP_ENTITLEMENTS = join(ENTITLEMENTS_DIR, 'entitlements.mac.plist')
export const DEFAULT_NODE_ENTITLEMENTS = join(ENTITLEMENTS_DIR, 'entitlements.node.plist')

const MACH_O_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xbebafeca, 0xbfbabeca])
const FAT_MAGIC_BE = 0xcafebabe
const FAT_MAGIC_64_BE = 0xcafebabf
const MAX_FAT_ARCH_COUNT = 20
const SKIPPED_ARCHIVE_EXTENSIONS = new Set(['.zip', '.asar'])

export function isMachOBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false
  const magic = buffer.readUInt32BE(0)
  if (MACH_O_MAGICS.has(magic)) return true
  if (magic === FAT_MAGIC_BE || magic === FAT_MAGIC_64_BE) {
    if (buffer.length < 8) return false
    const archCount = buffer.readUInt32BE(4)
    return archCount >= 1 && archCount <= MAX_FAT_ARCH_COUNT
  }
  return false
}

export function isMachOFile(filePath) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const header = Buffer.alloc(8)
    const bytesRead = readSync(fd, header, 0, 8, 0)
    return isMachOBuffer(header.subarray(0, bytesRead))
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function pathDepth(targetPath) {
  return targetPath.split(sep).length
}

function compareDeepestFirst(a, b) {
  const depthDiff = pathDepth(b) - pathDepth(a)
  if (depthDiff !== 0) return depthDiff
  return a < b ? -1 : a > b ? 1 : 0
}

function collectMachOFiles(rootDir) {
  const results = []
  if (!existsSync(rootDir)) return results
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        if (SKIPPED_ARCHIVE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
        if (isMachOFile(fullPath)) results.push(fullPath)
      }
    }
  }
  return results.sort(compareDeepestFirst)
}

function collectFrameworkEntries(frameworksDir) {
  const frameworkDirs = []
  const frameworkMachOs = []
  const helperApps = []
  const looseMachOs = []
  if (!existsSync(frameworksDir)) {
    return { frameworkMachOs, frameworkDirs, helperApps, looseMachOs }
  }

  const walk = (dir, frameworkStem) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.app') && !frameworkStem) {
          helperApps.push(fullPath)
          continue
        }
        if (entry.name.endsWith('.framework')) {
          frameworkDirs.push(fullPath)
          walk(fullPath, entry.name.slice(0, -'.framework'.length))
          continue
        }
        walk(fullPath, frameworkStem)
      } else if (entry.isFile()) {
        if (SKIPPED_ARCHIVE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
        if (frameworkStem && entry.name === frameworkStem) continue
        if (isMachOFile(fullPath)) {
          if (frameworkStem) frameworkMachOs.push(fullPath)
          else looseMachOs.push(fullPath)
        }
      }
    }
  }

  walk(frameworksDir, null)
  frameworkMachOs.sort(compareDeepestFirst)
  looseMachOs.sort(compareDeepestFirst)
  frameworkDirs.sort(compareDeepestFirst)
  helperApps.sort(compareDeepestFirst)
  return { frameworkMachOs, frameworkDirs, helperApps, looseMachOs }
}

export function planDesktopSigning(appPath) {
  if (typeof appPath !== 'string' || appPath.trim().length === 0) {
    throw new Error('Application bundle path is required.')
  }
  const resolvedApp = resolve(appPath)
  const appStat = existsSync(resolvedApp) ? lstatSync(resolvedApp) : null
  if (!appStat || appStat.isSymbolicLink() || !appStat.isDirectory() || !resolvedApp.endsWith('.app')) {
    throw new Error(`Expected an existing non-symlink .app bundle at ${resolvedApp}.`)
  }

  const items = []
  const seen = new Set()
  const addItem = (phase, itemPath, entitlements) => {
    if (seen.has(itemPath)) return
    seen.add(itemPath)
    items.push({ phase, path: itemPath, entitlements })
  }

  const resourcesDir = join(resolvedApp, 'Contents', 'Resources')
  const bundledNodePath = join(resourcesDir, 'node', 'node')
  for (const filePath of collectMachOFiles(resourcesDir)) {
    addItem(1, filePath, filePath === bundledNodePath ? 'node' : 'none')
  }

  const frameworksDir = join(resolvedApp, 'Contents', 'Frameworks')
  const { frameworkMachOs, frameworkDirs, helperApps, looseMachOs } = collectFrameworkEntries(frameworksDir)
  for (const filePath of [...frameworkMachOs, ...looseMachOs].sort(compareDeepestFirst)) {
    addItem(2, filePath, 'none')
  }
  for (const frameworkPath of frameworkDirs) {
    addItem(2, frameworkPath, 'none')
  }

  for (const helperAppPath of helperApps) {
    addItem(3, helperAppPath, 'app')
  }

  addItem(4, resolvedApp, 'app')
  return { items }
}

export function signDesktopBundle(
  appPath,
  identity,
  {
    appEntitlements = DEFAULT_APP_ENTITLEMENTS,
    nodeEntitlements = DEFAULT_NODE_ENTITLEMENTS,
    execFileSyncImpl = execFileSync,
  } = {},
) {
  if (typeof identity !== 'string' || !DEVELOPER_ID_RE.test(identity)) {
    throw new Error(`Invalid Developer ID Application identity: "${String(identity)}".`)
  }
  if (!existsSync(appEntitlements) || !lstatSync(appEntitlements).isFile()) {
    throw new Error(`Missing app entitlements plist at ${appEntitlements}.`)
  }
  if (!existsSync(nodeEntitlements) || !lstatSync(nodeEntitlements).isFile()) {
    throw new Error(`Missing node entitlements plist at ${nodeEntitlements}.`)
  }

  const resolvedApp = resolve(appPath)
  const plan = planDesktopSigning(resolvedApp)
  for (const item of plan.items) {
    const args = ['--force', '--sign', identity, '--timestamp', '--options', 'runtime']
    if (item.entitlements === 'app') {
      args.push('--entitlements', appEntitlements)
    } else if (item.entitlements === 'node') {
      args.push('--entitlements', nodeEntitlements)
    }
    args.push(item.path)
    execFileSyncImpl('/usr/bin/codesign', args, { stdio: 'pipe' })
  }

  return {
    appPath: resolvedApp,
    identity,
    signedCount: plan.items.length,
    items: plan.items,
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  try {
    const args = process.argv.slice(2)
    if (args.length !== 2) {
      throw new Error('Usage: mac-desktop-signer.mjs <app-path> <developer-id-identity>')
    }
    const [appPath, identity] = args
    const result = signDesktopBundle(appPath, identity)
    process.stdout.write(`Signed ${result.signedCount} targets in ${result.appPath}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
