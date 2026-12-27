import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function ciWebSelected(event, _ref, browsers = false) {
  return event === 'workflow_dispatch' && browsers
}

export function verifyWebResults(needs, { suite = 'gate' } = {}) {
  if (!['gate', 'nightly', 'narrow-nightly'].includes(suite)) throw new Error('Invalid browser suite')
  const selected = {
    'web-types': 'success',
    'web-native-linux': 'success',
    'web-native-macos': 'success',
    'web-local-linux': 'success',
    'web-local-macos': 'success',
    'web-quality-linux': 'success',
    'web-quality-macos': 'success',
    'e2e-web': suite === 'narrow-nightly' ? 'skipped' : 'success',
    'e2e-web-linux': suite === 'narrow-nightly' ? 'skipped' : 'success',
    'e2e-web-narrow-nightly': suite === 'gate' ? 'skipped' : 'success',
    'e2e-web-linux-narrow-nightly': suite === 'gate' ? 'skipped' : 'success',
  }
  for (const [job, result] of Object.entries(selected)) {
    if (needs[job]?.result !== result)
      throw new Error(`${job}: expected ${result}, received ${needs[job]?.result ?? 'missing'}`)
  }
}

export function verifyPlatformResults(needs, layer, event) {
  if (
    !['check', 'heavy'].includes(layer) ||
    !['pull_request', 'push', 'schedule', 'workflow_dispatch'].includes(event)
  )
    throw new Error('Invalid platform validation mode')
  if (needs.changes?.result !== 'success' || needs.changes?.outputs?.['docs-only'] !== 'false')
    throw new Error('Missing full-validation classification')
  // Pull requests run the fast tier on Linux and Windows and the heavy tier on Linux.
  const skippedOnPullRequests = { check: ['macos'], heavy: ['macos', 'windows'] }
  for (const platform of ['linux', 'macos', 'windows']) {
    const job = `${layer}-${platform}`
    const expected =
      event === 'pull_request' && skippedOnPullRequests[layer].includes(platform) ? 'skipped' : 'success'
    if (needs[job]?.result !== expected)
      throw new Error(`${job}: expected ${expected}, received ${needs[job]?.result ?? 'missing'}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'select') {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `web=${ciWebSelected(process.env.GITHUB_EVENT_NAME, process.env.GITHUB_REF, process.env.CI_BROWSERS === 'true')}\n`,
    )
  } else if (process.argv[2] === 'platforms') {
    verifyPlatformResults(
      JSON.parse(process.env.CI_NEEDS),
      process.env.PLATFORM_LAYER,
      process.env.GITHUB_EVENT_NAME,
    )
  } else {
    verifyWebResults(JSON.parse(process.env.CI_NEEDS), {
      suite: process.env.WEB_SUITE || 'gate',
    })
  }
}
