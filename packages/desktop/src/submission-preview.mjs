import { randomBytes } from 'node:crypto'
import { once } from 'node:events'

const text = (s) => typeof s === 'string' && s.trim() && s.length <= 1024 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)

function validFields({ summary, fields: f }, mode) {
  if (!f || typeof summary !== 'string') return false
  if (f.kind === 'edit') {
    return (
      (mode === 'step' || mode === 'app') &&
      /^Computer Use · 本机核对正文 · [a-f0-9]{64}$/.test(summary) &&
      Object.keys(f).length === 7 &&
      text(f.app) &&
      (f.window === null || text(f.window)) &&
      ['user', 'proposal'].includes(f.source) &&
      ['typeText', 'setValue', 'paste'].includes(f.action) &&
      (f.format === 'text' || (f.action === 'paste' && f.format === 'html')) &&
      (f.action !== 'paste' || f.source === 'user') &&
      typeof f.content === 'string' &&
      f.content.trim() &&
      Buffer.byteLength(f.content) <= 4096 &&
      !/[\p{C}\p{Zl}\p{Zp}]/u.test(f.content.replace(/[\n\u200d]/gu, ''))
    )
  }
  return (
    (mode === 'step' || mode === 'sample') &&
    /^Mac · 外发消息 · 仅可在本机核对后提交一次 · [a-f0-9]{64}$/.test(summary) &&
    Object.keys(f).length === 8 &&
    [f.account, f.app, f.recipient, f.content].every(text) &&
    ['person', 'group'].includes(f.kind) &&
    Number.isSafeInteger(f.version) &&
    f.version >= 1 &&
    f.attachments === 0 &&
    ['invoke', 'click', 'performAction'].includes(f.action)
  )
}

// One private copy per verified connection. The UI can only look
// up the exact Core reference. It cannot provide or edit the payload.
export function submissionPreview(session, visible, changed) {
  let entry, timer, click
  const used = new Set()
  function clear() {
    if (!entry) return
    clearTimeout(timer)
    entry = click = undefined
    changed()
  }
  function current(ref) {
    return (
      entry &&
      ref?.session === session &&
      visible(session) &&
      ref.id === entry.id &&
      ref.revision === entry.revision &&
      ref.summary === entry.summary &&
      Date.now() < entry.expires &&
      performance.now() < entry.until
    )
  }
  return {
    clear,
    readable: (ref) => current(ref) && !entry.opened,
    publish(row, mode = 'sample') {
      const f = row.fields
      const ttl = row.expires - Date.now()
      if (
        !visible(session) ||
        Object.keys(row).length !== 5 ||
        !text(row.id) ||
        used.has(row.id) ||
        used.size >= 512 ||
        !Number.isSafeInteger(row.expires) ||
        !(ttl > 0 && ttl <= 30000) ||
        row.revision !== 1 ||
        !validFields(row, mode)
      )
        return false
      clearTimeout(timer)
      used.add(row.id)
      click = undefined
      entry = { ...row, fields: { ...f }, until: performance.now() + ttl }
      timer = setTimeout(clear, ttl)
      changed(entry.id)
      return true
    },
    read(ref) {
      if (!current(ref) || entry.opened) return
      const fields = entry.fields
      entry.fields = undefined
      entry.opened = true
      return { fields, expires: entry.expires }
    },
    witness(ref) {
      if (!current(ref) || !entry.opened || click) return false
      click = performance.now() + 5000
      return true
    },
    confirm(ref, consume) {
      if (!current(ref) || !click || performance.now() >= click) return false
      if (consume) clear()
      return true
    },
    clicked(id, inspect) {
      const ok = !!click && performance.now() < click && current({ session, ...entry, id })
      if (!inspect) clear()
      return !!ok
    },
  }
}

// A random, single-use handle joins the liveness socket to a publication
// on the original authorized channel. The socket alone grants no access.
export function previewWatches() {
  const waiting = new Map()
  return {
    register(socket) {
      if (waiting.size >= 16) throw Error('STALE_REVIEW')
      const key = randomBytes(32).toString('hex')
      waiting.set(key, socket)
      socket.setTimeout(5000)
      socket.once('close', () => waiting.delete(key))
      socket.write(`${key}\n`)
    },
    take(key) {
      const socket = waiting.get(key)
      waiting.delete(key)
      if (!socket || socket.destroyed || socket.readableEnded) throw Error('STALE_REVIEW')
      socket.setTimeout(0)
      return socket
    },
  }
}

