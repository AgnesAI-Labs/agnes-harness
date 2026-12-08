import type { McpServerDefinitionInput, McpTool } from '@agnes/protocol'
import { useState } from 'react'
import { RESOURCE_DETAIL_LOCALE_NAMESPACE, resourceDetailLocaleCatalog } from './locales/resource-detail.js'
import { SettingsCheckbox, SettingsCode, SettingsInput } from './settings-layout.js'
import { Button } from './ui/button.js'
import { Disclosure } from './ui/disclosure.js'
import { Field } from './ui/field.js'
import { Segmented } from './ui/segmented.js'
import { useUiText } from './ui-locale.js'

type CatalogTool = McpTool
export type ToolCatalog = {
  items: readonly CatalogTool[]
  nextCursor: string | undefined
  revision?: string | undefined
}
export type ToolReview = NonNullable<McpServerDefinitionInput['toolReviews']>[number]
type ReviewDraft = { decision?: ToolReview['decision']; reason: string; readOnly: boolean }
const emptyReview: ReviewDraft = { reason: '', readOnly: false }

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** A bounded excerpt for scanning; the server's complete text remains available on expansion. */
function summary(description: string): string {
  const text = description.replace(/\s+/g, ' ').trim()
  const sentence = text.match(/^.*?(?:[.!?](?:\s|$)|[。！？])/u)?.[0].trim() ?? text
  return sentence.length > 180 ? `${sentence.slice(0, 177)}…` : sentence
}

