/** @vitest-environment happy-dom */
import type { ApplicationState } from '@agnes/protocol'
import { renderRegion, unmountRegion } from '@agnes/web-ui'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Recovery } from '../src/recovery.js'

const admin = vi.hoisted(() => {
  const context = vi.fn()
  const application = vi.fn()
  const clearApplication = vi.fn()
  const listAdditiveUiApprovals = vi.fn().mockResolvedValue({ approvals: [] })
  const revokeAdditiveUiApproval = vi.fn()
  // The page renders once when it is imported; settle that first read before the cases drive their own.
  context.mockResolvedValue({ profile: 'local-dev', clientId: 'web', permissions: [], readOnly: false })
  application.mockResolvedValue({
    revision: 0,
    status: 'host',
    selection: null,
    effective: null,
    assets: {},
    candidates: [],
  })
  return { context, application, clearApplication, listAdditiveUiApprovals, revokeAdditiveUiApproval }
})

vi.mock('@agnes/web-admin/admin/plugins/api', () => ({
  PluginAdminApi: class {
    static context = admin.context
    application = admin.application
    clearApplication = admin.clearApplication
    listAdditiveUiApprovals = admin.listAdditiveUiApprovals
    revokeAdditiveUiApproval = admin.revokeAdditiveUiApproval
  },
}))

const readFailure = 'Recovery is unavailable. Check that the backend is running, then retry.'
const clearFailure = 'The selection changed or could not be cleared. Read it again and retry.'

const selection: NonNullable<ApplicationState['selection']> = {
  packageId: '@community/deliverables-gallery',
  applicationId: 'deliverables-gallery',
  integrity: 'sha256-gallery',
  declarationDigest: 'a'.repeat(64),
  consentDigest: 'b'.repeat(64),
  bindingDigest: 'c'.repeat(64),
}
const roleSelection: NonNullable<NonNullable<ApplicationState['roleSelections']>['deliverables']> = {
  packageId: selection.packageId,
  clientId: 'gallery',
  integrity: selection.integrity,
  declarationDigest: selection.declarationDigest,
  consentDigest: selection.consentDigest,
  bindingDigest: selection.bindingDigest,
}
const hostState: ApplicationState = {
  revision: 1,
  status: 'host',
  selection: null,
  effective: null,
  assets: {},
  candidates: [],
}
const activeState: ApplicationState = {
  revision: 2,
  status: 'active',
  selection,
  effective: null,
  assets: {},
  candidates: [],
}

const bodyText = () => document.body.textContent ?? ''
const button = (label: string) =>
  [...document.body.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)

const context = { profile: 'local-dev', clientId: 'web', permissions: [], readOnly: false }

beforeAll(async () => {
  await vi.waitFor(() => expect(admin.application).toHaveBeenCalled())
})
beforeEach(() => {
  document.documentElement.lang = 'en'
  vi.resetAllMocks()
  admin.context.mockResolvedValue(context)
  admin.application.mockResolvedValue(hostState)
  admin.listAdditiveUiApprovals.mockResolvedValue({ approvals: [] })
})
afterEach(() => {
  unmountRegion(document.body)
  document.body.replaceChildren()
})

it('shows the reason and retries the read after a failed load', async () => {
  admin.application.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(hostState)
  renderRegion(document.body, <Recovery />)
  await vi.waitFor(() => expect(bodyText()).toContain(readFailure))
  expect(admin.context).toHaveBeenCalledTimes(1)
  expect(button('Retry')).toBeDefined()
  expect(document.title).toBe('Application recovery · Agnes Harness')
  expect(document.querySelector('h1')?.textContent).toBe('Application recovery')
  expect(bodyText()).toContain('agh app clear')
  button('Retry')?.click()
  await vi.waitFor(() => expect(bodyText()).toContain('No application selected'))
  expect(admin.context).toHaveBeenCalledTimes(2)
  expect(bodyText()).not.toContain(readFailure)
})

it('disables the restore action when the official interface is already in use', async () => {
  renderRegion(document.body, <Recovery />)
  await vi.waitFor(() =>
    expect(document.querySelector('.agnes-settings-tag')?.textContent).toBe('Official interface'),
  )
  const restore = button('Restore official interface')
  expect(restore?.disabled).toBe(true)
  expect(restore?.closest('[title]')).toBeNull()
  expect(restore?.closest('[role="group"]')?.getAttribute('aria-label')).toBe(
    'The official interface is already in use.',
  )
  expect(bodyText()).not.toContain('Added plugin interfaces')
  expect(admin.listAdditiveUiApprovals).not.toHaveBeenCalled()
})

