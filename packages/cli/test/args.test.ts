import { describe, expect, it } from 'vitest'
import { COMMANDS, type ParsedArgs, parseArgs, resolveMode, usage } from '../src/args.js'
import { routesProtocolConsole } from '../src/command-entry.js'
import { UsageError } from '../src/errors.js'
import { promptWords } from '../src/modes/prompt-input.js'
import { mistypedCommand } from '../src/suggest.js'
import { refuseTurnCapsOutsidePrint } from '../src/turn-caps.js'

const throws = (argv: string[]): UsageError => {
  try {
    parseArgs(argv)
  } catch (e) {
    if (e instanceof UsageError) return e
    throw e
  }
  throw new Error(`parseArgs(${JSON.stringify(argv)}) was expected to reject and did not`)
}

it('resolves a headless session selector only when parsed as an option', () => {
  expect(parseArgs(['-p', '--session', 'existing', 'hello']).resume).toBe('existing')
  expect(parseArgs(['-p', '--permission=read-only', '--resume', 'ID', 'review'])).toMatchObject({
    permission: 'read-only',
    resume: 'ID',
    positional: ['review'],
  })
  expect(() => parseArgs(['-p', '--misspelled=read-only'])).toThrow()
  for (const first of ['--key', '--session'])
    for (const next of ['--key', '--session'])
      expect(() => parseArgs(['-p', first, 'A', next, 'B'])).toThrow()
  expect(parseArgs(['-p', '--', '--session']).positional).toEqual(['--session'])
  expect(() => parseArgs(['-p', '--session', 'existing', '--continue'])).toThrow()
  expect(() => parseArgs(['doctor', '-p', '--session', 'existing'])).toThrow(/--session/)
})

