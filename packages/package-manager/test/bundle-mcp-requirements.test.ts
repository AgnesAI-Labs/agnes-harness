import { validatePackageAdminData } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { bundleRequiredMcp } from '../src/bundle-mcp-requirements.js'
import { presentPluginRows } from '../src/package-presentation.js'

const id = '@fixture/career'

describe('MCP connections a package requires', () => {
  it('lists each connection id once with the bundles that need it', () => {
    expect(
      bundleRequiredMcp(id, {
        workflow: { profile: { mcp: ['career-map', 'mcp/jobs'] } },
        review: { profile: { mcp: ['jobs', 'Not An Id', '@acme/tools', 7] } },
        plain: { profile: {} },
      }),
    ).toEqual([
      { id: 'career-map', bundles: [`${id}#workflow`] },
      { id: 'jobs', bundles: [`${id}#workflow`, `${id}#review`] },
    ])
    expect(bundleRequiredMcp(id, undefined)).toEqual([])
    expect(bundleRequiredMcp(id, [{ profile: { mcp: ['x'] } }])).toEqual([])
  })

  it('follows extends within the package the way the Host applies it: the last list written wins', () => {
    expect(
      bundleRequiredMcp(id, {
        base: { profile: { mcp: ['career-map'] } },
        // Inherits base's list.
        child: { extends: [`${id}#base`] },
        // Writes its own list after base's, replacing it.
        replaced: { extends: [`${id}#base`], profile: { mcp: ['jobs'] } },
        // A parent from another package may replace the list: nothing it inherits is claimed.
        foreign: { extends: [`${id}#base`, '@other/pkg#x'] },
      }),
    ).toEqual([
      { id: 'career-map', bundles: [`${id}#base`, `${id}#child`] },
      { id: 'jobs', bundles: [`${id}#replaced`] },
    ])
  })

  it("follows an agent's launch preset: its bundles and composition apply first, at the preset layer", () => {
    expect(
      bundleRequiredMcp(id, {
        base: { profile: { mcp: ['career-map'] } },
        // The launch preset's bundle writes the list; the agent bundle writes none after it.
        hiring: { presets: { hire: { name: 'hire', bundles: [`${id}#base`] } }, launch: { preset: 'hire' } },
        // The preset's own composition writes at the preset layer too.
        screening: {
          presets: { screen: { name: 'screen', composition: { mcp: ['screening'] } } },
          launch: { preset: 'screen' },
        },
        // The agent bundle (session layer) writes after the preset layer and wins.
        own: {
          profile: { mcp: ['jobs'] },
          presets: { hire: { name: 'hire', bundles: [`${id}#base`] } },
          launch: { preset: 'hire' },
        },
        // A preset bundle, or a preset, from another package may write any list: nothing is claimed.
        foreign: {
          presets: { other: { name: 'other', bundles: ['@other/pkg#x'] } },
          launch: { preset: 'other' },
        },
        elsewhere: { extends: ['@other/pkg#y'], launch: { preset: 'theirs' } },
      }),
    ).toEqual([
      { id: 'career-map', bundles: [`${id}#base`, `${id}#hiring`] },
      { id: 'screening', bundles: [`${id}#screening`] },
      { id: 'jobs', bundles: [`${id}#own`] },
    ])
  })

  it("does not list the package's own id, nor anything when the package supplies MCP resources", () => {
    const bundles = { workflow: { profile: { mcp: ['career-tools', 'career-map'] } } }
    expect(bundleRequiredMcp('career-tools', bundles)).toEqual([
      { id: 'career-map', bundles: ['career-tools#workflow'] },
    ])
    expect(bundleRequiredMcp('career-tools', bundles, true)).toEqual([])
    const supplied = presentPluginRows([], { packageId: id, bundles, provides: ['mcp'] })
    expect(supplied).not.toHaveProperty('requiredMcp')
  })

  it('carries them in the package presentation only when there are some', () => {
    const presentation = presentPluginRows([], {
      packageId: id,
      bundles: { workflow: { profile: { mcp: ['career-map'] } } },
    })
    expect(presentation.requiredMcp).toEqual([{ id: 'career-map', bundles: [`${id}#workflow`] }])
    expect(validatePackageAdminData('PackagePresentation', presentation).ok).toBe(true)
    const none = presentPluginRows([], { packageId: '@fixture/plain', bundles: { a: { profile: {} } } })
    expect(none).not.toHaveProperty('requiredMcp')
  })
})
