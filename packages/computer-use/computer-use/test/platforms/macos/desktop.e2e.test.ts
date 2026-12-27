import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { createProvider, macControlStamp, macDevelopmentDial } from '@agnes/cua-macos'
import { macArchitecture, macInstaller } from '@agnes/cua-macos/install'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { AGH_DIR, type JsonValue } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { verifyDebug } from '../../../../cua-macos/scripts/artifact.mjs'
import { createToolDefinition } from '../../../src/plugin.js'
import { createDesktopGrants } from '../../../src/runtime/index.js'
import { metadata, setup } from '../../fixtures/desktop.js'

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  '26M-C signs one approved write, denies a second and fences two sessions across disable and revocation',
  { retry: 0, timeout: 180000 },
  async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agh-plugin-'))
    try {
      const installer = macInstaller(verifyDebug(), dir, { home: join(dir, AGH_DIR), profile: 'local-dev' })
      installer.install()
      const installed = installer.verify()
      const { app, helperBuild, manifestDigest } = installed
      const store = metadata()
      let retiredApp: string | undefined
      // A signed sample connection owns exactly one AppKit child and one principal.
      // Reopen with a new session and the same profile grant store after disable.
      for (const session of ['approval', 'mixed']) {
        const desktopControl = macControlStamp(join(app, 'Contents/MacOS/AGH Computer Use'))
        const call = { ...syntheticCall, session, cancelEpoch: desktopControl.controlEpoch }

        const pending = new Map<string, string>()
        const sends: string[] = []
        const writes: string[] = []
        const { ports, state } = syntheticDesktop(call)
        state.facts.helperBuild = helperBuild
        let revision = 0
        let identity = ''
        let granted = false
        let deny = session === 'mixed'
        // Real signing and permission probes take over a second per action.
        // This bounds the scenario only. Native request and review deadlines stay intact.
        const signal = AbortSignal.timeout(75000)
        const grants = createDesktopGrants(store, {
          epoch: () => 1,
          async decide(_, card) {
            identity = card.identity
            return { decisionId: randomUUID(), lifetime: deny ? 'deny' : 'session' }
          },
          current: () => true,
          async drain(_, _identity, next) {
            granted = false
            revision = next
            expect(await assembly.control(call.session, 'stop', signal)).toEqual({
              epoch: call.cancelEpoch + 1,
              inFlight: [],
              cleanup: 'clear',
            })
          },
        })
        const provider = createProvider(
          macDevelopmentDial(
            {
              ...installed,
              desktopControl,
              grantCurrent: (_, r) => granted && revision === r,
              consumeMethod: (_, op) => {
                sends.push(op.operationId)
                const { method } = JSON.parse(op.request)
                if (method === 'invoke' || method === 'setValue') writes.push(method)
                return (
                  granted &&
                  op.grantRevision === revision &&
                  pending.get(op.permit) === op.operationId &&
                  pending.delete(op.permit)
                )
              },
            },
            { kind: 'sample' },
          ),
        )
        const { assembly, origin, id, view } = setup({
          provider,
          ports: { ...ports, readGrant: grants.readGrant },
          current: (ctx) => granted && ctx.session === session,
          issue: async (_, proof) => {
            const key = randomUUID()
            pending.set(key, proof.operationId)
            return key
          },
          target: {
            platform: 'darwin',
            arch: macArchitecture(),
            device: call.device,
            desktop: call.desktop,
            helperBuild,
            manifestDigest,
            protocol: nativeProtocol,
          },
          bind: (ctx) => ({ call: { ...call, toolUseId: ctx.toolUseId }, view: { ...view, session } }),
          async requestAccess(ctx, card, s) {
            const allowed = await grants.requestAccess(ctx, card, s)
            granted = allowed
            revision = (await grants.readGrant(ctx, card.identity, s)).revision
            return allowed
          },
          status: () => ({
            enabled: true,
            runtime: 'ready',
            installation: {
              state: 'verified',
              revision: 1,
              installedBuild: helperBuild,
              activeLeases: 0,
              otherOwners: 0,
              inFlightWrites: 0,
              cleanup: 'clear',
            },
            permissions: [],
            controlEpoch: desktopControl.controlEpoch,
          }),
        })
        const native = assembly.nativeAction(origin)
        if (!native) throw new Error('not admitted')
        const { review, lifecycle } = native
        const tool = createToolDefinition('text')
        let seq = 0
        async function run(
          input: { method: string; params: JsonValue },
          mode?: 'revoke' | 'deny' | 'disable' | 'once',
        ) {
          const invocation = { ...id, session, toolUseId: randomUUID() }
          let prepared = await review.prepare(invocation, input, signal)
          if (prepared.kind === 'access') {
            expect(granted).toBe(false)
            expect(await review.requestAccess?.(invocation, prepared, signal)).toBe(true)
            prepared = await review.prepare(invocation, input, signal)
          }
          if (!('reviewId' in prepared))
            throw new Error(
              `${session} ${input.method}: ${prepared.kind === 'deny' ? prepared.code : prepared.kind}`,
            )
          expect(await review.recheck(invocation, prepared.reviewId, signal)).toEqual(prepared)
          if (mode === 'revoke') {
            revision = await grants.revoke(call, identity, revision)
            expect(await grants.readGrant(call, identity, signal)).toEqual({ access: 'missing', revision })
            expect(review.commitCheck(invocation, prepared)).toBe(false)
            await expect(review.recheck(invocation, prepared.reviewId, signal)).rejects.toThrow()
            return
          }
          expect(review.commitCheck(invocation, prepared)).toBe(true)
          const proof = {
            ...prepared,
            generation: call.generation,
            authorizationId: randomUUID(),
            effectId: randomUUID(),
            intentSeq: String(++seq),
            attempt: 1 as const,
          }
          if (prepared.kind === 'write') expect(prepared.approval).toBe('human_once')
          if (mode === 'deny') {
            expect(prepared.kind).toBe('write')
            await expect(review.issuePermit(invocation, proof, signal)).rejects.toThrow('STALE_REVIEW')
            return
          }
          const token = await review.issuePermit(
            invocation,
            prepared.kind === 'write' ? { ...proof, decisionId: randomUUID() } : proof,
            signal,
          )
          const bound = review.invocation(token)
          if (mode === 'disable') {
            expect(await lifecycle.close('disable')).toEqual({ state: 'settled' })
            expect(assembly.nativeAction(origin)).toBeUndefined()
            expect(review.commitCheck(invocation, prepared)).toBe(false)
            await expect(bound.invoke(invocation.toolUseId, input, signal)).rejects.toThrow('STALE_REVIEW')
            await expect(review.prepare(invocation, input, signal)).rejects.toThrow('STALE_REVIEW')
            return
          }
          const result = await tool.execute(input, {
            session: { toolUseId: invocation.toolUseId },
            nativeActionInvocation: bound,
            signal,
          } as never)
          if (mode === 'once') {
            expect(() => review.invocation(token)).toThrow('STALE_REVIEW')
            await expect(bound.invoke(invocation.toolUseId, input, signal)).rejects.toThrow('STALE_REVIEW')
            expect(sends.filter((op) => op === prepared.operationId)).toHaveLength(1)
          }
          const [block] = result.content
          if (result.isError || block?.type !== 'text') throw Error('Missing sample result')
          const value = JSON.parse(block.text)

          expect(JSON.stringify(result)).not.toMatch(/privateImage|historyScreenshots|imageRef|iVBOR/)
          return value
        }
        try {
          await lifecycle.open(signal)
          const select = { method: 'getApp', params: { selector: 'selected' } }
          if (deny) {
            const other = { ...id, session, toolUseId: randomUUID() }
            const access = await review.prepare(other, select, signal)
            if (access.kind !== 'access') throw Error('Second session inherited application access')
            expect(await review.requestAccess?.(other, access, signal)).toBe(false)
            expect(sends).toEqual([])
            deny = false
          }
          const selected = await run(select)
          expect(selected).toMatchObject({ bundleId: 'ai.agnes.computer-use.debug', running: true })
          const { appHandle } = selected
          expect(revision).toBe(session === 'approval' ? 1 : 2)
          if (retiredApp) {
            expect(appHandle).not.toBe(retiredApp)
            await expect(run({ method: 'listWindows', params: { appHandle: retiredApp } })).rejects.toThrow(
              'DENIED',
            )
          }
          const listing = () => run({ method: 'listWindows', params: { appHandle } })
          const observe = async () => {
            const rows = await listing()
            const matches = rows.filter((w: { title: string }) => w.title === 'Sample A')
            expect(matches).toHaveLength(1)
            const window = { appHandle, windowId: matches[0].windowId }
            const state = await run({ method: 'getState', params: { ...window, details: true } })
            expect(state).toMatchObject({ ...window, truncated: false })
            const { tree, snapshotId } = state
            const nodes = tree
              .split('\n')
              .filter(Boolean)
              .map((s: string) => JSON.parse(s))
            const field = (role: string) => nodes.find((n: { role: string }) => n.role === role)
            const create = nodes.filter(
              (n: { role: string; label: string; enabled: boolean }) =>
                n.role === 'AXButton' && n.label === 'New Document' && n.enabled,
            )
            expect(create).toHaveLength(1)
            return {
              editor: field('AXTextArea'),
              box: field('AXCheckBox'),
              create: create[0],
              params: { ...window, snapshotId },
            }
          }
          const initial = await observe()
          expect(initial.editor.hasValue).toBe(false)
          if (session === 'approval') {
            const create = (state: typeof initial) => ({
              method: 'invoke',
              params: { ...state.params, elementId: state.create.elementId },
            })
            const before = sends.length
            await run(create(initial), 'deny')
            expect(sends).toHaveLength(before)
            expect(await listing()).toHaveLength(2)
            const fresh = await observe()
            expect(await run(create(fresh), 'once')).toMatchObject({ dispatched: true })
            expect((await listing()).map((w: { title: string }) => w.title).sort()).toEqual([
              'Sample A',
              'Sample B',
              'Sample C',
            ])
            expect(writes).toEqual(['invoke'])
            expect(pending.size).toBe(0)
            const sent = sends.length
            await run({ method: 'listWindows', params: { appHandle } }, 'disable')
            expect(sends).toHaveLength(sent)
            retiredApp = appHandle
            continue
          }
          expect(
            await run({
              method: 'setValue',
              params: {
                ...initial.params,
                elementId: initial.editor.elementId,
                value: '月光照在窗前\n\n风过一池星影 👩🏽‍🔬',
              },
            }),
          ).toMatchObject({ dispatched: true })
          for (let i = 0; i < 4; i++) {
            const fresh = await observe()
            expect(fresh.editor.hasValue).toBe(true)
            expect(
              await run({ method: 'invoke', params: { ...fresh.params, elementId: fresh.box.elementId } }),
            ).toMatchObject({ dispatched: true })
          }
          expect(await listing()).toHaveLength(2)
          expect(await listing()).toHaveLength(2)
          const current = await observe()
          // The 20 successful mixed operations plus the refused cross-session read.
          expect(seq).toBe(21)
          expect(writes).toEqual(['setValue', 'invoke', 'invoke', 'invoke', 'invoke'])
          const sent = sends.length
          await run(
            { method: 'invoke', params: { ...current.params, elementId: current.box.elementId } },
            'revoke',
          )
          expect(sends).toHaveLength(sent)
          expect(pending.size).toBe(0)
        } finally {
          expect.soft(await lifecycle.close('exit')).toEqual({ state: 'settled' })
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
