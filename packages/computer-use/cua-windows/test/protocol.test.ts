import { readFileSync } from 'node:fs'
import {
  type ActionOptions,
  actionResults,
  type CuaOperation,
  createActionApi,
  validateActionResult,
  validateOperation,
} from '@agnes/cua/protocol'
import type { Method, MethodCall } from '@agnes/cua-contract'
import { assertWireFrame, packet, parseJson, records, requireWire } from '@agnes/cua-contract/wire'
import { expect, it } from 'vitest'
import { generate, output } from '../scripts/generate-protocol.js'

const corpus = JSON.parse(
  readFileSync(new URL('../../cua-testkit/vectors/methods.json', import.meta.url), 'utf8'),
) as ['allow' | 'deny', unknown][]
type ScrollView = Required<Pick<ActionOptions, 'systemInput' | 'directedScroll'>>
const vectors = readFileSync(new URL('./vectors.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => parseJson(Buffer.from(line)) as [string, boolean, unknown, ScrollView?])

it('keeps the generated Windows definitions in sync with the TypeBox and wire contracts', () => {
  expect(readFileSync(output, 'utf8')).toBe(generate())
})

it('uses the Swift request corpus and checks the same positive and negative results as C#', () => {
  const operations = new Map<string, CuaOperation>()
  for (const [verdict, raw] of corpus) {
    if (verdict === 'deny') {
      expect(() => validateOperation(raw)).toThrow('INVALID_REQUEST')
      continue
    }
    const op = validateOperation(raw)
    if (!operations.has(op.method)) operations.set(op.method, op)
    expect(() => validateOperation({ ...op, params: { ...op.params, planId: 1 } })).toThrow('INVALID_REQUEST')
  }
  expect(new Set(operations.keys())).toEqual(new Set(Object.keys(actionResults)))
  const results = new Map<string, unknown>()
  for (const [kind, accepted, value] of vectors) {
    if (kind !== 'Result') continue
    const [method, result] = value as [string, unknown]
    const op = operations.get(method)
    if (!op) throw Error(method)
    if (accepted) results.set(method, result)
    else expect(() => validateActionResult(op, result, { platform: 'win32' })).toThrow('INVALID_RESULT')
  }
  for (const [method, op] of operations) {
    const result = results.get(method) ?? { dispatched: true }
    expect(validateActionResult(op, result)).toEqual(result)
    expect(() => validateActionResult(op, null)).toThrow('INVALID_RESULT')
  }
})

// Only the record shape is shared here. The native client's authenticated
// channel tests cover sequence ownership, authentication and key destruction.
function checkEnvelope(kind: string, value: unknown) {
  if (kind === 'Sealed') {
    const { seq, body, tag } = value as { seq: number; body: string; tag: string }
    requireWire(Object.keys(value as object).length === 3 && Number.isSafeInteger(seq) && seq > 0)
    for (const part of [body, tag])
      requireWire(
        typeof part === 'string' &&
          part.length > 0 &&
          Buffer.from(part, 'base64').toString('base64') === part,
      )
    requireWire(Buffer.from(tag, 'base64').length === 16)
    return
  }
  if (kind === 'HelloResponse') {
    assertWireFrame(value, 'hello')
    requireWire(value.kind === 'response' && value.ok)
    requireWire(value.seq === (Object.hasOwn(value.payload as object, 'challenge') ? 1 : 2))
    return
  }
  const { method } = (value as { header: { method: Method } }).header
  assertWireFrame(value, kind === 'HelloRequest' ? 'hello' : method)
  requireWire(value.kind === 'request' && (method === 'hello') === (kind === 'HelloRequest'))
  if (method === 'operate') {
    const { request, destination } = value.payload as MethodCall
    const op = validateOperation(parseJson(Buffer.from(request)))
    if (destination === 'history') requireWire(op.method === 'screenshot')
    if (destination === 'sample')
      requireWire(['getState', 'invoke', 'performAction', 'click'].includes(op.method))
  }
}

async function decode(data: Buffer) {
  async function* fragmented() {
    yield data.subarray(0, 2)
    yield data.subarray(2)
  }
  const decoded = []
  for await (const entry of records(fragmented())) decoded.push(entry)
  return decoded
}

// Invalid requests stop before invocation. Invalid replies must never cause a retry.
async function checkApi(
  op: CuaOperation,
  options: ActionOptions,
  result: unknown,
  error?: 'INVALID_REQUEST' | 'INVALID_RESULT',
) {
  const calls: CuaOperation[] = []
  const api = createActionApi(
    async (call) => {
      calls.push(call)
      return result
    },
    'vision',
    options,
  )
  const reply = Reflect.apply(api[op.method], api, [op.params])
  if (error) await expect(reply).rejects.toThrow(error)
  else await expect(reply).resolves.toEqual(result)
  expect(calls).toEqual(error === 'INVALID_REQUEST' ? [] : [op])
}

it.each(vectors.filter(([kind]) => kind !== 'Result'))(
  'checks %s vector %# (accepted %s)',
  async (kind, accepted, value, view) => {
    if (kind === 'OperationResult') {
      const [request, result] = value as [unknown, unknown]
      const options = { platform: 'win32' } as const
      const op = validateOperation(request, 'vision', options)
      const check = () => validateActionResult(op, result, options)
      if (accepted) expect(check()).toEqual(result)
      else expect(check).toThrow('INVALID_RESULT')
      await checkApi(op, { platform: 'darwin' }, result, accepted ? undefined : 'INVALID_RESULT')
      return
    }
    if (kind === 'WindowsRequest') {
      const options = { platform: 'win32', ...view } as const
      const check = () => validateOperation(value, 'vision', options)
      if (accepted) expect(check()).toEqual(value)
      else expect(check).toThrow('INVALID_REQUEST')
      const op = value as CuaOperation
      if (op.method === 'scroll') {
        await checkApi(op, options, { dispatched: true }, accepted ? undefined : 'INVALID_REQUEST')
        if ('useSystemInput' in op.params) {
          expect(() => validateOperation(value)).toThrow('INVALID_REQUEST')
          expect(() =>
            validateOperation(value, 'vision', { platform: 'win32', systemInput: ['click'] }),
          ).toThrow('INVALID_REQUEST')
        }
      }
      return
    }
    if (kind === 'Packet') {
      const bytes = Buffer.from(value as string, 'hex')
      if (!accepted) return expect(decode(bytes)).rejects.toThrow('INVALID_REQUEST')
      const [body] = await decode(bytes)
      if (!body) throw Error('Missing packet')
      checkEnvelope('Sealed', parseJson(body))
      expect(packet(body)).toEqual(bytes)
      return
    }
    const bytes = Buffer.from(JSON.stringify(value))
    const check = () => checkEnvelope(kind, parseJson(bytes))
    if (accepted) check()
    else expect(check).toThrow('INVALID_REQUEST')
  },
)
