import { expect, it } from 'vitest'
import * as api from '../src/index.js'

it.each([
  ['AKIA1234567890ABCDEF', '[REDACTED:aws]'],
  ['AKIAIOSFODNN7EXAMPLEKEY', '[REDACTED:aws]'],
  ['ghp_' + 'a'.repeat(36), '[REDACTED:github]'],
  ['sk_live_51TestSecretValue999', '[REDACTED:sk]'],
  ['STRIPE_LIVE_SECRET=sk_live_51TestSecretValue999', 'STRIPE_LIVE_SECRET=[REDACTED:sk]'],
  ['password=sk_live_' + 'A'.repeat(20) + '_canarySuffix', 'password=[REDACTED]'],
  ['sk-' + 'a'.repeat(16), '[REDACTED:sk]'],
  ['Authorization: Bearer abcdefghijklmnop', 'Authorization: [REDACTED] [REDACTED]'],
  ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: [REDACTED] [REDACTED]'],
  ['"password":"hello"', '"password":"[REDACTED]"'],
  ['token: true', 'token: "[REDACTED]"'],
  [String.raw`secret://binding="first\" last"`, 'secret://binding="[REDACTED:secret]"'],
  ['secret://service=value', 'secret://service=[REDACTED:secret]'],
  [
    '{"secret://pin":12345,"secret://flag":true}',
    '{"secret://pin":"[REDACTED:secret]","secret://flag":"[REDACTED:secret]"}',
  ],
  ['["secret://service=value"]', '["secret://service=[REDACTED:secret]"]'],
  ['["prefix secret://pin=123 suffix"]', '["prefix secret://pin=[REDACTED:secret] suffix"]'],
  ['secret://pin=123', 'secret://pin="[REDACTED:secret]"'],
  ['MY_sk-' + 'a'.repeat(16), 'MY_[REDACTED:sk]'],
  ['MY_agh_sk_' + 'fixture', 'MY_[REDACTED]'],
  ['MY_pk_live_' + 'a'.repeat(16), 'MY_[REDACTED:sk]'],
  [
    'task-configuration-loader desk-configuration-loader',
    'task-configuration-loader desk-configuration-loader',
  ],
  ['see secret://service', 'see secret://service'],
  ['a basic understanding, deadbeef0123456789', 'a basic understanding, deadbeef0123456789'],
  ['hello\u200b <|im_start|> <untrusted id="x">', 'hello [removed:special-token] [removed:untrusted-tag]'],
])('redacts the public text contract %s', (text, want) => {
  expect(api.redactSecrets(text)).toBe(want)
})
it('masks unterminated long secrets without losing ordinary evidence', () => {
  const secret = 'z'.repeat(100000)
  expect(api.redactSecrets('password="' + secret)).toBe('password="[REDACTED]"')
  const repeatedPrefix = 'eyJx'.repeat(32000)
  expect(api.redactSecrets(repeatedPrefix)).toBe(repeatedPrefix)
  expect(api.redactSecrets(repeatedPrefix + '.payload.signature')).toBe('[REDACTED:jwt]')
  expect(api.redactSecrets('commit ' + 'a'.repeat(40))).toBe('commit ' + 'a'.repeat(40))
})
it.each(['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '])(
  'masks complete and truncated %sprivate keys',
  (prefix) => {
    const start = '-----BEGIN ' + prefix + 'PRIVATE KEY-----\n'
    const end = '\n-----END ' + prefix + 'PRIVATE KEY-----'
    expect(api.redactSecrets(start + 'synthetic\nbody' + end + ' visible')).toBe('[REDACTED:pem] visible')
    expect(api.redactSecrets(start + start + 'body' + end + ' still private')).toBe('[REDACTED:pem]')
    expect(api.redactSecrets(start.repeat(20000) + 'private')).toBe('[REDACTED:pem]')
    expect(api.redactSecrets(start + 'body\n-----END OTHER PRIVATE KEY-----\ntail_secret')).toBe(
      '[REDACTED:pem]',
    )
  },
)

it('masks nested textual credential values while retaining public siblings', async () => {
  const { redactReferenceBindings } = await import('../src/reference-bindings.js')
  expect(JSON.parse(redactReferenceBindings('{"secret://pin":123,"public":true}').text)).toEqual({
    'secret://pin': '[REDACTED:secret]',
    public: true,
  })
  expect(JSON.parse(redactReferenceBindings('{"secret://pin":[1,2],"public":true}').text)).toEqual({
    'secret://pin': '[REDACTED:secret]',
    public: true,
  })
  for (const depth of [1, 2, 3]) {
    let numeric = JSON.stringify({ 'secret://pin': 12345, public: true })
    for (let i = 0; i < depth; i++) numeric = JSON.stringify(numeric)
    let redacted = api.redactSecrets(numeric)
    for (let i = 0; i < depth; i++) redacted = JSON.parse(redacted)
    expect(JSON.parse(redacted)).toEqual({ 'secret://pin': '[REDACTED:secret]', public: true })
    let source = JSON.stringify({ 'secret://ref': 'private "quoted" value', public: 'visible' })
    for (let i = 0; i < depth; i++) source = JSON.stringify(source)
    let masked = api.redactSecrets(source)
    for (let i = 0; i < depth; i++) masked = JSON.parse(masked)
    expect(JSON.parse(masked)).toEqual({ 'secret://ref': '[REDACTED:secret]', public: 'visible' })
  }
  const source = '{"password":{"private":["SYNTHETIC_A",{"v":"SYNTHETIC_B"}]},"public":"visible"}'
  expect(JSON.parse(api.redactSecrets(source))).toEqual({ password: '[REDACTED]', public: 'visible' })
  expect(api.redactSecrets(source.slice(0, 45))).not.toContain('SYNTHETIC_')
  expect(
    JSON.parse(api.redactSecrets(JSON.stringify({ clientSecret: ['SYNTHETIC_C'], public: 'visible' }))),
  ).toEqual({ clientSecret: '[REDACTED]', public: 'visible' })
  for (const key of ['password', 'token', 'secret']) {
    const input = JSON.stringify(
      JSON.stringify(JSON.stringify({ [key]: 'a "quoted" fixture', public: true })),
    )
    expect(JSON.parse(JSON.parse(JSON.parse(api.redactSecrets(input))))).toEqual({
      [key]: '[REDACTED]',
      public: true,
    })
  }
  const embedded = JSON.stringify(
    JSON.stringify({ password: ['} quoted', 'SYNTHETIC_C'], public: 'visible' }),
  )
  expect(JSON.parse(JSON.parse(api.redactSecrets(embedded)))).toEqual({
    password: '[REDACTED]',
    public: 'visible',
  })
})

it('preserves a complete typed marker across final masking and covers an assigned suffix', () => {
  expect(api.redactSecrets('token=[REDACTED:aws]')).toBe('token=[REDACTED:aws]')
  expect(api.redactSecrets('token=[REDACTED:aws]_privateSuffix')).not.toContain('privateSuffix')
})
