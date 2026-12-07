import type { ArtifactRef } from '../gen/ts/agnes-v1.js'
import { UiArtifactFileData } from '../gen/ts/intelligent-ui.js'
import type { ToolResult } from '../gen/ts/session-v1.js'
import { validateAgainst } from './validate.js'

export function isSessionDeliverableTool(
  name: string,
): name is 'present' | 'generate_image' | 'generate_video' {
  return name === 'present' || name === 'generate_image' || name === 'generate_video'
}

/** Read display metadata from a structured result. The session artifact reader still authorizes the bytes. */
export function parseSessionDeliverableFiles(structured: unknown) {
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) return undefined
  const data = structured as Record<string, unknown>
  const files = (Array.isArray(data.deliverables) ? data.deliverables.slice(0, 64) : []).flatMap((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return []
    const row = value as Record<string, unknown>
    const checked = validateAgainst<UiArtifactFileData>(UiArtifactFileData, {
      name: row.name,
      description: row.description,
      artifact: row.ref,
    })
    if (!checked.ok) return []
    const { artifact: ref, name, description } = checked.value
    return [{ name, description, ref }]
  })
  return {
    files,
    ...(typeof data.surfaceId === 'string' && data.surfaceId.length <= 128
      ? { surfaceId: data.surfaceId }
      : {}),
    ...(typeof data.laneId === 'string' && data.laneId.length <= 128 ? { laneId: data.laneId } : {}),
    ...(typeof data.owner === 'string' && data.owner.length <= 128 ? { owner: data.owner } : {}),
  }
}

const matchesRef = (ref: ArtifactRef, other: ArtifactRef) =>
  ref.sha256 === other.sha256 && ref.mime === other.mime && ref.size === other.size

/** Generated output must agree with the immutable artifacts recorded by the tool runtime. */
export function generatedMediaDeliverables(
  name: 'generate_image' | 'generate_video',
  result: Pick<ToolResult, 'isError' | 'structured'>,
  lane: string,
  artifacts: readonly ArtifactRef[],
) {
  const { isError, structured } = result
  if (isError !== false || !artifacts.length) return undefined
  const parsed = parseSessionDeliverableFiles(structured)
  if (
    parsed?.owner !== 'agnes/media-gen' ||
    parsed.laneId !== lane ||
    !parsed.surfaceId ||
    !/^card-[0-9a-f]{48}$/.test(parsed.surfaceId)
  )
    return undefined
  const media = name === 'generate_image' ? 'image/' : 'video/'
  const deliverables = parsed.files.filter(
    ({ ref }) => ref.mime.startsWith(media) && artifacts.some((other) => matchesRef(ref, other)),
  )
  return deliverables.length
    ? { deliverables, surfaceId: parsed.surfaceId, laneId: lane, owner: parsed.owner }
    : undefined
}
