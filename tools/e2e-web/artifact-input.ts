import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, sep } from 'node:path'
import { expect } from '@playwright/test'

async function stagedFile(value: string | undefined, variable: string) {
  if (!value || !isAbsolute(value)) throw new Error(`Set ${variable} to an absolute staged artifact path`)
  const path = await realpath(value)
  if (!(await stat(path)).isFile()) throw new Error(`${variable} must name a staged file`)
  return path
}

export async function stagedEntry(value: string | undefined, variable: string) {
  const path = await stagedFile(value, variable)
  if (path.split(sep).join('/').includes('/dist/local/'))
    throw new Error(`${variable} must point to an isolated build output, not dist/local`)
  return path
}

export async function verifiedPosttrainArchive(mode: 'install' | 'update' | 'unmarked' = 'install') {
  const prefix = {
    install: 'AGH_WEB_TEST_POSTTRAIN',
    update: 'AGH_WEB_TEST_POSTTRAIN_UPDATE',
    unmarked: 'AGH_WEB_TEST_POSTTRAIN_UNMARKED',
  }[mode]
  const path = await stagedFile(process.env[`${prefix}_ARCHIVE`], `${prefix}_ARCHIVE`)
  const expected = process.env[`${prefix}_SHA256`]
  if (!expected || !/^[a-f0-9]{64}$/.test(expected))
    throw new Error(`Set ${prefix}_SHA256 to the reviewed archive SHA-256 in lowercase hex`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  expect(hash.digest('hex'), `PostTrain ${mode} archive SHA-256`).toBe(expected)
  return { path, ref: `file:${path.split(sep).join('/')}`, sha256: expected }
}
