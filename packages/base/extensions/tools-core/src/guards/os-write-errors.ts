import type { ToolResult } from '@agnes/extension-api'
import { isAttestedPreEffect } from '../tools/hidden-paragraphs.js'

const openFailures = new Set(['EACCES', 'EPERM', 'EROFS', 'EISDIR', 'ENOTDIR', 'EBUSY', 'ENOSPC', 'EDQUOT'])

export function osWriteFailure(error: unknown, path: string): ToolResult | undefined {
  if (!isAttestedPreEffect(error) || error instanceof TypeError) return
  const e = error as { code?: unknown; errno?: unknown }
  const errno = e.code ?? e.errno
  if (typeof errno !== 'string' || !openFailures.has(errno)) return
  const details = { code: 'FS_OS_WRITE_FAILED', errno, path }
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Could not open ${JSON.stringify(path)} for writing (${errno}). Check the path and its write permissions.`,
      },
    ],
    details,
    structured: details,
  }
}
