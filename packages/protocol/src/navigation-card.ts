import type { UiComponentDeclaration } from '../gen/ts/extension-manifest.js'
import { type UiSurface, UiSurface as UiSurfaceSchema } from '../gen/ts/intelligent-ui.js'
import type { NavigationCardPayload, NavigationCardTarget } from '../gen/ts/navigation-card.js'
import type { JsonValue } from '../gen/ts/session-v1.js'
import { validIntelligentSurface, validIntelligentSurfaceProjection } from './ui-surface-validation.js'
import { validateAgainst } from './validate.js'

export const NAVIGATION_CARD_LIMITS = {
  maxSurfaceBytes: 16384,
  maxSelectionBytes: 4096,
  maxDepth: 8,
  maxSelectionKeys: 64,
  maxCardsPerTurn: 16,
  maxLabelLength: 128,
} as const

export const NAVIGATION_CARD_PAGE_ID_PATTERN = /^[a-z][a-z0-9.-]{0,127}$/

export interface NavigationCardParseOptions {
  readonly declarations?: readonly UiComponentDeclaration[]
}

export type NavigationCardParseResult =
  | { ok: true; value: NavigationCardPayload }
  | { ok: false; reason: string; code?: 'UNDECLARED_CUSTOM_COMPONENT' }

const encoder = new TextEncoder()
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const DANGEROUS_SURFACE_URI_PATTERN = /^(?:javascript|data|blob|file):/i
const SIGNED_URL_QUERY_PATTERN = /(?:^|[?&#])(?:X-Amz-Signature|X-Goog-Signature|Signature)=/i
const CONTROL_CHAR_PATTERN = /\p{Cc}/u
const SELECTION_CREDENTIAL_KEY_PATTERN =
  /^(?:token|access_?token|refresh_?token|id_?token|secret|password|passwd|api_?key|authorization|cookie|credential|private_?key|signature|sig|x-amz-signature)$/i
const SELECTION_URI_SCHEME_PATTERN = /^(?:https?|wss?|javascript|data|blob|file):/i

function fail(reason: string, code?: 'UNDECLARED_CUSTOM_COMPONENT'): NavigationCardParseResult {
  return code ? { ok: false, reason, code } : { ok: false, reason }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function inspectOwnPlainObject(value: Record<string, unknown>): string | null {
  if (Object.getOwnPropertySymbols(value).length > 0) return 'object must not contain symbol keys'
  const descriptors = Object.getOwnPropertyDescriptors(value)
  for (const key of Object.getOwnPropertyNames(descriptors)) {
    if (PROTOTYPE_KEYS.has(key)) return `forbidden prototype key: ${key}`
    const desc = descriptors[key]
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) {
      return `object property ${key} must be an enumerable data property`
    }
  }
  return null
}

function inspectOwnPlainArray(value: unknown[]): string | null {
  if (Object.getPrototypeOf(value) !== Array.prototype) return 'array must use Array.prototype'
  if (Object.getOwnPropertySymbols(value).length > 0) return 'array must not contain symbol keys'
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const names = Object.getOwnPropertyNames(descriptors)
  if (names.length !== value.length + 1) return 'array must be dense without extra properties'
  for (let i = 0; i < value.length; i++) {
    const key = String(i)
    const desc = descriptors[key]
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return 'array elements must be enumerable values'
  }
  return null
}

function checkPlainTree(value: unknown, depth: number, maxDepth: number, active: Set<object>): string | null {
  if (depth > maxDepth) return `nesting depth exceeds ${maxDepth}`
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'non-finite number is not allowed'
  if (typeof value !== 'object') return `unsupported value type: ${typeof value}`
  if (active.has(value)) return 'cyclic object reference is not allowed'
  if (Array.isArray(value)) {
    const arrayErr = inspectOwnPlainArray(value)
    if (arrayErr) return arrayErr
    active.add(value)
    for (let i = 0; i < value.length; i++) {
      const err = checkPlainTree(value[i], depth + 1, maxDepth, active)
      if (err) {
        active.delete(value)
        return err
      }
    }
    active.delete(value)
    return null
  }
  if (!isPlainObject(value)) return 'expected a plain object'
  const objErr = inspectOwnPlainObject(value)
  if (objErr) return objErr
  active.add(value)
  for (const key of Object.keys(value)) {
    const err = checkPlainTree(value[key], depth + 1, maxDepth, active)
    if (err) {
      active.delete(value)
      return err
    }
  }
  active.delete(value)
  return null
}

function unsafeSurfaceTextReason(text: string): string | null {
  if (DANGEROUS_SURFACE_URI_PATTERN.test(text.trim())) {
    return 'surface text must not start with a dangerous URI scheme'
  }
  if (SIGNED_URL_QUERY_PATTERN.test(text)) {
    return 'surface text must not contain signed URL query parameters'
  }
  return null
}

function validateSurfaceData(value: unknown, depth: number, active: Set<object>): string | null {
  if (depth > NAVIGATION_CARD_LIMITS.maxDepth) {
    return `surface.data nesting depth exceeds ${NAVIGATION_CARD_LIMITS.maxDepth}`
  }
  if (value === null || typeof value === 'boolean') return null
  if (typeof value === 'string') return unsafeSurfaceTextReason(value)
  if (typeof value === 'number') {
    return Number.isFinite(value) ? null : 'surface.data contains a non-finite number'
  }
  if (typeof value !== 'object') return 'surface.data must contain only valid JSON values'
  if (active.has(value)) return 'surface.data must not contain cycles'
  if (Array.isArray(value)) {
    const arrayErr = inspectOwnPlainArray(value)
    if (arrayErr) return arrayErr
    active.add(value)
    for (let i = 0; i < value.length; i++) {
      const err = validateSurfaceData(value[i], depth + 1, active)
      if (err) {
        active.delete(value)
        return err
      }
    }
    active.delete(value)
    return null
  }
  if (!isPlainObject(value)) return 'surface.data must contain only plain objects'
  const objErr = inspectOwnPlainObject(value)
  if (objErr) return objErr
  active.add(value)
  for (const key of Object.keys(value)) {
    if (key === '$source') {
      active.delete(value)
      return 'surface.data must not contain $source dynamic bindings'
    }
    const keyTextErr = unsafeSurfaceTextReason(key)
    if (keyTextErr) {
      active.delete(value)
      return keyTextErr
    }
    const err = validateSurfaceData(value[key], depth + 1, active)
    if (err) {
      active.delete(value)
      return err
    }
  }
  active.delete(value)
  return null
}

function validateSelection(
  value: unknown,
  depth: number,
  state: { keys: number },
  active: Set<object>,
): string | null {
  if (depth > NAVIGATION_CARD_LIMITS.maxDepth) {
    return `navigation.selection nesting depth exceeds ${NAVIGATION_CARD_LIMITS.maxDepth}`
  }
  if (value === null || typeof value === 'boolean') return null
  if (typeof value === 'number') {
    return Number.isFinite(value) ? null : 'navigation.selection contains a non-finite number'
  }
  if (typeof value === 'string') {
    if (SELECTION_URI_SCHEME_PATTERN.test(value.trim())) {
      return 'navigation.selection strings must not use URI schemes'
    }
    return null
  }
  if (typeof value !== 'object') return 'navigation.selection must be a valid JSON value'
  if (active.has(value)) return 'navigation.selection must not contain cycles'
  if (Array.isArray(value)) {
    const arrayErr = inspectOwnPlainArray(value)
    if (arrayErr) return arrayErr
    active.add(value)
    for (let i = 0; i < value.length; i++) {
      const err = validateSelection(value[i], depth + 1, state, active)
      if (err) {
        active.delete(value)
        return err
      }
    }
    active.delete(value)
    return null
  }
  if (!isPlainObject(value)) return 'navigation.selection must contain only plain objects'
  const objErr = inspectOwnPlainObject(value)
  if (objErr) return objErr
  active.add(value)
  for (const key of Object.keys(value)) {
    state.keys += 1
    if (state.keys > NAVIGATION_CARD_LIMITS.maxSelectionKeys) {
      active.delete(value)
      return `navigation.selection exceeds ${NAVIGATION_CARD_LIMITS.maxSelectionKeys} total keys`
    }
    if (SELECTION_CREDENTIAL_KEY_PATTERN.test(key)) {
      active.delete(value)
      return `navigation.selection must not contain sensitive credential key: ${key}`
    }
    const err = validateSelection(value[key], depth + 1, state, active)
    if (err) {
      active.delete(value)
      return err
    }
  }
  active.delete(value)
  return null
}

function utf8JsonBytes(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value)
    if (typeof serialized !== 'string') return null
    return encoder.encode(serialized).byteLength
  } catch {
    return null
  }
}

