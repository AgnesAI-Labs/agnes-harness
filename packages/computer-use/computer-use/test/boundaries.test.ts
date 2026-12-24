import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import * as ts from 'typescript/unstable/ast'
import { expect, it } from 'vitest'
import { listSourceFiles } from '../../../../tools/guards/src/repo.js'
import {
  CODE_EXTENSIONS,
  productionFiles,
  walk,
  withSourceTrees,
} from '../../../../tools/guards/src/source-ast.js'

const root = resolve(import.meta.dirname, '../..')
const plugin = '@agnes/computer-use'
const testkit = '@agnes/cua-testkit'
const platforms = new Set(['@agnes/cua-macos', '@agnes/cua-windows', '@agnes/cua-linux'])
const packages = readdirSync(root)
  .map((name) => join(root, name))
  .filter((dir) => existsSync(join(dir, 'package.json')))
  .map((dir) => {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return { dir, prefix: `${relative(root, dir)}/`, manifest, name: String(manifest.name) }
  })
  .filter(({ name }) => name !== testkit)

const runtime = 'computer-use/src/runtime/'
const pathFrom = (dir: string, file: string) => relative(dir, file).split(sep).join('/')
const files = packages.flatMap(({ dir }) => productionFiles(join(dir, 'src')))

// A provider ID in a manifest or a capability table is data, not an import.
function moduleSpecifier(node: ts.Node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier
  if (ts.isExternalModuleReference(node)) return node.expression
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
  )
    return node.arguments[0]
}

function misplaced(path: string) {
  if (path.startsWith(runtime) && /\/(?:mac(?:[./-]|os)|win(?:dows|32)?[./-]|linux[./-])/i.test(path))
    return true
  if (/\/(?:mac(?:os)?|win(?:dows|32)?)[-_.]?connection[./-]/i.test(path)) return true
  return (
    /^(?:computer-use\/src\/platforms|cua-(?:macos|windows)\/src)\//.test(path) &&
    /\/connection(?:\/|\.[cm]?[jt]sx?$)/i.test(path)
  )
}

function forbiddenDependency(owner: string, target: string) {
  return target === testkit || (platforms.has(owner) && target === plugin)
}

function forbiddenImport(path: string, spec: string) {
  const owner = packages.find(({ prefix }) => path.startsWith(prefix))
  if (!owner) throw new Error(`Unknown source owner: ${path}`)
  if (spec.startsWith('.') || isAbsolute(spec)) {
    const target = pathFrom(owner.dir, resolve(root, dirname(path), spec))
    return (
      target === '..' ||
      target.startsWith('../') ||
      isAbsolute(target) ||
      (path.startsWith(runtime) &&
        (target.startsWith('src/platforms/') || target.startsWith('src/diagnostics/')))
    )
  }
  const dependency = spec.split('/').slice(0, 2).join('/')
  if (/\/(?:src|testkit)(?:\/|$)/.test(spec) || forbiddenDependency(owner.name, dependency)) return true
  const adapter = /^computer-use\/src\/(?:platforms|diagnostics)\//.test(path)
  if (platforms.has(dependency) && owner.name !== dependency && !adapter) return true

  const target = packages.find(({ name }) => name === dependency)
  if (!target || spec === dependency) return false
  const subpath = `.${spec.slice(dependency.length)}`
  return !Object.hasOwn(target.manifest.exports ?? {}, subpath)
}

it('keeps platform modules out of the shared runtime and connection ownership out of adapters', () => {
  const paths = files.map((file) => pathFrom(root, file))
  expect(paths.some((path) => path.startsWith(runtime))).toBe(true)
  expect(paths.filter(misplaced)).toEqual([])
})

it('keeps testkit out of production dependencies and platform projects independent of the plugin', () => {
  const violations: string[] = []
  for (const { dir, name, manifest } of packages) {
    const deps = { ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies }
    for (const dep of Object.keys(deps)) {
      if (forbiddenDependency(name, dep)) violations.push(`${name} depends on ${dep}`)
    }
    if (!platforms.has(name)) continue
    if (plugin in (manifest.devDependencies ?? {})) violations.push(`${name} depends on ${plugin}`)
    const config = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8'))
    for (const ref of config.references ?? []) {
      const target = resolve(dir, ref.path)
      const dependency = packages.find(
        (pkg) => target === pkg.dir || target === join(pkg.dir, 'tsconfig.json'),
      )
      if (dependency && forbiddenDependency(name, dependency.name))
        violations.push(`${name}/tsconfig.json references ${dependency.name}`)
    }
  }
  expect(violations).toEqual([])
})

it('uses package exports and confines provider imports to platform adapters and local diagnostics', () => {
  const violations: string[] = []
  const dependencies = new Set<string>()
  withSourceTrees(files, (trees) => {
    for (const tree of trees) {
      const path = pathFrom(root, tree.fileName)
      walk(tree, (node) => {
        const specifier = moduleSpecifier(node)
        if (!specifier || !ts.isStringLiteralLikeNode(specifier)) return
        dependencies.add(specifier.text)
        if (forbiddenImport(path, specifier.text)) violations.push(`${path} imports ${specifier.text}`)
      })
    }
  })
  expect(dependencies.size, 'No production imports found').toBeGreaterThan(0)
  expect(violations).toEqual([])
})

