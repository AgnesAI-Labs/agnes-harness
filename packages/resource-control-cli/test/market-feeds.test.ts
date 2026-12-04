import { describe, expect, it } from 'vitest'
import { createSkillFeed } from '../src/skill-feed.js'

describe('createSkillFeed', () => {
  it('parses skills-manifest.json with archive URLs and preserves previous entries on outage', async () => {
    let calls = 0
    let fail = false
    const fetcher: typeof fetch = async () => {
      calls++
      if (fail) throw new Error('network down')
      return new Response(
        JSON.stringify({
          skills: [
            {
              id: 'paper-notes',
              name: 'paper-notes',
              name_zh: '论文精读笔记',
              description: 'Read papers',
              description_zh: '论文精读',
              category: 'education',
              category_name: 'Education',
              category_name_zh: '教育科研',
              hasSupporting: true,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const feed = createSkillFeed('https://agnescode.agnes-ai.com', fetcher)
    const first = await feed.readWithStatus()
    expect(first.status).toBe('ok')
    expect(first.entries[0]?.source).toEqual({
      type: 'url',
      ref: 'url:https://agnescode.agnes-ai.com/skills-data-zips/paper-notes.zip',
    })
    expect(calls).toBe(1)

    const cached = await feed.readWithStatus()
    expect(cached.status).toBe('ok')
    expect(calls).toBe(1)

    fail = true
    const failed = await feed.readWithStatus(true)
    expect(failed.status).toBe('failed')
    expect(failed.entries).toHaveLength(1)
    expect(calls).toBe(2)
  })
})
