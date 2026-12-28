import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isStrictSemver } from '../src/updater/semver.mjs'
import { pngToIco, shortcutIconName } from './windows-icon.mjs'

const execFileAsync = promisify(execFile)
const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const issPath = fileURLToPath(new URL('./installer-windows.iss', import.meta.url))

function parseArgs(argv) {
  const options = {
    version: null,
    sourceDir: null,
    outDir: null,
    outName: 'Agnes-Harness-windows-x64-setup',
    iscc: null,
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[index]
    }
    if (arg === '--version') options.version = next()
    else if (arg === '--source-dir') options.sourceDir = next()
    else if (arg === '--out-dir') options.outDir = next()
    else if (arg === '--out-name') options.outName = next()
    else if (arg === '--iscc') options.iscc = next()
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

async function resolveIscc(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.ISCC_PATH,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe') : null,
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  try {
    const { stdout } = await execFileAsync('where', ['ISCC.exe'], { encoding: 'utf8' })
    const first = stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean)
    if (first && existsSync(first)) return first
  } catch {}
  throw new Error('Could not locate Inno Setup compiler (ISCC.exe). Install Inno Setup 6 or set ISCC_PATH.')
}

async function resolveAppVersion(explicitVersion, sourceDir) {
  if (explicitVersion) {
    if (!isStrictSemver(explicitVersion)) {
      throw new Error(`Invalid --version "${explicitVersion}". Expected strict 3-part SemVer.`)
    }
    return explicitVersion
  }
  const runtimeManifestPath = join(sourceDir, 'resources', 'runtime', 'desktop-runtime.json')
  const runtime = JSON.parse(await readFile(runtimeManifestPath, 'utf8'))
  if (!isStrictSemver(runtime?.version)) {
    throw new Error(`Invalid version in ${runtimeManifestPath}: ${String(runtime?.version)}`)
  }
  return runtime.version
}

export async function createWindowsInstaller({
  version = null,
  sourceDir = null,
  outDir = null,
  outName = 'Agnes-Harness-windows-x64-setup',
  iscc = null,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('installer-windows.mjs can only run on Windows.')
  }
  const resolvedSourceDir = resolve(
    sourceDir ?? join(desktopRoot, 'dist', 'bundles', 'Agnes Harness-win32-x64'),
  )
  const exePath = join(resolvedSourceDir, 'Agnes Harness.exe')
  if (!existsSync(exePath)) {
    throw new Error(`Windows desktop bundle executable not found at ${exePath}`)
  }
  const appVersion = await resolveAppVersion(version, resolvedSourceDir)
  const resolvedOutDir = resolve(outDir ?? join(desktopRoot, 'dist', 'installers'))
  await mkdir(resolvedOutDir, { recursive: true })
  const isccBin = await resolveIscc(iscc)

  const png = await readFile(join(resolvedSourceDir, 'resources', 'runtime', 'web', 'favicon.png'))
  const ico = pngToIco(png)
  const staging = await mkdtemp(join(tmpdir(), 'agh-shortcut-'))
  try {
    const iconPath = join(staging, shortcutIconName(ico))
    await writeFile(iconPath, ico)
    await execFileAsync(
      isccBin,
      [
        `/DAppVersion=${appVersion}`,
        `/DSourceDir=${resolvedSourceDir}`,
        `/DShortcutIcon=${iconPath}`,
        `/DOutputDir=${resolvedOutDir}`,
        `/DOutputBaseFilename=${outName}`,
        issPath,
      ],
      { maxBuffer: 8 * 1024 * 1024 },
    )
  } finally {
    await rm(staging, { recursive: true, force: true })
  }

  const outputPath = join(resolvedOutDir, `${outName}.exe`)
  if (!existsSync(outputPath)) {
    throw new Error(`Inno Setup did not produce expected installer at ${outputPath}`)
  }
  const info = await stat(outputPath)
  const sha256 = await hashFileSha256(outputPath)
  return {
    platformKey: 'win32-x64',
    filename: basename(outputPath),
    path: outputPath,
    sha256,
    size: info.size,
    format: 'inno-setup',
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  const options = parseArgs(process.argv.slice(2))
  const result = await createWindowsInstaller(options)
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } else {
    process.stdout.write(`Created ${result.path} (${result.size} bytes, sha256=${result.sha256})\n`)
  }
}
