import type { RefObject } from 'react'

/** A fixed coordinate space that can be measured while the outgoing copy is hidden. */
export function PushExitLayer({ exit }: { exit: RefObject<HTMLDivElement> }) {
  return (
    <div className="agh-push-exit-layer" aria-hidden="true">
      <div ref={exit} className="agh-push-exit" aria-hidden="true" hidden />
    </div>
  )
}
