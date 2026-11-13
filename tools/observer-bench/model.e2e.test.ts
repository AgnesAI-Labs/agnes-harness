import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { pluginManifest, pluginSource, profilePatch } from './model.js'
import { importPublic, resolvePublicExport } from './revision.js'

it('runs a public model adapter: fixed chunks, one harmless tool, reported five buckets, then stops without extra text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'observer-model-'))
  try {
    const path = join(root, 'plugin.mjs')
    const runtime = pathToFileURL(resolvePublicExport(process.cwd(), '@agnes/plugin-runtime')).href
    writeFileSync(
      path,
      pluginSource(
        runtime,
        pathToFileURL(resolvePublicExport(process.cwd(), '@agnes/protocol/gen/model')).href,
        pathToFileURL(
          createRequire(new URL('../../packages/cli/package.json', import.meta.url)).resolve(
            '@sinclair/typebox',
          ),
        ).href,
      ),
    )
    const plugin = await import(pathToFileURL(path).href)
    expect(pluginManifest().agnes.plugins[0]).toMatchObject({
      export: 'main',
      inject: ['providers', 'tools'],
      apiRange: '^5.0.0',
    })
    const instance = plugin.adapter.create({ routes: profilePatch().provider.routes })
    const options = {
      signal: new AbortController().signal,
      toolNames: ['observer_bench_echo'],
      sessionKey: 's',
    }
    const messages = [
      { role: 'tool_result', content: [], toolUseId: 'old' },
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
    ]
    const events = []
    for await (const event of instance.stream(
      'observer-bench',
      { model: 'fixed', route: 'observer-bench', derivedHash: 'a'.repeat(64), messages },
      options,
    ))
      events.push(event)
    const text = events.filter((e) => e.type === 'text_delta')
    expect(text).toHaveLength(32)
    expect(text.every((e) => Buffer.byteLength(e.delta) === 32 && /^[\x20-\x7e]+$/.test(e.delta))).toBe(true)
    expect(events.filter((e) => e.type === 'toolcall_end')).toEqual([
      {
        type: 'toolcall_end',
        call: {
          toolUseId: `bench-${'a'.repeat(24)}`,
          name: 'observer_bench_echo',
          args: { message: 'synthetic' },
          ordinal: 0,
        },
      },
    ])
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      tokens: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, reasoning: 5 },
      tokenObservation: {
        input: { state: 'reported' },
        output: { state: 'reported' },
        cacheRead: { state: 'reported' },
        cacheWrite: { state: 'reported' },
        reasoning: { state: 'reported' },
      },
    })
    const { InferenceEvent } = await importPublic(process.cwd(), '@agnes/protocol/gen/model')
    const { validateAgainst } = await importPublic(process.cwd(), '@agnes/protocol')
    expect(
      validateAgainst(
        InferenceEvent,
        events.find((e) => e.type === 'usage'),
      ),
    ).toMatchObject({ ok: true })
    expect(validateAgainst(plugin.echo.parameters, { message: 'synthetic' })).toMatchObject({ ok: true })
    const result = await plugin.echo.execute({ message: 'synthetic' }, { signal: options.signal })
    expect(result).toEqual({ content: [{ type: 'text', text: 'synthetic' }] })
    const end = []
    for await (const event of instance.stream(
      'observer-bench',
      {
        route: 'observer-bench',
        model: 'fixed',
        messages: [...messages, { role: 'tool_result', toolUseId: 'new', content: result.content }],
      },
      options,
    ))
      end.push(event)
    expect(end.map((e) => e.type)).toEqual(['usage', 'done'])
    expect(end.at(-1)).toEqual({ type: 'done', reason: 'stop' })
    instance.dispose()
    await expect(
      instance.stream('observer-bench', { messages }, options)[Symbol.asyncIterator]().next(),
    ).rejects.toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('validates legacy usage against the committed baseline public schema without candidate observation metadata', async () => {
  const { execFileSync } = await import('node:child_process')
  const { createRequire } = await import('node:module')
  const { build } = createRequire(new URL('../../packages/cli/package.json', import.meta.url))('esbuild')
  const baseline = '780821a5e9f8f2ad9fbd11d1d24f6453e62fc30b'
  const git = (file: string) =>
    execFileSync('git', ['show', `${baseline}:${file}`], {
      cwd: process.cwd(),
      encoding: 'utf8',
      maxBuffer: 1048576,
    })
  const manifest = JSON.parse(git('packages/protocol/package.json'))
  const schemaExport = manifest.exports['./gen/*'].replace('*', 'model').replace(/^\.\//, '')
  const root = mkdtempSync(join(tmpdir(), 'observer-legacy-schema-'))
  try {
    const schemaPath = join(root, 'baseline-schema.mjs')
    await build({
      stdin: {
        contents: git(`packages/protocol/${schemaExport}`),
        loader: 'ts',
        resolveDir: join(process.cwd(), 'packages/protocol'),
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: schemaPath,
      logLevel: 'silent',
    })
    const runtime = pathToFileURL(resolvePublicExport(process.cwd(), '@agnes/plugin-runtime')).href
    const pluginPath = join(root, 'plugin.mjs')
    writeFileSync(
      pluginPath,
      pluginSource(
        runtime,
        pathToFileURL(schemaPath).href,
        pathToFileURL(
          createRequire(new URL('../../packages/cli/package.json', import.meta.url)).resolve(
            '@sinclair/typebox',
          ),
        ).href,
      ),
    )
    const plugin = await import(pathToFileURL(pluginPath).href)
    const schema = await import(pathToFileURL(schemaPath).href)
    const { validateAgainst } = await importPublic(process.cwd(), '@agnes/protocol')
    const instance = plugin.adapter.create({ routes: profilePatch().provider.routes })
    try {
      let usage: unknown
      for await (const event of instance.stream(
        'observer-bench',
        {
          route: 'observer-bench',
          model: 'fixed',
          derivedHash: 'a'.repeat(64),
          messages: [{ role: 'user', content: [] }],
        },
        { signal: new AbortController().signal, toolNames: ['observer_bench_echo'] },
      )) {
        if (event.type === 'usage') usage = event
      }
      expect(usage).toEqual({
        type: 'usage',
        tokens: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, reasoning: 5 },
        credits: 0,
        creditSource: 'gateway',
      })
      expect(validateAgainst(schema.InferenceEvent, usage)).toMatchObject({ ok: true })
    } finally {
      instance.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
