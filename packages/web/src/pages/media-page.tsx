import type {
  MediaCandidate,
  MediaCatalogResult,
  MediaGenerateResult,
  MediaHistoryItem,
  MediaHistoryListResult,
  MediaHistoryReadResult,
  MediaJobCancelResult,
  MediaJobListResult,
  MediaJobSnapshot,
  MediaKind,
  MediaReferenceImage,
} from '@agnes/protocol'
import type { UiExtensionContext } from '@agnes/web-client'
import { Banner, Button, EmptyState, Field, Icon, SettingsSelect } from '@agnes/web-ui'
import { type ChangeEvent, type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HomePageData } from './host.js'
import { HomePageFrame } from './page-frame.js'

const ASPECT_RATIOS = ['', '1:1', '16:9', '9:16', '4:3', '3:4'] as const
const VIDEO_DURATIONS = [4, 8, 12] as const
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
    const decoded = chunk.data ? decodeBase64Bytes(chunk.data) : undefined
    if (decoded) parts.push(decoded as BlobPart)
    if (chunk.eof) break
    const step = decoded?.byteLength ?? 0
    if (step === 0) break
    offset = chunk.offset + step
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

function extForMediaMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'video/mp4':
      return 'mp4'
    case 'video/webm':
      return 'webm'
    default:
      return 'png'
  }
}

