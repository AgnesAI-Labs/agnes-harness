import { validatePackageAdminData } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { bundleRequiredMcp } from '../src/bundle-mcp-requirements.js'
import { presentPluginRows } from '../src/package-presentation.js'

const id = '@fixture/career'
/** An agent entry; `standard` is a Host preset, which writes no MCP list. */
const launch = (preset = 'standard') => ({ launch: { preset } })

describe('MCP connections a package requires', () => {
  it('lists each connection id once with the agents that need it', () => {
    expect(
      bundleRequiredMcp(id, {
        workflow: { profile: { mcp: ['career-map', 'mcp/jobs'] }, ...launch() },
        review: { profile: { mcp: ['jobs', 'Not An Id', '@acme/tools', 7] }, ...launch() },
        plain: { profile: {}, ...launch() },
      }),
    ).toEqual([
      { id: 'career-map', bundles: [`${id}#workflow`] },
      { id: 'jobs', bundles: [`${id}#workflow`, `${id}#review`] },
    ])
    expect(bundleRequiredMcp(id, undefined)).toEqual([])
    expect(bundleRequiredMcp(id, [{ profile: { mcp: ['x'] } }])).toEqual([])
  })

  it('counts only agents: a bundle no launch checks requires nothing', () => {
    expect(
      bundleRequiredMcp(id, {
        base: { profile: { mcp: ['career-map'] } },
        agent: { extends: [`${id}#base`], ...launch() },
      }),
    ).toEqual([{ id: 'career-map', bundles: [`${id}#agent`] }])
  })

  it('follows extends within the package the way the Host applies it: the last list written wins', () => {
    expect(
      bundleRequiredMcp(id, {
        base: { profile: { mcp: ['career-map'] } },
        // Inherits base's list.
        child: { extends: [`${id}#base`], ...launch() },
        // Writes its own list after base's, replacing it.
        replaced: { extends: [`${id}#base`], profile: { mcp: ['jobs'] }, ...launch() },
        // A parent from another package may replace the list: nothing it inherits is claimed.
        foreign: { extends: [`${id}#base`, '@other/pkg#x'], ...launch() },
      }),
    ).toEqual([
      { id: 'career-map', bundles: [`${id}#child`] },
      { id: 'jobs', bundles: [`${id}#replaced`] },
    ])
  })

  it("applies an operator's admin-layer list after the preset layer and before the agent bundle", () => {
    const bundles = {
      base: { profile: { mcp: ['career-map'] } },
      // The preset layer writes the list; the operator's admin layer writes after it and wins.
      hiring: { presets: { hire: { name: 'hire', bundles: [`${id}#base`] } }, ...launch('hire') },
      // The agent bundle writes its own list after the admin layer and keeps it.
      own: { profile: { mcp: ['jobs'] }, ...launch() },
    }
    expect(bundleRequiredMcp(id, bundles)).toEqual([
      { id: 'career-map', bundles: [`${id}#hiring`] },
      { id: 'jobs', bundles: [`${id}#own`] },
    ])
    expect(bundleRequiredMcp(id, bundles, false, [])).toEqual([{ id: 'jobs', bundles: [`${id}#own`] }])
    expect(bundleRequiredMcp(id, bundles, false, ['github'])).toEqual([
      { id: 'github', bundles: [`${id}#hiring`] },
      { id: 'jobs', bundles: [`${id}#own`] },
    ])
  })

  it("follows an agent's launch preset: its bundles and composition apply first, at the preset layer", () => {
    expect(
      bundleRequiredMcp(id, {
        base: { profile: { mcp: ['career-map'] } },
        // The launch preset's bundle writes the list; the agent bundle writes none after it.
        hiring: { presets: { hire: { name: 'hire', bundles: [`${id}#base`] } }, ...launch('hire') },
        // The preset's own composition writes at the preset layer too.
        screening: {
          presets: { screen: { name: 'screen', composition: { mcp: ['screening'] } } },
          ...launch('screen'),
        },
        // The agent bundle (session layer) writes after the preset layer and wins.
        own: {
          profile: { mcp: ['jobs'] },
          presets: { hire: { name: 'hire', bundles: [`${id}#base`] } },
          ...launch('hire'),
        },
        // A preset bundle, or a preset, from another package may write any list: nothing is claimed.
        foreign: {
          presets: { other: { name: 'other', bundles: ['@other/pkg#x'] } },
          ...launch('other'),
        },
        elsewhere: { extends: ['@other/pkg#y'], ...launch('theirs') },
      }),
    ).toEqual([
      { id: 'career-map', bundles: [`${id}#hiring`] },
      { id: 'screening', bundles: [`${id}#screening`] },
      { id: 'jobs', bundles: [`${id}#own`] },
    ])
  })

  it('merges a preset redefined along the bundle chain, as the Host does', () => {
    expect(
      bundleRequiredMcp(id, {
        base: { presets: { work: { name: 'work', composition: { mcp: ['jira'] } } } },
        // Redefines `work` without a composition: the merge keeps base's list.
        agent: {
          extends: [`${id}#base`],
          presets: { work: { name: 'work', description: 'refined' } },
          ...launch('work'),
        },
        // Redefining the list replaces it, as an array does in the merge.
        replaced: {
          extends: [`${id}#base`],
          presets: { work: { name: 'work', composition: { mcp: ['linear'] } } },
          ...launch('work'),
        },
      }),
    ).toEqual([
      { id: 'jira', bundles: [`${id}#agent`] },
      { id: 'linear', bundles: [`${id}#replaced`] },
    ])
  })

  it("follows the launch preset's extends chain, root first", () => {
    expect(
      bundleRequiredMcp(id, {
        tools: { profile: { mcp: ['career-map'] } },
        agent: {
          presets: {
            root: { name: 'root', extends: 'standard', bundles: [`${id}#tools`] },
            middle: { name: 'middle', extends: 'root', composition: { mcp: ['jobs'] } },
            leaf: { name: 'leaf', extends: 'middle' },
          },
          ...launch('leaf'),
        },
        rootOnly: {
          presets: {
            root: { name: 'root', bundles: [`${id}#tools`] },
            leaf: { name: 'leaf', extends: 'root' },
          },
          ...launch('leaf'),
        },
      }),
    ).toEqual([
      // root's bundle writes career-map, then middle's composition writes jobs after it.
      { id: 'jobs', bundles: [`${id}#agent`] },
      { id: 'career-map', bundles: [`${id}#rootOnly`] },
    ])
  })

  it("does not list the package's own id, nor anything when the package supplies MCP resources", () => {
    const bundles = { workflow: { profile: { mcp: ['career-tools', 'career-map'] }, ...launch() } }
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
      bundles: { workflow: { profile: { mcp: ['career-map'] }, ...launch() } },
    })
    expect(presentation.requiredMcp).toEqual([{ id: 'career-map', bundles: [`${id}#workflow`] }])
    expect(validatePackageAdminData('PackagePresentation', presentation).ok).toBe(true)
    const none = presentPluginRows([], { packageId: '@fixture/plain', bundles: { a: { profile: {} } } })
    expect(none).not.toHaveProperty('requiredMcp')
  })
})
