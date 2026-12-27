import { createHash, randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Call } from '@agnes/cua-contract'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import type { Candidate } from './catalog.js'
import { isOwnerEndpoint } from './desktop-owner.js'
import type { HandoffViewer } from './handoff-control.js'
import type { EditPreview } from './input.js'

export interface ApprovalPreview {
  id: string
  revision: number
  expires: number
  summary: string
  fields: {
    app: string
    account: string
    kind: 'person' | 'group'
    recipient: string
    content: string
    version: number
    attachments: 0
    action: 'invoke' | 'performAction' | 'click'
  }
}

export interface Outbox {
  preview(
    call: Call,
    review: { reviewId: string; subjectRevision: string; planRevision: string; summary: string },
    decision: Pick<ApprovalPreview, 'id' | 'revision' | 'expires'>,
  ): ApprovalPreview | (Omit<ApprovalPreview, 'fields'> & Pick<EditPreview, 'fields'>)
}

function line(stream: Duplex, signal: AbortSignal, onWaiting?: () => Promise<void>): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let reporting: Promise<void> | undefined
    function detach() {
      stream.off('data', receive)
      stream.off('close', lost)
      stream.off('end', lost)
      stream.off('error', lost)
    }
    function fail(error: unknown) {
      detach()
      signal.removeEventListener('abort', lost)
      reject(error)
    }
    function lost() {
      fail(Error('PAIRING_INCOMPLETE'))
    }
    function complete() {
      signal.removeEventListener('abort', lost)
      resolve(buffer.subarray(0, -1).toString('utf8'))
    }
    function receive(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 256 * 1024) return lost()
      // Preflight alone permits one progress frame. Keep reading while the
      // Host records it, including a final reply in this very same chunk.
      if (onWaiting) {
        const end = buffer.indexOf(10)
        if (end < 0) return
        if (buffer.toString('utf8', 0, end) === '{"waiting":true}') {
          if (reporting) return lost()
          buffer = buffer.subarray(end + 1)
          reporting = Promise.resolve().then(onWaiting)
          reporting.catch(fail)
        }
        const final = buffer.indexOf(10)
        if (final < 0) return
        if (final !== buffer.length - 1) return lost()
      }
      if (buffer.at(-1) !== 10) return
      detach()
      if (reporting) reporting.then(complete, fail)
      else complete()
    }
    stream.on('data', receive)
    stream.once('close', lost)
    stream.once('end', lost)
    stream.once('error', lost)
    signal.addEventListener('abort', lost, { once: true })
  })
}

// One revocation link per preview on the same private endpoint. It carries
// neither content nor approvals. A read must reach the still-live Host even
// if cancellation and the Desktop's local status check race each other.
async function watchPreview(
  watch: Duplex,
  channel: Duplex,
  token: string,
  signal: AbortSignal,
  current: () => boolean,
) {
  const cancel = () => {
    watch.destroy()
  }
  function respond(challenge: Buffer) {
    try {
      if (challenge.length === 1 && challenge[0] === 1 && current()) {
        watch.write(Buffer.of(1))
        return
      }
    } catch {
      // A lost Host must not endorse a read.
    }
    cancel()
  }
  watch.on('error', cancel)
  watch.once('end', cancel)
  channel.once('close', cancel)
  signal.addEventListener('abort', cancel, { once: true })
  watch.once('close', () => {
    watch.off('data', respond)
    watch.off('end', cancel)
    watch.off('error', cancel)
    channel.off('close', cancel)
    signal.removeEventListener('abort', cancel)
  })
  try {
    signal.throwIfAborted()
    watch.write(`${JSON.stringify({ token, previewWatch: true })}\n`)
    const key = await line(watch, AbortSignal.any([signal, AbortSignal.timeout(2000)]))
    if (!/^[a-f0-9]{64}$/.test(key) || !current()) throw Error('STALE_REVIEW')
    watch.on('data', respond)
    return key
  } catch {
    cancel()
    throw Error('STALE_REVIEW')
  }
}

