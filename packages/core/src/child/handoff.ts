import { clipText } from './failure.js'

/** Keep the full answer in the child ledger. Paths are atomic: never turn a clipped prefix into an artifact reference. */
export function compactChildHandoff(findings: string, verifiedPaths: readonly string[] = [], risks = '') {
  const summary = clipText(findings.trim(), 640)
  const outstanding = clipText(risks.trim(), 320)
  const paths: string[] = []
  let pathChars = 0
  for (const path of verifiedPaths) {
    if (!path || pathChars + path.length + 1 > 240) continue
    paths.push(path)
    pathChars += path.length + 1
  }
  return {
    findings: summary,
    verifiedPaths: paths,
    risks: outstanding,
    truncated:
      summary !== findings.trim() || outstanding !== risks.trim() || paths.length < verifiedPaths.length,
  }
}
