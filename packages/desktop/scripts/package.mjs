import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packager } from '@electron/packager'
import checksums from 'electron/checksums.json' with { type: 'json' }
import { assertRuntime, root as repositoryRoot } from '../../../tools/toolchain/check.mjs'
import { beginRuntimeDirectory } from '../../base/tools/runtime-directory.ts'
import { buildComputerPreload } from '../../web/tools/build-computer-preload.ts'

import { bundleWithHelper, defaultHelper } from './bundle-cu.mjs'
import { desktopId, signDesktop, verifyRuntime } from './mac-release.mjs'
import { pngToIco } from './windows-icon.mjs'

const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const cliRuntime =
  process.env.AGH_CU_DESKTOP_RUNTIME ?? fileURLToPath(new URL('../../cli/dist/local/', import.meta.url))
const { arch, platform } = process // guards-allow-platform: build the native bundle for the current host.
const windows = platform === 'win32'
const nodeFilename = windows ? 'node.exe' : 'node'
const rebuildRuntime = 'Run the local CLI build with --distribution desktop on this platform first.'

async function desktopRuntimeVersion(directory) {
  let runtime
  try {
    runtime = JSON.parse(await readFile(join(directory, 'desktop-runtime.json'), 'utf8'))
  } catch (cause) {
    throw new Error(`Could not read the CLI desktop runtime manifest. ${rebuildRuntime}`, { cause })
  }
  if (runtime?.platform !== platform || runtime.arch !== arch || runtime.nodeVersion !== process.version) {
    throw new Error(
      `The CLI desktop runtime does not match ${platform}-${arch} and Node.js ${process.version}. ${rebuildRuntime}`,
    )
  }
  // Windows/macOS executable metadata requires a numeric version. Preserve the complete version
  // in the app manifest so Electron and the bundled runtime report the same release.
  const appVersion =
    typeof runtime.version === 'string' && /^\d+\.\d+\.\d+(?=$|[-+])/u.exec(runtime.version)?.[0]
  if (!appVersion || typeof runtime.runtimeId !== 'string' || !/^[a-f0-9]{64}$/u.test(runtime.runtimeId)) {
    throw new Error(`Invalid CLI desktop runtime manifest. ${rebuildRuntime}`)
  }
  verifyRuntime(directory, runtime)
  return { version: runtime.version, appVersion, runtimeManifest: runtime }
}

async function packageDesktop() {
  assertRuntime({ version: process.version, execPath: process.execPath })
  const manifest = JSON.parse(await readFile(join(desktopRoot, 'package.json'), 'utf8'))
  const { name, productName, type, main } = manifest

  const requiredRuntimeFiles = [
    'agnes.mjs',
    'daemon.mjs',
    'worker.mjs',
    'web/index.html',
    'node_modules/@agnes/system-node/dist/native/agnes-system.node',
    windows ? 'ripgrep/rg.exe' : 'ripgrep/rg',
  ]
  const missing = requiredRuntimeFiles.find((file) => !existsSync(join(cliRuntime, file)))
  if (missing) {
    throw new Error(`Missing CLI runtime file ${missing}. ${rebuildRuntime}`)
  }
  const sourceRuntime = await realpath(cliRuntime)
  const sourceIdentity = await stat(sourceRuntime)
  const { version, appVersion, runtimeManifest } = await desktopRuntimeVersion(sourceRuntime)

  const target = defaultHelper(platform, arch, process.env.AGH_CU_BUILD)
  if (target) return bundleWithHelper(target, version)

  const nodeBin = await realpath(process.execPath)
  const nodeInstallRoot = windows ? dirname(nodeBin) : dirname(dirname(nodeBin))
  const nodeLicense = join(nodeInstallRoot, 'LICENSE')
  if (!existsSync(nodeLicense)) {
    throw new Error(
      `Missing ${nodeLicense}. Use the official Node.js ${process.version} distribution to package the app.`,
    )
  }

  const outputRoot = join(desktopRoot, 'dist', 'bundles')
  const output = await beginRuntimeDirectory(outputRoot)
  try {
    const work = await mkdtemp(join(dirname(outputRoot), '.desktop-package-'))
    try {
      const app = join(work, 'app')
      const runtime = join(work, 'runtime')
      const node = join(work, 'node')
      const nodeExecutable = join(node, nodeFilename)
      const license = join(work, 'LICENSE')
      const notice = join(work, 'NOTICE')
      const packagedManifest = `${JSON.stringify({ name, productName, version, type, main })}\n`

      await cp(join(desktopRoot, 'src'), join(app, 'src'), { recursive: true })
      const preload = await buildComputerPreload()
      await mkdir(join(app, 'dist'))
      await copyFile(preload, join(app, 'dist/titlebar.cjs'))
      await writeFile(join(app, 'package.json'), packagedManifest)
      await cp(sourceRuntime, runtime, { recursive: true })
      const copiedIdentity = await stat(sourceRuntime)
      if (sourceIdentity.dev !== copiedIdentity.dev || sourceIdentity.ino !== copiedIdentity.ino) {
        throw new Error('The CLI runtime changed during packaging. Retry after its build finishes.')
      }
      assert.deepEqual((await desktopRuntimeVersion(runtime)).runtimeManifest, runtimeManifest)
      await mkdir(node)
      await copyFile(nodeBin, nodeExecutable)
      if (!windows) await chmod(nodeExecutable, 0o755)
      await copyFile(nodeLicense, join(node, 'LICENSE'))
      await copyFile(join(repositoryRoot, 'LICENSE'), license)
      await copyFile(join(repositoryRoot, 'NOTICE'), notice)

      const icon = join(work, windows ? 'Agnes.ico' : 'Agnes.icns')
      if (windows) {
        const png = await readFile(join(runtime, 'web', 'favicon.png'))
        await writeFile(icon, pngToIco(png))
      } else if (runtimeManifest.macCua) {
        // The helper has already been verified against the build pin.
        const { execFileSync } = await import('node:child_process')
        const archive = join(
          runtime,
          'bundled-plugins/computer-use/native/agh-cu',
          platform + '-' + arch,
          'helper.zip',
        )
        await writeFile(
          icon,
          execFileSync('/usr/bin/unzip', [
            '-p',
            archive,
            'AGH Computer Use.app/Contents/Resources/Control.icns',
          ]),
        )
      }
      const [packagedApp] = await packager({
        ...(windows || runtimeManifest.macCua ? { icon } : {}),
        name: productName,
        appBundleId: desktopId,
        appVersion,
        dir: app,
        out: output.staging,
        tmpdir: work,
        platform,
        arch,
        electronVersion: manifest.devDependencies.electron,
        download: { checksums },
        asar: true,
        // Packager writes its numeric executable version into the staged manifest first.
        beforeAsar: [({ buildPath }) => writeFile(join(buildPath, 'package.json'), packagedManifest)],
        prune: false,
        extraResource: [runtime, node, license, notice],
        usageDescription: { Microphone: 'Agnes Harness uses the microphone when you dictate a message.' },
        win32metadata: { CompanyName: 'AgnesAI Labs' },
      })
      if (!packagedApp) throw new Error(`Electron Packager produced no application for ${platform}-${arch}.`)
      if (runtimeManifest.macCua) signDesktop(join(packagedApp, `${productName}.app`), work, runtimeManifest)
      await output.commit()
      process.stdout.write(`Packaged Agnes Harness at ${join(outputRoot, basename(packagedApp))}\n`)
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  } finally {
    await output.dispose()
  }
}

await packageDesktop()
