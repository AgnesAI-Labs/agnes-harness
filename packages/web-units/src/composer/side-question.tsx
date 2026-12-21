import { Button, Icon } from '@agnes/web-ui'
import type { Translate } from '../locales/index.js'
import type { ComposerView } from './contracts.js'

/** Only the active session can display a side answer. Render model output as plain text. */
export function SideQuestionCard({
  side,
  t,
  onClose,
}: {
  side: NonNullable<ComposerView['side']>
  t: Translate
  onClose?(): void
}) {
  if (!side.answer && !side.busy && !side.error) return null
  return (
    <section className="composer-side" data-agnes-side-question="answer" aria-live="polite">
      <header className="composer-side-head">
        <span className="composer-side-title">{t('composer.side.title')}</span>
        {side.question ? <small className="composer-side-question">{side.question}</small> : null}
        <Button
          appearance="ghost"
          size="small"
          htmlType="button"
          aria-label={t('composer.side.close')}
          title={t('composer.side.close')}
          onClick={onClose}
        >
          <Icon name="x" size={16} />
        </Button>
      </header>
      {side.error ? (
        <p className="composer-side-error" role="alert">
          {side.error}
        </p>
      ) : side.busy || !side.answer ? (
        <p className="composer-side-pending">{t('composer.side.pending')}</p>
      ) : (
        <p className="composer-side-text">{side.answer.text}</p>
      )}
      {side.answer?.model ? <small className="composer-side-model">{side.answer.model}</small> : null}
      <footer className="composer-side-note">{t('composer.side.note')}</footer>
    </section>
  )
}
