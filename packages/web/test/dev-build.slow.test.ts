import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { inspect } from 'node:util'
import type { BuildOptions } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { startWebDevBuild } from '../tools/dev.js'

type WatchListener = (event: 'change' | 'rename', name: string | null) => void

const fixture = vi.hoisted(() => ({
  web: '',
  controlled: false,
  subscriptions: new Map<string, { recursive: boolean; receive: WatchListener }>(),
  trace: [] as string[],
  beforeBuild: undefined as (() => Promise<void>) | undefined,
  noHardLinks: false,
  beforeRename: undefined as ((from: string, to: string) => void) | undefined,
  beforeRemove: undefined as ((path: string) => void) | undefined,
}))

vi.mock('node:url', async (load) => {
  const actual = await load<typeof import('node:url')>()
  return {
    ...actual,
    fileURLToPath(url: string | URL) {
      const path = actual.fileURLToPath(url)
      const tool = /[/\\]packages[/\\]web[/\\]tools[/\\](build|dev)\.ts$/.exec(path)?.[1]
      return tool && fixture.web ? join(fixture.web, 'tools', `${tool}.ts`) : path
    },
  }
})

vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>()
  return {
    ...actual,
    watch(path: string, options: { recursive: boolean }, listener: WatchListener) {
      const root = relative(dirname(dirname(fixture.web)), path) || '.'
      fixture.trace.push(`watch ${root}${options.recursive ? ' (recursive)' : ''}`)
      const receive: WatchListener = (event, name) => {
        fixture.trace.push(`${event} ${root} ${name ?? '(no filename)'}`)
        listener(event, name)
      }
      if (!fixture.controlled) return actual.watch(path, options, receive)
      const subscription = { recursive: options.recursive, receive }
      fixture.subscriptions.set(path, subscription)
      return Object.assign(new EventEmitter(), {
        close() {
          if (fixture.subscriptions.get(path) === subscription) fixture.subscriptions.delete(path)
        },
      })
    },
    linkSync(...args: Parameters<typeof actual.linkSync>) {
      if (fixture.noHardLinks && String(args[0]).startsWith(fixture.web + sep))
        throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' })
      actual.linkSync(...args)
    },
    renameSync(...args: Parameters<typeof actual.renameSync>) {
      fixture.beforeRename?.(String(args[0]), String(args[1]))
      actual.renameSync(...args)
    },
  }
})

vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async mkdtemp(prefix: string) {
      if (dirname(prefix) === join(fixture.web, 'dist')) fixture.trace.push('stage build')
      return actual.mkdtemp(prefix)
    },
    async rm(...args: Parameters<typeof actual.rm>) {
      fixture.beforeRemove?.(String(args[0]))
      await actual.rm(...args)
    },
  }
})

vi.mock('esbuild', async (load) => {
  const actual = await load<typeof import('esbuild')>()
  return {
    ...actual,
    async build(options: BuildOptions) {
      if (options.absWorkingDir !== fixture.web) throw new Error('Fixture attempted to build outside scratch')
      await fixture.beforeBuild?.()
      const entries = options.entryPoints as Record<string, string>
      return actual.build({
        ...options,
        alias: {},
        plugins: [],
        logLevel: 'silent',
        entryPoints: Object.fromEntries(
          Object.keys(entries).map((name) => [name, join(fixture.web, 'src', `${name}.ts`)]),
        ),
      })
    },
  }
})

vi.mock('../../../tools/presentation-build.mjs', () => ({
  presentationEntries: { example: 'packages/web/src/presentation.ts' },
  async buildPresentations() {
    const input = 'packages/web/src/presentation.ts'
    const source = await readFile(join(fixture.web, 'src/presentation.ts'), 'utf8')
    if (source === 'invalid') throw Error('Invalid presentation fixture')
    return [{ entry: input, inputs: [input] }]
  },
}))

vi.mock('../../../tools/pdf-preview-build.mjs', () => ({
  async buildPdfPreview(out: string) {
    const file = join(out, 'vendor/pdf-preview.js')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 'pdf')
    return { metafile: { inputs: { 'tools/pdf-preview-entry.js': {} }, outputs: { [file]: {} } } }
  },
  async copyPdfPreviewNotice() {},
}))

