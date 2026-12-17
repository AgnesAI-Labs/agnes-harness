import type { ProcessExit } from '@agnes/extension-api'
import type { fakeToolContext } from '../../../../testkit/tool-context.js'

type Tool = ReturnType<typeof fakeToolContext>

/** What the registry asked the Host to start; each process runs until the test or a signal ends it. */
export function fakeProcesses(tool: Tool) {
  const opened: {
    argv: readonly string[]
    cwd: string | undefined
    env: Readonly<Record<string, string>> | undefined
    script: string
    closed: boolean
  }[] = []
  tool.sandbox.openProcess = async (request) => {
    let end!: () => void
    const exited = new Promise<{ code: number }>((resolve) => {
      end = () => resolve({ code: 0 })
    })
    const record = { argv: request.argv, cwd: request.cwd, env: request.env, script: '', closed: false }
    opened.push(record)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: () => () => {},
      write: async (script) => {
        record.script += script
      },
      resize: async () => {},
      signal: async () => end(),
      close: async () => {
        record.closed = true
        end()
      },
    }
  }
  return opened
}

/** Processes the test drives: what each printed and how it ended. */
export function drivenProcesses(tool: Tool) {
  const procs: {
    emit(text: string, stream?: 'stdout' | 'stderr'): void
    end(code: number): Promise<void>
    /** Ends the way the Host reports it, for example by a signal with no code of its own. */
    exit(value: ProcessExit): void
    signals: string[]
    /** Ignores the termination signal. */
    stubborn: boolean
    closed: boolean
    /** Set to let the Host hand the process over at session close. */
    released: boolean
  }[] = []
  tool.sandbox.openProcess = async () => {
    let listener: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void = () => {}
    let exit!: (value: ProcessExit) => void
    const exited = new Promise<ProcessExit>((done) => {
      exit = done
    })
    const proc = {
      emit: (text: string, stream: 'stdout' | 'stderr' = 'stdout') => listener({ stream, text }),
      async end(code: number) {
        exit({ code })
        await new Promise((settled) => setTimeout(settled, 0))
      },
      exit: (value: ProcessExit) => exit(value),
      signals: [] as string[],
      stubborn: false,
      closed: false,
      released: false,
    }
    procs.push(proc)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: (fn) => {
        listener = fn
        return () => {}
      },
      write: async () => {},
      resize: async () => {},
      signal: async (signal) => {
        proc.signals.push(signal)
        if (!proc.stubborn) exit({ code: 143 })
      },
      close: async () => {
        proc.closed = true
        exit({ code: -1 })
      },
      release: async () => {
        proc.released = true
      },
    }
  }
  return procs
}

export const textOf = (result: { content: { type: string }[] }) =>
  (result.content[0] as { type: 'text'; text: string }).text
