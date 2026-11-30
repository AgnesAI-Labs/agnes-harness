import type {
  MediaCandidate,
  MediaCatalogResult,
  MediaGenerateResult,
  MediaHistoryItem,
  MediaHistoryListResult,
  MediaHistoryReadResult,
  MediaReferenceImage,
} from '@agnes/protocol'
import type { UiExtensionContext } from '@agnes/web-client'
import { Banner, Button, EmptyState, Field, Icon, SettingsSelect } from '@agnes/web-ui'
import { type ChangeEvent, type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HomePageData } from './host.js'
import { HomePageFrame } from './page-frame.js'

const ASPECT_RATIOS = ['', '1:1', '16:9', '9:16', '4:3', '3:4'] as const
const READ_CHUNK_BYTES = 512 * 1024

function decodeBase64Bytes(value: string): Uint8Array {
  const binary = globalThis.atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function loadHistoryBlobUrl(
  call: HomePageData['call'],
  id: string,
  signal: AbortSignal,
): Promise<string> {
  const parts: BlobPart[] = []
  let offset = 0
  let mimeType = 'image/png'
  for (;;) {
    if (signal.aborted) throw new Error('aborted')
    const chunk = await call<MediaHistoryReadResult>('_agnes/v1/media.history.read', {
      id,
      offset,
      length: READ_CHUNK_BYTES,
    })
    mimeType = chunk.mimeType
    if (chunk.data) parts.push(decodeBase64Bytes(chunk.data) as BlobPart)
    if (chunk.eof) break
    offset = chunk.offset + (chunk.data ? Math.floor((chunk.data.length * 3) / 4) : 0)
    if (offset >= chunk.size) break
  }
  return URL.createObjectURL(new Blob(parts, { type: mimeType }))
}

function readFileAsReference(file: File): Promise<MediaReferenceImage | undefined> {
  const mime =
    file.type === 'image/jpeg' || file.type === 'image/webp' || file.type === 'image/png'
      ? file.type
      : undefined
  if (!mime || file.size > 10 * 1024 * 1024) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma > 0 ? { data: result.slice(comma + 1), mimeType: mime } : undefined)
    }
    reader.onerror = () => resolve(undefined)
    reader.readAsDataURL(file)
  })
}

