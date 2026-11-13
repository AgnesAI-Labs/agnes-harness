import { jcs } from '@agnes/protocol'

export type UsageChainRow = { version: 1; sequence: number; previous: string; payload: unknown }

/** Keep the existing preparation byte order; only new catalogs opt into canonical encoding. */
export function usageChainBytes(
  payload: unknown,
  sequence: number,
  previous: string,
  canonical = false,
): Buffer {
  const row: UsageChainRow = { version: 1, sequence, previous, payload }
  return Buffer.from(`${canonical ? jcs(row, 32767) : JSON.stringify(row)}\n`)
}

export function usageChainRow(value: unknown, sequence: number, previous: string): UsageChainRow {
  const row = value as UsageChainRow
  if (
    !row ||
    Object.keys(row).sort().join() !== 'payload,previous,sequence,version' ||
    row.version !== 1 ||
    row.sequence !== sequence ||
    row.previous !== previous
  )
    throw Error('invalidUsageChain')
  return row
}
