import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SIDEBAR_RIGHT_DOCUMENT_TAB,
  createSidebarRightService,
  installSidebarRight,
} from './sidebar-right-document-tab'

test('registers document tabs and lists them by order', () => {
  const service = createSidebarRightService()
  service.document.register({ id: 'b', title: 'B', order: 2, render: () => {} })
  service.document.register({ id: 'a', title: 'A', order: 1, render: () => {} })
  assert.deepEqual(
    service.document.list().map(tab => tab.id),
    ['a', 'b'],
  )
})

test('dispose removes the tab and is idempotent', () => {
  const service = createSidebarRightService()
  const handle = service.document.register({ id: 'reader', title: '阅读端', render: () => {} })
  assert.equal(service.document.list().length, 1)
  handle.dispose()
  handle.dispose()
  assert.equal(service.document.list().length, 0)
})

test('duplicate ids are rejected', () => {
  const service = createSidebarRightService()
  service.document.register({ id: 'reader', title: '阅读端', render: () => {} })
  assert.throws(
    () => service.document.register({ id: 'reader', title: '重复', render: () => {} }),
    /duplicate tab id/,
  )
})

test('installSidebarRight is idempotent and tagged with the capability', () => {
  const ctx = {} as Parameters<typeof installSidebarRight>[0]
  const first = installSidebarRight(ctx)
  const second = installSidebarRight(ctx)
  assert.equal(first, second)
  assert.equal(SIDEBAR_RIGHT_DOCUMENT_TAB, 'tool:sidebar.right.tab.document')
})
