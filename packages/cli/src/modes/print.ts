import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type {
  ContentBlock,
  EffectIntent,
  EffectSettled,
  EventEnvelope,
  ToolCall,
  TurnEndReason,
} from '@agnes/protocol'
import { publicErrorHelp } from '@agnes/protocol'
import { promptWithPolicy, type Session } from '@agnes/sdk'
import {
  CommandError,
  ExitCode,
  exitCodeForReason,
  SIGNAL_EXIT_CODES,
  type SignalName,
  UsageError,
} from '../errors.js'
import { checkStructured, loadOutputSchema, schemaInstruction } from '../output-schema.js'
import { timingMark } from '../timing.js'
import { parseTimeoutMs, parseTurnCaps, requireTurnCaps, timeLimitCap } from '../turn-caps.js'
import type { Booted, ParsedArgs } from '../types.js'
import { resolveAppendSystemPrompt, verifyAppendApplied } from './append-system-prompt.js'
import { refuseFusionPrimaryModelChange } from './fusion-resume.js'
import { promptWords, readPromptInput, withPromptFile } from './prompt-input.js'
import {
  cliEventLine,
  collectPrintAnswer,
  findParkedTicket,
  printTranscript,
  type TerminalFrame,
} from './result-line.js'
import { applyToolFilter } from './tool-filter.js'

export type Breadcrumb = {
  /** The session last used in this terminal pane for `cwd`, if one was left. Never throws. */
  read(cwd: string): string | undefined
  /** Remember `sessionKey` for this pane. Failures are ignored: a breadcrumb is a convenience. */
  write(sessionKey: string, cwd: string): void
}

export type ForcePrintResult = (exitCode: number) => TerminalFrame & { deadline: number }

export type PrintIO = {
  stdout: NodeJS.WritableStream & { isTTY?: boolean }
  stderr: NodeJS.WritableStream & { isTTY?: boolean }
  stdin: NodeJS.ReadableStream & { isTTY?: boolean }
  cwd: string
  locale?: string
  /** How the signal ladder reaches the turn in flight. Absent in tests that send no signals. */
  registerCancel?: (cancel: () => Promise<void>) => void
  /** Keep first-signal cleanup alive while the reader accepts pending frame bytes. */
  onOutputProgress?: () => void
  /** Which signal, if any, has arrived. Read after the turn: an abort's exit code is the signal's. */
  signal?: () => SignalName | undefined
  /** This terminal pane's memory of its last session; absent over --connect and without a pane id. */
  breadcrumb?: Breadcrumb
  /**
   * How a forced exit (shutdown past its grace, or a second signal) still leaves a machine-mode
   * result line. The function writes an `aborted` line with the exit code, once, and only if the
   * run has not written its own result line.
   */
  registerForcedResult?: (write: ForcePrintResult) => void
}

/** Output operations needed by a print turn. The caller owns delivery and cleanup. */
type PrintOutput = {
  readonly failed: Promise<Error>
  write(text: string): Promise<void>
  interrupt(exitCode?: number): void
  forceDrain(exitCode: number): number
  announceSession(id: string, stderr: PrintIO['stderr']): void
}

/**
 * How long the event stream is given to catch up after the prompt response has already arrived.
 *
 * They are two arrivals, not one: the response comes back from `handle()` directly while every row
 * travels the notification queue, so a turn is over on one path while its last rows are still in
 * flight on the other. Waiting is what makes the printed answer the turn's own; waiting *without a
 * bound* is how a `-p` run turns a lost row into a hang, which is the failure mode with no output
 * and no exit code.
 *
 * A second, not five. daemon has already waited for quiescence before it answers, so what is left is
 * transport latency and a macrotask, not a turn. The old five outlasted the signal ladder's own
 * grace, so a turn whose terminal row never arrives -- which is what an aborted turn is today, since
 * core writes no turn/end for one -- held a Ctrl-C for five seconds and made the ladder exit twice.
 */
const DRAIN_MS = 1_000

/**
 * The same wait when the prompt threw instead of answering. It is short because there is nothing to
 * wait for: daemon raises TURN_ERROR *instead of* a turn outcome, so no turn/end is coming and the
 * long wait would only be five seconds of silence before the same exit code.
 */
const ERROR_DRAIN_MS = 50

