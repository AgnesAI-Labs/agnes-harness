const REFS = 'https://github.com/AgnesAI-Labs/agnes-harness.git/info/refs?service=git-upload-pack'
const CONTENT_TYPE = 'application/x-git-upload-pack-advertisement'
const MAX_BYTES = 1_048_576

export class GithubReadError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Only v0 ref discovery: never negotiate objects, execute Git or consult credentials. */
function mainRef(bytes: Buffer): string {
  let offset = 0
  const packet = () => {
    const header = bytes.subarray(offset, offset + 4).toString('utf8')
    if (!/^[0-9a-f]{4}$/.test(header)) throw new GithubReadError('github-invalid-response')
    const length = Number.parseInt(header, 16)
    offset += 4
    if (length === 0) return null
    if (length < 5 || length > 65520 || offset + length - 4 > bytes.length)
      throw new GithubReadError('github-invalid-response')
    const value = bytes.subarray(offset, offset + length - 4).toString('utf8')
    offset += length - 4
    return value
  }
  if (packet() !== '# service=git-upload-pack\n' || packet() !== null)
    throw new GithubReadError('github-invalid-response')
  let main: string | undefined
  let count = 0
  for (;;) {
    const value = packet()
    if (value === null) break
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Git uses NUL-delimited capabilities; ref names must reject control characters.
    const ref = /^([a-f0-9]{40}) ([^\x00-\x20\x7f]+)(?:\0([^\n]*))?\n$/.exec(value)
    if (!ref || (ref[3] !== undefined && count !== 0)) throw new GithubReadError('github-invalid-response')
    count++
    if (ref[2] === 'refs/heads/main') {
      if (main || /^0{40}$/.test(ref[1]!)) throw new GithubReadError('github-invalid-response')
      main = ref[1]
    }
  }
  if (offset !== bytes.length || !main) throw new GithubReadError('github-invalid-response')
  return main
}

async function discover(
  fetcher: typeof fetch,
  signal: AbortSignal,
  setReader: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
) {
  const response = await fetcher(REFS, {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    headers: { Accept: CONTENT_TYPE, 'User-Agent': 'Agnes-Harness-Version-Check' },
    signal,
  })
  const reader = response.body?.getReader()
  if (reader) setReader(reader)
  signal.throwIfAborted()
  if (response.status !== 200) {
    const limited =
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'))
    throw new GithubReadError(limited ? 'github-rate-limit' : 'github-unavailable')
  }
  if (response.headers.get('content-type')?.split(';')[0]?.trim() !== CONTENT_TYPE || !reader)
    throw new GithubReadError('github-invalid-response')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    signal.throwIfAborted()
    if (done) break
    size += value.byteLength
    if (size > MAX_BYTES) throw new GithubReadError('github-response-too-large')
    chunks.push(value)
  }
  return mainRef(Buffer.concat(chunks))
}

/** One anonymous HTTPS query with a total deadline covering headers and the response body. */
export function githubMainSha(fetcher: typeof fetch = fetch): Promise<string> {
  const controller = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let onTimeout: () => void = () => undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    onTimeout = () => {
      controller.abort()
      reject(new GithubReadError('github-timeout'))
    }
  })
  const timer = setTimeout(onTimeout, 15_000)
  return Promise.race([
    discover(fetcher, controller.signal, (value) => {
      reader = value
      if (controller.signal.aborted) void value.cancel().catch(() => undefined)
    }),
    timeout,
  ])
    .catch((error) => {
      throw controller.signal.aborted
        ? new GithubReadError('github-timeout')
        : error instanceof GithubReadError
          ? error
          : new GithubReadError('github-unavailable')
    })
    .finally(() => {
      clearTimeout(timer)
      void reader?.cancel().catch(() => undefined)
    })
}
