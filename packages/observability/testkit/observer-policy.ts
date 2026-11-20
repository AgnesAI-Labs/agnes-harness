import { randomBytes, randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { jcs, sha256Hex } from '@agnes/protocol'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import {
  createObserverPolicyCurrent,
  createObserverPolicyValidation,
  type ObserverPolicyChannel,
  type ObserverPolicyDocument,
  type ObserverPolicyHead,
} from '@agnes/system-node/observer-policy-current'

function privateDirectory(path: string) {
  try {
    createPrivateDirectorySync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}
/** Replaces a private file the way an owner commit leaves it: a new private file renamed in. */
function privateFile(path: string, text: string) {
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = createPrivateFileSync(temporary)
  try {
    writeFileSync(fd, text)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
}

/**
 * Test fixture: the settled owner policy the daemon's owner operations leave behind, with exactly the
 * given channels enabled. The Observer is off by default, so a test that records local usage enables
 * a channel here explicitly. Repeated calls advance one namespace's revision, as configure does.
 * `persistence` must already exist (the daemon's or Host's `sessions.db`).
 */
export function writeObserverPolicy(options: {
  home: string
  profile: string
  persistence: string
  privateRoot: string
  enabled: Partial<Record<ObserverPolicyChannel, boolean>>
}): ObserverPolicyDocument {
  // The exact path strings the daemon and Host bind: the policy key and binding hash both use them.
  const { home, persistence, privateRoot } = options
  privateDirectory(privateRoot)
  privateDirectory(join(home, 'observability'))
  privateDirectory(join(home, 'observability', 'policy'))
  const location = { home, profile: options.profile, persistence, privateRoot }
  const physical = createObserverPolicyCurrent({ ...location, canonical: jcs })
  const validation = createObserverPolicyValidation(jcs)
  const registryPath = join(privateRoot, 'registry.json')
  if (!existsSync(registryPath))
    privateFile(registryPath, `${jcs({ version: 1, continuityId: randomUUID() })}\n`)
  const { continuityId } = JSON.parse(readFileSync(registryPath, 'utf8')) as { continuityId: string }
  const homeInfo = lstatSync(home),
    persistenceInfo = lstatSync(persistence)
  const bindingId = sha256Hex(
    jcs({
      home,
      profile: options.profile,
      persistence,
      homeIdentity: `${homeInfo.dev}:${homeInfo.ino}`,
      persistenceIdentity: `${persistenceInfo.dev}:${persistenceInfo.ino}`,
    }),
  )
  const previous = physical.readEnvelope()?.value.head
  const namespace = previous?.policyNamespaceId ?? randomBytes(32).toString('hex'),
    revision = (previous?.revision ?? 0) + 1
  const selection = (channel: ObserverPolicyChannel) => ({
    enabled: options.enabled[channel] === true,
    routeGeneration: revision,
  })
  const policy: ObserverPolicyDocument = {
    version: 1,
    bindingId,
    policyNamespaceId: namespace,
    revision,
    minimumGrantRevisionByChannel: { otlp: revision, usage: revision, trajectory: revision },
    channels: { otlp: selection('otlp'), usage: selection('usage'), trajectory: selection('trajectory') },
  }
  const head: ObserverPolicyHead = {
    version: 1,
    bindingId,
    policyNamespaceId: namespace,
    operationId: randomBytes(32).toString('hex'),
    phase: 'settled',
    kind: 'configure',
    baseDigest: previous ? validation.digest(previous) : 'b'.repeat(64),
    baseRevision: revision - 1,
    revision,
    targetDigest: validation.digest(policy),
    target: policy,
  }
  const directory = join(home, 'observability', 'policy')
  privateFile(join(directory, 'observer-policy.json'), `${jcs(policy)}\n`)
  privateFile(physical.path, `${jcs({ version: 1, continuityId, head })}\n`)
  privateFile(
    join(directory, 'observer-policy-marker.json'),
    `${jcs({ version: 1, operationId: head.operationId, headDigest: validation.digest(head), phase: 'settled' })}\n`,
  )
  return policy
}
