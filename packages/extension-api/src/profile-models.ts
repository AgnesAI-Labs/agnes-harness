import type { SideModelEntry } from './extension.js'
import type { SideCallOptions, SideCallResult } from './side-call.js'

/**
 * One background model call. The options mean what they mean for a side call, except `deadlineMs`:
 * it is optional, 100 to 1,800,000 milliseconds, and counts the time the call waits for a free slot.
 * Without it the call follows the same first-output and idle timeouts as a conversation, and ends
 * after 30 minutes at the latest.
 */
export type ProfileModelCall = Omit<SideCallOptions, 'invocationId'>

/**
 * The owner's configured models for a managed service. It works without an open session. Every call
 * rejects with `CAPABILITY_DENIED` unless the reviewed declaration sets `model: true`, or once the
 * plugin is disabled, updated or no longer trusted. Added in 5.33.
 */
export interface ProfileModelsPort {
  /** The models configured now; a change of the model settings needs no plugin restart. */
  list(): Promise<readonly SideModelEntry[]>
  /**
   * Sends one request: the plugin's own text only, with no conversation history, system prompt or
   * tools. Option errors are thrown before anything is sent, with the codes `ctx.sideCall.prepare`
   * uses. Once the call is admitted, how it ended comes back as a result, not a throw. The Host never
   * retries. A plugin runs at most 16 calls at once; further calls wait for a slot.
   */
  invoke(options: ProfileModelCall, signal: AbortSignal): Promise<SideCallResult>
}
