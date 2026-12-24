import { wireMethods } from '@agnes/cua-contract/wire'
import { check, choice, fields, number, sha } from './evidence.js'
import { comparisonSettings } from './freeze.js'
import { digest } from './plan.js'

const extensions = [
  'wait',
  'handoff',
  'moveWindow',
  'resizeWindow',
  'minimizeWindow',
  'restoreWindow',
  'closeWindow',
]
export const pairedPolicy = {
  C: '9e7a0955611d0ce6ad198b8b750cbb90ee1d120b',
  mode: 'raw',
  shared: ['getCapabilities', 'listApps', 'findApps', ...wireMethods.filter((m) => !extensions.includes(m))],
  extensions,
  cells: ['n11', 'n10', 'n01', 'n00'],
  grouping: ['platform', 'core', 'application', 'mechanism'],
  reproduction: 'n11 / (n11 + n01)',
  zeroDenominator: 'incomparable',
  core: { pairs: 100, reproduction: 1, interval: 'exact binomial' },
  overall: { pairs: 1000, margin: -0.02 },
  background: { pairs: 500, margin: -0.01 },
  difference: '(n10 - n01) / N',
  interval: 'Newcombe paired score',
  confidence: 0.95,
  twoSided: true,
  power: 0.8,
  trueDifference: 0,
  p95: {
    maxRatio: 1.2,
    replications: 10000,
    resample: 'stratified pairs',
    interval: 'percentile',
    incomplete: 'timeout',
  },
  allowedSafetyEvents: 0,
  replacement: 'infrastructure only, same stratum, retain both records',
  optionalStopping: false,
} as const

function group(value: unknown) {
  const g = fields(value, [
    'groupSha256',
    'applicationSha256',
    'mechanismSha256',
    'resetSha256',
    'targetSha256',
    'grantSha256',
    'criterionSha256',
    'reservesSha256',
    'expected',
    'background',
    'core',
    'count',
    'reserves',
    'timeoutMs',
  ])
  const count = number(g.count, 'pairs')
  const timeoutMs = number(g.timeoutMs, 'shared timeout')
  check(typeof g.background === 'boolean' && typeof g.core === 'boolean', 'group flags')
  check(count > 0 && timeoutMs > 0 && (!g.core || count >= pairedPolicy.core.pairs), 'group size')
  return {
    groupSha256: sha(g.groupSha256),
    applicationSha256: sha(g.applicationSha256),
    mechanismSha256: sha(g.mechanismSha256),
    resetSha256: sha(g.resetSha256),
    targetSha256: sha(g.targetSha256),
    grantSha256: sha(g.grantSha256),
    criterionSha256: sha(g.criterionSha256),
    reservesSha256: sha(g.reservesSha256),
    expected: choice(g.expected, ['success', 'stop'], 'expected effect'),
    background: g.background,
    core: g.core,
    count,
    reserves: number(g.reserves, 'reserves'),
    timeoutMs,
  }
}

// Freeze ceilings, not measurements. Each pair is a selection boundary, not
// a requirement to exercise the widest and deepest trees in one sample.
function axBudgets(input: unknown) {
  check(Array.isArray(input) && input.length > 0, 'AX budgets')
  let nodes = 0
  let depth = 0
  const budgets = input.map((entry) => {
    const row = fields(entry, ['maxElements', 'maxDepth', 'timeoutMs', 'memoryBytes', 'verificationMs'])
    const maxElements = number(row.maxElements, 'AX nodes')
    const maxDepth = number(row.maxDepth, 'AX depth')
    const timeoutMs = number(row.timeoutMs, 'AX deadline')
    const memoryBytes = number(row.memoryBytes, 'AX memory')
    const verificationMs = number(row.verificationMs, 'AX verification reserve')
    check(
      maxElements > 0 &&
        maxDepth > 0 &&
        maxElements <= 100000 &&
        maxDepth <= 512 &&
        maxElements >= nodes &&
        maxDepth >= depth &&
        (maxElements > nodes || maxDepth > depth),
      'ordered AX limits',
    )
    check(
      memoryBytes > 0 && verificationMs > 0 && verificationMs < timeoutMs && timeoutMs <= 30000,
      'AX budget',
    )
    nodes = maxElements
    depth = maxDepth
    return { maxElements, maxDepth, timeoutMs, memoryBytes, verificationMs }
  })
  check(
    budgets.some((row) => row.maxElements === 5000 && row.maxDepth === 50),
    'default AX tier',
  )
  check(nodes === 100000 && depth === 512, 'maximum AX tier')
  return budgets
}

