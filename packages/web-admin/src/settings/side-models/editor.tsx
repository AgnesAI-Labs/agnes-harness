import {
  Button,
  Field,
  Icon,
  MetaText,
  SettingsInput,
  SettingsPickerSelect,
  SettingsSection,
  useUiText,
} from '@agnes/web-ui'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { ModelRemovalDialog } from '../model-removal-dialog.js'
import { SIDE_MODELS_NAMESPACE, sideModelsCatalog } from '../side-models-locale.js'
import {
  type AdapterPreset,
  blankModel,
  type EditorDraft,
  type ModelDraft,
  presetsFor,
  type SideProviderId,
  type VoiceError,
  voiceRows,
} from './model.js'

export type SideModelEditorProps = {
  draft: EditorDraft
  /** The adapters this page offers; a single one needs no choice. */
  providers: readonly SideProviderId[]
  /** The route the entry is called by: derived from the name while new, fixed once saved. */
  route: string
  canSave: boolean
  busy: boolean
  fieldError: 'baseUrl' | 'credentialRef' | VoiceError | undefined
  endpointChanged: boolean
  options: readonly { id: string; label: string }[]
  testState: string
  /** The save outcome line. */
  status: ReactNode
  onPatch(next: Partial<EditorDraft>): void
  /** A new entry switches adapter or preset. The parent applies any credential re-selection rules. */
  onPreset(preset: AdapterPreset): void
  onModels(update: (models: ModelDraft[]) => ModelDraft[]): void
  /** Creates a credential and selects it; resolves whether it was created. */
  onCreateCredential(label: string, value: string): Promise<boolean>
  onProbe(): void
  onCancel(): void
  onSave(): void
}

const COSTS = [
  ['costInput', 'side.costInput', 'input'],
  ['costOutput', 'side.costOutput', 'output'],
  ['costCacheRead', 'side.costCacheRead', 'cache-read'],
  ['costCacheWrite', 'side.costCacheWrite', 'cache-write'],
] as const