vi.mock('../../../tools/mermaid-preview-build.mjs', () => ({
  async buildMermaidPreview(out: string) {
    const file = join(out, 'vendor/mermaid-preview.js')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 'mermaid')
    return { metafile: { inputs: { 'tools/mermaid-preview-entry.js': {} }, outputs: { [file]: {} } } }
  },
}))

vi.mock('../../../tools/third-party-notices.mjs', () => ({
  async collectThirdPartyNotices(_root: string, out: string, builds: { metafile: { inputs: object } }[]) {
    const path = join(out, 'THIRD-PARTY-NOTICES/index.json')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(builds.flatMap(({ metafile }) => Object.keys(metafile.inputs))))
  },
}))

let directory: string
let dev: Awaited<ReturnType<typeof startWebDevBuild>> | undefined
const rebuilt = vi.fn()
const output = (file: string) => join(fixture.web, 'dist/web', file)
const source = (file: string) => join(fixture.web, file)
const publicSvgs = [
  'schedules-empty.svg',
  'settings-add.svg',
  'settings-chevron.svg',
  'settings-close.svg',
  'welcome-brand-mark.svg',
]
const svg = (title: string) => `<svg xmlns="http://www.w3.org/2000/svg"><title>${title}</title></svg>`

async function write(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
  notify(path, 'rename')
}

async function edit(path: string, contents: string) {
  await writeFile(path, contents)
  notify(path, 'change')
}

function notify(path: string, event: 'change' | 'rename') {
  for (const [root, { recursive, receive }] of fixture.subscriptions) {
    const name = relative(root, path)
    if (!name || isAbsolute(name) || name === '..' || name.startsWith(`..${sep}`)) continue
    if (recursive || !name.includes(sep)) receive(event, name)
  }
}

async function until(assertion: () => void) {
  try {
    await vi.waitFor(assertion, { timeout: 5_000 })
  } catch (error) {
    throw new Error(
      `Web dev fixture did not reach the expected state\n${inspect({
        watchAndBuild: fixture.trace,
        errors: vi.mocked(console.error).mock.calls,
      })}`,
      { cause: error },
    )
  }
}

/**
 * Waits out rebuilds that a late notification for the last edit can still start (Windows may report
 * one save more than once), so the next step's baseline belongs to that edit alone.
 */
async function quiet() {
  let builds: number
  do {
    builds = rebuilt.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 500))
  } while (rebuilt.mock.calls.length !== builds)
  rebuilt.mockClear()
}

async function fixtureBuild(scratch: string) {
  const root = join(await realpath(scratch), 'packages/web')
  const build = await import('../tools/build.js')
  if (build.webRoot !== root || build.webOutput !== join(root, 'dist/web')) {
    throw new Error('Web dev fixture root or output escapes scratch')
  }
  expect(await realpath(build.webRoot)).toBe(root)
  await mkdir(join(root, 'dist'), { recursive: true })
  expect(await realpath(join(root, 'dist'))).toBe(join(root, 'dist'))
  const entry = await lstat(build.webOutput).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (entry) {
    expect(entry.isDirectory()).toBe(true)
    expect(await realpath(build.webOutput)).toBe(build.webOutput)
  }
  return build
}

