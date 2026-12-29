import { Icon } from '@agnes/web-ui'
import type { Scenario } from './market-examples.js'

/** Use the same selectable text in cards and details, including inside buttons. */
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
    <span className="market-scenario" data-topic={scenario.icon}>
      <span className="market-scenario-label">
        <Icon name={scenario.icon} size={18} />
        {label}
      </span>
      <span className="market-scenario-prompt">{prompt}</span>
      <span className="market-scenario-flow">
        <span>{input}</span>
        <Icon name="arrow-right" size={18} />
        <span>{goal}</span>
      </span>
    </span>
  )
}
