import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createUsageStorageBudget } from '../src/usage-budget.js'
import { openUsageControl } from '../src/usage-control.js'
import { privateTempRoot } from './fixtures/private-temp.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const open = (directory: string) =>
  openUsageControl({ directory, budget: createUsageStorageBudget(), signal: new AbortController().signal })

it('appends no row for a value the key already holds, before or after reopening', async () => {
  const root = privateTempRoot('agh-usage-control-')
  roots.push(root)
  const directory = join(root, 'control'),
    journal = join(directory, 'control-v1-0000000001.jsonl')
  const control = await open(directory)
  await control.set('session/a', { state: 'active', head: 3 })
  await control.set('session/a', { state: 'active', head: 3 })
  await control.set('tombstone', null)
  await control.set('tombstone', null)
  // Same JSON value, different text: key order is part of the row, so this one is written.
  await control.set('session/a', { head: 3, state: 'active' })
  await control.close()
  const rows = [
    '{"key":"session/a","value":{"state":"active","head":3}}',
    '{"key":"tombstone","value":null}',
    '{"key":"session/a","value":{"head":3,"state":"active"}}',
  ]
  expect(await readFile(journal, 'utf8')).toBe(`${rows.join('\n')}\n`)
  const reopened = await open(directory)
  await reopened.set('session/a', { head: 3, state: 'active' })
  await reopened.set('session/a', { head: 4, state: 'active' })
  await reopened.set('session/a', { head: 3, state: 'active' })
  expect(await reopened.get('session/a')).toEqual({ head: 3, state: 'active' })
  await reopened.close()
  expect(await readFile(journal, 'utf8')).toBe(
    `${[...rows, '{"key":"session/a","value":{"head":4,"state":"active"}}', rows[2]].join('\n')}\n`,
  )
})
