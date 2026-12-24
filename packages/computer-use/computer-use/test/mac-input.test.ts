import { expect, it } from 'vitest'
import { approvedBody, submissionIntent, submissionRequest, writeGuard } from '../src/runtime/input.js'

const input = (text: string) => ({ text, seq: 5 })
it.each(['粘贴「hello」', 'Please paste "hello".', '请粘贴“hello”。'])(
  'scopes explicit paste to the current value %s',
  (text) => {
    expect(approvedBody(input(text))).toEqual({ value: 'hello', sourceSeq: 5, paste: true })
  },
)
it.each([
  '不要粘贴「hello」',
  '不要输入「hello」',
  'do not type "hello"',
  'type "one" then type "two"',
  'paste text',
  '输入「密码」',
  'type "secret"',
  'type "abc\u0000"',
  '输入「」',
  'type "a\u200bb"',
  'paste "a" then paste "b"',
])('refuses ambiguous or private content %s', (text) => {
  expect(approvedBody(input(text))).toBeUndefined()
})
it('only uses an explicit current instruction or a subsequent visible draft', () => {
  const draft = { seq: 6, text: 'hello\n🌤️' }
  expect(approvedBody({ ...input('write'), draft })).toEqual({
    sourceSeq: 6,
    paste: false,
    value: draft.text,
  })
  expect(approvedBody({ ...input('write'), draft: { ...draft, seq: 5 } })).toBeUndefined()
  expect(approvedBody({ ...input('write'), draft: { ...draft, seq: Infinity } })).toBeUndefined()
  expect(approvedBody({ ...input('输入「」'), draft })).toBeUndefined()
  expect(approvedBody({ ...input('do not type "hello"'), draft })).toBeUndefined()
  expect(approvedBody({ ...input('write'), draft: { ...draft, text: '界'.repeat(1400) } })).toBeUndefined()
  expect(approvedBody({ ...input('打开文本编辑，创建空白文档并输入「你好，世界」'), draft })).toEqual({
    value: '你好，世界',
    sourceSeq: 5,
    paste: false,
  })
})
it.each(['个人', '群聊'])('distinguishes the destination and refuses incomplete versions for %s', (kind) => {
  const prefix = '账号「sender」向' + kind + '「contact」发送「hello」版本'
  for (const v of ['', '0', '01', '9007199254740992', '2，转发', '3.1']) {
    const source = input(prefix + v)
    expect(submissionRequest(source)).toBe(true)
    expect(submissionIntent(source)).toBeUndefined()
    expect(approvedBody({ ...source, draft: { seq: 6, text: 'other' } })).toBeUndefined()
  }
  expect(submissionIntent(input(prefix + '2'))).toEqual({
    account: 'sender',
    recipient: 'contact',
    recipientKind: kind === '个人' ? 'person' : 'group',
    content: 'hello',
    contentRevision: 2,
  })
})
it('prevents another write for the same user request after losing a receipt', () => {
  const guard = writeGuard()
  expect(guard.prepare('session', 5, 'create')).toBe(true)
  const sent = guard.begin('create')
  expect(guard.prepare('session', 5, 'retry')).toBe(false)
  expect(() => guard.begin('create')).toThrow()
  expect(guard.prepare('session', 6, 'new')).toBe(true)
  const second = guard.begin('new')
  sent()
  expect(guard.prepare('session', 6, 'retry')).toBe(false)
  second()
  expect(guard.prepare('session', 6, 'write')).toBe(true)
})
