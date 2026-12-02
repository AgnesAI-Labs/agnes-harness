import { type PrintIO, printTurn } from './modes/print.js'
import { printOutput } from './output/stdout.js'
import type { Booted, ParsedArgs } from './types.js'

export async function runPrint(booted: Booted, p: ParsedArgs, io: PrintIO): Promise<number> {
  const stdout = printOutput(io.stdout, io.onOutputProgress)
  try {
    try {
      return await printTurn(booted, p, io, stdout)
    } finally {
      await stdout.drained()
    }
  } catch (error) {
    if (stdout.exitOnStall === undefined) throw error
    io.stderr.write('agh: stdout stopped draining. Output is incomplete.\n')
    return stdout.exitOnStall
  } finally {
    await stdout.close()
  }
}
