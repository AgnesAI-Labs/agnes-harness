import { existsSync } from 'node:fs'
import { chmod, cp, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packager } from '@electron/packager'
import { beginRuntimeDirectory } from '../../base/tools/runtime-directory.ts'
import { assertRuntime, root as repositoryRoot } from '../../../tools/toolchain/check.mjs'

const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const cliRuntime = fileURLToPath(new URL('../../cli/dist/local/', import.meta.url))
const { arch, platform } = process // guards-allow-platform: build the native bundle for the current host.
const windows = platform === 'win32'
const nodeFilename = windows ? 'node.exe' : 'node'

async function packageDesktop() {
  assertRuntime({ version: process.version, execPath: process.execPath })
  const manifest = JSON.parse(await readFile(join(desktopRoot, 'package.json'), 'utf8'))
  const { name, productName, version, type, main } = manifest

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
    throw new Error(`Missing CLI runtime file ${missing}. Run the local CLI build on this platform first.`)
  }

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

      await cp(join(desktopRoot, 'src'), join(app, 'src'), { recursive: true })
      await writeFile(join(app, 'package.json'), `${JSON.stringify({ name, productName, version, type, main })}\n`)
      await cp(cliRuntime, runtime, { recursive: true })
      await mkdir(node)
      await copyFile(nodeBin, nodeExecutable)
      if (!windows) await chmod(nodeExecutable, 0o755)
      await copyFile(nodeLicense, join(node, 'LICENSE'))
      await copyFile(join(repositoryRoot, 'LICENSE'), license)
      await copyFile(join(repositoryRoot, 'NOTICE'), notice)

      const [packagedApp] = await packager({
        name: productName,
        appBundleId: 'com.agnesai.harness.desktop',
        appVersion: version,
        dir: app,
        out: output.staging,
        tmpdir: work,
        platform,
        arch,
        electronVersion: manifest.devDependencies.electron,
        asar: true,
        prune: false,
        extraResource: [runtime, node, license, notice],
        usageDescription: { Microphone: 'Agnes Harness uses the microphone when you dictate a message.' },
      })
      if (!packagedApp) throw new Error(`Electron Packager produced no application for ${platform}-${arch}.`)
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
