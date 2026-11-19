import type { Seq } from '@agnes/core-common/types'
import type { IntegrityCommit, OpWrite } from './storage.js'

export type AppendOptions = {
  /** Internal per-invocation writer claim, never serialized or exposed to extensions. */
  backgroundAuthority?: object
  /** Backend command authority recheck after queued writes, immediately before storage commit. */
  beforeCommit?: () => void | Promise<void>
  /** Synchronous authority fence after async rechecks, with no await before commit admission. */
  commitCheck?: () => void

  expectedRegisterSeq?: { register: string; key: string; seq: Seq | null }
  refineCaller?: boolean
  /** The program counter of one lane, committed as a register cell at the seq of the batch's last row. */
  opState?: OpWrite
  /** Refuse a pending evidence write when the caller already holds its own writer lock. */
  beforeFullVerify?: 'allow' | 'refuse'
}

/** What one committed batch carried besides its rows. */
export type AppendedExtra = {
  /** One entry per event; implementers may ignore it. */
  integrity?: readonly IntegrityCommit[]
  /** The program-counter cell this batch wrote, when it wrote one. */
  op?: OpWrite
}
