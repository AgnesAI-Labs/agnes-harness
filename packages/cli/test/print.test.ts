import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import type { EventEnvelope } from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/args.js'
import { installSignalLadder } from '../src/boot/signals.js'
import type { SignalName } from '../src/errors.js'
import { cliResultLine, findParkedTicket, lastAssistantText } from '../src/modes/result-line.js'
import { runPrint } from '../src/run-print.js'
import type { Booted } from '../src/types.js'
import { FAKE_SESSION_ID, type FakeEndpoint, runtimeWithPreset, scriptedEndpoint } from './fake-endpoint.js'

async function booted(ep: FakeEndpoint = scriptedEndpoint()): Promise<Booted> {
  const client = createClient({ transport: { kind: 'inproc', endpoint: ep }, journal: memoryJournal() })
  return {
    client,
    profileName: 'local-dev',
    resolvedProfileHash: 'h',
    bootMs: 1,
    form: 'local',
    close: () => client.close(),
  }
}

function io(o: { stderrTTY?: boolean; stdoutTTY?: boolean; stdin?: string } = {}) {
  const stdout = Object.assign(new PassThrough(), { isTTY: o.stdoutTTY ?? false })
  const stderr = Object.assign(new PassThrough(), { isTTY: o.stderrTTY ?? false })
  let out = ''
  let err = ''
  stdout.on('data', (b: Buffer) => {
    out += String(b)
  })
  stderr.on('data', (b: Buffer) => {
    err += String(b)
  })
  const stdin =
    o.stdin === undefined
      ? Object.assign(Readable.from([]), { isTTY: true })
      : Object.assign(Readable.from([Buffer.from(o.stdin)]), { isTTY: false })
  return { stdout, stderr, stdin, cwd: '/w', out: () => out, err: () => err }
}

const sessionStart = {
  key: FAKE_SESSION_ID,
  resolvedProfileHash: 'h',
  preset: 'standard',
  agnesVersion: '0.1.0',
  commit: 'a'.repeat(40),
}

/** The session events of a stream-json log, without its result line. */
const streamed = (out: string): EventEnvelope[] =>
  out
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
    .flatMap((line) => (line.schema === 'agnes-cli-event/v1' ? [line.event] : []))

