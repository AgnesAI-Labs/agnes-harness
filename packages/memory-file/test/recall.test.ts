import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MemoryFilePort, MemoryRecallQuery, MemoryValidityView } from '@agnes/extension-api'
import { lastRebuild, rebuildAll } from '@agnes/lexical-search'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chunkView } from '../src/chunker.js'
import { file, hash } from '../src/content.js'
import {
  buildView,
  createDefaultPipeline,
  fileMemoryRoots,
  inspectMemoryConsistency,
  MetaStore,
  openMemory,
  rebuildMemoryIndex,
} from '../src/index.js'
import { registerRetrieval } from '../src/recall.js'
import { readDocuments, SearchIndex } from '../src/search-index.js'
import { MemoryStore } from '../src/store.js'

const clean: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn()
})

const outside = async (): Promise<never> => {
  throw new Error('outside memory')
}
const fallback: MemoryFilePort = { read: outside, list: outside, stat: outside, write: outside }
function fixture(validity?: MemoryValidityView, userValidity = validity, clock = Date.now) {
  const home = mkdtempSync(join(tmpdir(), 'recall-'))
  clean.push(() => rmSync(home, { force: true, recursive: true }))
  const pipeline = createDefaultPipeline()
  registerRetrieval(pipeline)
  const session = openMemory({
    home,
    workspaceRoot: home,
    sessionKey: 'test',
    pipeline,
    clock,
    ...(validity ? { validity } : {}),
    ...(userValidity ? { userValidity } : {}),
  })
  clean.push(() => session.close?.())
  const port = (turn: number) =>
    session.files(
      fallback,
      { sessionKey: 'test', turn, toolUseId: 'edit' },
      new AbortController().signal,
      async () => ({ status: 'approved' }),
    )
  const recall = (turn: number, query: string, options: Partial<MemoryRecallQuery> = {}) => {
    const search = port(turn).recall
    if (!search) throw new Error('Missing recall handler')
    return search({ query, ...options })
  }
  const { root, protectedRoot, userRoot } = fileMemoryRoots(home, home)
  const store = new MemoryStore(protectedRoot, root)
  const meta = new MetaStore(store)
  const internal = new SearchIndex(meta)
  clean.push(() => internal.close())
  return { home, session, port, recall, root, userRoot, meta, store, internal, pipeline }
}

