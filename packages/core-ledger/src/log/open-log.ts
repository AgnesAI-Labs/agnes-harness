import { CoreError } from '@agnes/core-common/types'
import type { OpenLogOptions } from './append-gate.js'
import { assertContextFormat } from './context-storage.js'
import { LedgerIntegrityFailure } from './integrity.js'
import type { OpenResult } from './storage.js'

export function retainedOptions(o: OpenLogOptions) {
  const { verification: _opening, contextStart: _start, contextCreationCheck: _check, ...retained } = o
  return retained
}

export async function checkOpenedLog(o: OpenLogOptions, opened: OpenResult) {
  const failure = await o.storage.readIntegrityFailure?.(o.key)
  if (failure)
    throw new LedgerIntegrityFailure('session history was sealed by a previous verification', failure)
  assertContextFormat(opened.formatVersion, o.key)
}

export async function failLogOpen(o: OpenLogOptions, error: unknown): Promise<never> {
  if (error instanceof CoreError && error.code === 'E_LEDGER_INTEGRITY') {
    const seq = error.detail?.seq
    await o.storage
      .writeIntegrityFailure?.(o.key, typeof seq === 'number' ? { seq } : {})
      .catch(() => undefined)
    await o.storage.deleteVerifiedHead?.(o.key).catch(() => undefined)
  }
  await o.storage.release(o.key, o.writerRunId).catch(() => undefined)
  throw error
}
