import { basename, extname } from 'node:path'
import type { ArtifactRef, MediaGenerationPort } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool } from '@agnes/plugin-runtime'
import type { MediaReferenceImage } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { interactionSurfaceId, renderInteractionSurface } from '../../../src/interaction-surfaces.js'

const MAX_REF_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_FEEDBACK_IMAGE_BYTES = 4 * 1024 * 1024
const REF_MIMES: Record<string, MediaReferenceImage['mimeType']> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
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

function defaultFileName(index: number, mimeType: string, outputPath?: string): string {
  const ext = extForImageMime(mimeType)
  if (outputPath) {
    const base = basename(outputPath)
    if (base) return index === 0 ? base : `${base.replace(/\.[^.]+$/, '')}-${index + 1}${ext}`
  }
  return `generated-image-${index + 1}${ext}`
}

export function createGenerateImageTool(mediaProvider: MediaGenerationPort) {
  return defineTool({
    name: 'generate_image',
    description:
      'Generate or edit an image using the configured image generation model (reusing an existing multimodal model or a dedicated image model). Automatically saves the image as a session artifact and displays an inline preview card. Only writes to the workspace filesystem when outputPath is explicitly provided. Pass referenceImagePaths (up to 4 workspace image files) for image-to-image editing.',
    parameters: Type.Object(
      {
        prompt: Type.String({
          minLength: 1,
          maxLength: 8192,
          description: 'Detailed prompt describing the image to generate or the edit to apply.',
        }),
        referenceImagePaths: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
            maxItems: 4,
            description: 'Optional workspace paths of reference images for image-to-image editing.',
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
            description: 'Optional model override formatted as "<route>/<model>".',
          }),
        ),
        outputPath: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            description:
              'Optional workspace file path to save the generated image. Omit to keep the workspace clean (the image is still stored in session artifacts and shown in the UI).',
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
      paths: [{ arg: 'outputPath', access: 'write' }] as const,
    },
    async execute(args, ctx) {
      try {
        const referenceImages: MediaReferenceImage[] = []
        for (const refPath of args.referenceImagePaths ?? []) {
          const mime = REF_MIMES[extname(refPath).toLowerCase()]
          if (!mime) {
            return {
              content: [{ type: 'text', text: `Unsupported reference image format: ${refPath}` }],
              isError: true,
            }
          }
          const bytes = await ctx.fs.read(refPath, { limit: MAX_REF_IMAGE_BYTES })
          if (bytes.byteLength === 0 || bytes.byteLength > MAX_REF_IMAGE_BYTES) {
            return {
              content: [{ type: 'text', text: `Reference image is empty or exceeds 10 MiB: ${refPath}` }],
              isError: true,
            }
          }
          referenceImages.push({ data: Buffer.from(bytes).toString('base64'), mimeType: mime })
        }

        let target: { route: string; model: string } | undefined
        if (args.model) {
          const slash = args.model.indexOf('/')
          if (slash > 0 && slash < args.model.length - 1) {
            target = { route: args.model.slice(0, slash), model: args.model.slice(slash + 1) }
          }
        }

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

        const deliverables: Array<{ name: string; description: string; ref: ArtifactRef }> = []
        const savedPaths: string[] = []
        const content: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; ref: ArtifactRef; mime: string }
          | { type: 'ref'; ref: ArtifactRef; mime?: string }
        > = []

        for (let i = 0; i < outputs.length; i++) {
          const out = outputs[i]!
          const name = defaultFileName(i, out.mimeType, args.outputPath)
          const ref = await ctx.artifacts.put(out.bytes, { name, mime: out.mimeType })
          const desc = out.revisedPrompt
            ? `${out.model} · ${out.revisedPrompt.slice(0, 140)}`
            : `${out.model} · ${args.prompt.slice(0, 140)}`
          deliverables.push({ name, description: desc, ref })

          if (args.outputPath) {
            const destPath =
              i === 0
                ? args.outputPath
                : args.outputPath.replace(/(\.[^.]+)?$/, `-${i + 1}${extForImageMime(out.mimeType)}`)
            await ctx.fs.write(destPath, out.bytes)
            savedPaths.push(destPath)
          }

          // Feed a bounded visual copy back to multimodal primary models for self-inspection.
          if (
            out.bytes.byteLength <= MAX_FEEDBACK_IMAGE_BYTES &&
            (out.mimeType === 'image/png' || out.mimeType === 'image/jpeg') &&
            ctx.session.imageInput
          ) {
            try {
              const feedback = await ctx.session.imageInput({
                bytes: out.bytes,
                mimeType: out.mimeType,
                name,
              })
              for (const block of feedback.content) {
                if (block.type === 'image') content.push(block)
              }
            } catch {
              // Optional visual feedback failure does not invalidate the generated artifact.
            }
          }
        }

        try {
          if (ctx.tools.list().some((tool) => tool.name === 'ui_render')) {
            await renderInteractionSurface(ctx, {
              id: interactionSurfaceId(ctx.session.toolUseId),
              revision: 1,
              title: 'Generated Images',
              titleKey: 'ui.deliverables',
              placement: { inline: true, workbench: true, preferred: 'inline' },
              components: deliverables.map((_, i) => ({
                id: `file-${i}`,
                kind: 'artifact-file',
                dataKey: `file-${i}`,
              })),
              data: {
                ...Object.fromEntries(
                  deliverables.map((file, i) => [
                    `file-${i}`,
                    { name: file.name, description: file.description, artifact: file.ref },
                  ]),
                ),
                presentedAt: Date.now(),
              },
              actions: [],
            })
          }
        } catch {
          // Optional UI card failure does not fail the tool result.
        }

        const first = outputs[0]
        const summaryParts = [
          `Generated ${outputs.length} image(s) with ${first?.model ?? 'configured model'}.`,
          ...(savedPaths.length ? [`Saved to workspace: ${savedPaths.join(', ')}.`] : []),
          ...(first?.revisedPrompt ? [`Notes: ${first.revisedPrompt}`] : []),
        ]
        content.unshift({ type: 'text', text: summaryParts.join(' ') })
        for (const d of deliverables) {
          content.push({ type: 'ref', ref: d.ref, mime: d.ref.mime })
        }

        return {
          structured: {
            deliverables,
            laneId: ctx.session.lane,
            owner: 'agnes/media-gen',
            surfaceId: interactionSurfaceId(ctx.session.toolUseId),
            ...(savedPaths.length ? { savedPaths } : {}),
          },
          content,
          details: { deliverables, savedPaths },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          content: [{ type: 'text', text: `generate_image failed: ${message}` }],
          isError: true,
        }
      }
    },
  })
}

