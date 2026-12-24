import { safeAuthoringDiagnostics } from '@agnes/error-sanitization'
import {
  type PackageAdminError,
  type PackagePreview,
  type PluginFailureHelp,
  pluginFailureHelp,
  rpcError,
  validatePackageAdminData,
} from '@agnes/protocol'
import { packageSourceFailure } from './source-failure.js'

const refusalHints = {
  'package-running': 'Disable the package first, wait for it to stop, then retry removal.',
  'cleanup-pending':
    'Disable the package first and wait for its resource cleanup to finish, then retry removal.',
  'activation-unavailable':
    'Restore the package runtime connection so its stopped state can be verified, then retry removal.',
  residue:
    'Disable the package first, wait for its live extension resources to be released, then retry removal.',
  dependents: 'Remove or update packages that depend on this package before retrying removal.',
} as const

export function removalRefusal(
  reason: 'package-running' | 'cleanup-pending' | 'activation-unavailable',
  id: string,
) {
  return {
    code: 'E_PACKAGE_STATE',
    detail: { reason, blockers: [{ code: 'generation', references: [id, reason] }] },
  }
}

/** RPC carries controlled diagnostics, never raw exception messages or detail bags. */
export function operationError(error: PackageAdminError): never {
  throw rpcError('SEMANTIC_REJECTED', {
    reason: error.code,
    diagnostics: safeAuthoringDiagnostics(error.diagnostics),
  })
}

/**
 * A refusal that recovery cannot heal names the local file to restore (for example a damaged tree or
 * audit line). The admin caller owns this machine, so the path is shown in the fix hint.
 */
/** Help for a refused package call: the closed hint for its reason, plus the local file it names. */
export function failureHelp(
  blockers: readonly { references: readonly string[] }[],
  detail: Record<string, unknown> | undefined,
  fallback: unknown,
): PluginFailureHelp {
  const reason = blockers.some((b) => b.references.includes('capability-blocked'))
    ? 'capability blocked'
    : String(detail?.reason ?? fallback)
  const help = pluginFailureHelp(reason)
  const fixHint = Object.hasOwn(refusalHints, reason)
    ? refusalHints[reason as keyof typeof refusalHints]
    : undefined
  return recoveryHint(fixHint ? { ...help, fixHint } : help, detail)
}

export function recoveryHint<T extends { fixHint?: string }>(
  help: T,
  detail: Record<string, unknown> | undefined,
): T {
  if (typeof detail?.path !== 'string' || !detail.path) return help
  const repair = typeof detail.repair === 'string' ? ` ${detail.repair}` : ''
  const base = help.fixHint ? `${help.fixHint} ` : ''
  return { ...help, fixHint: `${base}File: ${detail.path}.${repair}`.slice(0, 512) }
}

export const safeMessage: Record<PackageAdminError['code'], string> = {
  E_PACKAGE_PROVENANCE: 'Package provenance verification failed. Reinstall from a verified source.',
  E_PACKAGE_SOURCE_POLICY: 'The administrator policy does not allow this package source.',

  E_PACKAGE_SOURCE: 'The package source could not be accepted.',
  E_PACKAGE_INTEGRITY: 'Package data could not be verified.',
  E_PACKAGE_TRUST: 'The package does not meet the required trust policy.',
  E_PACKAGE_STATE: 'The package operation cannot run in the current state.',
  E_PACKAGE_BLOCKED: 'The package operation is blocked by active references or policy.',
  E_PACKAGE_PREVIEW_STALE: 'The preview no longer matches the package source.',
  E_PACKAGE_CANCELLED: 'The package operation was cancelled.',
  E_PACKAGE_BUSY: 'Another package operation is using this profile. Try again shortly.',
}
const safeWarningMessage = {
  'unverified-provenance': 'Package provenance has not been independently verified.',
  unlicensed: 'Package license information is unavailable.',
  'capability-change': 'The package requests capabilities that require review.',
  'runtime-support-change': 'The package runtime support changed.',
  'dependency-change': 'The package dependency set changed.',
  'service-grant-change': 'The package service grants changed.',
  'side-call-undeclared':
    'A plugin row injects sideCall without declaring the model capability, so it cannot call models.',
} as const

export function safeBlockers(input: unknown): PackageAdminError['blockers'] {
  const safeReference = (value: string): string =>
    /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/.test(value) && !/[A-Za-z0-9_-]{40,}/.test(value)
      ? value
      : 'redacted'
  if (!Array.isArray(input)) return []
  return input
    .filter((value) => validatePackageAdminData('PackageBlocker', value).ok)
    .map((value) => ({
      code: (value as { code: PackageAdminError['blockers'][number]['code'] }).code,
      references: (value as { references: string[] }).references.map(safeReference),
    }))
}

export function safeWarnings(input: unknown): PackagePreview['warnings'] {
  if (!Array.isArray(input)) return []
  return input
    .filter((value) => validatePackageAdminData('PackageWarning', value).ok)
    .map((value) => {
      const code = (value as { code: keyof typeof safeWarningMessage }).code
      return { code, safeMessage: safeWarningMessage[code] }
    })
}

export function packageError(error: unknown): PackageAdminError {
  const raw = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const code: PackageAdminError['code'] =
    typeof raw.code === 'string' && Object.hasOwn(safeMessage, raw.code)
      ? (raw.code as PackageAdminError['code'])
      : 'E_PACKAGE_STATE'
  const detail =
    raw.detail && typeof raw.detail === 'object' ? (raw.detail as Record<string, unknown>) : undefined
  const blockers = safeBlockers(
    detail?.blockers ??
      (detail?.reason === 'residue'
        ? [{ code: 'generation', references: ['live-extension-resources'] }]
        : []),
  )
  const sourceFailure = packageSourceFailure(code, detail?.reason)
  return {
    code,
    ...(sourceFailure ? { sourceFailure } : {}),
    safeMessage: safeMessage[code],
    blockers,
    diagnostics: safeAuthoringDiagnostics(detail?.diagnostics),
    ...failureHelp(blockers, detail, raw.message ?? code),
  }
}
