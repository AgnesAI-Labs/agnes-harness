import type { Component } from '../component.js'
import type { ThemedAnsi } from '../theme.js'

const height = Symbol('messageHeight')
type Message = Component & {
  [height]?: {
    owner: Component
    render: Component['render']
    ansi: ThemedAnsi
    measure(width: number): number
    thoughts: Thoughts | undefined
    memo:
      | {
          width: number
          revision: number | undefined
          raw: boolean | undefined
          expanded: boolean | undefined
          thinking: string | undefined
          rows: number
        }
      | undefined
  }
}

type Thoughts = { mode: { expanded: boolean }; node: { thinking?: string | undefined } }

export function trackHeight(
  view: Component,
  ansi: ThemedAnsi,
  measure: (width: number) => number,
  thoughts?: Thoughts,
): void {
  Object.defineProperty(view, height, {
    value: { owner: view, render: view.render, ansi, measure, thoughts, memo: undefined },
  })
}

export function clearHeight(view: Message): void {
  const state = view[height]
  if (state) state.memo = undefined
}

export function messageHeight(view: Message, width: number): number | undefined {
  const state = view[height]
  if (!state || state.owner !== view || state.render !== view.render) return undefined
  const { revision, raw } = state.ansi
  const expanded = state.thoughts?.mode.expanded
  const thinking = state.thoughts?.node.thinking
  const memo = state.memo
  if (
    memo &&
    memo.width === width &&
    memo.revision === revision &&
    memo.raw === raw &&
    memo.expanded === expanded &&
    memo.thinking === thinking
  )
    return memo.rows
  const rows = state.measure(width)
  state.memo = { width, revision, raw, expanded, thinking, rows }
  return rows
}
