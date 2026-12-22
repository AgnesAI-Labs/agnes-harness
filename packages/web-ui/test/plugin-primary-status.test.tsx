import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { PluginPrimaryStatus } from '../src/plugin-primary-status.js'

it('shows the named missing dependency in the package status', () => {
  const markup = renderToStaticMarkup(
    <PluginPrimaryStatus
      presentation="installed-row"
      status={{
        state: 'blocked',
        reasonCode: 'dependency-missing',
        nextAction: 'install-dependency',
        reason: {
          en: 'Required dependency: fixtureStore. Install and enable a compatible provider plugin.',
          'zh-CN': '缺少依赖：fixtureStore。',
        },
      }}
    />,
  )
  expect(markup).toContain('fixtureStore')
})
