import { StatusMessage } from '../feedback.js'
import { Icon } from './icon.js'

export type InlineMediaOpenDetail = Readonly<{
  url: string
  name: string
  sha256: string
  mime: string
  sessionId?: string
}>

export type InlineMediaCardProps = Readonly<{
  url?: string
  name: string
  description?: string
  model?: string
  sha256: string
  mime: string
  sessionId?: string
  isVideo: boolean
  busy: boolean
  error?: string
  zh: boolean
  onDownload(): void
}>

const MEDIA_MODEL_PREFIX =
  /^(?:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:+[\] -]{1,78}|(?:gpt-image|dall-e|agnes-image|agnes-video|seedream|doubao|flux|sora|veo|kling|wan|qwen-image|gemini-|grok-|imagen|recraft|ideogram|hailuo|minimax|luma|runway|pika|cogvideo|hunyuan)[a-z0-9._:+[\] -]{0,70})$/i

function extractModelFromDescription(description?: string): string | undefined {
  if (!description) return undefined
  const sep = description.indexOf(' · ')
  if (sep <= 0 || sep > 80) return undefined
  const candidate = description.slice(0, sep).trim()
  return MEDIA_MODEL_PREFIX.test(candidate) ? candidate : undefined
}

/**
 * Inline image & video deliverable card with floating edit and download controls.
 * Images render full-bleed inside a rounded frame with a bottom-left "编辑" pill (opens the
 * rightbar image editor) and a bottom-right circular download button.
 */
export function InlineMediaCard({
  url,
  name,
  description,
  model,
  sha256,
  mime,
  sessionId,
  isVideo,
  busy,
  error,
  zh,
  onDownload,
}: InlineMediaCardProps) {
  const resolvedModel = model?.trim() || extractModelFromDescription(description)
  const openEditor = () => {
    if (!url || isVideo) return
    const detail: InlineMediaOpenDetail = {
      url,
      name,
      sha256,
      mime,
      ...(sessionId ? { sessionId } : {}),
    }
    window.dispatchEvent(new CustomEvent<InlineMediaOpenDetail>('agnes:image-editor-open', { detail }))
  }

  return (
    <section
      className="deliverable-file deliverable-inline-media"
      data-testid="deliverable-file"
      data-placement="inline"
      data-media-kind={isVideo ? 'video' : 'image'}
      data-open={!!url}
    >
      {url ? (
        isVideo ? (
          <div className="deliverable-media-video-card" data-testid="deliverable-video-card">
            {/* biome-ignore lint/a11y/useMediaCaption: AI-generated video clips carry no subtitle track. */}
            <video
              className="deliverable-media-video"
              src={url}
              controls
              playsInline
              preload="metadata"
              aria-label={name}
            />
            <button
              type="button"
              className="deliverable-media-download-btn deliverable-media-video-download"
              data-testid="deliverable-video-download"
              aria-label={zh ? '下载视频' : 'Download video'}
              title={zh ? '下载视频' : 'Download video'}
              disabled={busy}
              onClick={onDownload}
            >
              <Icon name="download" size={16} />
            </button>
          </div>
        ) : (
          <div className="deliverable-media-card" data-testid="deliverable-image-card">
            <button
              type="button"
              className="deliverable-media-img-trigger"
              onClick={openEditor}
              aria-label={`${zh ? '编辑图像' : 'Edit image'}: ${name}`}
            >
              <img className="deliverable-media-img" src={url} alt={description || name} decoding="async" />
            </button>
            <div className="deliverable-media-overlay">
              <button
                type="button"
                className="deliverable-media-edit-btn"
                data-testid="deliverable-image-edit"
                onClick={openEditor}
              >
                {zh ? '编辑' : 'Edit'}
              </button>
              <button
                type="button"
                className="deliverable-media-download-btn"
                data-testid="deliverable-image-download"
                aria-label={zh ? '下载原图' : 'Download'}
                title={zh ? '下载原图' : 'Download'}
                disabled={busy}
                onClick={onDownload}
              >
                <Icon name="download" size={16} />
              </button>
            </div>
          </div>
        )
      ) : (
        !error && (
          <div className="deliverable-media-loading">
            {zh
              ? isVideo
                ? '正在加载视频…'
                : '正在加载图片…'
              : isVideo
                ? 'Loading video…'
                : 'Loading image…'}
          </div>
        )
      )}
      {url && resolvedModel && (
        <div className="deliverable-media-model" data-testid="deliverable-media-model">
          <Icon name={isVideo ? 'play' : 'sparkles'} size={16} />
          <span>
            {zh
              ? isVideo
                ? `生视频模型：${resolvedModel}`
                : `生图模型：${resolvedModel}`
              : isVideo
                ? `Video model: ${resolvedModel}`
                : `Image model: ${resolvedModel}`}
          </span>
        </div>
      )}
      {error && <StatusMessage kind="error">{error}</StatusMessage>}
    </section>
  )
}
