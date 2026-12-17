import type { ComposerView } from '@agnes/web-conversation/composer'
import type { AppSessionContext } from '../app.js'

/** Even an empty /btw belongs here. Never let it fall through to prompt, queue or steer. */
export function parseSideQuestion(draft: string): string | undefined {
  const text = draft.trim()
  return /^\/btw(?:\s|$)/u.test(text) ? text.slice(4).trim() : undefined
}

type SideContext = Pick<
  AppSessionContext,
  | 'client'
  | 'current'
  | 'sessionPending'
  | 'draftingNew'
  | 'readOnly'
  | 'connected'
  | 'composerRuntime'
  | 'references'
  | 'composerDraftKey'
  | 't'
  | 'stopping'
  | 'permissionChangePending'
  | 'permissionRefreshPending'
>
type State = {
  session: SideContext['current']
  controller: AbortController
  view: NonNullable<ComposerView['side']>
}

export function createSideQuestions(context: SideContext, render: () => void) {
  let active: State | undefined
  function clear() {
    const previous = active
    active = undefined
    previous?.controller.abort()
  }

  function read() {
    if (
      active &&
      (active.session !== context.current ||
        !context.connected ||
        context.readOnly ||
        context.sessionPending ||
        (active.session && context.draftingNew))
    )
      clear()
    return active?.view
  }

  function problem(question: string) {
    const composer = context.composerRuntime
    if (!context.current || context.draftingNew || context.readOnly || context.sessionPending)
      return context.t('composer.side.session')
    if (!question) return context.t('composer.side.empty')
    if (Array.from(question).length > 4000) return context.t('composer.side.tooLong', { count: 4000 })
    const refs = composer.getDraftReferences()
    if (
      composer.hasPendingImages() ||
      composer.getAttachmentBlocks().length ||
      context.references.getSnapshot().length ||
      refs.skills.length ||
      refs.files.length
    )
      return context.t('composer.side.attachments')
    if (
      !context.connected ||
      context.stopping ||
      context.permissionChangePending ||
      context.permissionRefreshPending
    )
      return context.t('composer.side.failed')
    return undefined
  }

  async function ask(state: State, id: string, question: string) {
    const finish = (result: NonNullable<ComposerView['side']>) => {
      if (!read() || active !== state) return
      state.view = result
      render()
    }
    try {
      const answer = await context.client.session.btw(id, question, { signal: state.controller.signal })
      finish({ busy: false, question, answer })
    } catch (error) {
      const failure = error as { code?: unknown; data?: { code?: unknown } } | undefined
      const code = failure?.data?.code
      const message =
        failure?.code === -32601 || code === 'METHOD_NOT_FOUND'
          ? 'composer.side.unsupported'
          : code === 'SESSION_BUSY'
            ? 'composer.side.busy'
            : 'composer.side.failed'
      finish({ busy: false, question, error: context.t(message) })
    }
  }

  function submit(): boolean {
    const question = parseSideQuestion(context.composerRuntime.getDraft())
    if (question === undefined) return false
    if (read()?.busy) return true
    clear()
    const session = context.current
    const error = problem(question)
    const controller = new AbortController()
    if (error || !session) {
      active = {
        session,
        controller,
        view: { busy: false, error: error ?? context.t('composer.side.session') },
      }
      render()
      return true
    }
    const state: State = { session, controller, view: { busy: true, question } }
    active = state
    context.composerRuntime.setDraft('')
    try {
      sessionStorage.removeItem(context.composerDraftKey)
    } catch {
      // The temporary question is never put in draft storage.
    }
    render()
    void ask(state, session.id, question)
    return true
  }

  return {
    read,
    submit,
    close() {
      clear()
      render()
    },
  }
}
