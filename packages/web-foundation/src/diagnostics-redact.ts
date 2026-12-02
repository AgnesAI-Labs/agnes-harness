import { redact, redactDiagnosticText as scrubText } from '@agnes/error-sanitization'

export { redactDiagnostic, redactDiagnosticArguments } from '@agnes/error-sanitization'
export const REDACTED = '***REDACTED***'
const rules = { placeholder: REDACTED, secrets: true, paths: false as const, pii: false, custom: [] }
const scrub = (text: string) => redact(text, rules)
export const redactDiagnosticText = (text: string) => scrubText(text, scrub)
