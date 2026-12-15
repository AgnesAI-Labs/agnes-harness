/** Compress repeated labels only when the native workspace references confirm
 * every displayed path. A line number is never dropped or moved to another file.
 * The search tool, including spill and access decisions, has already finished. */
export function groupedGrep(
  text: string,
  info: Record<string, unknown> | undefined,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (
    !args ||
    (args.context !== undefined && args.context !== 0) ||
    info?.schema !== 'agh.path-references/1' ||
    !Array.isArray(info.references) ||
    typeof info.truncated !== 'boolean' ||
    !Number.isSafeInteger(info.total)
  )
    return
  const rows = text.split('\n')
  const output: string[] = []
  let path = ''
  let files = 0
  let matches = 0
  let previous: string | undefined
  let numbers: string[] = []
  const flush = () => {
    if (numbers.length) output.push(`${numbers.join(',')}:${previous}`)
    numbers = []
  }
  for (const row of rows) {
    const hit = /^([^:\r\n]+):([1-9]\d*):(.*)$/u.exec(row)
    if (!hit) break
    const [, name, line, value] = hit
    if (!name || !line || value === undefined || !Number.isSafeInteger(Number(line))) return
    if (name !== path) {
      const ref = info.references[files]
      if (ref?.kind !== 'file' || typeof ref.path !== 'string') return
      // A scoped grep may label paths relative to its search root. Never add
      // the undisplayed prefix from the workspace reference to the output.
      if (ref.path !== name && !(args.path && ref.path.endsWith(`/${name}`))) return
      flush()
      path = name
      files++
      output.push(JSON.stringify(path))
    }
    if (previous !== value) flush()
    numbers.push(line)
    previous = value
    matches++
  }
  if (!matches || files !== info.references.length || Number(info.total) < files) return
  flush()
  const notes = rows.slice(matches)
  let partial = info.truncated || files < Number(info.total)
  for (const note of notes) {
    if (note.startsWith('[not searched: ')) continue
    if (
      !/^\[(limit \d+ reached|Search row limit reached|search incomplete:|match capture limit reached|search stopped after |4 MiB aggregate match limit reached|\d+ binary file)/.test(
        note,
      )
    )
      return
    partial = true
  }
  const count = `${matches} matching line${matches === 1 ? '' : 's'}`
  const header = `[${partial ? 'At least ' : ''}${count} in ${files}${files === 1 ? ' file]' : ' files]'}`
  return [header, ...output, ...notes].join('\n')
}
