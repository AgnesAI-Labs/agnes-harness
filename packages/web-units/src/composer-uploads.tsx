import type { UploadedAttachment } from '@agnes/protocol'
import { Button } from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { attachmentErrorMessage } from './composer-errors.js'
import {
  CANCEL_TIMEOUT_MS,
  cancelFileUpload,
  FileUploadFailure,
  fileUploadLimits,
  type UploadProgress,
  uploadFile,
} from './file-upload.js'
import type { Translate } from './locales/index.js'

type Entry = UploadProgress & {
  id: string
  file: File
  purpose: 'image' | 'file'
  controller: AbortController
  sessionId?: string
  state: 'waiting' | 'uploading' | 'verifying' | 'failed' | 'cancelled' | 'ready'
  error?: string
  preparing?: boolean
  cancelling: boolean
}
export function useComposerUploads(
  prepare: (() => Promise<string>) | undefined,
  /** `previewUrl` is a local object URL for image uploads; the caller revokes it when it lets go. */
  ready: (attachment: UploadedAttachment, id: string, size: number, previewUrl?: string) => void,
  changed: (() => void) | undefined,
  t: Translate,
) {
  const [entries, setEntries] = useState<Entry[]>([])
  const current = useRef<Entry[]>([])
  const tail = useRef<Promise<void>>(Promise.resolve())
  const alive = useRef(true)
  const cancelling = useRef(new WeakMap<Entry, Promise<void>>())
  const publish = () => {
    if (!alive.current) return
    setEntries([...current.current])
    changed?.()
  }
  const cancel = (entry: Entry): Promise<void> => {
    // The abort handler in `run` and the button may both ask to cancel one transfer; share the
    // request so a single abort never sends two cleanup calls.
    const running = cancelling.current.get(entry)
    if (running) return running
    entry.controller.abort()
    entry.cancelling = true
    publish()
    const task = (async () => {
      try {
        if (entry.sessionId)
          await cancelFileUpload(
            entry.sessionId,
            entry.id,
            'original',
            AbortSignal.timeout(CANCEL_TIMEOUT_MS),
          )
        entry.state = 'cancelled'
        delete entry.error
      } catch (error) {
        // A published upload cannot be removed again. The server has nothing left to clean up, so
        // this is a normal ending, not an unconfirmed cleanup the user has to retry.
        if (
          error instanceof FileUploadFailure &&
          (error.code === 'ATTACHMENT_DATA' || error.code === 'UPLOAD_ALREADY_PUBLISHED')
        ) {
          entry.state = 'cancelled'
          delete entry.error
        } else {
          entry.state = 'failed'
          entry.error = t('composer.upload.cleanupFailed')
        }
      } finally {
        entry.cancelling = false
        cancelling.current.delete(entry)
        publish()
      }
    })()
    cancelling.current.set(entry, task)
    return task
  }
  const run = (entry: Entry, preparation?: Promise<string>) => {
    tail.current = tail.current
      .catch(() => undefined)
      .then(async () => {
        if (entry.controller.signal.aborted || !alive.current) return
        try {
          if (!prepare) throw new FileUploadFailure('UPLOAD_UNAVAILABLE')
          if (!entry.sessionId) {
            entry.preparing = true
            try {
              entry.sessionId = await (preparation ?? prepare())
            } finally {
              entry.preparing = false
            }
          }
          entry.controller.signal.throwIfAborted()
          const limits = await fileUploadLimits(entry.sessionId, entry.controller.signal, 'original')
          const attachment = await uploadFile(
            entry.file,
            entry.sessionId,
            entry.id,
            limits,
            entry.controller.signal,
            (progress) => {
              Object.assign(entry, progress, { state: progress.phase })
              publish()
            },
            'original',
            entry.purpose,
          )
          entry.state = 'ready'
          if (alive.current && !entry.controller.signal.aborted) {
            // The uploaded file is a resource link, so its local bytes are the only way to show a
            // thumbnail. Only ready uploads get a URL, and attachments.ts owns revoking it.
            const previewUrl = attachment.attachment?.image ? URL.createObjectURL(entry.file) : undefined
            ready(attachment, entry.id, entry.total, previewUrl)
          }
        } catch (error) {
          if (entry.controller.signal.aborted) {
            await cancel(entry)
          } else {
            entry.state = 'failed'
            entry.error =
              attachmentErrorMessage(error, t) ??
              (error instanceof FileUploadFailure
                ? t(
                    error.code === 'UPLOAD_SIZE_LIMIT'
                      ? 'composer.upload.sizeLimit'
                      : error.code === 'UPLOAD_TYPE_LIMIT'
                        ? 'composer.upload.typeLimit'
                        : 'composer.upload.failed',
                    error.detail,
                  )
                : t('composer.upload.failed'))
          }
        }
        publish()
      })
  }
  const cancelRef = useRef(cancel)
  cancelRef.current = cancel
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      for (const entry of current.current) {
        if (entry.state !== 'cancelled' && entry.state !== 'ready') void cancelRef.current(entry)
      }
    }
  }, [])
  return {
    available: !!prepare,
    pending: () =>
      current.current.some((entry) => ['waiting', 'uploading', 'verifying'].includes(entry.state)),
    countVisual: (visual: (file: File) => boolean) =>
      current.current.filter(
        (entry) => entry.state !== 'cancelled' && entry.state !== 'ready' && visual(entry.file),
      ).length,
    count: () =>
      current.current.filter((entry) => entry.state !== 'cancelled' && entry.state !== 'ready').length,
    add(files: readonly File[], visual: (file: File) => boolean) {
      if (files.length === 0) return
      const batch: Entry[] = []
      const preparation = Promise.resolve()
        .then(() => {
          if (!prepare) throw new FileUploadFailure('UPLOAD_UNAVAILABLE')
          return prepare()
        })
        .then((sessionId) => {
          for (const entry of batch) {
            entry.sessionId = sessionId
            entry.preparing = false
          }
          publish()
          return sessionId
        })
      void preparation.catch(() => {
        for (const entry of batch) entry.preparing = false
      })
      for (const file of files) {
        const entry: Entry = {
          id: crypto.randomUUID(),
          file,
          purpose: visual(file) ? 'image' : 'file',
          loaded: 0,
          total: file.size,
          phase: 'uploading',
          state: 'waiting',
          controller: new AbortController(),
          preparing: true,
          cancelling: false,
        }
        current.current.push(entry)
        batch.push(entry)
        run(entry, preparation)
      }
      publish()
    },
    clear() {
      // Opening the session requested by this upload clears the ordinary composer attachments.
      // The preparation callback checks selection ownership before returning its session identity.
      if (current.current.length === 0) return
      for (const entry of current.current) if (entry.state !== 'ready' && !entry.preparing) void cancel(entry)
      current.current = current.current.filter((entry) => entry.preparing && !entry.controller.signal.aborted)
      publish()
    },
    remove(id: string) {
      const entry = current.current.find((entry) => entry.id === id)
      if (!entry) return
      // Dropping a chip is a local UI decision and never waits for the server. A ready upload is
      // already published, so removing it only drops the draft reference.
      current.current = current.current.filter((item) => item !== entry)
      publish()
      if (entry.state !== 'ready') void cancel(entry).catch(() => undefined)
    },
    chips: entries
      .filter((entry) => entry.state !== 'ready')
      .map((entry) => {
        const percent = entry.total === 0 ? 100 : Math.floor((entry.loaded * 100) / entry.total)
        const active = ['waiting', 'uploading', 'verifying'].includes(entry.state)
        return (
          <figure
            className="composer-file-preview composer-upload"
            key={entry.id}
            data-testid="attachment-upload"
            data-state={entry.state}
          >
            <span title={entry.file.name}>{entry.file.name}</span>
            <small role="status" aria-live="polite" data-testid="attachment-upload-status">
              {entry.error ?? t(`composer.upload.${entry.state}`)}
              {active
                ? ` · ${entry.loaded.toLocaleString()} / ${entry.total.toLocaleString()} B · ${percent}%`
                : ''}
            </small>
            {active && (
              <progress
                max={entry.total || 1}
                value={entry.loaded}
                aria-label={t('composer.upload.progress', { name: entry.file.name })}
                data-testid="attachment-upload-progress"
              />
            )}
            {active && (
              <Button
                htmlType="button"
                data-testid="attachment-upload-cancel"
                aria-label={t('composer.upload.cancelName', { name: entry.file.name })}
                disabled={entry.cancelling}
                onClick={() => {
                  void cancel(entry)
                }}
              >
                {t('composer.upload.cancel')}
              </Button>
            )}
            {entry.state === 'failed' && (
              <Button
                htmlType="button"
                data-testid="attachment-upload-retry"
                onClick={() => {
                  // A cancelled transfer leaves its controller aborted, and `run` refuses to start on
                  // an aborted signal: the retry needs a live controller to actually upload again.
                  if (entry.controller.signal.aborted) entry.controller = new AbortController()
                  entry.state = 'waiting'
                  delete entry.error
                  publish()
                  run(entry)
                }}
              >
                {t('composer.upload.retry')}
              </Button>
            )}
            {!active && (
              <Button
                htmlType="button"
                data-testid="attachment-upload-dismiss"
                aria-label={t('composer.upload.dismiss')}
                onClick={() => {
                  // Remove the chip first. The server-side row self-expires when unpublished, so an
                  // unconfirmed cleanup must never trap the user; the cancel request is best effort.
                  current.current = current.current.filter((item) => item !== entry)
                  publish()
                  void cancel(entry).catch(() => undefined)
                }}
              >
                ×
              </Button>
            )}
          </figure>
        )
      }),
  }
}