async function startFixture(scratch: string) {
  await fixtureBuild(scratch)
  const tool = await import('../tools/dev.js')
  return tool.startWebDevBuild({ onRebuilt: rebuilt })
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'agh-web-dev-')))
  fixture.web = join(directory, 'packages/web')
  const ui = join(directory, 'packages/web-ui')
  const entries = [
    'app',
    'admin',
    'resources',
    'admin-standalone',
    'resources-standalone',
    'react',
    'react-jsx-runtime',
    'react-dom',
    'react-dom-client',
    'antd',
    'antd-en-us',
    'antd-zh-cn',
    'conversation',
    'x',
    'cordis',
    'web-client',
    'web-ui',
    'protocol',
    'workspace-change-summary',
    'sdk-browser',
    'workspace-read-scope',
    'web-units-shell',
    'web-locale-catalog',
    'goal-renderers',
    'interaction-renderer',
    'channel-draft-state',
    'presentation-renderers',
    'recharts',
    'chunk-diagnostics',
    'theme',
    'presentation',
  ]
  await Promise.all([
    ...entries.map((name) => write(source(`src/${name}.ts`), `console.log('${name}')`)),
    ...['index.html', 'admin.html', 'resources.html', 'brand-mark.png', 'favicon.png', 'skypilot.png'].map(
      (name) => write(source(`public/${name}`), name),
    ),
    ...publicSvgs.map((name) => write(source(`public/${name}`), svg(name))),
    ...[
      'tokens',
      'components',
      'runtime-version',
      'native',
      'image-viewer',
      'doctor-groups',
      'mcp-tool-catalog',
      'refinement',
      'conversation/messages',
      'conversation/markdown',
      'intelligent-ui/styles',
    ].map((name) => write(join(ui, `src/${name}.css`), '/* fixture */')),
    write(source('tools/pdf-preview-entry.js'), ''),
    write(source('tools/mermaid-preview-entry.js'), ''),
    write(source('../superagent/NOTICE'), 'fixture notice'),
    write(source('src/fixture-vendor.css'), '.fixture-vendor { color: red }'),
    write(source('public/style.css'), '@import "./styles/fixture.css";\n'),
    write(source('public/styles/fixture.css'), '.fixture-public { color: blue }\n'),
  ])
  await write(source('src/conversation.ts'), 'import "./fixture-vendor.css"; console.log("conversation")')
  await symlink(join(import.meta.dirname, '../../web-ui/node_modules'), join(ui, 'node_modules'), 'junction')
  rebuilt.mockClear()
  fixture.trace.length = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.resetModules()
})

afterEach(async () => {
  await dev?.close()
  dev = undefined
  fixture.beforeBuild = undefined
  fixture.beforeRename = undefined
  fixture.noHardLinks = false
  fixture.beforeRemove = undefined
  fixture.subscriptions.clear()
  fixture.controlled = false
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

it('publishes the public SVGs and SkyPilot PNG in a full Web build', async () => {
  const { buildWeb } = await fixtureBuild(directory)
  await buildWeb()
  for (const name of publicSvgs) {
    await expect(readFile(output(name), 'utf8')).resolves.toBe(svg(name))
  }
  await expect(readFile(output('skypilot.png'))).resolves.toEqual(
    await readFile(source('public/skypilot.png')),
  )
})

describe('native file notifications', () => {
  beforeEach(async () => {
    dev = await startFixture(directory)
  })

  it('publishes each public SVG edit before notifying the page to reload', async () => {
    const app = await stat(output('app.js'))
    const vendor = await stat(output('vendor/workspace-change-summary.js'))
    for (const [index, name] of publicSvgs.entries()) {
      expect(await readFile(output(name), 'utf8')).toBe(svg(name))
      const edited = svg(`edited ${name}`)
      dev?.setOnRebuilt(() => rebuilt(readFileSync(output(name), 'utf8')))
      await writeFile(source(`public/${name}`), edited)
      await until(() => expect(rebuilt).toHaveBeenNthCalledWith(index + 1, edited))
    }
    expect((await stat(output('app.js'))).mtimeMs).toBe(app.mtimeMs)
    expect((await stat(output('vendor/workspace-change-summary.js'))).mtimeMs).toBe(vendor.mtimeMs)
  })

  it('publishes application and style changes without rewriting unaffected bundles', async () => {
    const summary = output('vendor/workspace-change-summary.js')
    expect(await readFile(summary, 'utf8')).toContain('workspace-change-summary')
    const vendor = await stat(output('vendor/conversation.js'))
    await writeFile(source('src/app.ts'), 'console.log("changed-app")')
    await until(() => expect(rebuilt).toHaveBeenCalled())
    expect(await readFile(output('app.js'), 'utf8')).toContain('changed-app')
    await quiet()
    expect((await stat(output('vendor/conversation.js'))).mtimeMs).toBe(vendor.mtimeMs)

    const app = await stat(output('app.js'))
    await writeFile(source('public/styles/fixture.css'), '.changed-public { color: red }\n')
    await until(() => expect(rebuilt).toHaveBeenCalled())
    await quiet()
    expect((await stat(output('app.js'))).mtimeMs).toBe(app.mtimeMs)
    const css = await readFile(output('style.css'), 'utf8')
    expect(css).toContain('.changed-public')
    expect(css).toContain('.fixture-vendor')
    expect(await readdir(output('vendor'))).not.toContain('conversation.css')
    expect(await readFile(output('vendor/workspace-read-scope.js'), 'utf8')).toContain('workspace-read-scope')

    await writeFile(source('src/workspace-change-summary.ts'), 'console.log("rebuilt-summary")')
    await until(() => expect(rebuilt).toHaveBeenCalled())
    await quiet()
    expect(await readFile(summary, 'utf8')).toContain('rebuilt-summary')
    expect((await stat(output('app.js'))).mtimeMs).toBe(app.mtimeMs)
  })

  it('keeps the last page after a late build failure and retries the application edit', async () => {
    const app = await readFile(output('app.js'), 'utf8')
    await Promise.all([
      writeFile(source('src/app.ts'), 'console.log("retry-app")'),
      writeFile(source('public/style.css'), 'invalid manifest\n'),
    ])
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('rebuild failed'),
        expect.any(Error),
      ),
    )
    expect(await readFile(output('app.js'), 'utf8')).toBe(app)
    expect(rebuilt).not.toHaveBeenCalled()

    await writeFile(source('public/style.css'), '@import "./styles/fixture.css";\n')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    expect(await readFile(output('app.js'), 'utf8')).toContain('retry-app')
  })
})

