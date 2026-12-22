import { describe, expect, it } from 'vitest'
import { BoundWakeEnqueueParams } from '../gen/ts/extension-service.js'
import { JobSpec } from '../gen/ts/jobs.js'
import {
  NAVIGATION_CARD_LIMITS,
  NAVIGATION_CARD_PAGE_ID_PATTERN,
  parseNavigationCardPayload,
  parseNavigationCardProjection,
  type UiComponentDeclaration,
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

function validCustomDeclaration(overrides: Partial<UiComponentDeclaration> = {}): UiComponentDeclaration {
  return {
    kind: '@fixture/studio-nav-cards/task-card@1',
    propsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'name'],
      properties: {
        status: { type: 'string', minLength: 1 },
        name: { type: 'string', minLength: 1 },
      },
    },
    maxPropsBytes: 1024,
    fallback: 'Task summary fallback',
    accessibility: { label: 'Task card', keyboard: true },
    ...overrides,
  }
}

function validCustomSurface(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'task-card',
    revision: 1,
    title: 'Task card',
    summary: 'Custom read-only task summary',
    placement: { inline: true, workbench: false, preferred: 'inline' },
    components: [
      {
        id: 'task',
        kind: '@fixture/studio-nav-cards/task-card@1',
        title: 'Task status',
        dataKey: 'task',
        fallback: 'Task summary fallback',
        actionIds: [],
      },
    ],
    data: {
      task: {
        status: 'ready',
        name: 'Build release',
      },
    },
    actions: [],
    ...overrides,
  }
}

function validCustomPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return validPayload({ surface: validCustomSurface(), ...overrides })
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
    const undeclared = parseNavigationCardPayload(validPayload({ surface: customSurface }))
    expect(undeclared.ok).toBe(false)
    if (!undeclared.ok) {
      expect(undeclared.code).toBe('UNDECLARED_CUSTOM_COMPONENT')
    }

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

    expect(
      parseNavigationCardPayload(
        validPayload({ navigation: { label: 'Open', pageId: 'acme.board', selection: '汉'.repeat(1500) } }),
      ).ok,
    ).toBe(false)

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

  it('validates declared read-only custom components and fails closed without a unique matching declaration', () => {
    const decl = validCustomDeclaration()
    const payload = validCustomPayload()

    const defaultMissing = parseNavigationCardPayload(payload)
    expect(defaultMissing.ok).toBe(false)
    if (!defaultMissing.ok) {
      expect(defaultMissing.code).toBe('UNDECLARED_CUSTOM_COMPONENT')
    }

    const accepted = parseNavigationCardPayload(payload, { declarations: [decl] })
    expect(accepted.ok).toBe(true)
    if (accepted.ok) {
      expect(accepted.value.surface.components[0]).toMatchObject({
        kind: '@fixture/studio-nav-cards/task-card@1',
        fallback: 'Task summary fallback',
        actionIds: [],
      })
    }

    const duplicateDecl = parseNavigationCardPayload(payload, { declarations: [decl, { ...decl }] })
    expect(duplicateDecl.ok).toBe(false)
    if (!duplicateDecl.ok) {
      expect(duplicateDecl.code).toBe('UNDECLARED_CUSTOM_COMPONENT')
    }

    const unknownKind = parseNavigationCardPayload(payload, {
      declarations: [validCustomDeclaration({ kind: '@fixture/studio-nav-cards/other-card@1' })],
    })
    expect(unknownKind.ok).toBe(false)
    if (!unknownKind.ok) {
      expect(unknownKind.code).toBe('UNDECLARED_CUSTOM_COMPONENT')
    }

    const tamperedFallback = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({
          components: [
            {
              id: 'task',
              kind: '@fixture/studio-nav-cards/task-card@1',
              dataKey: 'task',
              fallback: 'Different fallback',
              actionIds: [],
            },
          ],
        }),
      }),
      { declarations: [decl] },
    )
    expect(tamperedFallback.ok).toBe(false)
    if (!tamperedFallback.ok) {
      expect(tamperedFallback.code).toBeUndefined()
    }

    const badPropsSchema = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({ data: { task: { status: 'ready', extra: true } } }),
      }),
      { declarations: [decl] },
    )
    expect(badPropsSchema.ok).toBe(false)
    if (!badPropsSchema.ok) {
      expect(badPropsSchema.code).toBeUndefined()
    }

    const propsTooLarge = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({ data: { task: { status: 'ready', name: 'x'.repeat(1100) } } }),
      }),
      { declarations: [decl] },
    )
    expect(propsTooLarge.ok).toBe(false)
    if (!propsTooLarge.ok) {
      expect(propsTooLarge.code).toBeUndefined()
    }

    const nonEmptyActionIds = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({
          components: [
            {
              id: 'task',
              kind: '@fixture/studio-nav-cards/task-card@1',
              dataKey: 'task',
              fallback: 'Task summary fallback',
              actionIds: ['act'],
            },
          ],
        }),
      }),
    )
    expect(nonEmptyActionIds.ok).toBe(false)
    if (!nonEmptyActionIds.ok) {
      expect(nonEmptyActionIds.code).toBeUndefined()
    }

    const nonEmptyActions = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({
          actions: [{ id: 'act', label: 'Run', tool: 'run', argsTemplate: {}, paramsSchema: true }],
        }),
      }),
    )
    expect(nonEmptyActions.ok).toBe(false)
    if (!nonEmptyActions.ok) {
      expect(nonEmptyActions.code).toBeUndefined()
    }

    const dynamicSource = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({
          data: { task: { $source: 'acme/data', params: {} } },
        }),
      }),
      { declarations: [decl] },
    )
    expect(dynamicSource.ok).toBe(false)
    if (!dynamicSource.ok) {
      expect(dynamicSource.code).toBeUndefined()
    }

    const dangerousFallback = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({
          components: [
            {
              id: 'task',
              kind: '@fixture/studio-nav-cards/task-card@1',
              dataKey: 'task',
              fallback: 'javascript:alert(1)',
              actionIds: [],
            },
          ],
        }),
      }),
      { declarations: [validCustomDeclaration({ fallback: 'javascript:alert(1)' })] },
    )
    expect(dangerousFallback.ok).toBe(false)
    if (!dangerousFallback.ok) {
      expect(dangerousFallback.code).toBeUndefined()
    }

    const dangerousData = parseNavigationCardPayload(
      validCustomPayload({
        surface: validCustomSurface({
          data: { task: { status: 'ready', name: 'data:text/html,<script>alert(1)</script>' } },
        }),
      }),
      { declarations: [decl] },
    )
    expect(dangerousData.ok).toBe(false)
    if (!dangerousData.ok) {
      expect(dangerousData.code).toBeUndefined()
    }
  })
})

