#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type RunAgnesdArgs, runAgnesd } from '@agnes/daemon'
import { homeVersionMessage } from '@agnes/host'
import { trimNativeHeap } from '@agnes/system-node'
import { publishStartupDiagnostic } from '../src/boot/startup-diagnostic.js'
import { startupFailure } from '../src/commands/first-run-locales.js'
import { runtimeBuildInfo } from '../src/runtime-update/build-info.js'
import { createVersionQuery } from '../src/runtime-update/version-query.js'

type LocalWeb = { addr: string; origin: string }

function next(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (!value) throw new Error(`${flag} needs a value`)
  return value
}

/** Minimal production wrapper grammar. The daemon owns the actual profile/config parser. */
export function parseDaemonEntryArgs(argv: readonly string[]): {
  args: RunAgnesdArgs
  localWeb?: LocalWeb
  desktopMcpBoot?: true
} {
  const args: RunAgnesdArgs = { profile: 'local-dev' }
  let localWeb: LocalWeb | undefined
  let desktopMcpBoot: true | undefined
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]
    if (!value || value === 'start') continue
    if (value === '--profile') {
      args.profile = next(argv, index++, value)
    } else if (value === '--workspace') {
      args.workspace = next(argv, index++, value)
    } else if (value === '--socket') {
      args.socket = next(argv, index++, value)
    } else if (value === '--ws') {
      args.ws = next(argv, index++, value)
    } else if (value === '--data-dir') {
      args.dataDir = next(argv, index++, value)
    } else if (value === '--local-web-origin' || value === '--web-origin') {
      localWeb = { addr: localWeb?.addr ?? '127.0.0.1:0', origin: next(argv, index++, value) }
    } else if (value === '--local-web-addr' || value === '--web-addr') {
      localWeb = { addr: next(argv, index++, value), origin: localWeb?.origin ?? '' }
    } else if (value === '--desktop-mcp-boot') {
      desktopMcpBoot = true
    } else if (value === '--home') {
      args.home = next(argv, index++, value)
    } else {
      throw new Error(`unknown flag ${value}`)
    }
  }
  if (localWeb?.origin === '') throw new Error('--local-web-origin is required with --local-web-addr')
  return { args, ...(localWeb ? { localWeb } : {}), ...(desktopMcpBoot ? { desktopMcpBoot } : {}) }
}

export async function runDaemonEntry(
  argv: readonly string[] = process.argv.slice(2),
  options: { detachCwd?: boolean } = {},
): Promise<void> {
  const parsed = parseDaemonEntryArgs(argv)
  if (options.detachCwd) {
    parsed.args.workspace = resolve(parsed.args.workspace ?? process.cwd())
    if (parsed.args.home) parsed.args.home = resolve(parsed.args.home)
    if (parsed.args.socket && !parsed.args.socket.startsWith('\\\\.\\pipe\\'))
      parsed.args.socket = resolve(parsed.args.socket)
    try {
      process.chdir(resolve(tmpdir()))
    } catch {
      // Keep running if the temporary directory cannot be entered.
    }
  }
  if (parsed.args.home !== undefined) process.env.AGH_HOME = parsed.args.home
  try {
    const packagedWorker = join(dirname(fileURLToPath(import.meta.url)), 'worker.mjs')
    const sourceWorker = join(dirname(fileURLToPath(import.meta.url)), 'worker-entry.ts')
    const workerEntry = existsSync(packagedWorker)
      ? packagedWorker
      : existsSync(sourceWorker)
        ? sourceWorker
        : (() => {
            throw new Error('Agnes local worker entry is unavailable; rebuild the production distribution')
          })()
    const tsxImport = workerEntry.endsWith('.ts')
      ? (() => {
          try {
            return pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
          } catch {
            return 'tsx'
          }
        })()
      : undefined
    await runAgnesd(parsed.args, {
      runtimeVersion: createVersionQuery(runtimeBuildInfo()),
      workerEntry,
      ...(tsxImport ? { workerExecArgv: ['--import', tsxImport] } : {}),
      ...(parsed.localWeb ? { localWeb: parsed.localWeb } : {}),
      ...(parsed.desktopMcpBoot ? { desktopMcpBoot: true } : {}),
    })
    // The daemon is listening; give back what start-up freed (profile, catalogue, listeners).
    void trimNativeHeap()
  } catch (error) {
    if (!homeVersionMessage(error, process.env.AGNES_LOCALE))
      publishStartupDiagnostic(error, process.env.AGH_HOME)
    const message = startupFailure(error, process.env)
    if (message) throw new Error(message, { cause: error })
    throw error
  }
}

function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return pathToFileURL(entry).href === moduleUrl
  }
}

if (isMainModule(import.meta.url))
  void runDaemonEntry(process.argv.slice(2), { detachCwd: true }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
