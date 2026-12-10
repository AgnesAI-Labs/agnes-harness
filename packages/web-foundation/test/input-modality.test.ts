/** @vitest-environment happy-dom */
import { expect, it } from 'vitest'
import { INPUT_MODALITY_ATTRIBUTE, trackInputModality } from '../src/input-modality.js'

it('follows the last action: pointer hides the focus ring, a real key brings it back', () => {
  const root = document.documentElement
  const stop = trackInputModality(document)
  expect(root.hasAttribute(INPUT_MODALITY_ATTRIBUTE)).toBe(false)
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  expect(root.getAttribute(INPUT_MODALITY_ATTRIBUTE)).toBe('pointer')
  // Holding a modifier while clicking is not keyboard navigation.
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }))
  expect(root.getAttribute(INPUT_MODALITY_ATTRIBUTE)).toBe('pointer')
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
  expect(root.getAttribute(INPUT_MODALITY_ATTRIBUTE)).toBe('keyboard')
  stop()
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  expect(root.getAttribute(INPUT_MODALITY_ATTRIBUTE)).toBe('keyboard')
  root.removeAttribute(INPUT_MODALITY_ATTRIBUTE)
})

it('scopes pointer focus to the active control and clears it for keyboard navigation', () => {
  const first = document.createElement('button')
  const second = document.createElement('button')
  const wrapper = document.createElement('div')
  wrapper.className = 'control-wrapper'
  wrapper.append(second)
  const pointerFocus = 'data-agnes-pointer-focus'
  document.body.append(first, wrapper)
  const stop = trackInputModality(document, '.control-wrapper')
  try {
    first.focus()
    expect(first.hasAttribute(pointerFocus)).toBe(false)
    second.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(first.hasAttribute(pointerFocus)).toBe(true)

    second.focus()
    expect(first.hasAttribute(pointerFocus)).toBe(false)
    expect(second.hasAttribute(pointerFocus)).toBe(true)
    expect(wrapper.hasAttribute(pointerFocus)).toBe(true)

    second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(second.hasAttribute(pointerFocus)).toBe(false)
    expect(wrapper.hasAttribute(pointerFocus)).toBe(false)
  } finally {
    stop()
    first.remove()
    wrapper.remove()
    document.documentElement.removeAttribute(INPUT_MODALITY_ATTRIBUTE)
  }
})
