import type { AdminObservabilityResult, ObserverAdminSnapshot } from '@agnes/protocol/gen/app-server'
import { expect, it } from 'vitest'
import {
  localRecordsStatus,
  observerHadSetup,
  observerOn,
  observerSetup,
  otlpDelivery,
  otlpDestination,
  otlpStatus,
  recordBytes,
  sessionStatus,
  trajectoryStatus,
  usageExternalStatus,
  usageStatus,
} from '../src/settings/observer-model.js'

const id = 'b'.repeat(64)
const precondition = { ownerInstanceId: id, bindingId: id, observedPolicyNamespaceId: null, setupToken: id }
const flags = { readOnly: false, telemetryDisabled: false, restartRequired: false }
const off = {
  enabled: false,
  state: 'denied',
  canActivate: false,
  canRevoke: false,
  canConfigure: true,
} as const
const ready = (channels: Partial<Record<'otlp' | 'usage' | 'trajectory', object>> = {}, extra = {}) =>
  ({
    state: 'ready',
    policyNamespaceId: id,
    revision: 3,
    channels: { otlp: off, usage: off, trajectory: off, ...channels },
    canEnrollContinuation: false,
    precondition,
    canFirstSetup: false,
    canNewNamespace: true,
    ...flags,
    ...extra,
  }) as ObserverAdminSnapshot
const unknown = {
  state: 'unknown',
  reason: 'observerPolicyUnknown',
  precondition,
  canFirstSetup: false,
  canNewNamespace: true,
  ...flags,
} as ObserverAdminSnapshot
const health = (status: string, queued = 0, dropped = 0, lastExportAt?: string) => ({
  status,
  queued,
  dropped,
  failures: 0,
  ...(lastExportAt ? { lastExportAt } : {}),
})
const exported = (settings: object, ok = health('ok'), worker?: object) =>
  ({ settings, health: ok, ...(worker ? { workerHealth: worker } : {}) }) as AdminObservabilityResult

it('is off until some channel is enabled and offers only the setup the backend allows', () => {
  expect(observerOn(undefined)).toBe(false)
  expect(observerOn(unknown)).toBe(false)
  expect(observerOn(ready())).toBe(false)
  expect(observerOn(ready({ usage: { ...off, enabled: true, state: 'local' } }))).toBe(true)
  expect(observerSetup(unknown)).toBe('new')
  expect(
    observerSetup({
      ...unknown,
      state: 'required',
      reason: 'observerPolicyRequired',
      canFirstSetup: true,
    } as ObserverAdminSnapshot),
  ).toBe('first')
  expect(observerSetup({ ...unknown, readOnly: true } as ObserverAdminSnapshot)).toBeUndefined()
  expect(observerSetup({ ...unknown, canNewNamespace: false } as ObserverAdminSnapshot)).toBeUndefined()
  expect(observerSetup({ state: 'unknown', reason: 'observerMutationPending', ...flags })).toBeUndefined()
  expect(observerSetup(ready())).toBeUndefined()
  expect(observerHadSetup(unknown)).toBe(false)
  expect(
    observerHadSetup({
      ...unknown,
      precondition: { ...precondition, observedPolicyNamespaceId: id },
    } as ObserverAdminSnapshot),
  ).toBe(true)
})

it('derives the operator export state from the owner channel, then delivery health', () => {
  expect(otlpStatus(unknown, undefined)).toEqual({ tone: 'muted', key: 'off', reason: 'setupFirst' })
  expect(otlpStatus(ready(), exported({ enabled: true }))).toEqual({
    tone: 'muted',
    key: 'off',
    reason: 'otlpSavedInactive',
  })
  const on = ready({ otlp: { ...off, enabled: true, state: 'local', canConfigure: false } })
  expect(otlpStatus(on, exported({ enabled: true }))).toEqual({ tone: 'ok', key: 'on' })
  expect(otlpStatus(on, exported({ enabled: true }, health('backoff')))).toMatchObject({ key: 'retrying' })
  expect(otlpStatus(on, exported({ enabled: true }, health('ok'), health('rejected')))).toMatchObject({
    tone: 'error',
    key: 'rejected',
  })
  // A disabled exporter with an empty queue is still off, never healthy.
  expect(otlpStatus(ready(), exported({ enabled: false }, health('idle')))).toEqual({
    tone: 'muted',
    key: 'off',
  })
})

it('adds the App Server and Worker exporters and keeps the latest valid success time', () => {
  expect(otlpDelivery(undefined)).toEqual({ pending: 0, dropped: 0, lastSuccess: undefined })
  expect(
    otlpDelivery(
      exported(
        { enabled: true },
        health('ok', 2, 1, '2026-11-20T10:00:00.000Z'),
        health('ok', 5, 7, '2026-11-20T09:00:00.000Z'),
      ),
    ),
  ).toEqual({ pending: 7, dropped: 8, lastSuccess: '2026-11-20T10:00:00.000Z' })
  expect(
    otlpDelivery(exported({ enabled: true }, health('ok', 0, 0, 'not a time'))).lastSuccess,
  ).toBeUndefined()
})

