import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SETTINGS_SECTION_SLOT,
  SettingsSectionRegistry,
  installSettingsSection,
  type Dispose,
  type SettingsSectionSpec,
} from './settings-section.js'

const section = (id: string, order?: number): SettingsSectionSpec => ({
  id,
  title: { en: id },
  order,
  render: () => null,
})

test('settings.section: 注入的分区按 order 升序列出，缺省 order 排在中段', () => {
  const registry = new SettingsSectionRegistry()
  registry.inject(SETTINGS_SECTION_SLOT, () => section('late', 200))
  registry.inject(SETTINGS_SECTION_SLOT, () => section('early', 10))
  registry.inject(SETTINGS_SECTION_SLOT, () => section('default'))
  assert.deepEqual(
    registry.list().map((entry) => entry.id),
    ['early', 'default', 'late'],
  )
  assert.equal(registry.list()[0].name, SETTINGS_SECTION_SLOT)
})

test('settings.section: dispose 只注销自己的分区，且可重复调用', () => {
  const registry = new SettingsSectionRegistry()
  const off = registry.inject(SETTINGS_SECTION_SLOT, () => section('a', 1))
  registry.inject(SETTINGS_SECTION_SLOT, () => section('b', 2))
  off()
  off()
  assert.deepEqual(
    registry.list().map((entry) => entry.id),
    ['b'],
  )
})

test('settings.section: 重复 id 与非法 spec 直接拒绝', () => {
  const registry = new SettingsSectionRegistry()
  registry.register(section('dup', 1))
  assert.throws(() => registry.register(section('dup', 2)), /duplicate section id 'dup'/)
  assert.throws(() => registry.register({ ...section('x', 1), id: '' }), /non-empty id/)
  assert.throws(
    () => registry.register({ id: 'no-render', title: 'x' } as unknown as SettingsSectionSpec),
    /render\(\) function/,
  )
})

test('settings.section: 本面只服务 settings.section 这一个插槽名', () => {
  const registry = new SettingsSectionRegistry()
  assert.throws(
    () => registry.inject('sidebar.panellist' as never, () => section('a', 1)),
    /serves only 'settings.section'/,
  )
})

test('settings.section: 插件卸载后注册表清空，订阅者收到通知', () => {
  const handlers: Array<{ event: string; listener: () => void }> = []
  const ctx: {
    slots: Record<string, unknown>
    on(event: 'dispose' | 'close', listener: () => void): Dispose
  } = {
    slots: {},
    on: (event, listener) => {
      handlers.push({ event, listener })
      return () => {}
    },
  }
  const surface = installSettingsSection(ctx)
  let calls = 0
  surface.subscribe(() => {
    calls += 1
  })
  surface.inject(SETTINGS_SECTION_SLOT, () => section('a', 1))
  assert.equal(typeof ctx.slots.inject, 'function')
  assert.equal(surface.list().length, 1)
  assert.equal(handlers[0].event, 'dispose')
  handlers[0].listener()
  assert.equal(surface.list().length, 0)
  assert.equal(calls, 2)
  assert.equal(ctx.slots.inject, undefined)
})
