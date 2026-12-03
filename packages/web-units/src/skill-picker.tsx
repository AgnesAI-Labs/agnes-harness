import { Button, Icon } from '@agnes/web-ui'
import { type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { bindComposerListbox } from './composer/listbox-aria.js'
import type { Translate } from './locales/index.js'

export type ComposerSkill = Readonly<{
  name: string
  description?: string
  /** Provenance already admitted by the daemon; the composer never reads Skill files itself. */
  source?: Readonly<{ scope: string; rootKey: string }>
  priority?: number
}>

/** A host-owned catalogue: this surface only renders names the host has already admitted. */
export interface ComposerSkills {
  list(signal: AbortSignal): Promise<readonly ComposerSkill[]>
}

type SkillToken = Readonly<{ start: number; end: number; query: string; mode: 'mention' | 'invoke' }>

function tokenAt(input: HTMLTextAreaElement): SkillToken | undefined {
  if (input.selectionStart !== input.selectionEnd) return undefined
  const before = input.value.slice(0, input.selectionStart)
  const invoke = /^\/skill\s+invoke\s+([^\s]*)$/u.exec(before)
  if (invoke) {
    const query = invoke[1] ?? ''
    return { start: before.length - query.length, end: input.selectionStart, query, mode: 'invoke' }
  }
  const match = /(^|\s)\$([^\s$]*)$/u.exec(before)
  if (!match) return undefined
  const start = before.length - (match[2]?.length ?? 0) - 1
  return { start, end: input.selectionStart, query: match[2] ?? '', mode: 'mention' }
}

function matches(skill: ComposerSkill, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase('en-US')
  if (!needle) return true
  return (
    skill.name.toLocaleLowerCase('en-US').includes(needle) ||
    skill.description?.toLocaleLowerCase('en-US').includes(needle) === true
  )
}

/** Keep an inline skill distinct from adjacent prose while preserving its literal `$name` or `/skill invoke name` invocation. */
function skillText(input: HTMLTextAreaElement, token: SkillToken, name: string): string {
  const after = input.value.slice(token.end)
  if (token.mode === 'invoke') return /^\s/u.test(after) ? name : `${name} `
  const before = input.value.slice(0, token.start)
  const leading = before ? ' '.repeat(Math.max(0, 2 - (/[ \t]*$/u.exec(before)?.[0].length ?? 0))) : ''
  const trailing = ' '.repeat(Math.max(0, 2 - (/^[ \t]*/u.exec(after)?.[0].length ?? 0)))
  return `${leading}$${name}${trailing}`
}

/** `$` is a picker only: choosing a row writes an explicit skill mention into the draft. */
export function SkillPicker({
  textarea,
  edit,
  skills,
  onChoose,
  t,
  disabled,
}: {
  textarea: RefObject<HTMLTextAreaElement>
  edit(start: number, end: number, text: string): void
  skills?: ComposerSkills
  /** Lets the composer decorate only skills the user actually selected. */
  onChoose?(skill: ComposerSkill): void
  t: Translate
  disabled: boolean
}) {
  const listId = useId()
  const [opened, setOpened] = useState(false)
  const [catalogue, setCatalogue] = useState<readonly ComposerSkill[]>([])
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const state = useRef({ opened, active, items: catalogue.filter((skill) => matches(skill, query)) })
  const catalogueRef = useRef(catalogue)
  catalogueRef.current = catalogue
  const statusRef = useRef(status)
  statusRef.current = status
  const editRef = useRef(edit)
  editRef.current = edit
  const onChooseRef = useRef(onChoose)
  onChooseRef.current = onChoose
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const items = catalogue.filter((skill) => matches(skill, query))
  state.current = { opened, active, items }

  useEffect(() => {
    const input = textarea.current
    if (!input || !skills) return
    let disposed = false
    let request: AbortController | undefined
    const close = () => {
      request?.abort()
      request = undefined
      setOpened(false)
      setActive(0)
    }
    const open = () => {
      const token = tokenAt(input)
      if (disabledRef.current || !token) {
        close()
        return
      }
      const wasOpen = state.current.opened
      setQuery(token.query)
      setOpened(true)
      setActive(0)
      if (wasOpen || statusRef.current === 'loading') return
      request?.abort()
      const currentRequest = new AbortController()
      request = currentRequest
      if (!catalogueRef.current.length) setStatus('loading')
      void skills.list(currentRequest.signal).then(
        (next) => {
          if (disposed || currentRequest.signal.aborted) return
          setCatalogue(
            [...next]
              .filter((skill) => skill.name.length > 0)
              .sort((left, right) => left.name.localeCompare(right.name, 'en-US')),
          )
          setStatus('ready')
        },
        () => {
          if (!disposed && !currentRequest.signal.aborted && !catalogueRef.current.length) setStatus('failed')
        },
      )
    }
    const choose = (skill: ComposerSkill) => {
      const token = tokenAt(input)
      if (!token || disabledRef.current) return
      if (token.mode === 'mention') onChooseRef.current?.(skill)
      editRef.current(token.start, token.end, skillText(input, token, skill.name))
      close()
    }
    const keydown = (event: KeyboardEvent) => {
      if (!state.current.opened || disabledRef.current || event.isComposing) return
      const current = state.current.items
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        setActive(
          current.length
            ? (state.current.active + (event.key === 'ArrowDown' ? 1 : current.length - 1)) % current.length
            : 0,
        )
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        if (event.key === 'Tab' && event.shiftKey) return
        const skill = current[state.current.active]
        if (!skill) return
        event.preventDefault()
        event.stopPropagation()
        choose(skill)
      }
    }
    const blur = (event: FocusEvent) => {
      if (
        !disabledRef.current &&
        !(event.relatedTarget as Element | null)?.closest('[data-testid="skill-picker"]')
      )
        close()
    }
    input.addEventListener('input', open)
    input.addEventListener('click', open)
    input.addEventListener('keydown', keydown, true)
    input.addEventListener('blur', blur)
    return () => {
      disposed = true
      request?.abort()
      input.removeEventListener('input', open)
      input.removeEventListener('click', open)
      input.removeEventListener('keydown', keydown, true)
      input.removeEventListener('blur', blur)
    }
  }, [skills, textarea])

  useLayoutEffect(() => {
    const input = textarea.current
    if (!input || !skills || !opened || disabled) return
    const optionId = items[active] ? `${listId}-${active}` : undefined
    const clear = bindComposerListbox(input, listId, optionId)
    if (optionId) document.getElementById(optionId)?.scrollIntoView?.({ block: 'nearest' })
    return clear
  }, [skills, textarea, opened, disabled, listId, items, active])

  if (!skills) return null
  return (
    <section className="composer-skills" data-testid="skill-picker" aria-label={t('composer.skill.label')}>
      {opened && !disabled && (
        <div className="skill-popup">
          <div className="skill-popup-header">
            <Icon name="sparkles" size={18} />
            <div>
              <strong>{t('composer.skill.title')}</strong>
              <p>{t('composer.skill.subtitle')}</p>
            </div>
          </div>
          <div id={listId} role="listbox" aria-label={t('composer.skill.label')} data-testid="skill-options">
            {items.map((skill, index) => (
              // Each row is a real button for the pointer; the focused textarea owns the keyboard
              // (arrows, Enter, Tab, Escape) and points at the active row through aria-activedescendant.
              <Button
                key={skill.name}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={active === index}
                tabIndex={-1}
                htmlType="button"
                data-testid="skill-option"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const input = textarea.current
                  const token = input && tokenAt(input)
                  if (token) {
                    if (token.mode === 'mention') onChoose?.(skill)
                    edit(token.start, token.end, skillText(input, token, skill.name))
                  }
                  setOpened(false)
                }}
              >
                <span className="skill-option-icon" aria-hidden="true">
                  <Icon name="sparkles" size={16} />
                </span>
                <span className="skill-option-copy">
                  <span className="skill-option-name">{skill.name}</span>
                  {skill.description && <small>{skill.description}</small>}
                </span>
                {active === index && <kbd className="skill-option-key">{t('composer.skill.enterKey')}</kbd>}
              </Button>
            ))}
          </div>
          <p role="status" className="skill-status">
            {status === 'loading'
              ? t('composer.skill.loading')
              : status === 'failed'
                ? t('composer.skill.failed')
                : !items.length
                  ? t('composer.skill.empty')
                  : t('composer.skill.keyboard')}
          </p>
        </div>
      )}
    </section>
  )
}