describe('parseArgs: the common forms', () => {
  it('accepts a dash-leading prompt immediately after -p while parsing the subsequent mode', () => {
    expect(parseArgs(['-p', '-example', '--mode', 'json'])).toMatchObject({
      positional: ['-example'],
      print: true,
      mode: 'json',
    })
    expect(() => parseArgs(['-p', 'example', '--misspelled'])).toThrow(UsageError)
  })
  it('a bare prompt with the session-shaping flags', () => {
    const p = parseArgs([
      'fix the bug',
      '--profile',
      'local-dev',
      '--preset',
      'standard',
      '--model',
      'primary=gateway/deepseek-v4',
    ])
    expect(p.positional).toEqual(['fix the bug'])
    expect(p.profile).toBe('local-dev')
    expect(p.preset).toBe('standard')
    expect(p.model).toEqual({ slot: 'primary', route: 'gateway', model: 'deepseek-v4' })
    expect(p.print).toBe(false)
    expect(p.command).toBeUndefined()
  })

  it('collects session bundles, with the fusion-x preset adding its bundle once', () => {
    const fusion = '@agnes/fusion-x#fusion-x'
    expect(parseArgs([]).bundles).toBeUndefined()
    expect(parseArgs(['--preset', 'standard']).bundles).toBeUndefined()
    expect(parseArgs(['--preset', 'fusion-x']).bundles).toEqual([fusion])
    expect(parseArgs(['--bundle', fusion])).toMatchObject({ preset: 'fusion-x', bundles: [fusion] })
    expect(parseArgs(['--bundle', '@acme/kit#review', '--preset', 'fusion-x']).bundles).toEqual([
      '@acme/kit#review',
      fusion,
    ])
    expect(
      parseArgs(['--bundle', fusion, '--bundle', '@acme/kit#review', '--preset', 'fusion-x']).bundles,
    ).toEqual([fusion, '@acme/kit#review'])
    expect(parseArgs(['--bundle=@acme/kit#review']).bundles).toEqual(['@acme/kit#review'])
    for (const argv of [
      ['--bundle'],
      ['--bundle='],
      ['--bundle', fusion, '--bundle', fusion],
      ['--bundle', fusion, '--continue'],
      ['--bundle', fusion, '--resume', 'sid'],
      ['--agent', '@acme/kit#review', '--bundle', fusion],
      ['--preset', 'fusion-x', '--model', 'primary=deepseek/deepseek-v4-pro'],
      ['--bundle', fusion, '--model', 'primary=deepseek/deepseek-v4-pro'],
      ['--bundle', fusion, '--preset', 'standard'],
    ])
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError)
  })

  it('--no-alt-screen is a boolean flag of the interactive form, absent by default and listed in usage', () => {
    expect(parseArgs(['hello'])).not.toHaveProperty('noAltScreen')
    expect(parseArgs(['--no-alt-screen', 'hello'])).toMatchObject({
      noAltScreen: true,
      positional: ['hello'],
    })
    expect(usage()).toContain('--no-alt-screen')
  })

  it('--safe-mode and --ignore-rules are refused unless this client starts the host itself', () => {
    for (const flag of ['--safe-mode', '--ignore-rules']) {
      expect(parseArgs([flag, '--ephemeral'])).toMatchObject({ ephemeral: true })
      expect(parseArgs(['-p', 'x', flag, '--standalone'])).toMatchObject({ standalone: true })
      // The shared daemon, whether attached by default or named with --connect (even beside --standalone).
      expect(() => parseArgs([flag])).toThrow(/needs a private host/)
      expect(() => parseArgs([flag, '--connect', 'ws://h'])).toThrow(/needs a private host/)
      expect(() => parseArgs([flag, '--standalone', '--connect', 'ws://h'])).toThrow(/needs a private host/)
      expect(() => parseArgs(['sessions', flag, '--ephemeral'])).toThrow(/only to starting or resuming/)
    }
    expect(parseArgs(['--safe-mode', '--ephemeral'])).toMatchObject({ safeMode: true })
    expect(parseArgs(['--ignore-rules', '--ephemeral'])).toMatchObject({ ignoreRules: true })
  })

  it('-p with the one-shot flags', () => {
    const p = parseArgs(['-p', 'hi', '--mode', 'json', '--ephemeral', '--standalone'])
    expect(p).toMatchObject({
      print: true,
      mode: 'json',
      ephemeral: true,
      standalone: true,
      positional: ['hi'],
    })
  })

  it('--mode selects the one-shot form on its own, for both of its printing values', () => {
    expect(parseArgs(['--mode', 'json']).print).toBe(true)
    expect(parseArgs(['--mode', 'text']).print).toBe(true)
    expect(parseArgs(['--mode', 'stream-json']).print).toBe(true)
    // acp is a third form, not a printing one, so it does not set print.
    expect(parseArgs(['--mode', 'acp']).print).toBe(false)
  })

  it('--print is the long spelling of -p, and every boolean defaults to false', () => {
    expect(parseArgs(['--print']).print).toBe(true)
    const bare = parseArgs([])
    expect(bare).toEqual({
      positional: [],
      rest: [],
      print: false,
      help: false,
      version: false,
      continue: false,
      park: false,
      ephemeral: false,
      json: false,
      html: false,
      raw: false,
      repair: false,
      resolved: false,
      archived: false,
      force: false,
      probe: false,
    })
  })

  it('accepts --probe only for the provider doctor without changing ordinary argument parsing', () => {
    expect(parseArgs(['doctor', 'provider', '--probe'])).toMatchObject({
      command: 'doctor',
      positional: ['provider'],
      probe: true,
    })
    expect(parseArgs(['doctor', 'provider', '--json'])).toMatchObject({ probe: false, json: true })
  })

  it('every long value flag records its value under its own key', () => {
    const p = parseArgs(['--profile', 'a', '--preset', 'b', '--cwd', '/c', '--connect', 'unix:///s'])
    expect(p).toMatchObject({ profile: 'a', preset: 'b', cwd: '/c', connect: 'unix:///s' })
    expect(p.permission).toBeUndefined()
    for (const level of ['read-only', 'workspace-write', 'full-access', 'default'])
      expect(parseArgs(['--preset', 'b', '--permission', level])).toMatchObject({
        preset: 'b',
        permission: level,
      })
    expect(parseArgs(['--resume', 'sid']).resume).toBe('sid')
  })

  it('--tools and --disallowed-tools record exact names, deduplicated, for a new or resumed session', () => {
    expect(
      parseArgs(['--tools', 'read_file,grep,read_file', '--disallowed-tools', 'bash']).toolFilter,
    ).toEqual({
      allow: ['read_file', 'grep'],
      deny: ['bash'],
    })
    expect(parseArgs(['-p', 'go', '--disallowed-tools', 'bash,web_fetch']).toolFilter).toEqual({
      deny: ['bash', 'web_fetch'],
    })
    expect(parseArgs(['resume', 'sid', '--tools', 'read_file']).toolFilter).toEqual({ allow: ['read_file'] })
    expect(parseArgs(['--resume', 'sid', '--tools', 'read_file']).toolFilter).toEqual({
      allow: ['read_file'],
    })
    expect(parseArgs(['go']).toolFilter).toBeUndefined()
    expect(usage()).toContain('--disallowed-tools')
  })

  it('-h/-v are the short spellings of --help/--version', () => {
    expect(parseArgs(['-h']).help).toBe(true)
    expect(parseArgs(['--help']).help).toBe(true)
    expect(parseArgs(['-v']).version).toBe(true)
    expect(parseArgs(['--version']).version).toBe(true)
  })
})

