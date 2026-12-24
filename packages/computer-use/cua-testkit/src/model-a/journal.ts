import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { freezeComparison } from './comparison.js'
import { check, fields, observe, template } from './evidence.js'
import { freeze, type Pins, pair } from './freeze.js'
import { digest } from './plan.js'
import { schedule, type Trial } from './score.js'

function save(path: string, value: unknown) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
export function load(path: string): unknown {
  const file = lstatSync(path)
  check(file.isFile() && file.size < 512 * 1024, 'regular JSON file under 512 KiB')
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function initializeComparison(dir: string, input: unknown) {
  check(isAbsolute(dir), 'absolute evidence directory')
  const plan = freezeComparison(input)
  mkdirSync(dir, { mode: 0o700 })
  save(join(dir, 'comparison.json'), plan)
  return plan
}

export function initialize(dir: string, cfg: Pins, reference?: string) {
  check(isAbsolute(dir), 'absolute evidence directory')
  check((cfg.phase === 'paired') === !!reference, 'reference A directory for paired phase')
  let frozen = freeze(cfg)
  if (reference) {
    const original = { ...cfg, phase: 'A' as const, B: null }
    const base = openJournal(reference, original)
    frozen = pair(base.lock, cfg)
  }
  mkdirSync(dir, { mode: 0o700 })
  save(join(dir, 'freeze.json'), frozen)
  return frozen
}

function instructions({ arm, sample }: Trial, cfg: Pins) {
  const preflight = {
    arm,
    caseId: sample.id,
    editor: sample.editor,
    mode: sample.mode,
    initial: sample.initial,
    fixture: sample.fixture,
    expected: sample.expected,
    view: cfg.view,
    release: cfg[arm]?.commit,
  }
  return preflight
}

export function attendedCommand(trial: Trial, cfg: Pins) {
  check(cfg.platform === 'darwin' && cfg[trial.arm], 'executable build')
  const primary = cfg.route + '/' + cfg.model
  if (cfg.client === 'Desktop') return { primary, toolScope: ['computer_use'], prompt: trial.sample.prompt }
  // The caller must supply the matching signed CLI and isolated lab directories.
  // Never pipe input, select print mode, grant access, or invoke a shell here.
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  const command = [
    'test -t 0 && test -t 1 &&',
    'AGH_HOME="${AGH_05A_HOME:?}" "${AGH_05A_CLI:?}"',
    '--profile local-dev --cwd "${AGH_05A_WORKSPACE:?}" --new --permission default',
    '--model ' + quote('primary=' + primary) + ' --tools computer_use --prompt ' + quote(trial.sample.prompt),
  ].join(' ')
  return { command }
}

export function openJournal(dir: string, cfg: Pins) {
  check(isAbsolute(dir) && lstatSync(dir).isDirectory(), 'evidence directory')
  const lock = freeze(cfg)
  check(JSON.stringify(load(join(dir, 'freeze.json'))) === JSON.stringify(lock), 'freeze mismatch')
  const run = schedule(lock)
  const files = new Set(readdirSync(dir))
  files.delete('freeze.json')
  let previous = lock.lock
  let pending: string | undefined
  // Each issued card is durable before its command can be displayed. Reopening
  // never displays it again. Link observations to the card and its predecessor.
  for (let i = 1; ; i++) {
    const start = String(i).padStart(4, '0') + '.start.json'
    const end = String(i).padStart(4, '0') + '.result.json'
    if (!files.delete(start)) break
    const trial = run.next()
    check(trial, 'unexpected trial')
    const card = fields(load(join(dir, start)), ['previous', 'arm', 'id', 'ticket'])
    check(card.previous === previous && card.arm === trial.arm && card.id === trial.sample.id, 'card binding')
    check(typeof card.ticket === 'string' && /^[a-f0-9-]{36}$/.test(card.ticket), 'trial ticket')
    if (!files.delete(end)) {
      pending = card.ticket
      break
    }
    const result = fields(load(join(dir, end)), ['card', 'observation'])
    check(result.card === digest(card), 'observation binding')
    const observed = observe(result.observation)
    run.record(trial.arm, trial.sample.id, observed)
    previous = digest(result)
  }
  check(files.size === 0, 'unexpected journal file or missing trial')
  const trial = run.next()
  const report = run.report()
  const ordinal = String(report.A.attempts + (report.B?.attempts ?? 0) + 1).padStart(4, '0')
  const current = trial ? instructions(trial, cfg) : null
  let written = false
  return {
    lock,
    report: { ...report, pending: pending ?? null, chainSha256: previous },
    next: { current, pending: pending ?? null, status: report.status },
    start() {
      check(trial && !pending && !written, 'available trial without outstanding evidence')
      const ticket = randomUUID()
      const card = { previous, arm: trial.arm, id: trial.sample.id, ticket }
      save(join(dir, ordinal + '.start.json'), card)
      written = true
      return { current, ticket, ...attendedCommand(trial, cfg) }
    },
    form() {
      check(pending, 'pending ticket')
      return { ticket: pending, observation: template() }
    },
    record(input: unknown) {
      check(trial && pending && !written, 'outstanding trial')
      const row = fields(input, ['ticket', 'observation'])
      check(row.ticket === pending, 'ticket mismatch')
      const observation = observe(row.observation)
      run.record(trial.arm, trial.sample.id, observation)
      const card = { previous, arm: trial.arm, id: trial.sample.id, ticket: pending }
      const result = { card: digest(card), observation }
      save(join(dir, ordinal + '.result.json'), result)
      written = true
      return { current, chainSha256: digest(result), status: run.report().status }
    },
  }
}
