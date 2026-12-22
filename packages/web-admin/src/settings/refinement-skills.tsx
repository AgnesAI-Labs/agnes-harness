import type { RefinementSavedSkill, RefinementSkillsParams, RefinementSkillsResult } from '@agnes/protocol'
import type { AdminMemoryParams, AdminMemoryResult } from '@agnes/protocol/gen/app-server'
import {
  appServerErrorMessage,
  Banner,
  Button,
  SettingsBlock,
  SettingsItem,
  SettingsPickerSelect,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useState } from 'react'
import { memoryRequest } from './memory-api.js'
import { SAVED_SKILLS_NAMESPACE, savedSkillsCatalog } from './refinement-skills-locale.js'

/** The daemon's view of the skills task experience saved in a workspace, for the owner. */
export type SavedSkillsApi = {
  workspaces(): Promise<readonly { path: string; available: boolean }[]>
  skills(input: RefinementSkillsParams): Promise<RefinementSkillsResult>
  /** `_agnes/v1/admin.memory`, for the saved paragraph lists; the settings page's own request when absent. */
  memory?(input: AdminMemoryParams): Promise<AdminMemoryResult>
}

const errorEnvelope = (error: unknown) =>
  (error as { envelope?: unknown; data?: unknown })?.envelope ?? (error as { data?: unknown })?.data ?? true

/**
 * The skills task experience installed in one workspace: whether each is on, awaiting review (the
 * 30-day review switched it off) or off because the workspace reached its limit of saved skills in
 * force, who saved it, and the owner's uninstall and rollback; then the drafts kept for a person instead
 * of writing a skill they wrote or changed. A draft holds planner text, so it is shown as plain text
 * only. Above them, how many paragraphs of task experience are saved for the chosen workspace and in
 * user memory (the saved lists of `admin.memory`); nothing is shown when either cannot be read.
 */
