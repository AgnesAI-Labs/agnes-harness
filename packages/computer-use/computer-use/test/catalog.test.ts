import { expect, it } from 'vitest'
import { applicationCatalog, type CatalogEntry } from '../src/runtime/catalog.js'

const editor = {
  name: 'Writer',
  alternateName: 'Editor',
  bundle: 'org.example.Writer',
  identity: 'a'.repeat(64),
  binding: '1'.repeat(64),
  running: false,
  strong: true,
  path: '/Applications/Write Pro.app',
} satisfies CatalogEntry

const copy = {
  ...editor,
  path: '/Other/Write Pro.app',
  identity: 'b'.repeat(64),
  binding: '2'.repeat(64),
  running: true,
}

function onlyId(apps: { id: string }[]) {
  const [app] = apps
  if (!app || apps.length !== 1) throw Error('Expected a single application')
  return app.id
}

it('orders exact names, file names and IDs before partial matches without merging namesakes', () => {
  const catalog = applicationCatalog()
  const partial = {
    ...copy,
    path: '/Other/Write Pro Plus.app',
    name: 'Writer Plus',
    alternateName: 'Editor Plus',
    bundle: 'org.example.WriterPlus',
    identity: 'c'.repeat(64),
    binding: '3'.repeat(64),
  }
  const rows = [partial, editor, copy]
  for (const query of ['wRITER', 'editor', 'Write Pro', 'org.example.writer']) {
    const apps = catalog.apps(rows, query)
    expect(apps.map(({ id }) => catalog.resolve(id)?.binding)).toEqual([
      copy.binding,
      editor.binding,
      partial.binding,
    ])
    expect(catalog.apps([...rows].reverse(), query)).toEqual(apps)
  }
  for (const text of [editor.name, editor.bundle, editor.binding, editor.identity, editor.path]) {
    expect(catalog.resolve(text)).toBeUndefined()
  }
})

it.each([
  ['/Applications/Write Pro.app', 'Write Pro', '/Applications/../Applications/Write Pro.app'],
  ['C:\\Tools\\Write Pro.exe', 'Write Pro.exe', 'C:\\Tools\\.\\Write Pro.exe'],
])('only accepts verified, whole installation paths in discovery (%s)', (path, file, alias) => {
  const catalog = applicationCatalog()
  const target = { ...editor, path }
  const match = catalog.apps([target], path.toUpperCase())
  expect(catalog.apps([target, { ...target }], path)).toEqual(match)
  expect(match).toEqual([
    {
      id: expect.any(String),
      displayName: editor.name,
      identity: editor.bundle,
      isRunning: false,
      bundleId: editor.bundle,
      path,
    },
  ])
  const id = onlyId(match)
  expect(catalog.apps([target], file)[0]?.id).toBe(id)
  expect(catalog.resolve(id)).toMatchObject({ binding: editor.binding, identity: editor.identity })
  expect(catalog.resolve(id)).not.toHaveProperty('path')
  for (const query of [alias, path.slice(2), path.slice(0, -1), `${path} --open`, `"${path}"`]) {
    expect(catalog.apps([target], query)).toEqual([])
  }
  expect(catalog.apps([{ ...copy, name: path }], path)).toEqual([])
  expect(catalog.apps([{ ...copy, path, strong: false }], path)).toEqual([])
  expect(() => catalog.apps([target, { ...target, identity: copy.identity }], path)).toThrow(
    'INVALID_CATALOG',
  )
  expect(catalog.resolve(id)).toBeUndefined()
})

it('selects the unique live instance of the installation and never ranks competing processes', () => {
  const catalog = applicationCatalog()
  const live = { ...editor, running: true, binding: '4'.repeat(64) }
  const sibling = { ...live, binding: '5'.repeat(64) }
  const stopped = onlyId(catalog.apps([editor, copy], editor.path))
  expect(catalog.resolve(stopped)?.running).toBe(false)
  const bound = onlyId(catalog.apps([copy, live, editor], editor.path))
  expect(catalog.resolve(bound)).toMatchObject({ binding: live.binding, running: true })
  expect(catalog.resolve(stopped)).toBeUndefined()
  const processes = catalog.apps([sibling, live], null)
  expect(processes).toHaveLength(2)
  expect(processes.map(({ id }) => catalog.resolve(id)?.binding).sort()).toEqual([
    live.binding,
    sibling.binding,
  ])
  expect(() => catalog.apps([sibling, live], editor.path)).toThrow('AMBIGUOUS_APP')
  expect(() => catalog.apps([sibling, live], editor.bundle)).toThrow('AMBIGUOUS_APP')
  expect(() => catalog.apps([editor, sibling, live], editor.path)).toThrow('AMBIGUOUS_APP')
  expect(catalog.resolve(bound)?.binding).toBe(live.binding)
  const remaining = onlyId(catalog.apps([sibling], null))
  expect(catalog.resolve(bound)).toBeUndefined()
  expect(catalog.resolve(remaining)?.binding).toBe(sibling.binding)
  catalog.apps([], 'other')
  expect(catalog.resolve(remaining)?.binding).toBe(sibling.binding)
  catalog.apps([], null)
  expect(catalog.resolve(remaining)).toBeUndefined()
})