it('names the collector by the sanitized owner host, else the saved endpoint host', () => {
  const owned = ready({ otlp: { ...off, enabled: true, endpointHost: 'owner.example' } })
  expect(otlpDestination(owned, exported({ endpoint: 'https://other.example' }))).toBe('owner.example')
  expect(otlpDestination(ready(), exported({ endpoint: 'https://saved.example:4318/base' }))).toBe(
    'saved.example:4318',
  )
  expect(otlpDestination(ready(), exported({ tracesEndpoint: 'http://traces.example/v1/traces' }))).toBe(
    'traces.example',
  )
  expect(otlpDestination(ready(), exported({ endpoint: 'not a url' }))).toBeUndefined()
  expect(otlpDestination(undefined, undefined)).toBeUndefined()
})

it('records usage locally without a destination and keeps external sending gated on a verified receiver', () => {
  expect(usageStatus(unknown)).toEqual({ tone: 'muted', key: 'off', reason: 'setupFirst' })
  expect(usageStatus(ready())).toEqual({ tone: 'muted', key: 'off' })
  const local = ready({ usage: { ...off, enabled: true, state: 'local' } })
  expect(usageStatus(local)).toEqual({ tone: 'ok', key: 'recording' })
  expect(usageExternalStatus(local)).toEqual({
    tone: 'muted',
    key: 'unavailable',
    reason: 'receiverUnverified',
  })
  expect(usageExternalStatus({ ...local, telemetryDisabled: true })).toMatchObject({
    reason: 'telemetryDisabled',
  })
  const routed = (state: string, reason?: string) =>
    ready({ usage: { ...off, enabled: true, destinationId: 'r', state, ...(reason ? { reason } : {}) } })
  expect(usageExternalStatus(routed('blocked', 'receiverUnverified'))).toEqual({
    tone: 'warn',
    key: 'blocked',
    reason: 'receiverUnverified',
  })
  expect(usageExternalStatus(routed('active'))).toEqual({ tone: 'ok', key: 'sending' })
  expect(usageExternalStatus(routed('local'))).toMatchObject({ key: 'notGranted' })
})

it('keeps trajectory unavailable without a verified receiver, and off, on or blocked with one', () => {
  expect(trajectoryStatus(unknown)).toEqual({ tone: 'muted', key: 'off', reason: 'setupFirst' })
  expect(trajectoryStatus(ready())).toEqual({
    tone: 'muted',
    key: 'unavailable',
    reason: 'trajectoryReceiverUnverified',
  })
  const offered = { ...off, destinationId: 'fixture' }
  expect(trajectoryStatus(ready({ trajectory: offered }))).toEqual({ tone: 'muted', key: 'off' })
  expect(trajectoryStatus(ready({ trajectory: { ...offered, enabled: true, state: 'local' } }))).toEqual({
    tone: 'ok',
    key: 'on',
  })
  expect(
    trajectoryStatus(
      ready({ trajectory: { ...offered, enabled: true, state: 'blocked', reason: 'receiverUnverified' } }),
    ),
  ).toEqual({ tone: 'warn', key: 'blocked', reason: 'trajectoryReceiverUnverified' })
  expect(trajectoryStatus(ready({ trajectory: offered }, { telemetryDisabled: true }))).toMatchObject({
    key: 'unavailable',
    reason: 'telemetryDisabled',
  })
})

it('describes one session grant and the stored records state', () => {
  expect(sessionStatus(undefined)).toBeUndefined()
  expect(sessionStatus(off)).toBeUndefined()
  expect(sessionStatus({ ...off, enabled: true, state: 'active' })).toEqual({ tone: 'ok', key: 'granted' })
  expect(sessionStatus({ ...off, enabled: true, state: 'local' })).toMatchObject({ key: 'notGranted' })
  expect(sessionStatus({ ...off, enabled: true, state: 'pending', reason: 'pending' })).toEqual({
    tone: 'warn',
    key: 'statePending',
    reason: 'pending',
  })
  expect(sessionStatus({ ...off, enabled: true, state: 'discarded' })).toMatchObject({
    tone: 'muted',
    key: 'stateDiscarded',
  })
  expect(
    sessionStatus({ ...off, enabled: true, state: 'blocked', reason: 'observerContinuationRequired' }),
  ).toEqual({ tone: 'warn', key: 'blocked', reason: 'observerContinuationRequired' })
  expect(localRecordsStatus(undefined)).toBeUndefined()
  expect(localRecordsStatus({ revision: 1, state: 'active' })).toMatchObject({
    tone: 'ok',
    key: 'local.active',
  })
  expect(localRecordsStatus({ revision: 1, state: 'blocked', reason: 'storageBlocked' })).toEqual({
    tone: 'warn',
    key: 'local.blocked',
    reason: 'storageBlocked',
  })
  expect(localRecordsStatus({ revision: 2, state: 'blocked', reason: 'observerProjectionPending' })).toEqual({
    tone: 'warn',
    key: 'local.updating',
    reason: 'observerProjectionPending',
  })
  expect(recordBytes(['{"a":"é"}\n', '{}\n'])).toBe(11 + 3)
})
