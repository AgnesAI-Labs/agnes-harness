import {
  Button,
  type FileMention,
  fileMentionBlock,
  fileMentionIcon,
  fileMentionOf,
  Icon,
} from '@agnes/web-ui'
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { Translate } from '../locales/index.js'
import type { ComposerDraftReferences } from './contracts.js'

/** A mention as the draft holds it: its chip reads `@label` in the text. */
export type DraftMention = FileMention & { label: string }
export type MentionToken = { start: number; end: number; mention: DraftMention }

/** Characters that continue a name; a token must not run on into them. */
const NAME_CHAR = /[\p{L}\p{M}\p{N}_.+[\]\-/\\]/uy

/** Where each mention's `@label` stands in the draft, in text order, never overlapping. */
export function mentionTokens(draft: string, mentions: readonly DraftMention[]): MentionToken[] {
  const found: MentionToken[] = []
  // Longer labels first, so `@a.md` inside `@a.md.bak` is not mistaken for the shorter one.
  for (const mention of [...mentions].sort((a, b) => b.label.length - a.label.length)) {
    const token = `@${mention.label}`
    let at = draft.indexOf(token)
    while (at >= 0) {
      const end = at + token.length
      const free = !found.some((other) => at < other.end && end > other.start)
      NAME_CHAR.lastIndex = end
      if (free && !NAME_CHAR.test(draft)) found.push({ start: at, end, mention })
      at = draft.indexOf(token, at + 1)
    }
  }
  return found.sort((a, b) => a.start - b.start)
}

type DraftFiles = ComposerDraftReferences['files']

function pathSegments(path: string): string[] {
  return path.split(/[\\/]/u).filter(Boolean)
}

/** A label no other mention uses: the name, then as much of the path as tells them apart. */
function labelFor(mention: FileMention, used: ReadonlySet<string>): string {
  const segments = pathSegments(mention.path)
  for (let count = 1; count <= segments.length; count++) {
    const label = count === 1 ? mention.name : segments.slice(-count).join('/')
    if (!used.has(label)) return label
  }
  return mention.path
}

function validLabel(mention: FileMention, label: string): boolean {
  if (label === mention.name || label === mention.path) return true
  const count = label.split('/').length
  return count >= 2 && pathSegments(mention.path).slice(-count).join('/') === label
}

function rebuildMentions(files: DraftFiles, current: readonly DraftMention[] = []): DraftMention[] {
  // Text order can differ from selection order: reserve saved labels before naming legacy entries.
  const used = new Set(current.map((item) => item.label))
  const saved = files.map((file) => {
    const { label } = file
    if (typeof label !== 'string' || !label || used.has(label) || !validLabel(file, label)) return undefined
    used.add(label)
    return label
  })
  return files.map((file, index) => {
    const label = saved[index] ?? labelFor(file, used)
    used.add(label)
    return { ...file, label }
  })
}

/** Match each saved path to its first possible token, skipping unrelated typed text. */
function orderedLabels(files: DraftFiles, labels: string[]): string[] {
  const matched: string[] = []
  for (const label of labels) {
    const file = files[matched.length]
    if (!file) break
    if (validLabel(file, label)) matched.push(label)
  }
  return matched
}

