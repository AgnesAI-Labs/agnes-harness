/**
 * capability: sessionModes
 *
 * 能力名：sessionModes（会话级模式状态存储）
 * 它做什么：为插件暴露会话级模式状态读写接口，包括 presentationMode、documentMode、selectedTemplateId、
 *   selectedDocumentTemplate、templateFidelity、templateMigration 和最近一次操作记录，
 *   让 PPT 模式、已选模板和模式提示可被插件按会话读写。
 * 源码里的调用形态：
 *   const state = await service.state(agent.id)
 *   await service.selectTemplate(sessionId, templateId, { kind: 'user' })
 * 为什么现有插件面替代不了：AGH 插件面没有统一的会话级模式状态存储，PPT 插件只能把模板选择、
 *   模式开关和模板迁移记录塞进自定义 JSON 文件，无法与宿主生命周期和会话状态一致。
 *   该文件没有对应的缺口能力名，作为支撑接口单独成组。
 */

export type TemplateFidelity = 'brand-shell' | 'strict-template'

export interface SelectedDocumentTemplate {
  id: string
  mode: 'word' | 'excel'
  revision: string
}

export interface SessionModeActivity {
  operation: string
  facts: Record<string, unknown>
  at: string
}

export interface SessionModeState {
  presentationMode?: 'ppt'
  documentMode?: 'word' | 'excel'
  selectedTemplateId?: string
  selectedDocumentTemplate?: SelectedDocumentTemplate
  templateFidelity?: TemplateFidelity
  templateMigration?: { reason: string; replacementId?: string }
  lastActivity?: SessionModeActivity
}

export interface SessionModeHost {
  load(sessionId: string): Promise<SessionModeState>
  save(sessionId: string, state: SessionModeState): Promise<void>
  hasTemplate?(sessionId: string, templateId: string): Promise<boolean>
}

export interface OfficeModesService {
  state(sessionId: string): Promise<SessionModeState>
  select(sessionId: string, mode: 'ppt' | null): Promise<SessionModeState>
  selectTemplate(sessionId: string, templateId: string): Promise<SessionModeState>
  deselectTemplate(sessionId: string): Promise<SessionModeState>
  selectTemplateFidelity(sessionId: string, fidelity: TemplateFidelity): Promise<SessionModeState>
  record(sessionId: string, operation: string, facts: Record<string, unknown>): Promise<SessionModeState>
}

const TEMPLATE_ID = /^[a-z0-9-]{1,96}$/
const REVISION = /^[a-zA-Z0-9.-]{1,96}$/

function sessionIdOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('sessionModes requires a session id')
  return value
}

export function createOfficeModesService(host: SessionModeHost): OfficeModesService {
  async function load(sessionId: string): Promise<SessionModeState> {
    const value = await host.load(sessionIdOf(sessionId))
    return value && typeof value === 'object' ? value : {}
  }
  async function save(sessionId: string, state: SessionModeState): Promise<SessionModeState> {
    await host.save(sessionIdOf(sessionId), state)
    return state
  }
  return {
    state: load,
    async select(sessionId, mode) {
      if (mode !== null && mode !== 'ppt') throw new Error('sessionModes.select only supports ppt or null')
      const state = await load(sessionId)
      const { presentationMode: _presentationMode, documentMode: _documentMode,
        selectedDocumentTemplate: _selectedDocumentTemplate, ...rest } = state
      return save(sessionId, mode === 'ppt' ? { ...rest, presentationMode: 'ppt' } : rest)
    },
    async selectTemplate(sessionId, templateId) {
      if (!TEMPLATE_ID.test(templateId)) throw new Error('sessionModes.selectTemplate templateId is invalid')
      if (host.hasTemplate && !(await host.hasTemplate(sessionIdOf(sessionId), templateId))) {
        throw new Error(`sessionModes.selectTemplate template ${templateId} was not found`)
      }
      const state = await load(sessionId)
      const { templateMigration: _templateMigration, ...rest } = state
      return save(sessionId, { ...rest, selectedTemplateId: templateId, presentationMode: 'ppt' })
    },
    async deselectTemplate(sessionId) {
      const state = await load(sessionId)
      const { selectedTemplateId: _selectedTemplateId, templateMigration: _templateMigration, ...rest } = state
      return save(sessionId, rest)
    },
    async selectTemplateFidelity(sessionId, fidelity) {
      if (fidelity !== 'brand-shell' && fidelity !== 'strict-template') {
        throw new Error('sessionModes.selectTemplateFidelity must be brand-shell or strict-template')
      }
      const state = await load(sessionId)
      return save(sessionId, { ...state, templateFidelity: fidelity })
    },
    async record(sessionId, operation, facts) {
      if (typeof operation !== 'string' || operation.trim() === '') {
        throw new Error('sessionModes.record operation must be a non-empty string')
      }
      const state = await load(sessionId)
      return save(sessionId, {
        ...state,
        lastActivity: { operation, facts: { ...facts }, at: new Date().toISOString() }
      })
    }
  }
}