function validateNavigationTarget(
  raw: unknown,
): { ok: true; value: NavigationCardTarget } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'navigation must be a plain object' }
  const objErr = inspectOwnPlainObject(raw)
  if (objErr) return { ok: false, reason: objErr }
  const keys = Object.keys(raw)
  for (const key of keys) {
    if (key !== 'label' && key !== 'pageId' && key !== 'selection') {
      return { ok: false, reason: `navigation contains unknown key: ${key}` }
    }
  }
  if (!Object.hasOwn(raw, 'label') || typeof raw.label !== 'string') {
    return { ok: false, reason: 'navigation.label must be a string' }
  }
  const label = raw.label
  const trimmedLabel = label.trim()
  if (
    trimmedLabel.length < 1 ||
    trimmedLabel.length > NAVIGATION_CARD_LIMITS.maxLabelLength ||
    label.length > NAVIGATION_CARD_LIMITS.maxLabelLength
  ) {
    return {
      ok: false,
      reason: `navigation.label must have trimmed length 1..${NAVIGATION_CARD_LIMITS.maxLabelLength}`,
    }
  }
  if (CONTROL_CHAR_PATTERN.test(label)) {
    return { ok: false, reason: 'navigation.label must not contain control characters' }
  }
  if (
    !Object.hasOwn(raw, 'pageId') ||
    typeof raw.pageId !== 'string' ||
    !NAVIGATION_CARD_PAGE_ID_PATTERN.test(raw.pageId)
  ) {
    return { ok: false, reason: 'navigation.pageId must match ^[a-z][a-z0-9.-]{0,127}$' }
  }
  const pageId = raw.pageId
  if (!Object.hasOwn(raw, 'selection') || raw.selection === undefined) {
    return { ok: true, value: { label, pageId } }
  }
  const selectionErr = validateSelection(raw.selection, 0, { keys: 0 }, new Set())
  if (selectionErr) return { ok: false, reason: selectionErr }
  const selectionBytes = utf8JsonBytes(raw.selection)
  if (selectionBytes === null || selectionBytes > NAVIGATION_CARD_LIMITS.maxSelectionBytes) {
    return {
      ok: false,
      reason: `navigation.selection exceeds ${NAVIGATION_CARD_LIMITS.maxSelectionBytes} UTF-8 bytes`,
    }
  }
  return { ok: true, value: { label, pageId, selection: raw.selection as JsonValue } }
}