/** Older drafts saved paths in first-token order, without the labels chosen at insertion. */
function recoverDraftLabels(files: DraftFiles, draft: string | null) {
  if (!files.length || !draft?.includes('@')) return { files, reselect: false }

  // Only consider labels the picker could have assigned to a path already in the draft.
  const candidates = new Map<string, number[]>()
  const explicit = new Map<string, number>()
  const add = (label: string, index: number) => {
    if (!draft.includes(`@${label}`)) return
    const matching = candidates.get(label)
    if (matching) matching.push(index)
    else candidates.set(label, [index])
  }
  for (const [index, file] of files.entries()) {
    if (file.label && validLabel(file, file.label)) {
      if (!explicit.has(file.label)) explicit.set(file.label, index)
      continue
    }
    add(file.name, index)
    const segments = pathSegments(file.path)
    for (let count = 2; count <= segments.length; count++) {
      const label = segments.slice(-count).join('/')
      if (label.length >= draft.length) break
      add(label, index)
    }
    if (file.path !== segments.join('/') && file.path !== file.name) add(file.path, index)
  }
  // Scan explicit labels as well, so an overlapping legacy token cannot claim them.
  const representatives = new Map([...candidates].map(([label, indexes]) => [label, indexes[0]]))
  for (const [label, index] of explicit) representatives.set(label, index)
  const tokens = mentionTokens(
    draft,
    [...representatives].flatMap(([label, index]) => {
      const file = index === undefined ? undefined : files[index]
      return file ? [{ ...file, label }] : []
    }),
  )
  const labels = [...new Set(tokens.map(({ mention }) => mention.label))]
  const first = explicit.size ? [] : orderedLabels(files, labels)
  if (first.length === files.length) {
    // The earliest and latest matches bound every valid assignment in the old writer's order.
    const last = orderedLabels([...files].reverse(), [...labels].reverse()).reverse()
    const restored = files.flatMap((file, index): DraftFiles => {
      const label = first[index]
      if (label && label === last[index]) return [{ ...file, label }]
      return candidates.get(file.name)?.length === 1 ? [{ ...file, label: file.name }] : []
    })
    return { files: restored, reselect: restored.length !== files.length }
  }

  // After a partial edit, only a label which identifies one path independently can be restored.
  const recovered = new Map<number, string>([...explicit].map(([label, index]) => [index, label]))
  let reselect = false
  for (const label of labels) {
    if (explicit.has(label)) continue
    const matching = candidates.get(label) ?? []
    const index = matching[0]
    if (matching.length > 1) reselect = true
    else if (index !== undefined && !recovered.has(index)) recovered.set(index, label)
  }
  return {
    files: files.flatMap((file, index): DraftFiles => {
      const label = recovered.get(index)
      return label ? [{ ...file, label }] : []
    }),
    reselect,
  }
}

function sameMentions(current: readonly DraftMention[], files: DraftFiles): boolean {
  return (
    current.length === files.length &&
    current.every((mention, index) => {
      const file = files[index]
      return (
        file &&
        mention.path === file.path &&
        mention.name === file.name &&
        mention.directory === file.directory &&
        mention.label === (file.label ?? file.name)
      )
    })
  )
}

/** Keep inline reference blocks visually distinct without shifting their overlay away from the textarea caret. */
function spacingBefore(text: string): string {
  if (!text) return ''
  const existing = /[ \t]*$/u.exec(text)?.[0].length ?? 0
  return ' '.repeat(Math.max(0, 2 - existing))
}

function spacingAfter(text: string): string {
  const existing = /^[ \t]*/u.exec(text)?.[0].length ?? 0
  return ' '.repeat(Math.max(0, 2 - existing))
}

/**
 * The files and folders the draft names. A mention lives in the text as `@label` and is sent as a
 * `resource_link` beside it; deleting its text drops it, and Backspace or Delete takes it whole.
 */
