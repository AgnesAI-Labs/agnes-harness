import type { AttachFilter } from '@agnes/protocol'
// Two filters ask for the same stream, so an attach that is already in force does not
// have to be replaced. Order matters inside `types` / `lanes`: a reordered list re-attaches,
// which costs one round trip and never the wrong stream.
export function sameFilter(a: AttachFilter, b: AttachFilter): boolean {
  return (
    a.acpUpdates === b.acpUpdates &&
    a.preview === b.preview &&
    sameList(a.types, b.types) &&
    sameList(a.lanes, b.lanes)
  )
}

function sameList(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((x, i) => x === b[i])
}