describe('runPrint in text mode', () => {
  it.each([
    'COMPLETION_REVIEW_REQUEST_LIMIT',
    'COMPLETION_REVIEW_TIME_LIMIT',
    'COMPLETION_REVIEW_UNAVAILABLE',
  ])('retains the candidate and safe blocked reason in every print format (%s)', async (code) => {
    const candidate = 'candidate result\n[report](artifacts/report.txt)'
    for (const tail of ['empty', 'tool_use', 'max_tokens', 'refusal', 'error'] as const)
      for (const mode of ['text', 'json', 'stream-json'])
        for (const locale of ['en', 'zh-CN']) {
          const o = { ...io(), locale }
          const ep = scriptedEndpoint({
            reason: 'blocked',
            reply: candidate,
            trailingEmptyAssistant: true,
            ...(tail === 'empty'
              ? {}
              : { trailingAssistantText: 'Checking the remaining item.', trailingAssistantStopReason: tail }),
            turnEndError: { code, message: 'private implementation detail' },
          })
          expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', mode]), o)).toBe(4)
          if (mode === 'text') expect(o.out()).toBe(`${candidate}\n`)
          else {
            const line = JSON.parse(o.out().trim().split('\n').at(-1)!)
            expect(line).toMatchObject({
              reason: 'blocked',
              exitCode: 4,
              error: { code },
              text: candidate,
            })
            expect(line.error).toEqual({ code })
          }
          expect(o.err()).toContain(code)
          expect(o.err()).toContain(locale === 'en' ? 'Additional completion review' : '附加核对')
          expect(o.err()).not.toContain('private')
        }
  })
  it.each(['text', 'json', 'stream-json'])(
    'retains visible review text when older events have no completed candidate (%s)',
    async (mode) => {
      const o = io()
      const ep = scriptedEndpoint({
        reason: 'blocked',
        reply: 'earlier progress',
        replyStopReason: 'tool_use',
        trailingAssistantText: 'latest visible text',
        turnEndError: { code: 'COMPLETION_REVIEW_TIME_LIMIT', message: 'private' },
      })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', mode]), o)).toBe(4)
      if (mode === 'text') expect(o.out()).toBe('latest visible text\n')
      else
        expect(JSON.parse(o.out().trim().split('\n').at(-1)!)).toMatchObject({
          text: 'latest visible text',
          reason: 'blocked',
          error: { code: 'COMPLETION_REVIEW_TIME_LIMIT' },
        })
    },
  )
  it.each(['text', 'json', 'stream-json'])(
    'preserves ordinary blocked selection of nonempty tool progress (%s)',
    async (mode) => {
      const o = io()
      const ep = scriptedEndpoint({
        reason: 'blocked',
        reply: 'candidate',
        trailingAssistantText: 'existing progress',
      })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', mode]), o)).toBe(4)
      if (mode === 'text') expect(o.out()).toBe('existing progress\n')
      else
        expect(JSON.parse(o.out().trim().split('\n').at(-1)!)).toMatchObject({
          text: 'existing progress',
          reason: 'blocked',
          exitCode: 4,
        })
    },
  )
  it('finishes a streamed turn after the source releases each drained envelope', async () => {
    const b = await booted(scriptedEndpoint({ reply: 'retained result' }))
    const session = await b.client.session.new({ cwd: '/w' })
    vi.spyOn(b.client.session, 'new').mockResolvedValue(session)
    const events = session.events.bind(session)
    vi.spyOn(session, 'events').mockImplementation((options) => ({
      async *[Symbol.asyncIterator]() {
        for await (const event of events(options)) {
          const { proxy, revoke } = Proxy.revocable(event, {})
          yield proxy
          revoke()
        }
      },
    }))
    const o = io()
    expect(await runPrint(b, parseArgs(['-p', 'q', '--mode=stream-json']), o)).toBe(0)
    expect(JSON.parse(o.out().trimEnd().split('\n').at(-1)!)).toMatchObject({
      v: 'agnes-cli-result/v1',
      reason: 'completed',
      text: 'retained result',
    })
  })
  it('drains the final JSON frame even when stdout is below its high water mark', async () => {
    let release!: () => void
    let text = ''
    let notifyWriting!: () => void
    const writing = new Promise<void>((resolve) => {
      notifyWriting = resolve
    })
    const stdout = new Writable({
      write(chunk, _encoding, callback) {
        text += chunk.toString()
        release = callback
        notifyWriting()
      },
    })
    let finished = false
    const result = runPrint(await booted(), parseArgs(['-p', 'q', '--mode', 'json']), {
      ...io(),
      stdout,
    }).finally(() => {
      finished = true
    })
    await writing
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(finished).toBe(false)
    release()
    expect(await result).toBe(0)
    expect(JSON.parse(text)).toMatchObject({ v: 'agnes-cli-result/v1', exitCode: 0 })
  })

  it.each(['json', 'stream-json'])(
    'terminates a stalled %s output and reports incomplete delivery',
    async (mode) => {
      let entered!: () => void
      const writing = new Promise<void>((resolve) => {
        entered = resolve
      })
      const stdout = new Writable({
        write() {
          entered()
        },
      })
      const host = await booted()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const run = runPrint(host, parseArgs(['-p', 'q', '--mode', mode]), { ...io(), stdout })
        const result = expect(run).rejects.toThrow(/stdout.*incomplete/)
        await writing
        await vi.advanceTimersByTimeAsync(10_000)
        await result
      } finally {
        vi.useRealTimers()
      }
    },
  )
  it('interrupts an in-flight final frame when the caller cancels during drain', async () => {
    let entered!: () => void, cancel!: () => Promise<void>
    const writing = new Promise<void>((resolve) => {
      entered = resolve
    })
    const stdout = new Writable({
      write() {
        entered()
      },
    })
    const run = runPrint(await booted(), parseArgs(['-p', 'q', '--mode', 'json']), {
      ...io(),
      stdout,
      registerCancel: (callback) => {
        cancel = callback
      },
    })
    const result = expect(run).rejects.toThrow(/stdout.*incomplete/)
    await writing
    await cancel()
    await result
  })
  it('drains slow streaming output in order even when the pipe exceeds the ledger idle deadline', async () => {
    const lines: string[] = []
    const stdout = new Writable({
      write(chunk, _encoding, done) {
        lines.push(chunk.toString())
        setTimeout(done, lines.length === 2 ? 1200 : 1)
      },
    })
    const streams = io()
    expect(
      await runPrint(await booted(), parseArgs(['-p', 'q', '--mode', 'stream-json']), { ...streams, stdout }),
    ).toBe(0)
    const frames = lines.map((line) => JSON.parse(line))
    expect(frames.at(-1)).toMatchObject({ v: 'agnes-cli-result/v1' })
    const sequences = frames.slice(0, -1).map((frame) => frame.event.seq)
    expect(sequences).toEqual(Array.from({ length: sequences.length }, (_, i) => sequences[0] + i))
    expect(frames.at(-2)?.event.type).toBe('turn/end')
    expect(streams.err()).not.toContain('no turn/end')
  })
  it('finishes cleanly when a stream-json reader closes its pipe', async () => {
    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error('pipe closed'), { code: 'EPIPE' }))
      },
    })
    expect(
      await runPrint(await booted(), parseArgs(['-p', 'q', '--mode', 'stream-json']), { ...io(), stdout }),
    ).toBe(0)
  })
  it('reports a server-side deadline through the final machine result', async () => {
    const ep = scriptedEndpoint({
      reason: 'aborted',
      turnEndError: { code: 'TIMEOUT', message: 'Turn deadline reached' },
    })
    const o = io()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', 'json']), o)).toBe(124)
    expect(JSON.parse(o.out())).toMatchObject({
      error: { code: 'TIMEOUT' },
      reason: 'aborted',
      exitCode: 124,
    })
  })
  it('uses the typed timeout on the ACP reply when no terminal row arrives', async () => {
    const ep = scriptedEndpoint()
    ep.on('session/prompt', () => ({
      stopReason: 'cancelled',
      _meta: { 'ai.agnes.harness.turnError': { code: 'TIMEOUT', message: 'deadline reached' } },
    }))
    const o = io()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', 'json']), o)).toBe(124)
    expect(JSON.parse(o.out())).toMatchObject({
      reason: 'aborted',
      error: { code: 'TIMEOUT' },
      exitCode: 124,
    })
  })

  it('prints the last assistant text and identifies the session on stderr', async () => {
    const o = io()
    const code = await runPrint(
      await booted(scriptedEndpoint({ reply: 'answer 42' })),
      parseArgs(['-p', 'q']),
      o,
    )
    expect(code).toBe(0)
    expect(o.out()).toBe('answer 42\n')
    expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
  })

  it('detaches from the durable session after a headless run that keeps background jobs', async () => {
    const ep = scriptedEndpoint()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'serve', '--keep-background-jobs']), io())).toBe(
      0,
    )
    expect(ep.calls).toContainEqual(
      expect.objectContaining({
        method: '_agnes/v1/session.detach',
        params: { sessionId: FAKE_SESSION_ID },
      }),
    )
    // A home that goes with the run has nowhere to keep them, and only a print run ends by itself.
    for (const argv of [['-p', '--ephemeral'], ['-p', '--standalone', '--ephemeral'], ['--standalone']])
      expect(() => parseArgs([...argv, '--keep-background-jobs']), argv.join(' ')).toThrow(
        '--keep-background-jobs',
      )
  })

  it('leaves the session to the private host, which keeps the jobs, instead of detaching from it', async () => {
    const ep = scriptedEndpoint()
    const o = io()
    const argv = ['-p', 'serve', '--standalone', '--keep-background-jobs']
    expect(await runPrint(await booted(ep), parseArgs(argv), o)).toBe(0)
    expect(ep.calls.map((c) => c.method)).not.toContain('_agnes/v1/session.detach')
    expect(o.err()).not.toContain('detach')
  })

  it.each(['success', 'failure', 'timeout', 'signal'])(
    'writes one consistent result after detach %s',
    async (mode) => {
      const ep = scriptedEndpoint()
      const o = io()
      let atDetach: string | undefined
      let signal: SignalName | undefined
      ep.on('_agnes/v1/session.detach', async () => {
        atDetach = o.out()
        if (mode === 'signal') signal = 'SIGTERM'
        if (mode === 'failure') throw new Error('refused')
        if (mode === 'timeout') return new Promise(() => {})
        return {}
      })
      const code = await runPrint(
        await booted(ep),
        parseArgs(['-p', 'q', '--mode', 'json', '--keep-background-jobs']),
        { ...o, signal: () => signal },
      )
      expect(atDetach).toBe('')
      expect(JSON.parse(o.out())).toMatchObject({ reason: signal ? 'aborted' : 'completed', exitCode: code })
      expect(code).toBe(signal ? 143 : 0)
      expect(o.err().includes('detach was not confirmed')).toBe(mode === 'failure' || mode === 'timeout')
    },
  )

  it('keeps escapes in the reply away from a terminal, and passes them through a pipe', async () => {
    const reply = 'ok\x1b]52;c;cm0gLXJm\x07\x1b[2Jdone'
    const tty = io({ stdoutTTY: true })
    await runPrint(await booted(scriptedEndpoint({ reply })), parseArgs(['-p', 'q']), tty)
    expect(tty.out()).toBe('ok]52;c;cm0gLXJm[2Jdone\n')
    const pipe = io()
    await runPrint(await booted(scriptedEndpoint({ reply })), parseArgs(['-p', 'q']), pipe)
    expect(pipe.out()).toBe(`${reply}\n`)
  })

  it('joins a multi-word prompt rather than sending only the first word', async () => {
    const ep = scriptedEndpoint()
    await runPrint(await booted(ep), parseArgs(['-p', 'what', 'is', 'six', 'times', 'seven']), io())
    const prompt = ep.calls.find((c) => c.method === 'session/prompt')?.params as {
      prompt: Array<{ text: string }>
      _meta?: Record<string, unknown>
    }
    expect(prompt.prompt).toEqual([{ type: 'text', text: 'what is six times seven' }])
    // Nobody can answer a -p run: its one prompt says so, and the daemon withholds human-waiting tools.
    expect(prompt._meta).toEqual({ 'ai.agnes.harness': { unattended: true, unattendedApproval: 'refuse' } })
  })

  it('takes the prompt off a pipe when there is no positional', async () => {
    const ep = scriptedEndpoint()
    await runPrint(await booted(ep), parseArgs(['-p']), io({ stdin: 'from the pipe' }))
    const prompt = ep.calls.find((c) => c.method === 'session/prompt')?.params as {
      prompt: Array<{ text: string }>
    }
    expect(prompt.prompt).toEqual([{ type: 'text', text: 'from the pipe' }])
  })

  it('--prompt-file sends the request --prompt "$(cat file)" sends, and refuses a file it will not read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-prompt-file-'))
    try {
      // Command substitution drops every trailing newline and nothing else; so does the file form.
      const text = '- task with a leading dash\n\n  indented line, then server.py \n'
      writeFileSync(join(dir, 'task.txt'), `${text}\n\n`)
      const sent = async (argv: string[]) => {
        const ep = scriptedEndpoint()
        expect(await runPrint(await booted(ep), parseArgs(argv), { ...io(), cwd: dir })).toBe(0)
        return ep.calls.find((c) => c.method === 'session/prompt')?.params as { prompt: unknown }
      }
      const fromFile = await sent(['-p', '--prompt-file', 'task.txt'])
      expect(fromFile.prompt).toEqual([{ type: 'text', text: text.slice(0, -1) }])
      expect(fromFile).toEqual(await sent(['-p', '--prompt', text.slice(0, -1)]))

      symlinkSync(join(dir, 'task.txt'), join(dir, 'link.txt'))
      for (const file of ['link.txt', 'missing.txt', '.']) {
        const ep = scriptedEndpoint()
        const e = await runPrint(await booted(ep), parseArgs(['-p', '--prompt-file', file]), {
          ...io(),
          cwd: dir,
        }).catch((x: unknown) => x)
        expect(e, file).toMatchObject({ name: 'UsageError', code: 2 })
        expect(
          ep.calls.map((c) => c.method),
          file,
        ).not.toContain('session/new')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // A positional prompt plus a stdin that never closes is a silent hang; text mode says why on
  // stderr, the machine modes keep stderr quiet by contract.
  it.each([
    ['text', true],
    ['json', false],
    ['stream-json', false],
  ])('says it is waiting for stdin to close in %s mode: %s', async (mode, hinted) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const open = Object.assign(new PassThrough(), { isTTY: false })
      const o = { ...io(), stdin: open }
      const args = mode === 'text' ? ['-p', 'hello'] : ['-p', 'hello', '--mode', mode]
      const run = runPrint(await booted(), parseArgs(args), o)
      await vi.advanceTimersByTimeAsync(3000)
      expect(o.err().includes('agh: waiting for stdin to close')).toBe(hinted)
      vi.useRealTimers()
      open.end()
      await run
      expect(o.err().split('waiting for stdin').length - 1).toBe(hinted ? 1 : 0)
    } finally {
      vi.useRealTimers()
    }
  })

  // The correctness requirement, asserted on the endpoint's own record: a cursorless attach that
  // lands after the prompt subscribes from wherever the session already got to, so every row of the
  // turn in between is lost -- which presents as a run that never prints and never exits.
  it('attaches before it prompts, so no row of the turn can fall between the two', async () => {
    const ep = scriptedEndpoint()
    await runPrint(await booted(ep), parseArgs(['-p', 'q']), io())
    const methods = ep.calls.map((c) => c.method)
    expect(methods.indexOf('_agnes/v1/session.attach')).toBeGreaterThan(methods.indexOf('session/new'))
    expect(methods.indexOf('_agnes/v1/session.attach')).toBeLessThan(methods.indexOf('session/prompt'))
  })

  it('reports the confirmed resume cursor when interrupted during attach before prompting', async () => {
    let signal: SignalName | undefined
    const ep = scriptedEndpoint({ history: 'previous answer' }).on('_agnes/v1/session.attach', () => {
      signal = 'SIGTERM'
      return { generation: 1, lastSeq: 3, resolvedProfileHash: 'h' }
    })
    const streams = io()
    const b = await booted(ep)
    try {
      const code = await runPrint(b, parseArgs(['--resume', FAKE_SESSION_ID, '-p', 'q', '--mode=json']), {
        ...streams,
        signal: () => signal,
      })
      expect(code).toBe(143)
      expect(JSON.parse(streams.out())).toMatchObject({
        sessionId: FAKE_SESSION_ID,
        reason: 'aborted',
        exitCode: code,
        lastSeq: 3,
      })
      expect(ep.calls.some((call) => call.method === 'session/prompt')).toBe(false)
    } finally {
      await b.close()
    }
  })

  it.each(['attach', 'setModel'])(
    'writes one aborted result when signalled twice during %s',
    async (wait) => {
      let notifyEntered!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => {
        notifyEntered = resolve
      })
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      const ep = scriptedEndpoint().on(`_agnes/v1/session.${wait}`, async () => {
        notifyEntered()
        await released
        return wait === 'attach'
          ? { generation: 1, lastSeq: 0, resolvedProfileHash: 'h' }
          : { effectiveFromSeq: 1 }
      })
      const o = io()
      const b = await booted(ep)
      const flags = wait === 'attach' ? [] : ['--model', 'primary=r/m']
      let signal: SignalName | undefined
      let cancel!: () => Promise<void>
      let force: (code: number) => void = () => {}
      const run = runPrint(b, parseArgs(['-p', 'q', '--mode=stream-json', ...flags]), {
        ...o,
        signal: () => signal,
        registerCancel: (fn) => {
          cancel = fn
        },
        registerForcedResult: (fn) => {
          force = fn
        },
      })
      const proc = new EventEmitter()
      const off = installSignalLadder(
        {
          cancel: () => cancel(),
          close: async () => {
            await run
          },
        },
        {
          proc,
          graceMs: 5000,
          exit: (code) => force(code),
          onSignal: (s) => {
            signal = s
          },
        },
      )
      try {
        await entered
        proc.emit('SIGTERM')
        proc.emit('SIGTERM')
        await vi.waitFor(() => expect(o.out()).toContain('agnes-cli-result/v1'))
        const forced = o.out()
        expect(JSON.parse(forced)).toMatchObject({
          sessionId: FAKE_SESSION_ID,
          reason: 'aborted',
          exitCode: 143,
        })
        release()
        expect(await run).toBe(143)
        expect(o.out()).toBe(forced)
        expect(ep.calls.some((call) => call.method === 'session/prompt')).toBe(false)
      } finally {
        release()
        off()
        await run.catch(() => undefined)
        await b.close()
      }
    },
  )

  it.each([130, 143])(
    'drains the observed call and one synthetic receipt before forced exit %d',
    async (code) => {
      const output = io()
      let finish!: (exitCode: number) => { written: Promise<void> }
      let delivered: Promise<void> | undefined
      output.stdout.on('data', (bytes: Buffer) => {
        if (String(bytes).includes('"type":"tool/call"')) delivered = finish(code).written
      })
      const ep = scriptedEndpoint({ toolCall: { toolUseId: 'pending', name: 'read' } })
      await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode=stream-json']), {
        ...output,
        registerForcedResult: (fn) => {
          finish = fn
        },
      })
      await delivered
      const rows = output
        .out()
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(rows.map((row) => row.event?.type ?? row.v)).toEqual([
        'turn/start',
        'tool/call',
        'tool/result',
        'agnes-cli-result/v1',
      ])
      expect(rows[2].event).toMatchObject({
        sourceEventSeqs: [rows[1].event.seq],
        data: { toolUseId: 'pending', isError: true, aborted: true },
      })
      expect(rows[3]).toMatchObject({ reason: 'aborted', exitCode: code, lastSeq: rows[1].event.seq })
    },
  )

  it('a parked turn exits 3, prints the ticket, and names the reason on stderr', async () => {
    const o = io()
    const ep = scriptedEndpoint({ reason: 'parked', parkedTicket: 'tk-123' })
    // No `--park` on the command line: that flag is refused by name below, because host cannot
    // apply the profile layer it would have travelled in. A turn parks because the profile says to.
    const code = await runPrint(await booted(ep), parseArgs(['-p', 'rm tmp']), o)
    expect(code).toBe(3)
    expect(o.out()).toBe(`parked ticket=tk-123 session=${FAKE_SESSION_ID}\n`)
    expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\nagh: turn ended: parked (exit 3)\n`)
  })

  // The whole table, under both arrival orders. The second one matters more than it looks: with the
  // rows behind the reply, sdk has no terminal notification to read when it answers and falls back
  // to the ACP stop reason -- which is `end_turn` for every one of these -- so anything reading the
  // reason off the reply reports `completed` and exit 0 for a turn that was blocked or out of
  // budget. runPrint waits for the row and takes the reason from it, which is why both columns
  // agree. The ruling behind the stderr word: blocked and budget share exit 4 and want opposite
  // remediations, and the integer cannot tell them apart.
  describe.each([
    ['rows before the reply', false],
    ['rows after the reply', true],
  ])('%s', (_name, rowsAfterReply) => {
    it.each([
      ['budget', 4],
      ['blocked', 4],
      ['max_steps', 5],
      ['aborted', 130],
      ['interrupted', 1],
      ['error', 1],
    ])('a turn ending in %s exits %d and prints the reason word on stderr', async (reason, code) => {
      const o = io()
      const ep = scriptedEndpoint({ reason, rowsAfterReply })
      const got = await runPrint(await booted(ep), parseArgs(['-p', 'q']), o)
      expect(got).toBe(code)
      expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\nagh: turn ended: ${reason} (exit ${code})\n`)
    })

    it('a completed turn exits 0 and prints no reason word', async () => {
      const o = io()
      const ep = scriptedEndpoint({ reason: 'completed', reply: 'done', rowsAfterReply })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q']), o)).toBe(0)
      expect(o.out()).toBe('done\n')
      expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
    })

    it('a parked turn exits 3 with its ticket', async () => {
      const o = io()
      const ep = scriptedEndpoint({ reason: 'parked', parkedTicket: 'tk-7', rowsAfterReply })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q']), o)).toBe(3)
      expect(o.out()).toBe(`parked ticket=tk-7 session=${FAKE_SESSION_ID}\n`)
    })

    it.each(['json', 'stream-json'])(
      'a forced exit writes one aborted result line, and the %s run then writes nothing after it',
      async (mode) => {
        const o = io()
        const forced: Array<(code: number) => void> = []
        const code = await runPrint(
          await booted(scriptedEndpoint({ rowsAfterReply })),
          parseArgs(['-p', 'q', '--mode', mode]),
          {
            ...o,
            registerForcedResult: (write) => {
              forced.push(write)
              write(143)
              write(143)
            },
          },
        )
        expect(code).toBe(143)
        expect(forced).toHaveLength(1)
        const lines = o.out().trimEnd().split('\n')
        expect(lines).toHaveLength(1)
        expect(JSON.parse(lines[0] as string)).toEqual({
          v: 'agnes-cli-result/v1',
          sessionId: '',
          reason: 'aborted',
          exitCode: 143,
          lastSeq: 0,
        })
      },
    )

    it('text mode registers no forced result line', async () => {
      const o = io()
      const registered = vi.fn()
      await runPrint(await booted(scriptedEndpoint({ rowsAfterReply })), parseArgs(['-p', 'q']), {
        ...o,
        registerForcedResult: registered,
      })
      expect(registered).not.toHaveBeenCalled()
    })

    it('the json result line carries the same reason, exit code and position', async () => {
      const o = io()
      const ep = scriptedEndpoint({ reason: 'blocked', reply: 'nope', rowsAfterReply })
      const code = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', 'json']), o)
      expect(code).toBe(4)
      expect(JSON.parse(o.out())).toMatchObject({ reason: 'blocked', exitCode: 4, lastSeq: 3 })
    })

    it.each([
      ['completed', 0, { reply: 'done' }],
      ['parked', 3, { parkedTicket: 'tk-9' }],
      ['aborted', 130, { toolCall: { toolUseId: 'unfinished', name: 'read' } }],
    ])(
      'stream-json writes each event as its own line before the %s result line',
      async (reason, code, extra) => {
        const o = io()
        const ep = scriptedEndpoint({ reason, rowsAfterReply, ...extra })
        const got = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', 'stream-json']), o)
        expect(got).toBe(code)
        const lines = o
          .out()
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line))
        const result = lines.at(-1)
        expect(result).toMatchObject({ v: 'agnes-cli-result/v1', reason, exitCode: code })
        const receipts = lines.slice(0, -1).filter((line) => line.schema === 'agnes-cli-interruption/v1')
        const events = lines.slice(0, -1).filter((line) => line.schema === 'agnes-cli-event/v1')
        if (reason === 'aborted') {
          const call = events.find((line) => line.event.type === 'tool/call').event
          expect(receipts).toMatchObject([
            {
              event: {
                type: 'tool/result',
                sourceEventSeqs: [call.seq],
                data: { toolUseId: call.data.toolUseId, isError: true, aborted: true },
              },
            },
          ])
          expect(result.cancelledTools).toEqual([
            { toolUseId: call.data.toolUseId, name: 'read', outcome: 'aborted' },
          ])
        } else expect(receipts).toHaveLength(0)
        expect(events.filter((line) => line.event.type === 'turn/start')).toHaveLength(1)
        expect(events.filter((line) => line.event.type === 'turn/end')).toHaveLength(1)
        expect(new Set(events.map((line) => line.event.seq)).size).toBe(events.length)
        for (const line of events)
          expect(line).toMatchObject({ schema: 'agnes-cli-event/v1', event: { type: expect.any(String) } })
        expect(events.at(-1).event.type).toBe('turn/end')
        expect(events.map((l) => l.event.seq)).toEqual(
          [...events.map((l) => l.event.seq)].sort((a, b) => a - b),
        )
        // stderr follows the json rules: the session line only, no reason word.
        expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
      },
    )
  })

  // daemon raises TURN_ERROR rather than answering with an ACP stop reason it has no member for, so
  // the reason arrives as a thrown error's data. Read there, `error` reaches the exit table like any
  // other reason instead of escaping as a stack trace.
  it('a turn that ended in error comes back as a thrown rpc error and still exits 1', async () => {
    const ep = scriptedEndpoint().on('session/prompt', () => {
      throw Object.assign(new Error('INTERNAL_ERROR'), {
        code: -32603,
        data: { code: 'TURN_ERROR', turnEnd: { reason: 'error' } },
      })
    })
    const o = io()
    const t0 = performance.now()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q']), o)).toBe(1)
    expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\nagh: turn ended: error (exit 1)\n`)
    // And it comes back at once. daemon raises TURN_ERROR *instead of* a turn outcome, so no
    // turn/end is coming and waiting the full drain out would be a second of silence before the
    // same exit code -- on the one path where the caller already knows something went wrong.
    expect(performance.now() - t0).toBeLessThan(500)
  })

  // Real-machine: a provider 400 printed only "turn ended: error (exit 1)" while the row said why.
  it.each([false, true])(
    'an error turn names the cause its turn/end row carries (rowsAfterReply=%s)',
    async (late) => {
      const o = io()
      const ep = scriptedEndpoint({
        reason: 'error',
        rowsAfterReply: late,
        turnEndError: { code: 'TRANSPORT', message: 'status=400\u001b[2J' },
      })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q']), o)).toBe(1)
      expect(o.err()).toBe(
        `Session: ${FAKE_SESSION_ID}\nagh: turn ended: error (exit 1): TRANSPORT: The provider could not be reached, or it answered with a server error. Check connectivity and try again later. If it keeps happening, the provider may be down.\n`,
      )
    },
  )

  it('a thrown TURN_ERROR without a row still names the cause from its data', async () => {
    const ep = scriptedEndpoint().on('session/prompt', () => {
      throw Object.assign(new Error('INTERNAL_ERROR'), {
        code: -32603,
        data: {
          code: 'TURN_ERROR',
          turnEnd: { reason: 'error' },
          error: {
            code: 'AUTH',
            message: 'status=401',
            closeError: { code: 'E_STORAGE_FAULT', message: 'private-close' },
          },
        },
      })
    })
    const o = io()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q']), o)).toBe(1)
    expect(o.err()).toBe(
      `Session: ${FAKE_SESSION_ID}\nagh: turn ended: error (exit 1): AUTH: The provider refused this model or its credentials. Pick another model or sign in again.; terminal close failed: E_STORAGE_FAULT\n`,
    )
  })

  it('an rpc error that is not a turn outcome is not dressed up as one', async () => {
    const ep = scriptedEndpoint().on('session/prompt', () => {
      throw Object.assign(new Error('SESSION_BUSY'), { code: -32004, data: { code: 'SESSION_BUSY' } })
    })
    await expect(runPrint(await booted(ep), parseArgs(['-p', 'q']), io())).rejects.toThrow(/SESSION_BUSY/)
  })

  // What a run did before its prompt is in its log too: which build and preset, which permission, which
  // model. The attach replays those rows before it answers, not after.
  it('stream-json prints the whole ledger of a new session, from its first row', async () => {
    const ep = scriptedEndpoint({
      opening: [
        ['session/start', sessionStart],
        ['x/agnes/code-mode/kernel', { alive: false, reason: 'session-start' }],
      ],
      reply: 'today',
    })
    const o = io()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', 'stream-json']), o)).toBe(0)
    const events = streamed(o.out())
    expect(events[0]).toMatchObject({ type: 'session/start', data: sessionStart })
    expect(events[1]).toMatchObject({ type: 'x/agnes/code-mode/kernel' })
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
  })

  it('stream-json opens with the row of the resumed session and replays nothing else', async () => {
    const rows = {
      opening: [
        ['session/start', { ...sessionStart, key: 'source' }],
        ['x/agnes/code-mode/kernel', { alive: false, reason: 'session-start' }],
        ['session/start', sessionStart],
        ['x/agnes/code-mode/kernel', { alive: false, reason: 'session-start' }],
      ] as Array<[string, Record<string, unknown>]>,
      history: 'yesterday',
      reply: 'today',
      slowRows: true,
    }
    const args = ['-p', 'q', '--resume', FAKE_SESSION_ID]
    const o = io()
    await runPrint(await booted(scriptedEndpoint(rows)), parseArgs([...args, '--mode', 'stream-json']), o)
    const events = streamed(o.out())
    expect(events.slice(0, 2)).toMatchObject([
      { type: 'session/start', data: sessionStart },
      { type: 'turn/start' },
    ])
    expect(events.filter((event) => event.type === 'session/start')).toHaveLength(1)
    expect(JSON.stringify(events)).not.toContain('yesterday')

    // The other modes print an answer, not a log.
    const json = io()
    await runPrint(await booted(scriptedEndpoint(rows)), parseArgs([...args, '--mode', 'json']), json)
    expect(json.out()).not.toContain('session/start')
  })

  // A resumed session replays its whole transcript through the attach. Without the sequence
  // watermark the collector would stop on a turn/end from a turn that ended before this process
  // started, and print that turn's answer as though it were this one's.
  it('a resumed session prints this turn, not the one already in the transcript', async () => {
    // slowRows puts the arrivals in the order a resume actually meets: the transcript first, this
    // turn's rows after it. Without it the new rows land first and sdk's own de-duplication hides
    // the history, so the watermark below would never be the thing doing the work.
    const ep = scriptedEndpoint({ history: 'yesterday', reply: 'today', slowRows: true })
    const o = io()
    const code = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--resume', FAKE_SESSION_ID]), o)
    expect(code).toBe(0)
    expect(o.out()).toBe('today\n')
    expect(ep.calls.map((c) => c.method)).toContain('session/load')
    expect(ep.calls.map((c) => c.method)).not.toContain('session/new')
  })

  // A load also opens a session the daemon has never seen, and the cwd it is given becomes that
  // session's own. sdk defaults it to the empty string, which put every relative path a tool was
  // handed outside the workspace root -- visible only on a real resumed run, because each side's
  // own tests agreed with themselves.
  it('a resume carries the working directory, rather than leaving it empty', async () => {
    const ep = scriptedEndpoint({ history: 'yesterday' })
    await runPrint(await booted(ep), parseArgs(['-p', 'q', '--resume', FAKE_SESSION_ID]), io())
    expect(ep.calls.find((c) => c.method === 'session/load')?.params).toMatchObject({
      sessionId: FAKE_SESSION_ID,
      cwd: '/w',
    })
  })

  it('emits no progress lines when the turn calls no tools', async () => {
    const quiet = io({ stderrTTY: false })
    await runPrint(await booted(scriptedEndpoint()), parseArgs(['-p', 'q']), quiet)
    expect(quiet.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
  })

  it('reports each tool call and its outcome to stderr, on a TTY or not', async () => {
    const toolCall = { toolUseId: 'c1', name: 'read', durationMs: 124, outcome: 'ok' as const }

    const nonTty = io({ stderrTTY: false })
    await runPrint(await booted(scriptedEndpoint({ toolCall })), parseArgs(['-p', 'q']), nonTty)
    expect(nonTty.err()).toBe(`Session: ${FAKE_SESSION_ID}\n- tool read\n- tool read · ok · 124ms\n`)

    const tty = io({ stderrTTY: true })
    await runPrint(await booted(scriptedEndpoint({ toolCall })), parseArgs(['-p', 'q']), tty)
    expect(tty.err()).toBe(`Session: ${FAKE_SESSION_ID}\n- tool read\n- tool read · ok · 124ms\n`)
  })

  it('omits the tool call marker entirely in --mode json, start and end alike', async () => {
    const toolCall = { toolUseId: 'c1', name: 'read', durationMs: 124, outcome: 'ok' as const }
    const nonTty = io({ stderrTTY: false })
    await runPrint(
      await booted(scriptedEndpoint({ toolCall })),
      parseArgs(['-p', 'q', '--mode', 'json']),
      nonTty,
    )
    expect(nonTty.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
  })

  // Each refusal names the flag the user typed and what is missing. `--park` and `--preset --resume`
  // used to reach host instead and come back as the same string for both -- `E_DEP_MISSING:
  // resolveProfile cannot apply the flags layer yet` -- which names an internal layer, tells the two
  // cases apart not at all, and leaves nothing to act on.
  it.each([
    [['-p', 'q', '--park'], '--park'],
    [['-p', 'q', '--preset', 'standard', '--continue'], '--preset'],
    [['-p', 'q', '--preset', 'standard', '--resume', FAKE_SESSION_ID], '--preset'],
  ])('%j is refused by the flag it names, with exit 2', async (argv, flag) => {
    const e = await runPrint(await booted(), parseArgs(argv as string[]), io()).catch((x: unknown) => x)
    expect(e).toMatchObject({ name: 'UsageError', code: 2 })
    expect((e as Error).message.startsWith(flag as string)).toBe(true)
  })

  it('rejects an old daemon before a permission-bound prompt or ordinary load', async () => {
    const ep = scriptedEndpoint()
    await expect(
      runPrint(
        await booted(ep),
        parseArgs(['-p', '- Review the files', '--resume', FAKE_SESSION_ID, '--permission', 'read-only']),
        io(),
      ),
    ).rejects.toThrow()
    expect(ep.calls.map((c) => c.method)).toContain('_agnes/v1/session.resumePermission')
    expect(ep.calls.map((c) => c.method)).not.toContain('session/load')
    expect(ep.calls.map((c) => c.method)).not.toContain('session/prompt')
  })

  describe('--max-budget', () => {
    const promptMeta = (ep: FakeEndpoint) =>
      (
        ep.calls.find((c) => c.method === 'session/prompt')?.params as
          | { _meta?: Record<string, unknown> }
          | undefined
      )?._meta

    it('travels as the hard credit limit on the one prompt', async () => {
      const ep = scriptedEndpoint({ harnessCapabilities: { hardTurnBudget: true } })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-budget', '2.5']), io())).toBe(0)
      expect(promptMeta(ep)).toEqual({
        'ai.agnes.harness': { creditLimit: 2.5, unattended: true, unattendedApproval: 'refuse' },
      })
    })

    it.each([['0'], ['abc'], ['1e3'], ['Infinity'], ['1.'], ['99999999999999999']])(
      '%s is a usage error and nothing is sent',
      async (v) => {
        const ep = scriptedEndpoint({ harnessCapabilities: { hardTurnBudget: true } })
        const e = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-budget', v]), io()).catch(
          (x: unknown) => x,
        )
        expect(e).toMatchObject({ name: 'UsageError', code: 2 })
        expect(ep.calls.map((c) => c.method)).not.toContain('session/prompt')
      },
    )

    it('an older daemon is refused with exit 2 before any session or prompt is sent', async () => {
      const ep = scriptedEndpoint()
      const e = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-budget', '1']), io()).catch(
        (x: unknown) => x,
      )
      expect(e).toMatchObject({ name: 'UsageError', code: 2 })
      expect((e as Error).message).toContain('does not support --max-budget')
      expect(ep.calls.map((c) => c.method)).not.toContain('session/new')
    })

    it('a turn that runs out of credits exits 4', async () => {
      const ep = scriptedEndpoint({ reason: 'budget', harnessCapabilities: { hardTurnBudget: true } })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-budget', '1']), io())).toBe(4)
    })
  })

  describe('--max-turns', () => {
    const harness = (ep: FakeEndpoint) =>
      (
        ep.calls.find((c) => c.method === 'session/prompt')?.params as
          | { _meta?: Record<string, unknown> }
          | undefined
      )?._meta

    it('travels as the step cap on the one prompt', async () => {
      const ep = scriptedEndpoint({ harnessCapabilities: { turnMaxSteps: true } })
      expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-turns', '3']), io())).toBe(0)
      expect(harness(ep)).toEqual({
        'ai.agnes.harness': {
          maxSteps: 3,
          wrapUpOnMaxSteps: true,
          unattended: true,
          unattendedApproval: 'refuse',
        },
      })
    })

    it.each([['0'], ['1001'], ['1.5'], ['abc'], ['1e2'], ['']])(
      '%j is a usage error and nothing is sent',
      async (v) => {
        const ep = scriptedEndpoint({ harnessCapabilities: { turnMaxSteps: true } })
        const e = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-turns', v]), io()).catch(
          (x: unknown) => x,
        )
        expect(e).toMatchObject({ name: 'UsageError', code: 2 })
        expect(ep.calls.map((c) => c.method)).not.toContain('session/prompt')
      },
    )

    it('an older daemon is refused with exit 2 before any session or prompt is sent', async () => {
      // Hard credit budgets alone do not imply the step cap.
      const ep = scriptedEndpoint({ harnessCapabilities: { hardTurnBudget: true } })
      const e = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-turns', '2']), io()).catch(
        (x: unknown) => x,
      )
      expect(e).toMatchObject({ name: 'UsageError', code: 2 })
      expect((e as Error).message).toContain('does not support --max-turns')
      expect(ep.calls.map((c) => c.method)).not.toContain('session/new')
    })

    it('a turn that reaches the cap exits 5', async () => {
      const ep = scriptedEndpoint({
        reason: 'max_steps',
        reply: 'Checked one file.',
        harnessCapabilities: { turnMaxSteps: true },
      })
      const output = io()
      expect(
        await runPrint(
          await booted(ep),
          parseArgs(['-p', 'q', '--max-turns', '1', '--mode', 'json']),
          output,
        ),
      ).toBe(5)
      expect(JSON.parse(output.out())).toMatchObject({
        v: 'agnes-cli-result/v1',
        reason: 'max_steps',
        exitCode: 5,
        text: 'Checked one file.',
      })
    })

    it('travels together with --max-budget', async () => {
      const ep = scriptedEndpoint({ harnessCapabilities: { hardTurnBudget: true, turnMaxSteps: true } })
      await runPrint(await booted(ep), parseArgs(['-p', 'q', '--max-budget', '2', '--max-turns', '4']), io())
      expect(harness(ep)).toEqual({
        'ai.agnes.harness': {
          creditLimit: 2,
          maxSteps: 4,
          wrapUpOnMaxSteps: true,
          unattended: true,
          unattendedApproval: 'refuse',
        },
      })
    })
  })

  describe('--timeout and --output-file', () => {
    // A turn that never ends on its own: it answers only once a cancel command has been submitted.
    async function hung(emitStart = false): Promise<FakeEndpoint> {
      // A daemon that takes the time limit: it is told the deadline, and the CLI still enforces it.
      const ep = scriptedEndpoint({ harnessCapabilities: { turnTimeLimit: true } })
      ep.on('session/prompt', async (_p, e) => {
        if (emitStart)
          e.pushEvent(
            FAKE_SESSION_ID,
            {
              seq: 1,
              ts: new Date(0).toISOString(),
              id: '01J6ZM2Q3R4S5T6V7W8X9Y0000',
              type: 'turn/start',
              data: { turn: 1, trigger: 'prompt' },
              origin: 'system',
              trust: 'trusted',
              actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
            },
            { promptTurnId: '1', eventSequence: 1, generation: 1, lane: 'main', phase: 'event' },
          )
        while (!e.calls.some((c) => JSON.stringify(c.params ?? {}).includes('"cancel"')))
          await new Promise((r) => setTimeout(r, 5))
        return {
          stopReason: 'cancelled',
          _meta: {
            'ai.agnes.harness': {
              phase: 'terminalQuiescence',
              promptTurnId: '1',
              eventSequence: 1,
              generation: 1,
              lane: 'main',
              turnEnd: { reason: 'aborted' },
            },
          },
        }
      })
      return ep
    }

    it.each([true, false])(
      'preserves deadline exit 124 with an in-flight frame (reader drains %s)',
      async (drains) => {
        const lines: string[] = []
        const streams = io()
        const stdout = new Writable({
          write(chunk, _enc, done) {
            if (drains)
              setTimeout(() => {
                lines.push(chunk.toString())
                done()
              }, 150)
          },
        })
        const result = await runPrint(
          await booted(await hung(true)),
          parseArgs(['-p', 'q', '--mode', 'stream-json', '--timeout', '0.075']),
          { ...streams, stdout },
        )
        expect(result).toBe(124)
        if (drains) {
          expect(lines.map((line) => JSON.parse(line))).toMatchObject([
            { schema: 'agnes-cli-event/v1', event: { type: 'turn/start' } },
            { v: 'agnes-cli-result/v1', exitCode: 124 },
          ])
          expect(streams.err()).not.toMatch(/incomplete/i)
        } else expect(streams.err()).toMatch(/stdout.*incomplete/i)
      },
    )
    const sentMeta = (ep: FakeEndpoint) =>
      (
        ep.calls.find((c) => c.method === 'session/prompt')?.params as
          | { _meta?: Record<string, unknown> }
          | undefined
      )?._meta

    it('cancels the turn at the deadline and exits 124 with the reason on stderr', async () => {
      const o = io()
      const ep = await hung()
      const code = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--timeout', '0.05']), o)
      expect(code).toBe(124)
      expect(sentMeta(ep)).toEqual({
        'ai.agnes.harness': {
          timeLimitMs: 50,
          hardTimeLimit: true,
          unattended: true,
          unattendedApproval: 'refuse',
        },
      })
      expect(o.err()).toContain('agh: timeout after 0.05s; turn cancelled (exit 124)')
      expect(o.err()).not.toContain('turn ended')
    })

    it.each([['0'], ['abc'], ['86401'], ['1e2']])(
      '--timeout %j is a usage error and nothing is sent',
      async (v) => {
        const ep = scriptedEndpoint()
        const e = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--timeout', v]), io()).catch(
          (x: unknown) => x,
        )
        expect(e).toMatchObject({ name: expect.stringMatching(/UsageError/), code: 2 })
        expect(ep.calls.map((c) => c.method)).not.toContain('session/prompt')
      },
    )

    it('a turn that ends before the deadline keeps exit 0', async () => {
      expect(await runPrint(await booted(), parseArgs(['-p', 'q', '--timeout', '30']), io())).toBe(0)
    })

    it('travels as the time limit with the other caps, and an older daemon is not refused', async () => {
      const ep = scriptedEndpoint({ harnessCapabilities: { turnMaxSteps: true, turnTimeLimit: true } })
      const argv = ['-p', 'q', '--timeout', '90', '--max-turns', '7']
      expect(await runPrint(await booted(ep), parseArgs(argv), io())).toBe(0)
      expect(sentMeta(ep)).toEqual({
        'ai.agnes.harness': {
          maxSteps: 7,
          wrapUpOnMaxSteps: true,
          timeLimitMs: 90_000,
          hardTimeLimit: true,
          unattended: true,
          unattendedApproval: 'refuse',
        },
      })
      // Without turnTimeLimit the deadline is the CLI's alone, as before: nothing extra is sent.
      const older = scriptedEndpoint()
      expect(await runPrint(await booted(older), parseArgs(['-p', 'q', '--timeout', '90']), io())).toBe(0)
      expect(sentMeta(older)).toEqual({
        'ai.agnes.harness': { unattended: true, unattendedApproval: 'refuse' },
      })
    })

    it('writes the final text to --output-file and still prints it', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agh-print-out-'))
      try {
        const o = { ...io(), cwd: dir }
        const code = await runPrint(
          await booted(scriptedEndpoint({ reply: 'to a file' })),
          parseArgs(['-p', 'q', '--output-file', 'out.txt']),
          o,
        )
        expect(code).toBe(0)
        expect(o.out()).toBe('to a file\n')
        expect(readFileSync(join(dir, 'out.txt'), 'utf8')).toBe('to a file\n')
        if (process.platform !== 'win32') expect(statSync(join(dir, 'out.txt')).mode & 0o777).toBe(0o600)
        if (process.platform !== 'win32') {
          writeFileSync(join(dir, 'victim'), 'keep')
          symlinkSync(join(dir, 'victim'), join(dir, 'link.txt'))
          const linked = await runPrint(
            await booted(scriptedEndpoint({ reply: 'to a file' })),
            parseArgs(['-p', 'q', '--output-file', 'link.txt']),
            { ...io(), cwd: dir },
          ).catch((x: unknown) => x)
          expect(linked).toMatchObject({ code: 1 })
          expect(readFileSync(join(dir, 'victim'), 'utf8')).toBe('keep')
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('an unwritable --output-file is a CommandError', async () => {
      const e = await runPrint(
        await booted(),
        parseArgs(['-p', 'q', '--output-file', 'missing-dir/out.txt']),
        io(),
      ).catch((x: unknown) => x)
      expect(e).toMatchObject({ code: 1 })
      expect((e as Error).message).toContain('--output-file missing-dir/out.txt')
    })
  })

  it('the two remaining refusals say two different things', async () => {
    const said: string[] = []
    for (const argv of [
      ['-p', 'q', '--park'],
      ['-p', 'q', '--preset', 'standard', '--resume', FAKE_SESSION_ID],
    ]) {
      const e = await runPrint(await booted(), parseArgs(argv), io()).catch((x: unknown) => x)
      said.push((e as Error).message)
    }
    expect(new Set(said).size).toBe(2)
  })

  // The list is ordered by recent activity and filtered to this working directory by daemon; an
  // archived session is one the user put away, so --continue skips it the way the Web sidebar does.
  it('--continue resumes the most recently active session in this directory', async () => {
    const ep = scriptedEndpoint({ history: 'yesterday', reply: 'today', slowRows: true })
    ep.on('_agnes/v1/session.list', () => ({
      items: [
        {
          sessionId: 'archived',
          createdAt: 't',
          lastSeq: 9,
          generation: 1,
          preset: 'standard',
          archived: true,
        },
        { sessionId: FAKE_SESSION_ID, createdAt: 't', lastSeq: 3, generation: 1, preset: 'standard' },
        { sessionId: 'older', createdAt: 't', lastSeq: 3, generation: 1, preset: 'standard' },
      ],
    }))
    const o = io()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--continue']), o)).toBe(0)
    expect(o.out()).toBe('today\n')
    expect(ep.calls.find((c) => c.method === '_agnes/v1/session.list')?.params).toMatchObject({
      q: { cwd: '/w' },
    })
    expect(ep.calls.find((c) => c.method === 'session/load')?.params).toMatchObject({
      sessionId: FAKE_SESSION_ID,
      cwd: '/w',
    })
    expect(ep.calls.map((c) => c.method)).not.toContain('session/new')
    expect(ep.calls.map((c) => c.method)).not.toContain('_agnes/v1/session.runtime')
  })

  it('--continue with no session in this directory says so instead of starting a new one', async () => {
    const ep = scriptedEndpoint()
    ep.on('_agnes/v1/session.list', () => ({ items: [] }))
    const e = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--continue']), io()).catch(
      (x: unknown) => x,
    )
    expect(e).toMatchObject({ name: 'CommandError', code: 1 })
    expect((e as Error).message).toContain('/w')
    expect(ep.calls.map((c) => c.method)).not.toContain('session/new')
  })

  // --model used to be refused here too (R1's sdk.Session.setModel did not exist yet). Now it is
  // applied before the prompt is sent, not refused -- see openSession's call to it in print.ts.
  it('--model calls session.setModel before the prompt, not after', async () => {
    const ep = scriptedEndpoint()
    ep.on('_agnes/v1/session.setModel', () => ({ effectiveFromSeq: 5 }))
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--model', 'primary=r/m']), io())).toBe(0)
    const setModelCall = ep.calls.find((c) => c.method === '_agnes/v1/session.setModel')
    expect(setModelCall?.params).toMatchObject({ slot: 'primary', route: 'r', model: 'm' })
    const setModelIndex = ep.calls.findIndex((c) => c.method === '_agnes/v1/session.setModel')
    const promptIndex = ep.calls.findIndex((c) => c.method === 'session/prompt')
    expect(setModelIndex).toBeGreaterThanOrEqual(0)
    expect(setModelIndex).toBeLessThan(promptIndex)
  })

  it('refuses a primary model override when a resumed or continued session is Fusion', async () => {
    for (const argv of [
      ['-p', 'q', '--resume', FAKE_SESSION_ID, '--model', 'primary=r/m'],
      ['-p', 'q', '--continue', '--model', 'primary=r/m'],
    ]) {
      const ep = scriptedEndpoint()
        .on('_agnes/v1/session.list', () => ({
          items: [
            { sessionId: FAKE_SESSION_ID, createdAt: 't', lastSeq: 3, generation: 1, preset: 'fusion-x' },
          ],
        }))
        .on('_agnes/v1/session.runtime', () => runtimeWithPreset('fusion-x', ['@agnes/fusion-x#fusion-x']))

      const error = await runPrint(await booted(ep), parseArgs(argv), io()).catch((x: unknown) => x)

      expect(error).toMatchObject({ name: 'CommandError', code: 1 })
      expect((error as Error).message).toContain('cannot change the primary model of a Fusion session')
      const methods = ep.calls.map((c) => c.method)
      expect(methods).toContain('_agnes/v1/session.runtime')
      expect(methods).not.toContain('session/load')
      expect(methods).not.toContain('_agnes/v1/session.setModel')
      expect(methods).not.toContain('session/prompt')
    }
  })

  it('keeps a resumed ordinary primary model switch and probes composition only for that switch', async () => {
    const ep = scriptedEndpoint()
      .on('_agnes/v1/session.runtime', () => runtimeWithPreset('standard'))
      .on('_agnes/v1/session.setModel', () => ({ effectiveFromSeq: 5 }))

    expect(
      await runPrint(
        await booted(ep),
        parseArgs(['-p', 'q', '--resume', FAKE_SESSION_ID, '--model', 'primary=r/m']),
        io(),
      ),
    ).toBe(0)

    const methods = ep.calls.map((c) => c.method)
    expect(methods.indexOf('_agnes/v1/session.runtime')).toBeLessThan(methods.indexOf('session/load'))
    expect(methods.indexOf('_agnes/v1/session.setModel')).toBeGreaterThan(methods.indexOf('session/load'))
    expect(methods.indexOf('_agnes/v1/session.setModel')).toBeLessThan(methods.indexOf('session/prompt'))
  })

  it('does not probe composition for a non-primary model slot on resume', async () => {
    const ep = scriptedEndpoint().on('_agnes/v1/session.setModel', () => ({ effectiveFromSeq: 5 }))

    expect(
      await runPrint(
        await booted(ep),
        parseArgs(['-p', 'q', '--resume', FAKE_SESSION_ID, '--model', 'fast=r/m']),
        io(),
      ),
    ).toBe(0)

    expect(ep.calls.map((c) => c.method)).not.toContain('_agnes/v1/session.runtime')
    expect(ep.calls.find((c) => c.method === '_agnes/v1/session.setModel')?.params).toMatchObject({
      slot: 'fast',
      route: 'r',
      model: 'm',
    })
  })

  it('--tools and --disallowed-tools narrow the session before anything else is sent, resumed or not', async () => {
    for (const argv of [
      ['-p', 'q'],
      ['-p', 'q', '--resume', FAKE_SESSION_ID],
    ]) {
      const ep = scriptedEndpoint()
      ep.on('_agnes/v1/session.setToolFilter', () => ({ effectiveFromSeq: 3, filter: { allow: ['read'] } }))
      const args = [...argv, '--tools', 'read', '--disallowed-tools', 'bash,web_fetch']
      expect(await runPrint(await booted(ep), parseArgs(args), io())).toBe(0)
      const methods = ep.calls.map((c) => c.method)
      const at = methods.indexOf('_agnes/v1/session.setToolFilter')
      expect(at).toBeGreaterThanOrEqual(0)
      expect(at).toBeLessThan(methods.indexOf('session/prompt'))
      expect(at).toBeLessThan(methods.indexOf('_agnes/v1/session.attach'))
      expect(ep.calls[at]?.params).toMatchObject({
        sessionId: FAKE_SESSION_ID,
        allow: ['read'],
        deny: ['bash', 'web_fetch'],
        commandId: expect.any(String),
      })
    }
  })

  it('an older daemon, or a name the session does not have, stops the run before any prompt is sent', async () => {
    const old = scriptedEndpoint()
    const o = io()
    const e = await runPrint(await booted(old), parseArgs(['-p', 'q', '--tools', 'read']), o).catch(
      (x: unknown) => x,
    )
    expect(e).toMatchObject({
      name: 'CommandError',
      message: expect.stringContaining('cannot limit a session'),
    })
    expect(old.calls.map((c) => c.method)).not.toContain('session/prompt')

    const strict = scriptedEndpoint().on('_agnes/v1/session.setToolFilter', () => {
      throw Object.assign(new Error('rejected'), {
        code: -32011,
        data: { code: 'TOOL_FILTER_REJECTED', reason: 'unknown-tool', names: ['nope'] },
      })
    })
    const rejected = await runPrint(
      await booted(strict),
      parseArgs(['-p', 'q', '--disallowed-tools', 'nope']),
      io(),
    ).catch((x: unknown) => x)
    expect(rejected).toMatchObject({ message: expect.stringContaining('nope') })
    expect(strict.calls.map((c) => c.method)).not.toContain('session/prompt')
  })

  // Not refused: on a new session a preset travels on session/new, where daemon checks it against
  // presets.allowed. Only a resume cannot take one.
  it('--preset on a new session is passed through rather than refused', async () => {
    const ep = scriptedEndpoint()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--preset', 'standard']), io())).toBe(0)
    const params = ep.calls.find((c) => c.method === 'session/new')?.params as {
      _meta: Record<string, Record<string, unknown>>
    }
    expect(params).toMatchObject({ _meta: { 'ai.agnes.harness': { preset: 'standard' } } })
    expect(params._meta['ai.agnes.harness']).toHaveProperty('permission', 'default')
  })

  it('--preset fusion-x adds its session bundle on session/new', async () => {
    const ep = scriptedEndpoint()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--preset', 'fusion-x']), io())).toBe(0)
    expect(ep.calls.find((c) => c.method === 'session/new')?.params).toMatchObject({
      _meta: {
        'ai.agnes.harness': {
          preset: 'fusion-x',
          bundles: ['@agnes/fusion-x#fusion-x'],
        },
      },
    })
    expect(ep.calls.map((c) => c.method)).not.toContain('_agnes/v1/session.setModel')
  })

  it('--permission on a new session travels with --preset on session/new', async () => {
    const ep = scriptedEndpoint()
    const argv = ['-p', 'q', '--preset', 'standard', '--permission', 'full-access']
    expect(await runPrint(await booted(ep), parseArgs(argv), io())).toBe(0)
    expect(ep.calls.find((c) => c.method === 'session/new')?.params).toMatchObject({
      _meta: { 'ai.agnes.harness': { preset: 'standard', permission: 'full-access' } },
    })
  })
})