// Transports must verify the locator, its permissions and its endpoint kind
// before constructing this bridge. The model never receives the local route.
export function desktopApproval(
  id: Pick<ActionReviewCall, 'org' | 'actor' | 'session' | 'approvalDecisionId' | 'approvalRevision'>,
  query: string,
  integrity: string,
  stop: () => void,
  route: {
    historyOwner?: string
    lane?: string
    candidate?: Candidate
    ensureRunning?: boolean
    toolUseId?: string
    expiresAt?: number | undefined
    endpoint: { kind: string; address: string }
    mode: 'app' | 'step'
    token: string
    connect(): Duplex
    nativeAddress(): Record<string, string>
  },
) {
  const { endpoint, mode, token } = route
  const candidate = route.candidate
  const usesOwner = isOwnerEndpoint(endpoint.kind)
  const { approvalDecisionId, approvalRevision } = id
  const selection = {
    approvalDecisionId,
    approvalRevision,
    lane: route.lane,
    ensureRunning: route.ensureRunning,
    toolUseId: route.toolUseId,
    expiresAt: route.expiresAt,
  }
  const actor = JSON.stringify([id.org, id.actor, integrity])
  function checkAnswer(reply: { error?: string; approvalDecisionId?: string; approvalRevision?: number }) {
    if (
      reply.error &&
      [
        'ACCESS_CANCELLED',
        'APP_NOT_RUNNING',
        'APP_APPROVAL_UNAVAILABLE',
        'APP_ACCESS_TIMED_OUT',
        'DESKTOP_UPDATE_REQUIRED',
      ].includes(reply.error)
    )
      throw Error(reply.error)
    if (reply.error !== undefined) throw Error('PAIRING_INCOMPLETE')
    if (
      candidate &&
      (reply.approvalDecisionId !== approvalDecisionId || reply.approvalRevision !== approvalRevision)
    )
      throw Error('PAIRING_INCOMPLETE')
  }
  let preparation: Duplex | undefined
  let decisionId: string | undefined
  let client: Duplex | undefined
  let live = false
  let revision = 1
  let paired = false
  let historyId: string | undefined
  let selectedApp: string | undefined
  let clipboard = false
  let launchPipe: Duplex | undefined
  const close = () => {
    live = false
    preparation?.destroy()
    client?.destroy()
  }
  // A status query has no pairing or execution path. In particular it cannot
  // replace the socket whose EOF revoked the lease, even on a positive result.
  async function receipt(signal: AbortSignal) {
    if (!candidate || !decisionId) throw Error('PAIRING_INCOMPLETE')
    signal.throwIfAborted()
    const channel = route.connect()
    channel.on('error', () => channel.destroy())
    try {
      channel.write(
        JSON.stringify({
          token,
          receipt: true,
          decisionId,
          actor,
          session: id.session,
          lane: route.lane,
          historyOwner: route.historyOwner,
          toolUseId: route.toolUseId,
          approvalDecisionId,
          approvalRevision,
        }) + '\n',
      )
      const status = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(2000)])))
      if (
        status.decisionId !== decisionId ||
        typeof status.committed !== 'boolean' ||
        (status.committed && status.grantRevision !== revision)
      )
        throw Error('PAIRING_INCOMPLETE')
      return status.committed ? { committed: true, grantRevision: revision } : { committed: false }
    } finally {
      channel.destroy()
    }
  }
  function open(signal: AbortSignal) {
    if (client) throw Error('PAIRING_INCOMPLETE')
    const channel = route.connect()
    client = channel
    channel.on('error', () => channel.destroy())
    // A transport may half-close without emitting close. EOF must end the lease.
    channel.once('end', () => channel.destroy())
    channel.once('close', () => {
      const wasLive = live
      live = false
      if (wasLive) stop()
    })
    signal.addEventListener('abort', close, { once: true })
    return channel
  }
  // The viewer lives only on the original, already paired Host socket.
  // No handoff ID, continuation, grant or session selector crosses the wire.
  const handoffViewer: HandoffViewer = (scope, source) => {
    const channel = client
    if (
      !live ||
      !channel ||
      channel.destroyed ||
      scope.org !== id.org ||
      scope.actor !== id.actor ||
      scope.session !== id.session
    )
      throw Error('STALE_HANDOFF')
    const lifetime = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, source.revoked])
    const current = () => !signal.aborted && live && !channel.destroyed
    const nonce = randomBytes(16).toString('hex')
    const { revision, state, reason, expiresAt } = source
    const handoff = { nonce, toolUseId: scope.toolUseId, revision, state, reason, expiresAt }
    const receive = async () => {
      signal.throwIfAborted()
      channel.write(`${JSON.stringify({ handoff })}\n`)
      const answer = JSON.parse(await line(channel, signal))
      if (
        !current() ||
        answer?.nonce !== nonce ||
        answer.revision !== revision ||
        Object.keys(answer).length !== 3
      )
        throw Error('STALE_HANDOFF')
      await source.request(revision, answer.choice)
    }
    void receive().catch(() => {
      lifetime.abort()
      channel.destroy()
    })
    return { lifetime: lifetime.signal, current, dispose: () => lifetime.abort() }
  }
  // Local edits and outgoing messages share the private connection and click
  // witness. An edit cannot authorize a submission, even in application mode.
  function releasePresenter(
    owner: Call,
    outbox: Outbox,
    review: Pick<ActionReviewPort, 'commitCheck' | 'recheck'>,
    readable: () => boolean,
  ): NonNullable<ActionReviewPort['present']> {
    return async (next, ready, decision, signal) => {
      const channel = client
      const current = () =>
        paired &&
        live &&
        !channel?.destroyed &&
        !signal.aborted &&
        decision.expires > Date.now() &&
        readable() &&
        review.commitCheck(next, ready)
      if (
        !channel ||
        !usesOwner ||
        owner.permissionMode !== mode ||
        next.org !== id.org ||
        next.session !== id.session ||
        next.actor !== id.actor ||
        owner.actor !== next.actor ||
        owner.session !== next.session ||
        ready.kind !== 'write' ||
        ready.mode !== mode ||
        (ready.localPreview
          ? ready.approval !== 'human_once' || ready.risk !== 'critical'
          : mode !== 'step' || ready.approval !== 'outward_once' || ready.risk !== 'outward') ||
        !current()
      )
        throw Error('STALE_REVIEW')
      const exchange = async (body: object) => {
        if (!current()) throw Error('STALE_REVIEW')
        try {
          const principal = JSON.stringify([id.org, id.actor, integrity])
          channel.write(`${JSON.stringify({ principal, session: id.session, ...body })}\n`)
          const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(2000)])))
          if (!current()) throw Error('STALE_REVIEW')
          return reply
        } catch {
          channel.destroy()
          throw Error('STALE_REVIEW')
        }
      }
      const unchanged = async () =>
        current() && equal(await review.recheck(next, ready.reviewId, signal), ready) && current()
      if (!(await unchanged())) throw Error('STALE_REVIEW')
      const outward = outbox.preview({ ...owner, toolUseId: next.toolUseId }, ready, decision)
      const { id: key, revision, summary, expires } = outward
      if (
        (outward.fields.kind === 'edit') !== !!ready.localPreview ||
        key !== decision.id ||
        revision !== decision.revision ||
        expires !== decision.expires ||
        summary !== ready.summary ||
        !(expires <= Date.parse(ready.expiresAt))
      )
        throw Error('STALE_REVIEW')
      const watch = route.connect()
      try {
        const lifetime = await watchPreview(watch, channel, token, signal, current)
        if ((await exchange({ outward, lifetime })).ready !== key) throw Error('STALE_REVIEW')
      } catch {
        watch.destroy()
        throw Error('STALE_REVIEW')
      }
      // Only probe after a real click. Consume on the same live view after
      // the probe, since navigation or revocation can race that async read.
      const witnessed = async (consume: boolean) => {
        const reply = await exchange({ witness: { id: key, revision, summary, consume } })
        return reply.decision === key && reply.clicked === true
      }
      let checking = false
      return async () => {
        if (checking || watch.destroyed) return false
        checking = true
        if (!(await witnessed(false))) {
          checking = false
          return false
        }
        try {
          return (await unchanged()) && (await witnessed(true))
        } finally {
          watch.destroy()
        }
      }
    }
  }
  return {
    releasePresenter,
    handoffViewer,
    mode,
    // No application selection or grant. The native peer consumes this
    // challenge before any sample lease opens, on a separate connection.
    async watchSample(signal: AbortSignal) {
      if (!usesOwner) throw Error('PAIRING_INCOMPLETE')
      const channel = open(signal)
      channel.write(
        JSON.stringify({
          token,
          sample: true,
          session: id.session,
          principal: JSON.stringify([id.org, id.actor, integrity]),
        }) + '\n',
      )
      const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(5000)])))
      if (typeof reply.challenge !== 'string' || Buffer.from(reply.challenge, 'base64').length !== 64)
        throw Error('PAIRING_INCOMPLETE')
      signal.removeEventListener('abort', close)
      signal.throwIfAborted()
      live = true
      return { socket: endpoint.address, challenge: reply.challenge as string }
    },
    async presentSample(preview: ApprovalPreview, signal: AbortSignal) {
      const channel = client
      if (paired || !channel || !live || channel.destroyed) throw Error('PAIRING_INCOMPLETE')
      try {
        channel.write(
          JSON.stringify({
            preview,
            principal: JSON.stringify([id.org, id.actor, integrity]),
            session: id.session,
          }) + '\n',
        )
        const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(2000)])))
        if (reply.ready !== preview.id || !live) throw Error('STALE_REVIEW')
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    async takeSampleClick(decision: string, signal: AbortSignal, inspect = false) {
      const channel = client
      if (paired || !channel || !live || channel.destroyed) return false
      try {
        channel.write(JSON.stringify({ decision, inspect }) + '\n')
        const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(2000)])))
        return live && !channel.destroyed && reply.decision === decision && reply.clicked === true
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    close,
    grantRevision: () => revision,
    receipt,
    clipboard: () => clipboard && live && !!client && !client.destroyed,
    current: () => live && !!client && !client.destroyed,
    // Only the original authenticated socket knows the bound session. No
    // session selector, renderer input or approval decision travels here.
    async handoffCurrent(signal: AbortSignal) {
      const channel = client
      if (!live || !channel || channel.destroyed || signal.aborted) return false
      const handoffCheck = randomBytes(16).toString('hex')
      try {
        channel.write(`${JSON.stringify({ handoffCheck })}\n`)
        const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(10000)])))
        if (
          live &&
          !signal.aborted &&
          !channel.destroyed &&
          reply?.handoffCheck === handoffCheck &&
          Object.keys(reply).length === 1
        )
          return true
      } catch {
        // Old peers, timeouts and a lost view all terminate this handoff.
      }
      channel.destroy()
      return false
    },
    async launch(
      operation: string,
      signal: AbortSignal,
      newInstance = false,
      next?: ActionReviewCall,
      offerFocus = false,
    ) {
      const channel = client
      const pipe = launchPipe
      launchPipe = undefined
      if (!live || !channel || !pipe || pipe.destroyed) throw Error('PAIRING_INCOMPLETE')
      const approval =
        newInstance && next?.approvalDecisionId !== undefined
          ? {
              id: next.approvalDecisionId,
              revision: next.approvalRevision,
              deadline: next.approvalExpiresAt,
              toolUseId: next.toolUseId,
            }
          : undefined
      const remaining = (approval?.deadline ?? Date.now() + 90000) - Date.now()
      if (remaining <= 0) throw Error('APP_ACCESS_TIMED_OUT')
      const timed = AbortSignal.any([signal, AbortSignal.timeout(remaining)])
      timed.throwIfAborted()
      try {
        channel.write(
          JSON.stringify({
            reason: 'launch',
            operation,
            ...(newInstance ? { newInstance, approval } : offerFocus ? { offerFocus: true } : {}),
          }) + '\n',
        )
        const reply = JSON.parse(await line(channel, timed))
        if (reply.error === 'ACCESS_CANCELLED') return false
        if (
          !live ||
          reply.endpoint?.kind !== endpoint.kind ||
          reply.endpoint.address !== endpoint.address ||
          reply.launch !== true ||
          reply.newInstance !== (newInstance ? true : undefined) ||
          reply.operation !== operation ||
          !reply.signature
        )
          throw Error('PAIRING_INCOMPLETE')
        pipe.end(JSON.stringify({ launch: true, operation, signature: reply.signature }) + '\n')
        return true
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    historyApp: () => (live && !client?.destroyed ? selectedApp : undefined),
    history: () => (live && !client?.destroyed ? historyId : undefined),
    async confirm(
      reason: 'readPixels' | 'pixels' | 'login' | 'verification' | 'user_action',
      signal: AbortSignal,
    ) {
      const channel = client
      if (!live || !channel || channel.destroyed) throw Error('PAIRING_INCOMPLETE')
      const timed = AbortSignal.any([signal, AbortSignal.timeout(90000)])
      timed.throwIfAborted()
      try {
        channel.write(JSON.stringify({ reason }) + '\n')
        const answer = JSON.parse(await line(channel, timed))
        return live && !channel.destroyed && answer.allowed === true
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    async preflight(signal: AbortSignal, onWaiting: () => Promise<void> = async () => {}) {
      if (!candidate) return
      signal.throwIfAborted()
      if (preparation || client) throw Error('PAIRING_INCOMPLETE')
      if (
        (approvalDecisionId !== undefined || approvalRevision !== undefined) &&
        (typeof approvalDecisionId !== 'string' ||
          !approvalDecisionId.trim() ||
          !Number.isSafeInteger(approvalRevision) ||
          !approvalRevision ||
          approvalRevision < 1)
      )
        throw Error('PAIRING_INCOMPLETE')
      if (!candidate.running && !route.ensureRunning) throw Error('APP_NOT_RUNNING')
      const { app, expires, pid: _pid, ...record } = candidate
      if (expires <= performance.now()) throw Error('STALE_TARGET')
      const channel = route.connect()
      preparation = channel
      channel.on('error', () => channel.destroy())
      signal.addEventListener('abort', close, { once: true })
      try {
        const offer = JSON.stringify({ protocol: 4, candidate: app, apps: [record] })
        channel.write(
          JSON.stringify({
            token,
            preflight: true,
            actor,
            session: id.session,
            query,
            offer,
            historyOwner: route.historyOwner,
            ...selection,
          }) + '\n',
        )
        const reply = JSON.parse(await line(channel, signal, onWaiting))
        if (Object.hasOwn(reply, 'waiting')) throw Error('PAIRING_INCOMPLETE')
        checkAnswer(reply)
        if (typeof reply.decisionId !== 'string' || !/^[a-f0-9]{64}$/.test(reply.decisionId))
          throw Error('PAIRING_INCOMPLETE')
        decisionId = reply.decisionId
      } catch (error) {
        close()
        throw error
      } finally {
        signal.removeEventListener('abort', close)
      }
    },
    async approve(pipe: Duplex, signal: AbortSignal) {
      if (client || (usesOwner && !candidate)) throw Error('PAIRING_INCOMPLETE')
      if (candidate) {
        if (!decisionId || !preparation || preparation.destroyed) throw Error('PAIRING_INCOMPLETE')
        pipe.write(
          JSON.stringify({
            candidate: candidate.app,
            binding: candidate.binding,
            running: Number(candidate.running),
          }) + '\n',
        )
      }
      const offer = await line(pipe, signal)
      const catalog = JSON.parse(offer)
      if (candidate) {
        const { app, expires: _, pid: _pid, ...record } = candidate
        if (catalog.protocol !== 4 || catalog.candidate !== app || !equal(catalog.apps, [record]))
          throw Error('STALE_TARGET')
      } else if (catalog.protocol !== 3) throw Error('DESKTOP_UPDATE_REQUIRED')
      const channel = open(signal)
      channel.write(
        JSON.stringify({
          token,
          actor,
          session: id.session,
          query,
          offer,
          ...(candidate ? { ...selection, decisionId } : {}),
          ...(usesOwner && route.historyOwner ? { history: true, historyOwner: route.historyOwner } : {}),
        }) + '\n',
      )
      const reply = JSON.parse(await line(channel, signal))
      try {
        checkAnswer(reply)
      } catch (error) {
        close()
        throw error
      }
      if (
        (reply.launch !== undefined && (reply.launch !== false || reply.query !== query)) ||
        reply.mode !== mode ||
        reply.endpoint?.kind !== endpoint.kind ||
        reply.endpoint?.address !== endpoint.address ||
        !reply.signature
      )
        throw Error('PAIRING_INCOMPLETE')
      if (candidate) {
        if (
          !Number.isSafeInteger(reply.grantRevision) ||
          reply.grantRevision < 1 ||
          reply.index !== 0 ||
          !(reply.term === 'session' || (reply.term === 'persistent' && candidate.strong))
        )
          throw Error('PAIRING_INCOMPLETE')
        revision = reply.grantRevision
      }
      const {
        endpoint: _endpoint,
        approvalDecisionId: _approval,
        approvalRevision: _revision,
        ...signed
      } = reply
      if (
        reply.launch === false ||
        (usesOwner && catalog.newInstance === true && catalog.apps?.[reply.index]?.strong === true)
      )
        launchPipe = pipe
      pipe.write(JSON.stringify({ ...signed, ...route.nativeAddress() }) + '\n')
      if (!launchPipe) pipe.end()
      let attempted = false
      return async () => {
        if (attempted) throw Error('PAIRING_INCOMPLETE')
        attempted = true
        signal.throwIfAborted()
        let acknowledgement: string
        try {
          if (channel.destroyed) throw Error('PAIRING_INCOMPLETE')
          channel.write('{"accepted":true}\n')
          acknowledgement = await line(channel, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
        } catch (error) {
          close()
          signal.throwIfAborted()
          if (!candidate) throw error
          const status = await receipt(signal).catch(() => undefined)
          throw Error('PAIRING_INCOMPLETE', { cause: status })
        }
        const accepted = JSON.parse(acknowledgement)
        if (accepted.live !== true || channel.destroyed || channel.readableEnded)
          throw Error('PAIRING_INCOMPLETE')
        if (usesOwner && typeof accepted.history === 'string' && /^[a-f0-9]{64}$/.test(accepted.history)) {
          // Derive the approved application independently of the receipt file.
          // The helper accepted this exact offer, mode and index before ready.
          const identity = catalog.apps?.[reply.index]?.identity
          if (
            !route.historyOwner ||
            !Number.isSafeInteger(reply.index) ||
            typeof identity !== 'string' ||
            !/^[a-f0-9]{64}$/.test(identity)
          )
            throw Error('PAIRING_INCOMPLETE')
          selectedApp = createHash('sha256')
            .update(JSON.stringify([actor, mode, identity]))
            .digest('hex')
          historyId = accepted.history
        }
        signal.removeEventListener('abort', close)
        signal.throwIfAborted()
        paired = true
        preparation?.destroy()
        clipboard = candidate ? candidate.strong : reply.clipboard === true && reply.launch === undefined
        live = true
      }
    },
  }
}