// Bound only after native verification of the signed application selection.
// The private socket carries data from Host, never a renderer-supplied draft.
export function releaseReview(request, application, currentView, changed, enabled, client, watches, mode) {
  const { actor, session } = request
  let watch, timer, lookup
  const active = () => !client.destroyed && currentView(session)
  const current = (source) =>
    source && source === watch && !source.destroyed && !source.readableEnded && active()
  function detach() {
    clearTimeout(timer)
    lookup?.abort()
    watch?.destroy()
    watch = lookup = undefined
  }
  const preview = submissionPreview(session, active, (id) => {
    if (id) return changed(id)
    detach()
    changed()
  })
  function retire(source) {
    if (source === watch) preview.clear()
  }
  async function allowed(source) {
    if (!current(source)) return false
    const cancelled = Promise.withResolvers()
    const stop = () => cancelled.resolve(false)
    const deadline = setTimeout(stop, 2000)
    source.once('close', stop)
    try {
      return (await Promise.race([enabled(), cancelled.promise])) === true
    } catch {
      // Status failures revoke this copy without exposing plugin diagnostics.
      return false
    } finally {
      clearTimeout(deadline)
      source.off('close', stop)
    }
  }
  function monitor(source) {
    // Normal disable calls stop() directly. Also retire an already displayed
    // copy if the plugin stops externally while the connection stays open.
    timer = setTimeout(async () => {
      if ((await allowed(source)) && current(source)) monitor(source)
      else retire(source)
    }, 1000)
  }
  async function read(source, ref, visible) {
    const controller = new AbortController()
    lookup = controller
    // Recheck plugin state after the first round trip. Finish each status
    // lookup with a Host challenge: cancellation can beat the socket EOF.
    try {
      for (let round = 0; round < 2; round++) {
        if (!(await allowed(source)) || !current(source)) return retire(source)
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2000)])
        const answer = once(source, 'data', { signal })
        source.write(Buffer.of(1))
        const [reply] = await answer
        if (reply !== '\x01' || !current(source) || !visible()) return retire(source)
      }
      const result = preview.read(ref)
      if (result) {
        monitor(source)
        return { ...result, application }
      }
    } catch {
      // Closed, expired, or unresponsive Host. Never reuse the copy.
    }
    retire(source)
  }
  return {
    session,
    client,
    clear: preview.clear,
    read(ref, visible) {
      if (!watch || lookup || !preview.readable(ref)) return
      return read(watch, ref, visible)
    },
    witness: (ref) => current(watch) && preview.witness(ref),
    async exchange(req) {
      if (
        !text(application.name) ||
        !text(application.bundle) ||
        (application.publisher !== undefined && !text(application.publisher)) ||
        req.principal !== actor ||
        req.session !== session ||
        Object.keys(req).length !== (req.outward ? 4 : 3) ||
        !active() ||
        (await enabled()) !== true ||
        !active()
      )
        throw Error('STALE_REVIEW')
      if (req.outward) {
        const source = watches.take(req.lifetime)
        detach()
        watch = source
        source.once('close', () => retire(source))
        if (!['step', 'app'].includes(mode) || !preview.publish(req.outward, mode)) {
          detach()
          throw Error('STALE_REVIEW')
        }
        return { ready: req.outward.id }
      }
      const ref = req.witness
      if (!ref || typeof ref.consume !== 'boolean' || Object.keys(ref).length !== 4)
        throw Error('STALE_REVIEW')
      return {
        decision: ref.id,
        clicked: !!current(watch) && preview.confirm({ ...ref, session }, ref.consume),
      }
    },
  }
}

export function reviewArgument(paths) {
  if (
    (paths.macRelease === true || paths.windowsRelease === true) &&
    !paths.macDevelopment &&
    !paths.windowsDevelopment
  )
    return '--agh-release-review'
  if (paths.macDevelopment === true && !paths.macRelease) return '--agh-sample-review'
}

export function bindSubmissionReview(
  paths,
  ipcMain,
  access,
  { enabled, transport, local, visible, pending, focused },
) {
  const argument = reviewArgument(paths)
  const release = argument === '--agh-release-review'
  if (argument) {
    ipcMain.handle('agh:control:preview', (event, ref) => {
      const current = () => local(event) && !pending() && visible(ref?.session, release)
      if (current()) return release ? access.reviewPreview(ref, current) : access.samplePreview(ref)
    })
    ipcMain.on(release ? 'agh:control:review-click' : 'agh:control:sample-click', (event, ref) => {
      if (!local(event) || !focused() || pending()) return
      if (release) access.reviewClick(ref)
      else access.sampleClick(ref)
    })
  }
  return access.listen(enabled, transport, argument === '--agh-sample-review', release)
}
