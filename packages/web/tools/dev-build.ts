import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { BuildResult } from 'esbuild'
import { buildPresentations, type PresentationBuild } from '../../../tools/presentation-build.mjs'
import { webStyleInputs } from '../../../tools/web-style-source.mjs'
import { consumeVendorCss } from '../../../tools/web-vendor-css.mjs'
import {
  copyWebPublic,
  publicFiles,
  styleManifest,
  tokenStyleFiles,
  webBuildGroups,
  webOutput,
  webRoot,
  webStyleFiles,
  writeWebNotices,
  writeWebStyle,
  writeWebTokens,
} from './build.js'

export type Changes = Set<string> | null // null means a full rebuild.
type Bundle = keyof ReturnType<typeof webBuildGroups>
type Group = Bundle | 'public' | 'style' | 'tokens' | 'presentations'
type BundleState = {
  result: BuildResult
  files: string[]
  css: Map<string, Buffer>
}
export type DevBuild = {
  bundles: Map<Bundle, BundleState>
  coreCss: string
  inputs: Map<string, Set<Group>>
  presentations: PresentationBuild[]
  styleInputs: string[]
  notices: string[]
}

export type DevBuildScratch = {
  cleanup: Set<string>
  recovery: Set<string>
}

const repository = resolve(webRoot, '../..')
const publicPaths = publicFiles.map((path) => join(webRoot, 'public', path))
const indexHtml = join(webRoot, 'public', 'index.html')
const publicOutputs = [...publicFiles, 'antd.css']
const superagentNotice = join(repository, 'packages/superagent/NOTICE')

function collectInputs(
  bundles: DevBuild['bundles'],
  presentations: PresentationBuild[],
  styleInputs: string[],
): DevBuild['inputs'] {
  const inputs: DevBuild['inputs'] = new Map()
  const add = (group: Group, files: Iterable<string>) => {
    for (const path of files) {
      const absolute = resolve(webRoot, path)
      const groups = inputs.get(absolute) ?? new Set<Group>()
      groups.add(group)
      inputs.set(absolute, groups)
    }
  }
  for (const [group, { result }] of bundles) add(group, Object.keys(result.metafile?.inputs ?? {}))
  add('public', publicPaths)
  add('style', [...styleInputs, ...webStyleFiles])
  add('tokens', tokenStyleFiles)
  add('app', [indexHtml]) // clientPlatformExternals reads the import map during plugin setup.
  add('presentations', [
    indexHtml,
    superagentNotice,
    ...presentations.flatMap(({ inputs }) => inputs.map((path) => join(repository, path))),
  ])
  return inputs
}

function affectedGroups(previous: DevBuild | undefined, changes: Changes): Set<Group> | undefined {
  if (!previous || changes === null) return
  const groups = new Set<Group>()
  for (const path of changes) {
    const owners = previous.inputs.get(path)
    if (!owners) return
    for (const owner of owners) groups.add(owner)
  }
  return groups
}

async function bundleState(result: BuildResult, stage: string): Promise<BundleState> {
  const css = new Map<string, Buffer>()
  const files: string[] = []
  for (const output of Object.keys(result.metafile?.outputs ?? {})) {
    const path = relative(stage, resolve(webRoot, output))
    if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      throw new Error(`Web dev output escaped staging: ${output}`)
    }
    if (dirname(path) === 'vendor') {
      if (path.endsWith('.css')) {
        css.set(basename(path), await readFile(join(stage, path)))
        continue
      }
      if (path.endsWith('.css.map')) continue
    }
    files.push(path)
  }
  return { result, files, css }
}

