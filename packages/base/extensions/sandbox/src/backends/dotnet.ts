// Run inside Seatbelt. Keep the executable and all arguments positional, including
// project names containing shell syntax. Only MSBuild needs to avoid socket binds.
const build = `
if [ ! -d "\${TMPDIR-}" ] || [ ! -w "$TMPDIR" ]; then
  agh_tmp=$(/usr/bin/mktemp -d ./.agh-dotnet-XXXXXXXX) || exit 1
  trap '/bin/rm -rf "$agh_tmp"' EXIT
  TMPDIR=$(/bin/pwd -P) || exit 1
  export TMPDIR="$TMPDIR/$agh_tmp"
fi
export UseSharedCompilation="\${UseSharedCompilation-false}"
for arg do
  case "\${arg%%:*}" in
    [-/][mM]|[-/][mM][aA][xX][cC][pP][uU][cC][oO][uU][nN][tT]) command "$@"; exit $? ;;
  esac
done
command "$@" -m:1
`

// A function lets the shell parse quotes, substitutions and compound commands itself.
// Its subshell keeps temp files, traps and compiler settings local to one build.
const shellFunction = `dotnet() (
  case "\${1-}" in
    build|msbuild|restore) set -- dotnet "$@" ;;
    *) command dotnet "$@"; exit $? ;;
  esac
  ${build}
)
`

export function seatbeltBuildCommand(argv: string[]): string[] {
  const [file, verb, source] = argv
  if (file && /(?:^|\/)dotnet$/.test(file) && (verb === 'build' || verb === 'msbuild' || verb === 'restore'))
    return ['/bin/sh', '-c', build, 'agh-dotnet', ...argv]
  if (
    file &&
    /(?:^|\/)(?:sh|bash|zsh)$/.test(file) &&
    (verb === '-c' || verb === '-lc') &&
    source &&
    /\bdotnet\s+(?:build|msbuild|restore)\b/.test(source)
  )
    return [file, verb, shellFunction + source, ...argv.slice(3)]
  // The host's shell expansion is `sh -c <pick bash or sh> <command>`: the command is `$0` there.
  const command = argv[3]
  if (
    file &&
    /(?:^|\/)sh$/.test(file) &&
    verb === '-c' &&
    argv.length === 4 &&
    command &&
    /\bdotnet\s+(?:build|msbuild|restore)\b/.test(command)
  )
    return [file, verb, source as string, shellFunction + command]
  return argv
}