function extForVideoMime(mimeType: string): string {
  return mimeType.toLowerCase() === 'video/webm' ? '.webm' : '.mp4'
}

function defaultVideoFileName(mimeType: string, outputPath?: string): string {
  const ext = extForVideoMime(mimeType)
  if (outputPath) {
    const base = basename(outputPath)
    if (base) return base
  }
  return `generated-video${ext}`
}

export function createGenerateVideoTool(mediaProvider: MediaGenerationPort) {
  return defineTool({
    name: 'generate_video',
    description:
      'Generate a video using the configured video generation model (OpenAI /v1/videos compatible). Requires user approval by default because video generation is long-running and higher cost. Automatically saves the video as a session artifact and displays an inline deliverable card. Only writes to the workspace filesystem when outputPath is explicitly provided.',
    parameters: Type.Object(
      {
        prompt: Type.String({
          minLength: 1,
          maxLength: 8192,
          description: 'Detailed prompt describing the video scene, motion, camera movement, and style.',
        }),
        referenceImagePath: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            description: 'Optional workspace image file path to guide the starting frame or subject.',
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
            description: 'Optional duration in seconds (for example 4, 8, or 12).',
          }),
        ),
        model: Type.Optional(
          Type.String({
            maxLength: 256,
            description: 'Optional model override formatted as "<route>/<model>".',
          }),
        ),
        outputPath: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            description:
              'Optional workspace file path to save the generated video. Omit to keep the workspace clean (the video is still stored in session artifacts and shown in the UI).',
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
      requiresApproval: 'always',
      paths: [{ arg: 'outputPath', access: 'write' }] as const,
    },
    async execute(args, ctx) {
      if (!mediaProvider.generateVideo) {
        return {
          content: [{ type: 'text', text: 'generate_video is unavailable in this host runtime.' }],
          isError: true,
        }
      }
      try {
        let referenceImage: MediaReferenceImage | undefined
        if (args.referenceImagePath) {
          const mime = REF_MIMES[extname(args.referenceImagePath).toLowerCase()]
          if (!mime) {
            return {
              content: [{ type: 'text', text: `Unsupported reference image format: ${args.referenceImagePath}` }],
              isError: true,
            }
          }
          const bytes = await ctx.fs.read(args.referenceImagePath, { limit: MAX_REF_IMAGE_BYTES })
          if (bytes.byteLength === 0 || bytes.byteLength > MAX_REF_IMAGE_BYTES) {
            return {
              content: [
                { type: 'text', text: `Reference image is empty or exceeds 10 MiB: ${args.referenceImagePath}` },
              ],
              isError: true,
            }
          }
          referenceImage = { data: Buffer.from(bytes).toString('base64'), mimeType: mime }
        }

        let target: { route: string; model: string } | undefined
        if (args.model) {
          const slash = args.model.indexOf('/')
          if (slash > 0 && slash < args.model.length - 1) {
            target = { route: args.model.slice(0, slash), model: args.model.slice(slash + 1) }
          }
        }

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
        const desc = `${out.model}${out.durationSec ? ` · ${out.durationSec}s` : ''} · ${args.prompt.slice(0, 140)}`
        const deliverables = [{ name, description: desc, ref }]
        const savedPaths: string[] = []
        if (args.outputPath) {
          await ctx.fs.write(args.outputPath, out.bytes)
          savedPaths.push(args.outputPath)
        }

        try {
          if (ctx.tools.list().some((tool) => tool.name === 'ui_render')) {
            await renderInteractionSurface(ctx, {
              id: interactionSurfaceId(ctx.session.toolUseId),
              revision: 1,
              title: 'Generated Video',
              titleKey: 'ui.deliverables',
              placement: { inline: true, workbench: true, preferred: 'inline' },
              components: [{ id: 'file-0', kind: 'artifact-file', dataKey: 'file-0' }],
              data: {
                'file-0': { name, description: desc, artifact: ref },
                presentedAt: Date.now(),
              },
              actions: [],
            })
          }
        } catch {
          // Optional UI card failure does not fail the tool result.
        }

        const summaryParts = [
          `Generated video (${out.mimeType}, ${Math.max(1, Math.round(out.bytes.byteLength / 1024))} KB) with ${out.model}.`,
          ...(savedPaths.length ? [`Saved to workspace: ${savedPaths.join(', ')}.`] : []),
        ]

        return {
          structured: {
            deliverables,
            laneId: ctx.session.lane,
            owner: 'agnes/media-gen',
            surfaceId: interactionSurfaceId(ctx.session.toolUseId),
            ...(savedPaths.length ? { savedPaths } : {}),
          },
          content: [
            { type: 'text', text: summaryParts.join(' ') },
            { type: 'ref', ref, mime: ref.mime },
          ],
          details: { deliverables, savedPaths },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          content: [{ type: 'text', text: `generate_video failed: ${message}` }],
          isError: true,
        }
      }
    },
  })
}