describe('file memory recall', () => {
  it('promotes a valid owned index after the captured limit is raised', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const path = join(f.root, 'MEMORY.md')
    await f.port(0).write(path, 'older oversized index')
    await f.session.configure({ indexMaxBytes: 5 })
    const p = f.port(1)
    await expect(p.read(path)).rejects.toMatchObject({ code: 'MEMORY_CONSOLIDATION_REQUIRED' })
    await f.session.configure({ indexMaxBytes: 64 })
    await p.write(path, 'kestrel replacement')
    expect((await p.read(path)).toString()).toBe('kestrel replacement')
    await p.replaceExact!(path, 'kestrel', 'sparrow')
    expect((await p.read(path)).toString()).toBe('sparrow replacement')
    expect((await f.recall(1, 'sparrow')).hits).toMatchObject([{ text: 'sparrow replacement' }])
    const result = await inspectMemoryConsistency(f.session, 1)
    expect(result.consistent).toBe(true)
    expect(result.readIds).toEqual(result.indexIds)
    expect(result.readIds).toEqual(result.rawFilteredIds)
  })

  it('reads and recalls its own committed topic through sequential edits and deletion', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const path = join(f.root, 'prefs.md')
    expect((await f.recall(1, 'kestrel')).hits).toEqual([])
    await f.port(1).write(path, 'Kestrel habitat')
    expect(Buffer.from(await f.port(1).read(path)).toString()).toBe('Kestrel habitat')
    expect(await f.port(1).stat(path)).toMatchObject({ size: 15 })
    expect(await f.port(1).list(f.root)).toContainEqual({ name: 'prefs.md', kind: 'file' })
    expect((await f.recall(1, 'kestrel')).hits).toMatchObject([{ path: 'prefs.md' }])
    await f.port(1).replaceExact!(path, 'habitat', 'winter habitat')
    expect(f.internal.queryIndex('kestrel')).toHaveLength(1)
    expect((await f.recall(2, 'habitat')).hits).toHaveLength(1)
    await f.port(2).write(path, '雪山气象观测站')
    expect(f.internal.queryIndex('habitat')).toEqual([])
    expect(f.internal.queryIndex('气象')).toHaveLength(1)
    expect((await f.recall(2, '气象')).hits).toHaveLength(1)
    expect((await f.recall(2, 'habitat')).hits).toEqual([])
    writeFileSync(path, 'Foreign osprey')
    expect((await f.recall(2, '气象')).hits).toHaveLength(1)
    expect((await f.recall(2, 'osprey')).hits).toEqual([])
    writeFileSync(path, '')
    expect((await f.recall(2, '气象')).hits).toEqual([])
    writeFileSync(path, '雪山气象观测站')
    expect((await f.recall(2, '气象')).hits).toEqual([])
    expect((await f.recall(3, '气象')).hits).toHaveLength(1)
    await f.port(3).write(path, '气象')
    rmSync(path)
    expect((await f.recall(3, '气象')).hits).toEqual([])
    expect(f.internal.inspectIndexedChunks()).toEqual([])
    writeFileSync(path, '气象')
    await expect(f.port(3).read(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await f.port(4).write(path, 'Restored habitat')
    await f.port(5).write(path, '')
    expect(f.internal.queryIndex('habitat')).toEqual([])
    expect((await f.recall(5, 'habitat')).hits).toEqual([])
  })

  it('advances the read revision on index writes while freezing the injected note and filtering expiry', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const port = f.port(1)
    const path = join(f.root, 'MEMORY.md')
    const note = await f.session.snapshot(1)
    await port.write(path, 'Prefer kestrels')
    await port.write(path, 'Prefer falcons\n\n<!-- expires_at: 2020-01-01 -->\nPrivate plumage')
    expect(Buffer.from(await port.read(path)).toString()).toContain('Prefer falcons')
    expect(Buffer.from(await port.read(path)).toString()).not.toContain('Private plumage')
    const result = await f.recall(1, 'falcons')
    expect(result.hits).toMatchObject([{ path: 'MEMORY.md' }])
    expect(result.revision).toBe(await port.revision!(path))
    expect(result.revision).not.toBe(note?.revision)
    expect((await f.recall(1, 'plumage')).hits).toEqual([])
    expect(await f.session.snapshot(1)).toBe(note)
    expect(await inspectMemoryConsistency(f.session, 1)).toMatchObject({ consistent: true })
  })

  it('maps visible paragraphs to original lines, preserves hidden bytes on edit and withdraws immediately', async () => {
    let valid = true
    const f = fixture({ revision: () => String(valid), validity: () => (valid ? 'valid' : 'expired') })
    await f.session.configure({ mode: 'auto' })
    const hidden = 'private kestrel line\nkeep  both spaces'
    f.pipeline.addViewFilter((entry) => {
      const start = entry.content.indexOf(hidden)
      return start < 0
        ? []
        : [
            {
              start,
              end: start + hidden.length,
              appliesTo: 'both',
              reason: 'private',
              notice: 'syntheticwonder',
            },
          ]
    })
    const path = join(f.root, 'MEMORY.md')
    const managed = '<!-- refinement:r0000000001 -->\nRetained observatory\n<!-- /refinement:r0000000001 -->'
    await f.port(0).write(path, '# Notes\n\n' + hidden + '\n\nVisible lighthouse\nsecond line')
    const para = f.session.paragraphs!({ sessionKey: 'test', turn: 0 }, new AbortController().signal)
    await para.commit(await para.propose({ op: 'put', id: 'r0000000001', text: 'Retained observatory' }))
    const original = readFileSync(path, 'utf8')
    expect(original).toBe('# Notes\n\n' + hidden + '\n\nVisible lighthouse\nsecond line\n\n' + managed)
    for (const query of ['kestrel', 'syntheticwonder']) expect((await f.recall(1, query)).hits).toEqual([])
    const found = await f.recall(1, 'lighthouse')
    expect(found.hits).toMatchObject([
      {
        path: 'MEMORY.md',
        layer: 'workspace',
        lineStart: 6,
        lineEnd: 7,
        text: 'Visible lighthouse\nsecond line',
      },
    ])
    expect((await f.recall(1, 'notes')).hits.map((hit) => hit.text)).toContain(
      'Visible lighthouse\nsecond line',
    )
    expect((await f.recall(1, 'observatory')).hits).toHaveLength(1)
    valid = false
    expect((await f.recall(1, 'observatory')).hits).toEqual([])
    expect(
      f.internal
        .inspectIndexedChunks()
        .map((chunk) => chunk.text)
        .join(' '),
    ).not.toMatch(/kestrel|observatory|syntheticwonder/i)
    valid = true
    await expect(f.port(1).replaceExact!(path, 'Retained observatory', 'Reactivated')).rejects.toMatchObject({
      code: 'MEMORY_REPLACE_NOT_FOUND',
    })
    await f.port(1).replaceExact?.(path, 'Visible lighthouse', 'Visible beacon')
    expect(readFileSync(path, 'utf8')).toBe(original.replace('Visible lighthouse', 'Visible beacon'))
    expect((await f.recall(1, 'observatory')).hits).toEqual([])
    expect((await f.recall(1, 'beacon')).hits).toHaveLength(1)
  })

  it('requires both user flags, filters user validity and bounds bytes and count', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto', userEnabled: true })
    expect((await f.recall(0, 'astronomy', { includeUser: true })).hits).toEqual([])
    expect(existsSync(join(f.userRoot, 'meta', 'index.sqlite'))).toBe(false)
    mkdirSync(f.userRoot, { recursive: true })
    writeFileSync(join(f.userRoot, 'Meeting notes.md'), 'Unindexed astronomy')
    writeFileSync(join(f.userRoot, 'archive.md'), 'x'.repeat(1024 * 1024 + 1))
    writeFileSync(
      join(f.userRoot, 'MEMORY.md'),
      '用户天文台\n\n<!-- refinement:r0000000001 -->\nUnverifiedplanet\n<!-- /refinement:r0000000001 -->',
    )
    writeFileSync(
      join(f.root, 'topic.md'),
      Array.from({ length: 40 }, (_, i) => 'Astronomy ' + i).join('\n\n'),
    )
    expect((await f.recall(1, '天文台')).hits).toEqual([])
    expect((await f.recall(1, 'Unverifiedplanet', { includeUser: true })).hits).toEqual([])
    const user = await f.recall(1, '天文台', { includeUser: true, maxBytes: 7 })
    expect(user).toMatchObject({
      truncated: true,
      hits: [{ layer: 'user', path: 'MEMORY.md', text: '用户' }],
    })
    expect((await f.recall(1, 'astronomy')).hits).toHaveLength(8)
    expect((await f.recall(1, 'astronomy', { limit: 100 })).hits).toHaveLength(32)
    await f.session.configure({ userEnabled: false })
    expect((await f.recall(1, '天文台', { includeUser: true })).hits).toEqual([])
    await f.session.configure({ userEnabled: true })
    const userTopic = join(f.userRoot, 'topic.md')
    writeFileSync(userTopic, 'Lunar habitat 1')
    const first = await f.recall(2, 'habitat', { includeUser: true })
    writeFileSync(userTopic, 'Lunar habitat 2')
    const second = await f.recall(3, 'habitat', { includeUser: true })
    expect(second.hits[0]?.text).toBe('Lunar habitat 2')
    expect(second.revision).not.toBe(first.revision)
  })

  it('reads clean and stale turns while another writer holds the derived index lock', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const path = join(f.root, 'topic.md')
    await f.port(0).write(path, 'green mountain')
    await f.session.snapshot(1)
    const db = new DatabaseSync(f.meta.pathOf('index.sqlite'))
    try {
      db.exec('BEGIN IMMEDIATE')
      expect((await f.recall(1, 'green')).hits).toHaveLength(1)
      await f.session.editFile('topic.md', 'blue lake', (await f.session.readFile('topic.md')).hash)
      expect((await f.recall(1, 'green')).hits).toHaveLength(1)
      expect((await f.recall(1, 'lake')).hits).toEqual([])
    } finally {
      db.close()
    }
    expect((await f.recall(2, 'lake')).hits).toHaveLength(1)
  })

  it('retains pinned hits when a second connection publishes between manifest verification and search', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const path = join(f.root, 'topic.md')
    await f.port(0).write(path, 'Green mountain')
    await f.session.snapshot(1)
    const prepare = DatabaseSync.prototype.prepare
    const hook = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql.includes('FROM fts_en JOIN')) {
        hook.mockRestore()
        writeFileSync(path, 'Blue lake')
        const files = f.store.files()
        f.internal.committed(
          readDocuments(
            files,
            new Map(files.map((entry) => [entry.path, buildView(entry, [], 'read')])),
            f.store.configuration(),
          ),
        )
      }
      return prepare.call(this, sql)
    })
    try {
      expect((await f.recall(1, 'mountain')).hits).toMatchObject([{ text: 'Green mountain' }])
      expect(f.internal.inspectIndexedChunks()).toMatchObject([{ text: 'Blue lake' }])
    } finally {
      hook.mockRestore()
    }
  })

  it('rebuilds from the files published by a commit already holding the store lock', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    let rebuild: ReturnType<typeof rebuildMemoryIndex> | undefined
    const candidate = file('topic.md', 'New mountain')
    await f.store.commit(
      candidate,
      f.store.read(candidate.path).hash,
      { sessionKey: 'test', turn: 0 },
      false,
      undefined,
      {
        verify: async () => {
          rebuild = rebuildMemoryIndex(f.session)
        },
        assertActive() {},
      },
    )
    expect(await rebuild).toEqual({ indexedEntries: 1 })
    expect(f.internal.inspectIndexedChunks()).toMatchObject([{ text: 'New mountain' }])
  })

  it.each(['workspace', 'user'] as const)(
    'projects topic freshness and outer expiry into %s saved bodies',
    async (layer) => {
      const now = 1_800_000_000_000
      const f = fixture({ revision: () => 'valid', validity: () => 'valid' }, undefined, () => now)
      await f.session.configure({ mode: 'auto', userEnabled: true })
      const root = layer === 'workspace' ? f.root : f.userRoot
      mkdirSync(root, { recursive: true })
      const topic = join(root, 'topic.md')
      writeFileSync(topic, 'Reference material')
      const port = (layer === 'workspace' ? f.session.paragraphs : f.session.userParagraphs)?.(
        { sessionKey: 'test', turn: 0 },
        new AbortController().signal,
      )
      if (!port) throw new Error('Missing paragraph port')
      const id = 'r0000000001'
      const text = 'Verified kestrel [source](topic.md)'
      await port.commit(await port.propose({ op: 'put', id, text }))
      const path = join(root, 'MEMORY.md')
      const deadline = now + 1000
      writeFileSync(
        path,
        `<!-- expires_at: ${new Date(deadline).toISOString()} -->\n${readFileSync(path, 'utf8')}`,
      )
      expect((await port.list()).paragraphs).toMatchObject([
        { id, text, visibleText: text, nextExpiry: deadline },
      ])
      expect((await f.recall(1, 'kestrel', { includeUser: true })).hits).toHaveLength(1)
      const bound = f.session.stateRevision?.()
      writeFileSync(topic, 'Changed reference')
      const changed = f.session.stateRevision?.()
      expect(changed).not.toBe(bound)
      expect((await port.list()).paragraphs).toMatchObject([{ id, visibleText: null }])
      expect((await f.recall(2, 'kestrel', { includeUser: true })).hits).toEqual([])
      rmSync(topic)
      expect(f.session.stateRevision?.()).not.toBe(changed)
      expect((await port.list()).paragraphs).toMatchObject([{ id, visibleText: null }])
    },
  )

  it('answers the pinned query when another connection publishes after the initial view check', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const path = join(f.root, 'topic.md')
    await f.port(0).write(path, 'Old mountain')
    const pinned = f.store.files()
    const docsFor = (files: typeof pinned) =>
      readDocuments(
        files,
        new Map(files.map((entry) => [entry.path, buildView(entry, [], 'read')])),
        f.store.configuration(),
      )
    const writer = new SearchIndex(f.meta)
    clean.push(() => writer.close())
    const hits = f.internal.query('mountain', pinned, docsFor(pinned), () => {
      const live = docsFor(f.store.files())
      // Finish the competing publication after taking the initial live snapshot.
      if (live[0]?.file.hash === pinned[0]?.hash) {
        writeFileSync(path, 'New lake')
        writer.committed(docsFor(f.store.files()))
      }
      return live
    })
    expect(hits).toMatchObject([{ text: 'Old mountain' }])
    expect(writer.inspectIndexedChunks()).toMatchObject([{ text: 'New lake' }])
  })

  it.each(['workspace', 'user'] as const)(
    'keeps a renewed %s paragraph in the shared index',
    async (layer) => {
      let valid = false
      const registry: MemoryValidityView = {
        revision: () => String(valid),
        validity: () => (valid ? 'valid' : 'expired'),
      }
      const f = fixture(registry)
      await f.session.configure({ mode: 'auto', userEnabled: true })
      const root = layer === 'user' ? f.userRoot : f.root
      mkdirSync(root, { recursive: true })
      writeFileSync(
        join(root, 'MEMORY.md'),
        '<!-- refinement:r0000000001 -->\nKestrel\n<!-- /refinement:r0000000001 -->',
      )
      await f.session.snapshot(1)
      valid = true
      const renewed = openMemory({
        home: f.home,
        workspaceRoot: f.home,
        sessionKey: 'renewed',
        validity: registry,
        userValidity: registry,
      })
      clean.push(() => renewed.close?.())
      const options = { includeUser: true }
      const port = renewed.files(
        fallback,
        { sessionKey: 'renewed', turn: 1 },
        new AbortController().signal,
        outside,
      )
      expect((await port.recall?.({ query: 'kestrel', ...options }))?.hits).toMatchObject([{ layer }])
      using db = new DatabaseSync(join(root, 'meta', 'index.sqlite'))
      db.exec('BEGIN IMMEDIATE')
      expect((await f.recall(1, 'kestrel', options)).hits).toEqual([])
      db.exec('COMMIT')
      expect((await f.recall(1, 'kestrel', options)).hits).toEqual([])
      expect(db.prepare("SELECT text FROM chunks WHERE text LIKE '%Kestrel%'").all()).toHaveLength(1)
    },
  )

  it('withdraws user citations and advances deadlines across both layers during a turn', async () => {
    let now = Date.parse('2027-01-01T00:00:00Z')
    let cited = true
    const f = fixture(
      undefined,
      {
        revision: () => String(cited),
        validity: (id) => (id === 'r0000000001' || (cited && id === 'r0000000002') ? 'valid' : 'expired'),
      },
      () => now,
    )
    await f.session.configure({ mode: 'auto', userEnabled: true })
    mkdirSync(f.userRoot, { recursive: true })
    writeFileSync(
      join(f.userRoot, 'MEMORY.md'),
      [
        '<!-- refinement:r0000000001 -->\nManaged lesson\n\n<!-- expires_at: 2027-01-01T00:00:04Z -->\nHeron\n<!-- /refinement:r0000000001 -->',
        '<!-- refinement:r0000000003 -->\nUnverified lesson\n<!-- /refinement:r0000000003 -->',
        'Handwritten preference',
        'Kestrel citation <!-- ref:r0000000002 -->',
        '<!-- expires_at: tomorrow -->\nInvaliddeadline',
        '<!-- expires_at: 2027-01-01T00:00:01Z -->\nPeacock',
        '<!-- expires_at: 2027-01-01T00:00:03Z -->\nWagtail',
      ].join('\n\n'),
    )
    writeFileSync(join(f.root, 'MEMORY.md'), '<!-- expires_at: 2027-01-01T00:00:02Z -->\nPelican')
    const recall = async (query: string) => (await f.recall(1, query, { includeUser: true })).hits
    const first = await f.session.snapshot(1)
    expect(first?.content).toContain('Kestrel citation')
    expect(first?.content).not.toContain('Invaliddeadline')
    expect(await recall('kestrel')).toMatchObject([{ layer: 'user' }])
    expect(await recall('invaliddeadline')).toEqual([])
    cited = false
    expect(await recall('kestrel')).toEqual([])
    expect(await recall('peacock')).toHaveLength(1)
    now += 1000
    expect(await recall('peacock')).toEqual([])
    expect(await recall('pelican')).toHaveLength(1)
    now += 1000
    expect(await recall('pelican')).toEqual([])
    expect(await recall('wagtail')).toHaveLength(1)
    now += 1000
    expect(await recall('wagtail')).toEqual([])
    const next = await f.session.snapshot(2)
    expect(next?.content).not.toMatch(/Kestrel|Peacock|Wagtail|Invaliddeadline|Unverified lesson/u)
    expect(next?.content).toMatch(
      /Handwritten preference[\s\S]*Managed lesson[\s\S]*Heron\n\n\[1 task-experience paragraphs omitted/u,
    )
    expect(next?.revision).not.toBe(first?.revision)
    now += 1000
    const last = await f.session.snapshot(3)
    expect(last?.content).not.toContain('Heron')
    expect(last?.content).toContain('Managed lesson')
    expect(last?.revision).not.toBe(next?.revision)
  })

  it('omits outdated, empty and deleted topic summaries from eager, rebuilt and turn indexes', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const topic = join(f.root, 'deploy.md')
    const index = join(f.root, 'MEMORY.md')
    const monday = 'Deploy Monday. [[deploy.md]]'
    const thursday = 'Deploy Thursday. [[deploy.md]]'
    await f.port(0).write(topic, 'Original schedule')
    await f.port(0).write(index, monday + '\nIndependent note')
    expect((await f.recall(1, 'monday')).hits).toHaveLength(1)
    await f.port(1).write(topic, 'New schedule')
    expect(f.internal.queryIndex('monday')).toEqual([])
    await rebuildMemoryIndex(f.session)
    expect(f.internal.queryIndex('monday')).toEqual([])
    expect((await f.recall(2, 'monday')).hits).toEqual([])
    expect((await f.recall(2, 'independent')).hits).toMatchObject([{ lineStart: 2, lineEnd: 2 }])
    expect(await inspectMemoryConsistency(f.session, 2)).toMatchObject({ consistent: true })
    await f.port(2).replaceExact!(index, monday, thursday)
    expect((await f.recall(3, 'thursday')).hits).toMatchObject([{ text: expect.stringContaining(thursday) }])
    expect((await f.recall(3, 'monday')).hits).toEqual([])
    await f.port(3).write(topic, '')
    expect((await f.recall(3, 'thursday')).hits).toEqual([])
    rmSync(topic)
    expect((await f.recall(4, 'thursday')).hits).toEqual([])
    expect(Buffer.from(await f.port(4).read(index)).toString()).toContain(
      thursday + '\n[Summary of deploy.md removed: topic no longer exists]',
    )
  })

  it('transactionally repairs a version mismatch in place and releases the WAL on close', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const path = f.meta.pathOf('index.sqlite')
    expect(await inspectMemoryConsistency(f.session, 0)).toMatchObject({ consistent: true, indexIds: [] })
    expect(existsSync(path)).toBe(false)
    await f.port(1).write(join(f.root, 'topic.md'), 'green mountain')
    const identity = statSync(path)
    if (process.platform !== 'win32') expect(identity.mode & 0o777).toBe(0o600)
    const db = new DatabaseSync(path)
    db.exec("UPDATE meta SET value='outdated' WHERE key='tokenizer_version'")
    db.exec("UPDATE chunks SET text='obsolete'; BEGIN")
    const indexed = () => db.prepare('SELECT text FROM chunks').get()?.text
    expect(indexed()).toBe('obsolete')
    expect((await f.recall(2, 'green')).hits).toMatchObject([{ text: 'green mountain' }])
    expect(indexed()).toBe('obsolete')
    db.exec('COMMIT')
    expect(indexed()).toBe('green mountain')
    expect(statSync(path).ino).toBe(identity.ino)
    const files = f.store.files()
    const views = new Map(files.map((entry) => [entry.path, buildView(entry, [], 'read')]))
    f.internal.rebuildIndex(readDocuments(files, views, f.store.configuration()))
    expect(f.internal.inspectIndexedChunks()).toMatchObject([{ text: 'green mountain' }])
    f.internal.close()
    db.close()
    expect(existsSync(path + '-wal')).toBe(true)
    await f.session.close?.()
    expect(existsSync(path + '-wal')).toBe(false)
  })

  it('refuses disabled memory, unreadable file content and corrupt SQLite', async () => {
    const f = fixture()
    await expect(f.recall(1, 'test')).rejects.toMatchObject({ code: 'MEMORY_DISABLED' })
    await f.session.configure({ mode: 'auto' })
    writeFileSync(join(f.root, 'topic.md'), 'password=abcdefgh example')
    expect((await f.recall(2, 'example')).hits).toEqual([])
    const index = join(f.root, 'MEMORY.md')
    writeFileSync(index, '<!-- expires_at: 2000-01-01 -->\nRetired guidance\n\nVisible guidance')
    mkdirSync(f.userRoot, { recursive: true })
    writeFileSync(join(f.userRoot, 'MEMORY.md'), 'Lunar\nobservation\nnotes')
    await f.session.configure({ indexMaxLines: 2, userEnabled: true })
    expect((await f.session.snapshot(3))?.content).toContain('[User memory omitted:')
    await expect(f.port(3).read(index)).rejects.toMatchObject({ code: 'MEMORY_CONSOLIDATION_REQUIRED' })
    await f.session.configure({ indexMaxLines: 4 })
    rmSync(join(f.root, 'topic.md'))
    expect((await f.recall(3, 'lunar', { includeUser: true })).hits).toEqual([])
    expect((await f.recall(3, 'retired')).hits).toEqual([])
    await expect(f.port(3).read(index)).rejects.toMatchObject({ code: 'MEMORY_CONSOLIDATION_REQUIRED' })
    expect(Buffer.from(await f.port(4).read(index)).toString()).toContain('Visible guidance')
    expect((await f.recall(4, 'lunar', { includeUser: true })).hits).toHaveLength(1)
    const fresh = fixture()
    await fresh.session.configure({ mode: 'auto' })
    fresh.meta.ensureDir()
    writeFileSync(fresh.meta.pathOf('index.sqlite'), 'corrupt')
    await expect(fresh.recall(1, 'example')).rejects.toMatchObject({ code: 'MEMORY_RECALL_UNAVAILABLE' })
    await fresh.port(1).write(join(fresh.root, 'topic.md'), 'Example survives corruption')
    expect(readFileSync(fresh.meta.pathOf('audit.jsonl'), 'utf8')).toContain('"action":"commit"')
    await expect(rebuildMemoryIndex(fresh.session)).resolves.toEqual({ indexedEntries: 1 })
    expect((await fresh.recall(2, 'example')).hits).toHaveLength(1)
    // Only POSIX can remove the index while the session holds it open; Windows refuses to delete a
    // file SQLite has open, so there it cannot disappear under a running session.
    if (process.platform !== 'win32') rmSync(fresh.meta.pathOf('index.sqlite'))
    expect((await fresh.recall(3, 'example')).hits).toHaveLength(1)
    const schema = new DatabaseSync(fresh.meta.pathOf('index.sqlite'))
    try {
      schema.exec('ALTER TABLE meta RENAME COLUMN key TO broken')
    } finally {
      schema.close()
    }
    await expect(rebuildMemoryIndex(fresh.session)).resolves.toEqual({ indexedEntries: 1 })
    expect((await fresh.recall(4, 'example')).hits).toHaveLength(1)
  })

  it('splits paragraphs under their heading path without splitting a Unicode code point', () => {
    const entry = file('topic.md', '# title\n' + 'a'.repeat(599) + '🐕end\n\nnext')
    const chunks = chunkView(entry, buildView(entry, [], 'read'))
    expect(chunks.map((chunk) => chunk.text)).toEqual(['a'.repeat(599), '🐕end', 'next'])
    expect(chunks.map((chunk) => chunk.lineStart)).toEqual([2, 2, 4])
    expect(chunks.map((chunk) => chunk.title)).toEqual(['title', 'title', 'title'])
  })

  it.each([
    {
      name: 'headings without a body keep their own lines',
      content: '# A\n## B ##\n# C\nbody',
      chunks: [
        { text: '# A', lineStart: 1, lineEnd: 1 },
        { text: '## B ##', lineStart: 2, lineEnd: 2 },
        { text: 'body', lineStart: 4, lineEnd: 4, title: 'C' },
      ],
    },
    {
      name: 'a closing # run',
      content: '# 部署\n## 回滚 ##\n正文',
      chunks: [{ text: '正文', lineStart: 3, lineEnd: 3, title: '部署 / 回滚' }],
    },
    {
      name: 'an empty subheading',
      content: '# A\n##\nbody',
      chunks: [{ text: 'body', lineStart: 3, lineEnd: 3, title: 'A' }],
    },
    {
      name: 'an empty top heading',
      content: '# A\n#\nbody',
      chunks: [
        { text: '# A', lineStart: 1, lineEnd: 1 },
        { text: 'body', lineStart: 3, lineEnd: 3 },
      ],
    },
    {
      name: 'text before any heading and a # inside the heading text',
      content: 'intro\n\n  ### C# \t\nbody\n## Up\n\ntail',
      chunks: [
        { text: 'intro', lineStart: 1, lineEnd: 1 },
        { text: 'body', lineStart: 4, lineEnd: 4, title: 'C#' },
        { text: 'tail', lineStart: 7, lineEnd: 7, title: 'Up' },
      ],
    },
    {
      name: 'a # line inside a fenced code block is body text',
      content: '## Deploy\n```sh\n# install deps\npnpm i\n```\nafter',
      chunks: [
        { text: '```sh', lineStart: 2, lineEnd: 2, title: 'Deploy' },
        { text: '# install deps', lineStart: 3, lineEnd: 3, title: 'Deploy' },
        { text: 'pnpm i\n```\nafter', lineStart: 4, lineEnd: 6, title: 'Deploy' },
      ],
    },
    ...['```', '~~~', '`````', '~~~~~'].map((fence) => ({
      name: `a literal ${fence}sh inside a ${fence}text block`,
      content: `## Deploy\n${fence}text\n${fence}sh\n# sample\ncode\n${fence}\n## Operations\nguide`,
      chunks: [
        { text: `${fence}text\n${fence}sh`, lineStart: 2, lineEnd: 3, title: 'Deploy' },
        { text: '# sample', lineStart: 4, lineEnd: 4, title: 'Deploy' },
        { text: `code\n${fence}`, lineStart: 5, lineEnd: 6, title: 'Deploy' },
        { text: 'guide', lineStart: 8, lineEnd: 8, title: 'Operations' },
      ],
    })),
    {
      name: 'only a matching run long enough with a blank suffix closes an indented CRLF fence',
      content:
        '# Notes\r\n## Deploy\r\n   ~~~~~text\r\n  ~~~\r\n`````\r\n    ~~~~~\r\n ~~~~~~ \tinfo\r\n\r\n# sample\r\n  ~~~~~~ \t\r\n## Operations\r\nguide',
      chunks: [
        {
          text: '~~~~~text\r\n  ~~~\r\n`````\r\n    ~~~~~\r\n ~~~~~~ \tinfo',
          lineStart: 3,
          lineEnd: 7,
          title: 'Notes / Deploy',
        },
        { text: '# sample', lineStart: 9, lineEnd: 9, title: 'Notes / Deploy' },
        { text: '~~~~~~', lineStart: 10, lineEnd: 10, title: 'Notes / Deploy' },
        { text: 'guide', lineStart: 12, lineEnd: 12, title: 'Notes / Operations' },
      ],
    },
    {
      name: 'a nonbreaking space does not close a fence before EOF',
      content: '## Deploy\n ```\n````\u00a0\n# sample\n\ncode',
      chunks: [
        { text: '```\n````', lineStart: 2, lineEnd: 3, title: 'Deploy' },
        { text: '# sample', lineStart: 4, lineEnd: 4, title: 'Deploy' },
        { text: 'code', lineStart: 6, lineEnd: 6, title: 'Deploy' },
      ],
    },
    {
      name: 'a heading-only file',
      content: '# 仅有标题',
      chunks: [{ text: '# 仅有标题', lineStart: 1, lineEnd: 1 }],
    },
  ])('titles paragraphs with their heading path: $name', ({ content, chunks }) => {
    const entry = file('topic.md', content)
    expect(chunkView(entry, buildView(entry, [], 'read'))).toEqual(
      chunks.map((chunk) => ({ path: 'topic.md', ...chunk })),
    )
  })

  it('carries headings and fences across hidden lines and inserted notices using only visible raw text', () => {
    const content =
      '# Notes\n# Secret\n~~~\nVisible lighthouse\n```text\n```\n# sample\ncode\n# example\n```\n## Operations\nguide'
    const entry = file('topic.md', content)
    const view = buildView(
      entry,
      [
        {
          start: content.indexOf('# Secret'),
          end: content.indexOf('Visible'),
          appliesTo: 'both',
          reason: 'private',
          notice: '# Phantom\n~~~',
        },
        {
          start: content.indexOf('```\n'),
          end: content.indexOf('# sample'),
          appliesTo: 'both',
          reason: 'private',
        },
        {
          start: content.indexOf('code'),
          end: content.indexOf('# example'),
          appliesTo: 'note',
          reason: 'summary',
          readNotice: '```\n# Synthetic',
        },
      ],
      'read',
    )
    expect(view.content).toContain('# Phantom')
    expect(view.content).toContain('# Synthetic')
    expect(chunkView(entry, view)).toEqual([
      { path: 'topic.md', text: 'Visible lighthouse\n```text', lineStart: 4, lineEnd: 5, title: 'Notes' },
      { path: 'topic.md', text: '# sample', lineStart: 7, lineEnd: 7, title: 'Notes' },
      { path: 'topic.md', text: 'code', lineStart: 8, lineEnd: 8, title: 'Notes' },
      { path: 'topic.md', text: '# example', lineStart: 9, lineEnd: 9, title: 'Notes' },
      { path: 'topic.md', text: '```', lineStart: 10, lineEnd: 10, title: 'Notes' },
      { path: 'topic.md', text: 'guide', lineStart: 12, lineEnd: 12, title: 'Notes / Operations' },
    ])
  })

  it('recalls paragraphs by their heading path and returns hits without a title', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    await f.port(0).write(join(f.root, 'deploy.md'), '# 部署\n## 回滚\n正文')
    await f.port(0).write(join(f.root, 'heading.md'), '# 仅有标题')
    await f.port(0).write(join(f.root, 'lighthouse.md'), 'keeper rota')
    const titled = (await f.recall(1, '回滚')).hits
    expect(titled).toMatchObject([{ path: 'deploy.md', text: '正文', lineStart: 3, lineEnd: 3 }])
    expect(Object.keys(titled[0] ?? {}).sort()).toEqual([
      'layer',
      'lineEnd',
      'lineStart',
      'path',
      'score',
      'text',
    ])
    expect((await f.recall(1, '仅有标题')).hits).toMatchObject([{ path: 'heading.md', text: '# 仅有标题' }])
    expect((await f.recall(1, 'lighthouse')).hits).toMatchObject([
      { path: 'lighthouse.md', text: 'keeper rota' },
    ])
  })

  it('rebuilds an index chunked without heading paths once, then recalls without writing', async () => {
    const content = '# 部署\n## 回滚\n正文 rollback steps'
    const fresh = fixture()
    await fresh.session.configure({ mode: 'auto' })
    await fresh.port(0).write(join(fresh.root, 'deploy.md'), content)
    expect((await fresh.recall(1, 'rollback')).hits).toHaveLength(1)
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    await f.port(0).write(join(f.root, 'deploy.md'), content)
    expect((await f.recall(1, 'rollback')).hits).toHaveLength(1)
    const entry = f.store.files().find((candidate) => candidate.path === 'deploy.md')
    if (!entry) throw new Error('deploy.md was not written')
    const view = buildView(entry, [], 'read')
    // The fingerprint and chunks an index built before heading paths holds for this file.
    const old = hash(JSON.stringify([entry.hash, view.content, view.segments]))
    const db = new DatabaseSync(f.meta.pathOf('index.sqlite'))
    clean.push(() => db.close())
    rebuildAll(db, [
      {
        doc: 'deploy.md',
        fingerprint: old,
        chunks: [
          { text: '# 部署', lineStart: 1, lineEnd: 1 },
          { text: '## 回滚', lineStart: 2, lineEnd: 2 },
          { text: '正文 rollback steps', lineStart: 3, lineEnd: 3 },
        ],
      },
    ])
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('files',?)").run(
      JSON.stringify({ 'deploy.md': old }),
    )
    // An index from before heading paths records no chunking version.
    db.exec("DELETE FROM meta WHERE key='chunking'")
    expect(f.internal.inspectIndexedChunks()).toHaveLength(3)
    expect((await f.recall(2, '回滚')).hits).toMatchObject([{ text: '正文 rollback steps' }])
    expect(f.internal.inspectIndexedChunks()).toEqual(fresh.internal.inspectIndexedChunks())
    const note = lastRebuild(db)
    expect(note).toMatchObject({ reason: 'schema', docs: 1, chunks: 1 })
    expect(note).not.toHaveProperty('from')
    const version = () => db.prepare('PRAGMA data_version').get()?.data_version
    const before = version()
    for (let turn = 0; turn < 60; turn++) await f.recall(3, turn % 2 ? '回滚' : 'rollback')
    expect(version()).toBe(before)
  })

  it('records the cause of each rebuild and catches up an outside edit without one', async () => {
    const f = fixture()
    await f.session.configure({ mode: 'auto' })
    const path = join(f.root, 'topic.md')
    await f.port(0).write(path, 'green mountain')
    const db = new DatabaseSync(f.meta.pathOf('index.sqlite'))
    clean.push(() => db.close())
    const created = lastRebuild(db)
    expect(created).toMatchObject({ reason: 'new' })
    const entry = file('topic.md', '## Deploy\n```text\n```sh\n# sample\ncode\n```\n## Operations\nguide')
    writeFileSync(path, entry.content)
    expect((await f.recall(1, 'code')).hits).toMatchObject([{ text: 'code\n```', lineStart: 5, lineEnd: 6 }])
    expect(lastRebuild(db)).toEqual(created)

    const view = buildView(entry, [], 'read')
    const previous = 'heading-title-1'
    const fingerprint = hash(JSON.stringify([previous, entry.hash, view.content, view.segments]))
    rebuildAll(db, [
      {
        doc: entry.path,
        fingerprint,
        chunks: [
          { text: '```text\n```sh', lineStart: 2, lineEnd: 3, title: 'Deploy' },
          { text: 'code\n```', lineStart: 5, lineEnd: 6, title: 'sample' },
          { text: '## Operations', lineStart: 7, lineEnd: 7, title: 'sample' },
          { text: 'guide', lineStart: 8, lineEnd: 8, title: 'sample' },
        ],
      },
    ])
    const update = db.prepare('UPDATE meta SET value=? WHERE key=?')
    update.run(previous, 'chunking')
    update.run(JSON.stringify({ [entry.path]: fingerprint }), 'files')
    expect(f.internal.queryIndex('sample')).toHaveLength(3)
    expect((await f.recall(2, 'operations')).hits).toMatchObject([
      { text: 'guide', lineStart: 8, lineEnd: 8 },
    ])
    expect(lastRebuild(db)).toMatchObject({ reason: 'schema', from: previous, docs: 1, chunks: 4 })
    expect(db.prepare("SELECT value FROM meta WHERE key='chunking'").get()?.value).toBe('heading-title-2')
    const version = () => db.prepare('PRAGMA data_version').get()?.data_version
    const before = version()
    expect((await f.recall(3, 'sample')).hits).toMatchObject([{ text: '# sample', lineStart: 4, lineEnd: 4 }])
    expect(version()).toBe(before)
    expect(readFileSync(path, 'utf8')).toBe(entry.content)

    db.exec("DELETE FROM meta WHERE key='files'")
    expect((await f.recall(4, 'operations')).hits).toMatchObject([{ text: 'guide' }])
    expect(lastRebuild(db)).toMatchObject({ reason: 'new', docs: 1, chunks: 4 })
    expect(await rebuildMemoryIndex(f.session)).toEqual({ indexedEntries: 4 })
    expect(lastRebuild(db)).toMatchObject({ reason: 'explicit', docs: 1, chunks: 4 })
  })
})
