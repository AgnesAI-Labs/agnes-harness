import type { MediaReferenceImage } from '@agnes/protocol'
import { getBuiltinImageModels } from '@earendil-works/pi-ai/providers/all'

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1'
export const NATIVE_OPENROUTER_IMAGE_URL = `${OPENROUTER_API_URL}/images`

const EXTRA_KNOWN_IMAGE_MODELS = [
  'gpt-image-1',
  'gpt-image-1-mini',
  'gpt-image-2',
  'dall-e-3',
  'gemini-2.5-flash-image',
  'gemini-3-pro-image',
  'gemini-3-pro-image-preview',
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-image-preview',
  'gemini-3.1-flash-lite-image',
] as const

function loadImageCatalog() {
  const known = new Set<string>(EXTRA_KNOWN_IMAGE_MODELS)
  const native = new Set<string>()
  for (const { id, api } of getBuiltinImageModels('openrouter')) {
    known.add(id)
    if (api === 'openrouter-images') native.add(id)
  }
  return { known, native }
}

const imageCatalog = loadImageCatalog()

export const KNOWN_IMAGE_MODELS: ReadonlySet<string> = imageCatalog.known

type NativeImageInput = Readonly<{
  model: string
  prompt: string
  aspectRatio?: string
  size?: string
  referenceImages?: readonly MediaReferenceImage[]
}>

export function buildNativeOpenRouterImageRequest(base: URL, input: NativeImageInput) {
  if (
    !imageCatalog.native.has(input.model) ||
    `${base.origin}${base.pathname.replace(/\/+$/, '')}` !== OPENROUTER_API_URL
  ) {
    return undefined
  }
  return {
    url: NATIVE_OPENROUTER_IMAGE_URL,
    body: JSON.stringify({
      model: input.model,
      prompt: input.prompt,
      response_format: 'b64_json',
      ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
      ...(input.size ? { size: input.size } : {}),
      ...(input.referenceImages?.length
        ? {
            input_references: input.referenceImages.map((ref) => ({
              type: 'image_url',
              image_url: { url: `data:${ref.mimeType};base64,${ref.data}` },
            })),
          }
        : {}),
    }),
  }
}