describe('parseNavigationCardProjection', () => {
  it('accepts valid native detail-card and custom component cards without manifest declarations', () => {
    const detail = parseNavigationCardProjection(validPayload())
    expect(detail.ok).toBe(true)

    const custom = parseNavigationCardProjection(validCustomPayload())
    expect(custom.ok).toBe(true)
    if (custom.ok) {
      expect(custom.value.surface.components[0]).toMatchObject({
        kind: '@fixture/studio-nav-cards/task-card@1',
        fallback: 'Task summary fallback',
      })
    }
  })

  it('rejects structural, safety, and navigation violations on custom components', () => {
    const badCases: Array<[string, Record<string, unknown>]> = [
      [
        'non-empty actionIds',
        validCustomPayload({
          surface: validCustomSurface({
            components: [
              {
                id: 'task',
                kind: '@fixture/studio-nav-cards/task-card@1',
                dataKey: 'task',
                fallback: 'Task summary fallback',
                actionIds: ['act'],
              },
            ],
          }),
        }),
      ],
      [
        'non-empty surface actions',
        validCustomPayload({
          surface: validCustomSurface({
            actions: [{ id: 'act', label: 'Run', tool: 'run', argsTemplate: {}, paramsSchema: true }],
          }),
        }),
      ],
      ['wrong revision', validCustomPayload({ surface: validCustomSurface({ revision: 2 }) })],
      [
        'wrong placement',
        validCustomPayload({
          surface: validCustomSurface({ placement: { inline: true, workbench: true } }),
        }),
      ],
      [
        'multiple components',
        validCustomPayload({
          surface: validCustomSurface({
            components: [
              {
                id: 'c1',
                kind: '@fixture/studio-nav-cards/task-card@1',
                dataKey: 'task',
                fallback: 'Fallback 1',
                actionIds: [],
              },
              {
                id: 'c2',
                kind: '@fixture/studio-nav-cards/task-card@1',
                dataKey: 'task',
                fallback: 'Fallback 2',
                actionIds: [],
              },
            ],
          }),
        }),
      ],
      [
        'dynamic $source binding',
        validCustomPayload({
          surface: validCustomSurface({ data: { task: { $source: 'acme/data', params: {} } } }),
        }),
      ],
      [
        'dangerous URI in fallback',
        validCustomPayload({
          surface: validCustomSurface({
            components: [
              {
                id: 'task',
                kind: '@fixture/studio-nav-cards/task-card@1',
                dataKey: 'task',
                fallback: 'javascript:alert(1)',
                actionIds: [],
              },
            ],
          }),
        }),
      ],
      [
        'dangerous URI in data',
        validCustomPayload({
          surface: validCustomSurface({
            data: { task: { status: 'file:///etc/passwd', name: 'Task' } },
          }),
        }),
      ],
      [
        'bad navigation target',
        validCustomPayload({
          navigation: { label: 'Open', pageId: 'Invalid_Page' },
        }),
      ],
    ]

    for (const [label, payload] of badCases) {
      expect(parseNavigationCardProjection(payload).ok, label).toBe(false)
    }
  })
})
