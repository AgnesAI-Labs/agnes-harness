import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { computerGrants, save } from './computer-grants.mjs'
import { previewWatches, releaseReview, submissionPreview } from './submission-preview.mjs'

function check(ok) {
  if (!ok) throw Error('Invalid desktop authorization')
}
const hash = (data) => createHash('sha256').update(data).digest('hex')
const ownerEndpoints = new Set(['macos-unix', 'windows-pipe'])
const isOwnerEndpoint = (endpoint) => ownerEndpoints.has(endpoint?.kind)

// Decisions stay in the local owner profile. App names are display only.
// The daemon and the web page never get the key that signs a helper challenge.
export function computerAccess(home, settings, ask, visible, changed = () => {}, showHandoff) {
  const grants = computerGrants(home)
  // A running Desktop can endorse a selection only while its socket is live.
  const { privateKey, publicKey: verificationKey } = generateKeyPairSync('ed25519')
  const publicKey = verificationKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
  let generation = 0
  // Settings can revoke a grant without receiving the private receipt.
  const revokeRef = (id) => hash('history-revoke|' + id)
  const views = new Map()
  const receipts = join(home, 'desktop-history.json')
  function historyEpoch(owner) {
    check(typeof owner === 'string' && /^[a-f0-9]{64}$/.test(owner))
    const path = join(home, 'desktop-history-' + owner + '.epoch')
    if (!existsSync(path)) return
    const file = lstatSync(path)
    const privateInfo =
      typeof process.getuid === 'function' ? file.uid === process.getuid() && !(file.mode & 0o7077) : true
    check(file.isFile() && file.size === 32 && file.nlink === 1 && privateInfo)
    return readFileSync(path).toString('hex')
  }
  function activeReceipts() {
    if (!existsSync(receipts)) return []
    const rows = JSON.parse(readFileSync(receipts, 'utf8'))
    check(Array.isArray(rows) && rows.length <= 128)
    return rows.filter((r) => r.until > Date.now() && r.epoch && r.epoch === historyEpoch(r.owner))
  }
  function updateReceipts(rows) {
    save(receipts, JSON.stringify(rows))
  }
  const cancelled = new Set()
  const connections = new Set()
  // Main-process navigation events retire a view even if the URL switches
  // back between two Host requests. Ordinary application grants are separate.
  const handoffViews = new Map()
  // The release viewer never shares a connection or a preview with a sample.
  let sample, review
  function stop() {
    generation++
    views.clear()
    handoffViews.clear()
    prepared.clear()
    review?.clear()
    review = undefined
    sample?.preview.clear()
    sample = undefined
    grants.stop()
    cancelled.clear()
    for (const client of connections) client.destroy()
  }
  function disable() {
    stop()
    if (existsSync(receipts)) updateReceipts([])
  }
  const prepared = new Map()
  const receiptFields = new Set([
    'token',
    'receipt',
    'decisionId',
    'actor',
    'session',
    'lane',
    'profile',
    'historyOwner',
    'toolUseId',
    'approvalDecisionId',
    'approvalRevision',
  ])
  async function preflight(request, signal, onWaiting) {
    return select(request, signal, true, onWaiting)
  }
  async function authorize(request, signal) {
    return select(request, signal, false)
  }
  async function select(request, signal, preparing, onWaiting) {
    const { session, actor, query, offer, decisionId } = request
    check(
      typeof session === 'string' &&
        session &&
        typeof actor === 'string' &&
        typeof query === 'string' &&
        typeof offer === 'string' &&
        visible(session),
    )
    signal.throwIfAborted()
    const { protocol, challenge, candidate, apps, resume, newInstance: supportsInstance } = JSON.parse(offer)
    if (protocol !== 4) return { error: 'DESKTOP_UPDATE_REQUIRED' }
    check(
      typeof candidate === 'string' &&
        candidate.length > 0 &&
        candidate.length <= 512 &&
        (resume === undefined || resume === true) &&
        Array.isArray(apps),
    )
    if (apps.length !== 1) return { error: 'AMBIGUOUS_APP' }
    if (!preparing) {
      check(typeof challenge === 'string' && /^[a-f0-9]{64}$/.test(challenge))
      if (cancelled.has(challenge)) return { error: 'ACCESS_CANCELLED' }
    }
    const { approvalDecisionId, approvalRevision } = request
    const identified = approvalDecisionId !== undefined || approvalRevision !== undefined
    if (identified)
      check(
        typeof approvalDecisionId === 'string' &&
          approvalDecisionId.trim() &&
          approvalDecisionId.length <= 512 &&
          Number.isSafeInteger(approvalRevision) &&
          approvalRevision > 0 &&
          request.toolUseId &&
          request.revision === undefined,
      )
    const approval = identified ? { approvalDecisionId, approvalRevision } : {}
    const index = 0
    const {
      name,
      bundle,
      identity,
      strong,
      running,
      publisher,
      alternateName,
      binding: processBinding,
    } = apps[index]
    const label = (value) =>
      typeof value === 'string' && value.length <= 255 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
    check(
      label(name) &&
        name.trim() &&
        label(bundle) &&
        typeof identity === 'string' &&
        /^[a-f0-9]{64}$/.test(identity) &&
        typeof strong === 'boolean' &&
        typeof running === 'boolean' &&
        (running || strong) &&
        (processBinding === undefined ||
          (typeof processBinding === 'string' && /^[a-f0-9]{64}$/.test(processBinding))) &&
        (alternateName === undefined || label(alternateName)),
    )
    const installed = !running
    if (installed) {
      const needle = query.trim().toLowerCase()
      if (
        request.ensureRunning === false ||
        !needle ||
        query.length > 128 ||
        /[/:\\]/.test(query) ||
        ![name, bundle, alternateName].some((s) => s?.toLowerCase().includes(needle))
      )
        return { error: 'APP_NOT_RUNNING' }
    }
    const app = {
      name,
      bundle,
      strong,
      running,
      ...(strong && label(publisher) && publisher.trim() ? { publisher } : {}),
    }
    const mode = grants.modeName
    const scope = grants.scope(request, apps[index])
    const revision = generation
    // A takeover may first be reported by the final native offer. It never
    // changes app identity and cannot be approved by the earlier app card.
    const binding = hash(
      JSON.stringify([
        scope.local,
        mode,
        candidate,
        processBinding,
        app.publisher,
        name,
        bundle,
        running,
        strong,
        query,
        request.ensureRunning,
        request.toolUseId,
        request.revision,
        approvalDecisionId,
        approvalRevision,
        request.expiresAt,
      ]),
    )
    const deadline =
      request.expiresAt === undefined
        ? undefined
        : typeof request.expiresAt === 'number'
          ? request.expiresAt
          : Date.parse(request.expiresAt)
    if (deadline !== undefined) {
      check(Number.isSafeInteger(deadline))
      if (deadline <= Date.now()) return { error: 'APP_ACCESS_TIMED_OUT' }
    }
    check(request.ensureRunning === undefined || typeof request.ensureRunning === 'boolean')
    check(
      request.toolUseId === undefined ||
        (typeof request.toolUseId === 'string' &&
          request.toolUseId.length > 0 &&
          request.toolUseId.length <= 512),
    )
    const valid = () => {
      signal.throwIfAborted()
      check(visible(session) && generation === revision)
    }
    const card = (reason, allowedTerms) => ({
      session,
      mode,
      reason,
      app,
      allowedTerms,
      choices: [{ ...app, index }],
      ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
      ...(identified && reason === 'app' ? { id: approvalDecisionId, revision: approvalRevision } : {}),
      ...(request.revision !== undefined ? { revision: request.revision } : {}),
      ...(deadline !== undefined ? { deadline } : {}),
    })
    function prompt(reason, terms, until, extra) {
      // ask throws synchronously if the Desktop cannot mount a card.
      return Promise.resolve(ask({ ...card(reason, terms), ...extra }, until)).then((answer) => {
        until.throwIfAborted()
        if (!answer || answer.term === 'cancel') return 'cancel'
        if (answer.index !== undefined && answer.index !== index) return 'cancel'
        check(terms.includes(answer.term))
        return answer.term
      })
    }
    signal = AbortSignal.any([signal, scope.signal])
    let decision, preflightSignal
    let expires = deadline
    if (decisionId !== undefined) {
      check(!preparing && typeof decisionId === 'string')
      const entry = prepared.get(decisionId)
      check(entry)
      prepared.delete(decisionId)
      decision = entry.decision
      if (entry.binding !== binding) {
        decision.finish?.()
        throw Error('Changed desktop selection')
      }
      expires = Math.min(deadline ?? Infinity, entry.expires ?? Infinity)
      preflightSignal = entry.signal
      entry.claim?.()
    } else {
      decision = await grants.begin(
        scope,
        app,
        signal,
        (canPersist, until) =>
          prompt('app', canPersist ? ['cancel', 'session', 'persistent'] : ['cancel', 'session'], until, {
            canPersist,
          }),
        onWaiting,
      )
    }
    const expired = () => expires !== undefined && Date.now() >= expires
    const reject = () => {
      decision?.finish?.()
      if (!preparing) cancelled.add(challenge)
      return { error: expired() ? 'APP_ACCESS_TIMED_OUT' : 'ACCESS_CANCELLED' }
    }
    if (!decision || expired()) return reject()
    const { value } = decision
    const term = value.term
    const grantRevision = value.record.revision
    signal = AbortSignal.any([signal, value.lifetime.signal])
    const verify = () => {
      valid()
      preflightSignal?.throwIfAborted()
      check(!expired())
      if (decision.reused) grants.current(scope, value)
    }
    try {
      verify()
      if (mode === 'step' && resume && !preparing) {
        decision.finish?.()
        const once = new AbortController()
        try {
          const until = AbortSignal.any(
            preflightSignal ? [preflightSignal, signal, once.signal] : [signal, once.signal],
          )
          if ((await prompt('resume', ['cancel', 'once'], until)) !== 'once' || expired()) {
            return reject()
          }
          verify()
        } finally {
          once.abort()
        }
      }
      if (preparing) {
        const id = randomBytes(32).toString('hex')
        prepared.set(id, { binding, decision, signal, expires })
        signal.addEventListener('abort', () => prepared.delete(id), { once: true })
        return { decisionId: id, ...approval }
      }
    } catch (error) {
      decision.finish?.()
      throw error
    }
    const subject = [hash(offer), index, mode, term, grantRevision].join('|')
    const signed = (message) => sign(null, Buffer.from(message), privateKey).toString('base64')
    const input = installed ? `agh-desktop-select-v4|${subject}|${query}` : `agh-desktop-v4|${subject}`
    const signature = signed(resume ? 'agh-resume-v1|' + input : input)
    let attempted = false
    let committed = false
    let requested = false
    function current() {
      valid()
      check(committed)
      grants.current(scope, value)
    }
    return {
      mode,
      index,
      term,
      grantRevision,
      ...approval,
      publicKey,
      signature,
      ...(installed ? { launch: false, query } : {}),
      watch(onRevoke) {
        signal.throwIfAborted()
        signal.addEventListener('abort', onRevoke, { once: true })
      },
      current,
      reviewApplication() {
        current()
        if (strong) return { name, bundle, publisher: app.publisher }
      },
      commit() {
        try {
          check(!attempted)
          attempted = true
          verify()
          grants.commit(scope, decision)
          grants.remember(request, scope, value)
          committed = true
        } finally {
          decision.finish?.()
        }
      },
      async openOnce(operation, newInstance = false, review, offerFocus = false) {
        current()
        check(
          typeof newInstance === 'boolean' &&
            typeof offerFocus === 'boolean' &&
            (!offerFocus || (!newInstance && strong && installed)) &&
            (newInstance ? strong && supportsInstance === true : installed) &&
            !requested &&
            typeof operation === 'string' &&
            /^[a-f0-9]{64}$/.test(operation),
        )
        requested = true
        const once = new AbortController()
        if (mode === 'step' && offerFocus) {
          const answer = await prompt('launch', ['cancel', 'once'], AbortSignal.any([signal, once.signal]))
          current()
          if (answer !== 'once' || expired()) {
            once.abort()
            return { error: 'ACCESS_CANCELLED' }
          }
        } else if (mode === 'step' && newInstance) {
          if (identified || review !== undefined) {
            check(
              review &&
                typeof review.id === 'string' &&
                review.id.trim() &&
                review.id !== approvalDecisionId &&
                review.id.length <= 512 &&
                Number.isSafeInteger(review.revision) &&
                review.revision > 0 &&
                Number.isSafeInteger(review.deadline) &&
                review.deadline > Date.now() &&
                typeof review.toolUseId === 'string' &&
                review.toolUseId.trim() &&
                review.toolUseId !== request.toolUseId &&
                review.toolUseId.length <= 512,
            )
          }
          const answer = await prompt(
            'newInstance',
            ['cancel', 'once'],
            AbortSignal.any([signal, once.signal]),
            {
              newInstance: true,
              ...(review
                ? {
                    id: review.id,
                    revision: review.revision,
                    toolUseId: review.toolUseId,
                    deadline: review.deadline,
                  }
                : {}),
            },
          )
          current()
          if (answer !== 'once' || (review && Date.now() >= review.deadline)) {
            once.abort()
            return { error: 'ACCESS_CANCELLED' }
          }
        }
        return {
          launch: true,
          operation,
          ...(newInstance ? { newInstance: true } : {}),
          signature: signed(
            [
              newInstance
                ? 'agh-desktop-instance-v1'
                : offerFocus
                  ? 'agh-desktop-launch-focus-v1'
                  : 'agh-desktop-launch-v3',
              signature,
              operation,
            ].join('|'),
          ),
          commit() {
            check(!once.signal.aborted)
            once.abort()
            current()
          },
        }
      },
      async handoff(request) {
        current()
        check(
          committed &&
            showHandoff &&
            request.revision > 0 &&
            Number.isSafeInteger(request.revision) &&
            typeof request.toolUseId === 'string' &&
            request.toolUseId.length > 0 &&
            request.toolUseId.length <= 512 &&
            typeof request.nonce === 'string' &&
            /^[a-f0-9]{32}$/.test(request.nonce) &&
            ['waiting_for_user', 'paused'].includes(request.state) &&
            ['login', 'verification', 'user_action'].includes(request.reason) &&
            typeof request.expiresAt === 'string' &&
            Date.parse(request.expiresAt) > Date.now(),
        )
        const { toolUseId, revision, state, reason, expiresAt } = request
        const choice = await showHandoff(
          { session, toolUseId, revision, state, reason, expiresAt, appName: name },
          signal,
        )
        current()
        check(
          Date.parse(expiresAt) > Date.now() &&
            (choice === 'cancel' ||
              choice === 'extend' ||
              (state === 'paused' ? choice === 'continue' : choice === 'pause' || choice === 'recheck')),
        )
        return { choice, revision, nonce: request.nonce }
      },
      async confirm(reason) {
        current()
        if (reason === 'readPixels' || reason === 'pixels') return true
        check(['login', 'verification', 'user_action'].includes(reason))
        const once = new AbortController()
        try {
          const answer = await prompt(reason, ['cancel', 'once'], AbortSignal.any([signal, once.signal]))
          current()
          return answer === 'once'
        } finally {
          once.abort()
        }
      },
    }
  }
  let publish = () => {}
  function listen(enabled, transport, sampleEnabled = false, releaseEnabled = false) {
    check(!(releaseEnabled && sampleEnabled))
    check(transport?.bind)
    let endpoint
    const token = randomBytes(32).toString('hex')
    const locator = join(home, 'desktop-access.json')
    // Only the matching, still-visible request can be redeemed. A forwarded
    // public key by itself is never authority for an application decision.
    const decisions = new Map()
    const watches = previewWatches()
    function connected(client) {
      connections.add(client)
      const lifetime = new AbortController()
      client.on('error', () => client.destroy())
      client.on('close', () => {
        handoffViews.delete(client)
        connections.delete(client)
        lifetime.abort()
      })
      client.setTimeout(95000, () => client.destroy())
      let data = '',
        phase = 'initial',
        confirm,
        currentBinding,
        openReview,
        handoff,
        openOnce
      function register(result, accepted) {
        const key = result.challenge
          ? 'sample:' + hash(Buffer.from(result.challenge, 'base64'))
          : hash(Buffer.from(result.signature, 'base64'))
        const deadline = performance.now() + 5000
        check(!decisions.has(key))
        client.setTimeout(5000)
        const accept = () => {
          check(!client.destroyed && performance.now() < deadline)
          result.commit()
          client.setTimeout(0)
          accepted()
        }
        decisions.set(key, accept)
        lifetime.signal.addEventListener(
          'abort',
          () => {
            if (decisions.get(key) === accept) decisions.delete(key)
          },
          { once: true },
        )
      }
      client.setEncoding('utf8')
      client.on('data', async function receive(chunk) {
        try {
          data += chunk
          check(data.length < 256 * 1024)
          if (!data.endsWith('\n')) return
          const req = JSON.parse(data)
          if (req?.probe === 'agh-cu-peer-v1' && Object.keys(req).length === 1) {
            client.removeListener('data', receive)
            client.end('agh-cu-peer-v1\n')
            return
          }
          data = ''
          if (Object.hasOwn(req, 'receipt')) {
            check(
              phase === 'initial' &&
                req.token === token &&
                req.receipt === true &&
                Object.keys(req).every((key) => receiptFields.has(key)),
            )
            client.removeListener('data', receive)
            client.end(JSON.stringify(grants.receipt(req)) + '\n')
            return
          }
          if (phase !== 'initial') {
            if (phase === 'sample') {
              check(sample?.client === client && visible(sample.session))
              if (req.preview) {
                check(
                  req.session === sample.session &&
                    req.principal === sample.principal &&
                    sample.preview.publish(req.preview),
                )
                client.write(JSON.stringify({ ready: req.preview.id }) + '\n')
                return
              }
              const clicked = sample.preview.clicked(req.decision, req.inspect === true)
              client.write(JSON.stringify({ clicked, decision: req.decision }) + '\n')
              return
            }
            if (phase === 'live') {
              if (Object.hasOwn(req, 'outward') || Object.hasOwn(req, 'witness')) {
                check(openReview && (!review || review.client === client))
                phase = 'review'
                review ??= openReview()
                const reply = await review.exchange(req)
                lifetime.signal.throwIfAborted()
                check(review?.client === client && !client.destroyed)
                phase = 'live'
                client.write(JSON.stringify(reply) + '\n')
                return
              }
              if (Object.hasOwn(req, 'handoffCheck')) {
                const view = handoffViews.get(client)
                const nonce = req.handoffCheck
                check(
                  view &&
                    Object.keys(req).length === 1 &&
                    typeof nonce === 'string' &&
                    /^[a-f0-9]{32}$/.test(nonce),
                )
                phase = 'checking'
                view.watching = true
                const current = () =>
                  !client.destroyed &&
                  view.generation === generation &&
                  handoffViews.get(client) === view &&
                  visible(view.session, true)
                check(current() && (await enabled()) && current())
                phase = 'live'
                client.write(`${JSON.stringify({ handoffCheck: nonce })}\n`)
                return
              }
              if (Object.hasOwn(req, 'handoff')) {
                const view = handoffViews.get(client)
                const current = () =>
                  view?.watching &&
                  !client.destroyed &&
                  handoffViews.get(client) === view &&
                  view.generation === generation &&
                  visible(view.session, true)
                check(
                  Object.keys(req).length === 1 && current() && req.handoff.revision > (view.revision ?? 0),
                )
                phase = 'handoff'
                view.revision = req.handoff.revision
                const answer = await handoff(req.handoff)
                check(current() && (await enabled()) && current())
                phase = 'live'
                client.write(`${JSON.stringify(answer)}\n`)
                return
              }
              if (req.reason === 'launch') {
                phase = 'launch'
                const result = await openOnce(req.operation, req.newInstance, req.approval, req.offerFocus)
                lifetime.signal.throwIfAborted()
                if (result.error) {
                  phase = 'live'
                  client.write(JSON.stringify(result) + '\n')
                  return
                }
                register(result, () => {
                  phase = 'live'
                })
                client.write(JSON.stringify({ ...result, endpoint }) + '\n')
                return
              }
              check(confirm && typeof req.reason === 'string')
              phase = 'confirming'
              const allowed = await confirm(req.reason)
              phase = 'live'
              lifetime.signal.throwIfAborted()
              client.write(JSON.stringify({ allowed }) + '\n')
              return
            }
            check(phase === 'authorized' && req.accepted === true && Object.keys(req).length === 1)
            phase = 'live'
            client.setTimeout(0)
            currentBinding()
            client.write(JSON.stringify({ live: true }) + '\n')
            return
          }
          phase = 'pending'
          if (typeof req.verify === 'string') {
            const accept = decisions.get(req.verify)
            decisions.delete(req.verify)
            check(accept)
            accept()
            client.end('1')
            return
          }
          check(req.token === token)
          if (releaseEnabled && req.previewWatch === true && isOwnerEndpoint(endpoint)) {
            client.off('data', receive)
            watches.register(client)
            return
          }
          if (typeof req.viewer === 'string') {
            const view = views.get(req.viewer)
            views.delete(req.viewer)
            check(
              view && view.until > Date.now() && view.selection === req.selection && visible(view.session),
            )
            client.setTimeout(0)
            const timer = setInterval(() => {
              if (!visible(view.session)) client.destroy()
            }, 250)
            client.once('close', () => clearInterval(timer))
            client.write(JSON.stringify({ session: view.session, until: view.until }) + '\n')
            return
          }
          if (req.deletedChat) {
            grants.forget(req.deletedChat)
            const rows = activeReceipts()
            const keep = rows.filter((r) => r.chat !== req.deletedChat)
            if (keep.length !== rows.length) updateReceipts(keep)
            client.end('1')
            return
          }
          check(typeof enabled === 'function' && (await enabled()))
          lifetime.signal.throwIfAborted()
          if (req.sample === true) {
            const { session } = req
            check(sampleEnabled && !sample && typeof session === 'string' && session && visible(session))
            const challenge = randomBytes(64).toString('base64')
            const revision = generation
            register(
              {
                challenge,
                commit() {
                  check(!sample && generation === revision && visible(session))
                  check(typeof req.principal === 'string' && req.principal)
                  sample = {
                    session,
                    client,
                    principal: req.principal,
                    preview: submissionPreview(session, visible, changed),
                  }
                  lifetime.signal.addEventListener(
                    'abort',
                    () => {
                      if (sample?.client === client) {
                        sample.preview.clear()
                        sample = undefined
                      }
                    },
                    { once: true },
                  )
                },
              },
              () => {
                phase = 'sample'
              },
            )
            client.write(JSON.stringify({ challenge }) + '\n')
            return
          }
          handoffViews.set(client, { session: req.session, generation, watching: false })
          client.setTimeout(0)
          if (req.preflight === true) {
            const decision = await preflight(req, lifetime.signal, () => {
              client.write('{"waiting":true}\n')
            })
            lifetime.signal.throwIfAborted()
            if (decision.error) client.end(JSON.stringify(decision) + '\n')
            else {
              // Only the handoff to pairing is bounded, never a user decision.
              client.setTimeout(15000)
              prepared.get(decision.decisionId).claim = () => client.setTimeout(0)
              client.write(JSON.stringify(decision) + '\n')
            }
            return
          }
          const result = await authorize(req, lifetime.signal)
          if (result.error) {
            client.end(JSON.stringify(result) + '\n')
            return
          }
          lifetime.signal.throwIfAborted()
          register(result, () => {
            phase = 'authorized'
            client.setTimeout(15000)
          })
          if (releaseEnabled && isOwnerEndpoint(endpoint)) {
            const viewer = handoffViews.get(client)
            openReview = () => {
              check(viewer && handoffViews.get(client) === viewer)
              const application = result.reviewApplication()
              check(application)
              const currentView = (session) => handoffViews.get(client) === viewer && visible(session, true)
              return releaseReview(
                req,
                application,
                currentView,
                changed,
                enabled,
                client,
                watches,
                result.mode,
              )
            }
            lifetime.signal.addEventListener(
              'abort',
              () => {
                if (review?.client !== client) return
                review.clear()
                review = undefined
              },
              { once: true },
            )
          }
          openOnce = result.openOnce
          handoff = result.handoff
          confirm = result.confirm
          currentBinding = result.current
          result.watch(() => client.destroy())
          client.write(JSON.stringify({ ...result, endpoint }) + '\n')
        } catch {
          client.destroy()
        }
      })
    }
    const cleanup = () => {
      publish = () => {}
      stop()
      decisions.clear()
      rmSync(locator, { force: true })
    }
    const close = transport.bind(
      connected,
      (bound) => {
        endpoint = bound
        publish = () =>
          save(
            locator,
            JSON.stringify({
              protocol: isOwnerEndpoint(endpoint) ? 4 : 3,
              endpoint,
              token,
              mode: grants.modeName,
            }),
          )
        publish()
      },
      cleanup,
    )
    return () => {
      close()
      cleanup()
    }
  }
  return {
    settings,
    authorize,
    preflight,
    listen,
    viewChanged(session) {
      if (review && review.session !== session) {
        review.clear()
        review = undefined
      }
      for (const [client, view] of handoffViews) {
        if (session && view.session === session) continue
        handoffViews.delete(client)
        if (view.watching) client.destroy()
      }
    },
    // Sent by Electron on the wire only. The page cannot choose the chat or read this proof.
    viewerProof(session, selection) {
      check(
        typeof session === 'string' &&
          session &&
          visible(session) &&
          typeof selection === 'string' &&
          selection.length <= 256,
      )
      const now = Date.now()
      for (const [key, v] of views) if (v.until <= now) views.delete(key)
      check(views.size < 2048)
      const proof = randomUUID()
      views.set(proof, { session, selection, until: now + 5000 })
      return proof
    },
    reviewPreview: (ref, current) => review?.read(ref, current),
    reviewClick: (ref) => review?.witness(ref) === true,
    samplePreview(ref) {
      if (sample && !sample.client.destroyed) return sample.preview.read(ref)
    },
    sampleClick(ref) {
      return !!sample && !sample.client.destroyed && sample.preview.witness(ref)
    },
    stop: disable,
    snapshot() {
      const snapshot = grants.snapshot()
      const rows = activeReceipts()
      if (rows.length) snapshot.history = rows.map(({ id, until }) => ({ id: revokeRef(id), until }))
      return snapshot
    },
    animation: grants.animation,
    systemInput(value) {
      check(typeof value === 'boolean')
      if (value === grants.snapshot().systemInput) return
      disable()
      grants.systemInput(value)
      publish()
    },
    mode(mode) {
      check(mode === 'app' || mode === 'step')
      if (mode === grants.modeName) return
      disable()
      grants.mode(mode)
      publish()
    },
    revoke(id) {
      const rows = activeReceipts()
      if (rows.some((r) => revokeRef(r.id) === id)) {
        updateReceipts(rows.filter((r) => revokeRef(r.id) !== id))
        return
      }
      grants.revoke(id)
    },
  }
}

export function bindHistoryRequests(requests, origin, current, access) {
  requests.onBeforeSendHeaders({ urls: [origin + '/api/desktop-evidence'] }, (details, finish) => {
    const contents = current()
    try {
      if (
        !contents ||
        contents.isDestroyed() ||
        details.webContentsId !== contents.id ||
        details.frame !== contents.mainFrame ||
        details.initiatorOrigin !== origin ||
        details.method !== 'POST' ||
        details.url !== origin + '/api/desktop-evidence'
      )
        return finish({ cancel: true })
      const headers = details.requestHeaders
      const selection = Object.keys(headers).find((name) => name.toLowerCase() === 'x-agh-selection')
      if (!selection || Object.keys(headers).some((name) => name.toLowerCase() === 'x-agh-view'))
        return finish({ cancel: true })
      const chat = new URL(contents.getURL()).searchParams.get('session')
      headers['X-AGH-View'] = access.viewerProof(chat, headers[selection])
      finish({ requestHeaders: headers })
    } catch {
      finish({ cancel: true })
    }
  })
}