export function useFileMentions({
  prompt,
  draftRef,
  editDraft,
  initial = [],
}: {
  prompt: RefObject<HTMLTextAreaElement | null>
  draftRef: RefObject<string>
  editDraft(start: number, end: number, text: string): void
  initial?: DraftFiles
}) {
  const [restored] = useState(() => recoverDraftLabels(initial, draftRef.current))
  const [mentions, setMentions] = useState<readonly DraftMention[]>(() => rebuildMentions(restored.files))
  const [reselect, setReselect] = useState(restored.reselect)
  // A rejected send returns these exact blocks, without putting draft labels on the wire.
  const [localMentions] = useState(() => new WeakMap<object, DraftMention>())
  const mentionsRef = useRef(mentions)
  mentionsRef.current = mentions
  const publish = useCallback((next: readonly DraftMention[]) => {
    mentionsRef.current = next
    setMentions(next)
  }, [])

  const insert = useCallback(
    (mention: FileMention, range?: { start: number; end: number }) => {
      setReselect(false)
      const current = mentionsRef.current
      const known = current.find((item) => item.path === mention.path)
      const entry = known ?? {
        ...mention,
        label: labelFor(mention, new Set(current.map((item) => item.label))),
      }
      if (!known) publish([...current, entry])
      const draft = draftRef.current ?? ''
      const input = prompt.current
      const start = range?.start ?? (input ? input.selectionStart : draft.length)
      const end = range?.end ?? (input ? input.selectionEnd : draft.length)
      const before = draft.slice(0, start)
      const after = draft.slice(end)
      const text = `${spacingBefore(before)}@${entry.label}${spacingAfter(after)}`
      editDraft(start, end, text)
    },
    [draftRef, editDraft, prompt, publish],
  )

  /** The links to send with the draft: one per mention still in the text, in text order. */
  const blocks = useCallback(
    (tokens: readonly MentionToken[]) => {
      const seen = new Set<string>()
      return tokens.flatMap(({ mention }) => {
        if (seen.has(mention.path)) return []
        seen.add(mention.path)
        const block = fileMentionBlock(mention)
        if (mention.label !== mention.name) localMentions.set(block, mention)
        return [block]
      })
    },
    [localMentions],
  )

  /** Take back the mentions among restored blocks; the rest are attachments. */
  const restore = useCallback(
    <T extends Parameters<typeof fileMentionOf>[0]>(restored: readonly T[]) => {
      const rest: T[] = []
      const current = mentionsRef.current
      const seen = new Set(current.map((item) => item.path))
      const files: DraftFiles[number][] = []
      for (const block of restored) {
        const saved = localMentions.get(block)
        const expected = saved && fileMentionBlock(saved)
        const mention =
          expected &&
          block.type === expected.type &&
          block.uri === expected.uri &&
          block.name === expected.name &&
          block.mimeType === expected.mimeType
            ? saved
            : fileMentionOf(block)
        if (!mention) {
          rest.push(block)
          continue
        }
        if (seen.has(mention.path)) continue
        seen.add(mention.path)
        files.push(mention)
      }
      if (files.length) publish([...current, ...rebuildMentions(files, current)])
      return rest
    },
    [localMentions, publish],
  )

  const clear = useCallback(() => {
    setReselect(false)
    if (mentionsRef.current.length > 0) publish([])
  }, [publish])
  const replace = useCallback(
    (next: DraftFiles) => {
      const current = mentionsRef.current
      const { files, reselect } = recoverDraftLabels(next, draftRef.current)
      setReselect(reselect)
      if (sameMentions(current, files)) return
      const rebuilt = rebuildMentions(files)
      if (!sameMentions(current, rebuilt)) publish(rebuilt)
    },
    [draftRef, publish],
  )

  /** Reference tokens are atomic: delete and left/right navigation never leave the caret inside one. */
  const keydown = useCallback(
    (event: { key: string; preventDefault(): void; isComposing?: boolean }) => {
      const input = prompt.current
      if (!input || event.isComposing || input.selectionStart !== input.selectionEnd) return
      const caret = input.selectionStart
      const tokens = mentionTokens(draftRef.current ?? '', mentionsRef.current)
      const token = tokens.find((item) =>
        event.key === 'ArrowLeft' || event.key === 'Backspace'
          ? caret > item.start && caret <= item.end
          : event.key === 'ArrowRight' || event.key === 'Delete'
            ? caret >= item.start && caret < item.end
            : false,
      )
      if (!token) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        const position = event.key === 'ArrowLeft' ? token.start : token.end
        input.setSelectionRange(position, position)
        return
      }
      if (event.key !== 'Backspace' && event.key !== 'Delete') return
      event.preventDefault()
      editDraft(token.start, token.end, '')
    },
    [draftRef, editDraft, prompt],
  )

  const remove = useCallback(
    (token: MentionToken) => {
      editDraft(token.start, token.end, '')
    },
    [editDraft],
  )

  /** Immediate snapshot for host persistence during the same event that inserts a mention. */
  const snapshot = useCallback(() => mentionsRef.current, [])

  return { mentions, reselect, snapshot, insert, blocks, restore, clear, replace, keydown, remove }
}

/** Text styles the overlay copies so its glyphs land exactly on the textarea's. */
const MIRRORED = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'fontFeatureSettings',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'tabSize',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'boxSizing',
  'direction',
] as const