type TurnExit = {
  reason: TurnEndReason
  timedOut: boolean
  signal: SignalName | undefined
  turnError: { code?: unknown } | undefined
}

function resolveTurnExitCode({ reason, timedOut, signal, turnError }: TurnExit): number {
  if (signal) return SIGNAL_EXIT_CODES[signal]
  const expired = reason === 'aborted' && turnError?.code === 'TIMEOUT'
  return expired || (timedOut && reason !== 'completed') ? ExitCode.TIMEOUT : exitCodeForReason(reason)
}

type Outcome = { reason: TurnEndReason; lastSeq: number; credits?: unknown }

/** The session a run resumes, `--resume <id>` or `agnes resume <id>`. Opening a session and refusing what a
 * resume cannot take both read it here, so the two cannot disagree. */
export function resumedSessionId(p: ParsedArgs): string | undefined {
  return p.resume ?? (p.command === 'resume' ? p.positional[0] : undefined)
}

/**
 * The session a run opens instead of a new one: the one `resumedSessionId` names, or for `--continue`
 * the most recently active session in `cwd`. daemon filters the listing to that workspace exactly and
 * orders it by recent activity; an archived session is one the user put away, so it is skipped the way
 * the Web sidebar skips it.
 */
export async function sessionToOpen(
  booted: Booted,
  p: ParsedArgs,
  cwd: string,
  breadcrumb?: Breadcrumb,
): Promise<string | undefined> {
  const named = resumedSessionId(p)
  if (named !== undefined || !p.continue) return named
  // The session this terminal pane used last wins over the most recent one in the directory, so two
  // panes in one directory each get their own back. It must still exist here and not be archived.
  const left = breadcrumb?.read(cwd)
  if (left !== undefined) {
    const found = await booted.client.session.list({ q: { cwd, text: left }, limit: 50 })
    if (found.items.some((item) => item.sessionId === left && item.archived !== true)) return left
  }
  const page = await booted.client.session.list({ q: { cwd }, limit: 50 })
  const latest = page.items.find((item) => item.archived !== true)
  if (!latest) throw new CommandError(`--continue found no session in ${cwd}; run without it to start one`)
  return latest.sessionId
}

/**
 * Every flag this build cannot carry out, refused by the name the user typed and by what is missing.
 * They are named here rather than left to fail somewhere downstream because each of them fails in a
 * way nobody could act on: `--park` and `--preset --resume` used to surface as host's
 * `E_DEP_MISSING: resolveProfile cannot apply the flags layer yet` -- one string for two different
 * flags, naming an internal layer rather than either of them.
 *
 * `--model` and `--continue` used to be refused here too: `sdk`'s `Session.setModel` did not exist,
 * and neither did a session listing to continue from. Both do now: `--model` is applied in
 * `openSession` (see the call to `session.setModel(p.model)` below), `--continue` in `sessionToOpen`.
 *
 * `--preset` on its own is not here: it travels on session/new, where daemon checks it against
 * presets.allowed. It is only a resume that cannot take it, because session/load has no preset.
 */
export function refuseWhatCannotBeHonoured(p: ParsedArgs): void {
  if (!p.print && p.permission && (p.continue || resumedSessionId(p) !== undefined))
    throw new UsageError('--permission on resume requires a single print turn (-p)')
  if (p.park)
    throw new UsageError(
      '--park needs the profile flags layer, which this build does not have: run without it, or set limits."approval.park" to 1 in the profile',
    )
  if (p.preset !== undefined && (p.continue || resumedSessionId(p) !== undefined))
    throw new UsageError('--preset cannot be applied to a resumed session: session/load takes no preset')
}

