import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { ownerRef } from '../../src/runtime/mac-registry.js'
export function home() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agh-vision-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
export function epochFor(
  home: string,
  profile: string,
  { actor, session }: { actor: string; session: string },
) {
  const owner = ownerRef({ home, profile })
  const epoch = '7'.repeat(64)
  writeFileSync(join(home, 'desktop-history-' + owner + '.epoch'), Buffer.from(epoch, 'hex'), { mode: 0o600 })
  const app = 'b'.repeat(64)
  const scope = createHash('sha256')
    .update(JSON.stringify([owner, actor, session, app]))
    .digest('hex')
  return { owner, epoch, scope, app }
}
export const png = () =>
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