function thirdPartyInputs(result: BuildResult | undefined): string[] {
  return Object.keys(result?.metafile?.inputs ?? {}).filter((input) =>
    input.split(/[\\/]/).includes('node_modules'),
  )
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

class WebDevRecoveryFailure extends AggregateError {
  constructor(backup: string, publication: unknown, restoration: Error[]) {
    super([publication, ...restoration], `Web dev publication and recovery failed. Backup kept at ${backup}`)
  }
}

function publishCold(stage: string, backup: string) {
  let backedUp = false
  try {
    renameSync(webOutput, backup)
    backedUp = true
  } catch (error) {
    if (!missing(error)) throw error
  }
  try {
    renameSync(stage, webOutput)
  } catch (error) {
    if (backedUp) {
      try {
        renameSync(backup, webOutput)
      } catch (cause) {
        throw new WebDevRecoveryFailure(backup, error, [
          new Error(`Could not restore Web dev output at ${webOutput}`, { cause }),
        ])
      }
    }
    throw error
  }
}

function backupAsset(source: string, target: string) {
  try {
    linkSync(source, target)
  } catch (error) {
    // Some mounted workspaces permit regular files but cannot create hard links.
    const code = (error as NodeJS.ErrnoException).code
    if (!code || !['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV', 'EMLINK'].includes(code)) throw error
    if (!lstatSync(source).isFile()) throw error
    copyFileSync(source, target, constants.COPYFILE_EXCL)
  }
}

function publishChanges(stage: string, backup: string, writes: Set<string>, stale: string[]) {
  const replaced = new Set<string>()
  const paths = [...writes, ...stale]
  // Stage backups before touching served files. They share a filesystem with the destination.
  for (const path of paths) {
    const destination = join(webOutput, path)
    mkdirSync(dirname(destination), { recursive: true })
    mkdirSync(dirname(join(backup, path)), { recursive: true })
    try {
      backupAsset(destination, join(backup, path))
      replaced.add(path)
    } catch (error) {
      if (!missing(error) || lstatSync(destination, { throwIfNoEntry: false })) throw error
    }
  }

  const applied: string[] = []
  try {
    // Make new hashed chunks available before switching existing entry points to them.
    const ordered = [...writes].sort(
      (left, right) => Number(replaced.has(left)) - Number(replaced.has(right)),
    )
    for (const path of ordered) {
      renameSync(join(stage, path), join(webOutput, path))
      applied.push(path)
    }
    for (const path of stale) {
      if (!replaced.has(path)) continue
      unlinkSync(join(webOutput, path))
      applied.push(path)
    }
  } catch (error) {
    const restoration: Error[] = []
    for (const path of applied.reverse()) {
      const destination = join(webOutput, path)
      try {
        if (replaced.has(path)) renameSync(join(backup, path), destination)
        else unlinkSync(destination)
      } catch (cause) {
        if (replaced.has(path) || !missing(cause)) {
          restoration.push(new Error(`Could not restore Web dev asset at ${destination}`, { cause }))
        }
      }
    }
    if (restoration.length) throw new WebDevRecoveryFailure(backup, error, restoration)
    throw error
  }
}

export async function cleanDevBuildScratch(scratch: DevBuildScratch): Promise<AggregateError | undefined> {
  const failures: Error[] = []
  for (const path of scratch.cleanup) {
    try {
      await rm(path, { recursive: true, force: true })
      scratch.cleanup.delete(path)
    } catch (cause) {
      failures.push(new Error(`Could not remove Web dev scratch at ${path}`, { cause }))
    }
  }
  if (failures.length) return new AggregateError(failures, 'Web dev scratch cleanup failed')
}

export async function rebuildWebDev(
  previous: DevBuild | undefined,
  changes: Changes,
  isClosed: () => boolean,
  scratch: DevBuildScratch,
): Promise<DevBuild | undefined> {
  // Retry disposable paths before allocating new ones, so a persistent cleanup failure cannot accumulate them.
  if (scratch.cleanup.size) {
    const cleanupFailure = await cleanDevBuildScratch(scratch)
    if (cleanupFailure) throw cleanupFailure
  }
  const replaceOutput = !previous || scratch.recovery.size > 0
  const groups = replaceOutput ? undefined : affectedGroups(previous, changes)
  const needs = (group: Group) => !groups || groups.has(group)
  // Reject an invalid cached presentation before creating or writing any frontend output at startup.
  let presentations = previous ? previous.presentations : await buildPresentations()
  if (isClosed()) return
  // Keep the staging root at the same depth as the served root for relative esbuild source maps.
  await mkdir(dirname(webOutput), { recursive: true })
  const stage = await mkdtemp(join(dirname(webOutput), '.web-dev-'))
  const backup = `${stage}-previous`
  let published = false
  try {
    const bundles = new Map(previous?.bundles)
    const writes = new Set<string>()
    const removed = new Set<string>()
    const builds = webBuildGroups(stage, true)
    let vendorChanged = false
    let bundleChanged = false
    let noticesChanged = !groups
    for (const group of Object.keys(builds) as Bundle[]) {
      if (!needs(group)) continue
      if (isClosed()) return
      const old = bundles.get(group)
      const next = await bundleState(await builds[group](), stage)
      for (const file of old?.files ?? []) removed.add(file)
      for (const file of next.files) writes.add(file)
      bundles.set(group, next)
      vendorChanged ||= !!(old?.css.size || next.css.size)
      bundleChanged = true
      if (!noticesChanged) {
        const priorInputs = new Set(thirdPartyInputs(old?.result))
        const nextInputs = thirdPartyInputs(next.result)
        noticesChanged =
          priorInputs.size !== nextInputs.length || nextInputs.some((input) => !priorInputs.has(input))
      }
    }

    let coreCss = previous?.coreCss ?? ''
    if (!previous || vendorChanged) {
      const vendor = join(stage, 'vendor')
      await mkdir(vendor, { recursive: true })
      // The composer consumes the files. Restore companions from every active group in staging
      // before invoking it, including CSS emitted by dynamically imported vendor modules.
      for (const { css } of bundles.values()) {
        for (const [name, bytes] of css) await writeFile(join(vendor, name), bytes)
      }
      coreCss = await consumeVendorCss(vendor)
    }
    if (needs('public')) {
      await copyWebPublic(stage)
      for (const file of publicOutputs) writes.add(file)
    }
    if (needs('tokens')) {
      await writeWebTokens(stage)
      writes.add('tokens.css')
    }
    let styleInputs = previous?.styleInputs ?? []
    if (needs('style') || coreCss !== previous?.coreCss) {
      styleInputs = webStyleInputs(styleManifest)
      await writeWebStyle(stage, coreCss)
      writes.add('style.css')
    }
    let notices = previous?.notices ?? []
    if (noticesChanged) {
      await writeWebNotices(
        stage,
        [...bundles.values()].map(({ result }) => result),
      )
      for (const file of notices) removed.add(file)
      notices = (await readdir(join(stage, 'THIRD-PARTY-NOTICES'))).map((file) =>
        join('THIRD-PARTY-NOTICES', file),
      )
      for (const file of notices) writes.add(file)
    }
    if (isClosed()) return
    // A successful frontend compile cannot substitute for independently checking changed presentations.
    if (previous && needs('presentations')) presentations = await buildPresentations()
    const inputs =
      bundleChanged || needs('style') || needs('presentations')
        ? collectInputs(bundles, presentations, styleInputs)
        : previous?.inputs
    if (isClosed() || !inputs) return
    try {
      if (replaceOutput) publishCold(stage, backup)
      else {
        // A path can be shared by two groups with identical output. Keep it while either still owns it.
        for (const { files } of bundles.values()) for (const file of files) removed.delete(file)
        for (const file of writes) removed.delete(file)
        publishChanges(stage, backup, writes, [...removed])
      }
    } catch (cause) {
      if (cause instanceof WebDevRecoveryFailure) {
        scratch.recovery.add(backup)
        throw cause
      }
      throw new Error('Web dev publication failed', { cause })
    }
    published = true
    for (const path of scratch.recovery) scratch.cleanup.add(path)
    scratch.recovery.clear()
    return { bundles, inputs, coreCss, presentations, styleInputs, notices }
  } finally {
    scratch.cleanup.add(stage)
    if (!scratch.recovery.has(backup)) scratch.cleanup.add(backup)
    const cleanupFailure = await cleanDevBuildScratch(scratch)
    if (cleanupFailure) {
      console.error(
        published
          ? '[web-dev] frontend published; scratch cleanup failed'
          : '[web-dev] scratch cleanup failed',
        cleanupFailure,
      )
    }
  }
}
