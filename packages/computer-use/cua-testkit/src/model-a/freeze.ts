import { check, choice, fields, number, sha } from './evidence.js'
import { deck, digest, policy } from './plan.js'

const buildKeys = [
  'commit',
  'agh',
  'plugin',
  'helper',
  'sequence',
  'contractSha256',
  'manifestSha256',
  'promptSha256',
] as const
const inputs = [
  'platform',
  'arch',
  'osBuild',
  'client',
  'editorVersions',
  'model',
  'modelVersion',
  'route',
  'routeControl',
  'sampling',
  'view',
  'budgetMicros',
  'perTrialMicros',
  'phase',
  'A',
  'B',
] as const

function label(value: unknown, key: string) {
  check(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.+_:@-]{0,95}$/.test(value), key)
  return value
}

function build(input: unknown) {
  const b = fields(input, buildKeys)
  check(typeof b.commit === 'string' && /^[a-f0-9]{9,40}$/.test(b.commit), 'build commit')
  const sequence = number(b.sequence, 'sequence')
  check(sequence > 0, 'signed release sequence')
  return {
    commit: b.commit,
    agh: label(b.agh, 'AGH version'),
    plugin: label(b.plugin, 'plugin version'),
    helper: label(b.helper, 'Helper build'),
    sequence,
    contractSha256: sha(b.contractSha256),
    manifestSha256: sha(b.manifestSha256),
    promptSha256: sha(b.promptSha256),
  }
}

export function pins(value: unknown) {
  return settings(value, false)
}

export function comparisonSettings(value: unknown) {
  return freeze(settings(value, true))
}

function settings(value: unknown, comparison: boolean) {
  const cfg = fields(value, inputs)
  const platform = choice(cfg.platform, ['darwin', 'win32'], 'platform')
  const arch = choice(cfg.arch, ['arm64', 'x64'], 'architecture')
  const phase = choice(cfg.phase, ['calibration', 'A', 'paired', 'diagnostics-v1'], 'phase')
  if (comparison) check(phase === 'paired' && (platform !== 'win32' || arch === 'x64'), 'B/C target')
  else
    check(
      (platform === 'win32') === (phase === 'diagnostics-v1') && (platform !== 'win32' || arch === 'x64'),
      'Windows diagnostics only',
    )
  const budgetMicros = number(cfg.budgetMicros, 'budget')
  const perTrialMicros = number(cfg.perTrialMicros, 'trial cost ceiling')
  check(budgetMicros >= perTrialMicros && perTrialMicros > 0, 'cost limits')
  const s = fields(cfg.sampling, ['temperature', 'topP', 'seed'])
  function sampling(field: string, min: number, max: number) {
    const x = s[field]
    if (x === 'provider') return x
    check(typeof x === 'number' && x >= min && x <= max && (field !== 'seed' || Number.isInteger(x)), field)
    return x
  }
  check(Array.isArray(cfg.editorVersions) && cfg.editorVersions.length === 2, 'editor versions')
  check(typeof cfg.model === 'string' && cfg.model.length <= 160, 'model')
  const model = cfg.model
    .split('/')
    .map((id) => label(id, 'model ID'))
    .join('/')
  const A = platform === 'win32' && cfg.A === null ? null : build(cfg.A)
  if (phase === 'diagnostics-v1') check(A === null, 'no Windows execution baseline')
  const B = phase === 'paired' ? build(cfg.B) : null
  if (A) check(A.commit.startsWith(policy.reference), 'A reference 460fa0c21')
  if (!A) check(cfg.A === null, 'no Windows execution baseline')
  if (!B) check(cfg.B === null, 'candidate only in paired phase')
  if (A && B) check(digest(A) !== digest(B), 'distinct candidate')
  return {
    platform,
    arch,
    phase,
    client: choice(cfg.client, ['CLI', 'Desktop'], 'client'),
    osBuild: label(cfg.osBuild, 'OS build'),
    editorVersions: cfg.editorVersions.map((v) => label(v, 'editor version')),
    model,
    modelVersion: label(cfg.modelVersion, 'model snapshot'),
    route: label(cfg.route, 'route alias'),
    routeControl: choice(cfg.routeControl, ['pinned', 'uncontrolled'], 'route control'),
    sampling: {
      temperature: sampling('temperature', 0, 2),
      topP: sampling('topP', 0, 1),
      seed: sampling('seed', 0, 2147483647),
    },
    view: choice(cfg.view, ['text', 'vision'], 'tool view'),
    budgetMicros,
    perTrialMicros,
    A,
    B,
  }
}
export type Pins = ReturnType<typeof pins>

// The operator keeps the source pins separately. Never copy account aliases,
// model IDs, editor versions or routing configuration to the trial ledger.
export function freeze(cfg: Pins) {
  const {
    phase,
    platform,
    arch,
    client,
    view,
    routeControl,
    sampling,
    perTrialMicros,
    budgetMicros,
    A,
    B,
    ...privatePins
  } = cfg
  const frozen = {
    phase,
    platform,
    arch,
    client,
    view,
    routeControl,
    sampling,
    perTrialMicros,
    budgetMicros,
    A: A && { ...A, agh: digest(A.agh), plugin: digest(A.plugin), helper: digest(A.helper) },
    B: B && { ...B, agh: digest(B.agh), plugin: digest(B.plugin), helper: digest(B.helper) },
    identitySha256: digest(privatePins),
    deckSha256: digest({ policy, samples: deck(platform) }),
    node: process.version,
  }
  return { ...frozen, lock: digest(frozen) }
}
export type Lock = ReturnType<typeof freeze>

export function pair(base: Lock, candidate: Pins) {
  const next = freeze(candidate)
  check(base.phase === 'A' && next.phase === 'paired', 'pair with frozen A')
  const original = freeze({ ...candidate, phase: 'A', B: null })
  check(base.lock === original.lock, 'A, environment, prompt or budget drift')
  return next
}