function MediaGalleryCard({
  item,
  call,
  zh,
  onOpen,
  onCopyPrompt,
  onSendToChat,
  onDelete,
}: {
  item: MediaHistoryItem
  call: HomePageData['call']
  zh: boolean
  onOpen(url: string, item: MediaHistoryItem): void
  onCopyPrompt(prompt: string): void
  onSendToChat(item: MediaHistoryItem): void
  onDelete(id: string): void
}) {
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | undefined
    void loadHistoryBlobUrl(call, item.id, controller.signal)
      .then((nextUrl) => {
        if (controller.signal.aborted) {
          URL.revokeObjectURL(nextUrl)
          return
        }
        objectUrl = nextUrl
        setUrl(nextUrl)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [call, item.id])

  const download = () => {
    if (!url) return
    const a = document.createElement('a')
    a.href = url
    const ext = item.mimeType === 'image/jpeg' ? 'jpg' : item.mimeType === 'image/webp' ? 'webp' : 'png'
    a.download = `agh-media-${item.id.slice(0, 8)}.${ext}`
    a.click()
  }

  return (
    <article
      data-testid="media-gallery-card"
      style={{
        border: '1px solid var(--border, #e5e7eb)',
        borderRadius: '12px',
        overflow: 'hidden',
        background: 'var(--surface, transparent)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        role={url ? 'button' : undefined}
        tabIndex={url ? 0 : undefined}
        onClick={() => url && onOpen(url, item)}
        onKeyDown={(e) => {
          if (url && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            onOpen(url, item)
          }
        }}
        style={{
          aspectRatio: '4 / 3',
          background: 'var(--surface-muted, rgba(127,127,127,0.08))',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: url ? 'zoom-in' : 'default',
          overflow: 'hidden',
        }}
      >
        {url ? (
          <img
            src={url}
            alt={item.prompt.slice(0, 80)}
            loading="lazy"
            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          />
        ) : (
          <span style={{ fontSize: '12px', opacity: 0.65 }}>
            {failed ? (zh ? '图片加载失败' : 'Failed to load') : zh ? '加载中…' : 'Loading…'}
          </span>
        )}
      </div>
      <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px', flex: 1 }}>
        <p
          title={item.prompt}
          style={{
            margin: 0,
            fontSize: '13px',
            lineHeight: 1.4,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {item.prompt}
        </p>
        <div style={{ fontSize: '11px', opacity: 0.7, display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {item.modelLabel ?? item.model}
          </span>
          <span>{item.aspectRatio || `${Math.max(1, Math.round(item.size / 1024))} KB`}</span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: 'auto' }}>
          <Button size="small" disabled={!url} onClick={download}>
            {zh ? '下载' : 'Download'}
          </Button>
          <Button size="small" onClick={() => onCopyPrompt(item.prompt)}>
            {zh ? '复制提示词' : 'Copy prompt'}
          </Button>
          <Button size="small" onClick={() => onSendToChat(item)}>
            {zh ? '发到对话' : 'To chat'}
          </Button>
          <Button size="small" onClick={() => onDelete(item.id)}>
            {zh ? '删除' : 'Delete'}
          </Button>
        </div>
      </div>
    </article>
  )
}

export function MediaPage({ context }: { context: UiExtensionContext }) {
  const data = context.data as HomePageData | undefined
  const zh =
    typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')
  const [mode, setMode] = useState<'image' | 'video'>('image')
  const [catalog, setCatalog] = useState<MediaCatalogResult>()
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [prompt, setPrompt] = useState('')
  const [aspectRatio, setAspectRatio] = useState<string>('')
  const [refs, setRefs] = useState<MediaReferenceImage[]>([])
  const [history, setHistory] = useState<MediaHistoryItem[]>([])
  const [loading, setLoading] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [lightbox, setLightbox] = useState<{ url: string; item: MediaHistoryItem }>()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async () => {
    if (!data) return
    setLoading(true)
    try {
      const [cat, list] = await Promise.all([
        data.call<MediaCatalogResult>('_agnes/v1/media.catalog', {}),
        data.call<MediaHistoryListResult>('_agnes/v1/media.history.list', { kind: 'image', limit: 60 }),
      ])
      setCatalog(cat)
      setHistory(list.items)
      setSelectedModel((prev) => {
        const imageCandidates = cat.candidates.filter((c) => c.mediaKind === 'image')
        if (prev && imageCandidates.some((c) => JSON.stringify([c.route, c.model]) === prev)) return prev
        if (cat.image) return JSON.stringify([cat.image.route, cat.image.model])
        if (imageCandidates[0]) return JSON.stringify([imageCandidates[0].route, imageCandidates[0].model])
        return ''
      })
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : zh ? '无法连接媒体服务。' : 'Media service unavailable.')
    } finally {
      setLoading(false)
    }
  }, [data, zh])

  useEffect(() => {
    void refresh()
    const onChanged = () => void refresh()
    window.addEventListener('agnes:model-slots-changed', onChanged)
    return () => window.removeEventListener('agnes:model-slots-changed', onChanged)
  }, [refresh])

  const imageCandidates = useMemo(
    () => (catalog?.candidates ?? []).filter((c) => c.mediaKind === 'image'),
    [catalog],
  )
  const existingCandidates = useMemo(
    () => imageCandidates.filter((c) => c.source !== 'dedicated'),
    [imageCandidates],
  )
  const dedicatedCandidates = useMemo(
    () => imageCandidates.filter((c) => c.source === 'dedicated'),
    [imageCandidates],
  )

  const onSelectFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (!files.length) return
    const loaded: MediaReferenceImage[] = []
    for (const file of files.slice(0, 4 - refs.length)) {
      const parsed = await readFileAsReference(file)
      if (parsed) loaded.push(parsed)
    }
    if (loaded.length) setRefs((prev) => [...prev, ...loaded].slice(0, 4))
  }

  const handleGenerate = async () => {
    if (!data || generating || !prompt.trim()) return
    if (!selectedModel) {
      setError(zh ? '请先选择一个可用的生图模型，或点击右上角配置新模型。' : 'Select or configure an image model first.')
      return
    }
    const [route, model] = JSON.parse(selectedModel) as [string, string]
    setGenerating(true)
    setError('')
    setNotice('')
    try {
      const res = await data.call<MediaGenerateResult>('_agnes/v1/media.generate', {
        kind: 'image',
        prompt: prompt.trim(),
        route,
        model,
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(refs.length ? { referenceImages: refs } : {}),
      })
      if (res.items.length) {
        setHistory((prev) => [...res.items, ...prev])
        setNotice(zh ? `已生成 ${res.items.length} 张图像` : `Generated ${res.items.length} image(s)`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg || (zh ? '生成失败，请检查模型配置与密钥。' : 'Generation failed.'))
    } finally {
      setGenerating(false)
    }
  }

  const onPromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleGenerate()
    }
  }

  const handleDelete = async (id: string) => {
    if (!data) return
    try {
      await data.call('_agnes/v1/media.history.delete', { id })
      setHistory((prev) => prev.filter((item) => item.id !== id))
      if (lightbox?.item.id === id) setLightbox(undefined)
    } catch {
      setError(zh ? '删除失败。' : 'Failed to delete item.')
    }
  }

  const handleCopyPrompt = (text: string) => {
    void navigator.clipboard?.writeText(text)
    setNotice(zh ? '提示词已复制' : 'Prompt copied')
  }

  const handleSendToChat = (item: MediaHistoryItem) => {
    data?.startDraft(
      zh
        ? `请基于这张我刚生成的图片继续创作或修改（模型：${item.model}，原始提示词：${item.prompt}）：`
        : `Continue working on this generated image (model: ${item.model}, prompt: ${item.prompt}): `,
    )
  }

  const openModelSettings = () => data?.openSettings('model')

  const renderModelOption = (c: MediaCandidate) => (
    <option key={`${c.route}:${c.model}`} value={JSON.stringify([c.route, c.model])}>
      {c.accountLabel} · {c.label}
    </option>
  )

  return (
    <HomePageFrame
      id="media"
      title={context.t('home.entry.media')}
      description={
        zh
          ? '直接使用已有账号的多模态模型或自主配置的专用媒体模型进行图像与视频创作。'
          : 'Generate images and videos with your existing multimodal models or dedicated media models.'
      }
      actions={
        <div style={{ display: 'flex', gap: '8px' }}>
          <Button onClick={() => void refresh()} disabled={loading || generating}>
            {zh ? '刷新' : 'Refresh'}
          </Button>
          <Button type="primary" onClick={openModelSettings}>
            <Icon name="plus" /> {zh ? '配置新模型' : 'Configure model'}
          </Button>
        </div>
      }
      tabs={
        <div style={{ display: 'flex', gap: '8px' }} role="tablist">
          <Button
            role="tab"
            aria-selected={mode === 'image'}
            type={mode === 'image' ? 'primary' : 'default'}
            onClick={() => setMode('image')}
          >
            <Icon name="sparkles" /> {zh ? '图像生成' : 'Image generation'}
          </Button>
          <Button
            role="tab"
            aria-selected={mode === 'video'}
            type={mode === 'video' ? 'primary' : 'default'}
            onClick={() => setMode('video')}
          >
            {zh ? '视频生成（二期）' : 'Video generation (Phase 2)'}
          </Button>
        </div>
      }
    >
      {mode === 'video' ? (
        <section style={{ padding: '24px 0' }}>
          <EmptyState
            icon="sparkles"
            title={zh ? '视频生成将在二期开放' : 'Video generation arrives in Phase 2'}
            description={
              zh
                ? '二期将接入 OpenAI /v1/videos 兼容异步协议（支持提交、实时进度、取消与站内播放）。您现在已可以在「设置 → 模型与账号 → 图像与视频生成」中预先配置视频模型槽位。'
                : 'Phase 2 adds OpenAI /v1/videos async submit/poll/cancel and inline playback. You can already pre-configure your video slot in Settings → Models & accounts.'
            }
            actions={
              <Button onClick={openModelSettings}>
                {zh ? '前往模型设置' : 'Open model settings'}
              </Button>
            }
          />
        </section>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {!loading && imageCandidates.length === 0 && (
            <Banner
              tone="info"
              action={
                <Button size="small" onClick={openModelSettings}>
                  {zh ? '立即配置模型' : 'Configure now'}
                </Button>
              }
            >
              {zh
                ? '暂未检测到可用的生图模型。您可以启用已有账号（如 OpenRouter）中的多模态生图模型、在自定义模型上勾选「支持图像生成」，或新增一个专用生图模型。'
                : 'No image-capable model detected yet. Enable an image model on an existing account (e.g. OpenRouter), mark a custom model as image-capable, or add a dedicated image model.'}
            </Banner>
          )}
          {error && <Banner tone="error">{error}</Banner>}
          {notice && <Banner tone="info">{notice}</Banner>}

          <section
            style={{
              border: '1px solid var(--border, #e5e7eb)',
              borderRadius: '14px',
              padding: '16px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 2fr) minmax(140px, 1fr)', gap: '12px' }}>
              <Field label={zh ? '生图模型' : 'Image model'}>
                <SettingsSelect
                  data-testid="media-studio-model"
                  value={selectedModel}
                  disabled={generating || imageCandidates.length === 0}
                  onChange={(event) => setSelectedModel(event.currentTarget.value)}
                >
                  {imageCandidates.length === 0 && (
                    <option value="">{zh ? '请先配置生图模型' : 'No model configured'}</option>
                  )}
                  {existingCandidates.length > 0 && (
                    <optgroup label={zh ? '已配置模型（复用已有账号）' : 'Existing accounts (reused)'}>
                      {existingCandidates.map(renderModelOption)}
                    </optgroup>
                  )}
                  {dedicatedCandidates.length > 0 && (
                    <optgroup label={zh ? '专用媒体模型' : 'Dedicated media models'}>
                      {dedicatedCandidates.map(renderModelOption)}
                    </optgroup>
                  )}
                </SettingsSelect>
              </Field>
              <Field label={zh ? '画幅比例' : 'Aspect ratio'}>
                <SettingsSelect
                  data-testid="media-studio-ratio"
                  value={aspectRatio}
                  disabled={generating}
                  onChange={(event) => setAspectRatio(event.currentTarget.value)}
                >
                  {ASPECT_RATIOS.map((ratio) => (
                    <option key={ratio || 'auto'} value={ratio}>
                      {ratio || (zh ? '自动（模型默认）' : 'Auto (model default)')}
                    </option>
                  ))}
                </SettingsSelect>
              </Field>
            </div>

            <Field
              label={zh ? '提示词 (Prompt)' : 'Prompt'}
              hint={zh ? '支持 Ctrl/Cmd + Enter 快捷生成；上传参考图可进行图生图编辑。' : 'Press Ctrl/Cmd + Enter to generate. Attach reference images for editing.'}
            >
              <textarea
                data-testid="media-studio-prompt"
                rows={4}
                value={prompt}
                disabled={generating}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={onPromptKeyDown}
                placeholder={
                  zh
                    ? '描述你想生成的画面细节、构图、光影和风格…'
                    : 'Describe the subject, composition, lighting, and style…'
                }
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  border: '1px solid var(--border, #d1d5db)',
                  background: 'var(--input-bg, transparent)',
                  color: 'inherit',
                  fontFamily: 'inherit',
                  fontSize: '14px',
                  resize: 'vertical',
                }}
              />
            </Field>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  hidden
                  onChange={(event) => void onSelectFiles(event)}
                />
                <Button
                  size="small"
                  disabled={generating || refs.length >= 4}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {zh ? `添加参考图 (${refs.length}/4)` : `Reference image (${refs.length}/4)`}
                </Button>
                {refs.map((ref, idx) => (
                  <span
                    key={idx}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '2px 8px 2px 3px',
                      borderRadius: '8px',
                      border: '1px solid var(--border, #d1d5db)',
                      fontSize: '12px',
                    }}
                  >
                    <img
                      src={`data:${ref.mimeType};base64,${ref.data}`}
                      alt={`ref-${idx + 1}`}
                      style={{ width: '24px', height: '24px', objectFit: 'cover', borderRadius: '4px' }}
                    />
                    <button
                      type="button"
                      onClick={() => setRefs((prev) => prev.filter((_, i) => i !== idx))}
                      style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'inherit' }}
                      aria-label={zh ? '移除参考图' : 'Remove reference'}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <Button
                type="primary"
                data-testid="media-studio-generate"
                disabled={generating || !prompt.trim() || imageCandidates.length === 0}
                onClick={() => void handleGenerate()}
              >
                <Icon name={generating ? 'loader-circle' : 'sparkles'} />{' '}
                {generating ? (zh ? '正在生成…' : 'Generating…') : zh ? '生成图像' : 'Generate image'}
              </Button>
            </div>
          </section>

          <section style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h2 style={{ margin: 0, fontSize: '16px' }}>
                {zh ? `创作历史 (${history.length})` : `Gallery (${history.length})`}
              </h2>
            </div>
            {history.length === 0 ? (
              <EmptyState
                icon="sparkles"
                title={zh ? '还没有生成记录' : 'No creations yet'}
                description={
                  zh
                    ? '在上方输入提示词生成你的第一张图像，所有独立创作记录都会自动保存在这里。'
                    : 'Enter a prompt above to generate your first image. Your creations will appear here.'
                }
              />
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                  gap: '14px',
                }}
              >
                {history.map((item) => (
                  <MediaGalleryCard
                    key={item.id}
                    item={item}
                    call={data!.call}
                    zh={zh}
                    onOpen={(url, opened) => setLightbox({ url, item: opened })}
                    onCopyPrompt={handleCopyPrompt}
                    onSendToChat={handleSendToChat}
                    onDelete={(id) => void handleDelete(id)}
                  />
                ))}
              </div>
            )}
          </section>

          {lightbox && (
            <div
              role="dialog"
              aria-modal="true"
              onClick={() => setLightbox(undefined)}
              style={{
                position: 'fixed',
                inset: 0,
                zIndex: 1000,
                background: 'rgba(0, 0, 0, 0.8)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '24px',
                gap: '12px',
              }}
            >
              <img
                src={lightbox.url}
                alt={lightbox.item.prompt}
                onClick={(e) => e.stopPropagation()}
                style={{ maxWidth: '92vw', maxHeight: '80vh', borderRadius: '10px', objectFit: 'contain' }}
              />
              <p
                onClick={(e) => e.stopPropagation()}
                style={{ color: '#fff', maxWidth: '720px', textAlign: 'center', fontSize: '13px', margin: 0 }}
              >
                {lightbox.item.prompt}
              </p>
            </div>
          )}
        </div>
      )}
    </HomePageFrame>
  )
}
