import { isAbsolute, parse, toNamespacedPath } from 'node:path'

const windows = process.platform === 'win32' // guards-allow-platform: canonical path syntax for the native adapter.
export function filePath(path: string): string {
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    path.includes('\0') ||
    (!windows && /\p{Surrogate}/u.test(path)) ||
    (windows && (parse(path).root.length < 2 || /^\\\\[?.]\\/.test(path) || /:/.test(path.slice(2))))
  )
    throw Object.assign(new TypeError('Expected an absolute filesystem path'), { code: 'EINVAL' })
  return windows ? toNamespacedPath(path) : path
}

export function canonicalWriteMethod(mode: boolean | 'existing') {
  if (mode === 'existing') return 'openCanonicalExistingFile'
  return mode ? 'openCanonicalExclusiveFile' : 'openCanonicalWritableFile'
}
