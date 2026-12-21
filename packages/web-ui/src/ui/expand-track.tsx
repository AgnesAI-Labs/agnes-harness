import type { ReactNode } from 'react'

/** Keep the content in flow during both halves of the transition and remove focus immediately on close. */
export function ExpandTrack({ open, id, children }: { open: boolean; id: string; children: ReactNode }) {
  return (
    <div
      id={id}
      className="agh-expand-track"
      data-expanded={open}
      aria-hidden={open ? undefined : true}
      ref={(node) => {
        if (node) node.inert = !open
      }}
    >
      <div className="agh-expand-clip">{children}</div>
    </div>
  )
}
