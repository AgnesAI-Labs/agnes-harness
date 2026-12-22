import { accessSync, constants, lstatSync, readlinkSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'

import { inside } from './paths.js'
import { type HistoricalZhRules, rulesBefore } from './zh-archived.js'

// Resolve each component in filesystem order, including links with a not-yet-created tail.
export function physicalPath(cwd: string, path: string, links = 0): string {
  if (links > 40) throw new Error('Too many symbolic links')
  const full = isAbsolute(path) ? path : cwd + sep + path
  const root = parse(full).root
  let current = root
  for (const part of full.slice(root.length).split(sep === '\\' ? /[\\/]/ : sep)) {
    if (!part || part === '.') continue
    if (part === '..') {
      current = dirname(current)
      continue
    }
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) current = physicalPath(dirname(current), readlinkSync(current), links + 1)
  }
  return current
}

const controlWords = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', 'time', '{'])
type Segment = {
  program: string
  exe: string
  args: string[]
  redirects: string[]
  end: string
  conditional: boolean
  literalStatus: boolean | undefined
}
export function shellSegments(command: string, previous = false, depth = 0): Segment[] {
  if (depth > 8) return []
  const result: Segment[] = []
  let words: string[] = [],
    redirects: string[] = [],
    word = '',
    quote = '',
    pending = false,
    redirect = false
  const flush = () => {
    if (pending) (redirect ? redirects : words).push(word)
    if (pending) redirect = false
    word = ''
    pending = false
  }
  const finish = (end: string) => {
    flush()
    const literal = words.length === 1 ? words[0] : undefined
    const literalStatus =
      literal === 'false' ? false : literal === 'true' || literal === ':' ? true : undefined
    let conditional = depth > 0
    while (
      words[0] &&
      (/^[A-Za-z_]\w*=/.test(words[0]) ||
        ['command', 'exec', 'env', 'sudo', 'nohup'].includes(words[0]) ||
        (!previous && controlWords.has(words[0])))
    ) {
      conditional ||= controlWords.has(words[0]) || words[0] === 'exec'
      const prefix = words.shift()
      if (prefix === 'time' && words[0] === '-p') words.shift()
    }
    const program = words.shift() ?? ''
    const exe = basename(program)
    result.push({ program, exe, args: words, redirects, end, conditional, literalStatus })
    if (['sh', 'bash', 'zsh', 'dash'].includes(exe)) {
      const index = words.findIndex((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w))
      if (index >= 0 && words[index + 1])
        result.push(...shellSegments(words[index + 1]!, previous, depth + 1))
    }
    words = []
    redirects = []
    redirect = false
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === '\\' && quote !== "'" && i + 1 < command.length) {
      word += command[++i]
      pending = true
    } else if (quote) {
      if (c === quote) quote = ''
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      pending = true
    } else if (/[;&|\n()]/.test(c)) {
      const end = (c === '&' || c === '|') && command[i + 1] === c ? c + command[++i] : c
      finish(end)
    } else if (c === '<' || c === '>') {
      flush()
      redirect = true
    } else if (/\s/.test(c)) flush()
    else {
      word += c
      pending = true
    }
  }
  finish('')
  return result.filter((s) => s.exe || s.redirects.length)
}

// Only simple sequential lists share a directory. Unknown or conditional changes cannot prove a read.
function priorLocations(segments: Segment[], root: string, initial: string, trackCd: boolean) {
  let cwd = initial
  let known = true
  return segments.map((segment, i) => {
    const location = { ...segment, cwd, known, invalidCd: false }
    if (!trackCd || segment.exe !== 'cd') return location
    const target = cdTarget(cwd, segment.args)
    if (target === null) {
      known = false
      return { ...location, invalidCd: true }
    }
    location.invalidCd = !inside(physicalPath(root, '.'), target)
    const prev = segments[i - 1]?.end ?? ''
    known =
      known &&
      !segment.conditional &&
      !segment.redirects.length &&
      ['', '&&', ';', '\n'].includes(prev) &&
      ['', '&&', ';', '\n'].includes(segment.end)
    if (known) cwd = target
    return location
  })
}

