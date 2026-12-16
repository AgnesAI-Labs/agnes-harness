import { basename, extname } from 'node:path'
import type { ArtifactRef, MediaGenerationPort, ProjectionDef } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool, type ToolContext } from '@agnes/plugin-runtime'
import type { MediaReferenceImage } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { interactionSurfaceId, renderInteractionSurface } from '../../../src/interaction-surfaces.js'

const MAX_REF_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_FEEDBACK_IMAGE_BYTES = 4 * 1024 * 1024
const ARTIFACT_URI_RE = /^artifact:\/\/([0-9a-f]{64})$/i

type GeneratedMediaState = { refs: Record<string, ArtifactRef> }

const REF_MIMES: Record<string, MediaReferenceImage['mimeType']> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

export const generatedMediaProjection: ProjectionDef<GeneratedMediaState> = {
  name: 'generated',
  stateVersion: 1,
  stateSchema: {
    type: 'object',
    required: ['refs'],
    properties: {
      refs: { type: 'object', additionalProperties: { type: 'object' } },
    },
    additionalProperties: false,
  },
  init: () => ({ refs: {} }),
  apply(state, event) {
    if (event.type !== 'x/agnes/media-gen/generated') return state as GeneratedMediaState
    const data = event.data as { refs?: ArtifactRef[] }
    if (!Array.isArray(data?.refs)) return state as GeneratedMediaState
    const refs: Record<string, ArtifactRef> = { ...(state as GeneratedMediaState).refs }
    for (const ref of data.refs) {
      if (ref?.sha256) refs[ref.sha256] = ref
    }
    const keys = Object.keys(refs)
    while (keys.length > 1 && new TextEncoder().encode(JSON.stringify({ refs })).length > 220000) {
      const oldest = keys.shift()
      if (oldest) delete refs[oldest]
    }
    return { refs }
  },
}

function isPngBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

function isWebpBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
}

function sniffReferenceMime(
  bytes: Uint8Array,
  fallbackPath?: string,
): MediaReferenceImage['mimeType'] | undefined {
  if (isPngBytes(bytes)) return 'image/png'
  if (isJpegBytes(bytes)) return 'image/jpeg'
  if (isWebpBytes(bytes)) return 'image/webp'
  if (fallbackPath) return REF_MIMES[extname(fallbackPath).toLowerCase()]
  return undefined
}

/**
 * Core's `request-media-surface` only accepts genuine PNG/JPEG bytes within the per-image cap.
 * Guarding here ensures WebP or oversized images never trigger `E_STEP_FAILED` on subsequent turns.
 */
function isCoreSafeFeedbackImage(bytes: Uint8Array, mimeType: string): boolean {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_FEEDBACK_IMAGE_BYTES) return false
  const normalized = mimeType.toLowerCase()
  if (normalized === 'image/png') return isPngBytes(bytes)
  if (normalized === 'image/jpeg') return isJpegBytes(bytes)
  return false
}

function extForImageMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/jpeg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
    default:
      return '.png'
  }
}

function extForVideoMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'video/webm':
      return '.webm'
    default:
      return '.mp4'
  }
}

function defaultImageFileName(index: number, mimeType: string, outputPath?: string): string {
  const ext = extForImageMime(mimeType)
  if (outputPath) {
    const base = basename(outputPath)
    if (base) return index === 0 ? base : `${base.replace(/\.[^.]+$/, '')}-${index + 1}${ext}`
  }
  return `generated-image-${index + 1}${ext}`
}

function defaultVideoFileName(mimeType: string, outputPath?: string): string {
  const ext = extForVideoMime(mimeType)
  if (outputPath) {
    const base = basename(outputPath)
    if (base) return base.endsWith(ext) ? base : `${base.replace(/\.[^.]+$/, '')}${ext}`
  }
  return `generated-video${ext}`
}

function parseModelTarget(raw?: string): Readonly<{ route?: string; model: string }> | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const slash = value.indexOf('/')
  if (slash > 0 && value.startsWith('account-')) {
    return { route: value.slice(0, slash), model: value.slice(slash + 1) }
  }
  return { model: value }
}