describe('parseArgs: subcommands', () => {
  it('resume takes an id and still accepts the one-shot flags', () => {
    expect(parseArgs(['resume', 'abc', '-p', 'go on'])).toMatchObject({
      command: 'resume',
      positional: ['abc', 'go on'],
      print: true,
    })
  })

  it('export and import carry their own flags', () => {
    expect(
      parseArgs(['export', 'abc', '--format', 'sharegpt', '--html', '--raw', '-o', 'x.json']),
    ).toMatchObject({
      command: 'export',
      positional: ['abc'],
      format: 'sharegpt',
      html: true,
      raw: true,
      out: 'x.json',
    })
    expect(parseArgs(['export', 'abc', '--out', 'y.json']).out).toBe('y.json')
    expect(parseArgs(['import', 'f.jsonl', '--from', 'codex', '--key', 'agnes:t:a:cli:dm:x'])).toMatchObject({
      command: 'import',
      positional: ['f.jsonl'],
      from: 'codex',
      key: 'agnes:t:a:cli:dm:x',
    })
  })

  it('profile inspect keeps its words as positionals', () => {
    expect(parseArgs(['profile', 'inspect', 'local-dev', '--resolved'])).toMatchObject({
      command: 'profile',
      positional: ['inspect', 'local-dev'],
      resolved: true,
    })
  })

  it('recognizes computer-use status as an owned command grammar', () => {
    expect(parseArgs(['computer-use', 'status', '--json'])).toMatchObject({
      command: 'computer-use',
      positional: ['status'],
      json: true,
      rest: [],
    })
    expect(usage()).not.toContain('computer-use')
  })

  it('rejects retired doctor selectors without exposing values', () => {
    expect(throws(['doctor', 'computer-use', '--include', 'binary']).message).toBe('unknown flag --include')
    expect(throws(['computer-use', 'status', '--include', 'binary']).message).toBe('unknown flag --include')
    expect(throws(['-p', 'hi', '--meta']).message).toBe('unknown flag --meta')
    expect(throws(['doctor', 'computer-use', '--token=S3CR3T_MARKER']).message).toBe('unknown flag --token')
    expect(throws(['doctor', 'computer-use', '-S3CR3T_MARKER']).message).toBe('unknown flag')
  })

  it('acp is an alias that presets the mode', () => {
    expect(parseArgs(['acp', '--ephemeral'])).toMatchObject({ command: 'acp', mode: 'acp', ephemeral: true })
  })

  it.each([
    [
      ['ext', 'init', 'xinwei/foo', '--weird'],
      ['init', 'xinwei/foo', '--weird'],
    ],
    [
      ['daemon', 'start', '--profile', 'enterprise'],
      ['start', '--profile', 'enterprise'],
    ],
    [
      ['mcp', 'serve', '--stdio'],
      ['serve', '--stdio'],
    ],
    [
      ['serve', 'model-api', '--port', '8080'],
      ['model-api', '--port', '8080'],
    ],
    [
      ['web', '--port', '4180', '--home', '/tmp/agh-home'],
      ['--port', '4180', '--home', '/tmp/agh-home'],
    ],
    [
      ['start', '--port', '4180'],
      ['--port', '4180'],
    ],
    [['daemon'], []],
  ])('%j forwards everything after the command verbatim', (argv, rest) => {
    const p = parseArgs(argv as string[])
    expect(p.rest).toEqual(rest)
    expect(p.positional).toEqual([])
  })

  // The forwarded commands own their own grammar. A flag this grammar would reject, and a value
  // flag whose value would otherwise be eaten, both have to survive untouched.
  it('a forwarded command is not parsed at all, so its unknown flags do not reject', () => {
    expect(parseArgs(['ext', '--bogus', '--mode', 'rpc', '--']).rest).toEqual([
      '--bogus',
      '--mode',
      'rpc',
      '--',
    ])
  })

  it('a lone word one typo from a command is still a prompt, but is named for the hint', () => {
    expect(parseArgs(['sesions']).positional).toEqual(['sesions'])
    expect(mistypedCommand(parseArgs(['sesions']), COMMANDS)).toBe('sessions')
    expect(mistypedCommand(parseArgs(['sessions']), COMMANDS)).toBeUndefined()
    expect(mistypedCommand(parseArgs(['-p', 'sesions']), COMMANDS)).toBeUndefined()
    expect(mistypedCommand(parseArgs(['fix', 'the', 'bug']), COMMANDS)).toBeUndefined()
    expect(mistypedCommand(parseArgs(['hello']), COMMANDS)).toBeUndefined()
  })

  it('a word that is not a command is a prompt, not an error', () => {
    const unknown = parseArgs(['doctorr'])
    expect(unknown.command).toBeUndefined()
    expect(unknown.positional).toEqual(['doctorr'])
    // Only in first position: a command word later on is an ordinary positional.
    const late = parseArgs(['hello', 'daemon'])
    expect(late.command).toBeUndefined()
    expect(late.positional).toEqual(['hello', 'daemon'])
    expect(late.rest).toEqual([])
  })

  it('a lone dash is stdin data: a value for --file and --params, a positional otherwise', () => {
    expect(parseArgs(['triggers', 'add', '--file', '-']).file).toBe('-')
    expect(parseArgs(['api', 'session.list', '--params', '-']).params).toBe('-')
    expect(parseArgs(['queue', 'k', '-']).positional).toEqual(['k', '-'])
  })

  it('-- stops parsing and passes the remainder through as positionals', () => {
    expect(parseArgs(['-p', '--', '--not-a-flag', '-x']).positional).toEqual(['--not-a-flag', '-x'])
    expect(promptWords(parseArgs(['-p', '--', '- x']))).toEqual(['- x'])
  })

  it('a prompt that starts with a dash is text when it cannot be a flag, and --prompt takes it verbatim', () => {
    const task = '- You are given a PyTorch state dictionary'
    expect(parseArgs(['-p', task])).toMatchObject({ print: true, positional: [task] })
    expect(parseArgs(['-p', '- x']).positional).toEqual(['- x'])
    expect(parseArgs(['-p', '-x is not a flag here']).positional).toEqual(['-x is not a flag here'])
    expect(promptWords(parseArgs(['-p', '--prompt', '- x']))).toEqual(['- x'])
    expect(promptWords(parseArgs(['-p', '--prompt', '--json', 'more']))).toEqual(['--json', 'more'])
    expect(promptWords(parseArgs(['resume', 'abc', '-p', '--prompt', '-x']))).toEqual(['-x'])
    // --prompt-file names where the same text is; it is read later, by print mode.
    expect(parseArgs(['-p', '--prompt-file', 'task.txt'])).toMatchObject({
      print: true,
      promptFile: 'task.txt',
    })
    expect(parseArgs(['resume', 'abc', '-p', '--prompt-file=task.txt']).promptFile).toBe('task.txt')
    for (const argv of [
      ['-p', '--prompt-file'],
      ['-p', '--prompt-file', '--json'],
      ['-p', '--prompt', 'a', '--prompt-file', 'task.txt'],
      ['schedules', 'add', '--prompt-file', 'task.txt', '--every', '1h'],
    ])
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError)
    expect(usage()).toContain('[--prompt <text> | --prompt-file <file>]')
    // The new-session pre-pass leaves --prompt's value alone too.
    for (const flag of ['--worktree', '--worktree=x', '--add-dir']) {
      const parsed = parseArgs(['-p', '--prompt', flag])
      expect(promptWords(parsed)).toEqual([flag])
      expect(parsed).not.toHaveProperty('worktree')
      expect(parsed).not.toHaveProperty('addDir')
    }
    // Words after `--` join the prompt in order, after the ones before it.
    expect(promptWords(parseArgs(['-p', 'a', '--', '-b']))).toEqual(['a', '-b'])
    expect(parseArgs(['-p', 'hi', '--append-system-prompt', '- Be brief.']).appendSystemPrompt).toBe(
      '- Be brief.',
    )
    // One token that is a flag's shape is still a flag, and an unknown one is still refused.
    expect(throws(['-p', '-x']).message).toBe('unknown flag -x')
    expect(throws(['-p', '--bogus', 'go']).message).toBe('unknown flag --bogus')
    expect(throws(['-p', '--token=a b']).message).toBe('unknown flag --token')
    expect(throws(['-p', '--prompt']).message).toBe('--prompt needs a value')
    expect(throws(['--profile', '--json']).message).toBe('--profile needs a value')
    expect(throws(['--append-system-prompt', '--', '--help']).message).toBe(
      '--append-system-prompt needs a value',
    )
    expect(parseArgs(['--append-system-prompt=--']).appendSystemPrompt).toBe('--')
    expect(promptWords(parseArgs(['-p', '--prompt', '--', '--mode', 'json']))).toEqual(['--'])
  })
})

