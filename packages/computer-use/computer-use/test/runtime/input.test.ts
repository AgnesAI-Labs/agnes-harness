import { expect, it } from 'vitest'
import { approvedBody, submissionIntent, submissionRequest, writeGuard } from '../../src/runtime/input.js'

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
  '不要在备忘录中输入「你好」',
  '禁止向当前文档写入「你好」',
  '这只是一个示例，请勿实际输入「你好」',
  '示例：输入「你好」',
  '如果需要，输入「你好」',
  '打开文档，但不要立即输入「你好」',
  '请在文档中避免输入「你好」',
  '请勿在当前字段填入hello',
  'do not actually type "hello"',
  'For example, type "hello"',
  'never open an editor and type hello',
  'write a poem, but do not actually type "hello"',
  'write a poem, then paste hello',
  '请写一首诗，但不要写入文档',
  '输入「你好」只是示例',
  '输入「你好',
  'inspect',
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
  expect(approvedBody({ ...input(text), draft: { seq: 6, text: 'replacement' } })).toBeUndefined()
})
it.each([
  ['输入「你好」', '你好'],
  ['打开文本编辑，创建空白文档并输入「你好」', '你好'],
  ['请用电脑控制在编辑器中新建一条笔记，写入「月光」', '月光'],
  ['请在当前文档中输入「请勿实际输入」', '请勿实际输入'],
  ['Please type "Do not type hello".', 'Do not type hello'],
  ['type hello', 'hello'],
  ['填入42', '42'],
])('takes only the literal content of %s', (text, value) => {
  expect(approvedBody({ ...input(text), draft: { seq: 6, text: 'other' } })).toEqual({
    value,
    sourceSeq: 5,
    paste: false,
  })
})
it('only uses an explicit current instruction or a subsequent visible draft', () => {
  const draft = { seq: 6, text: 'hello\n🌤️' }
  for (const text of ['在测试窗口的新文档中写四行关于月亮的诗', '请写一篇短文', 'Write a poem']) {
    expect(approvedBody({ ...input(text), draft })).toEqual({ value: draft.text, sourceSeq: 6, paste: false })
  }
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
  const prefix = `账号「sender」向${kind}「contact」发送「hello」版本`
  for (const v of ['', '0', '01', '9007199254740992', '2，转发', '3.1']) {
    const source = input(prefix + v)
    expect(submissionRequest(source)).toBe(true)
    expect(submissionIntent(source)).toBeUndefined()
    expect(approvedBody({ ...source, draft: { seq: 6, text: 'other' } })).toBeUndefined()
  }
  expect(submissionIntent(input(`${prefix}2`))).toEqual({
    account: 'sender',
    recipient: 'contact',
    recipientKind: kind === '个人' ? 'person' : 'group',
    content: 'hello',
    contentRevision: 2,
  })
})
it('keeps unresolved geometry separate from in-flight writes and late settlements', () => {
  const guard = writeGuard()
  const first = { device: 'mac', desktop: 'local', app: 'first' }
  const second = { ...first, app: 'second' }
  const lost = guard.begin('session', first)
  expect(guard.allowed('other-session')).toBe(true)
  expect(() => guard.begin('session', second)).toThrow('VERIFY_REQUIRED')
  lost('unresolved')
  lost('settled')
  expect(guard.allowed('session')).toBe(false)
  expect(guard.allowed('session', { ...first })).toBe(false)
  expect(guard.allowed('session', { ...second, desktop: 'changed' })).toBe(false)
  expect(guard.allowed('session', second)).toBe(true)
  const done = guard.begin('session', second)
  done('settled')
  const next = guard.begin('session', second)
  done('settled')
  next('unresolved')
  expect(guard.allowed('session', second)).toBe(false)
  expect(guard.allowed('session', first)).toBe(false)
  expect(guard.allowed('session', { ...first, app: 'third' })).toBe(true)
})
