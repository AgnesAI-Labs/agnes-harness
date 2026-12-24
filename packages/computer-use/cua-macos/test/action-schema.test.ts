import { readFileSync } from 'node:fs'
import { validateActionResult } from '@agnes/cua/protocol'
import { expect, it } from 'vitest'
import { createProvider } from '../src/index.js'

const vectors: { action: string; kind: string }[] = JSON.parse(
  readFileSync(new URL('./action-schema.json', import.meta.url), 'utf8'),
)

it.each(vectors)(
  'looks up the exact Mac name $action as $kind without a native connection',
  ({ action, kind }) => {
    const catalog = createProvider().actionCatalog('trusted-build')
    expect(catalog).toMatchObject({ platform: 'darwin', providerBuild: 'trusted-build' })
    const value = catalog.lookup(action)
    if (kind === 'reject') {
      expect(value).toBeUndefined()
      return
    }
    const schema = validateActionResult<'getActionSchema'>(
      { method: 'getActionSchema', params: { action } },
      value,
    )
    expect(schema.required).toEqual(kind === 'none' ? [] : ['argument'])
    const arg = schema.properties.argument
    if (kind === 'none') expect(arg).toEqual({ not: {} })
    else if (kind === 'point')
      expect(arg).toEqual({
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y'],
        properties: {
          x: { type: 'integer', minimum: -65535, maximum: 65535 },
          y: { type: 'integer', minimum: -65535, maximum: 65535 },
        },
      })
    else if (kind === 'size')
      expect(arg).toEqual({
        type: 'object',
        additionalProperties: false,
        required: ['width', 'height'],
        properties: {
          width: { type: 'integer', minimum: 1, maximum: 65535 },
          height: { type: 'integer', minimum: 1, maximum: 65535 },
        },
      })
    else if (kind === 'range') {
      const index = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
      expect(arg).toMatchObject({
        type: 'object',
        additionalProperties: false,
        required: ['location', 'length'],
        properties: { location: index, length: index },
      })
    } else expect(arg).toEqual({ type: kind })
    schema.required.length = 0
    schema.properties.argument = {}
    expect(catalog.lookup(action)?.properties.argument).not.toEqual({})
  },
)
