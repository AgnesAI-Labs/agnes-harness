import { query } from './client.mts'

const what = process.argv[2] ?? 'both'
if (what !== 'settings')
  console.log('STATE', JSON.stringify(await query('superagent.state'), null, 1).slice(0, 6000))
if (what !== 'state')
  console.log('SETTINGS', JSON.stringify(await query('superagent.settings.get'), null, 1).slice(0, 9000))
process.exit(0)
