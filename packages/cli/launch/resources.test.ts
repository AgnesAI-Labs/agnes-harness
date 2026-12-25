import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveLaunchResources } from './resources.js'

const temporary: string[] = []
const publicSvgs = [
  'schedules-empty.svg',
  'settings-add.svg',
  'settings-chevron.svg',
  'settings-close.svg',
  'welcome-brand-mark.svg',
]

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function writeWebFixture(directory: string): Promise<void> {
  await mkdir(join(directory, 'vendor'), { recursive: true })
  await Promise.all(
    [
      'index.html',
      'admin.html',
      'resources.html',
      'app.js',
      'admin.js',
      'resources.js',
      'admin-standalone.js',
      'resources-standalone.js',
      'theme.js',
      'style.css',
      'antd.css',
      'tokens.css',
      'vendor/react.js',
      'vendor/react-jsx-runtime.js',
      'vendor/react-dom.js',
      'vendor/react-dom-client.js',
      'vendor/antd.js',
      'vendor/recharts.js',
      'vendor/conversation.js',
      'vendor/x.js',
      'vendor/cordis.js',
      'vendor/web-client.js',
      'vendor/web-ui.js',
      'vendor/protocol.js',
      'vendor/workspace-change-summary.js',
      'vendor/sdk-browser.js',
      'vendor/workspace-read-scope.js',
      'vendor/web-units-shell.js',
      'vendor/web-locale-catalog.js',
      'vendor/goal-renderers.js',
      'vendor/interaction-renderer.js',
      'vendor/presentation-renderers.js',
      'brand-mark.png',
      ...publicSvgs,
    ].map((asset) => writeFile(join(directory, asset), '')),
  )
}

async function packagedDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agnes-launch-resources-'))
  temporary.push(directory)
  await writeWebFixture(join(directory, 'web'))
  await Promise.all([
    writeFile(join(directory, 'agnes.mjs'), ''),
    writeFile(join(directory, 'daemon.mjs'), ''),
    writeFile(join(directory, 'worker.mjs'), ''),
  ])
  return directory
}

describe('local launch resources', () => {
  it('uses composed backend entries for Web development and fails before launch if they are missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-web-development-'))
    temporary.push(root)
    const cli = join(root, 'cli')
    const web = join(root, 'web', 'dist', 'web')
    const backend = join(cli, 'dist', 'local')
    await writeWebFixture(web)
    await mkdir(join(cli, 'launch'), { recursive: true })
    await Promise.all([
      writeFile(join(cli, 'launch', 'daemon-entry.ts'), ''),
      writeFile(join(cli, 'launch', 'worker-entry.ts'), ''),
    ])
    const entry = pathToFileURL(join(cli, 'launch', 'resources.ts')).href
    expect(() => resolveLaunchResources(entry, { allowSource: true })).toThrow(/build:local/)
    await mkdir(backend, { recursive: true })
    await writeFile(join(backend, 'daemon.mjs'), '')
    expect(() => resolveLaunchResources(entry, { allowSource: true })).toThrow(/build:local/)
    await writeFile(join(backend, 'worker.mjs'), '')
    expect(resolveLaunchResources(entry, { allowSource: true })).toMatchObject({
      mode: 'source',
      daemonEntry: join(backend, 'daemon.mjs'),
      workerEntry: join(backend, 'worker.mjs'),
      webRoot: web,
    })
    await rm(join(web, 'vendor/workspace-change-summary.js'))
    expect(() => resolveLaunchResources(entry, { allowSource: true })).toThrow(/resources are unavailable/)
  })

  it('finds a packaged output after its directory is renamed', async () => {
    const directory = await packagedDirectory()
    const resources = resolveLaunchResources(pathToFileURL(join(directory, 'agnes.mjs')).href)
    expect(resources).toMatchObject({ mode: 'package', root: directory })
    expect(resources.daemonEntry).toBe(join(directory, 'daemon.mjs'))
    expect(resources.workerEntry).toBe(join(directory, 'worker.mjs'))
    expect(resources.webRoot).toBe(join(directory, 'web'))
  })

  it.each([
    'resources.html',
    'vendor/workspace-read-scope.js',
    'vendor/workspace-change-summary.js',
    ...publicSvgs,
  ])('requires packaged asset %s', async (asset) => {
    const directory = await packagedDirectory()
    await rm(join(directory, 'web', asset))
    expect(() => resolveLaunchResources(pathToFileURL(join(directory, 'agnes.mjs')).href)).toThrow(
      /resources are unavailable/,
    )
  })

  it('fails production lookup when sibling resources are incomplete', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agnes-launch-resources-missing-'))
    temporary.push(directory)
    await writeFile(join(directory, 'agnes.mjs'), '')
    expect(() => resolveLaunchResources(pathToFileURL(join(directory, 'agnes.mjs')).href)).toThrow(
      /resources are unavailable/,
    )
  })

  it('refuses a packaged Web output that omits the plugin administration assets', async () => {
    const directory = await packagedDirectory()
    await rm(join(directory, 'web', 'admin.js'))

    expect(() => resolveLaunchResources(pathToFileURL(join(directory, 'agnes.mjs')).href)).toThrow(
      /resources are unavailable/,
    )
  })

  it('refuses a packaged Web output that omits the brand mark bitmap', async () => {
    // 缺这张图不会报错，只会让侧栏品牌位与过程行头像静默变空（CSS mask 取不到图），
    // 所以它必须在"必备资源"里被前置拦下，而不是等到页面上看出来。
    const directory = await packagedDirectory()
    await rm(join(directory, 'web', 'brand-mark.png'))

    expect(() => resolveLaunchResources(pathToFileURL(join(directory, 'agnes.mjs')).href)).toThrow(
      /resources are unavailable/,
    )
  })
})
