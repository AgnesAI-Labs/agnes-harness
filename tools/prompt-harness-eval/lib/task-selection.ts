import { readFileSync } from 'node:fs'
import { type Benchmark, benchmarks, idOf, json, manifestPath } from './scored-items.js'

export const runModes = ['compare', 'controls', 'smoke', 'full', 'baseline']

export function selectSuite(suite: string, mode?: string) {
  const list =
    suite === 'memory'
      ? []
      : ['all', 'prompt-focus'].includes(suite)
        ? [...benchmarks]
        : suite.split(',').map((s) => (s === 'ifeval-tools' ? 'ifeval' : s))
  if (list.some((s) => !benchmarks.includes(s as Benchmark)) || new Set(list).size !== list.length)
    throw new Error('Invalid suite ' + suite)
  const suites = list as Benchmark[]
  const limit = mode === 'smoke' ? 1 : undefined
  const toolKeys = suite.split(',').includes('ifeval-tools') ? ['127', '331', '1000', '201'] : undefined
  return { suites, limit, toolKeys }
}

export function selectedTaskIds(bench: Benchmark, { limit, toolKeys }: ReturnType<typeof selectSuite>) {
  const path = manifestPath(bench)
  const ids = (
    path.endsWith('.jsonl')
      ? readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : json(path).tasks
  ).map(idOf) as string[]
  const selected = bench === 'ifeval' && toolKeys ? ids.filter((id) => toolKeys.includes(id)) : ids
  return selected.slice(0, limit)
}