function ToolCard({
  tool,
  draft,
  disabled,
  onDraft,
}: {
  tool: CatalogTool
  draft: ReviewDraft
  disabled: boolean
  onDraft?: (value: ReviewDraft) => void
}) {
  const { t } = useUiText(RESOURCE_DETAIL_LOCALE_NAMESPACE, resourceDetailLocaleCatalog)
  const [open, setOpen] = useState(false)
  const schema = object(tool.inputSchema)
  const parameters = Object.entries(object(schema.properties))
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const review = tool.review
  const annotations = review?.annotations ? JSON.stringify(review.annotations, null, 2) : undefined
  return (
    <Disclosure
      variant="card"
      className="mcp-tool-card"
      summary={<code>{tool.name}</code>}
      meta={review && <span className="mcp-tool-review-state">{t(`mcp.review.${review.state}`)}</span>}
      description={summary(tool.description) || t('mcp.tools.noDescription')}
      summaryProps={{ 'aria-label': t('mcp.tools.details', { name: tool.name }) }}
      open={open}
      onOpenChange={setOpen}
    >
      {open && (
        <div className="mcp-tool-details">
          <section>
            <h4>{t('mcp.tools.description')}</h4>
            <p className="mcp-tool-description">{tool.description || t('mcp.tools.noDescription')}</p>
          </section>
          {parameters.length > 0 && (
            <section>
              <h4>{t('mcp.tools.parameters')}</h4>
              <dl className="mcp-tool-parameters">
                {parameters.map(([name, value]) => {
                  const property = object(value)
                  const type =
                    typeof property.type === 'string'
                      ? property.type
                      : Array.isArray(property.type)
                        ? property.type.filter((item) => typeof item === 'string').join(' | ')
                        : ''
                  return (
                    <div key={name}>
                      <dt>
                        <code>{name}</code>
                        <span>{type || t('mcp.tools.schemaType')}</span>
                        <span>{t(required.has(name) ? 'mcp.tools.required' : 'mcp.tools.optional')}</span>
                      </dt>
                      {typeof property.description === 'string' && <dd>{property.description}</dd>}
                    </div>
                  )
                })}
              </dl>
            </section>
          )}
          <Disclosure variant="plain" summary={t('mcp.tools.schema')}>
            <SettingsCode label={t('mcp.tools.schema')} copy={JSON.stringify(tool.inputSchema, null, 2)}>
              {JSON.stringify(tool.inputSchema, null, 2)}
            </SettingsCode>
          </Disclosure>
          {review && (
            <section>
              <h4>{t('mcp.review.details')}</h4>
              {review.publicName && (
                <p>
                  <code>{review.publicName}</code>
                </p>
              )}
              <p>
                <code>{review.digest}</code>
              </p>
              {review.reason && <p className="mcp-tool-description">{review.reason}</p>}
              {annotations && <SettingsCode label={t('mcp.review.annotations')}>{annotations}</SettingsCode>}
              {onDraft && review.state !== 'rejected' && (
                <div className="mcp-tool-review-fields">
                  <Segmented<ToolReview['decision']>
                    label={t('mcp.review.decision', { name: tool.name })}
                    value={draft.decision}
                    disabled={disabled}
                    options={[
                      { value: 'approved', label: t('mcp.review.approve') },
                      { value: 'rejected', label: t('mcp.review.reject') },
                    ]}
                    onChange={(decision) => onDraft({ ...draft, decision })}
                  />
                  {draft.decision && (
                    <Field label={t('mcp.review.reason')} hint={t('mcp.review.reason-hint')}>
                      <SettingsInput
                        value={draft.reason}
                        maxLength={512}
                        disabled={disabled}
                        onChange={(event) => onDraft({ ...draft, reason: event.currentTarget.value })}
                      />
                    </Field>
                  )}
                  {draft.decision === 'approved' && (
                    <SettingsCheckbox
                      label={t('mcp.review.read-only')}
                      checked={draft.readOnly}
                      disabled={disabled}
                      onChange={(event) => onDraft({ ...draft, readOnly: event.currentTarget.checked })}
                    />
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </Disclosure>
  )
}

export function McpToolCatalog({
  items,
  disabled = false,
  onReview,
}: {
  items: ToolCatalog['items']
  disabled?: boolean
  onReview?: (reviews: readonly ToolReview[]) => Promise<boolean>
}) {
  const { t } = useUiText(RESOURCE_DETAIL_LOCALE_NAMESPACE, resourceDetailLocaleCatalog)
  const [drafts, setDrafts] = useState<ReadonlyMap<string, ReviewDraft>>(() => new Map())
  const [saving, setSaving] = useState(false)
  const reviews = items.flatMap((item): ToolReview[] => {
    if (!item.review || item.review.state === 'rejected') return []
    const { digest } = item.review
    const draft = drafts.get(digest)
    if (!draft?.decision) return []
    return [
      {
        digest,
        decision: draft.decision,
        reason: draft.reason.trim(),
        ...(draft.decision === 'approved' && draft.readOnly ? { readOnly: true } : {}),
      },
    ]
  })
  return items.length ? (
    <>
      <ul className="mcp-tool-catalog">
        {items.map((tool) => {
          const digest = tool.review?.digest
          return (
            <li key={tool.name}>
              <ToolCard
                tool={tool}
                draft={(digest && drafts.get(digest)) || emptyReview}
                disabled={disabled || saving}
                {...(digest && onReview
                  ? {
                      onDraft: (draft: ReviewDraft) =>
                        setDrafts((previous) => new Map(previous).set(digest, draft)),
                    }
                  : {})}
              />
            </li>
          )
        })}
      </ul>
      {onReview && reviews.length > 0 && (
        <div className="mcp-tool-review-actions">
          <Button
            htmlType="button"
            size="small"
            disabled={disabled || saving || reviews.some((review) => !review.reason)}
            onClick={() => {
              setSaving(true)
              void onReview(reviews)
                .then((saved) => {
                  if (saved) setDrafts(new Map())
                })
                .finally(() => setSaving(false))
            }}
          >
            {t('mcp.review.save', { count: reviews.length })}
          </Button>
          <Button
            htmlType="button"
            size="small"
            appearance="secondary"
            disabled={disabled || saving}
            onClick={() => setDrafts(new Map())}
          >
            {t('mcp.review.discard')}
          </Button>
        </div>
      )}
    </>
  ) : (
    <p>{t('mcp.tools.empty')}</p>
  )
}
