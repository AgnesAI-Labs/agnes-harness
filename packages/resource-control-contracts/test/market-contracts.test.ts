import { describe, expect, it } from 'vitest'
import { isMcpMarketEntry, parseMcpMarket } from '../src/mcp-market.js'
import { isSkillFeedEntry, parseSkillFeed, publishedSkillArchiveSource } from '../src/skill-feed.js'

describe('parseMcpMarket', () => {
  it('filters built-in servers, validates transports and preserves bilingual metadata and recommend_cards', () => {
    const parsed = parseMcpMarket([
      { id: 'developer', name: 'Developer', is_builtin: true, command: 'builtin' },
      {
        id: 'fetch',
        name: 'Fetch',
        description: 'Web content fetching',
        description_zh: '网页内容抓取',
        command: 'uvx mcp-server-fetch',
        category: 'business',
        category_name: 'Business Operations',
        category_name_zh: '商业运营',
        recommend_cards: ['plugin-business'],
        sort: 1,
        environmentVariables: [],
      },
      {
        id: 'apify',
        name: 'Apify',
        description: 'Run actors',
        command: 'npx -y "@apify/actors-mcp-server"',
        environmentVariables: [
          { name: 'APIFY_TOKEN', description: 'Token', description_zh: '令牌', required: true },
        ],
      },
      {
        id: 'bad-secret-url',
        name: 'Bad',
        url: 'https://example.com/mcp?api_key=leak',
      },
      {
        id: 'remote-ok',
        name: 'Remote',
        url: 'https://mcp.example.com/mcp',
        show_install_link: false,
      },
    ])

    expect(parsed.map((item) => item.id)).toEqual(['fetch', 'apify', 'remote-ok'])
    expect(parsed[0]).toMatchObject({
      id: 'fetch',
      transport: { kind: 'stdio', executable: 'uvx', args: ['mcp-server-fetch'] },
      description: { en: 'Web content fetching', 'zh-CN': '网页内容抓取' },
      category: 'business',
      categoryLabel: { en: 'Business Operations', 'zh-CN': '商业运营' },
      recommendCards: ['plugin-business'],
      sort: 1,
    })
    expect(parsed[1]?.transport).toEqual({
      kind: 'stdio',
      executable: 'npx',
      args: ['-y', '@apify/actors-mcp-server'],
    })
    expect(parsed[2]?.showInstallLink).toBe(false)
    expect(parsed.every((item) => isMcpMarketEntry(item))).toBe(true)
  })
})

describe('parseSkillFeed', () => {
  it('parses skills-manifest payload, attaches skills-data-zips source and validates entries', () => {
    const manifest = new URL('https://agnescode.agnes-ai.com/skills-manifest.json')
    const parsed = parseSkillFeed(
      {
        skills: [
          {
            id: 'acquire-codebase-knowledge',
            name: 'acquire-codebase-knowledge',
            name_zh: '代码库摸底',
            description: 'Map a codebase',
            description_zh: '接手陌生仓库先整体走一遍',
            category: 'development',
            category_name: 'Developer Tools',
            category_name_zh: '开发工具',
            version: '1.0',
            hasSupporting: true,
            supportingFiles: ['scripts/scan.py'],
            examples: ['Map this codebase'],
            examples_zh: ['帮我摸清这个代码库'],
          },
          { id: 'acquire-codebase-knowledge', name: 'duplicate' },
          { id: 'INVALID ID', name: 'bad' },
        ],
      },
      (id) => publishedSkillArchiveSource(id, manifest),
    )

    expect(parsed).toHaveLength(1)
    expect(parsed[0]).toMatchObject({
      id: 'acquire-codebase-knowledge',
      nameZh: '代码库摸底',
      category: 'development',
      categoryLabel: { en: 'Developer Tools', 'zh-CN': '开发工具' },
      source: {
        type: 'url',
        ref: 'url:https://agnescode.agnes-ai.com/skills-data-zips/acquire-codebase-knowledge.zip',
      },
      supportingFiles: ['scripts/scan.py'],
      examplesZh: ['帮我摸清这个代码库'],
    })
    expect(isSkillFeedEntry(parsed[0])).toBe(true)
  })
})