export function createMediaGenExtension(mediaProvider?: MediaGenerationPort) {
  return defineAgnesPlugin({
    inject: ['tools'],
    apply(ctx: Context) {
      if (!mediaProvider) return () => undefined
      let disposeImageTool: (() => void) | undefined
      let disposeVideoTool: (() => void) | undefined
      let alive = true

      const sync = async () => {
        try {
          const [imageAvailable, videoAvailable] = await Promise.all([
            mediaProvider.hasCapability('image'),
            mediaProvider.generateVideo ? mediaProvider.hasCapability('video') : Promise.resolve(false),
          ])
          if (!alive) return
          if (imageAvailable && !disposeImageTool) {
            disposeImageTool = ctx.tools.register(createGenerateImageTool(mediaProvider))
          } else if (!imageAvailable && disposeImageTool) {
            disposeImageTool()
            disposeImageTool = undefined
          }
          if (videoAvailable && !disposeVideoTool) {
            disposeVideoTool = ctx.tools.register(createGenerateVideoTool(mediaProvider))
          } else if (!videoAvailable && disposeVideoTool) {
            disposeVideoTool()
            disposeVideoTool = undefined
          }
        } catch {
          // Fail closed: keep tools unregistered if capability check fails.
        }
      }

      void sync()
      const unsubscribe = mediaProvider.subscribe?.(() => {
        void sync()
      })

      return () => {
        alive = false
        unsubscribe?.()
        disposeImageTool?.()
        disposeImageTool = undefined
        disposeVideoTool?.()
        disposeVideoTool = undefined
      }
    },
  })
}

export default createMediaGenExtension()
