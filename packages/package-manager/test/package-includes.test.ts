import { validatePackageAdminData } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { summarizePackageIncludes } from '../src/package-includes.js'
import { presentPluginRows } from '../src/package-presentation.js'
import type { AgnesPluginManifestEntry } from '../src/plugin-manifest.js'

const plugin = (capabilities?: AgnesPluginManifestEntry['capabilities']) =>
  ({ id: 'ext:acme/kit/main', ...(capabilities ? { capabilities } : {}) }) as AgnesPluginManifestEntry

it('counts only what the package data states and names the rest by kind', () => {
  // Tools registered in code are named by the declared kind, with no number to show.
  expect(
    summarizePackageIncludes({
      provides: ['bundle', 'loop', 'tool', 'skills', 'mcp'],
      plugins: [plugin({ network: [] })],
      bundles: { triage: {}, review: {} },
    }),
  ).toEqual({ provides: ['tool', 'loop', 'mcp', 'skills', 'bundle'], counts: { bundles: 2 } })

  // Declared tool names, skill files and browser UI are counted; the data alone proves their kinds.
  expect(
    summarizePackageIncludes({
      plugins: [
        plugin({ tools: { prefix: 'kit_', names: ['read', 'write'] }, resources: ['mcp'] }),
        plugin({ tools: { prefix: 'kit_', names: ['write'] } }),
      ],
      contributions: [
        { kind: 'skill', id: 'playbook', path: './skills/playbook/SKILL.md' },
        { kind: 'client', id: 'plugin/0123456789abcdef', rowId: 'ext:acme/kit/main', path: './c.json' },
      ] as never,
    }),
  ).toEqual({ provides: ['tool', 'mcp', 'skills', 'ui'], counts: { tools: 2, skills: 1, ui: 1 } })

  expect(
    summarizePackageIncludes({
      plugins: [],
      bundles: { triage: { mainSkills: ['routing'] }, review: { mainSkills: ['routing', 'audit'] } },
    }),
  ).toEqual({ provides: ['skills', 'bundle'], counts: { skills: 2, bundles: 2 } })

  // Nothing declared and nothing provable: no summary at all rather than an empty one.
  expect(summarizePackageIncludes({ plugins: [plugin()] })).toBeUndefined()
})

it('travels on the presentation and satisfies the public schema', () => {
  const presentation = presentPluginRows([plugin()], {
    packageId: 'acme/kit',
    bundles: { triage: {} },
    provides: ['bundle', 'tool'],
  })
  expect(presentation.includes).toEqual({ provides: ['tool', 'bundle'], counts: { bundles: 1 } })
  expect(validatePackageAdminData('PackagePresentation', presentation).ok).toBe(true)
})

it('infers channel provide from profile-scoped channel managedServices and validates explicit channel provide', () => {
  const managedChannel = (id: string, scope: 'profile' | 'installation') => ({
    id,
    scope,
    artifact: { kind: 'in-process' as const },
    listeners: [],
    requires: [],
    healthPath: '/health',
    apiVersion: '1.0.0',
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
  })
  // Legacy channel plugin declaring only service + managedServices(id='channel', scope='profile').
  expect(
    summarizePackageIncludes({
      provides: ['service'],
      plugins: [plugin({ managedServices: [managedChannel('channel', 'profile')] })],
    }),
  ).toEqual({ provides: ['service', 'channel'], counts: {} })

  // Explicit provides: ['channel'] with managedServices is deduplicated.
  const explicit = presentPluginRows([plugin({ managedServices: [managedChannel('channel', 'profile')] })], {
    packageId: 'acme/channel',
    bundles: undefined,
    provides: ['channel'],
  })
  expect(explicit.includes).toEqual({ provides: ['channel'], counts: {} })
  expect(validatePackageAdminData('PackagePresentation', explicit).ok).toBe(true)

  // Non-channel or non-profile-scoped managed services do not infer channel.
  expect(
    summarizePackageIncludes({
      provides: ['service'],
      plugins: [
        plugin({
          managedServices: [managedChannel('browser', 'profile'), managedChannel('channel', 'installation')],
        }),
      ],
    }),
  ).toEqual({ provides: ['service'], counts: {} })
})
