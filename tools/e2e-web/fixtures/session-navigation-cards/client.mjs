import { homeNavigation } from '@agnes/web-client'
import { createElement, useState } from 'react'

const pageId = 'studio-workbench'
const catalog = {
  en: { title: 'Studio workbench' },
  'zh-CN': { title: '工作台' },
}

export function apply(ctx) {
  ctx.locale.register('studio-nav', catalog)

  function StudioWorkbench({ context }) {
    const [bindingId, setBindingId] = useState('')
    const [handoffState, setHandoffState] = useState('')
    const [errorText, setErrorText] = useState('')

    const bindSession = async () => {
      setErrorText('')
      try {
        const result = await ctx.agnes.services.effect(
          'studio.bind',
          {},
          { operationId: crypto.randomUUID() },
        )
        setBindingId(String(result?.bindingId ?? ''))
      } catch (error) {
        setErrorText(String(error))
      }
    }

    const startHandoff = async (taskRef) => {
      setErrorText('')
      try {
        const result = await ctx.profile.handoffs.start(
          'assist',
          { taskRef },
          { operationId: crypto.randomUUID() },
        )
        setHandoffState(JSON.stringify(result))
      } catch (error) {
        setErrorText(String(error))
      }
    }

    return createElement(
      'section',
      { 'data-testid': 'studio-workbench-page' },
      createElement('h1', null, 'Studio Workbench'),
      createElement('pre', { 'data-testid': 'studio-selection' }, JSON.stringify(context.selection ?? null)),
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'studio-close',
          onClick: () => homeNavigation.close(),
        },
        'Back to conversation',
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'studio-bind-session',
          onClick: () => void bindSession(),
        },
        'Bind wake target',
      ),
      createElement('output', { 'data-testid': 'studio-binding-id' }, bindingId),
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'studio-start-handoff',
          onClick: () => void startHandoff('handoff-88'),
        },
        'Start task handoff',
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'studio-start-custom-handoff',
          onClick: () => void startHandoff('handoff-custom-99'),
        },
        'Start custom task handoff',
      ),
      createElement('output', { 'data-testid': 'studio-handoff-result' }, handoffState),
      errorText ? createElement('p', { 'data-testid': 'studio-error' }, errorText) : null,
    )
  }

  ctx.homeEntries.register({
    id: pageId,
    placement: 'primary',
    titleKey: 'title',
    icon: 'file',
    order: 1,
    component: StudioWorkbench,
  })
}
