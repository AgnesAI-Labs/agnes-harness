/**
 * capability: tool:conversation.view
 * 能力名：tool:conversation.view
 * 它做什么：验证会话视图登记表的排序、幂等撤销、冲突与非法描述拒绝、按包回收。
 * 源码里的调用形态：register({ id, title, order }) 返回句柄，句柄 dispose() 撤销登记。
 * 为什么现有插件面替代不了：工具面没有登记表语义，无法验证槽位 id 唯一性与卸载回收。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ConversationViewConflictError,
  ConversationViewInvalidError,
  ConversationViewRegistry,
} from './conversation-view.js'

test('register / list / dispose keeps a stable order', () => {
  const registry = new ConversationViewRegistry()
  const late = registry.register({ id: 'b.late', title: 'B', order: 10 })
  registry.register({ id: 'a.early', title: 'A', order: 1 })
  registry.register({ id: 'c.middle', title: 'C', order: 5 })
  assert.deepEqual(
    registry.list().map((view) => view.id),
    ['a.early', 'c.middle', 'b.late'],
  )
  assert.equal(registry.size, 3)
  late.dispose()
  late.dispose()
  assert.equal(late.disposed, true)
  assert.equal(registry.has('b.late'), false)
  assert.equal(registry.size, 2)
})

test('duplicate ids are rejected', () => {
  const registry = new ConversationViewRegistry()
  registry.register({ id: 'dsh-graph.kanban', title: '看板' })
  assert.throws(
    () => registry.register({ id: 'dsh-graph.kanban', title: '看板 2' }),
    ConversationViewConflictError,
  )
})

test('invalid descriptors are rejected', () => {
  const registry = new ConversationViewRegistry()
  assert.throws(() => registry.register({ id: '', title: 'x' }), ConversationViewInvalidError)
  assert.throws(() => registry.register({ id: 'ok.id', title: '  ' }), ConversationViewInvalidError)
  assert.throws(
    () => registry.register({ id: 'ok.id', title: 'x', order: Number.NaN }),
    ConversationViewInvalidError,
  )
  assert.equal(registry.size, 0)
})

test('catalog snapshot is detached and clearPlugin reclaims by package', () => {
  const registry = new ConversationViewRegistry()
  registry.register({ id: 'p.one', title: '一', plugin: 'dsh-graph' })
  registry.register({ id: 'p.two', title: '二', plugin: 'other' })
  const catalog = registry.toJSON()
  assert.deepEqual(catalog.views.map((view) => view.id), ['p.one', 'p.two'])
  assert.equal(registry.clearPlugin('dsh-graph'), 1)
  assert.equal(registry.has('p.one'), false)
  assert.equal(catalog.views.length, 2)
})
