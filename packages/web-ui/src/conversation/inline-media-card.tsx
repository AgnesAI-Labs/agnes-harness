import { StatusMessage } from '../feedback.js'
import { Icon } from '../ui/icon.js'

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
  sha256: string
  mime: string
  sessionId?: string
  isVideo: boolean
  busy: boolean
  error?: string
  zh: boolean
  onDownload(): void
}>

/**
 * Inline image & video deliverable card with floating edit and download controls.
 * Images render full-bleed inside a rounded frame with a bottom-left "编辑" pill (opens the
 * rightbar image editor) and a bottom-right circular download button.
 */
export function InlineMediaCard({
  url,
  name,
  description,
  sha256,
  mime,
  sessionId,
  isVideo,
  busy,
  error,
  zh,
  onDownload,
}: InlineMediaCardProps) {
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
            {zh ? (isVideo ? '正在加载视频…' : '正在加载图片…') : isVideo ? 'Loading video…' : 'Loading image…'}
          </div>
        )
      )}
      {error && <StatusMessage kind="error">{error}</StatusMessage>}
    </section>
  )
}