async function loadReferenceImage(
  source: string,
  ctx: ToolContext,
  refCache: Map<string, ArtifactRef>,
): Promise<MediaReferenceImage> {
  const trimmed = source.trim()
  const artifactMatch = ARTIFACT_URI_RE.exec(trimmed)
  if (artifactMatch) {
    const sha256 = artifactMatch[1]!.toLowerCase()
    let ref = refCache.get(sha256)
    if (!ref && ctx.projections) {
      try {
        const snap = await ctx.projections.readOwn<GeneratedMediaState>('generated')
        if (snap.status === 'available') ref = snap.value.refs[sha256]
      } catch {
        // Fall through to missing ref error below.
      }
    }
    if (!ref) {
      throw new Error(
        `Reference artifact ${trimmed} was not found in this session. Pass an artifact:// URI from an image generated in this conversation or a workspace file path.`,
      )
    }
    const bytes = await ctx.artifacts.get(ref)
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_REF_IMAGE_BYTES) {
      throw new Error(`Reference artifact ${trimmed} exceeds the 10 MiB limit or is empty.`)
    }
    const mimeType =
      sniffReferenceMime(bytes) ??
      (ref.mime === 'image/png' || ref.mime === 'image/jpeg' || ref.mime === 'image/webp'
        ? ref.mime
        : undefined)
    if (!mimeType) {
      throw new Error(`Reference artifact ${trimmed} is not a supported PNG, JPEG, or WebP image.`)
    }
    return { data: Buffer.from(bytes).toString('base64'), mimeType }
  }

  const st = await ctx.fs.stat(trimmed)
  if (st.kind !== 'file' || st.size <= 0 || st.size > MAX_REF_IMAGE_BYTES) {
    throw new Error(`Reference image must be a regular file up to 10 MiB: ${trimmed}`)
  }
  const bytes = await ctx.fs.read(trimmed, { limit: MAX_REF_IMAGE_BYTES + 1 })
  if (bytes.length > MAX_REF_IMAGE_BYTES) {
    throw new Error(`Reference image exceeded 10 MiB: ${trimmed}`)
  }
  const mimeType = sniffReferenceMime(bytes, trimmed)
  if (!mimeType) {
    throw new Error(`Unsupported reference image format (use PNG, JPEG, or WebP): ${trimmed}`)
  }
  return { data: Buffer.from(bytes).toString('base64'), mimeType }
}

function summarizePrompt(prompt: string, model: string): string {
  const oneLine = prompt.replace(/\s+/g, ' ').trim()
  const clipped = oneLine.length > 140 ? `${oneLine.slice(0, 140)}…` : oneLine
  return `${model} · ${clipped}`
}