describe('runPrint in json mode', () => {
  it('writes one result line and nothing else', async () => {
    const o = io()
    const code = await runPrint(
      await booted(scriptedEndpoint({ reply: 'answer 42' })),
      parseArgs(['-p', 'q', '--mode', 'json']),
      o,
    )
    expect(code).toBe(0)
    expect(JSON.parse(o.out())).toEqual({
      v: 'agnes-cli-result/v1',
      sessionId: FAKE_SESSION_ID,
      reason: 'completed',
      exitCode: 0,
      lastSeq: 3,
      text: 'answer 42',
    })
    expect(o.out().endsWith('\n')).toBe(true)
    // The reason already rides in the line; repeating it on stderr would corrupt a caller that reads
    // both streams into one.
    expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
  })

  // Machine modes keep stderr quiet, so an `error` turn whose turn/end never arrived left a wrapper
  // with exit 1 and nothing else to go on. The code rides in the line; the message stays out.
  it.each([
    ['a thrown TURN_ERROR without a row', undefined],
    ['the turn/end row', { code: 'TRANSPORT', message: 'status=400 private' }],
  ] as const)('names the error code from %s in the line', async (_from, turnEndError) => {
    const ep = turnEndError
      ? scriptedEndpoint({ reason: 'error', turnEndError })
      : scriptedEndpoint().on('session/prompt', () => {
          throw Object.assign(new Error('INTERNAL_ERROR'), {
            code: -32603,
            data: {
              code: 'TURN_ERROR',
              turnEnd: { reason: 'error' },
              error: {
                code: 'E_REQUEST_FROZEN',
                message: 'private detail',
                closeError: { code: 'E_STORAGE_FAULT', message: 'private close detail' },
              },
            },
          })
        })
    const o = io()
    expect(await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', 'json']), o)).toBe(1)
    const line = JSON.parse(o.out())
    expect(line).toMatchObject({
      reason: 'error',
      exitCode: 1,
      error: {
        code: turnEndError ? 'TRANSPORT' : 'E_REQUEST_FROZEN',
        ...(turnEndError ? {} : { closeError: { code: 'E_STORAGE_FAULT' } }),
      },
    })
    expect(o.out()).not.toContain('private')
    expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
  })

  it('carries the ticket in the line when the turn parked', async () => {
    const o = io()
    const ep = scriptedEndpoint({ reason: 'parked', parkedTicket: 'tk-9' })
    const code = await runPrint(await booted(ep), parseArgs(['-p', 'q', '--mode', 'json']), o)
    expect(code).toBe(3)
    expect(JSON.parse(o.out())).toMatchObject({ reason: 'parked', exitCode: 3, ticket: 'tk-9' })
  })
})

describe('runPrint with --output-schema', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } }
  const setup = (content: string | object = schema) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-schema-'))
    dirs.push(dir)
    writeFileSync(join(dir, 's.json'), typeof content === 'string' ? content : JSON.stringify(content))
    const o = io()
    o.cwd = dir
    return o
  }
  const run = async (o: ReturnType<typeof io>, extra: string[], ep = scriptedEndpoint()) =>
    runPrint(await booted(ep), parseArgs(['-p', 'q', '--output-schema', 's.json', ...extra]), o)

  it.each([
    ['bare JSON', '{ "n": 4 }'],
    ['a json fence', '```json\n{"n":4}\n```'],
    ['a plain fence with surrounding space', '  ```\n{"n":4}```\n'],
  ])('%s passes: text mode prints the compact value and exits 0', async (_n, reply) => {
    const o = setup()
    expect(await run(o, [], scriptedEndpoint({ reply }))).toBe(0)
    expect(o.out()).toBe('{"n":4}\n')
    expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
  })

  it.each(['system', 'model'] as const)(
    'validates and writes text joined by a %s continuation',
    async (origin) => {
      const o = setup()
      const ep = scriptedEndpoint({
        reply: '{"n":',
        replyStopReason: 'max_tokens',
        continuationOrigin: origin,
        trailingAssistantText: '4}',
        trailingAssistantStopReason: 'end_turn',
      })
      const code = await run(o, ['--output-file', 'answer'], ep)
      expect(code).toBe(origin === 'system' ? 0 : 6)
      expect(readFileSync(join(o.cwd, 'answer'), 'utf8')).toBe(origin === 'system' ? '{"n":4}\n' : '4}\n')
      expect(o.out()).toContain(origin === 'system' ? '{"n":4}' : '4}')
    },
  )

  it('appends the instruction and the schema to the prompt, in the locale', async () => {
    const o = setup()
    const ep = scriptedEndpoint({ reply: '{"n":1}' })
    await run(o, [], ep)
    const call = ep.calls.find((c) => c.method === 'session/prompt') as {
      params: { prompt: Array<{ text: string }> }
    }
    const sent = call.params.prompt
    expect(sent[0]?.text).toBe('q')
    expect(sent[1]?.text).toContain(JSON.stringify(schema))
    expect(sent[1]?.text).toContain('Reply with exactly one JSON value')
    const zh = setup()
    const zhEp = scriptedEndpoint({ reply: '{"n":1}' })
    await runPrint(
      await booted(zhEp),
      parseArgs(['-p', 'q', '--output-schema', 's.json']),
      Object.assign(zh, { locale: 'zh-CN' }),
    )
    expect(JSON.stringify(zhEp.calls)).toContain('只输出一个符合')
  })

  it.each([
    ['text that is not JSON', 'sorry, no'],
    ['JSON that breaks the schema', '{"n":"four"}'],
    ['a fence around something else', '```js\n{"n":4}\n```'],
  ])('%s exits 6, names the problem on stderr and still prints the original reply', async (_n, reply) => {
    const o = setup()
    expect(await run(o, [], scriptedEndpoint({ reply }))).toBe(6)
    expect(o.out()).toBe(`${reply}\n`)
    expect(o.err()).toMatch(/agh: output schema: /)
    expect(o.err()).not.toContain('turn ended')
  })

  it('--mode json adds structured to the result line, and a mismatch keeps the text and exit code 6', async () => {
    const ok = setup()
    expect(await run(ok, ['--mode', 'json'], scriptedEndpoint({ reply: '{"n":2}' }))).toBe(0)
    expect(JSON.parse(ok.out())).toMatchObject({ exitCode: 0, text: '{"n":2}', structured: { n: 2 } })
    const bad = setup()
    expect(await run(bad, ['--mode', 'json'], scriptedEndpoint({ reply: '{}' }))).toBe(6)
    const line = JSON.parse(bad.out())
    expect(line).toMatchObject({ reason: 'completed', exitCode: 6, text: '{}' })
    expect(line).not.toHaveProperty('structured')
    const streamed = setup()
    expect(await run(streamed, ['--mode', 'stream-json'], scriptedEndpoint({ reply: '{"n":3}' }))).toBe(0)
    expect(JSON.parse(streamed.out().trimEnd().split('\n').at(-1) as string)).toMatchObject({
      structured: { n: 3 },
    })
  })

  it('a turn that did not complete keeps its own exit code and is not validated', async () => {
    const o = setup()
    expect(await run(o, [], scriptedEndpoint({ reason: 'max_steps', reply: 'not json' }))).toBe(5)
    expect(o.err()).toBe(`Session: ${FAKE_SESSION_ID}\nagh: turn ended: max_steps (exit 5)\n`)
  })

  it.each([
    ['a missing file', undefined, /cannot read/],
    ['a file that is not JSON', 'nope', /not valid JSON/],
    ['JSON that is not an object', '[1]', /must hold a JSON object/],
    ['a schema that does not compile', { type: 'nonsense' }, /not a usable schema/],
    ['a remote $ref', { $ref: 'https://example.invalid/s.json' }, /not a usable schema/],
    ['a file over 64 KiB', ' '.repeat(70 * 1024), /larger than 64 KiB/],
  ])('%s is a usage error and no session is opened', async (_n, content, want) => {
    const o = setup(content ?? '{}')
    if (content === undefined) o.cwd = join(o.cwd, 'missing')
    const ep = scriptedEndpoint()
    const err = await run(o, [], ep).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).name).toBe('UsageError')
    expect((err as Error).message).toMatch(want)
    expect(ep.calls.some((c) => c.method === 'session/new')).toBe(false)
  })
})

