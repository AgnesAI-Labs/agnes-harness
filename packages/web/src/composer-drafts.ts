import { parseSideQuestion } from './app/side-question.js'

export type ComposerDraftReferences = Readonly<{
  files: readonly Readonly<{ path: string; name: string; directory: boolean; label?: string }>[]
  skills: readonly Readonly<{
    name: string
    description?: string
    source?: Readonly<{ scope: string; rootKey: string }>
    priority?: number
  }>[]
}>

const EMPTY_REFERENCES: ComposerDraftReferences = { files: [], skills: [] }

function referencesKey(key: string): string {
  return `${key}:references`
}

function readReferences(value: string | null): ComposerDraftReferences {
  if (!value) return EMPTY_REFERENCES
  try {
    const parsed = JSON.parse(value) as Partial<ComposerDraftReferences>
    const files = Array.isArray(parsed.files)
      ? parsed.files.flatMap((file) => {
          if (
            !file ||
            typeof file.path !== 'string' ||
            typeof file.name !== 'string' ||
            typeof file.directory !== 'boolean'
          )
            return []
          const { path, name, directory, label } = file
          return [
            {
              path,
              name,
              directory,
              ...(typeof label === 'string' && label && label !== name ? { label } : {}),
            },
          ]
        })
      : []
    const skills = Array.isArray(parsed.skills)
      ? parsed.skills.filter(
          (skill): skill is ComposerDraftReferences['skills'][number] =>
            Boolean(skill) && typeof skill.name === 'string',
        )
      : []
    return { files, skills }
  } catch {
    return EMPTY_REFERENCES
  }
}

/** Local draft text plus the minimal locators needed to restore its inline references. */
export class ComposerDrafts {
  private selected: string
  private readonly memory = new Map<string, string>()
  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'>,
    private readonly origin: string,
  ) {
    this.selected = this.keyFor('')
  }
  get key(): string {
    return this.selected
  }
  private keyFor(profile: string, id?: string): string {
    return `agnes-web-composer-draft:${JSON.stringify([this.origin, 'local', profile, id ?? null])}`
  }
  read(): string {
    const text = this.readStored(this.selected)
    return parseSideQuestion(text) === undefined ? text : ''
  }
  private readStored(key: string): string {
    if (this.memory.has(key)) return this.memory.get(key) ?? ''
    try {
      return this.storage.getItem(key) ?? ''
    } catch {
      return ''
    }
  }
  /** Reads only local file paths and skill metadata; never file content or authorization state. */
  readReferences(): ComposerDraftReferences {
    return readReferences(this.readStored(referencesKey(this.selected)))
  }
  readWithReferences() {
    return this.withReferences(this.read())
  }
  private withReferences(text: string, preserved?: ComposerDraftReferences) {
    return { text, references: text.trim() ? (preserved ?? this.readReferences()) : EMPTY_REFERENCES }
  }
  private lastSavedReferences?: { key: string; value: string }
  /** Stores reference locators separately so ordinary drafts remain plain text. */
  setReferences(references: ComposerDraftReferences, text?: string): void {
    const key = referencesKey(this.selected)
    const value = JSON.stringify(
      text && parseSideQuestion(text) !== undefined ? EMPTY_REFERENCES : references,
    )
    if (this.lastSavedReferences?.key === key && this.lastSavedReferences.value === value) {
      // A failed edit may have left a different value in memory.
      this.memory.set(key, value)
      return
    }
    if (this.persist(key, value)) this.lastSavedReferences = { key, value }
  }
  /**
   * `preserve` keeps the typed text after a send creates its session. `carry` moves the same text
   * into the newly selected session key: uploading a file opens a session before the user has sent
   * anything, and the draft must survive that switch in the composer and on reload.
   */
  select(
    profile: string,
    id: string | undefined,
    text: string,
    options: { preserve?: boolean; carry?: boolean } = {},
  ): string {
    const previous = this.selected
    this.selected = this.keyFor(profile, id)
    if (parseSideQuestion(text) !== undefined) {
      this.persist(previous, '')
      return this.read()
    }
    if (options.carry) {
      this.persist(this.selected, text)
      if (previous !== this.selected) this.persist(previous, text)
      return text
    }
    this.persist(previous, text)
    return options.preserve ? text : this.read()
  }
  /**
   * `select` for the composer: the outgoing draft's references are kept under its own key, `carry`
   * takes them along with the text, and the result is the draft and references to show next.
   */
  selectWithReferences(
    profile: string,
    id: string | undefined,
    current: Readonly<{ text: string; references: ComposerDraftReferences }>,
    options: { preserve?: boolean; carry?: boolean } = {},
  ): { text: string; references: ComposerDraftReferences } {
    const aside = parseSideQuestion(current.text) !== undefined
    this.setReferences(aside ? EMPTY_REFERENCES : current.references)
    const text = this.select(profile, id, current.text, options)
    if (options.carry && !aside) this.setReferences(current.references)
    // A lone `@` only opens the reference picker; it is not meaningful draft content to carry into
    // a later new session when the picker was dismissed before any reference was selected.
    if (text === '@') {
      this.clear()
      this.setReferences(EMPTY_REFERENCES)
    }
    const preserved = options.preserve && !options.carry && !aside ? current.references : undefined
    return this.withReferences(text === '@' ? '' : text, preserved)
  }
  /** Replace the currently selected draft without changing which session it belongs to. */
  clear(): void {
    this.persist(this.selected, '')
  }
  private persist(key: string, text: string): boolean {
    this.memory.set(key, text)
    try {
      this.storage.setItem(key, text)
      return true
    } catch {
      return false
    }
  }
}

/** The part of the composer a draft switch reads and restores. */
export type DraftComposer = Readonly<{
  getDraft(): string
  getDraftReferences(): ComposerDraftReferences
  setDraft(text: string): void
  clearImageBlocks(): void
  restoreDraftReferences(references: ComposerDraftReferences): void
}>

/** Show another session's saved draft and its inline references in the composer. */
export function switchComposerDraft(
  drafts: ComposerDrafts,
  composer: DraftComposer,
  profile: string,
  id: string | undefined,
  options: { preserve?: boolean; carry?: boolean } = {},
): void {
  const current = { text: composer.getDraft(), references: composer.getDraftReferences() }
  const next = drafts.selectWithReferences(profile, id, current, options)
  composer.setDraft(next.text)
  if (!options.preserve) composer.clearImageBlocks()
  composer.restoreDraftReferences(next.references)
}