/** Adding or editing one side model: Basic information, Connection and Model, then the optional test and save. */
export function SideModelEditor(props: SideModelEditorProps) {
  const { t } = useUiText(SIDE_MODELS_NAMESPACE, sideModelsCatalog)
  const { draft, busy, fieldError, endpointChanged } = props
  const presets = presetsFor(draft.providerId)
  const voice = draft.providerId === 'openai-audio'
  const voiceError = fieldError?.startsWith('side.voice.') ? (fieldError as VoiceError) : undefined
  const [creating, setCreating] = useState(false)
  const [newLabel, setNewLabel] = useState('')
  const [newValue, setNewValue] = useState('')
  const [removalKey, setRemovalKey] = useState<string>()
  const removal = draft.models.find((row) => row.key === removalKey)
  const patchModel = (index: number, next: Partial<ModelDraft>) =>
    props.onModels((models) => models.map((row, at) => (at === index ? { ...row, ...next } : row)))
  const patchRole = (role: NonNullable<ModelDraft['audioRole']>, next: Partial<ModelDraft>) =>
    props.onModels((models) =>
      voiceRows(models).map((row) => (row.audioRole === role ? { ...row, ...next } : row)),
    )
  const createCredential = async () => {
    if (!(await props.onCreateCredential(newLabel.trim(), newValue.trim()))) return
    setNewLabel('')
    setNewValue('')
    setCreating(false)
  }
  const rootRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const scrollVisible = () => {
      root.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    }
    const focusInitial = () => {
      scrollVisible()
      const firstControl =
        root.querySelector<HTMLElement>(
          '[data-testid="side-label"]:not([disabled]), [data-testid="side-adapter"]:not([disabled]), input:not([disabled]), select:not([disabled])',
        ) ?? headingRef.current
      firstControl?.focus({ preventScroll: true })
    }
    const frame =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusInitial) : undefined
    if (frame === undefined) focusInitial()
    // Re-check scroll after ExpandTrack finishes animating height so the editor sits fully above the modal fold.
    const settleTimer = setTimeout(scrollVisible, 220)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      clearTimeout(settleTimer)
    }
  }, [])
  const heading = draft.isNew
    ? t(voice ? 'side.voiceList.add' : 'side.add')
    : t('side.editAria', { label: draft.label || t(voice ? 'side.voiceList.title' : 'side.title') })
  return (
    <div ref={rootRef} className="side-editor" data-testid="side-editor">
      <div className="side-editor-header">
        <h4 ref={headingRef} tabIndex={-1} className="side-editor-title">
          {heading}
        </h4>
        <Button appearance="ghost" size="small" onClick={props.onCancel}>
          {t('side.cancel')}
        </Button>
      </div>
      <SettingsSection
        title={t('side.basics')}
        description={t(voice ? 'side.voice.basicsNote' : 'side.basicsNote')}
      >
        <div className="side-editor-fields">
          {props.providers.length > 1 && (
            <Field label={t('side.adapter')}>
              <SettingsPickerSelect
                data-testid="side-adapter"
                value={draft.providerId}
                disabled={busy || !draft.isNew}
                onChange={(event) => {
                  const preset = presetsFor(event.target.value as SideProviderId)[0]
                  if (preset) props.onPreset(preset)
                }}
              >
                {props.providers.map((id) => (
                  <option key={id} value={id}>
                    {t(`side.adapter.${id}`)}
                  </option>
                ))}
              </SettingsPickerSelect>
            </Field>
          )}
          {draft.isNew && presets.length > 1 && (
            <Field label={t('side.preset')}>
              <SettingsPickerSelect
                data-testid="side-preset"
                value={draft.presetId ?? ''}
                disabled={busy}
                onChange={(event) => {
                  const preset = presets.find((item) => item.id === event.target.value)
                  if (preset) props.onPreset(preset)
                }}
              >
                {presets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t(item.nameKey)}
                  </option>
                ))}
              </SettingsPickerSelect>
            </Field>
          )}
          <Field
            label={t('side.label')}
            hint={
              draft.isNew ? undefined : (
                <span className="side-editor-route" data-testid="side-route-preview">
                  {t('side.routeName')} <code translate="no">{props.route}</code>
                </span>
              )
            }
          >
            <SettingsInput
              data-testid="side-label"
              value={draft.label}
              disabled={busy}
              onChange={(event) => props.onPatch({ label: event.target.value })}
            />
          </Field>
        </div>
      </SettingsSection>
      <SettingsSection title={t('side.connection')} description={t('side.connectionNote')}>
        <div className="side-editor-fields">
          <Field
            label={t('side.baseUrl')}
            error={
              fieldError === 'baseUrl' ? (
                <span id="side-base-url-error">{t('side.invalidBaseUrl')}</span>
              ) : undefined
            }
          >
            <SettingsInput
              className="side-editor-mono"
              data-testid="side-base-url"
              value={draft.baseUrl}
              disabled={busy}
              onChange={(event) => props.onPatch({ baseUrl: event.target.value })}
            />
          </Field>
          <Field
            label={t('side.credential')}
            error={
              fieldError === 'credentialRef' ? (
                <span id="side-credential-hint">
                  {t(endpointChanged ? 'side.endpointChanged' : 'side.credentialChoose')}
                </span>
              ) : undefined
            }
            hint={
              endpointChanged ? (
                <span id="side-credential-hint">{t('side.endpointChanged')}</span>
              ) : (
                t('side.credentialHint')
              )
            }
          >
            <SettingsPickerSelect
              data-testid="side-credential"
              value={draft.credentialRef}
              disabled={busy}
              onChange={(event) => props.onPatch({ credentialRef: event.target.value })}
            >
              <option value="">
                {t(draft.isNew || endpointChanged ? 'side.credentialChoose' : 'side.credentialKeep')}
              </option>
              {props.options.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </SettingsPickerSelect>
          </Field>
          {creating ? (
            <div className="side-editor-new-credential">
              <Field label={t('side.credentialNewLabel')}>
                <SettingsInput
                  data-testid="side-credential-new-label"
                  value={newLabel}
                  disabled={busy}
                  onChange={(event) => setNewLabel(event.target.value)}
                />
              </Field>
              <Field label={t('side.credentialNewValue')}>
                <SettingsInput
                  data-testid="side-credential-new-value"
                  type="password"
                  value={newValue}
                  disabled={busy}
                  onChange={(event) => setNewValue(event.target.value)}
                />
              </Field>
              <Button
                data-testid="side-credential-create"
                disabled={busy || newLabel.trim() === '' || newValue.trim() === ''}
                onClick={() => void createCredential()}
              >
                {t('side.credentialCreate')}
              </Button>
            </div>
          ) : (
            <Button
              type="text"
              className="side-editor-link"
              data-testid="side-credential-new"
              disabled={busy}
              onClick={() => setCreating(true)}
            >
              <Icon name="plus" />
              {t('side.credentialNew')}
            </Button>
          )}
        </div>
      </SettingsSection>
      {voice ? (
        <SettingsSection title={t('side.models')} description={t('side.voice.note')}>
          <div className="side-editor-fields">
            {voiceRows(draft.models).map((row) => {
              const role = row.audioRole ?? 'speech'
              return (
                <div key={role} className="side-editor-model" data-testid={`side-voice-row-${role}`}>
                  <div className="side-editor-grid">
                    <Field
                      label={t(`side.voice.${role}`)}
                      error={
                        role === 'speech' && voiceError ? (
                          <span data-testid="side-voice-error">{t(voiceError)}</span>
                        ) : undefined
                      }
                    >
                      <SettingsInput
                        className="side-editor-mono"
                        data-testid={`side-voice-model-${role}`}
                        value={row.id}
                        disabled={busy}
                        onChange={(event) => patchRole(role, { id: event.target.value })}
                      />
                    </Field>
                    <Field label={t('side.costToggle.units')}>
                      <SettingsInput
                        data-testid={`side-voice-price-${role}`}
                        inputMode="decimal"
                        value={row.costInput}
                        disabled={busy}
                        onChange={(event) => patchRole(role, { costInput: event.target.value })}
                      />
                    </Field>
                  </div>
                </div>
              )
            })}
          </div>
        </SettingsSection>
      ) : (
        <SettingsSection
          title={t('side.models')}
          description={
            draft.isNew && draft.providerId === 'typesafe-systemone'
              ? `${t('side.modelsNote')}${t('side.modelsPrefill')}`
              : t('side.modelsNote')
          }
        >
          <div className="side-editor-fields">
            {draft.models.map((row, index) => (
              <div key={row.key} className="side-editor-model" data-testid={`side-model-row-${index}`}>
                <div className="side-editor-grid">
                  <Field label={t('side.modelId')}>
                    <SettingsInput
                      className="side-editor-mono"
                      data-testid={`side-model-id-${index}`}
                      value={row.id}
                      disabled={busy}
                      onChange={(event) => patchModel(index, { id: event.target.value })}
                    />
                  </Field>
                  <Field label={t('side.modelName')}>
                    <SettingsInput
                      data-testid={`side-model-name-${index}`}
                      value={row.name}
                      disabled={busy}
                      onChange={(event) => patchModel(index, { name: event.target.value })}
                    />
                  </Field>
                  <Field label={t('side.modelContext')}>
                    <SettingsInput
                      data-testid={`side-model-context-${index}`}
                      inputMode="numeric"
                      value={row.contextWindow}
                      disabled={busy}
                      onChange={(event) => patchModel(index, { contextWindow: event.target.value })}
                    />
                  </Field>
                  <Field label={t('side.modelTokens')}>
                    <SettingsInput
                      data-testid={`side-model-tokens-${index}`}
                      inputMode="numeric"
                      value={row.maxTokens}
                      disabled={busy}
                      onChange={(event) => patchModel(index, { maxTokens: event.target.value })}
                    />
                  </Field>
                </div>
                <Button
                  type="text"
                  className="side-editor-fold"
                  data-testid={`side-model-cost-toggle-${index}`}
                  aria-expanded={row.showCost}
                  disabled={busy}
                  onClick={() => patchModel(index, { showCost: !row.showCost })}
                >
                  <Icon name={row.showCost ? 'chevron-down' : 'chevron-right'} />
                  {t('side.costToggle')}
                </Button>
                {row.showCost && (
                  <div className="side-editor-grid">
                    {COSTS.map(([field, label, testid]) => (
                      <Field key={field} label={t(label)}>
                        <SettingsInput
                          data-testid={`side-model-cost-${testid}-${index}`}
                          inputMode="decimal"
                          value={row[field]}
                          disabled={busy}
                          onChange={(event) =>
                            patchModel(index, { [field]: event.target.value } as Partial<ModelDraft>)
                          }
                        />
                      </Field>
                    ))}
                  </div>
                )}
                {draft.models.length > 1 && (
                  <Button
                    type="text"
                    className="side-editor-link"
                    data-testid={`side-model-row-remove-${index}`}
                    disabled={busy}
                    onClick={() => setRemovalKey(row.key)}
                  >
                    {t('side.modelRemove')}
                  </Button>
                )}
              </div>
            ))}
            <Button
              type="text"
              className="side-editor-link"
              data-testid="side-model-row-add"
              disabled={busy}
              onClick={() => props.onModels((models) => [...models, blankModel()])}
            >
              <Icon name="plus" />
              {t('side.modelAdd')}
            </Button>
          </div>
        </SettingsSection>
      )}
      {removal && (
        <ModelRemovalDialog
          models={[removal]}
          disabled={busy || draft.models.length <= 1}
          onCancel={() => setRemovalKey(undefined)}
          onConfirm={() => {
            setRemovalKey(undefined)
            props.onModels((models) => models.filter((row) => row.key !== removal.key))
          }}
        />
      )}
      {props.status}
      <div className="side-editor-footer">
        <div className="side-editor-test">
          <Button data-testid="side-test" disabled={busy} onClick={props.onProbe}>
            {t('side.test')}
          </Button>
          {props.testState && (
            <span
              role={props.testState === 'side.testOk' ? 'status' : 'alert'}
              data-tone={props.testState === 'side.testOk' ? 'success' : 'error'}
              data-testid="side-test-status"
            >
              {props.testState === 'side.testOk' && <Icon name="check" />}
              {t(props.testState)}
            </span>
          )}
          <MetaText data-testid="side-test-note">{t('side.testNote')}</MetaText>
        </div>
        <div className="agnes-settings-actions">
          <Button data-testid="side-cancel" onClick={props.onCancel}>
            {t('side.cancel')}
          </Button>
          <Button
            appearance="primary"
            data-testid="side-save"
            disabled={!props.canSave || busy}
            onClick={props.onSave}
          >
            {t('side.save')}
          </Button>
        </div>
      </div>
    </div>
  )
}
