import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import fixedLock from '../../src/computer-use/computer-use-driver-lock.json' with { type: 'json' }
import type { ComputerUseDriverLock } from '../../src/computer-use/driver-lock.js'
import { verifyLinuxComputerUseDriver } from '../../src/computer-use/linux-driver-verifier.js'
import { coldVerification } from './cold-verification-fixture.js'

it('refuses cold preparation after tree verification without running the version command', async () => {
  const directory = await realpath(tmpdir())
  const lock = {
    ...fixedLock,
    artifacts: fixedLock.artifacts.map((artifact) =>
      artifact.platform !== 'linux'
        ? artifact
        : {
            ...artifact,
            signatureEvidence: {
              kind: 'linux-provenance',
              status: 'verified',
              sourceCommit: fixedLock.source.commit,
              artifactSha256: artifact.sha256,
              issuer: 'fixture',
              subject: 'fixture',
            },
          },
    ),
  } as ComputerUseDriverLock
  const run = vi.fn(async () => ({ stdout: 'cua-driver 0.28.1', stderr: '' }))
  const outcome = await coldVerification((revoke) =>
    verifyLinuxComputerUseDriver(directory, lock, {
      run,
      listEntries: async () => {
        revoke()
        return [
          'cua-cursor-theme',
          'cua-driver',
          'cua_driver_abi.h',
          'cua_driver_node_runtime.node',
          'libcua_driver_sdk.so',
          'wayland-helper',
          'wayland-helper/README.md',
          'wayland-helper/install.sh',
          'wayland-helper/winrects@cua',
          'wayland-helper/winrects@cua/extension.js',
          'wayland-helper/winrects@cua/metadata.json',
        ]
      },
    }),
  )
  expect(outcome).toMatchObject({ phase: 'not_sent' })
  expect(run).not.toHaveBeenCalled()
})
