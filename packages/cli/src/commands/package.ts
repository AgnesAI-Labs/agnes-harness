import { escapeControl } from '@agnes/cli-tui'
import { bundledReleaseEntry, matchesShippedRelease, shippedBundledRelease } from '@agnes/package-manager'
import type {
  PackageInstalledDescriptor,
  PackageOperation,
  PackagePreview,
  PackageSource,
} from '@agnes/protocol'
import type { NodeClient } from '@agnes/sdk'
import { UsageError } from '../errors.js'
import {
  activateReviewedPackage,
  formatPackageOperation as formatOperation,
  formatPreview,
  inspectPackage,
  installPreview,
  newPackageCommandId,
  parsePackageSource,
  rollbackReviewed,
  waitForPackageOperation,
} from '../tui/package-admin.js'
import type { ParsedArgs } from '../types.js'

export {
  formatPreview,
  inspectPackage,
  installPreview,
  newPackageCommandId,
  parsePackageSource,
  waitForPackageOperation,
} from '../tui/package-admin.js'

export type PackageCommandIO = {
  write(text: string): void
  confirm(
    preview: Pick<PackagePreview, 'id' | 'version' | 'integrity'>,
    action?: 'install' | 'trust' | 'enable' | 'update source and enable' | 'rollback',
  ): Promise<boolean>
  confirmEnable?(installed: PackageInstalledDescriptor, action?: 'trust' | 'enable'): Promise<boolean>
}

async function confirmPreview(
  p: ParsedArgs,
  io: PackageCommandIO,
  preview: Pick<PackagePreview, 'id' | 'version' | 'integrity'>,
  action: 'install' | 'trust' | 'enable' | 'update source and enable' = 'install',
): Promise<boolean> {
  return p.yes === true || io.confirm(preview, action)
}

/** A preview with blockers installs nothing. A shipped plugin taken from another path is named by the
 * command that installs it from the source provided with this AGH. */
function refuseBlocked(preview: PackagePreview): void {
  if (preview.blockers.length === 0) return
  const reserved = preview.blockers.find((b) => b.references[0] === 'bundled-origin-required')?.references[1]
  throw new UsageError(
    reserved
      ? `${preview.id} runs only from the copy provided with this AGH, not from another source; install or upgrade it with agh plugins add ${reserved}`
      : 'package preview has blockers; resolve the blockers above and inspect again',
  )
}

async function confirmInstalled(
  p: ParsedArgs,
  io: PackageCommandIO,
  installed: PackageInstalledDescriptor,
  action: 'trust' | 'enable',
): Promise<boolean> {
  if (p.yes) return true
  return io.confirmEnable ? io.confirmEnable(installed, action) : io.confirm(installed, action)
}

function formatInstalled(entry: PackageInstalledDescriptor): string {
  const summary = `${entry.id}@${entry.version} desired=${entry.desired} actual=${entry.actual} trusted=${entry.trusted}`
  const status = entry.primaryStatus
  return status?.reasonCode === 'dependency-missing'
    ? `${summary} — ${escapeControl(status.reason.en).replace(/\s+/g, ' ')}`
    : summary
}

function requireArg(args: readonly string[], index: number, usage: string): string {
  const value = args[index]
  if (!value) throw new UsageError(`usage: ${usage}`)
  return value
}

async function directOperation(
  client: NodeClient,
  profile: string,
  kind: 'enable' | 'disable' | 'remove',
  id: string,
  expectedInstalledIntegrity?: string,
): Promise<PackageOperation> {
  const base = { profile, clientId: await client.clientId(), commandId: newPackageCommandId(kind), id }
  const receipt =
    kind === 'enable' && expectedInstalledIntegrity
      ? await client.packages.enable({ ...base, expectedInstalledIntegrity })
      : await client.packages[kind](base)
  return waitForPackageOperation(client, receipt)
}

/** `agh plugins add` over an installed id: update (or repair) to the reviewed bytes and activate them. */
async function updateInstalled(
  p: ParsedArgs,
  client: NodeClient,
  io: PackageCommandIO,
  profile: string,
  preview: PackagePreview,
  current: PackageInstalledDescriptor,
): Promise<void> {
  if (current.actual === 'restart-required')
    throw new Error('E_GENERATION_RESTART_REQUIRED: this plugin requires a restart')
  const same = current.integrity === preview.integrity
  const sourceChanged =
    current.source.type !== preview.source.type ||
    current.source.ref !== preview.source.ref ||
    current.provenance?.resolvedLocation !== preview.provenance.resolvedLocation
  const sameGrant = same && current.capabilityHash === preview.capabilityHash && current.trusted
  if (sameGrant && !sourceChanged && current.actual === 'running') {
    io.write(`${current.id}@${current.version} is already installed, trusted and running; nothing to do.\n`)
    return
  }
  io.write(
    sameGrant && sourceChanged
      ? `Source change: ${current.provenance?.resolvedLocation ?? current.source.ref} → ${preview.provenance.resolvedLocation ?? preview.source.ref}\nintegrity ${preview.integrity}\ncapabilityHash ${preview.capabilityHash}\nblockers ${preview.blockers.map((b) => b.references.join(', ')).join('; ') || 'none'}\nContent and capabilities unchanged; existing trust applies. Confirmation will update the source and enable this reviewed version.\n`
      : same
        ? `${formatPreview(preview, { activate: true, repair: true })}\n`
        : `${formatPreview(preview, { activate: true, installedVersion: current.version })}\n`,
  )
  refuseBlocked(preview)
  if (
    !(await confirmPreview(
      p,
      io,
      preview,
      sameGrant && sourceChanged ? 'update source and enable' : 'install',
    ))
  ) {
    io.write('Update cancelled.\n')
    return
  }
  const operation = await activateReviewedPackage(client, profile, preview, current, { reenable: true })
  if (operation) io.write(`${formatOperation(operation)}\n`)
}

