import { defineAgnesPlugin } from '@agnes/plugin-runtime'
import { describe, expect, it } from 'vitest'
import { ecosystemInitFor, mountEcosystem } from '../src/ecosystem.js'
import * as baseModule from '../src/index.js'
import type { SeamInitContext } from '../src/seam-init.js'

describe('child-control port narrowing', () => {
  const port = { lookupByKey: async () => null, updateWorkspace: async () => undefined }
  const init = { childControl: port, secrets: () => '' } as unknown as SeamInitContext
  it('forwards the Host port to no factory', () => {
    const narrowed = ecosystemInitFor(init)
    expect('childControl' in narrowed).toBe(false)
    expect(narrowed.secrets).toBe(init.secrets)
  })
  it('passes a context without the port through unchanged', () => {
    const bare = { secrets: () => '' } as unknown as SeamInitContext
    expect(ecosystemInitFor(bare)).toBe(bare)
  })
})

describe('mountEcosystem', () => {
  it('narrows the context of every mounted factory, so none receives the port', () => {
    const port = { lookupByKey: async () => null, updateWorkspace: async () => undefined }
    const init = { childControl: port, secrets: () => '' } as unknown as SeamInitContext
    const seen = new Map<string, SeamInitContext>()
    const plugin = defineAgnesPlugin({ apply: () => undefined })
    const recording = (id: string) => (context: SeamInitContext) => {
      seen.set(id, context)
      return plugin
    }
    const mounted = mountEcosystem({
      'agnes/subagent': recording('agnes/subagent'),
      'agnes/refine': recording('agnes/refine'),
    })
    expect(typeof mounted['agnes/subagent'](init)).toBe('function')
    expect(typeof mounted['agnes/refine'](init)).toBe('function')
    for (const id of ['agnes/subagent', 'agnes/refine'])
      expect('childControl' in (seen.get(id) as object)).toBe(false)
    expect(seen.get('agnes/refine')?.secrets).toBe(init.secrets)
  })
})

describe('package module', () => {
  it('contributes no operations: the automatic refine operation is gone', () => {
    expect('operations' in baseModule).toBe(false)
  })
})