/**
 * Chips drawn over the textarea where its mentions stand. The overlay repeats the draft with the
 * textarea's own text metrics, so each chip covers exactly its `@label`: the `@` gives way to the
 * file's type icon. Typing and the caret stay the textarea's; the chips only take the pointer.
 */
export function FileMentionLayer({
  prompt,
  draft,
  tokens,
  remove,
  t,
}: {
  prompt: RefObject<HTMLTextAreaElement | null>
  draft: string
  tokens: readonly MentionToken[]
  remove(token: MentionToken): void
  t: Translate
}) {
  const layer = useRef<HTMLDivElement>(null)
  const text = useRef<HTMLDivElement>(null)
  const [, relayout] = useState(0)
  useLayoutEffect(() => {
    const input = prompt.current
    const box = layer.current
    const inner = text.current
    if (!input || !box || !inner || tokens.length === 0) return
    const place = () => {
      const host = box.offsetParent as HTMLElement | null
      const at = input.getBoundingClientRect()
      const origin = host?.getBoundingClientRect() ?? { left: 0, top: 0 }
      box.style.left = `${at.left - origin.left}px`
      box.style.top = `${at.top - origin.top}px`
      box.style.width = `${at.width}px`
      box.style.height = `${at.height}px`
      const style = getComputedStyle(input)
      for (const name of MIRRORED) inner.style[name] = style[name]
      // The textarea's scrollbar narrows its text; the copy wraps at the same width.
      inner.style.width = `${input.clientWidth + Number.parseFloat(style.borderLeftWidth || '0') + Number.parseFloat(style.borderRightWidth || '0')}px`
      inner.style.transform = `translateY(${-input.scrollTop}px)`
    }
    place()
    input.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
    observer?.observe(input)
    return () => {
      input.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
      observer?.disconnect()
    }
  })
  if (tokens.length === 0) return null
  const pieces: Array<{ start: number; text: string } | MentionToken> = []
  let at = 0
  for (const token of tokens) {
    if (token.start > at) pieces.push({ start: at, text: draft.slice(at, token.start) })
    pieces.push(token)
    at = token.end
  }
  pieces.push({ start: at, text: draft.slice(at) })
  return (
    <div ref={layer} className="composer-mention-layer" aria-hidden="true" data-testid="file-mention-layer">
      <div ref={text} className="composer-mention-text">
        {pieces.map((piece) =>
          'text' in piece ? (
            <span key={`text:${piece.start}`}>{piece.text}</span>
          ) : (
            // biome-ignore lint/a11y/noStaticElementInteractions: a pointer convenience over the textarea, which owns the keyboard.
            <span
              key={`mention:${piece.start}`}
              className="composer-mention"
              data-testid="composer-file-mention"
              data-directory={piece.mention.directory || undefined}
              title={piece.mention.path}
              onMouseDown={(event) => {
                // A press on the chip puts the caret after it, as if the chip were one character.
                event.preventDefault()
                const input = prompt.current
                input?.focus()
                input?.setSelectionRange(piece.end, piece.end)
                relayout((value) => value + 1)
              }}
            >
              {/* Keep the literal glyph's metrics while its icon covers it. */}
              <span className="composer-mention-at">
                @
                <Icon
                  name={fileMentionIcon(piece.mention.name, piece.mention.directory)}
                  size={16}
                  className="composer-mention-icon"
                />
              </span>
              {piece.mention.label}
              <Button
                htmlType="button"
                appearance="ghost"
                size="small"
                className="composer-mention-remove"
                data-testid="composer-file-mention-remove"
                tabIndex={-1}
                aria-label={t('composer.mention.remove', { name: piece.mention.name })}
                title={t('composer.mention.remove', { name: piece.mention.name })}
                onMouseDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  remove(piece)
                }}
                icon={<Icon name="x" size={16} />}
              />
            </span>
          ),
        )}
        {/* A trailing newline needs a character after it to take its line in the copy. */}
        {draft.endsWith('\n') ? ' ' : null}
      </div>
    </div>
  )
}
