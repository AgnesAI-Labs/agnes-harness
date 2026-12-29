import { Icon } from '@agnes/web-ui'
import type { Scenario } from './market-examples.js'

/** The drawer keeps the example selectable. Cards show a capture of the same panel. */
export function MarketScenario({
  scenario,
  language,
  label,
}: {
  scenario: Scenario
  language: 'en' | 'zh'
  label: string
}) {
  const [prompt, input, goal] = scenario[language]
  return (
    <div className="market-scenario" data-topic={scenario.icon}>
      <div className="market-scenario-label">
        <Icon name={scenario.icon} size={18} />
        {label}
      </div>
      <div className="market-scenario-prompt">{prompt}</div>
      <div className="market-scenario-flow">
        <span>{input}</span>
        <Icon name="arrow-right" size={18} />
        <span>{goal}</span>
      </div>
    </div>
  )
}