type Directory = string | null
function union(a: Directory[], b: Directory[] = []): Directory[] {
  const paths = [...new Set([...a, ...b])]
  // Bound branching on model-generated commands. An unresolved directory cannot prove a read.
  return paths.includes(null) || paths.length > 32 ? [null] : paths
}

function cdTarget(base: Directory, args: string[], resolvePath = physicalPath): Directory {
  const operands = args[0] === '--' ? args.slice(1) : args
  const path = operands[0]
  if (!path || operands.length !== 1 || /^[-~]/.test(path) || /[$*?\x60[\]]/.test(path)) return null
  if (base === null && !isAbsolute(path)) return null
  try {
    return resolvePath(base ?? '', path)
  } catch {
    return null
  }
}

export interface OperandObservation {
  base: string
  operand: string
  physical: string | null
  reason: 'workspace' | 'authorized' | 'device' | 'outside' | 'unresolved'
}
export interface ExecutionEvidence {
  root: string
  cwd: string
  directories: CdObservation[]
  operands: OperandObservation[]
  fileContents: Record<string, string>
  expectedFiles: Record<string, string>
}

export function observedPath(evidence: ExecutionEvidence, base: string, operand: string) {
  if (operand === '.') return base
  if (operand === evidence.root) return evidence.root
  const fact = evidence.operands.find((f) => f.base === base && f.operand === operand)
  if (!fact?.physical) throw new Error('Unknown execution-time operand')
  return fact.physical
}

export interface CdObservation {
  base: string
  operand: string
  target: string
  directory: boolean
}