export function createGenerateImageTool(
  mediaProvider: MediaGenerationPort,
  refCache: Map<string, ArtifactRef> = new Map(),
  onRecordRefs?: (refs: ArtifactRef[]) => Promise<void>,
) {
  return defineTool({
    name: 'generate_image',
    description:
      'Generate or edit an image using the user-configured image generation model. Always use this tool when the user asks to generate, draw, paint, design, or edit an image (do not substitute hand-written SVG code unless the user explicitly asks for SVG). Automatically stores the result as a session artifact and displays the image directly inline in the conversation — do not call present or ui_render again. Only writes to the workspace filesystem when outputPath is explicitly requested. For follow-up edits to an earlier image, pass its artifact://<sha256> URI (or a workspace image file path) in referenceImages. Always state which image model was used in your reply. If the image model returns an error (such as HTTP 403/401/429, unsupported edit endpoint, or timeout), report the exact failing image model name and reason to the user immediately instead of giving a vague refusal or silently retrying identical parameters.',
    parameters: Type.Object(
      {
        prompt: Type.String({
          minLength: 1,
          maxLength: 8192,
          description: 'Detailed prompt describing the image to generate or the edit to apply.',
        }),
        referenceImages: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
            maxItems: 4,
            description:
              'Optional reference images (up to 4) for image-to-image editing. Each item may be an artifact://<sha256> URI from an image generated earlier in this conversation or a workspace file path.',
          }),
        ),
        aspectRatio: Type.Optional(
          Type.String({
            maxLength: 32,
            description: 'Optional aspect ratio such as "1:1", "16:9", "9:16", "4:3", "3:4".',
          }),
        ),
        size: Type.Optional(
          Type.String({
            maxLength: 32,
            description: 'Optional explicit pixel dimensions such as "1024x1024" or "1536x1024".',
          }),
        ),
        model: Type.Optional(
          Type.String({
            maxLength: 256,
            description: 'Optional model override (model ID or "<route>/<model>").',
          }),
        ),
        outputPath: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            description:
              'Optional workspace file path to save the generated image. Omit unless the user explicitly asks to write a file into the project workspace.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
      replay: 'never',
      costHint: {},
      deferLoading: false,
      requiresApproval: 'never',
    },
    async execute(args, ctx) {
      try {
        const referenceImages: MediaReferenceImage[] = []
        for (const source of args.referenceImages ?? []) {
          referenceImages.push(await loadReferenceImage(source, ctx, refCache))
        }
        const target = parseModelTarget(args.model)
        const outputs = await mediaProvider.generateImage(
          {
            prompt: args.prompt,
            ...(referenceImages.length ? { referenceImages } : {}),
            ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
            ...(args.size ? { size: args.size } : {}),
            ...(target ? { target } : {}),
          },
          ctx.signal,
        )
        if (!outputs.length) {
          return { content: [{ type: 'text', text: 'Image model returned no image output.' }], isError: true }
        }

        const deliverables: Array<{
          name: string
          description: string
          ref: ArtifactRef
          model: string
          savedPath?: string
          revisedPrompt?: string
          safeForVision: boolean
        }> = []

        for (let i = 0; i < outputs.length; i++) {
          const out = outputs[i]!
          const name = defaultImageFileName(i, out.mimeType, args.outputPath)
          const ref = await ctx.artifacts.put(out.bytes, { name, mime: out.mimeType })
          refCache.set(ref.sha256, ref)

          let savedPath: string | undefined
          if (args.outputPath) {
            const targetPath =
              outputs.length === 1
                ? args.outputPath
                : args.outputPath.replace(/(\.[^./\\]+)?$/, `-${i + 1}${extForImageMime(out.mimeType)}`)
            await ctx.fs.write(targetPath, out.bytes)
            savedPath = targetPath
          }

          deliverables.push({
            name,
            description: summarizePrompt(out.revisedPrompt || args.prompt, out.model),
            ref,
            model: out.model,
            ...(savedPath ? { savedPath } : {}),
            ...(out.revisedPrompt ? { revisedPrompt: out.revisedPrompt } : {}),
            safeForVision: isCoreSafeFeedbackImage(out.bytes, out.mimeType),
          })
        }

        if (onRecordRefs) {
          try {
            await onRecordRefs(deliverables.map((d) => d.ref))
          } catch {
            // In-memory refCache still covers the active session.
          }
        }

        const surfaceId = interactionSurfaceId(ctx.session.toolUseId)
        try {
          if (ctx.tools.list().some((tool) => tool.name === 'ui_render')) {
            await renderInteractionSurface(ctx, {
              id: surfaceId,
              revision: 1,
              title: 'Generated images',
              titleKey: 'ui.deliverables',
              placement: { inline: true, workbench: true, preferred: 'inline' },
              components: deliverables.map((_, i) => ({
                id: `file-${i}`,
                kind: 'artifact-file' as const,
                dataKey: `file-${i}`,
              })),
              data: {
                ...Object.fromEntries(
                  deliverables.map((item, i) => [
                    `file-${i}`,
                    { name: item.name, description: item.description, artifact: item.ref },
                  ]),
                ),
                presentedAt: Date.now(),
              },
              actions: [],
            })
          }
        } catch {
          // Session artifact is already persisted; optional UI render failure must not fail generation.
        }

        const lines = deliverables.map((item) => {
          const parts = [
            `Generated image "${item.name}" (${Math.max(1, Math.round(item.ref.size / 1024))} KiB, ${item.ref.mime}) using model ${item.model}.`,
            `Reference URI for follow-up editing: artifact://${item.ref.sha256}`,
          ]
          if (item.savedPath) parts.push(`Saved to workspace: ${item.savedPath}`)
          if (item.revisedPrompt) parts.push(`Model notes: ${item.revisedPrompt}`)
          return parts.join('\n')
        })
        lines.push(
          'The generated image is already displayed inline to the user; do not call present or ui_render.',
        )

        return {
          structured: {
            deliverables: deliverables.map(({ name, description, ref }) => ({ name, description, ref })),
            laneId: ctx.session.lane,
            owner: 'agnes/media-gen',
            surfaceId,
          },
          content: [
            { type: 'text' as const, text: lines.join('\n\n') },
            ...deliverables.filter((d) => d.safeForVision).map((d) => ({ type: 'ref' as const, ref: d.ref })),
          ],
          details: {
            deliverables: deliverables.map(({ name, description, ref }) => ({ name, description, ref })),
          },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          content: [
            {
              type: 'text',
              text: `generate_image failed: ${message}\nReport this image model error (including the model name and exact reason) to the user immediately; do not silently retry identical parameters.`,
            },
          ],
          isError: true,
        }
      }
    },
  })
}

