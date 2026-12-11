// Development probe (not part of the acceptance run): what the official-only source policy does in a
// fresh home. Usage: node --import tsx tools/market-eval/scripts/probe-source.ts <base dir>
import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateFixtures } from '../lib/fixtures.ts'
import { Run } from '../lib/harness.ts'
import { PROFILE, REPO, uuid } from '../lib/root.ts'

const base = process.argv[2]
if (!base) throw new Error('usage: probe-source.ts <base dir>')
const run = new Run(join(base, 'w'), 'probe-source', join(base, 'uh'))
const fx = generateFixtures(run.root.dir, run.root.ws)
const out: Record<string, unknown> = {}
const short = (r: { code: number; stdout: string; stderr: string }, n = 700) => ({ code: r.code, out: run.sanitize(r.stdout).slice(0, n), err: run.sanitize(r.stderr).slice(0, 400) })
try {
  await run.begin()
  const before = await run.root.cliJson<{ packages?: Record<string, unknown>[] } | Record<string, unknown>[]>(['plugins', 'status', '--json'])
  const rows = (Array.isArray(before.json) ? before.json : ((before.json as { packages?: Record<string, unknown>[] })?.packages ?? [])) as Record<string, unknown>[]
  out.installedBefore = rows.map((r) => ({ id: r.id, version: r.version, trusted: r.trusted, desired: r.desired, actual: r.actual, source: (r.source as { type?: string; ref?: string })?.ref ?? r.source, provenance: r.provenance }))
  const client = (await run.root.connect()) as unknown as { clientId(): Promise<string>; packages: { inspect(p: unknown): Promise<{ operationId: string }>; operation: { get(p: unknown): Promise<Record<string, unknown>> } } }
  const receipt = await client.packages.inspect({ profile: PROFILE, clientId: await client.clientId(), commandId: `inspect-${uuid().replaceAll('-', '')}`, source: { type: 'file', ref: `file:${fx.path('signed')}` } })
  let op: Record<string, unknown> = {}
  for (let i = 0; i < 240; i++) {
    op = await client.packages.operation.get({ profile: PROFILE, operationId: receipt.operationId })
    if (['completed', 'failed', 'cancelled', 'rolled-back'].includes(String(op.state))) break
    await new Promise((d) => setTimeout(d, 250))
  }
  const preview = op.preview as Record<string, unknown>
  const provenance = preview.provenance as Record<string, unknown>
  out.previewProvenance = JSON.parse(run.sanitize(JSON.stringify(provenance)))
  const { canonical } = (await import(join(REPO, 'packages/package-manager/src/integrity.ts'))) as { canonical(v: unknown): string }
  const keys = generateKeyPairSync('ed25519')
  const statement = { keyId: 'eval27-key', issuedAt: '2026-12-01T00:00:00.000Z', entries: [{ id: preview.id, version: preview.version, source: provenance.source, treeIntegrity: provenance.treeIntegrity, publisher: 'agh-eval27 test publisher' }] }
  const signature = sign(null, Buffer.from(canonical(statement)), keys.privateKey).toString('base64')
  writeFileSync(join(run.root.profileDir(), 'package-sources.json'), JSON.stringify({ allowedSources: 'official-only', officialKeys: { 'eval27-key': keys.publicKey.export({ type: 'spki', format: 'pem' }) }, officialCatalog: { statement, signature } }, null, 2))
  out.policy = short(await run.root.cli(['package', 'source-policy']))
  out.statusAfterPolicy = short(await run.root.cli(['plugins', 'status', '--json']), 300)
  out.statusPlain = short(await run.root.cli(['plugins', 'status']), 500)
  out.inspectSigned = short(await run.root.cli(['package', 'inspect', fx.path('signed')]))
  out.installSigned = short(await run.root.cli(['install', fx.path('signed'), '--yes']))
  out.statusAfterInstall = short(await run.root.cli(['plugins', 'status']), 900)
  out.addSigned = short(await run.root.cli(['plugins', 'add', fx.path('signed'), '--yes']))
  out.inspectUnlisted = short(await run.root.cli(['package', 'inspect', fx.path('unlisted')]))
  out.removeNotInstalled = short(await run.root.cli(['plugins', 'remove', '@agh-eval27/unlisted']))
  out.catalog = short(await run.root.cli(['package', 'catalog', 'eval27']), 200)
  const lock = join(run.root.profileDir(), 'agnes-lock.json')
  if (existsSync(lock)) {
    const doc = JSON.parse(readFileSync(lock, 'utf8')) as { packages?: Record<string, { trust?: string; source?: unknown; provenance?: Record<string, unknown> }> }
    out.lock = Object.fromEntries(Object.entries(doc.packages ?? {}).map(([id, e]) => [id, { trust: e.trust, source: e.source, verification: e.provenance?.verification, sourceKind: e.provenance?.sourceKind }]))
  }
  // Restart with the policy in place: is the installed inventory still loadable?
  await run.restart().catch((e) => (out.restartError = String(e)))
  out.statusAfterRestart = short(await run.root.cli(['plugins', 'status']), 600)
  await run.newSession('A')
  out.sessionTools = ((await run.sessionTools('A')) ?? []).length
} catch (e) {
  out.error = String((e as Error)?.stack ?? e)
}
out.steps = run.steps.filter((s) => s.code !== 0)
out.notes = run.notes
out.killed = await run.finish(false)
console.log(JSON.stringify(JSON.parse(run.sanitize(JSON.stringify(out))), null, 1))