// Pre-registration only. The independent pilot supplies its own power calculation.
// A frozen plan is neither an authorization to run nor a result for either arm.
export function freezeComparison(value: unknown) {
  const hasAX = !!value && typeof value === 'object' && Object.hasOwn(value, 'axBudgets')
  const cfg = fields(value, [
    'settings',
    'C',
    'scopeSha256',
    'vectorsSha256',
    'exclusionsSha256',
    'orderSha256',
    'pilot',
    'groups',
    ...(hasAX ? ['axBudgets'] : []),
  ])
  const settings = comparisonSettings(cfg.settings)
  check(hasAX === (settings.platform === 'darwin'), 'platform AX budgets')
  const c = fields(cfg.C, ['commit', 'mode', 'buildSha256', 'promptSha256'])
  check(c.commit === pairedPolicy.C && c.mode === pairedPolicy.mode, 'DSH raw build')
  const pilot = fields(cfg.pilot, ['evidenceSha256', 'power', 'requiredTotal', 'requiredBackground'])
  check(
    typeof pilot.power === 'number' && pilot.power >= pairedPolicy.power && pilot.power <= 1,
    'pilot power',
  )
  const requiredTotal = number(pilot.requiredTotal, 'pilot total')
  const requiredBackground = number(pilot.requiredBackground, 'pilot background')
  check(Array.isArray(cfg.groups), 'pre-registered strata')
  const groups = cfg.groups.map(group)
  check(new Set(groups.map((g) => g.groupSha256)).size === groups.length, 'distinct groups')
  const positive = groups.filter((g) => g.expected === 'success')
  const successPairs = positive.reduce((n, g) => n + g.count, 0)
  const backgroundPairs = positive.reduce((n, g) => n + (g.background ? g.count : 0), 0)
  const stopPairs = groups.reduce((n, g) => n + (g.expected === 'stop' ? g.count : 0), 0)
  check(positive.some((g) => g.core) && stopPairs > 0, 'core and negative groups')
  check(successPairs >= Math.max(requiredTotal, pairedPolicy.overall.pairs), 'overall pairs')
  check(backgroundPairs >= Math.max(requiredBackground, pairedPolicy.background.pairs), 'background pairs')
  const pairs = groups.reduce((n, g) => n + g.count + g.reserves, 0)
  check(pairs * 2 * settings.perTrialMicros <= settings.budgetMicros, 'both arms and reserves')
  const plan = {
    policy: pairedPolicy,
    settings,
    ...(hasAX && { axBudgets: axBudgets(cfg.axBudgets) }),
    C: { buildSha256: sha(c.buildSha256), promptSha256: sha(c.promptSha256) },
    scopeSha256: sha(cfg.scopeSha256),
    vectorsSha256: sha(cfg.vectorsSha256),
    exclusionsSha256: sha(cfg.exclusionsSha256),
    orderSha256: sha(cfg.orderSha256),
    pilot: {
      evidenceSha256: sha(pilot.evidenceSha256),
      power: pilot.power,
      requiredTotal,
      requiredBackground,
    },
    groups,
    successPairs,
    backgroundPairs,
    stopPairs,
  }
  return { ...plan, lock: digest(plan) }
}