function parseNavigationCardCommon(raw: unknown): NavigationCardParseResult {
  if (!isPlainObject(raw)) return fail('navigation card payload must be a plain object')
  const rootErr = inspectOwnPlainObject(raw)
  if (rootErr) return fail(rootErr)
  const rootKeys = Object.keys(raw)
  if (rootKeys.length !== 2 || !Object.hasOwn(raw, 'surface') || !Object.hasOwn(raw, 'navigation')) {
    return fail('navigation card payload must contain exact keys { surface, navigation }')
  }

  const rawSurface = raw.surface
  if (!isPlainObject(rawSurface)) return fail('surface must be a plain object')
  const surfaceTreeErr = checkPlainTree(rawSurface, 0, 16, new Set())
  if (surfaceTreeErr) return fail(surfaceTreeErr)

  const schemaCheck = validateAgainst<UiSurface>(UiSurfaceSchema, rawSurface)
  if (!schemaCheck.ok) return fail('surface does not satisfy UiSurface schema')
  const surface = schemaCheck.value

  if (surface.revision !== 1) return fail('surface.revision must be 1')
  if (surface.placement.inline !== true || surface.placement.workbench !== false) {
    return fail('surface.placement must be inline-only (inline: true, workbench: false)')
  }
  if (surface.placement.preferred !== undefined && surface.placement.preferred !== 'inline') {
    return fail('surface.placement.preferred must be undefined or inline')
  }
  const component = surface.components[0]
  if (!component || surface.components.length !== 1) {
    return fail('surface.components must contain exactly one component')
  }
  if ('fallback' in component) {
    if (component.actionIds.length !== 0) {
      return fail('custom navigation card component must not declare actionIds')
    }
  } else if (component.kind !== 'detail-card') {
    return fail('surface component must be a built-in detail-card or read-only custom component')
  }
  if (surface.actions.length !== 0) return fail('surface.actions must be empty')

  const dataErr = validateSurfaceData(surface.data, 0, new Set())
  if (dataErr) return fail(dataErr)

  const surfaceBytes = utf8JsonBytes(surface)
  if (surfaceBytes === null || surfaceBytes > NAVIGATION_CARD_LIMITS.maxSurfaceBytes) {
    return fail(`surface exceeds ${NAVIGATION_CARD_LIMITS.maxSurfaceBytes} UTF-8 bytes`)
  }

  const surfaceStrings: string[] = [surface.title]
  if (surface.summary !== undefined) surfaceStrings.push(surface.summary)
  if (surface.titleKey !== undefined) surfaceStrings.push(surface.titleKey)
  if ('fallback' in component) {
    if (component.title !== undefined) surfaceStrings.push(component.title)
    surfaceStrings.push(component.fallback)
  } else if (component.kind === 'detail-card') {
    if (component.title !== undefined) surfaceStrings.push(component.title)
    for (const field of component.fields) {
      surfaceStrings.push(field.label, field.key)
    }
  }
  for (const text of surfaceStrings) {
    const textErr = unsafeSurfaceTextReason(text)
    if (textErr) return fail(textErr)
  }

  if (!validIntelligentSurfaceProjection(surface)) {
    return fail('surface does not satisfy intelligent UI surface projection validation')
  }

  const navigation = validateNavigationTarget(raw.navigation)
  if (!navigation.ok) return navigation

  return {
    ok: true,
    value: {
      surface,
      navigation: navigation.value,
    },
  }
}

/** Pure fail-closed parser for read/replay/browser projection of navigation card payloads. */
export function parseNavigationCardProjection(raw: unknown): NavigationCardParseResult {
  return parseNavigationCardCommon(raw)
}

/** Pure fail-closed parser for write-ingress read-only inline navigation card payloads. */
export function parseNavigationCardPayload(
  raw: unknown,
  options?: NavigationCardParseOptions,
): NavigationCardParseResult {
  const projected = parseNavigationCardCommon(raw)
  if (!projected.ok) return projected

  const { surface } = projected.value
  const component = surface.components[0]
  if (!component) return fail('surface.components must contain exactly one component')
  const declarations = options?.declarations ?? []

  if ('fallback' in component) {
    const matching = declarations.filter((item) => item.kind === component.kind)
    if (matching.length !== 1) {
      return fail(
        'custom component kind is not uniquely declared for this session package',
        'UNDECLARED_CUSTOM_COMPONENT',
      )
    }
    if (!validIntelligentSurface(surface, declarations)) {
      return fail('surface does not satisfy declared custom component validation')
    }
  } else if (!validIntelligentSurface(surface, [])) {
    return fail('surface does not satisfy intelligent UI surface validation')
  }

  return projected
}