export function SavedSkillsBlock({ api }: { api: SavedSkillsApi }) {
  const { t, locale } = useUiText(SAVED_SKILLS_NAMESPACE, savedSkillsCatalog)
  const [workspaces, setWorkspaces] = useState<readonly { path: string; available: boolean }[]>([])
  const [cwd, setCwd] = useState('')
  const [result, setResult] = useState<RefinementSkillsResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const [saved, setSaved] = useState<{ workspace: number; user: number }>()
  const [memoryOff, setMemoryOff] = useState(false)
  useEffect(() => {
    let live = true
    void api.workspaces().then(
      (listed) => {
        if (!live) return
        setWorkspaces(listed)
        setCwd(listed.find((workspace) => workspace.available)?.path ?? '')
      },
      (failure) => {
        if (live) setError(errorEnvelope(failure))
      },
    )
    return () => {
      live = false
    }
  }, [api])
  useEffect(() => {
    if (!cwd) return
    let live = true
    setResult(undefined)
    setError(undefined)
    void api.skills({ cwd, action: 'list' }).then(
      (value) => {
        if (live) setResult(value)
      },
      (failure) => {
        if (live) setError(errorEnvelope(failure))
      },
    )
    return () => {
      live = false
    }
  }, [api, cwd])
  useEffect(() => {
    if (!cwd) return
    let live = true
    setSaved(undefined)
    const count = async (input: AdminMemoryParams) =>
      // Only paragraphs in force count as saved experience; expired or unverifiable ones are not given.
      (await (api.memory ? api.memory(input) : memoryRequest(input))).saved?.paragraphs.filter(
        (paragraph) => paragraph.validity === 'valid',
      ).length ?? 0
    setMemoryOff(false)
    // Without workspace memory, saved lessons have nowhere to go: say so where the workspace is chosen.
    void (api.memory ? api.memory({ cwd }) : memoryRequest({ cwd })).then(
      (result) => {
        if (live) setMemoryOff(result.inspection?.settings.mode === 'off')
      },
      () => undefined,
    )
    void Promise.all([
      count({ cwd, saved: { action: 'list' } }),
      count({ cwd, saved: { action: 'list', layer: 'user' } }),
    ]).then(
      ([workspace, user]) => {
        if (live) setSaved({ workspace, user })
      },
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [api, cwd])
  const act = async (action: 'uninstall' | 'rollback', name: string) => {
    if (busy || !cwd) return
    setBusy(true)
    setError(undefined)
    try {
      setResult(await api.skills({ cwd, action, name }))
    } catch (failure) {
      setError(errorEnvelope(failure))
    } finally {
      setBusy(false)
    }
  }
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' })
  const status = (skill: RefinementSavedSkill) =>
    [
      skill.disabledFor === 'capacity'
        ? t('skills.capacity')
        : t(`skills.${skill.state}`, { date: date.format(skill.reviewAfter) }),
      t('skills.by', { who: t(`skills.initiator.${skill.initiator}`) }),
      ...(skill.workflow === true ? [t('skills.workflow')] : []),
    ].join(' ')
  const available = workspaces.filter((workspace) => workspace.available)
  return (
    <SettingsBlock label={t('skills.title')} data-testid="refinement-saved-skills" aria-busy={busy}>
      <p className="agnes-settings-note">{t('skills.help')}</p>
      {memoryOff && (
        <p className="agnes-settings-note" role="status" data-testid="refinement-memory-off">
          {t('skills.memoryOff')}
        </p>
      )}
      {saved && (
        <p className="agnes-settings-note" data-testid="refinement-saved-counts">
          {t('skills.saved', { total: saved.workspace + saved.user, ...saved })}
        </p>
      )}
      {available.length > 1 && (
        <SettingsItem label={t('skills.workspace')}>
          <SettingsPickerSelect
            id="refinement-skills-workspace"
            data-testid="refinement-skills-workspace"
            aria-label={t('skills.workspace')}
            value={cwd}
            disabled={busy}
            onChange={(event) => setCwd(event.target.value)}
          >
            {available.map((workspace) => (
              <option key={workspace.path} value={workspace.path}>
                {workspace.path}
              </option>
            ))}
          </SettingsPickerSelect>
        </SettingsItem>
      )}
      {Boolean(error) && (
        <Banner tone="error" role="alert" data-testid="refinement-saved-skills-error">
          {appServerErrorMessage(error, locale) ?? t('skills.failed')}
        </Banner>
      )}
      {result && result.skills.length === 0 && <SettingsItem label={t('skills.none')} />}
      {result?.skills.map((skill) => (
        <SettingsItem
          key={skill.name}
          data-testid="refinement-saved-skill"
          label={<span translate="no">{skill.name}</span>}
          description={status(skill)}
        >
          <Button
            size="small"
            data-testid="refinement-saved-skill-rollback"
            disabled={busy || skill.previous.length === 0}
            onClick={() => void act('rollback', skill.name)}
          >
            {t('skills.rollback')}
          </Button>
          <Button
            size="small"
            data-testid="refinement-saved-skill-uninstall"
            disabled={busy}
            onClick={() => void act('uninstall', skill.name)}
          >
            {t('skills.uninstall')}
          </Button>
        </SettingsItem>
      ))}
      {Boolean(result?.drafts.length) && (
        <>
          <p className="agnes-settings-note">
            <strong>{t('skills.drafts')}</strong> {t('skills.drafts.help')}
          </p>
          {result?.drafts.map((draft) => (
            <div key={draft.id} data-testid="refinement-skill-draft">
              <SettingsItem
                label={<span translate="no">{draft.name}</span>}
                description={`${t(`skills.draft.${draft.reason}`, {})} ${date.format(draft.at)}`}
              />
              <pre className="agnes-settings-note" translate="no">
                {draft.diff}
              </pre>
            </div>
          ))}
        </>
      )}
    </SettingsBlock>
  )
}