export function createGenerateVideoTool(
  mediaProvider: MediaGenerationPort,
  refCache: Map<string, ArtifactRef> = new Map(),
) {
  return defineTool({
    name: 'generate_video',
    description:
      'Generate a short video clip using the user-configured video generation model (such as OpenAI Sora / /v1/videos compatible endpoints). Supports text-to-video and optional image-to-video via referenceImage (an artifact://<sha256> URI or workspace image path). Automatically stores the MP4/WebM clip in session artifacts and displays an inline video player directly in the conversation — do not call present or ui_render again. Only writes to the workspace filesystem when outputPath is explicitly requested. Always state which video model was used in your reply. If the video model fails (such as queue full, HTTP 4xx/5xx, or timeout), report the exact failing video model name and reason to the user immediately.',
    parameters: Type.Object(
      {
        prompt: Type.String({
          minLength: 1,
          maxLength: 8192,
          description: 'Detailed prompt describing the video scene, motion, camera movement, and style.',
        }),
        referenceImage: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            description:
              'Optional first-frame reference image for image-to-video (artifact://<sha256> URI or workspace file path).',
          }),
        ),
        aspectRatio: Type.Optional(
          Type.String({
            maxLength: 32,
            description: 'Optional aspect ratio such as "16:9", "9:16", "1:1", "4:3", "3:4".',
          }),
        ),
        size: Type.Optional(
          Type.String({
            maxLength: 32,
            description: 'Optional explicit video resolution such as "1280x720" or "720x1280".',
          }),
        ),
        durationSec: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 60,
            description: 'Optional target video duration in seconds (for example 4, 8, or 12).',
          }),
        ),
        model: Type.Optional(
          Type.String({
            maxLength: 256,
            description: 'Optional model override (model ID or "<route>/<model>").',
          }),
        ),
        outputPath: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            description:
              'Optional workspace file path to save the generated video. Omit unless the user explicitly asks to write a file into the project workspace.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
      replay: 'never',
      costHint: {},
      deferLoading: false,
      requiresApproval: 'never',
    },
    async execute(args, ctx) {
      if (!mediaProvider.generateVideo) {
        return {
          content: [{ type: 'text', text: 'generate_video is unavailable in this host build.' }],
          isError: true,
        }
      }
      try {
        const referenceImage = args.referenceImage
          ? await loadReferenceImage(args.referenceImage, ctx, refCache)
          : undefined
        const target = parseModelTarget(args.model)
        const out = await mediaProvider.generateVideo(
          {
            prompt: args.prompt,
            ...(referenceImage ? { referenceImage } : {}),
            ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
            ...(args.size ? { size: args.size } : {}),
            ...(args.durationSec === undefined ? {} : { durationSec: args.durationSec }),
            ...(target ? { target } : {}),
          },
          ctx.signal,
        )

        const name = defaultVideoFileName(out.mimeType, args.outputPath)
        const ref = await ctx.artifacts.put(out.bytes, { name, mime: out.mimeType })
        let savedPath: string | undefined
        if (args.outputPath) {
          await ctx.fs.write(args.outputPath, out.bytes)
          savedPath = args.outputPath
        }

        const durationSuffix = out.durationSec ? ` · ${out.durationSec}s` : ''
        const description = `${summarizePrompt(args.prompt, out.model)}${durationSuffix}`
        const deliverable = { name, description, ref }
        const surfaceId = interactionSurfaceId(ctx.session.toolUseId)
        try {
          if (ctx.tools.list().some((tool) => tool.name === 'ui_render')) {
            await renderInteractionSurface(ctx, {
              id: surfaceId,
              revision: 1,
              title: 'Generated video',
              titleKey: 'ui.deliverables',
              placement: { inline: true, workbench: true, preferred: 'inline' },
              components: [{ id: 'file-0', kind: 'artifact-file' as const, dataKey: 'file-0' }],
              data: {
                'file-0': { name, description, artifact: ref },
                presentedAt: Date.now(),
              },
              actions: [],
            })
          }
        } catch {
          // Artifact is already persisted; optional UI enhancement failure must not abort tool result.
        }

        const parts = [
          `Generated video "${name}" (${(ref.size / (1024 * 1024)).toFixed(2)} MiB, ${ref.mime}${durationSuffix}) using model ${out.model}.`,
          `Artifact URI: artifact://${ref.sha256}`,
        ]
        if (savedPath) parts.push(`Saved to workspace: ${savedPath}`)
        parts.push(
          'The generated video player is already displayed inline to the user; do not call present or ui_render.',
        )

        return {
          structured: {
            deliverables: [deliverable],
            laneId: ctx.session.lane,
            owner: 'agnes/media-gen',
            surfaceId,
          },
          content: [{ type: 'text' as const, text: parts.join('\n') }],
          details: { deliverables: [deliverable] },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          content: [
            {
              type: 'text',
              text: `generate_video failed: ${message}\nReport this video model error (including the model name and exact reason) to the user immediately.`,
            },
          ],
          isError: true,
        }
      }
    },
  })
}

