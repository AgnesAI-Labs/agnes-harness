import { basename, extname } from 'node:path'
import type { ArtifactRef, ProjectionDef } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import { interactionSurfaceId, renderInteractionSurface } from '../../../src/interaction-surfaces.js'
import { bundleFiles } from './bundle.js'

type Deliverable = { name: string; description: string; ref: ArtifactRef }
type State = { presented: Record<string, Deliverable[]> }
const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_LARGE_ARTIFACT_BYTES = 100 * 1024 * 1024
const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.html': 'text/html',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.tgz': 'application/gzip',
}

function deliverableName(file: { path: string; name?: string }): string {
  const name = basename(file.name ?? file.path)
  const extension = extname(file.path)
  if (!extension || extension === '.') return name.slice(0, 256)
  if (extension.length > 256) throw new Error('file extension exceeds the deliverable name limit')
  const matches = name.toLowerCase().endsWith(extension.toLowerCase())
  const suffix = matches ? name.slice(-extension.length) : extension
  const stem = matches ? name.slice(0, -extension.length) : name
  return stem.slice(0, 256 - suffix.length) + suffix
}

export const deliverableProjection: ProjectionDef<State> = {
  name: 'presented',
  stateVersion: 1,
  stateSchema: {
    type: 'object',
    required: ['presented'],
    properties: {
      presented: { type: 'object', additionalProperties: { type: 'array', items: { type: 'object' } } },
    },
    additionalProperties: false,
  },
  init: () => ({ presented: {} }),
  apply(state, event) {
    if (event.type !== 'x/agnes/deliverables/presented') return state as State
    const data = event.data as { toolUseId: string; files: Deliverable[] }
    const presented = { ...state.presented, [data.toolUseId]: data.files }
    while (
      Object.keys(presented).length > 1 &&
      new TextEncoder().encode(JSON.stringify(presented)).length > 230000
    )
      delete presented[Object.keys(presented)[0]!]
    return { presented }
  },
}
export default defineAgnesPlugin({
  inject: ['tools', 'projections', 'eventLog'],
  apply(plugin: Context) {
    const disposers = [plugin.projections.register(deliverableProjection)]
    disposers.push(
      plugin.tools.register(
        defineTool({
          name: 'present',
          description:
            'Register existing workspace files as deliverables. Copies the files into session artifacts for durable surface lists and authorized artifact reads. Display and download names retain the source file extension, appending it to a custom name when needed. Automatically displays the files as artifact-file cards; do not call ui_render again for these files. Does not create workspace files. files[].path must be a workspace filesystem path, not an artifact:// reference or URL. For an authored plugin download, first pack the complete candidate tree with agh plugins pack and present the resulting .tgz; loose CSS/JSON cards are source previews, not installable packages. Presentation does not install or publish. Not for a question or choice (use ask_user_question when it is offered) or for tables, charts, forms or dashboards (use ui_render when it is offered). Each file must be readable and regular. Ordinary files are limited to 32 MiB per file and call. Set bundle=true to pack up to 64 explicitly listed files under the first file’s directory into one ZIP of at most 100 MiB.',
          parameters: Type.Object(
            {
              files: Type.Array(
                Type.Object(
                  {
                    path: Type.String({ minLength: 1, maxLength: 4096 }),
                    name: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
                    description: Type.Optional(Type.String({ maxLength: 1024 })),
                  },
                  { additionalProperties: false },
                ),
                { minItems: 1, maxItems: 64 },
              ),
              bundle: Type.Optional(Type.Boolean()),
            },
            { additionalProperties: false },
          ),
          meta: {
            isReadOnly: true,
            isDestructive: false,
            isConcurrencySafe: false,
            isOpenWorld: false,
            replay: 'idempotent',
            costHint: {},
            deferLoading: false,
            requiresApproval: 'never',
          },
          async execute(args, ctx) {
            try {
              if (!args.bundle && args.files.length > 16)
                throw new Error('present accepts at most 16 files without bundle=true')
              if (args.files.some((file) => /^[a-z][a-z0-9+.-]*:\/\//i.test(file.path)))
                throw new Error(
                  'present requires a workspace filesystem path, not an artifact:// reference or URL. Pass the path of an existing readable workspace file; for a plugin, pack the complete candidate with agh plugins pack and pass the resulting .tgz path. / 请传入工作区文件路径，不能传 artifact:// 引用或网址；插件须先打包完整候选，再传生成的 .tgz 路径。',
                )
              const previous = await ctx.projections.readOwn<State>('presented')
              if (previous.status !== 'available') throw new Error('deliverable persistence unavailable')
              if (
                new TextEncoder().encode(
                  JSON.stringify(
                    (args.bundle ? args.files.slice(0, 1) : args.files).map((file) => ({
                      name: deliverableName(file),
                      description: file.description ?? '',
                    })),
                  ),
                ).length > 60000
              )
                throw new Error('deliverables exceed the surface payload limit')
              const existing = previous.value.presented[ctx.session.toolUseId]
              const files: Deliverable[] = existing ?? []
              if (!existing) {
                // Validate all files before registering any; artifact blobs may be reclaimed if commit fails.
                const loaded = []
                let total = 0
                for (const file of args.files) {
                  const large = args.bundle || MIME[extname(file.path).toLowerCase()]?.startsWith('video/')
                  const limit = large ? MAX_LARGE_ARTIFACT_BYTES : MAX_FILE_BYTES
                  const limitLabel = large ? '100 MiB' : '32 MiB'
                  const st = await ctx.fs.stat(file.path)
                  if (st.kind !== 'file' || st.size > limit)
                    throw new Error(`present requires a regular file of at most ${limitLabel}: ${file.path}`)
                  total += st.size
                  if (total > limit) throw new Error(`present accepts at most ${limitLabel} in one call`)
                  const bytes = await ctx.fs.read(file.path, { limit: limit + 1 })
                  if (bytes.length > limit) throw new Error(`file grew beyond ${limitLabel}: ${file.path}`)
                  total += bytes.length - st.size
                  if (total > limit) throw new Error(`files grew beyond the ${limitLabel} call limit`)
                  loaded.push({ file, bytes })
                }
                const bundle = args.bundle
                  ? bundleFiles(
                      loaded.map(({ file, bytes }) => ({ path: file.path, bytes })),
                      ctx.cwd,
                    )
                  : undefined
                const outputs = bundle
                  ? [
                      {
                        file: { path: bundle.name, description: args.files[0]?.description },
                        bytes: bundle.bytes,
                      },
                    ]
                  : loaded
                for (const { file, bytes } of outputs) {
                  const name = deliverableName(file)
                  const ref = await ctx.artifacts.put(bytes, {
                    name,
                    mime: MIME[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
                  })
                  files.push({ name, description: file.description ?? '', ref })
                }
                await plugin.eventLog.append('presented', { toolUseId: ctx.session.toolUseId, files })
              }
              try {
                if (ctx.tools.list().some((tool) => tool.name === 'ui_render'))
                  await renderInteractionSurface(ctx, {
                    id: interactionSurfaceId(ctx.session.toolUseId),
                    revision: 1,
                    title: 'Deliverables',
                    titleKey: 'ui.deliverables',
                    placement: { inline: true, workbench: true, preferred: 'inline' },
                    components: files.map((_, i) => ({
                      id: 'file-' + i,
                      kind: 'artifact-file',
                      dataKey: 'file-' + i,
                    })),
                    data: {
                      ...Object.fromEntries(
                        files.map((file, i) => [
                          'file-' + i,
                          { name: file.name, description: file.description, artifact: file.ref },
                        ]),
                      ),
                      // When the files were presented (epoch ms): an earlier version is named by it.
                      presentedAt: Date.now(),
                    },
                    actions: [],
                  })
              } catch {
                // The durable snapshot is already committed. Optional UI enhancement cannot revoke it.
              }
              return {
                structured: {
                  deliverables: files,
                  laneId: ctx.session.lane,
                  owner: 'agnes/deliverables',
                  surfaceId: interactionSurfaceId(ctx.session.toolUseId),
                },
                content: [
                  { type: 'text', text: `Presented ${files.map((f) => f.name).join(', ')}` },
                  ...files.map((f) => ({ type: 'ref' as const, ref: f.ref })),
                ],
                details: { deliverables: files },
              }
            } catch (e) {
              return { content: [{ type: 'text', text: `present failed: ${String(e)}` }], isError: true }
            }
          },
        }),
      ),
    )
    return () => {
      for (const dispose of disposers) dispose()
    }
  },
})