function jobStatusLabel(status: MediaJobSnapshot['status'], zh: boolean): string {
  switch (status) {
    case 'submitted':
      return zh ? '排队中' : 'Queued'
    case 'running':
      return zh ? '生成中' : 'Generating'
    case 'succeeded':
      return zh ? '已完成' : 'Completed'
    case 'cancelled':
      return zh ? '已取消' : 'Cancelled'
    case 'expired':
      return zh ? '已超时' : 'Timed out'
    default:
      return zh ? '失败' : 'Failed'
  }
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
  const isVideo = item.kind === 'video'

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
    a.download = `agh-media-${item.id.slice(0, 8)}.${extForMediaMime(item.mimeType)}`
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
        role={!isVideo && url ? 'button' : undefined}
        tabIndex={!isVideo && url ? 0 : undefined}
        onClick={() => !isVideo && url && onOpen(url, item)}
        onKeyDown={(e) => {
          if (!isVideo && url && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            onOpen(url, item)
          }
        }}
        style={{
          aspectRatio: isVideo ? '16 / 9' : '4 / 3',
          background: 'var(--surface-muted, rgba(127,127,127,0.08))',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: !isVideo && url ? 'zoom-in' : 'default',
          overflow: 'hidden',
        }}
      >
        {url ? (
          isVideo ? (
            <video
              src={url}
              controls
              playsInline
              preload="metadata"
              style={{ width: '100%', height: '100%', objectFit: 'contain', background: '#000', display: 'block' }}
            />
          ) : (
            <img
              src={url}
              alt={item.prompt.slice(0, 80)}
              loading="lazy"
              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
            />
          )
        ) : (
          <span style={{ fontSize: '12px', opacity: 0.65 }}>
            {failed
              ? zh
                ? isVideo
                  ? '视频加载失败'
                  : '图片加载失败'
                : 'Failed to load'
              : zh
                ? '加载中…'
                : 'Loading…'}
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
          <span>
            {[
              item.durationSec ? `${item.durationSec}s` : undefined,
              item.aspectRatio,
              `${Math.max(1, Math.round(item.size / 1024))} KB`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: 'auto' }}>
          {isVideo && url && (
            <Button size="small" onClick={() => onOpen(url, item)}>
              {zh ? '全屏播放' : 'Expand'}
            </Button>
          )}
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
  const [mode, setMode] = useState<MediaKind>('image')
  const [catalog, setCatalog] = useState<MediaCatalogResult>()
  const [selectedByMode, setSelectedByMode] = useState<Record<MediaKind, string>>({ image: '', video: '' })
  const [prompt, setPrompt] = useState('')
  const [aspectRatio, setAspectRatio] = useState<string>('')
  const [durationSec, setDurationSec] = useState<number>(4)
  const [refs, setRefs] = useState<MediaReferenceImage[]>([])
  const [history, setHistory] = useState<MediaHistoryItem[]>([])
  const [jobs, setJobs] = useState<MediaJobSnapshot[]>([])
  const [loading, setLoading] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [lightbox, setLightbox] = useState<{ url: string; item: MediaHistoryItem }>()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const completedJobIdsRef = useRef<Set<string>>(new Set())

  const refresh = useCallback(async () => {
    if (!data) return
    setLoading(true)
    try {
      const [cat, list, jobRes] = await Promise.all([
        data.call<MediaCatalogResult>('_agnes/v1/media.catalog', {}),
        data.call<MediaHistoryListResult>('_agnes/v1/media.history.list', { kind: mode, limit: 60 }),
        data.call<MediaJobListResult>('_agnes/v1/media.job.list', {}),
      ])
      setCatalog(cat)
      setHistory(list.items)
      setJobs(jobRes.jobs)
      for (const j of jobRes.jobs) {
        if (j.status === 'succeeded') completedJobIdsRef.current.add(j.jobId)
      }
      setSelectedByMode((prev) => {
        const pick = (kind: MediaKind) => {
          const candidates = cat.candidates.filter((c) => c.mediaKind === kind)
          const cur = prev[kind]
          if (cur && candidates.some((c) => JSON.stringify([c.route, c.model]) === cur)) return cur
          const slot = kind === 'image' ? cat.image : cat.video
          if (slot) return JSON.stringify([slot.route, slot.model])
          if (candidates[0]) return JSON.stringify([candidates[0].route, candidates[0].model])
          return ''
        }
        return { image: pick('image'), video: pick('video') }
      })
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : zh ? '无法连接媒体服务。' : 'Media service unavailable.')
    } finally {
      setLoading(false)
    }
  }, [data, mode, zh])

  useEffect(() => {
    void refresh()
    const onChanged = () => void refresh()
    window.addEventListener('agnes:model-slots-changed', onChanged)
    return () => window.removeEventListener('agnes:model-slots-changed', onChanged)
  }, [refresh])

  const hasActiveJobs = useMemo(
    () => jobs.some((j) => j.status === 'submitted' || j.status === 'running'),
    [jobs],
  )

  useEffect(() => {
    if (!data || !hasActiveJobs) return
    const timer = window.setInterval(() => {
      void data
        .call<MediaJobListResult>('_agnes/v1/media.job.list', {})
        .then((res) => {
          setJobs(res.jobs)
          const newlyCompleted: MediaHistoryItem[] = []
          for (const j of res.jobs) {
            if (j.status === 'succeeded' && j.item && !completedJobIdsRef.current.has(j.jobId)) {
              completedJobIdsRef.current.add(j.jobId)
              newlyCompleted.push(j.item)
            }
          }
          if (newlyCompleted.length > 0) {
            setHistory((prev) => {
              const existingIds = new Set(prev.map((x) => x.id))
              const toAdd = newlyCompleted.filter((x) => x.kind === mode && !existingIds.has(x.id))
              return toAdd.length ? [...toAdd, ...prev] : prev
            })
            setNotice(zh ? '视频生成完成，已保存至作品库。' : 'Video generation completed and saved to gallery.')
          }
        })
        .catch(() => undefined)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [data, hasActiveJobs, mode, zh])

  const activeCandidates = useMemo(
    () => (catalog?.candidates ?? []).filter((c) => c.mediaKind === mode),
    [catalog, mode],
  )
  const existingCandidates = useMemo(
    () => activeCandidates.filter((c) => c.source !== 'dedicated'),
    [activeCandidates],
  )
  const dedicatedCandidates = useMemo(
    () => activeCandidates.filter((c) => c.source === 'dedicated'),
    [activeCandidates],
  )
  const selectedModel = selectedByMode[mode]
  const maxRefs = mode === 'video' ? 1 : 4

  const onSelectFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (!files.length) return
    const loaded: MediaReferenceImage[] = []
    for (const file of files.slice(0, maxRefs - refs.length)) {
      const parsed = await readFileAsReference(file)
      if (parsed) loaded.push(parsed)
    }
    if (loaded.length) setRefs((prev) => [...prev, ...loaded].slice(0, maxRefs))
  }

  const handleGenerate = async () => {
    if (!data || generating || !prompt.trim()) return
    if (!selectedModel) {
      setError(
        zh
          ? `请先选择一个可用的${mode === 'video' ? '生视频' : '生图'}模型，或点击右上角配置新模型。`
          : `Select or configure a ${mode} model first.`,
      )
      return
    }
    const [route, model] = JSON.parse(selectedModel) as [string, string]
    setGenerating(true)
    setError('')
    setNotice('')
    try {
      const res = await data.call<MediaGenerateResult>('_agnes/v1/media.generate', {
        kind: mode,
        prompt: prompt.trim(),
        route,
        model,
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(mode === 'video' ? { durationSec } : {}),
        ...(refs.length ? { referenceImages: refs.slice(0, maxRefs) } : {}),
      })
      if (res.job) {
        setJobs((prev) => [res.job!, ...prev.filter((j) => j.jobId !== res.job!.jobId)])
        setNotice(zh ? '视频任务已提交，正在后台生成中…' : 'Video generation job submitted…')
      } else if (res.items.length) {
        setHistory((prev) => [...res.items, ...prev])
        setNotice(zh ? `已生成 ${res.items.length} 张图像` : `Generated ${res.items.length} image(s)`)
      }
    } catch (err) {
      const data = err && typeof err === 'object' && 'data' in err ? (err as { data?: unknown }).data : undefined
      const detail =
        data && typeof data === 'object'
          ? typeof (data as { message?: unknown }).message === 'string' &&
            (data as { message: string }).message.trim()
            ? (data as { message: string }).message.trim()
            : typeof (data as { publicReason?: unknown }).publicReason === 'string' &&
                (data as { publicReason: string }).publicReason.trim()
              ? (data as { publicReason: string }).publicReason.trim()
              : ''
          : ''
      const msg = detail || (err instanceof Error ? err.message : String(err))
      setError(msg || (zh ? '生成失败，请检查模型配置与密钥。' : 'Generation failed.'))
    } finally {
      setGenerating(false)
    }
  }

  const handleCancelJob = async (jobId: string) => {
    if (!data) return
    try {
      const res = await data.call<MediaJobCancelResult>('_agnes/v1/media.job.cancel', { jobId })
      setJobs((prev) => prev.map((j) => (j.jobId === jobId ? res.job : j)))
      setNotice(zh ? '已取消视频任务。' : 'Video job cancelled.')
    } catch {
      setError(zh ? '取消任务失败。' : 'Failed to cancel video job.')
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
    const noun = item.kind === 'video' ? (zh ? '这段视频' : 'video') : zh ? '这张图片' : 'image'
    data?.startDraft(
      zh
        ? `请基于我刚生成的${noun}继续创作或优化（模型：${item.model}，原始提示词：${item.prompt}）：`
        : `Continue working on this generated ${noun} (model: ${item.model}, prompt: ${item.prompt}): `,
    )
  }

  const openModelSettings = () => data?.openSettings('model')

  const renderModelOption = (c: MediaCandidate) => (
    <option key={`${c.route}:${c.model}`} value={JSON.stringify([c.route, c.model])}>
      {c.accountLabel} · {c.label}
    </option>
  )

  const modeJobs = useMemo(() => jobs.filter((j) => j.kind === mode).slice(0, 8), [jobs, mode])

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
            onClick={() => {
              setMode('image')
              setError('')
            }}
          >
            <Icon name="sparkles" /> {zh ? '图像生成' : 'Image generation'}
          </Button>
          <Button
            role="tab"
            aria-selected={mode === 'video'}
            type={mode === 'video' ? 'primary' : 'default'}
            onClick={() => {
              setMode('video')
              setRefs((prev) => prev.slice(0, 1))
              setError('')
            }}
          >
            <Icon name="sparkles" /> {zh ? '视频生成' : 'Video generation'}
          </Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
        {!loading && activeCandidates.length === 0 && (
          <Banner
            tone="info"
            action={
              <Button size="small" onClick={openModelSettings}>
                {zh ? '立即配置模型' : 'Configure now'}
              </Button>
            }
          >
            {mode === 'video'
              ? zh
                ? '暂未检测到可用的生视频模型。您可以启用已有 OpenAI 账号中的 Sora 模型、在自定义模型上勾选「支持视频生成」，或新增一个 OpenAI Videos (/v1/videos) 兼容端点。'
                : 'No video-capable model detected yet. Enable a Sora model on an existing account, mark a custom model as video-capable, or add an OpenAI Videos (/v1/videos) endpoint.'
              : zh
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
          <div
            style={{
              display: 'grid',
              gridTemplateColumns:
                mode === 'video'
                  ? 'minmax(220px, 2fr) minmax(130px, 1fr) minmax(110px, 1fr)'
                  : 'minmax(240px, 2fr) minmax(140px, 1fr)',
              gap: '12px',
            }}
          >
            <Field label={mode === 'video' ? (zh ? '生视频模型' : 'Video model') : zh ? '生图模型' : 'Image model'}>
              <SettingsSelect
                data-testid="media-studio-model"
                value={selectedModel}
                disabled={generating || activeCandidates.length === 0}
                onChange={(event) => {
                  const next = event.currentTarget.value
                  setSelectedByMode((prev) => ({ ...prev, [mode]: next }))
                }}
              >
                {activeCandidates.length === 0 && (
                  <option value="">
                    {mode === 'video'
                      ? zh
                        ? '请先配置生视频模型'
                        : 'No video model configured'
                      : zh
                        ? '请先配置生图模型'
                        : 'No image model configured'}
                  </option>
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
            {mode === 'video' && (
              <Field label={zh ? '视频时长' : 'Duration'}>
                <SettingsSelect
                  data-testid="media-studio-duration"
                  value={String(durationSec)}
                  disabled={generating}
                  onChange={(event) => setDurationSec(Number(event.currentTarget.value))}
                >
                  {VIDEO_DURATIONS.map((sec) => (
                    <option key={sec} value={String(sec)}>
                      {zh ? `${sec} 秒` : `${sec}s`}
                    </option>
                  ))}
                </SettingsSelect>
              </Field>
            )}
          </div>

          <Field
            label={zh ? '提示词 (Prompt)' : 'Prompt'}
            hint={
              mode === 'video'
                ? zh
                  ? '支持 Ctrl/Cmd + Enter 快捷提交；可选上传 1 张首帧参考图，提交后可在下方查看进度或随时取消。'
                  : 'Press Ctrl/Cmd + Enter to submit. Optionally attach 1 reference image; track progress or cancel below.'
                : zh
                  ? '支持 Ctrl/Cmd + Enter 快捷生成；上传参考图可进行图生图编辑。'
                  : 'Press Ctrl/Cmd + Enter to generate. Attach reference images for editing.'
            }
          >
            <textarea
              data-testid="media-studio-prompt"
              rows={4}
              value={prompt}
              disabled={generating}
              onChange={(event) => setPrompt(event.currentTarget.value)}
              onKeyDown={onPromptKeyDown}
              placeholder={
                mode === 'video'
                  ? zh
                    ? '描述视频画面主体、运镜方式、动作节奏与光影氛围…'
                    : 'Describe the scene, motion, camera movement, and atmosphere…'
                  : zh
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

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple={mode === 'image'}
                hidden
                onChange={(event) => void onSelectFiles(event)}
              />
              <Button
                size="small"
                disabled={generating || refs.length >= maxRefs}
                onClick={() => fileInputRef.current?.click()}
              >
                {zh
                  ? `${mode === 'video' ? '首帧参考图' : '添加参考图'} (${refs.length}/${maxRefs})`
                  : `${mode === 'video' ? 'Reference frame' : 'Reference image'} (${refs.length}/${maxRefs})`}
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
              disabled={generating || !prompt.trim() || activeCandidates.length === 0}
              onClick={() => void handleGenerate()}
            >
              <Icon name={generating ? 'loader-circle' : 'sparkles'} />{' '}
              {generating
                ? zh
                  ? mode === 'video'
                    ? '正在提交…'
                    : '正在生成…'
                  : mode === 'video'
                    ? 'Submitting…'
                    : 'Generating…'
                : mode === 'video'
                  ? zh
                    ? '生成视频'
                    : 'Generate video'
                  : zh
                    ? '生成图像'
                    : 'Generate image'}
            </Button>
          </div>
        </section>

        {mode === 'video' && modeJobs.length > 0 && (
          <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <h2 style={{ margin: 0, fontSize: '15px' }}>
              {zh ? `视频任务队列 (${modeJobs.length})` : `Video jobs (${modeJobs.length})`}
            </h2>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {modeJobs.map((job) => {
                const active = job.status === 'submitted' || job.status === 'running'
                const pct = Math.max(0, Math.min(100, Math.round(job.progress ?? (active ? 10 : 100))))
                return (
                  <div
                    key={job.jobId}
                    data-testid="media-video-job-row"
                    style={{
                      border: '1px solid var(--border, #e5e7eb)',
                      borderRadius: '10px',
                      padding: '10px 12px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '10px',
                      }}
                    >
                      <span
                        style={{
                          fontSize: '13px',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={job.prompt}
                      >
                        <strong>[{jobStatusLabel(job.status, zh)}]</strong> {job.prompt}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                        <span style={{ fontSize: '12px', opacity: 0.75 }}>
                          {job.modelLabel ?? job.model}
                          {active && job.progress !== undefined ? ` · ${pct}%` : ''}
                        </span>
                        {active && (
                          <Button size="small" onClick={() => void handleCancelJob(job.jobId)}>
                            {zh ? '取消' : 'Cancel'}
                          </Button>
                        )}
                      </div>
                    </div>
                    {active && (
                      <div
                        style={{
                          height: '4px',
                          borderRadius: '999px',
                          background: 'var(--surface-muted, rgba(127,127,127,0.18))',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${pct}%`,
                            height: '100%',
                            background: 'var(--accent, #2563eb)',
                            transition: 'width 200ms ease',
                          }}
                        />
                      </div>
                    )}
                    {job.error && (
                      <span style={{ fontSize: '12px', color: 'var(--danger, #dc2626)' }}>{job.error}</span>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        )}

        <section style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0, fontSize: '16px' }}>
              {mode === 'video'
                ? zh
                  ? `视频作品库 (${history.length})`
                  : `Video gallery (${history.length})`
                : zh
                  ? `创作历史 (${history.length})`
                  : `Gallery (${history.length})`}
            </h2>
          </div>
          {history.length === 0 ? (
            <EmptyState
              icon={<Icon name="sparkles" size={48} />}
              title={zh ? '还没有生成记录' : 'No creations yet'}
              description={
                mode === 'video'
                  ? zh
                    ? '在上方输入提示词提交你的第一个视频任务，生成完成后会自动保存在这里并支持站内播放。'
                    : 'Enter a prompt above to submit your first video job. Completed videos will appear here for playback.'
                  : zh
                    ? '在上方输入提示词生成你的第一张图像，所有独立创作记录都会自动保存在这里。'
                    : 'Enter a prompt above to generate your first image. Your creations will appear here.'
              }
            />
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns:
                  mode === 'video'
                    ? 'repeat(auto-fill, minmax(300px, 1fr))'
                    : 'repeat(auto-fill, minmax(240px, 1fr))',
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
              background: 'rgba(0, 0, 0, 0.85)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '24px',
              gap: '12px',
            }}
          >
            {lightbox.item.kind === 'video' ? (
              <video
                src={lightbox.url}
                controls
                autoPlay
                playsInline
                onClick={(e) => e.stopPropagation()}
                style={{ maxWidth: '92vw', maxHeight: '80vh', borderRadius: '10px', background: '#000' }}
              />
            ) : (
              <img
                src={lightbox.url}
                alt={lightbox.item.prompt}
                onClick={(e) => e.stopPropagation()}
                style={{ maxWidth: '92vw', maxHeight: '80vh', borderRadius: '10px', objectFit: 'contain' }}
              />
            )}
            <p
              onClick={(e) => e.stopPropagation()}
              style={{ color: '#fff', maxWidth: '720px', textAlign: 'center', fontSize: '13px', margin: 0 }}
            >
              {lightbox.item.prompt}
            </p>
          </div>
        )}
      </div>
    </HomePageFrame>
  )
}