it('rejects platform leaks, duplicate connection modules, private paths and reverse dependencies', () => {
  for (const file of ['mac.ts', 'mac-pair.ts', 'win32.ts', 'linux-device.ts'])
    expect(misplaced(runtime + file), file).toBe(true)
  for (const file of ['mac-connection.ts', 'win-connection.ts', 'macos/connection.ts'])
    expect(misplaced(`computer-use/src/platforms/${file}`), file).toBe(true)

  const shared = runtime + 'session.ts'
  for (const spec of [
    '@agnes/cua-macos/channel',
    '@agnes/cua-windows',
    '../platforms/macos/device.js',
    '../diagnostics/local.js',
    '../../../cua/src/channel.js',
    '@agnes/cua/src/channel',
    '@agnes/cua/unexported-internal',
    '@agnes/cua/testkit',
    '@agnes/cua-testkit',
  ])
    expect(forbiddenImport(shared, spec), spec).toBe(true)
  expect(forbiddenImport('cua-windows/src/index.ts', plugin)).toBe(true)
  expect(forbiddenDependency('@agnes/cua-macos', plugin)).toBe(true)
  expect(forbiddenDependency(plugin, testkit)).toBe(true)
})

const testOwners = ['computer-use', 'cua']
const sharedTest = (path: string) =>
  /^(?:computer-use|cua)\/test\//.test(path) &&
  !/^computer-use\/test\/platforms\/(?:macos|windows|linux)\//.test(path)

function misplacedTest(path: string) {
  return sharedTest(path) && /\/(?:mac|win|linux)-/i.test(path)
}

function privateTestImport(path: string, spec: string) {
  if (!sharedTest(path)) return false
  const owner = path.split('/')[0]
  if (spec.startsWith('.') || isAbsolute(spec)) {
    const target = resolve(root, dirname(path), spec)
    const local = pathFrom(join(root, owner), target)
    if (local === '..' || local.startsWith('../') || isAbsolute(local)) {
      // Repository guards are shared tooling, outside the package graph.
      return !pathFrom(resolve(root, '../../tools/guards/src'), target).match(/^[\w-]+\.js$/)
    }
    return /^(src|test)\/platforms\/(macos|windows|linux)(\/|\.|$)/.test(local)
  }
  const dependency = spec.split('/').slice(0, 2).join('/')
  if (!dependency.startsWith('@agnes/') || dependency === spec) return false
  if (platforms.has(dependency) || /\/(?:src|test|dist)(?:\/|$)/.test(spec)) return true
  if (dependency === testkit) return !/^@agnes\/cua-testkit\/vectors\/[\w-]+\.json$/.test(spec)
  const pkg = packages.find(({ name }) => name === dependency)
  return !!pkg && !Object.hasOwn(pkg.manifest.exports ?? {}, `.${spec.slice(dependency.length)}`)
}

function testSpecifier(node: ts.Node) {
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL')
    return node.arguments?.[0]
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ['mock', 'doMock', 'importActual', 'importMock', 'resolve'].includes(node.expression.name.text)
  )
    return node.arguments[0]
  return moduleSpecifier(node)
}

it('keeps shared tests and fixtures independent of private platform and package paths', () => {
  const violations: string[] = []
  for (const owner of testOwners) {
    const tests = listSourceFiles(join(root, owner, 'test'), { extensions: [''], excludeDirs: [] })
    expect(tests.some((file) => file.endsWith('.test.ts'))).toBe(true)
    violations.push(...tests.map((file) => pathFrom(root, file)).filter(misplacedTest))
    withSourceTrees(
      tests.filter((file) => CODE_EXTENSIONS.includes(extname(file))),
      (trees) => {
        for (const tree of trees) {
          const path = pathFrom(root, tree.fileName)
          if (!sharedTest(path)) continue
          walk(tree, (node) => {
            const spec = testSpecifier(node)
            if (spec && ts.isStringLiteralLikeNode(spec) && privateTestImport(path, spec.text))
              violations.push(`${path} imports ${spec.text}`)
          })
        }
      },
    )
  }
  expect(violations).toEqual([])
})

it('distinguishes shared fixture leaks from adapter and provider tests', () => {
  for (const owner of testOwners) {
    const path = `${owner}/test/fixtures/nested/fixture.ts`
    for (const prefix of ['mac-', 'win-', 'linux-'])
      expect(misplacedTest(path.replace('fixture.ts', `${prefix}sample.json`))).toBe(true)
    for (const spec of [
      '../../../src/platforms/macos/index.js',
      '../../platforms/windows/adapter.js',
      '../../../../cua-macos/test/data.json',
      '@agnes/cua-macos/device',
      '@agnes/cua-testkit/internal',
      '@agnes/cua-windows/internal',
      '@agnes/cua-linux/src/helper',
      '@agnes/cua/test/peer',
    ])
      expect(privateTestImport(path, spec), spec).toBe(true)
    for (const spec of [
      '@agnes/cua',
      '@agnes/cua-contract/wire',
      '@agnes/cua-testkit',
      '@agnes/cua-testkit/vectors/methods.json',
      './sample.js',
    ])
      expect(privateTestImport(path, spec), spec).toBe(false)
  }
  for (const path of [
    'computer-use/test/platforms/macos/mac-peer.ts',
    'cua-macos/test/mac-install.test.ts',
  ]) {
    expect(misplacedTest(path)).toBe(false)
    expect(privateTestImport(path, '@agnes/cua-macos/device')).toBe(false)
  }
})
