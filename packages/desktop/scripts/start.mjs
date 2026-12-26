import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildComputerPreload } from '../../web/tools/build-computer-preload.ts'

const require = createRequire(import.meta.url)
const appPath = fileURLToPath(new URL('../', import.meta.url))
const userData =
  process.env.AGH_DESKTOP_USER_DATA ??
  fileURLToPath(new URL('../../../.agnes-scratch/desktop-user-data', import.meta.url))
const cli = require.resolve('electron/cli.js')
await buildComputerPreload()
// An Electron-hosted terminal can inherit Node mode. Only the GUI child needs it cleared.
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'ELECTRON_RUN_AS_NODE'),
)
const child = spawn(process.execPath, [cli, appPath], {
  env: { ...inherited, AGH_DESKTOP_NODE: process.execPath, AGH_DESKTOP_USER_DATA: userData },
  stdio: 'inherit',
})
child.once('error', (error) => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)
})
