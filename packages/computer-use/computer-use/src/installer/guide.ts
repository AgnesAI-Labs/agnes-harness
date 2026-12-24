import type { MacPermission, PermissionGuide, PermissionSnapshot, Ref } from '@agnes/cua-contract'
import { insist, validRef } from './journal.js'

export interface GuideBinding {
  owner: Ref
  helperBuild: string
  processEpoch: number
  minRevision: number
  /** Aborted on disable, lock, disconnect, restart or loss of the verified installation. */
  lifetime: AbortSignal
}

export interface GuideOptions {
  platform: PermissionGuide
  binding: GuideBinding
  /** Check current local interactive desktop and verified running identity without waking it. */
  current(binding: GuideBinding): boolean
  /** Consume a local single-use gesture and pause writes and capture until release. */
  begin(binding: GuideBinding, kind: MacPermission, gesture: Ref, signal: AbortSignal): Promise<() => void>
}

const states = ['not_required', 'unknown', 'not_granted', 'restricted', 'restart_required', 'granted']

export function createPermissionGuide(options: GuideOptions): PermissionGuide & { dispose(): Promise<void> } {
  const { platform } = options
  const binding = Object.freeze({ ...options.binding })
  const closed = new AbortController()
  const lifetime = AbortSignal.any([closed.signal, binding.lifetime])
  let revision = binding.minRevision
  let active: { id: Ref; kind: MacPermission; release: () => void } | undefined
  let opening: Promise<void> | undefined
  let closing: Promise<void> | undefined

  function check(kind: MacPermission, signal: AbortSignal) {
    signal.throwIfAborted()
    lifetime.throwIfAborted()
    insist(
      ['accessibility', 'screen_capture', 'input_monitoring'].includes(kind) &&
        validRef(binding.owner) &&
        validRef(binding.helperBuild) &&
        Number.isSafeInteger(binding.processEpoch) &&
        binding.processEpoch >= 0 &&
        Number.isSafeInteger(revision) &&
        revision >= 0 &&
        options.current(binding) === true,
      'DENIED',
    )
  }
  function dismiss(id: Ref): Promise<void> {
    const guide = active
    if (!guide || guide.id !== id) return Promise.reject(new Error('STALE_GUIDE'))
    if (!closing) {
      closing = platform
        .dismiss(id)
        .then(() => {
          active = undefined
          guide.release()
        })
        .finally(() => {
          closing = undefined
        })
    }
    return closing
  }
  async function probe(kind: MacPermission, signal: AbortSignal): Promise<PermissionSnapshot> {
    check(kind, signal)
    const guide = active
    const snapshot = await platform.probe(kind, AbortSignal.any([lifetime, signal]))
    check(kind, signal)
    insist(
      guide === active &&
        snapshot.kind === kind &&
        snapshot.helperBuild === binding.helperBuild &&
        snapshot.processEpoch === binding.processEpoch &&
        Number.isSafeInteger(snapshot.revision) &&
        snapshot.revision >= revision &&
        states.includes(snapshot.state) &&
        Number.isFinite(Date.parse(snapshot.checkedAt)),
      'STALE_PERMISSION',
    )
    revision = snapshot.revision
    if (guide?.kind === kind && ['granted', 'restricted', 'not_required'].includes(snapshot.state))
      await dismiss(guide.id)
    check(kind, signal)
    return snapshot
  }
  async function present(kind: MacPermission, gesture: Ref, signal: AbortSignal) {
    check(kind, signal)
    insist(validRef(gesture), 'DENIED')
    insist(!active && !opening && !closing, 'BUSY')
    let finish = () => {}
    opening = new Promise<void>((resolve) => {
      finish = resolve
    })
    try {
      const snapshot = await probe(kind, signal)
      insist(snapshot.state === 'not_granted' || snapshot.state === 'unknown', 'GUIDE_UNAVAILABLE')
      const combined = AbortSignal.any([lifetime, signal])
      const release = await options.begin(binding, kind, gesture, combined)
      let opened: Ref | undefined
      try {
        check(kind, signal)
        insist(snapshot.revision === revision, 'STALE_PERMISSION')
        const { guideId } = await platform.present(kind, gesture, combined)
        insist(validRef(guideId), 'STALE_GUIDE')
        opened = guideId
        active = { id: guideId, kind, release }
        check(kind, signal)
        return { guideId }
      } catch (error) {
        if (opened) await dismiss(opened)
        else release()
        throw error
      }
    } finally {
      opening = undefined
      finish()
    }
  }
  lifetime.addEventListener(
    'abort',
    () => {
      // If dismissal fails keep writes paused until explicit cleanup succeeds.
      if (active) void dismiss(active.id).catch(() => {})
    },
    { once: true },
  )
  return {
    probe,
    present,
    dismiss,
    async dispose() {
      closed.abort()
      await opening
      if (active) await dismiss(active.id)
    },
  }
}