it('restores the official interface and keeps the result on the page', async () => {
  admin.application.mockResolvedValue(activeState)
  admin.clearApplication.mockResolvedValue({ ...hostState, revision: 3 })
  renderRegion(document.body, <Recovery />)
  await vi.waitFor(() => expect(button('Restore official interface')?.disabled).toBe(false))
  button('Restore official interface')?.click()
  await vi.waitFor(() => expect(bodyText()).toContain('Official interface restored.'))
  expect(admin.clearApplication).toHaveBeenCalledWith(activeState.revision)
  expect(button('Restore official interface')?.disabled).toBe(true)
  expect(document.querySelector('.agnes-settings-tag')?.textContent).toBe('Official interface')
})

it('offers a re-read when the selection changed before clearing', async () => {
  admin.application.mockResolvedValue(activeState)
  admin.clearApplication.mockRejectedValueOnce(new Error('conflict'))
  renderRegion(document.body, <Recovery />)
  await vi.waitFor(() => expect(button('Restore official interface')?.disabled).toBe(false))
  button('Restore official interface')?.click()
  await vi.waitFor(() => expect(bodyText()).toContain(clearFailure))
  // The read state stays visible; only the action is held back until the re-read finishes.
  expect(bodyText()).toContain(selection.packageId)
  expect(button('Restore official interface')?.disabled).toBe(true)
  admin.application.mockResolvedValue({ ...hostState, revision: 4 })
  button('Read again')?.click()
  await vi.waitFor(() => expect(bodyText()).toContain('No application selected'))
  expect(admin.application).toHaveBeenCalledTimes(2)
  expect(bodyText()).not.toContain(clearFailure)
})

it('keeps the restore action available when only interface roles were chosen', async () => {
  admin.application.mockResolvedValue({
    revision: 4,
    status: 'active',
    selection: null,
    effective: null,
    assets: {},
    candidates: [],
    roleSelections: { deliverables: roleSelection },
  })
  renderRegion(document.body, <Recovery />)
  await vi.waitFor(() => expect(button('Restore official interface')?.disabled).toBe(false))
  expect(bodyText()).toContain('No application selected')
  expect(bodyText()).toContain('1 role override')
})

it('shows the reason a selected interface could not be loaded', async () => {
  admin.application.mockResolvedValue({
    revision: 5,
    status: 'unresolved',
    selection,
    reason: 'declaration digest does not match the installed package',
    effective: null,
    assets: {},
    candidates: [],
  })
  renderRegion(document.body, <Recovery />)
  await vi.waitFor(() =>
    expect(bodyText()).toContain('declaration digest does not match the installed package'),
  )
  expect(document.querySelector('.agnes-settings-tag')?.textContent).toBe('Not loaded')
  expect(button('Restore official interface')?.disabled).toBe(false)
})

it('revokes only the selected plugin approval after the backend confirms it', async () => {
  admin.context.mockResolvedValue({ ...context, features: ['packages.additive-ui.v1'] })
  admin.application.mockResolvedValue(activeState)
  admin.listAdditiveUiApprovals.mockResolvedValue({
    approvals: ['first', 'second'].map((name) => ({
      approvalId: `approval-${name}`,
      packageId: `@test/${name}`,
      moduleClientId: 'workbench',
      rowId: `web:${name}`,
      approvedAt: '2026-12-08T00:00:00.000Z',
    })),
  })
  admin.revokeAdditiveUiApproval
    .mockResolvedValueOnce({ revoked: false })
    .mockResolvedValueOnce({ revoked: true })
  renderRegion(document.body, <Recovery />)
  const target = '[aria-label="Revoke @test/first · workbench"]'
  await vi.waitFor(() => expect(document.querySelector(target)).not.toBeNull())
  document.querySelector<HTMLButtonElement>(target)?.click()
  await vi.waitFor(() => expect(bodyText()).toContain('Could not verify the approval'))
  expect(bodyText()).not.toContain('Plugin interface revoked.')
  button('Read approvals again')?.click()
  await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>(target)?.disabled).toBe(false))
  document.querySelector<HTMLButtonElement>(target)?.click()
  await vi.waitFor(() => expect(bodyText()).toContain('Plugin interface revoked.'))
  expect(admin.revokeAdditiveUiApproval.mock.calls).toEqual([['approval-first'], ['approval-first']])
  expect(admin.clearApplication).not.toHaveBeenCalled()
  expect(bodyText()).toContain('@test/second')
  expect(bodyText()).not.toContain('@test/first')
  expect(bodyText()).toContain(selection.packageId)
})