async function openSession(
  booted: Booted,
  p: ParsedArgs,
  cwd: string,
  breadcrumb?: Breadcrumb,
  append?: string,
  locale = 'en',
): Promise<Session> {
  // `session/load` rather than attach: a session this daemon has not opened yet is not in its
  // registry, and attach requires one. Load opens it from the ledger and replays it, which is what
  // makes `agnes --resume <id> -p` pick up a session the previous process left behind.
  //
  // The working directory goes with it. A load also opens a session nobody has seen before, and
  // there the cwd becomes that session's own -- sdk's default empty string put every relative path
  // a tool was handed outside the workspace root, which only a resumed run against a real model
  // showed, because a unit test on either side agreed with itself.
  const resume = await sessionToOpen(booted, p, cwd, breadcrumb)
  if (resume !== undefined) {
    await refuseFusionPrimaryModelChange(booted.client, resume, p.model)
    try {
      return await booted.client.session.load(resume, {
        cwd,
        ...(p.permission ? { permission: p.permission } : {}),
      })
    } catch (error) {
      if (p.permission && (error as { code?: number })?.code === -32006)
        throw new CommandError(
          `--permission ${p.permission} was refused. Resume requires an idle, exclusively available session and a permission allowed by its original policy.`,
        )
      throw error
    }
  }
  await booted.client.workspace.add(cwd)
  const extraDirs = p.addDir
    ? await (await import('./add-dir.js')).addDirectoriesFor(booted.client, p, locale)
    : {}
  const session = await booted.client.session.new({
    cwd,
    ...extraDirs,
    ...(p.preset ? { preset: p.preset } : {}),
    ...(p.bundles ? { bundles: p.bundles } : {}),
    ...(p.permission !== undefined || !p.agent ? { permission: p.permission ?? 'default' } : {}),
    ...(p.loop ? { loop: p.loop } : {}),
    ...(p.agent ? { agent: p.agent } : {}),
    ...(append === undefined ? {} : { systemPromptAppend: append }),
    // Every `-p` run without --continue or --resume is a new conversation, as the TUI's is: a key
    // derived from the workspace would quietly carry one run's history into the next.
    sessionKey: `agnes:local:${booted.profileName}:cli:${p.loop ? 'loop' : 'session'}:${randomUUID()}`,
  })
  if (append !== undefined) {
    try {
      await verifyAppendApplied(booted.client, session.id, append)
    } catch (error) {
      await session.detach().catch(() => undefined)
      throw error
    }
  }
  return session
}

/** Resolves to true if `p` settled within `ms`, false if the deadline came first. */
function settleWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms)
    p.then(
      () => {
        clearTimeout(t)
        resolve(true)
      },
      () => {
        clearTimeout(t)
        resolve(true)
      },
    )
  })
}

// A turn that ended in `error` comes back as a thrown JSON-RPC error carrying the reason in its
// data, not as a resolved result: daemon raises TURN_ERROR rather than answering with a stop reason
// ACP has no member for. Read here so `error` reaches the exit-code table like every other reason
// instead of escaping as an unhandled stack.
function reasonFromThrow(e: unknown): TurnEndReason | null {
  const data = (e as { data?: { turnEnd?: { reason?: unknown } } } | null)?.data
  const reason = data?.turnEnd?.reason
  return typeof reason === 'string' ? (reason as TurnEndReason) : null
}

/** Only schema-owned reasons and actions are public; turn messages may contain provider logs. */
// C0 except line feed, DEL and C1: a reply cannot reach a terminal as escapes. Tab becomes spaces.
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
const TERMINAL_CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g

function errorCause(error: unknown, locale = 'en'): string {
  const help = publicErrorHelp(error, locale)
  return help ? `${help.code}: ${help.reason} ${help.action}` : ''
}

/**
 * `-p`: one prompt, one answer, one exit code.
 *
 * The order below is the whole of it and none of it is interchangeable. The session is attached
 * *before* the prompt is sent, because `events()` attaches lazily and a cursorless attach that lands
 * after the prompt subscribes from wherever the session has already got to -- every row in between
 * is gone, and a run missing its own turn/end waits forever for one. The collector is started before
 * the prompt for the same reason one rung down: the listener is registered synchronously when the
 * `for await` begins, so starting it afterwards has the same hole inside this process.
 */
