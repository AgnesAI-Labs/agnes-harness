import type { ModelRecord, RequestBody } from '@agnes/protocol'
import type { WireEvent } from '../../adapter.js'
import {
  appendPath,
  type Classified,
  checkedPayloadBase,
  classifyHttpStatus,
  plain,
  readCapped,
  WireFailure,
} from '../payload-wire.js'
import {
  type PayloadAdapterOptions,
  type PayloadRequest,
  PayloadWireAdapter,
} from '../payload-wire-adapter.js'
import { buildNativeOpenRouterImageRequest, NATIVE_OPENROUTER_IMAGE_URL } from './openrouter-image-request.js'
import {
  MAX_GENERATED_IMAGE_BYTES,
  MEDIA_IMAGE_ADAPTER_VERSION,
  MEDIA_IMAGE_WIRE_API,
  MediaImageWireError,
  readNativeOpenRouterImageResponse,
} from './wire-image.js'

type MediaImageSidePayload = Readonly<{
  op: 'image'
  prompt: string
  wire?: 'openrouter-images' | 'chat-modalities' | 'openai-images'
  aspectRatio?: string
  size?: string
}>

function readMediaPayload(req: RequestBody): MediaImageSidePayload | string {
  const p = req.payload
  if (!plain(p) || p.op !== 'image' || typeof p.prompt !== 'string' || !p.prompt.trim()) {
    return 'media payload requires { op: "image", prompt }'
  }
  const wire =
    p.wire === 'openrouter-images' || p.wire === 'chat-modalities' || p.wire === 'openai-images'
      ? p.wire
      : undefined
  return {
    op: 'image',
    prompt: p.prompt,
    ...(wire ? { wire } : {}),
    ...(typeof p.aspectRatio === 'string' ? { aspectRatio: p.aspectRatio } : {}),
    ...(typeof p.size === 'string' ? { size: p.size } : {}),
  }
}

/**
 * Payload-only side adapter for dedicated image generation accounts (`providerId: 'agnes-media-image'`).
 * Declared `payloadOnly: true` so conversation model pickers exclude dedicated image accounts.
 */
export class MediaImageSideAdapter extends PayloadWireAdapter<MediaImageSidePayload> {
  override readonly version = MEDIA_IMAGE_ADAPTER_VERSION

  constructor(opts: PayloadAdapterOptions) {
    super({ api: MEDIA_IMAGE_WIRE_API, target: checkedPayloadBase }, opts)
  }

  protected readPayload(req: RequestBody): MediaImageSidePayload | string {
    return readMediaPayload(req)
  }

  protected prepare(
    base: URL,
    req: RequestBody,
    p: MediaImageSidePayload,
    models: readonly ModelRecord[],
  ): PayloadRequest {
    const wire = p.wire ?? models.find((model) => model.id === req.model)?.mediaWire
    if (wire === 'openai-images') {
      return {
        url: appendPath(base, '/images/generations').href,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          model: req.model,
          prompt: p.prompt,
          n: 1,
          response_format: 'b64_json',
          ...(p.size ? { size: p.size } : {}),
        }),
        report: { model: req.model, op: 'image', wire: 'openai-images' },
      }
    }
    if (wire === undefined || wire === 'openrouter-images') {
      const native = buildNativeOpenRouterImageRequest(base, { ...p, model: req.model })
      if (native) {
        return {
          ...native,
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          report: { model: req.model, op: 'image', wire: 'openrouter-images' },
        }
      }
    }
    return {
      url: appendPath(base, '/chat/completions').href,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model: req.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: p.prompt }] }],
        stream: false,
        modalities: ['image', 'text'],
        ...(p.aspectRatio ? { image_config: { aspect_ratio: p.aspectRatio } } : {}),
      }),
      report: {
        model: req.model,
        op: 'image',
        wire: wire === 'chat-modalities' ? wire : 'openrouter-images',
      },
    }
  }

  protected async classify(response: Response): Promise<Classified> {
    await response.body?.cancel().catch(() => undefined)
    return classifyHttpStatus(response.status)
  }

  protected requestIdOf(headers: Headers): string | undefined {
    return headers.get('x-request-id') ?? undefined
  }

  protected async read(
    response: Response,
    _payload: MediaImageSidePayload,
    { requestUrl, signal }: { requestUrl: string; signal: AbortSignal },
  ): Promise<WireEvent[]> {
    const raw = await (requestUrl === NATIVE_OPENROUTER_IMAGE_URL
      ? readNativeOpenRouterImageResponse(response, signal).catch((error: unknown) => {
          if (error instanceof MediaImageWireError) throw new WireFailure(error.code)
          throw error
        })
      : readCapped(response, MAX_GENERATED_IMAGE_BYTES * 2, signal))
    if (!raw) throw new WireFailure('FORMAT')
    return [{ type: 'text_delta', delta: raw }]
  }
}