/** A package id as the catalog names it, such as `@agnes/superagent`. */
const PACKAGE_ID = /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)$/
/**
 * Parses a package source. A package id is not one: a catalog package, such as a bundled plugin, is named by the
 * command that installs it from its source, and every other refusal says how sources are written.
 */
async function sourceOf(client: NodeClient, profile: string, value: string): Promise<PackageSource> {
  try {
    return parsePackageSource(value)
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'UsageError') throw error
    const entry = PACKAGE_ID.test(value)
      ? await client.packages.catalog.get({ profile, id: value }).catch(() => undefined)
      : undefined
    throw new UsageError(
      entry
        ? `${value} is a package name, not a source; install it from the marketplace in the Web admin, or with agh plugins add ${entry.source.ref}`
        : `${error.message}; a catalog package installs from the marketplace in the Web admin`,
    )
  }
}

export async function runPackageCommand(
  p: ParsedArgs,
  client: NodeClient,
  io: PackageCommandIO,
): Promise<void> {
  const profile = p.profile ?? 'local-dev'
  const args = p.command === 'install' ? ['add', ...p.positional] : p.positional
  const action = args[0] ?? 'status'
  switch (action) {
    case 'status':
    case 'list': {
      const result = await client.packages.list({ profile })
      if (p.json) {
        io.write(JSON.stringify(result, null, 2))
        return
      }
      io.write(
        result.packages.length === 0
          ? 'No packages installed.'
          : result.packages.map(formatInstalled).join('\n'),
      )
      return
    }
    case 'catalog': {
      const page = await client.packages.catalog.list({
        profile,
        ...(args[1] ? { query: args[1] } : {}),
      })
      io.write(
        page.items.length === 0
          ? 'No catalog packages found.'
          : page.items.map((item) => `${item.id}@${item.version}`).join('\n'),
      )
      return
    }
    case 'inspect': {
      const preview = await inspectPackage(
        client,
        profile,
        await sourceOf(client, profile, requireArg(args, 1, 'agh package inspect <source>')),
      )
      io.write(formatPreview(preview))
      return
    }
    case 'add': {
      const source = await sourceOf(client, profile, requireArg(args, 1, 'agh install <source>'))
      const preview = await inspectPackage(client, profile, source)
      // Desktop enables this built-in without a trust prompt. Pin the reviewed bytes
      // before either a new install or an update can grant the package any capabilities.
      if (p.command === 'plugins' && source.ref === 'file:./bundled-plugins/computer-use') {
        const entry = bundledReleaseEntry(preview.id, preview.source)
        if (
          !entry ||
          entry.ref !== source.ref ||
          !matchesShippedRelease(
            entry,
            { version: preview.version, digest: preview.integrity },
            shippedBundledRelease(entry.ref),
          )
        ) {
          throw new UsageError('Cannot verify the bundled Computer Use plugin')
        }
      }
      const current = (await client.packages.list({ profile })).packages.find(
        (entry) => entry.id === preview.id,
      )
      if (current) {
        if (p.command !== 'plugins')
          throw new UsageError(
            `${current.id}@${current.version} is already installed; agh ${p.command} keeps packages untrusted and disabled. Use agh plugins add <source> to update, trust and enable it, or update it in the Web admin`,
          )
        await updateInstalled(p, client, io, profile, preview, current)
        return
      }
      io.write(`${formatPreview(preview, { activate: p.command === 'plugins' })}\n`)
      refuseBlocked(preview)
      if (!(await confirmPreview(p, io, preview))) {
        io.write('Installation cancelled.\n')
        return
      }
      io.write(`${formatOperation(await installPreview(client, profile, preview))}\n`)
      if (p.command === 'plugins') {
        if (!preview.capabilityHash)
          throw new Error('Preview has no capability hash; update the daemon and inspect again.')
        const trust = await client.packages.trust({
          profile,
          clientId: await client.clientId(),
          commandId: newPackageCommandId('trust'),
          id: preview.id,
          expectedIntegrity: preview.integrity,
          capabilityHash: preview.capabilityHash,
        })
        await waitForPackageOperation(client, trust)
        io.write(
          `${formatOperation(await directOperation(client, profile, 'enable', preview.id, preview.integrity))}\n`,
        )
      }
      return
    }
    case 'trust': {
      const id = requireArg(args, 1, 'agh package trust <id> [<integrity> <capabilityHash>] [--yes]')
      if (args.length !== 2 && args.length !== 4)
        throw new UsageError('usage: agh package trust <id> [<integrity> <capabilityHash>] [--yes]')
      const installed = (await client.packages.list({ profile })).packages.find((entry) => entry.id === id)
      if (!installed) throw new UsageError(`package ${id} is not installed; run agh package status`)
      io.write(
        `${installed.id}@${installed.version}\nintegrity ${installed.integrity}\ncapabilityHash ${installed.capabilityHash ?? 'unavailable'}\nRequested capabilities: ${JSON.stringify(installed.declaredCapabilities ?? 'not declared')}\nblockers ${installed.blockers.map((blocker) => `${blocker.code}: ${blocker.references.join(', ')}`).join('; ') || 'none'}\n`,
      )
      const expectedIntegrity = args[2] ?? installed.integrity
      const capabilityHash = args[3] ?? installed.capabilityHash
      if (expectedIntegrity !== installed.integrity || capabilityHash !== installed.capabilityHash)
        throw new UsageError(
          `hash mismatch: expected integrity=${installed.integrity} capabilityHash=${installed.capabilityHash}; given integrity=${expectedIntegrity} capabilityHash=${capabilityHash}; review the installed package before trusting`,
        )
      if (!capabilityHash)
        throw new UsageError('installed package has no capabilityHash; rebuild or upgrade the daemon')
      if (installed.blockers.length)
        throw new UsageError('package has blockers; resolve them before trusting')
      if (!(await confirmInstalled(p, io, installed, 'trust'))) {
        io.write('Trust cancelled.\n')
        return
      }
      const receipt = await client.packages.trust({
        profile,
        clientId: await client.clientId(),
        commandId: newPackageCommandId('trust'),
        id,
        expectedIntegrity,
        capabilityHash,
      })
      io.write(`${formatOperation(await waitForPackageOperation(client, receipt))}\n`)
      return
    }
    case 'rollback': {
      const id = requireArg(args, 1, 'agh plugins rollback <id>')
      const installed = (await client.packages.list({ profile })).packages.find((entry) => entry.id === id)
      if (!installed) throw new UsageError(`package ${id} is not installed; run agh plugins status`)
      const target = installed.rollbackTarget
      if (!target) throw new UsageError(`package ${id} has no verified rollback target`)
      io.write(
        `Rollback ${id} to ${target.version}\nintegrity ${target.integrity}\ncapabilityHash ${target.capabilityHash}\n`,
      )
      if (!p.yes && !(await io.confirm({ ...target, id }, 'rollback'))) {
        io.write('Rollback cancelled.\n')
        return
      }
      io.write(`${formatOperation(await rollbackReviewed(client, profile, installed, target))}\n`)
      if (!installed.trusted) io.write('Trust and enable this version before using it.\n')
      return
    }
    case 'enable':
    case 'disable':
    case 'remove': {
      const id = requireArg(args, 1, `agh package ${action} <id>`)
      let reviewedIntegrity: string | undefined
      if (action === 'enable') {
        const installed = (await client.packages.list({ profile })).packages.find((entry) => entry.id === id)
        if (!installed) throw new UsageError(`package ${id} is not installed; run agh package status`)
        if (!installed.capabilityHash)
          throw new UsageError('Installed summary has no capability hash; update the daemon.')
        reviewedIntegrity = installed.integrity
        io.write(
          `Enable ${installed.id}@${installed.version} integrity=${installed.integrity} capabilityHash=${installed.capabilityHash}\nRequested capabilities: ${JSON.stringify(installed.declaredCapabilities ?? 'not declared')}\n`,
        )
        if (!(await confirmInstalled(p, io, installed, 'enable'))) {
          io.write('Enable cancelled.\n')
          return
        }
      }
      io.write(`${formatOperation(await directOperation(client, profile, action, id, reviewedIntegrity))}\n`)
      return
    }
    case 'source-policy': {
      const policy = await client.call<{ allowedSources: string }>('_agnes/v1/packages.sourcePolicy', {
        profile,
      })
      io.write(p.json ? JSON.stringify(policy) : `allowed sources: ${policy.allowedSources}`)
      return
    }
    case 'operation': {
      const id = requireArg(args, 1, 'agh package operation <operationId>')
      io.write(`${formatOperation(await client.packages.operation.get({ profile, operationId: id }))}\n`)
      return
    }
    case 'cancel': {
      const operationId = requireArg(args, 1, 'agh package cancel <operationId>')
      const receipt = await client.packages.operation.cancel({
        profile,
        operationId,
        clientId: await client.clientId(),
        commandId: newPackageCommandId('cancel'),
      })
      io.write(`cancel accepted ${receipt.operationId}\n`)
      return
    }
    default:
      throw new UsageError(`unknown package action ${action}`)
  }
}
