import { describe, expect, it } from 'vitest'
import { BoundWakeEnqueueParams } from '../gen/ts/extension-service.js'
import { JobSpec } from '../gen/ts/jobs.js'
import {
  NAVIGATION_CARD_LIMITS,
  NAVIGATION_CARD_PAGE_ID_PATTERN,
  parseNavigationCardPayload,
  validateAgainst,
} from '../src/index.js'

function validSurface(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'release-card',
    revision: 1,
    title: 'Release summary',
    summary: 'Build completed on main',
    placement: { inline: true, workbench: false, preferred: 'inline' },
    components: [
      {
        id: 'detail',
        kind: 'detail-card',
        title: 'Build details',
        dataKey: 'summary',
        fields: [
          { key: 'version', label: 'Version' },
          { key: 'state', label: 'State', format: 'status' },
        ],
        statusKey: 'state',
        secondaryKey: 'note',
      },
    ],
    data: {
      summary: {
        version: '1.2.3',
        state: 'ready',
        note: 'All checks passed',
      },
    },
    actions: [],
    ...overrides,
  }
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    surface: validSurface(),
    navigation: {
      label: 'Open release board',
      pageId: 'acme.release-board',
      selection: { releaseId: 'rel-42', tab: 'overview' },
    },
    ...overrides,
  }
}

function nestObject(depth: number, leaf: unknown = 'ok'): Record<string, unknown> {
  let current: unknown = leaf
  for (let i = 0; i < depth; i++) current = { n: current }
  return current as Record<string, unknown>
}

