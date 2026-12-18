import { abbreviates, program } from './arguments.js'

export type SegmentSyntax = {
  piped: boolean
  glob: boolean
  lists: ReadonlySet<string> | undefined
  windows: boolean
  primary: boolean
  bulk?: boolean
  powershell?: boolean
}

export function powerShellPreview(options: readonly string[]): boolean {
  return (
    options.some(
      (word, i) =>
        /^-whatif(?::\$true)?$/i.test(word) &&
        !/^-(?:path|literalpath|filter|include|exclude)$/i.test(options[i - 1] ?? ''),
    ) && !options.some((word) => /^-whatif:\$false$/i.test(word))
  )
}

// PowerShell has several aliases in common with POSIX tools and cmd.exe. A preview must be
// an option, never a filename after -- or an argument supplied to a path parameter.
export function removal(words: readonly string[]) {
  const name = program(words[0] ?? '')
  if (!['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri'].includes(name)) return
  const end = words.indexOf('--')
  const options = words.slice(1, end < 0 ? undefined : end).flatMap((word) => {
    const path = /^(-(?:literalpath|path)):(.+)$/i.exec(word)
    return path ? [path[1]!, path[2]!] : [word]
  })
  const cmd = options.some((word) => /^\/s$/i.test(word))
  const powershell = name === 'remove-item' || name === 'ri'
  const recurse = options.some((word) => {
    const flag = word.toLowerCase().replace(/:\$true$/, '')
    return flag.length >= 2 && '-recurse'.startsWith(flag)
  })
  // A PowerShell parameter such as -Force, -LiteralPath or -Recurse:$false is a single
  // word. Only parse a POSIX option cluster when every letter is an rm flag.
  const recursive =
    cmd ||
    recurse ||
    (name === 'rm' &&
      options.some(
        (flag) => abbreviates(flag, '--recursive') || (/^-[dfiIPRrvWx]+$/.test(flag) && /[Rr]/.test(flag)),
      ))
  const preview =
    !cmd &&
    (powershell || ((recurse || !recursive) && !/[\\/]|\.(?:exe|cmd|com)$/i.test(words[0] ?? ''))) &&
    powerShellPreview(options)
  return { name, recursive, preview, powershell, options, end }
}

// Git itself needs no extra approval. The caller still walks command chains, wrappers and
// actual shell payloads, including those launched by Git.
export function destructiveWords(words: readonly string[], syntax?: SegmentSyntax): string | undefined {
  const name = program(words[0] ?? '')
  if (
    name === 'find' &&
    words.some(
      (word, i) =>
        word === '-delete' && !/^-(?:i?(?:name|path|regex|lname)|wholename)$/.test(words[i - 1] ?? ''),
    )
  )
    return name
  const action = removal(words)
  if (!action || action.preview) return
  if (action.recursive || syntax?.bulk) return name
  const { options, end } = action
  const dos = /^(?:del|erase|rd|rmdir)$/.test(name)
  const ps =
    action.powershell ||
    syntax?.powershell ||
    options.some((word) => /^-(?:literalpath|path|force)$/i.test(word))
  const args = end < 0 ? options : options.concat(words.slice(end + 1))
  const paths = args.filter((word, i) => {
    // Descriptors and redirect destinations do not add deletion targets, even after --.
    if (/^\d*[<>]/.test(word) || /^\d*[<>]+$/.test(args[i - 1] ?? '')) return false
    if (i >= options.length) return true
    if (word.startsWith('-') || (dos && /^\/(?:[fpqs]|a(?::?[-rhsai]*)?)$/i.test(word))) return false
    return !/^-(?:erroraction|ea|errorvariable|ev|warningaction|wa|warningvariable|wv|informationaction|infa|informationvariable|iv|outvariable|ov|outbuffer|ob|filter|include|exclude|credential)$/i.test(
      options[i - 1] ?? '',
    )
  })
  // The Windows fallback sees a POSIX escaped space as two arguments.
  if (paths.length > 1 && (!syntax?.windows || ps || dos)) return name
  if (ps && paths.some((path) => syntax?.lists?.has(path))) return name
  if (options.some((word) => /^-literalpath$/i.test(word)) && end < 0) return
  // A pipeline can supply a collection when there is no named target. Piping a response
  // to an interactive single-file removal does not turn it into a bulk delete.
  if (syntax?.piped && !paths.length) return name

  // PowerShell expands patterns even inside quotes. POSIX shells only expand unquoted globs.
  if (
    (syntax?.glob ||
      action.powershell ||
      (syntax?.powershell && name === 'rm' && !/[\\/]|\.(?:exe|cmd|com)$/i.test(words[0] ?? '')) ||
      dos ||
      options.some((word) => /^-(?:path|force)$/i.test(word))) &&
    paths.some((word) => /[*?]|\[[^\]]+\]/.test(word) || (syntax?.glob && word.includes('{')))
  )
    return name
  return
}