describe('parseArgs: every rejection says which check fired', () => {
  it.each([
    [['--bogus'], 'unknown flag --bogus'],
    [['--jsno'], 'unknown flag --jsno; did you mean --json?'],
    [['--no-alt-scren'], 'unknown flag --no-alt-scren; did you mean --no-alt-screen?'],
    [['-x'], 'unknown flag -x'],
    [['--profile'], '--profile needs a value'],
    [['--profile', '--preset', 'b'], '--profile needs a value'],
    [['--mode'], '--mode needs a value'],
    [['--mode', 'rpc'], '--mode must be one of text|json|stream-json|acp'],
    [['--format', 'yaml'], '--format must be one of agnes|sharegpt|claude-code'],
    [['--from', 'aider'], '--from must be one of claude-code|codex|pi|auto'],
    [['--permission', 'root'], '--permission must be one of read-only|workspace-write|full-access|default'],
    [['--model'], '--model expects <slot>=<route>/<model>'],
    [['--model', 'noequals'], '--model expects <slot>=<route>/<model>'],
    [['--model', 'primary=gateway'], '--model expects <slot>=<route>/<model>'],
    [['--model', '=gateway/x'], '--model expects <slot>=<route>/<model>'],
    [['--model', 'primary=/x'], '--model expects <slot>=<route>/<model>'],
    [['--model', 'primary=gateway/'], '--model expects <slot>=<route>/<model>'],
    [['--continue', '--resume', 'x'], '--continue and --resume are mutually exclusive'],
    // The empty string is the case a truthiness check would let through: `--continue --resume ''`
    // would then run the continue path while `resume` was set, and neither flag would mean what it
    // says. The exclusion is written against `!== undefined` for that reason, so it is pinned here.
    [['--continue', '--resume', ''], '--continue and --resume are mutually exclusive'],
    // The slot is a bare name, and the character class is what says so. Widened to anything at all,
    // `pri mary=r/m` and `a=b=c/d` both parse, and the wrong half of the argument ends up as the
    // slot a session's model is set on.
    [['--model', 'pri-mary=gateway/x'], '--model expects <slot>=<route>/<model>'],
    [['--model', 'pri mary=gateway/x'], '--model expects <slot>=<route>/<model>'],
    [['--model', 'primary.fast=gateway/x'], '--model expects <slot>=<route>/<model>'],
    [['--model', '1=gateway/x'], '--model expects <slot>=<route>/<model>'],
    [['--tools'], '--tools needs a value'],
    [['--disallowed-tools', '--json'], '--disallowed-tools needs a value'],
    [
      ['--tools', 'read,'],
      '--tools expects comma-separated tool names (letters, digits, underscore; no wildcards)',
    ],
    [
      ['--tools', 'read*'],
      '--tools expects comma-separated tool names (letters, digits, underscore; no wildcards)',
    ],
    [
      ['--disallowed-tools', 'a b'],
      '--disallowed-tools expects comma-separated tool names (letters, digits, underscore; no wildcards)',
    ],
    [
      ['--tools', Array.from({ length: 129 }, (_, n) => `t${n}`).join(',')],
      '--tools names more than 128 tools',
    ],
    [['--tools', 'a', '--tools', 'b'], '--tools was given twice; list every tool in one value'],
    [
      ['sessions', '--tools', 'a'],
      '--tools and --disallowed-tools apply only when starting or resuming a session',
    ],
    [
      ['--mode', 'acp', '--disallowed-tools', 'a'],
      '--tools and --disallowed-tools apply only when starting or resuming a session',
    ],
  ])('%j is rejected with %s', (argv, message) => {
    expect(throws(argv as string[]).message).toBe(message)
  })

  it.each([['--max-budget'], ['--max-turns'], ['--timeout'], ['--output-file']])(
    '%s is refused outside -p and allowed with it',
    (flag) => {
      for (const mode of ['tui', 'acp'])
        expect(() => refuseTurnCapsOutsidePrint(parseArgs([flag, '1']), mode)).toThrow(
          `${flag} is supported only with -p`,
        )
      expect(() => refuseTurnCapsOutsidePrint(parseArgs(['-p', flag, '1']), 'print')).not.toThrow()
    },
  )

  it('a rejection is a UsageError and carries exit code 2', () => {
    const e = throws(['--bogus'])
    expect(e).toBeInstanceOf(UsageError)
    expect(e.code).toBe(2)
  })

  // Inherited Object properties are not flags. `in` would say otherwise for all four of these, and
  // an inherited hit would either eat the next argument or write a function into the result.
  it.each([['toString'], ['constructor'], ['__proto__'], ['hasOwnProperty']])(
    '%s is a prompt word, not a flag lookup hit',
    (word) => {
      const p = parseArgs([word])
      expect(p.positional).toEqual([word])
      expect(p.rest).toEqual([])
      expect(Object.getPrototypeOf(p)).toBe(Object.prototype)
    },
  )

  it('--__proto__ is an unknown flag rather than a prototype write', () => {
    expect(throws(['--__proto__', '{}']).message).toBe('unknown flag')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

// resolveMode is a total function of four inputs. Every combination is listed with its expected
// answer written out, rather than a rule that could be the implementation restated.
const args = (o: Partial<ParsedArgs> = {}): ParsedArgs => ({ ...parseArgs([]), ...o })

describe('resolveMode', () => {
  it.each([
    [undefined, false, true, true, 'tui'],
    [undefined, false, true, false, 'print'],
    [undefined, false, false, true, 'print'],
    [undefined, false, false, false, 'print'],
    [undefined, true, true, true, 'print'],
    [undefined, true, true, false, 'print'],
    [undefined, true, false, true, 'print'],
    [undefined, true, false, false, 'print'],
    ['text', false, true, true, 'print'],
    ['text', true, true, true, 'print'],
    ['json', false, true, true, 'print'],
    ['json', true, true, true, 'print'],
    ['json', true, false, false, 'print'],
    ['acp', false, true, true, 'acp'],
    ['acp', true, true, true, 'acp'],
    ['acp', false, false, false, 'acp'],
    ['acp', true, false, false, 'acp'],
  ] as const)('mode=%s print=%s stdin=%s stdout=%s gives %s', (mode, print, stdin, stdout, expected) => {
    const p = args({ print, ...(mode ? { mode } : {}) })
    expect(resolveMode(p, { stdin, stdout })).toBe(expected)
  })

  it('the same answers hold when the flags come from a real argv', () => {
    expect(resolveMode(parseArgs([]), { stdin: true, stdout: true })).toBe('tui')
    expect(resolveMode(parseArgs([]), { stdin: false, stdout: true })).toBe('print')
    expect(resolveMode(parseArgs(['-p', 'x']), { stdin: true, stdout: true })).toBe('print')
    expect(resolveMode(parseArgs(['--mode', 'acp']), { stdin: true, stdout: true })).toBe('acp')
    expect(resolveMode(parseArgs(['acp']), { stdin: true, stdout: true })).toBe('acp')
  })
})

describe('usage', () => {
  it.each([
    'resume',
    'sessions',
    'export',
    'import',
    'doctor',
    'profile',
    'plugins',
    'dev',
    'package',
    'install',
    'consent',
    'stats',
    'config',
    'conformance',
    'daemon',
    'agh web',
    'agh start',
  ])('mentions %s', (c) => {
    expect(usage()).toContain(c)
  })

  it('does not list commands this build refuses, nor the removed --meta and --park', () => {
    expect(usage()).not.toMatch(/agh ext|mcp serve|serve model-api|--meta|--park/)
  })

  it('mentions every accepted flag spelling, so the grammar and the help text cannot drift', () => {
    const text = usage()
    expect(text.split('Advanced:')[0]).toContain('--agent <package#agent>')
    expect(text.split('Advanced:')[0]).not.toMatch(/--bundle|--preset|FDE/)
    expect(usage('zh-CN')).toContain('智能体')
    expect(usage('zh-CN')).toContain('应用恢复：agh app clear')
    for (const flag of [
      '--profile',
      '--preset',
      '--bundle',
      '--cwd',
      '--continue',
      '--resume',
      '--connect',
      '--model',
      '--mode',
      '--ephemeral',
      '--standalone',
      '--json',
      '--format',
      '--html',
      '--raw',
      '--from',
      '--key',
      '--resolved',
      '--version',
      '--help',
    ])
      expect(text, flag).toContain(flag)
  })
})

it('selects a versioned loop, including a scoped id, and refuses missing versions or resume overrides', () => {
  expect(parseArgs(['-p', 'hello', '--loop', '@example/dag@1.0.0']).loop).toEqual({
    id: '@example/dag',
    version: '1.0.0',
  })
  for (const argv of [
    ['--loop'],
    ['--loop', 'dag'],
    ['--loop', 'dag@'],
    ['--continue', '--loop', 'dag@1'],
    ['resume', 'id', '--loop', 'dag@1'],
  ])
    expect(() => parseArgs(argv)).toThrow(UsageError)
})

it('appends to a new session prompt only: refuses a resume, an agent, both flags and a missing value', () => {
  expect(parseArgs(['-p', 'hi', '--append-system-prompt', 'Be brief.']).appendSystemPrompt).toBe('Be brief.')
  expect(parseArgs(['-p', 'hi', '--append-system-prompt-file', 'rules.md']).appendSystemPromptFile).toBe(
    'rules.md',
  )
  for (const argv of [
    ['--append-system-prompt'],
    ['--append-system-prompt', 'a', '--append-system-prompt-file', 'b'],
    ['--continue', '--append-system-prompt', 'a'],
    ['--resume', 'id', '--append-system-prompt-file', 'a'],
    ['resume', 'id', '--append-system-prompt', 'a'],
    ['--agent', '@acme/kit#review', '--append-system-prompt', 'a'],
  ])
    expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError)
})

it('recognizes help before forwarding commands and leaves stdio arguments as data', () => {
  for (const command of [
    'serve',
    'web',
    'start',
    'mcp',
    'skills',
    'resources',
    'daemon',
    'ext',
    'plugins',
    'package',
    'install',
    'doctor',
    'config',
  ]) {
    expect(parseArgs([command, '--help']).help, command).toBe(true)
    expect(parseArgs([command, 'test', '--help']).help, command).toBe(true)
  }
  expect(parseArgs(['mcp', 'add', 'example', '--arg', '--help']).help).toBe(false)
  expect(parseArgs(['mcp', 'serve', '--', '--help']).help).toBe(false)
  expect(parseArgs(['install', 'file:./example', '--yes']).yes).toBe(true)
})

it('keeps candidate review digests supplied by the human instead of selecting the latest draft', () => {
  expect(
    parseArgs(['plugins', 'skill-import', 'commit', 'skill-install-fixture', 'a'.repeat(64)]).positional,
  ).toEqual(['skill-import', 'commit', 'skill-install-fixture', 'a'.repeat(64)])
  expect(usage()).toContain('plugins skill-import prepare')
  const candidateHash = 'sha256-' + 'a'.repeat(64),
    reviewHash = 'sha256-' + 'b'.repeat(64)
  expect(
    parseArgs([
      'plugins',
      'candidates',
      'approve',
      'candidate-' + 'c'.repeat(32),
      '--candidate-hash',
      candidateHash,
      '--review-hash',
      reviewHash,
    ]),
  ).toMatchObject({ command: 'plugins', candidateHash, reviewHash })
  for (const flag of ['--candidate-hash', '--review-hash'])
    expect(() => parseArgs(['plugins', 'candidates', 'approve', flag])).toThrow(UsageError)
})

it('selects an explicit agent without exposing bundle knowledge and refuses conflicting or resumed targets', () => {
  expect(parseArgs(['-p', 'hello', '--agent', '@acme/kit#review']).agent).toBe('@acme/kit#review')
  for (const argv of [
    ['--agent'],
    ['--agent', 'missing-ref'],
    ['--agent', '@acme/kit#review', '--loop', 'dag@1'],
    ['--agent', '@acme/kit#review', '--preset', 'safe'],
    ['--agent', '@acme/kit#review', '--permission', 'read-only'],
    ['--continue', '--agent', '@acme/kit#review'],
    ['tools', '--session', 'existing', '--agent', '@acme/kit#review'],
  ])
    expect(() => parseArgs(argv)).toThrow()
})

it('routes startup diagnostics before attached and separated JSON mode options', () => {
  expect(routesProtocolConsole(['-p', '--prompt', '--', '--mode', 'json'])).toBe(true)
  expect(routesProtocolConsole(['-p', '--prompt', '--json'])).toBe(false)
  for (const mode of ['json', 'stream-json']) {
    expect(routesProtocolConsole(['-p', '--mode=' + mode])).toBe(true)
    expect(routesProtocolConsole(['-p', '--mode', mode])).toBe(true)
    expect(routesProtocolConsole(['-p', '--', '--mode=' + mode])).toBe(false)
  }
})
