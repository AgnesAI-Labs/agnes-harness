import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { safeAuthoringOutput } from '../src/authoring.js'
import { DEFAULT_RULES, type RedactRules, redact, redactText } from '../src/redact.js'

// Keep synthetic credentials and user paths out of the repository's literal scanner while still
// exercising the exact runtime shapes the redactor must catch.
const posixHome = ['/', 'home', '/', 'alice'].join('')
const macHome = ['/', 'Users', '/', 'alice'].join('')
const workspaceRoot = `${posixHome}/proj`
const awsKey = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('')
const githubToken = ['ghp', '_', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'].join('')

const rules: RedactRules = {
  ...DEFAULT_RULES,
  paths: { home: posixHome, workspaceRoot, username: 'alice' },
}

it.each([
  ['/tmp/authoring 中文 #% project', false],
  ['C:\\synthetic\\authoring 中文 #% project', true],
  // An 8.3 short name, as a Windows temp directory often has: pathToFileURL encodes its '~'.
  ['C:\\SYNTHE~1\\authoring 中文 #% project', true],
  ['\\\\server\\share\\authoring 中文 #% project', true],
])('retains candidate-relative authoring locations for %s', (directory, windows) => {
  const separator = windows ? '\\' : '/'
  for (const staging of ['', `node_modules${separator}.authoring-tests${separator}`]) {
    const file = `${directory}${separator}${staging}test${separator}fail.test.mjs`
    for (const location of [
      file,
      pathToFileURL(file, { windows }).href,
      ...(windows ? [file.replace(/\\/g, '\\\\')] : []),
    ]) {
      expect(safeAuthoringOutput(`location: ${location}:4:1`, 16384, directory)).toBe(
        'location: ./test/fail.test.mjs:4:1',
      )
    }
  }
  const privateFile = `${windows ? 'D:\\private' : '/private'}/hidden.test.mjs`
  expect(safeAuthoringOutput(`location: ${privateFile}:4:1`, 16384, directory)).toBe(
    'location: [REDACTED:path]',
  )
  const lookalike = pathToFileURL(`${directory}-other/test.mjs`, { windows }).href
  expect(safeAuthoringOutput(`location: ${lookalike}:4:1`, 16384, directory)).toBe(
    'location: [REDACTED:path]',
  )
})

describe('redactText', () => {
  it('masks every built-in secret family and counts repeated hits', () => {
    const result = redactText(
      [
        `aws ${awsKey}`,
        `github ${githubToken}`,
        'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc',
        'keys sk-abcdefghijklmnop and sk-qrstuvwxyzABCDEF',
      ].join(' '),
      rules,
    )

    expect(result.text).toBe(
      'aws [REDACTED:aws] github [REDACTED:github] jwt [REDACTED:jwt] keys [REDACTED:sk] and [REDACTED:sk]',
    )
    expect(result.hits).toEqual({ aws: 1, github: 1, jwt: 1, sk: 2 })
  })

  it('preserves secret references and masks only assigned values', () => {
    const result = redactText(
      'secret://plain is a reference; secret://shell = hunter2; "secret://json": "value with spaces"',
      rules,
    )
    expect(result.text).toBe(
      'secret://plain is a reference; secret://shell = [REDACTED:secret]; "secret://json": "[REDACTED:secret]"',
    )
    expect(result.hits).toEqual({ secret: 2 })
  })

  it('normalizes the most specific paths first and masks PII', () => {
    const result = redactText(
      `see ${workspaceRoot}/src/a.ts, ${posixHome}/.ssh, ${macHome}/x; mail a.b@example.com phone 13812345678 id 11010119900101123X`,
      rules,
    )
    expect(result.text).toBe(
      'see <workspace>/src/a.ts, ~/.ssh, ~/x; mail [REDACTED:email] phone [REDACTED:phone] id [REDACTED:id]',
    )
    expect(result.hits).toMatchObject({ email: 1, phone: 1, id: 1 })
  })

  it('does not normalize a path whose username merely shares a prefix', () => {
    const lookalikes = `${posixHome}2/file ${macHome}2/file`
    expect(redactText(lookalikes, rules).text).toBe(lookalikes)
  })

  it('honours disabled groups and applies custom rules last', () => {
    const custom: RedactRules = {
      secrets: false,
      paths: false,
      pii: false,
      custom: [{ pattern: 'acme-\\d+', flags: 'gi', replace: '[ACME]' }],
    }
    const result = redactText(`sk-abcdefghijklmnop ${posixHome} a@b.com ACME-12 acme-13`, custom)
    expect(result.text).toBe(`sk-abcdefghijklmnop ${posixHome} a@b.com [ACME] [ACME]`)
    expect(result.hits).toEqual({ 'custom:acme-\\d+': 2 })
  })
})

describe('redact', () => {
  it.each([
    ['C:\\Users\\Alice\\项目 [a]', 'c:/users/ALICE/项目 [a]'],
    ['C:/Users/Alice/project/', 'C:\\Users\\Alice\\project'],
    ['\\\\server\\share\\work', '\\\\SERVER\\share\\work'],
  ])('redacts raw and JSON-escaped Windows paths for %s without corrupting JSON', (root, spelling) => {
    const windowsRules = { ...rules, paths: { workspaceRoot: root } }
    const input = { path: `${spelling}\\secret.txt`, exact: spelling }
    const serialized = JSON.stringify(input)
    const output = redactText(serialized, windowsRules)
    expect(JSON.parse(output.text)).toEqual({ path: '<workspace>\\secret.txt', exact: '<workspace>' })
    expect(output.hits['path:workspace']).toBe(2)
    expect(redact(input, windowsRules)).toEqual({ path: '<workspace>\\secret.txt', exact: '<workspace>' })
    expect(redactText(`${spelling}/file`, windowsRules).text).toBe('<workspace>/file')
    const lookalike = `${spelling}-other/file`
    expect(redactText(lookalike, windowsRules).text).toBe(lookalike)
    expect(JSON.parse(redactText(JSON.stringify({ path: lookalike }), windowsRules).text)).toEqual({
      path: lookalike,
    })
  })

  it('keeps POSIX path case sensitivity while handling Windows home prefixes', () => {
    expect(redactText('/Home/Alice/x', { ...rules, paths: { home: '/home/alice' } }).text).toBe(
      '/Home/Alice/x',
    )
    expect(redactText('"c:\\USERS\\alice"', { ...rules, paths: { home: 'C:\\Users\\Alice\\' } }).text).toBe(
      '"~"',
    )
  })
  it('recurses through JSON values without changing keys or the input', () => {
    const input = {
      'a.b@example.com': ['token: ACME-12345', 'sample: ACME-6789', 1, true, null],
      nested: { value: `${workspaceRoot}/private.txt` },
    }
    const output = redact(input, {
      ...rules,
      custom: [{ pattern: 'ACME-\\d+', replace: '[ACME]' }],
    })

    expect(output).toEqual({
      'a.b@example.com': ['token: [REDACTED:secret]', 'sample: [ACME]', 1, true, null],
      nested: { value: '<workspace>/private.txt' },
    })
    expect(input.nested.value).toBe(`${workspaceRoot}/private.txt`)
  })
})

it('removes synthetic Ark credentials split by display controls', () => {
  const body = 'synthetic_observer_fixture'
  expect(redactText('ark-\u200b' + body, DEFAULT_RULES).text).not.toContain(body)
  for (const label of ['task-configuration-loader', 'desk-configuration-loader'])
    expect(redactText(label, DEFAULT_RULES).text).toBe(label)
  expect(redactText('benchmark-run dark-mode bookmark-icon', DEFAULT_RULES).text).toBe(
    'benchmark-run dark-mode bookmark-icon',
  )
})

it('handles custom matches across scan windows and rejects ambiguous repetitions', () => {
  const rule = { pattern: 'fixture-[0-9]+', replace: '[fixture]' }
  const padding = 'a'.repeat(16380)
  const value = padding + 'fixture-' + '1'.repeat(40000) + ' tail'
  expect(redactText(value, { ...DEFAULT_RULES, pii: false, custom: [rule] }).text).toBe(
    padding + '[fixture] tail',
  )
  expect(() => redactText('', { ...DEFAULT_RULES, custom: [{ ...rule, pattern: '(a+)+$' }] })).toThrow()
})

it('masks escaped quoted reference bindings and Markdown or sentence path delimiters', () => {
  const rules = {
    ...DEFAULT_RULES,
    paths: { workspaceRoot: '/work/project', extraRoots: [String.raw`C:\data\project`] },
  }
  for (const depth of [1, 2, 3]) {
    let numeric = JSON.stringify({ 'secret://pin': 12345, public: true })
    for (let i = 0; i < depth; i++) numeric = JSON.stringify(numeric)
    let redacted = redactText(numeric, rules).text
    for (let i = 0; i < depth; i++) redacted = JSON.parse(redacted)
    expect(JSON.parse(redacted)).toEqual({ 'secret://pin': '[REDACTED:secret]', public: true })
    let source = JSON.stringify({ 'secret://ref': 'private "quoted" value', public: 'visible' })
    for (let i = 0; i < depth; i++) source = JSON.stringify(source)
    let masked = redactText(source, rules).text
    for (let i = 0; i < depth; i++) masked = JSON.parse(masked)
    expect(JSON.parse(masked)).toEqual({ 'secret://ref': '[REDACTED:secret]', public: 'visible' })
  }
  for (const [url, expected] of [
    ['manual#intro', 'manual#[REDACTED:url]'],
    ['page?k=v', 'page?k=[REDACTED:url]'],
    ['page?token=v', 'page?token=[REDACTED:url]'],
    ['a(b)?k=(v)', 'a(b)?k=[REDACTED:url]'],
  ])
    expect(redactText('[guide](https://example.org/' + url + ').', rules).text).toBe(
      '[guide](https://example.org/' + expected + ').',
    )
  expect(redactText('[x](https://x.org/#one)[y](https://y.org/#two)', rules).text).toBe(
    '[x](https://x.org/#[REDACTED:url])[y](https://y.org/#[REDACTED:url])',
  )
  const nested = 'log "secret://ref": {"v":["first",{"q":"}"}],"other":"last"}; public'
  expect(redactText(nested, rules).text).toBe('log "secret://ref": "[REDACTED:secret]"; public')
  const begin = '-----BEGIN ' + 'RSA PRIVATE KEY-----\n'
  const end = '\n-----END ' + 'RSA PRIVATE KEY-----'
  for (const input of [begin + begin + 'body' + end, begin + 'body\n-----END EC PRIVATE KEY-----'])
    expect(redactText(input + '\nstill private', rules).text).toBe('[REDACTED:secret]')
  const text =
    String.raw`"secret://binding": "first\" last" C:\data\project.` + ' `/work/project` /work/project.sibling'
  const result = redactText(text, rules).text
  expect(result).not.toContain('last')
  expect(result).toContain('<workspace>. `<workspace>` /work/project.sibling')
})

it('redacts the admitted canonical temp workspace and its public path in diagnostics from macOS', () => {
  const local = { ...rules, paths: { workspaceRoot: '/private/tmp/project' } }
  expect(redactText('Use `/tmp/project` or /private/tmp/project/file. Keep /tmp/project2.', local).text).toBe(
    'Use `<workspace>` or <workspace>/file. Keep /tmp/project2.',
  )
})

it('masks primitive diagnostic credentials while preserving exact numeric metrics', async () => {
  const { REDACTED, redactDiagnostic, redactDiagnosticText } = await import('../src/diagnostics-redact.js')
  expect(redactDiagnostic({ passwd: 123n, private_key: false, 'secret://pin': 10, firstToken: 5 })).toEqual({
    passwd: REDACTED,
    private_key: REDACTED,
    'secret://pin': REDACTED,
    firstToken: 5,
  })
  expect(redactDiagnosticText('{"api_key":12345678901234567890,"count":12345678901234567890}')).toBe(
    '{"api_key":"***REDACTED***","count":12345678901234567890}',
  )
})
