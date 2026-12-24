import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const desktopRoot = fileURLToPath(new URL('../', import.meta.url))

function parseArgs(argv) {
  const options = {
    arch: process.arch,
    appPath: null,
    out: null,
    volname: 'Agnes Harness',
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[index]
    }
    if (arg === '--arch') options.arch = next()
    else if (arg === '--app-path') options.appPath = next()
    else if (arg === '--out') options.out = next()
    else if (arg === '--volname') options.volname = next()
    else if (arg === '--json') options.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

async function hashFileSha256(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

export async function createMacDmg({
  arch = process.arch,
  appPath = null,
  out = null,
  volname = 'Agnes Harness',
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('installer-macos.mjs can only run on macOS.')
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(`Unsupported macOS arch "${arch}". Expected "arm64" or "x64".`)
  }
  const resolvedAppPath = resolve(
    appPath ?? join(desktopRoot, 'dist', 'bundles', `Agnes Harness-darwin-${arch}`, 'Agnes Harness.app'),
  )
  if (!existsSync(resolvedAppPath) || !resolvedAppPath.endsWith('.app')) {
    throw new Error(`macOS app bundle not found at ${resolvedAppPath}`)
  }
  const filename = `Agnes-Harness-macos-${arch}.dmg`
  const outputPath = resolve(out ?? join(desktopRoot, 'dist', 'installers', filename))
  await mkdir(dirname(outputPath), { recursive: true })

  const stagingRoot = await mkdtemp(join(tmpdir(), 'agh-dmg-stage-'))
  try {
    const stagedApp = join(stagingRoot, basename(resolvedAppPath))
    await execFileAsync('ditto', [resolvedAppPath, stagedApp], { maxBuffer: 8 * 1024 * 1024 })
    await symlink('/Applications', join(stagingRoot, 'Applications'))
    await execFileAsync(
      'hdiutil',
      ['create', '-volname', volname, '-srcfolder', stagingRoot, '-ov', '-format', 'UDZO', outputPath],
      { maxBuffer: 8 * 1024 * 1024 },
    )
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
  }

  const info = await stat(outputPath)
  const sha256 = await hashFileSha256(outputPath)
  return {
    platformKey: `darwin-${arch}`,
    filename: basename(outputPath),
    path: outputPath,
    sha256,
    size: info.size,
    format: 'dmg',
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  const options = parseArgs(process.argv.slice(2))
  const result = await createMacDmg(options)
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } else {
    process.stdout.write(`Created ${result.path} (${result.size} bytes, sha256=${result.sha256})\n`)
  }
}
