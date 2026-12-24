import type { PackageModelUsageResult } from '@agnes/protocol'
import { FactList, type FactRow, SettingsState } from '@agnes/web-ui'
import { useEffect, useState } from 'react'
import type { PluginAdminApi } from '../api.js'
import type { PluginAdminViewContext } from './page.js'

type Text = PluginAdminViewContext['t']
type Model = PackageModelUsageResult['models'][number]

const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros < 1e6 ? 4 : 2)}`
const count = (value: number) => value.toLocaleString('en-US')

/** One model on one line: calls, tokens, and the cost with the calls it leaves out. */
function summary(row: Model, t: Text): string {
  const priced = row.calls > row.unpricedCalls
  return [
    t('usage.calls', { count: count(row.calls) }),
    t('usage.tokens', {
      input: count(row.input + row.cacheRead + row.cacheWrite),
      output: count(row.output),
    }),
    ...(priced ? [usd(row.usdMicros)] : []),
    ...(row.unpricedCalls ? [t('usage.unpriced', { count: count(row.unpricedCalls) })] : []),
  ].join(' · ')
}

/** What a plugin's background service spent on the owner's models; conversations show their own use. */
export function PluginModelUsage({ api, id, t }: { api: PluginAdminApi; id: string; t: Text }) {
  const [reader] = useState(() => api)
  const [usage, setUsage] = useState<PackageModelUsageResult | 'failed'>()
  useEffect(() => {
    let current = true
    reader.modelUsage(id).then(
      (next) => current && setUsage(next),
      () => current && setUsage('failed'),
    )
    return () => {
      current = false
    }
  }, [reader, id])
  if (usage === undefined) return null
  const title = t('usage.title')
  return (
    <section data-testid="plugin-model-usage" aria-label={title}>
      <h3>{title}</h3>
      {usage === 'failed' ? (
        <SettingsState tone="error">{t('usage.failed')}</SettingsState>
      ) : usage.models.length ? (
        <FactList
          rows={usage.models.map(
            (row): FactRow => ({
              key: JSON.stringify([row.route, row.model]),
              label: `${row.route} / ${row.model}`,
              value: summary(row, t),
            }),
          )}
        />
      ) : (
        <p className="plugin-overview-capability-empty">{t('usage.none')}</p>
      )}
    </section>
  )
}