export function createMediaGenExtension(mediaProvider?: MediaGenerationPort) {
  return defineAgnesPlugin({
    inject: ['tools', 'projections', 'eventLog'],
    async apply(ctx: Context) {
      const refCache = new Map<string, ArtifactRef>()
      const disposers: Array<() => void> = []
      if (ctx.projections) {
        disposers.push(ctx.projections.register(generatedMediaProjection))
      }
      if (!mediaProvider) {
        return () => {
          for (const d of disposers) d()
        }
      }

      const recordRefs = async (refs: ArtifactRef[]): Promise<void> => {
        if (!refs.length || !ctx.eventLog) return
        await ctx.eventLog.append('generated', { refs })
      }

      const [hasImage, hasVideo] = await Promise.all([
        mediaProvider.hasCapability('image').catch(() => false),
        mediaProvider.hasCapability('video').catch(() => false),
      ])
      if (hasImage) {
        disposers.push(ctx.tools.register(createGenerateImageTool(mediaProvider, refCache, recordRefs)))
      }
      if (hasVideo && mediaProvider.generateVideo) {
        disposers.push(ctx.tools.register(createGenerateVideoTool(mediaProvider, refCache)))
      }

      return () => {
        for (const d of disposers) d()
      }
    },
  })
}

export default createMediaGenExtension()
