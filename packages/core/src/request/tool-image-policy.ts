/** Only the two still-image formats accepted by the request decoder can consume pixel slots. */
export function toolRasterMime(value: unknown) {
  if (typeof value !== 'string') return undefined
  const mime = value.trim().toLowerCase()
  return mime === 'image/png' || mime === 'image/jpeg' ? mime : undefined
}

/** A missing MIME on an old explicit image still requires trusted bytes and format verification. */
export function classifyToolImageRef(block: { type?: unknown; name?: unknown; mimeType?: unknown }) {
  if (block.type !== 'resource_link') return undefined
  return block.mimeType === undefined && block.name === 'image' ? 'legacy' : toolRasterMime(block.mimeType)
}
