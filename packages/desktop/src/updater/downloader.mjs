import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fetchWithValidatedRedirects } from './manifest.mjs'

const PROGRESS_THROTTLE_MS = 150

export async function verifyFileIntegrity(filePath, expectedSize, expectedSha256) {
  let info
  try {
    info = await stat(filePath)
  } catch {
    return { ok: false, code: 'missing-asset', message: 'Downloaded update file is missing.' }
  }
  if (!info.isFile() || info.size !== expectedSize) {
    return {
      ok: false,
      code: 'size-mismatch',
      message: `Downloaded update size mismatch (expected ${expectedSize}, got ${info.size}).`,
    }
  }
  const hash = createHash('sha256')
  try {
    await new Promise((resolve, reject) => {
      const stream = createReadStream(filePath)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.once('error', reject)
      stream.once('end', resolve)
    })
  } catch (error) {
    return {
      ok: false,
      code: 'read-error',
      message: error instanceof Error ? error.message : 'Failed to hash update file.',
    }
  }
  const actualSha256 = hash.digest('hex')
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      code: 'sha256-mismatch',
      message: 'Downloaded update checksum verification failed.',
    }
  }
  return { ok: true, size: info.size, sha256: actualSha256 }
}

export async function downloadVerifiedAsset({
  url,
  expectedSize,
  expectedSha256,
  stagingDir,
  verifiedDir,
  filename,
  mode = 'production',
  loopbackOrigin = null,
  signal,
  onProgress,
  fetchImpl = fetch,
  timeoutMs = 300_000,
}) {
  await mkdir(stagingDir, { recursive: true })
  await mkdir(verifiedDir, { recursive: true })

  const partPath = join(stagingDir, `${filename}.${randomUUID()}.part`)
  const finalPath = join(verifiedDir, filename)

  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  if (signal?.aborted) {
    return { ok: false, code: 'aborted', message: 'Download was cancelled.' }
  }
  signal?.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  let handle
  try {
    const fetched = await fetchWithValidatedRedirects(url, {
      mode,
      loopbackOrigin,
      signal: controller.signal,
      fetchImpl,
    })
    if (!fetched.ok) {
      if (fetched.code === 'aborted') {
        return {
          ok: false,
          code: signal?.aborted ? 'aborted' : 'timeout',
          message: signal?.aborted ? 'Download was cancelled.' : 'Download timed out.',
        }
      }
      return fetched
    }

    handle = await open(partPath, 'wx', 0o600)
    const hash = createHash('sha256')
    let receivedBytes = 0
    let lastProgressAt = 0

    const emitProgress = (force = false) => {
      if (!onProgress) return
      const now = Date.now()
      if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) return
      lastProgressAt = now
      const percent = expectedSize > 0 ? Math.min(100, Math.floor((receivedBytes / expectedSize) * 100)) : 0
      onProgress({ receivedBytes, totalBytes: expectedSize, percent })
    }

    const writeChunk = async (bytes) => {
      receivedBytes += bytes.length
      if (receivedBytes > expectedSize) {
        throw Object.assign(new Error('Downloaded update exceeded expected size.'), {
          code: 'size-mismatch',
        })
      }
      hash.update(bytes)
      await handle.write(bytes)
      emitProgress(false)
    }

    if (fetched.response.body && typeof fetched.response.body.getReader === 'function') {
      const reader = fetched.response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          await writeChunk(Buffer.from(value))
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined)
        throw error
      } finally {
        reader.releaseLock()
      }
    } else {
      const buffer = Buffer.from(await fetched.response.arrayBuffer())
      await writeChunk(buffer)
    }

    await handle.sync()
    await handle.close()
    handle = undefined

    if (receivedBytes !== expectedSize) {
      await rm(partPath, { force: true })
      return {
        ok: false,
        code: 'size-mismatch',
        message: `Downloaded update size mismatch (expected ${expectedSize}, got ${receivedBytes}).`,
      }
    }
    const sha256 = hash.digest('hex')
    if (sha256 !== expectedSha256) {
      await rm(partPath, { force: true })
      return {
        ok: false,
        code: 'sha256-mismatch',
        message: 'Downloaded update checksum verification failed.',
      }
    }

    emitProgress(true)
    await rename(partPath, finalPath)
    return { ok: true, assetPath: finalPath, size: receivedBytes, sha256 }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined)
      handle = undefined
    }
    await rm(partPath, { force: true }).catch(() => undefined)
    if (signal?.aborted) {
      return { ok: false, code: 'aborted', message: 'Download was cancelled.' }
    }
    if (controller.signal.aborted) {
      return { ok: false, code: 'timeout', message: 'Download timed out.' }
    }
    const code = typeof error?.code === 'string' ? error.code : 'download-failed'
    return {
      ok: false,
      code,
      message: error instanceof Error && error.message ? error.message : 'Download failed.',
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onParentAbort)
    if (handle) await handle.close().catch(() => undefined)
  }
}