export async function printTurn(booted: Booted, p: ParsedArgs, io: PrintIO, stdout: PrintOutput) {
  refuseWhatCannotBeHonoured(p)
  const caps = parseTurnCaps(p)
  const timeoutMs = parseTimeoutMs(p)
  // Both machine modes keep stderr quiet; stream-json only adds one stdout line per event.
  const machine = p.mode === 'json' || p.mode === 'stream-json'
  // Switched off before the result line so a late row cannot land after it.
  let streaming = p.mode === 'stream-json'
  const resumed = resumedSessionId(p) !== undefined || p.continue === true
  const transcript = printTranscript(streaming, (line) => stdout.write(line))
  let sessionId = resumedSessionId(p) ?? p.key ?? ''
  let lastEventSeq = 0
  if (machine)
    io.registerForcedResult?.((code) => {
      streaming = false
      const result = transcript.finish(
        { sessionId, reason: 'aborted', exitCode: code, lastSeq: lastEventSeq },
        true,
      )
      return { ...result, deadline: stdout.forceDrain(result.exitCode) }
    })

  // Before anything is sent: a schema that cannot be used is a usage error, not a failed run.
  const outputSchema = p.outputSchema === undefined ? undefined : loadOutputSchema(p.outputSchema, io.cwd)
  let signalArrived!: () => void
  const interrupted = new Promise<void>((resolve) => {
    signalArrived = () => {
      const signal = io.signal?.()
      stdout.interrupt(signal ? SIGNAL_EXIT_CODES[signal] : undefined)
      resolve()
    }
  })
  io.registerCancel?.(async () => signalArrived())
  const readBlocks = readPromptInput({
    positional: promptWords(await withPromptFile(p, io.cwd)).join(' '),
    stdin: io.stdin,
    stdinIsTTY: io.stdin.isTTY === true,
    ...(machine
      ? {}
      : {
          onWaitHint: () => {
            io.stderr.write(
              'agh: waiting for stdin to close (it is appended to the prompt); use `< /dev/null` to send the prompt alone\n',
            )
          },
        }),
  })
  const blocks: ContentBlock[] = await Promise.race([readBlocks, interrupted.then(() => [])])
  if (outputSchema) blocks.push({ type: 'text', text: schemaInstruction(outputSchema, io.locale) })
  // The ladder can only cancel a turn that exists. A signal that lands before the prompt is sent --
  // while stdin is still being read, or while the session opens -- is honoured by never sending it.
  const signalledBeforePrompt = (id = resumedSessionId(p) ?? p.key ?? ''): number | undefined => {
    const signal = io.signal?.()
    if (!signal) return undefined
    if (machine)
      return transcript.finish(
        { sessionId: id, reason: 'aborted', exitCode: SIGNAL_EXIT_CODES[signal], lastSeq: lastEventSeq },
        true,
      ).exitCode
    io.stderr.write(`agh: ${signal}; prompt not sent (exit ${SIGNAL_EXIT_CODES[signal]})\n`)
    return SIGNAL_EXIT_CODES[signal]
  }
  const early = signalledBeforePrompt()
  if (early !== undefined) return early
  // A bad flag or file is a usage error before the session exists.
  const append = await resolveAppendSystemPrompt(p, io.cwd)

  // Heterogeneous by design: a row this client dropped arrives as `kind: 'invalid-event'` from sdk
  // itself, a daemon notice arrives with the daemon's own kind. Discriminating on `kind` is the only
  // way to tell them apart, and the first of them is exactly the explanation for an answer that
  // never printed -- so it goes to stderr whether or not anyone is watching a terminal.
  const offNotice = booted.client.on('notice', (payload) => {
    const kind = (payload as { kind?: unknown } | null)?.kind
    io.stderr.write(`agh: notice ${typeof kind === 'string' ? kind : 'unknown'}\n`)
  })

  try {
    await requireTurnCaps(booted.client, caps)
    Object.assign(caps, await timeLimitCap(booted.client, timeoutMs))
    const session = await openSession(booted, p, io.cwd, io.breadcrumb, append, io.locale)
    sessionId = session.id
    io.breadcrumb?.write(session.id, io.cwd)
    stdout.announceSession(session.id, io.stderr)
    // Before the model switch, attach and the one prompt: the agent never sees a tool the user took away.
    if (p.toolFilter) await applyToolFilter(session, p.toolFilter)
    // Before attach/prompt, not after: setModel takes effect for the next request onward, so it has
    // to land before the one prompt this invocation is about to send, not race it.
    if (p.model) await session.setModel(p.model)
    io.registerCancel?.(async () => {
      signalArrived()
      await session.cancel()
    })
    // A log begins with the row that says which preset, build and system prompt the rows after it belong
    // to. The attach replays the ledger before it answers, so only a listener already there gets these
    // rows. A new session's log is its whole ledger; of an earlier session it shows that one row, which
    // for a fork is its own and not the one of its source.
    let firstRows: EventEnvelope[] = []
    const keepFirstRows: Parameters<typeof session.listeners.add>[0] = (_method, params, meta) => {
      const event = params.event as EventEnvelope | undefined
      if (event?.type === 'session/start') firstRows = []
      else if (!event || resumed) return
      firstRows.push({ ...event, _meta: meta } as EventEnvelope)
    }
    if (streaming) session.listeners.add(keepFirstRows)
    try {
      await session.attach({ filter: { acpUpdates: false } })
    } finally {
      session.listeners.delete(keepFirstRows)
    }
    // Everything at or below this is history: a fresh session has its session/start row, and a
    // resumed one replays its whole transcript through the same attach. Without the watermark the
    // collector would stop on a turn/end from a turn that ended yesterday.
    lastEventSeq = session.lastServerSeq
    // runPrint does not await again before session.prompt: a signal from here on goes to the cancel
    // registered above rather than to this check.
    const opening = signalledBeforePrompt(session.id)
    if (opening !== undefined) return opening

    // toolUseId -> name (from tool/call), and effectId -> toolUseId (from effect/intent, only
    // when it names a tool effect) -- effect/settled carries duration but only effectId, so this
    // is the join that gets a name and a duration onto the same printed line.
    const toolNames = new Map<string, string>()
    const toolEffects = new Map<string, string>()
    let ended: EventEnvelope | undefined
    const openTickets = new Set<string>()
    const answer = collectPrintAnswer()
    let sawToken = false
    let writing: Promise<void> | undefined
    const ledger = session.events()[Symbol.asyncIterator]()
    const collector = (async () => {
      for (const row of firstRows) await stdout.write(cliEventLine(row))
      for await (const e of { [Symbol.asyncIterator]: () => ledger }) {
        if (e.seq <= lastEventSeq) continue
        lastEventSeq = e.seq
        if (!sawToken && (e.type === 'assistant/output' || e.type === 'assistant/message')) {
          sawToken = true
          timingMark('first-token')
        }
        if (e.type === 'turn/end') ended = e
        answer.observe(e)
        if (e.type === 'decision/state') {
          const id = (e.data as { handle?: { id?: string } })?.handle?.id
          if (id) {
            openTickets.delete(id)
            if (findParkedTicket([e])) openTickets.add(id)
          }
        }
        transcript.observe(e)
        // Pull the next cursor only once this frame has drained.
        if (streaming) {
          writing = stdout.write(cliEventLine(e))
          await writing
          writing = undefined
        }
        if (!machine) {
          if (e.type === 'tool/call') {
            const call = e.data as ToolCall
            toolNames.set(call.toolUseId, call.name)
            io.stderr.write(`- tool ${call.name}\n`)
          } else if (e.type === 'effect/intent') {
            const intent = e.data as EffectIntent
            if (intent.kind === 'tool' && intent.tool) toolEffects.set(intent.effectId, intent.tool.toolUseId)
          } else if (e.type === 'effect/settled') {
            const settled = e.data as EffectSettled
            const toolUseId = toolEffects.get(settled.effectId)
            const name = toolUseId !== undefined ? toolNames.get(toolUseId) : undefined
            toolEffects.delete(settled.effectId)
            if (toolUseId !== undefined) toolNames.delete(toolUseId)
            if (name !== undefined) {
              const duration = settled.durationMs !== undefined ? ` · ${settled.durationMs}ms` : ''
              io.stderr.write(`- tool ${name} · ${settled.outcome}${duration}\n`)
            }
          }
        }
        if (e.type === 'turn/end') break
      }
    })()

    // The deadline starts with the prompt and uses the same cancel a signal does. Whether it fired is
    // remembered here because the turn itself only reports `aborted`.
    let timedOut = false
    const deadline =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            stdout.interrupt(ExitCode.TIMEOUT)
            timedOut = true
            void session.cancel().catch(() => undefined)
          }, timeoutMs)
    let outcome: Outcome
    let threw = false
    let thrownError: TurnExit['turnError']
    try {
      // Nobody attends a -p run, so its turn offers no tool that waits on a person (see headless.md).
      const r = await Promise.race([
        promptWithPolicy(session, blocks, {
          ...caps,
          unattended: true,
          unattendedApproval: 'refuse',
          ...(caps.maxSteps === undefined ? {} : { wrapUpOnMaxSteps: true }),
          ...(caps.timeLimitMs === undefined ? {} : { hardTimeLimit: true }),
        }),
        stdout.failed.then((error) => {
          throw error
        }),
        interrupted.then(() => ({
          reason: 'aborted' as const,
          lastSeq: session.lastSeq,
          credits: undefined,
          error: undefined,
        })),
      ])
      thrownError = r.error
      outcome = { reason: r.reason, lastSeq: r.lastSeq, ...(r.credits ? { credits: r.credits } : {}) }
    } catch (e) {
      const reason = reasonFromThrow(e)
      if (!reason) {
        void session.cancel().catch(() => {})
        void ledger.return?.().catch(() => {})
        if (!machine) throw e
      }
      threw = true
      thrownError = (e as { data?: { error?: TurnExit['turnError'] } }).data?.error
      outcome = { reason: reason ?? 'error', lastSeq: session.lastSeq }
    } finally {
      clearTimeout(deadline)
    }
    io.registerCancel?.(async () => signalArrived())
    let drained: boolean
    do {
      if (writing) await writing
      drained = await settleWithin(collector, threw ? ERROR_DRAIN_MS : DRAIN_MS)
    } while (!drained && writing)
    if (!drained) await ledger.return?.()
    if (!drained && !threw)
      io.stderr.write(
        `agh: no turn/end row arrived within ${DRAIN_MS} ms; the reason below is the one the reply carried\n`,
      )

    // A private host has nobody to hand the session to; it keeps the jobs itself as it closes.
    if (p.keepBackgroundJobs && !p.standalone) {
      let detached = false
      await settleWithin(
        session.detach().then(() => {
          detached = true
        }),
        DRAIN_MS,
      )
      if (!detached)
        io.stderr.write('agh: session detach was not confirmed; check the daemon for background jobs\n')
    }

    // The ledger row wins over what the response implied. sdk derives the reason from the terminal
    // notification if it has already arrived and otherwise falls back to the ACP stop reason, which
    // is coarser: end_turn reads as `completed` for a turn that actually parked, was blocked, or ran
    // out of budget. Whether the notification beat the reply is a property of the transport, so the
    // exit code is taken from the row itself once the drain above has waited for it.
    const rowReason = (ended?.data as { reason?: unknown } | null)?.reason
    const reason = typeof rowReason === 'string' ? (rowReason as TurnEndReason) : outcome.reason
    // Same reading for the position: sdk reports the session's own `seq`, which is behind whenever
    // the row had not landed by the time the reply did.
    const lastSeq = Math.max(lastEventSeq, outcome.lastSeq)
    // A signal decides the code, whatever the turn reported. Not only when the turn came back
    // `aborted`: a cancel is a request, so the turn can finish first and report `completed`, and a
    // caller that sent SIGTERM being told 0 is the one answer that hides what happened. The ladder
    // leaves with this same number by its own route, so the two cannot disagree -- which they did
    // while `aborted` was pinned to 130 and a SIGTERM raced it.
    const signal = io.signal?.()
    const turnError = (ended?.data as { error?: { code?: unknown } } | null)?.error ?? thrownError
    let exitCode: number = resolveTurnExitCode({ reason, timedOut, signal, turnError })
    if (exitCode === ExitCode.TIMEOUT)
      io.stderr.write(
        p.timeout
          ? `agh: timeout after ${p.timeout}s; turn cancelled (exit ${ExitCode.TIMEOUT})\n`
          : `agh: turn deadline reached (exit ${ExitCode.TIMEOUT})\n`,
      )
    const ticket = reason === 'parked' ? [...openTickets].at(-1) : undefined
    const reviewHelp = reason === 'blocked' ? publicErrorHelp(turnError, io.locale) : undefined
    const reviewCode =
      reviewHelp &&
      [
        'COMPLETION_REVIEW_REQUEST_LIMIT',
        'COMPLETION_REVIEW_TIME_LIMIT',
        'COMPLETION_REVIEW_UNAVAILABLE',
      ].includes(reviewHelp.code)
        ? reviewHelp.code
        : undefined
    const errorCode =
      exitCode === ExitCode.TIMEOUT
        ? 'TIMEOUT'
        : reason === 'error'
          ? (turnError as { code?: unknown } | undefined)?.code
          : reviewCode
    const closeCode = (turnError as { closeError?: { code?: unknown } } | undefined)?.closeError?.code
    const safeCloseCode =
      typeof closeCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(closeCode) ? closeCode : undefined
    const text = answer.text(reviewCode !== undefined)
    // Only a turn that completed is checked; any other ending keeps its own code and prints as before.
    const structured =
      outputSchema && exitCode === ExitCode.OK ? checkStructured(text, outputSchema) : undefined
    if (structured && !structured.ok) {
      exitCode = ExitCode.SCHEMA_MISMATCH
      for (const line of structured.errors) io.stderr.write(`agh: output schema: ${line}\n`)
    }
    streaming = false
    if (p.outputFile !== undefined) {
      try {
        // A checkout can commit the output name as a symlink to a file the run may write, and the
        // reply can carry secrets: never follow a link, and create the file private.
        await writeFile(
          resolve(io.cwd, p.outputFile),
          structured?.ok ? `${JSON.stringify(structured.value)}\n` : text ? `${text}\n` : '',
          {
            flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
            mode: 0o600,
          },
        )
      } catch (e) {
        throw new CommandError(`--output-file ${p.outputFile}: ${(e as Error).message}`)
      }
    }
    if (machine) {
      const terminalSignal = io.signal?.()
      const result = transcript.finish(
        {
          sessionId: session.id,
          reason: terminalSignal ? 'aborted' : reason,
          exitCode: terminalSignal ? SIGNAL_EXIT_CODES[terminalSignal] : exitCode,
          lastSeq,
          ...(outcome.credits ? { credits: outcome.credits } : {}),
          ...(ticket ? { ticket } : {}),
          // A turn can end in `error` with no turn/end row behind it; the code is what a wrapper has.
          ...(typeof errorCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(errorCode)
            ? {
                error: { code: errorCode, ...(safeCloseCode ? { closeError: { code: safeCloseCode } } : {}) },
              }
            : {}),
          text,
          ...(structured?.ok ? { structured: structured.value } : {}),
        },
        !!terminalSignal ||
          timedOut ||
          reason === 'error' ||
          reason === 'aborted' ||
          reason === 'interrupted',
      )
      await result.written
      exitCode = result.exitCode
    } else if (reason === 'parked') {
      stdout.write(`parked ticket=${ticket ?? '?'} session=${session.id}\n`)
    } else if (structured?.ok) {
      stdout.write(`${JSON.stringify(structured.value)}\n`)
    } else if (text) {
      // A terminal would act on escapes in the reply (clipboard writes, title, repaint); a pipe gets
      // the reply byte for byte.
      stdout.write(
        `${io.stdout.isTTY ? text.replace(TERMINAL_CONTROL, (c) => (c === '\t' ? '    ' : '')) : text}\n`,
      )
    }
    // The reason word on every non-zero exit, in text mode as well as json. `blocked` and `budget`
    // share exit 4 by design and want opposite remediations -- raise the budget and retry, or never
    // retry at all -- so a wrapper reading the integer alone either retries forever or gives up on a
    // turn that would have succeeded. The word is what tells them apart. An `error` turn also names
    // its cause: without it the caller cannot tell a bad key from an unknown model from an outage.
    if (
      exitCode !== 0 &&
      exitCode !== ExitCode.SCHEMA_MISMATCH &&
      exitCode !== ExitCode.TIMEOUT &&
      !machine
    ) {
      const cause = errorCause(turnError, io.locale)
      io.stderr.write(
        `agh: ${signal ? `${signal}; ` : ''}turn ended: ${reason} (exit ${exitCode})${cause ? `: ${cause}` : ''}${safeCloseCode ? `; terminal close failed: ${safeCloseCode}` : ''}\n`,
      )
    }
    if (machine && reviewCode)
      io.stderr.write(`agh: turn ended: ${reason} (exit ${exitCode}): ${errorCause(turnError, io.locale)}\n`)
    return exitCode
  } finally {
    offNotice()
  }
}