it('does not let a reused binding change the installation behind a selector', () => {
  const catalog = applicationCatalog()
  const original = onlyId(catalog.apps([editor], editor.path))
  expect(() => catalog.apps([{ ...editor, path: copy.path }], copy.path)).toThrow('INVALID_CATALOG')
  expect(catalog.resolve(original)).toBeUndefined()
})

it('retires replaced identities and rejects contradictory installation or process evidence', () => {
  const catalog = applicationCatalog()
  const old = onlyId(catalog.apps([editor], editor.name))
  const changed = { ...copy, running: false, path: editor.path }
  const fresh = onlyId(catalog.apps([changed], editor.name))
  expect(catalog.resolve(old)).toBeUndefined()
  expect(catalog.resolve(fresh)?.identity).toBe(changed.identity)
  expect(() => catalog.apps([{ ...changed, identity: editor.identity }], editor.name)).toThrow(
    'INVALID_CATALOG',
  )
  expect(catalog.resolve(fresh)).toBeUndefined()
  const renewed = onlyId(catalog.apps([changed], editor.name))
  expect(() => catalog.apps([editor, changed], editor.name)).toThrow('AMBIGUOUS_APP')
  expect(catalog.resolve(renewed)).toBeUndefined()
})

it('keeps every selector from a single unfiltered response valid beyond the cache capacity', () => {
  const catalog = applicationCatalog()
  const rows = Array.from({ length: 4097 }, (_, index) => ({
    ...editor,
    path: `/Applications/${index}.app`,
    binding: index.toString(16).padStart(64, '0'),
    identity: (index + 5000).toString(16).padStart(64, '0'),
  }))
  const apps = catalog.apps(rows, '')
  expect(apps).toHaveLength(rows.length)
  expect(apps.every(({ id }) => catalog.resolve(id)?.running === false)).toBe(true)
})

it('publishes only scoped discovery references before app selection', () => {
  const source = {
    name: '备忘录',
    bundle: 'com.apple.Notes',
    alternateName: 'Notes',
    identity: 'a'.repeat(64),
    binding: 'b'.repeat(64),
    running: false,
    strong: true,
  }
  const running = {
    ...source,
    name: 'Notes Plus',
    bundle: 'org.notes',
    alternateName: 'Another',
    identity: 'd'.repeat(64),
    binding: 'c'.repeat(64),
    running: true,
  }
  let now = 0
  const first = applicationCatalog(() => now)
  const second = applicationCatalog(() => now)
  const apps = first.apps([source, running], 'notes')
  expect(apps.map((x) => x.displayName)).toEqual(['备忘录', 'Notes Plus'])
  const [notes] = apps
  if (!notes) throw Error('Missing discovery result')
  expect(Object.keys(notes).sort()).toEqual(['bundleId', 'displayName', 'id', 'identity', 'isRunning'])
  for (const query of [null, '']) {
    expect(first.apps([source, running], query).map((x) => x.displayName)).toEqual(['Notes Plus', '备忘录'])
  }
  expect(() => first.apps([source, running], ' \t ')).toThrow('INVALID_REQUEST')
  expect(first.apps([source], 'missing')).toEqual([])
  const app = notes.id
  expect(second.resolve(app)).toBeUndefined()
  expect(first.resolve(app)?.binding).toBe(source.binding)
  expect(first.apps([source], source.bundle)[0]?.id).toBe(app)
  const copies = Array.from({ length: 21 }, (_, i) => ({
    ...source,
    identity: (i + 100).toString(16).padStart(64, '0'),
    binding: i.toString(16).padStart(64, '0'),
  }))
  expect(first.apps(copies.slice(1), 'notes')).toHaveLength(20)
  expect(() => first.apps(copies, 'notes')).toThrow('AMBIGUOUS_APP')
  for (const query of [null, '']) expect(first.apps(copies, query)).toHaveLength(21)
  now = 120000
  expect(first.resolve(app)).toBeUndefined()
  expect(first.apps([source], source.bundle)[0]?.id).not.toBe(app)
})