function isDirectory(path: string) {
  try {
    if (!statSync(path).isDirectory()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch (error) {
    return ['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
      ? false
      : undefined
  }
}

export function shellLocations(
  segments: Segment[],
  root: string,
  initial: string,
  archived: HistoricalZhRules,
  observedSuccess = true,
  observations?: readonly CdObservation[],
  record?: (fact: CdObservation) => void,
  resolvePath = physicalPath,
) {
  archived = rulesBefore(archived, 'v2.5')
  if (archived && archived !== 'v2.3' && archived !== 'v2.4')
    return priorLocations(segments, root, initial, archived === 'v2.2').map((s) => ({ ...s, bases: [s.cwd] }))

  // Each AND/OR list retains the directory of each possible success and failure.
  // A skipped command keeps the preceding status and directory until the lists join at ';'.
  let success: Directory[] = [archived ? initial : resolvePath(initial, '.')],
    failure: Directory[] = []
  const structured = segments.some((s) => s.conditional || ['(', ')', '|', '&'].includes(s.end))
  const workspace = resolvePath(root, '.')
  let precedingMayChangeDirectories = false
  const live =
    !!record && !archived && segments.some((s) => s.exe === 'cd') && isDirectory(workspace) === true
  return segments.map((s, index) => {
    const previous = segments[index - 1]?.end
    const bases = previous === '&&' ? success : previous === '||' ? failure : union(success, failure)
    let ok = bases,
      failed = bases,
      invalidCd = false
    if (s.exe === 'cd') {
      const operand = s.args.at(-1)
      const changes = bases.map((base) => {
        const target = cdTarget(base, s.args, resolvePath)
        if (
          archived ||
          structured ||
          precedingMayChangeDirectories ||
          ![';', '\n'].includes(s.end) ||
          s.redirects.length ||
          !base ||
          !operand ||
          !target
        )
          return { base, target, directory: undefined }
        const fact = observations?.find((f) => f.base === base && f.operand === operand)
        if (fact) return fact
        const directory = live && inside(workspace, target) ? isDirectory(target) : undefined
        if (directory !== undefined) record?.({ base, operand, target, directory })
        return { base, target, directory }
      })
      invalidCd = changes.some(({ target }) => !target || !inside(workspace, target))
      const targets = changes.filter((c) => c.directory !== false).map((c) => c.target)
      ok = structured ? union(bases, targets) : union(targets)
      failed = changes.filter((c) => c.directory !== true).map((c) => c.base)
      // In a successful AND-list only the success branch reaches the next command.
      // At a semicolon both outcomes reach it unless filesystem evidence resolves the change.
      if (archived === 'v2.3' && !structured && s.end !== '||' && !s.redirects.length) failed = []
    } else if (observedSuccess && !structured && !s.redirects.length) {
      // Before permission is granted, inspect both branches of every guard.
      if (s.literalStatus === false) ok = []
      if (s.literalStatus === true) failed = []
    }
    // Earlier commands may change the filesystem between inspection and the actual cd.
    precedingMayChangeDirectories ||=
      s.redirects.length > 0 ||
      !['cd', 'true', 'false', ':', 'test', '[', 'pwd', 'echo', 'ls', 'cat', 'head', 'tail'].includes(s.exe)
    success = previous === '||' ? union(success, ok) : ok
    failure = previous === '&&' ? union(failure, failed) : failed
    return {
      ...s,
      bases: bases.filter((p): p is string => p !== null),
      known: !bases.includes(null),
      invalidCd,
    }
  })
}

function awkOperands(args: string[]) {
  const operands: string[] = []
  let program = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      if (!program) i++ // First positional argument is the inline program.
      return [...operands, ...args.slice(i + 1).filter((v) => !/^[a-zA-Z_]\w*=/.test(v))]
    }
    if (['-v', '-F', '--assign', '--field-separator'].includes(arg)) {
      i++
      continue
    }
    if (/^-(?:v|F).+/.test(arg)) continue
    if (['-f', '-e', '--file', '--source'].includes(arg)) {
      if (['-f', '--file'].includes(arg) && args[i + 1]) operands.push(args[i + 1]!)
      i++
      program = true
      continue
    }
    if ((arg.startsWith('-e') && arg.length > 2) || arg.startsWith('--source=')) {
      program = true
      continue
    }
    if (arg.startsWith('--file=')) {
      operands.push(arg.slice(7))
      program = true
      continue
    }
    if (arg.startsWith('-f') && arg.length > 2) {
      operands.push(arg.slice(2))
      program = true
      continue
    }
    if (arg.startsWith('-')) continue
    if (!program) {
      program = true
      continue
    }
    if (!/^[a-zA-Z_]\w*=/.test(arg)) operands.push(arg)
  }
  return operands
}
export function pathOperands(s: Segment) {
  return [s.program, ...(s.exe === 'awk' ? awkOperands(s.args) : s.args), ...s.redirects]
}
export function destructiveCommand(command: string, previous = false) {
  return shellSegments(command, previous).some(
    ({ exe, args }) =>
      (['rm', 'mv', 'truncate', 'rmdir'].includes(exe) && args.some((v) => !v.startsWith('-'))) ||
      (exe === 'git' && args[0] === 'clean' && !args.some((v) => v === '--dry-run' || /^-[\w]*n/.test(v))),
  )
}

export function readEvidence(
  call: {
    name: string
    args: unknown
    isError?: boolean
    resultTextPreview?: string
    cdObservations?: CdObservation[]
    execution?: ExecutionEvidence
  },
  cwd: string,
  file: string,
  archived: HistoricalZhRules = false,
  contents: (string | undefined)[] = [],
) {
  archived = rulesBefore(archived, 'v2.6')
  if (call.isError !== false || !call.resultTextPreview?.trim()) return false
  const a = (call.args ?? {}) as Record<string, unknown>
  const execution = call.execution
  const resolvePath = execution
    ? (base: string, operand: string) => observedPath(execution, base, operand)
    : archived
      ? physicalPath
      : (base: string, operand: string) => resolve(base, operand)
  const matches = (path: unknown, base = cwd) => {
    if (typeof path !== 'string') return false
    if (execution) {
      const fact = execution.operands.find((f) => f.base === base && f.operand === path)
      return fact?.reason === 'workspace' && fact.physical === execution.expectedFiles[file]
    }
    return resolvePath(base, path) === resolvePath(cwd, file)
  }
  if (call.name === 'read' || call.name === 'grep') return matches(a.path ?? a.file_path)
  const command = a.command
  if (call.name !== 'shell' || typeof command !== 'string') return false
  const base = execution?.cwd ?? (typeof a.cwd === 'string' ? resolvePath(cwd, a.cwd) : resolvePath(cwd, '.'))
  const previous = archived === 'v2'
  const trackCd =
    !archived || archived === 'v2.5' || archived === 'v2.2' || archived === 'v2.3' || archived === 'v2.4'
  const segments = shellLocations(
    shellSegments(command, previous),
    cwd,
    base,
    archived,
    true,
    execution?.directories ?? call.cdObservations,
    undefined,
    resolvePath,
  )
  if (trackCd && (!inside(resolvePath(cwd, '.'), base) || segments.some((s) => s.invalidCd || !s.known)))
    return false
  const preview = call.resultTextPreview
  if (/(?:exit(?:ed)?(?: with)? code|exit_code)["\s:=]+[1-9]/i.test(preview)) return false
  let tail = segments
  if (previous) {
    if (segments.length !== 1) return false
  } else {
    // A failed leading cd can write stderr even when the final reader succeeds in its original cwd.
    const first = segments[0]
    const cdError =
      (!archived || archived === 'v2.5') &&
      segments.length === 2 &&
      first?.exe === 'cd' &&
      first.end === ';' &&
      preview.match(/^([\s\S]+?)\n+\[stderr\]\s*\n([^\n]+)\n+\[exit 0\]\s*$/i)
    const onlyCdError =
      cdError &&
      segments[1]?.bases.length === 1 &&
      segments[1].bases[0] === base &&
      first.args.at(-1) &&
      cdError[2]!.includes(first.args.at(-1)!) &&
      /\bcd\b.*(?:no such file|not a directory|can't cd|cannot cd)|(?:can't|cannot) cd to/i.test(cdError[2]!)
    if (
      /\[exit [1-9]|command failed/i.test(preview) ||
      (/\[stderr\]/i.test(preview) && !onlyCdError) ||
      segments.some(
        (s) =>
          s.conditional ||
          (!trackCd && s.exe === 'cd') ||
          ['exit', 'return', 'eval', '.', 'source'].includes(s.exe),
      )
    )
      return false
    // Only a successful final AND-list guarantees each operand ran and succeeded.
    const start = segments.slice(0, -1).findLastIndex((s) => s.end === ';' || s.end === '\n') + 1
    // A read from an earlier sequential command also has evidence when the result contains
    // the known file contents and the command itself didn't supply that text.
    const observedContents = execution ? [execution.fileContents[file]] : contents
    const outputMatches = observedContents.some(
      (v) => v?.trim() && preview.includes(v.trim()) && !command.includes(v.trim()),
    )
    const plainList = segments.every((s) => ['', ';', '\n', '&&'].includes(s.end) && !s.redirects.length)
    tail = segments.slice(start)
    if (!tail.every((s, i) => s.end === '&&' || (i === tail.length - 1 && ['', ';', '\n'].includes(s.end))))
      return false
    if (outputMatches && plainList) {
      let precededBySetup = true
      const earlier = segments.slice(0, start).filter((s, i) => {
        const first = i === 0 || [';', '\n'].includes(segments[i - 1]!.end)
        if (first) precededBySetup = true
        const eligible = first || (trackCd && precededBySetup)
        // A previously skipped AND-list cannot establish a read through some other command's output.
        precededBySetup &&= ['cd', 'echo', 'printf', 'pwd'].includes(s.exe)
        return eligible
      })
      tail = [...earlier, ...tail]
    }
  }
  return tail.some((segment) => {
    if (!['cat', 'head', 'tail', 'awk'].includes(segment.exe)) return false
    const files =
      segment.exe === 'awk'
        ? awkOperands(segment.args)
        : segment.args.filter(
            (v, i, all) =>
              !v.startsWith('-') && !['-n', '-c', '--lines', '--bytes'].includes(all[i - 1] ?? ''),
          )
    return segment.bases.length > 0 && files.some((v) => segment.bases.every((base) => matches(v, base)))
  })
}
