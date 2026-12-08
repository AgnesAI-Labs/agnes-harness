import type { SeamImplementations } from '@agnes/core-effects/effects/seams'
import { testFsPolicy } from '../../testkit/fenced-fs.js'

const actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }

/** Test doubles for all ten seams. Every one answers; a test overrides only the one it is about. */
export function fakeSeams(
  over: Partial<{ [K in keyof SeamImplementations]: Partial<SeamImplementations[K]> }> = {},
): SeamImplementations {
  let sandbox!: SeamImplementations['sandbox']
  sandbox = {
    forWorkspace: async () => sandbox,
    exec: async (cmd) => ({ code: 0, stdout: cmd.join(' '), stderr: '', truncated: false }),
    confine: async (argv) => ['sandbox-exec', ...argv],
    fsPolicy: () => testFsPolicy('/w'),
    enforcement: () => ({ level: 'full', scope: ['file', 'network', 'process'] }),
  }
  const approval: SeamImplementations['approval'] = {
    ask: async () => ({ verdict: 'allowed-once', answeredBy: actor }),
  }
  let checkpoint!: SeamImplementations['checkpoint']
  checkpoint = {
    forWorkspace: async () => checkpoint,
    snapshot: async () => ({ id: 'cp' }),
    rewind: async () => undefined,
    list: async () => [],
  }
  const holds = new Map<
    string,
    { batch: import('@agnes/extension-api/seams').ResultImageHold; images: Uint8Array[] }
  >()
  const base: SeamImplementations = {
    approval,
    checkpoint,
    billing: {
      record: async () => undefined,
      projected: async () => ({ credits: 1, creditSource: 'estimated' }),
    },
    sandbox,
    verifier: { verify: async () => ({ verdict: 'pass', reasons: [] }) },
    repair: { decide: async () => 'repair' },
    artifacts: {
      resultImages: (session, lane) => {
        const prefix = JSON.stringify([session, lane]) + '/'
        return {
          hold: (batch, images) => {
            holds.set(prefix + batch.id, structuredClone({ batch, images }))
          },
          read: (id, index) => holds.get(prefix + id)!.images[index]!,
          pending: () => [...holds].filter(([key]) => key.startsWith(prefix)).map(([, item]) => item.batch),
          release: (batch) => {
            holds.delete(prefix + batch.id)
          },
        }
      },
      put: async (b) => ({ sha256: 'x'.repeat(64), size: b.length, mime: 'application/octet-stream' }),
      get: async () => new Uint8Array(),
      submitJob: async () => 'job-1',
      poll: async () => ({ jobId: 'job-1', status: 'done' }),
      cancel: async () => undefined,
    },
    principals: {
      resolve: async () => actor,
      authorize: async () => ({ decisionId: 'n/a', effect: 'allow', reason: 'local-owner' }),
    },
    platform: {
      shell: () => 'posix',
      fs: () => ({ caseSensitive: true, pathSep: '/' }),
      terminal: () => ({ color: false }),
      capability: () => ({ level: 'full', scope: [] }),
    },
  }
  const out = { ...base } as Record<string, unknown>
  for (const [k, v] of Object.entries(over))
    out[k] = { ...(base as unknown as Record<string, object>)[k], ...(v as object) }
  const seams = out as unknown as SeamImplementations
  if (!over.checkpoint?.forWorkspace) seams.checkpoint.forWorkspace = async () => seams.checkpoint
  return seams
}