describe('result line helpers', () => {
  it('the result line is one json object under the versioned key, newline terminated', () => {
    const line = cliResultLine({ sessionId: 's', reason: 'completed', exitCode: 0, lastSeq: 3, text: 'x' })
    expect(line.endsWith('\n')).toBe(true)
    expect(JSON.parse(line)).toEqual({
      v: 'agnes-cli-result/v1',
      sessionId: 's',
      reason: 'completed',
      exitCode: 0,
      lastSeq: 3,
      text: 'x',
    })
  })

  const decision = (
    seq: number,
    id: string,
    state: 'pending' | 'answered' | 'consumed' | 'invalidated' = 'pending',
  ) =>
    ({
      seq,
      type: 'decision/state',
      data: {
        handle: { id, sessionId: 'session' },
        revision: seq,
        request: { owner: 'core/tool-permission', purpose: 'tool.permission' },
        result: state === 'answered' ? { option: 'allowed-once' } : null,
        consumption: state === 'consumed' ? {} : null,
        invalidation: state === 'invalidated' ? {} : null,
      },
    }) as never

  it('reports pending durable decisions and domain tickets without reviving closed requests', () => {
    expect(findParkedTicket([])).toBeUndefined()
    expect(findParkedTicket([decision(1, 'old'), decision(2, 'current')])).toBe('current')
    expect(
      findParkedTicket([decision(1, 'old'), decision(2, 'current'), decision(3, 'current', 'answered')]),
    ).toBe('old')
    for (const state of ['answered', 'consumed', 'invalidated'] as const)
      expect(findParkedTicket([decision(1, 'closed'), decision(2, 'closed', state)])).toBeUndefined()
    expect(findParkedTicket([decision(1, '')])).toBeUndefined()
  })

  const message = (seq: number, content: unknown, stopReason: string | null = 'end_turn') =>
    ({
      seq,
      ts: 't',
      id: `01J6ZM2Q3R4S5T6V7W8X9Y0${String(seq).padStart(3, '0')}`,
      type: 'assistant/message',
      data: { content, ...(stopReason === null ? {} : { stopReason }) },
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'model',
      trust: 'trusted',
    }) as never

  it('reads the last message, joins its text blocks, and leaves thinking out', () => {
    expect(lastAssistantText([message(1, [{ type: 'text', text: 'first' }])])).toBe('first')
    expect(
      lastAssistantText([
        message(1, [{ type: 'text', text: 'first' }]),
        message(2, [
          { type: 'text', text: 'sec' },
          { type: 'text', text: 'ond' },
        ]),
      ]),
    ).toBe('second')
    expect(
      lastAssistantText([
        message(1, [
          { type: 'thinking', text: 'do not print me' },
          { type: 'text', text: 'the answer' },
        ]),
      ]),
    ).toBe('the answer')
    expect(lastAssistantText([])).toBe('')
    expect(lastAssistantText([message(1, [])])).toBe('')
    const candidate = message(1, [{ type: 'text', text: '[candidate](artifact://report)' }])
    const revised = message(3, [
      { type: 'thinking', text: 'private reasoning' },
      { type: 'text', text: 'revised final' },
    ])
    expect(
      lastAssistantText(
        [candidate, revised, message(4, [{ type: 'text', text: 'progress' }], 'tool_use')],
        true,
      ),
    ).toBe('revised final')
    expect(lastAssistantText([message(1, [{ type: 'text', text: 'legacy text' }], null)], true)).toBe(
      'legacy text',
    )
    expect(
      lastAssistantText([message(1, [{ type: 'thinking', text: 'private reasoning' }], 'tool_use')], true),
    ).toBe('')
  })
})

