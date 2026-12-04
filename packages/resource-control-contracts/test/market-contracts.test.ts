import { describe, expect, it } from 'vitest'
import { isSkillFeedEntry, parseSkillFeed, publishedSkillArchiveSource } from '../src/skill-feed.js'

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
