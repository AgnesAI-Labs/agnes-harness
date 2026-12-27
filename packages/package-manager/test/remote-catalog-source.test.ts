import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSkillBundlePath } from '@agnes/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { extractPluginArchive } from '../src/plugin-archives.js'
import {
  DEFAULT_REMOTE_CATALOG_BASE,
  marketplaceSkillDocument,
  REMOTE_CATALOG_BASE_ENV,
  remoteCatalogBase,
} from '../src/remote-catalog-source.js'
import { selectSkillSource } from '../src/skill-source.js'
import { fetchSource, parseSource } from '../src/sources.js'

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildStoredZip(files: Readonly<Record<string, string>>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8')
    const data = Buffer.from(content, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    locals.push(local, nameBytes, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE((0x81a4 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, end])
}

const dirs: string[] = []
afterEach(() => {
  delete process.env[REMOTE_CATALOG_BASE_ENV]
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('remote-catalog-source', () => {
  it('resolves explicit base, environment override, blank disable and production default', () => {
    expect(remoteCatalogBase(undefined)).toBe(DEFAULT_REMOTE_CATALOG_BASE)
    expect(DEFAULT_REMOTE_CATALOG_BASE).toBe('https://agnescode.agnes-ai.com')
    process.env[REMOTE_CATALOG_BASE_ENV] = 'https://agnescode-test.agnes-ai.cn'
    expect(remoteCatalogBase(undefined)).toBe('https://agnescode-test.agnes-ai.cn')
    expect(remoteCatalogBase('  https://custom.example  ')).toBe('https://custom.example')
    expect(remoteCatalogBase('')).toBe('')
    expect(marketplaceSkillDocument('')).toBeUndefined()
  })

  it('reads skills-manifest.json over HTTP with redirect disabled and size cap', async () => {
    const requested: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      requested.push(String(input))
      expect(init?.redirect).toBe('error')
      const body = JSON.stringify({ skills: [{ id: 'demo', name: 'demo', description: 'Demo skill' }] })
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const readSkills = marketplaceSkillDocument('https://agnescode.agnes-ai.com', fetcher)
    expect(readSkills).toBeDefined()
    await expect(readSkills?.(new AbortController().signal)).resolves.toEqual({
      skills: [{ id: 'demo', name: 'demo', description: 'Demo skill' }],
    })
    expect(requested).toEqual(['https://agnescode.agnes-ai.com/skills-manifest.json'])
  })

  it('supports file: directory mirrors and rejects invalid URLs with credentials or query on skill feed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-remote-catalog-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'skills-manifest.json'), JSON.stringify({ skills: [] }))
    const readSkills = marketplaceSkillDocument(`file:${dir}`)
    expect(readSkills).toBeDefined()
    await expect(readSkills?.(new AbortController().signal)).resolves.toEqual({ skills: [] })

    expect(marketplaceSkillDocument('https://user:pass@example.com')).toBeUndefined()
    expect(marketplaceSkillDocument('https://example.com?token=1')).toBeUndefined()
  })

  it('extracts a package.json-free skill zip archive and accepts published market frontmatter and Unicode asset paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-skill-zip-'))
    dirs.push(dir)
    const archive = join(dir, 'demo-skill.zip')
    writeFileSync(
      archive,
      buildStoredZip({
        'demo-skill/SKILL.md': [
          '---',
          'name: demo-skill',
          'name_zh: 示例技能',
          'description: Demo published skill',
          'description_zh: 线上市场技能示例',
          'category: productivity',
          'category_name: Productivity',
          'category_name_zh: 办公效率',
          'examples_zh:',
          '  - 帮我整理周报',
          '---',
          'Body instructions.',
        ].join('\n'),
        'demo-skill/references/模板.md': '# 模板',
      }),
    )
    const into = join(dir, 'staged')
    const fetched = await fetchSource(parseSource(`file:${archive.replaceAll('\\', '/')}`), into, {
      cwd: dir,
      contentOnly: true,
    })
    expect(readFileSync(join(fetched.dir, 'SKILL.md'), 'utf8')).toContain('name_zh: 示例技能')
    const selected = selectSkillSource(fetched.dir)
    expect(selected.reason).toBeUndefined()
    expect(selected.directory).toBeTruthy()
    expect(isSkillBundlePath('references/模板.md')).toBe(true)
    expect(isSkillBundlePath('references/../escape.md')).toBe(false)
    expect(isSkillBundlePath('notes/Quick Start (中文).md')).toBe(true)
    expect(isSkillBundlePath('My Notes (1).vue')).toBe(true)
    expect(isSkillBundlePath('file .md')).toBe(false)
    expect(isSkillBundlePath(' leading.md')).toBe(false)
    expect(isSkillBundlePath('trailing.md ')).toBe(false)
    expect(isSkillBundlePath('.hidden.md')).toBe(false)
    expect(isSkillBundlePath('hidden.md.')).toBe(false)
    // Non-contentOnly plugin extraction still requires package.json.
    await expect(
      fetchSource(parseSource(`file:${archive.replaceAll('\\', '/')}`), join(dir, 'as-plugin'), { cwd: dir }),
    ).rejects.toThrow(/Archive is unsafe or unsupported/)
  })

  it.each([
    ['Readme', 'Readme'],
    ['file', 'file/child'],
    ['dir/child', 'dir'],
    ['Readme', 'README'],
    ['café/a', 'cafe\u0301/b'],
  ])('requires portable archive paths for %s and %s', async (one, two) => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-archive-names-'))
    dirs.push(dir)
    const archive = join(dir, 'fixture.tar')
    writeFileSync(archive, 'tar fixture')
    const exec = async (_command: string, args: readonly string[]) => ({
      stdout: args.includes('-tf')
        ? [one, two].join('\n')
        : [one, two].map((name) => `-rw-r--r-- 0/0 1 2026-01-01 00:00 ${name}`).join('\n'),
    })
    await expect(
      extractPluginArchive(archive, join(dir, 'out'), exec, undefined, true),
    ).rejects.toMatchObject({ code: 'E_PACKAGE_SOURCE' })
  })

  it('preserves filesystem busy errors during archive extraction instead of misreporting invalid archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-archive-busy-'))
    dirs.push(dir)
    const archive = join(dir, 'demo.tar.gz')
    writeFileSync(archive, 'not-a-zip')
    await expect(
      extractPluginArchive(
        archive,
        join(dir, 'into'),
        async () => {
          throw Object.assign(new Error('EBUSY: file locked'), { code: 'EBUSY' })
        },
        undefined,
        true,
      ),
    ).rejects.toMatchObject({ code: 'EBUSY' })
  })
})
