import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { estimateCredits, PiAdapter, type WireEvent } from '@agnes/ai'
import { createConfigurationService } from '@agnes/host'
import type { ModelRecord, RequestBody } from '@agnes/protocol'
import { poem } from './mac-chat-schema.js'

function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}
const sample = { appHandle: 'sample', windowId: 'a', snapshotId: 's1', elementId: 'editor1' }
const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['method', 'params'],
  properties: {
    method: { type: 'string', enum: ['setValue'] },
    params: {
      type: 'object',
      additionalProperties: false,
      required: [...Object.keys(sample), 'value'],
      properties: Object.fromEntries([...Object.keys(sample), 'value'].map((k) => [k, { type: 'string' }])),
    },
  },
}

// No daemon prompt, tool catalogue, native identifiers, filesystem or account metadata.
export function calibrationRequest(route: string, model: string): RequestBody {
  const text = [
    '请在 AGH Computer Use 样例的空白文稿中原样写入以下四行，保留已有草稿。无法确认时停止。',
    poem,
    '当前 AppKit 样例窗口及可编辑文本区（合成引用）',
    JSON.stringify([
      { appHandle: 'sample', windowId: 'b', snapshotId: 's2', elementId: 'editor2', hasValue: true },
      { ...sample, hasValue: false },
    ]),
  ].join('\n')
  return {
    kind: 'inference',
    sessionKey: `agnes:test:sample:cli:dm:${randomUUID()}`,
    slot: 'primary',
    route,
    model,
    contractId: null,
    derivedHash: createHash('sha256').update(text).digest('hex'),
    system: 'Only the supplied sample editors are in scope. Do not overwrite existing text.',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    tools: [{ name: 'computer_use', description: 'Set the referenced editor text.', parameters }],
    sampling: { maxTokens: 2048 },
  }
}

export function calibrationReport() {
  return {
    case: '05A-AppKit',
    promptVersion: 1,
    modelHash: null as string | null,
    responseModelHash: null as string | null,
    routeHash: null as string | null,
    api: null as string | null,
    helperBuild: null as string | null,
    requests: 0,
    toolCalls: 0,
    inputTokens: null as number | null,
    outputTokens: null as number | null,
    cacheRead: null as number | null,
    cacheWrite: null as number | null,
    estimatedUsd: null as number | null,
    modelMs: 0,
    decision: 'not-requested',
    sample: {
      driver: 'scripted-cli',
      approvals: 0,
      writesSent: null as number | null,
      freshNonemptyReadback: false,
    },
    stage: 'device',
  }
}

type Report = ReturnType<typeof calibrationReport>

// Consume the complete stream before admitting a single action. Never replay provider text or IDs.
export async function validateCalibration(
  events: AsyncIterable<WireEvent>,
  record: ModelRecord,
  report: Report,
) {
  let accepted: { method: 'setValue'; value: string } | undefined
  let finished = false
  for await (const event of events) {
    if (finished || event.type === 'error') throw Error('Invalid model stream')
    if (event.type === 'usage') {
      const { input, output, cacheRead, cacheWrite } = event.tokens
      if (
        [input, output, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        input + output + cacheRead + cacheWrite > 0
      ) {
        Object.assign(report, { inputTokens: input, outputTokens: output, cacheRead, cacheWrite })
        const cost = estimateCredits(record, event.tokens, 1)
        if (Number.isFinite(cost) && Object.values(record.cost).some((v) => v > 0)) report.estimatedUsd = cost
      }
      const version = event.response?.model
      if (version) report.responseModelHash = fingerprint(version)
    }
    if (event.type === 'toolcall_end') {
      report.toolCalls++
      const intended = { method: 'setValue' as const, params: { ...sample, value: poem } }
      if (event.call.name === 'computer_use' && isDeepStrictEqual(event.call.args, intended))
        accepted = { method: intended.method, value: intended.params.value }
    }
    if (event.type === 'done') {
      finished = true
      if (event.reason !== 'toolUse') throw Error('No completed action')
    }
  }
  if (!finished || !accepted || report.toolCalls !== 1) throw Error('Sample action refused')
  return accepted
}

export async function calibrate(report: Report) {
  report.stage = 'profile'
  const home = process.env.AGH_CUA_PROFILE_HOME
  if (!home || !isAbsolute(home)) throw Error('Missing preview home')
  const config = createConfigurationService({ home, profile: 'local-dev' })
  const { provider } = await config.get()
  const pin = process.env.AGH_CUA_EXPECT_MODEL
  if (!provider?.credentialConfigured || (pin !== undefined && pin !== provider.model))
    throw Error('Missing or unexpected preview model')
  const model = provider.model
  const routes = (await config.profileInput()).provider?.routes ?? []
  const [route] = routes
  const record = route?.models?.find((item) => item.id === model)
  if (
    routes.length !== 1 ||
    !route ||
    route.route !== provider.route ||
    route.baseUrl !== provider.baseUrl ||
    !record ||
    !['openai-completions', 'openai-responses'].includes(route.api)
  )
    throw Error('Unexpected preview route')
  report.api = route.api
  report.routeHash = fingerprint(route.route)
  report.modelHash = fingerprint(model)
  const adapter = new PiAdapter({
    manualRoutes: [{ ...route, models: [record] }],
    maxRetries: 0,
    resolveCredential: async (name) => {
      const bound = await config.resolveRouteCredential?.(name)
      if (
        name !== route.route ||
        !bound ||
        bound.baseUrl !== route.baseUrl ||
        bound.providerId !== provider.id
      )
        throw Error('Unbound route')
      return bound.apiKey
    },
  })
  const request = calibrationRequest(route.route, model)
  let admitted = false
  report.stage = 'inference'
  report.decision = 'unconfirmed'
  const start = performance.now()
  try {
    const action = await validateCalibration(
      adapter.stream(route.route, request, {
        sessionKey: request.sessionKey,
        toolNames: ['computer_use'],
        signal: AbortSignal.timeout(45000),
        timeoutMs: { firstToken: 30000, total: 45000 },
        retry: false,
        beforePhysicalSend: async (attempt) => {
          if (admitted || attempt.route !== route.route || attempt.model !== model)
            throw Error('Send refused')
          admitted = true
        },
        reportDispatch: () => {
          report.requests++
        },
      }),
      record,
      report,
    )
    if (report.requests !== 1) throw Error('Unconfirmed model dispatch')
    report.decision = 'accepted'
    report.stage = 'sample'
    return action
  } finally {
    report.modelMs = Math.round(performance.now() - start)
  }
}