describe('controlled file notifications', () => {
  beforeEach(async () => {
    fixture.controlled = true
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    dev = await startFixture(directory)
  })

  it('publishes edits made before the watcher delivers its first notifications', async () => {
    const shared = source('src/startup-input.ts')
    // Use raw writes to model a native watcher that misses the entire first batch.
    await Promise.all([
      writeFile(shared, 'export const value = "startup-edit"'),
      writeFile(source('src/app.ts'), 'import { value } from "./startup-input.js"; console.log(value)'),
      writeFile(
        source('src/conversation.ts'),
        'import { value } from "./startup-input.js"; import "./fixture-vendor.css"; console.log(value)',
      ),
    ])
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    expect(await readFile(output('app.js'), 'utf8')).toContain('startup-edit')
    expect(await readFile(output('vendor/conversation.js'), 'utf8')).toContain('startup-edit')
  })

  it.each([true, false])(
    'restores replaced assets after a failed publish (hard links: %s)',
    async (links) => {
      fixture.noHardLinks = !links
      const oldApp = await readFile(output('app.js'), 'utf8')
      const oldStyle = await readFile(output('style.css'), 'utf8')
      fixture.beforeRename = (_from, to) => {
        if (to !== output('style.css')) return
        fixture.beforeRename = undefined
        throw new Error('Fixture could not replace a served asset')
      }
      await Promise.all([
        edit(source('src/app.ts'), 'console.log("publication-retry")'),
        edit(source('public/styles/fixture.css'), '.first-publication { color: red }\n'),
      ])
      await until(() =>
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining('rebuild failed'),
          expect.objectContaining({
            message: 'Web dev publication failed',
            cause: expect.objectContaining({ message: 'Fixture could not replace a served asset' }),
          }),
        ),
      )
      expect(rebuilt).not.toHaveBeenCalled()
      expect(await readFile(output('app.js'), 'utf8')).toBe(oldApp)
      expect(await readFile(output('style.css'), 'utf8')).toBe(oldStyle)

      await edit(source('public/styles/fixture.css'), '.second-publication { color: blue }\n')
      await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
      expect(await readFile(output('app.js'), 'utf8')).toContain('publication-retry')
      expect(await readFile(output('style.css'), 'utf8')).toContain('.second-publication')
    },
  )

  it('keeps the last successful directory when startup publication and restoration both fail', async () => {
    await dev?.close()
    dev = undefined
    const lastApp = await readFile(output('app.js'), 'utf8')
    const publishFailure = new Error('Fixture could not publish the staged directory')
    const restoreFailure = new Error('Fixture could not restore the previous directory')
    fixture.beforeRename = (from, to) => {
      if (to === output('')) throw from.endsWith('-previous') ? restoreFailure : publishFailure
    }
    const failure = await startFixture(directory).catch((error: unknown) => error)
    fixture.beforeRename = undefined

    const backups = await readdir(source('dist'))
    expect(backups).toEqual([expect.stringMatching(/-previous$/)])
    const [backupName] = backups
    if (backupName === undefined) throw new Error('The fixture did not retain a backup directory')
    const backup = source(join('dist', backupName))
    expect(await readFile(join(backup, 'app.js'), 'utf8')).toBe(lastApp)
    expect(failure).toMatchObject({
      message: expect.stringContaining(backup),
      errors: [publishFailure, expect.objectContaining({ cause: restoreFailure })],
    })
    await expect(lstat(output(''))).rejects.toMatchObject({ code: 'ENOENT' })

    await edit(source('src/app.ts'), 'console.log("startup-recovered")')
    dev = await startFixture(directory)
    expect(await readFile(output('app.js'), 'utf8')).toContain('startup-recovered')
  })

  it('continues rollback after a failed restoration and replaces the whole output on retry', async () => {
    const entries = ['app.js', 'admin.js']
    const originals = await Promise.all(entries.map((file) => readFile(output(file), 'utf8')))
    const publishFailure = new Error('Fixture could not replace the stylesheet')
    const restoreFailure = new Error('Fixture could not restore one entry point')
    let unrestored: string | undefined
    fixture.beforeRename = (from, to) => {
      if (to === output('style.css')) throw publishFailure
      const entry = entries.find((file) => to === output(file))
      if (entry && !unrestored && from.includes('-previous')) {
        unrestored = entry
        throw restoreFailure
      }
    }
    await Promise.all([
      edit(source('src/app.ts'), 'console.log("app-publication-retry")'),
      edit(source('src/admin.ts'), 'console.log("admin-publication-retry")'),
      edit(source('public/styles/fixture.css'), '.first-publication { color: red }\n'),
    ])
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('rebuild failed'),
        expect.any(Error),
      ),
    )
    fixture.beforeRename = undefined

    expect(rebuilt).not.toHaveBeenCalled()
    if (!unrestored) throw new Error('The fixture did not exercise an entry point restoration')
    const restoredIndex = entries.findIndex((file) => file !== unrestored)
    const restored = entries[restoredIndex]
    if (restored === undefined)
      throw new Error('The fixture did not exercise another entry point restoration')
    expect(await readFile(output(restored), 'utf8')).toBe(originals[restoredIndex])
    const backups = (await readdir(source('dist'))).filter((file) => file.endsWith('-previous'))
    expect(backups).toHaveLength(1)
    const [backupName] = backups
    if (backupName === undefined) throw new Error('The fixture did not retain a backup directory')
    const backup = source(join('dist', backupName))
    expect(await readFile(join(backup, unrestored), 'utf8')).toBe(originals[entries.indexOf(unrestored)])
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('full replacement'),
      expect.objectContaining({
        message: expect.stringContaining(backup),
        errors: [
          publishFailure,
          expect.objectContaining({ message: expect.stringContaining(unrestored), cause: restoreFailure }),
        ],
      }),
    )

    await write(output('stray.js'), 'fixture leftover from the interrupted publication')
    vi.mocked(console.error).mockClear()
    await edit(source('public/style.css'), 'invalid manifest\n')
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('full replacement'),
        expect.any(Error),
      ),
    )
    expect(rebuilt).not.toHaveBeenCalled()
    expect(await readFile(join(backup, unrestored), 'utf8')).toBe(originals[entries.indexOf(unrestored)])

    await edit(source('public/style.css'), '@import "./styles/fixture.css";\n')
    await edit(source('public/styles/fixture.css'), '.second-publication { color: blue }\n')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    for (const file of entries) {
      expect(await readFile(output(file), 'utf8')).toContain(`${file.replace('.js', '')}-publication-retry`)
    }
    expect(await readFile(output('style.css'), 'utf8')).toContain('.second-publication')
    await expect(lstat(output('stray.js'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(source('dist'))).toEqual(['web'])
  })

  it('retains dirty inputs when a build throws an aggregate of ordinary errors', async () => {
    fixture.beforeBuild = async () => {
      fixture.beforeBuild = undefined
      throw new AggregateError([new Error('ordinary failure'), null], 'Fixture aggregate build failure')
    }
    const original = await readFile(output('app.js'), 'utf8')
    await edit(source('src/app.ts'), 'console.log("aggregate-retry")')
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('rebuild failed'),
        expect.objectContaining({ message: 'Fixture aggregate build failure' }),
      ),
    )
    expect(await readFile(output('app.js'), 'utf8')).toBe(original)
    expect(rebuilt).not.toHaveBeenCalled()
    await edit(source('public/styles/fixture.css'), '.aggregate-repair { color: blue }\n')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    expect(await readFile(output('app.js'), 'utf8')).toContain('aggregate-retry')
  })

  it('commits the published dependency graph when deleting backups fails', async () => {
    await write(source('src/new-input.ts'), 'export const value = "before-cleanup"')
    fixture.beforeRemove = (path) => {
      if (dirname(path) !== source('dist') || !path.endsWith('-previous')) return
      throw new Error('Fixture could not remove the previous output')
    }
    await edit(source('src/app.ts'), 'import { value } from "./new-input.js"; console.log(value)')
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(/rebuild failed|published; scratch cleanup failed/),
        expect.any(Error),
      ),
    )
    expect(await readFile(output('app.js'), 'utf8')).toContain('before-cleanup')
    expect(rebuilt).toHaveBeenCalledTimes(1)
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('published; scratch cleanup failed'),
      expect.any(Error),
    )

    const vendor = await stat(output('vendor/conversation.js'))
    const pending = (await readdir(source('dist'))).sort()
    await edit(source('public/styles/fixture.css'), '.cleanup-retry { color: blue }\n')
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('rebuild failed'),
        expect.objectContaining({ message: 'Web dev scratch cleanup failed' }),
      ),
    )
    expect((await readdir(source('dist'))).sort()).toEqual(pending)
    expect(rebuilt).toHaveBeenCalledTimes(1)

    fixture.beforeRemove = undefined
    await edit(source('src/new-input.ts'), 'export const value = "after-cleanup"')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(2))
    expect(await readFile(output('app.js'), 'utf8')).toContain('after-cleanup')
    expect(await readFile(output('style.css'), 'utf8')).toContain('.cleanup-retry')
    expect((await stat(output('vendor/conversation.js'))).mtimeMs).toBe(vendor.mtimeMs)
    expect(await readdir(source('dist'))).toEqual(['web'])
  })

  it('conservatively handles renames and tracks newly imported inputs after a successful rebuild', async () => {
    const oldInput = source('src/fixture-vendor.css')
    await rename(oldInput, source('src/new-vendor.css'))
    notify(oldInput, 'rename')
    notify(source('src/new-vendor.css'), 'rename')
    await edit(source('src/conversation.ts'), 'import "./new-vendor.css"; console.log("conversation")')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    const app = await stat(output('app.js'))
    await edit(source('src/new-vendor.css'), '.new-vendor { color: blue }')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(2))
    expect(await readFile(output('style.css'), 'utf8')).toContain('.new-vendor')
    expect((await stat(output('app.js'))).mtimeMs).toBe(app.mtimeMs)
  })

  it('rebuilds only the styles when Windows also reports the folder of the edited stylesheet', async () => {
    const app = await stat(output('app.js'))
    await edit(source('public/styles/fixture.css'), '.changed-public { color: red }\n')
    notify(source('public/styles'), 'change')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    expect(await readFile(output('style.css'), 'utf8')).toContain('.changed-public')
    expect((await stat(output('app.js'))).mtimeMs).toBe(app.mtimeMs)
  })

  it('merges edits during a build and refreshes every owner of a shared dependency', async () => {
    const shared = source('src/fixture-shared.ts')
    await Promise.all([
      write(shared, 'export const shared = "shared-before"'),
      edit(source('src/app.ts'), 'import { shared } from "./fixture-shared.js"; console.log(shared)'),
      edit(
        source('src/conversation.ts'),
        'import { shared } from "./fixture-shared.js"; import "./fixture-vendor.css"; console.log(shared)',
      ),
    ])
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    const react = await stat(output('vendor/react.js'))
    await edit(shared, 'export const shared = "shared-after"')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(2))
    expect(await readFile(output('app.js'), 'utf8')).toContain('shared-after')
    expect(await readFile(output('vendor/conversation.js'), 'utf8')).toContain('shared-after')
    expect((await stat(output('vendor/react.js'))).mtimeMs).toBe(react.mtimeMs)

    const gate = holdNextBundle()
    try {
      await edit(source('src/app.ts'), 'console.log("during-build-app")')
      await vi.runAllTimersAsync()
      await gate.entered
      await edit(source('public/styles/fixture.css'), '.during-build-style { color: red }\n')
    } finally {
      gate.release()
    }
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(4))
    expect(await readFile(output('app.js'), 'utf8')).toContain('during-build-app')
    expect(await readFile(output('style.css'), 'utf8')).toContain('.during-build-style')
  })

  function holdNextBundle() {
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    fixture.beforeBuild = () => {
      fixture.beforeBuild = undefined
      enter()
      return paused
    }
    return { entered, release }
  }

  it('discards a build closed in flight and releases staged output without notifying', async () => {
    const app = await readFile(output('app.js'), 'utf8')
    const gate = holdNextBundle()
    let closing: Promise<void> | undefined
    try {
      await edit(source('src/app.ts'), 'console.log("closed-app")')
      await vi.runAllTimersAsync()
      await gate.entered
      closing = dev?.close()
    } finally {
      gate.release()
    }
    await closing
    expect(await readFile(output('app.js'), 'utf8')).toBe(app)
    expect(rebuilt).not.toHaveBeenCalled()
    expect(await readdir(source('dist'))).toEqual(['web'])
  })

  it('revalidates presentation dependencies independently and recovers from rejection', async () => {
    const app = await readFile(output('app.js'), 'utf8')
    await Promise.all([
      edit(source('src/presentation.ts'), 'invalid'),
      edit(source('src/app.ts'), 'console.log("verified-app")'),
    ])
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('rebuild failed'),
        expect.objectContaining({ message: 'Invalid presentation fixture' }),
      ),
    )
    expect(rebuilt).not.toHaveBeenCalled()
    expect(await readFile(output('app.js'), 'utf8')).toBe(app)
    await edit(source('src/presentation.ts'), 'corrected')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    expect(await readFile(output('app.js'), 'utf8')).toContain('verified-app')
  })

  it('observes a repair inside a newly imported source root even when its first build failed', async () => {
    const input = source('../fixture-dependency/src/broken.ts')
    await write(input, 'export const value =')
    await edit(
      source('src/app.ts'),
      'import { value } from "../../fixture-dependency/src/broken.js"; console.log(value)',
    )
    await until(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('rebuild failed'),
        expect.any(Error),
      ),
    )
    expect(rebuilt).not.toHaveBeenCalled()
    await edit(input, 'export const value = "dependency-repaired"')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    expect(await readFile(output('app.js'), 'utf8')).toContain('dependency-repaired')
  })

  it('publishes dynamic application CSS and removes obsolete split outputs', async () => {
    await Promise.all([
      write(source('src/lazy.ts'), 'import "./lazy.css"; console.log("dynamic")'),
      write(source('src/lazy.css'), '.dynamic-app { color: blue }'),
    ])
    await edit(source('src/app.ts'), 'void import("./lazy.js")')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(1))
    const assets = (await readdir(output(''))).filter((file) => file.startsWith('lazy-'))
    expect(assets.some((file) => file.endsWith('.js'))).toBe(true)
    const styles = (await readdir(output(''))).filter(
      (file) => file === 'app.css' || (file.startsWith('lazy-') && file.endsWith('.css')),
    )
    expect((await Promise.all(styles.map((file) => readFile(output(file), 'utf8')))).join('')).toContain(
      '.dynamic-app',
    )
    await edit(source('src/app.ts'), 'console.log("removed-dynamic")')
    await until(() => expect(rebuilt).toHaveBeenCalledTimes(2))
    const after = await readdir(output(''))
    for (const file of [...assets, ...styles]) expect(after).not.toContain(file)
  })

  it('refuses another scratch root before removing its existing output', async () => {
    const other = await realpath(await mkdtemp(join(tmpdir(), 'agh-web-dev-foreign-')))
    try {
      const sentinel = join(other, 'packages/web/dist/web/sentinel')
      await write(sentinel, 'keep')
      await expect(startFixture(other)).rejects.toThrow('Web dev fixture root or output escapes scratch')
      expect(await readFile(sentinel, 'utf8')).toBe('keep')
      await expect(readFile(output('index.html'), 'utf8')).resolves.toBe('index.html')
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })
})