it.each([[['--new', '-p', 'hello']], [['-p', 'hello']]])(
  '%j starts a fresh session per run without changing stdout',
  async (argv) => {
    const keys: unknown[] = []
    for (let run = 0; run < 2; run++) {
      const endpoint = scriptedEndpoint({ reply: 'fresh' })
      const output = io()
      await runPrint(await booted(endpoint), parseArgs(argv), output)
      const params = endpoint.calls.find((call) => call.method === 'session/new')?.params as {
        _meta?: Record<string, { sessionKey?: unknown }>
      }
      keys.push(params._meta?.['ai.agnes.harness']?.sessionKey)
      expect(output.out()).toBe('fresh\n')
      expect(output.err()).toBe(`Session: ${FAKE_SESSION_ID}\n`)
    }
    for (const key of keys) expect(key).toMatch(/^agnes:local:local-dev:cli:session:/)
    // Two runs in one directory are two conversations, not one continued.
    expect(keys[0]).not.toBe(keys[1])
  },
)

it.each([
  [
    'en',
    'The operation was refused by the budget limit.',
    'Review the remaining budget and limits before trying again.',
  ],
  ['zh-CN', '操作因预算限制被拒绝。', '请检查剩余预算和上限后再重试。'],
])(
  'prints the public budget reason and action in %s without provider text',
  async (locale, reason, action) => {
    const output = io()
    const endpoint = scriptedEndpoint({
      reason: 'error',
      turnEndError: { code: 'BUDGET_EXCEEDED', message: 'private provider log' },
    })
    const connected = await booted(endpoint)
    try {
      expect(await runPrint(connected, parseArgs(['-p', 'q']), { ...output, locale })).toBe(1)
      expect(output.err()).toContain(reason)
      expect(output.err()).toContain(action)
      expect(output.err()).not.toContain('private')
    } finally {
      await connected.close()
    }
  },
)