describe('parseNavigationCardPayload', () => {
  it('accepts a valid read-only inline detail-card navigation payload', () => {
    const withSelection = parseNavigationCardPayload(validPayload())
    expect(withSelection.ok).toBe(true)
    if (withSelection.ok) {
      expect(withSelection.value.navigation).toEqual({
        label: 'Open release board',
        pageId: 'acme.release-board',
        selection: { releaseId: 'rel-42', tab: 'overview' },
      })
    }

    const withoutSelection = parseNavigationCardPayload({
      surface: validSurface({ placement: { inline: true, workbench: false } }),
      navigation: { label: '查看详情', pageId: 'a' },
    })
    expect(withoutSelection.ok).toBe(true)
    if (withoutSelection.ok) {
      expect(Object.hasOwn(withoutSelection.value.navigation, 'selection')).toBe(false)
    }

    const undefinedSelection = parseNavigationCardPayload({
      surface: validSurface(),
      navigation: { label: 'Inspect', pageId: 'board.v1', selection: undefined },
    })
    expect(undefinedSelection.ok).toBe(true)
    if (undefinedSelection.ok) {
      expect(Object.hasOwn(undefinedSelection.value.navigation, 'selection')).toBe(false)
    }
  })

  it('rejects non-plain, missing-key, extra-key, getter, and prototype-polluted inputs', () => {
    for (const bad of [
      null,
      undefined,
      'text',
      42,
      [],
      new Date(),
      {},
      { surface: validSurface() },
      { navigation: { label: 'Open', pageId: 'board' } },
      { ...validPayload(), extra: true },
    ]) {
      expect(parseNavigationCardPayload(bad).ok).toBe(false)
    }

    const rootProto = JSON.parse(
      `{"surface":${JSON.stringify(validSurface())},"navigation":{"label":"Open","pageId":"board"},"__proto__":{}}`,
    )
    expect(parseNavigationCardPayload(rootProto).ok).toBe(false)

    const nestedDataProto = validPayload({
      surface: validSurface({
        data: JSON.parse('{"summary":{"version":"1.0","state":"ready","note":"ok","__proto__":{"x":1}}}'),
      }),
    })
    expect(parseNavigationCardPayload(nestedDataProto).ok).toBe(false)

    const nestedConstructor = validPayload({
      navigation: {
        label: 'Open',
        pageId: 'board',
        selection: JSON.parse('{"nested":{"constructor":"bad"}}'),
      },
    })
    expect(parseNavigationCardPayload(nestedConstructor).ok).toBe(false)

    const nestedPrototype = validPayload({
      navigation: {
        label: 'Open',
        pageId: 'board',
        selection: JSON.parse('{"prototype":true}'),
      },
    })
    expect(parseNavigationCardPayload(nestedPrototype).ok).toBe(false)

    const withGetter = validPayload()
    Object.defineProperty(withGetter.navigation as object, 'selection', {
      enumerable: true,
      get() {
        return { id: 'x' }
      },
    })
    expect(parseNavigationCardPayload(withGetter).ok).toBe(false)

    const withSymbol = validPayload()
    ;(withSymbol as Record<PropertyKey, unknown>)[Symbol('secret')] = 'hidden'
    expect(parseNavigationCardPayload(withSymbol).ok).toBe(false)
  })

  it('enforces first-release narrowing on surface revision, placement, component kind, and actions', () => {
    expect(parseNavigationCardPayload(validPayload({ surface: validSurface({ revision: 2 }) })).ok).toBe(
      false,
    )

    for (const placement of [
      { inline: true, workbench: true },
      { inline: true, workbench: true, preferred: 'inline' },
      { inline: false, workbench: true },
      { inline: true, workbench: false, preferred: 'workbench' },
    ]) {
      expect(parseNavigationCardPayload(validPayload({ surface: validSurface({ placement }) })).ok).toBe(
        false,
      )
    }

    const twoDetailCards = validSurface({
      components: [
        { id: 'c1', kind: 'detail-card', dataKey: 'summary', fields: [{ key: 'version', label: 'Version' }] },
        { id: 'c2', kind: 'detail-card', dataKey: 'summary', fields: [{ key: 'state', label: 'State' }] },
      ],
    })
    expect(parseNavigationCardPayload(validPayload({ surface: twoDetailCards })).ok).toBe(false)

    const textSurface = validSurface({
      components: [{ id: 't', kind: 'text', dataKey: 'msg' }],
      data: { msg: 'hello' },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: textSurface })).ok).toBe(false)

    const customSurface = validSurface({
      components: [
        {
          id: 'custom',
          kind: 'acme/card@1',
          dataKey: 'summary',
          fallback: 'Fallback text',
          actionIds: [],
        },
      ],
    })
    expect(parseNavigationCardPayload(validPayload({ surface: customSurface })).ok).toBe(false)

    const withAction = validSurface({
      actions: [{ id: 'act', label: 'Run', tool: 'run', argsTemplate: {}, paramsSchema: true }],
    })
    expect(parseNavigationCardPayload(validPayload({ surface: withAction })).ok).toBe(false)

    const missingFieldData = validSurface({
      data: { summary: { version: '1.0' } },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: missingFieldData })).ok).toBe(false)
  })

  it('rejects dynamic $source bindings, excessive surface.data depth, and oversized surfaces', () => {
    const topLevelBinding = validSurface({
      data: { summary: { $source: 'acme/data', params: {} } },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: topLevelBinding })).ok).toBe(false)

    const nestedBinding = validSurface({
      data: {
        summary: {
          version: '1.0',
          state: 'ready',
          note: 'ok',
          extra: { $source: 'acme/data', params: {} },
        },
      },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: nestedBinding })).ok).toBe(false)

    // surface.data (0) -> summary (1) -> meta (2) -> 6 nested objects -> leaf at depth 8 (allowed)
    const maxDepthOk = validSurface({
      data: {
        summary: {
          version: '1.0',
          state: 'ready',
          note: 'ok',
          meta: nestObject(6, 'leaf'),
        },
      },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: maxDepthOk })).ok).toBe(true)

    // leaf at depth 9 (rejected)
    const tooDeep = validSurface({
      data: {
        summary: {
          version: '1.0',
          state: 'ready',
          note: 'ok',
          meta: nestObject(7, 'leaf'),
        },
      },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: tooDeep })).ok).toBe(false)

    // Multi-byte UTF-8 overflow: 6000 CJK chars = 18000 UTF-8 bytes > 16384 even though .length < 16384
    const oversizedSurface = validSurface({
      data: {
        summary: {
          version: '1.0',
          state: 'ready',
          note: 'ok',
          blob: '汉'.repeat(6000),
        },
      },
    })
    expect(JSON.stringify(oversizedSurface).length).toBeLessThan(NAVIGATION_CARD_LIMITS.maxSurfaceBytes)
    expect(parseNavigationCardPayload(validPayload({ surface: oversizedSurface })).ok).toBe(false)

    const nonFinite = validSurface({
      data: {
        summary: {
          version: '1.0',
          state: 'ready',
          note: 'ok',
          count: Number.POSITIVE_INFINITY,
        },
      },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: nonFinite })).ok).toBe(false)
  })

  it('rejects dangerous URI schemes and signed URL query params in surface text', () => {
    for (const unsafe of [
      'javascript:alert(1)',
      '  JaVaScRiPt:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.com/id',
      'file:///etc/passwd',
      'https://s3.example.com/a?X-Amz-Signature=deadbeef',
      'https://gcs.example.com/a?foo=1&x-goog-signature=abc',
      'https://cdn.example.com/a#Signature=xyz',
      'Signature=abc123',
    ]) {
      expect(
        parseNavigationCardPayload(validPayload({ surface: validSurface({ title: unsafe }) })).ok,
        unsafe,
      ).toBe(false)
      expect(
        parseNavigationCardPayload(validPayload({ surface: validSurface({ summary: unsafe }) })).ok,
        unsafe,
      ).toBe(false)
      expect(
        parseNavigationCardPayload(
          validPayload({
            surface: validSurface({
              data: { summary: { version: unsafe, state: 'ready', note: 'ok' } },
            }),
          }),
        ).ok,
        unsafe,
      ).toBe(false)
      expect(
        parseNavigationCardPayload(
          validPayload({
            surface: validSurface({
              components: [
                {
                  id: 'detail',
                  kind: 'detail-card',
                  dataKey: 'summary',
                  fields: [{ key: 'version', label: unsafe }],
                },
              ],
            }),
          }),
        ).ok,
        unsafe,
      ).toBe(false)
    }

    // Benign https text in surface data without signed URL params is allowed.
    const benignLink = validSurface({
      data: { summary: { version: 'https://example.com/releases/123', state: 'ready', note: 'ok' } },
    })
    expect(parseNavigationCardPayload(validPayload({ surface: benignLink })).ok).toBe(true)
  })

  it('enforces navigation target label, pageId, and selection constraints', () => {
    expect(NAVIGATION_CARD_PAGE_ID_PATTERN.test('acme.page-1')).toBe(true)
    expect(NAVIGATION_CARD_PAGE_ID_PATTERN.test('Acme')).toBe(false)

    for (const badLabel of [
      '',
      '   ',
      'a'.repeat(129),
      'Open\nPage',
      'Open\tPage',
      'Open\x00Page',
      'Open\x7fPage',
    ]) {
      expect(
        parseNavigationCardPayload(validPayload({ navigation: { label: badLabel, pageId: 'acme.board' } }))
          .ok,
        JSON.stringify(badLabel),
      ).toBe(false)
    }

    for (const badPageId of ['', '1board', 'Board', 'acme/board', 'acme_board', `a${'b'.repeat(128)}`]) {
      expect(
        parseNavigationCardPayload(validPayload({ navigation: { label: 'Open', pageId: badPageId } })).ok,
        badPageId,
      ).toBe(false)
    }

    expect(
      parseNavigationCardPayload(
        validPayload({ navigation: { label: 'Open', pageId: 'acme.board', extra: 1 } }),
      ).ok,
    ).toBe(false)

    // Exactly 64 keys allowed, 65 keys rejected across nested objects.
    const sixtyFourKeys = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`k${i}`, i]))
    expect(
      parseNavigationCardPayload(
        validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: sixtyFourKeys } }),
      ).ok,
    ).toBe(true)
    const sixtyFiveKeys = { group: sixtyFourKeys }
    expect(
      parseNavigationCardPayload(
        validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: sixtyFiveKeys } }),
      ).ok,
    ).toBe(false)

    // Selection depth 8 allowed, depth 9 rejected.
    expect(
      parseNavigationCardPayload(
        validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: nestObject(8, 'ok') } }),
      ).ok,
    ).toBe(true)
    expect(
      parseNavigationCardPayload(
        validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: nestObject(9, 'no') } }),
      ).ok,
    ).toBe(false)

    // Selection UTF-8 byte cap: 1500 CJK chars = 4500 UTF-8 bytes > 4096 even though .length < 4096
    expect(
      parseNavigationCardPayload(
        validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: '汉'.repeat(1500) } }),
      ).ok,
    ).toBe(false)

    // Rejects non-JSON values inside selection.
    for (const badSelection of [
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      () => 'fn',
      Symbol('s'),
      10n,
      { a: undefined },
      [undefined],
    ]) {
      expect(
        parseNavigationCardPayload(
          validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: badSelection } }),
        ).ok,
      ).toBe(false)
    }

    // Rejects sensitive credential key names (case-insensitive).
    for (const secretKey of [
      'token',
      'Token',
      'accessToken',
      'access_token',
      'refreshToken',
      'refresh_token',
      'idToken',
      'id_token',
      'secret',
      'password',
      'passwd',
      'apiKey',
      'api_key',
      'authorization',
      'cookie',
      'credential',
      'privateKey',
      'private_key',
      'signature',
      'sig',
      'x-amz-signature',
      'X-Amz-Signature',
    ]) {
      expect(
        parseNavigationCardPayload(
          validPayload({
            navigation: { label: 'Open', pageId: 'acme.board', selection: { nested: { [secretKey]: 'v' } } },
          }),
        ).ok,
        secretKey,
      ).toBe(false)
    }

    // Rejects URI schemes in selection strings.
    for (const uri of [
      'http://example.com',
      'https://example.com',
      'ws://example.com',
      'wss://example.com',
      '  HTTPS://example.com/path',
      'javascript:alert(1)',
      'data:text/plain,hi',
      'blob:https://example.com/1',
      'file:///tmp/a',
    ]) {
      expect(
        parseNavigationCardPayload(
          validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: { target: uri } } }),
        ).ok,
        uri,
      ).toBe(false)
      expect(
        parseNavigationCardPayload(
          validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: uri } }),
        ).ok,
        uri,
      ).toBe(false)
    }
  })

  it('keeps navigationCard strictly optional on BoundWakeEnqueueParams and JobSpec pluginNotification', () => {
    const legacyWake = {
      target: { bindingId: 'binding-1' },
      idempotencyKey: 'wake-1',
      event: { name: 'report.done', summary: 'Report finished' },
    }
    expect(validateAgainst(BoundWakeEnqueueParams, legacyWake).ok).toBe(true)
    expect(
      validateAgainst(BoundWakeEnqueueParams, { ...legacyWake, navigationCard: validPayload() }).ok,
    ).toBe(true)
    expect(
      validateAgainst(BoundWakeEnqueueParams, {
        ...legacyWake,
        navigationCard: { surface: validSurface() },
      }).ok,
    ).toBe(false)

    const legacyJob = {
      idempotencyKey: 'job-1',
      sessionKey: 'session-1',
      payload: {
        pluginNotification: {
          bindingId: 'binding-1',
          event: { name: 'report.done', summary: 'Report finished' },
        },
      },
      schedule: { kind: 'once' },
    }
    expect(validateAgainst(JobSpec, legacyJob).ok).toBe(true)
    expect(
      validateAgainst(JobSpec, {
        ...legacyJob,
        payload: {
          pluginNotification: {
            ...legacyJob.payload.pluginNotification,
            navigationCard: validPayload(),
          },
        },
      }).ok,
    ).toBe(true)
  })
})