it('keeps unknown turn failures generic without printing their code or private logs', async () => {
  const output = io()
  const connected = await booted(
    scriptedEndpoint({
      reason: 'error',
      turnEndError: { code: 'UNKNOWN_PRIVATE', message: 'private provider log' },
    }),
  )
  try {
    expect(await runPrint(connected, parseArgs(['-p', 'q']), output)).toBe(1)
    expect(output.err()).toContain('turn ended: error (exit 1)')
    expect(output.err()).not.toContain('UNKNOWN_PRIVATE')
    expect(output.err()).not.toContain('private')
  } finally {
    await connected.close()
  }
})

describe('runPrint --append-system-prompt', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const scratch = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'agh-append-'))
    dirs.push(d)
    return d
  }
  const metaOf = (ep: FakeEndpoint): Record<string, unknown> | undefined =>
    (
      ep.calls.find((c) => c.method === 'session/new')?.params as
        | { _meta: Record<string, Record<string, unknown>> }
        | undefined
    )?._meta['ai.agnes.harness']
  /** A daemon that reports the session's prompt back with `applied` text (or none, like an old one). */
  const daemon = (applied?: string) =>
    scriptedEndpoint().on('_agnes/v1/systemPrompt.get', () => ({
      config: {},
      effect: 'new-sessions',
      hash: 'a'.repeat(64),
      preview: 'session-assembled',
      sections: [
        { id: 'core', order: 1, source: 'core', text: applied === undefined ? 'base' : `base\n\n${applied}` },
      ],
    }))
  const methodsOf = (ep: FakeEndpoint) => ep.calls.map((c) => c.method)

  it('sends the text on a fresh session and reads the prompt back before the first prompt', async () => {
    const ep = daemon('Answer in French.')
    const code = await runPrint(
      await booted(ep),
      parseArgs(['-p', 'q', '--append-system-prompt', 'Answer in French.']),
      io(),
    )
    expect(code).toBe(0)
    expect(metaOf(ep)).toMatchObject({ systemPromptAppend: 'Answer in French.' })
    expect(String(metaOf(ep)?.sessionKey)).toContain(':cli:session:')
    const methods = methodsOf(ep)
    expect(methods.indexOf('_agnes/v1/systemPrompt.get')).toBeGreaterThan(methods.indexOf('session/new'))
    expect(methods.indexOf('_agnes/v1/systemPrompt.get')).toBeLessThan(methods.indexOf('session/prompt'))
    expect(ep.calls.find((c) => c.method === '_agnes/v1/systemPrompt.get')?.params).toEqual({
      sessionId: FAKE_SESSION_ID,
    })
  })

  it('reads --append-system-prompt-file from the working directory', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'rules.md'), 'Be brief.\n')
    const ep = daemon('Be brief.\n')
    const code = await runPrint(
      await booted(ep),
      parseArgs(['-p', 'q', '--append-system-prompt-file', 'rules.md']),
      { ...io(), cwd: dir },
    )
    expect(code).toBe(0)
    expect(metaOf(ep)).toMatchObject({ systemPromptAppend: 'Be brief.\n' })
  })

  it('refuses a symlinked, oversize, empty, NUL or missing file before any session exists', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'real.md'), 'text')
    symlinkSync(join(dir, 'real.md'), join(dir, 'link.md'))
    writeFileSync(join(dir, 'big.md'), 'x'.repeat(8193))
    writeFileSync(join(dir, 'empty.md'), '')
    writeFileSync(join(dir, 'nul.md'), 'a\0b')
    for (const file of ['link.md', 'big.md', 'empty.md', 'nul.md', 'missing.md']) {
      const ep = daemon('text')
      const e = await runPrint(
        await booted(ep),
        parseArgs(['-p', 'q', '--append-system-prompt-file', file]),
        {
          ...io(),
          cwd: dir,
        },
      ).catch((x: unknown) => x)
      expect(e, file).toMatchObject({ name: 'UsageError', code: 2 })
      expect(methodsOf(ep), file).not.toContain('session/new')
    }
  })

  it('does not send the first prompt when an older daemon ignored the field', async () => {
    const ep = daemon()
    const e = await runPrint(
      await booted(ep),
      parseArgs(['-p', 'q', '--append-system-prompt', 'Answer in French.']),
      io(),
    ).catch((x: unknown) => x)
    expect(e).toMatchObject({ name: 'CommandError' })
    expect((e as Error).message).toContain('did not apply')
    expect(methodsOf(ep)).not.toContain('session/prompt')
  })

  it('does not send the first prompt when the daemon cannot report the prompt back', async () => {
    const ep = scriptedEndpoint()
    const e = await runPrint(
      await booted(ep),
      parseArgs(['-p', 'q', '--append-system-prompt', 'x']),
      io(),
    ).catch((x: unknown) => x)
    expect(e).toMatchObject({ name: 'CommandError' })
    expect(methodsOf(ep)).not.toContain('session/prompt')
  })
})

it('opens distinct headless conversations by default and loads an explicit session', async () => {
  const keys = []
  for (let i = 0; i < 2; i++) {
    const ep = scriptedEndpoint()
    await runPrint(await booted(ep), parseArgs(['-p', 'q']), io())
    const created = ep.calls.find((c) => c.method === 'session/new')?.params as
      | { _meta: Record<string, Record<string, unknown>> }
      | undefined
    keys.push(created?._meta['ai.agnes.harness']?.sessionKey)
  }
  expect(keys.every((key) => typeof key === 'string')).toBe(true)
  expect(new Set(keys).size).toBe(2)
  const ep = scriptedEndpoint()
  await runPrint(await booted(ep), parseArgs(['-p', 'q', '--session', FAKE_SESSION_ID]), io())
  expect(ep.calls.find((call) => call.method === 'session/load')?.params).toMatchObject({
    sessionId: FAKE_SESSION_ID,
  })
})
