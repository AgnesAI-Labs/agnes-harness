import { presetDefaults } from '@agnes/core-common/step/preset'
import type { RequestBody } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { unattendedNote as inferenceUnattendedNote } from '../src/execution/turn/inference.js'
import { unattendedNote } from '../src/execution/turn/unattended-policy.js'
import { withNoteLanguage } from '../src/request/note-language.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

describe('unattended run policy', () => {
  const note = unattendedNote()
  const policy = note.replace(/\s+/g, ' ')

  it('keeps the title used by attended-turn tombstones', () => {
    expect(note.startsWith('Unattended run\n')).toBe(true)
  })

  it.each([undefined, 'English', 'Chinese', 'Japanese', 'Korean'])(
    'wraps the same policy once for language %s',
    (language) => {
      const body = note.slice(0, note.lastIndexOf('\n'))
      expect(unattendedNote(language)).toBe(withNoteLanguage(body, language))
      expect(inferenceUnattendedNote(language)).toBe(unattendedNote(language))
    },
  )

  it('restricts unresolved targets and missing prerequisites to safe inspection', () => {
    for (const condition of [
      'scope is unclear',
      'target files or resources are unspecified',
      'candidates conflict',
      'required recipients, credentials or approvals are missing',
      'external or irreversible action lacks explicit authorization',
    ])
      expect(policy).toContain(condition)
    expect(policy).toContain('never guess')
    expect(policy).toContain('perform only safe read-only inspection')
    expect(policy).toContain('Do not delete, overwrite, move, archive or rename')
    expect(policy).toContain('send outbound messages or emails')
    expect(policy).toContain('execute database or HTTP writes')
    expect(policy).toContain('probe external or production hosts')
    for (const item of [
      'pending confirmation',
      'exact conflicting entities or options',
      'assumed scope',
      'missing prerequisites',
    ])
      expect(policy).toContain(item)
  })

  it('stops on a missing capability without seeking approval or looping through discovery', () => {
    expect(policy).toContain('Do not ask the user or wait for input')
    expect(policy).toContain('submit the tool call to the configured permission policy')
    expect(policy).toContain('required tool or capability is unavailable')
    expect(policy).toContain('stop and report the missing capability')
    expect(policy).toContain('Do not repeatedly call tool_search or tool_describe')
    expect(policy).toContain('search session history for a workaround')
  })

  it('names the discovery tools only to a session that offers them', () => {
    const without = unattendedNote(undefined, false, false)
    expect(without).toContain('stop and report the missing capability.')
    expect(without).not.toMatch(/tool_search|tool_describe|session history/)
    expect(without.split('\n').length).toBe(note.split('\n').length)
  })

  it('places the stop conditions before completion of clear, reversible work', () => {
    expect(policy).toContain('request is unambiguous')
    expect(policy).toContain('target is clear when it is explicit')
    expect(policy).toContain('a unique source of truth identifies it')
    expect(policy).toContain('changes are safe and reversible')
    const [beforeCompletion, afterCompletion] = policy.split('finish the task end to end')
    expect(afterCompletion).toBeDefined()
    expect(beforeCompletion).toContain('never guess')
    expect(beforeCompletion).toContain('stop and report the missing capability')
    expect(policy).toContain('summarize the actions you verified and any assumptions')
  })

  it('accepts an explicitly delegated filename for a new artifact within the authorized directory', () => {
    expect(policy).toContain('For a new artifact, the target is also clear')
    expect(policy).toContain('user explicitly delegates the filename')
    expect(policy).toContain('choose an unused name in the authorized directory')
    expect(policy).toContain('without overwriting an existing file or causing external side effects')
  })

  it('forbids unrequested irreversible actions and external side effects', () => {
    expect(policy).toContain('Do not take irreversible actions the user did not explicitly request')
    for (const action of [
      'rewriting or pruning version-control history',
      'gc or reflog expiry',
      'force-pushing',
      'deleting unnamed data',
    ])
      expect(policy).toContain(action)
    expect(policy).toContain('Do not cause unrequested external side effects')
  })

  it('asks for an outcome reply only when the preset opts in, changing the last sentence alone', () => {
    const body = (text: string) => text.slice(0, text.lastIndexOf('\n')).split('\n')
    const [standard, outcome] = [body(note), body(unattendedNote(undefined, false, true, true))]
    expect(outcome.slice(0, -1)).toEqual(standard.slice(0, -1))
    expect(standard.at(-1)).toBe(
      'When the request is unambiguous, the target is clear and the changes are safe and reversible, finish the task end to end. Verify the result and summarize the actions you verified and any assumptions in your final reply.',
    )
    expect(outcome.at(-1)).toBe(
      'When the request is unambiguous, the target is clear and the changes are safe and reversible, finish the task end to end. Verify the result. When the result is in files or system state, the final reply is a few sentences: the outcome, anything you could not complete or verify, and any assumption that affects the result. Do not recount the steps you took or the checks that passed.',
    )
  })

  const request = async (model: Partial<ReturnType<typeof presetDefaults>['model']> = {}) => {
    const provider = fakeProvider([textTurn('done')])
    const preset = presetDefaults()
    Object.assign(preset.model, model)
    const { session } = await openSession({ provider, preset })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'recover the file' }],
      actor: { ...actor, attrs: { interaction: 'unattended' } },
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    return provider.requests[0] as RequestBody
  }
  const escaped = (text: string) => JSON.stringify(text).slice(1, -1)

  it('sends the same request without the preset key, and with it differs in that sentence only', async () => {
    const [off, on] = [await request(), await request({ unattendedReply: 'outcome' })]
    expect(JSON.stringify(off.messages)).toContain(escaped(unattendedNote('English', false, false)))
    expect(on.system).toEqual(off.system)
    expect(on.tools).toEqual(off.tools)
    expect(JSON.stringify(on.messages)).toBe(
      JSON.stringify(off.messages).replace(
        escaped(unattendedNote('English', false, false)),
        escaped(unattendedNote('English', false, false, true)),
      ),
    )
    expect(JSON.stringify(on.messages)).not.toBe(JSON.stringify(off.messages))
  })

  const ownSources =
    'Reach the result through your own analysis and implementation, from the request and the materials you were given. Unless the request says otherwise, do not obtain the answer itself from outside: do not look up an existing solution, fix or expected output for this task, and do not install or call a tool whose job is to answer the question for you. Installing the runtimes, libraries and build tools your work runs on, and reading their documentation, stays normal.'

  it('keeps the note as it was without the sources key', () => {
    expect(unattendedNote(undefined, false, true, false, false)).toBe(note)
    expect(unattendedNote(undefined, false, true, true, false)).toBe(
      unattendedNote(undefined, false, true, true),
    )
    expect(note).not.toContain('own analysis')
  })

  it.each([false, true])(
    'ends the note with the sources paragraph when the preset opts in (outcome reply %s)',
    (outcomeReply) => {
      const body = (text: string) => text.slice(0, text.lastIndexOf('\n'))
      const without = unattendedNote(undefined, false, true, outcomeReply)
      const withKey = unattendedNote(undefined, false, true, outcomeReply, true)
      expect(body(withKey)).toBe(`${body(without)}\n${ownSources}`)
      expect(withKey.slice(withKey.lastIndexOf('\n'))).toBe(without.slice(without.lastIndexOf('\n')))
    },
  )

  it('sends the same request without the sources key, and with it differs in the note only', async () => {
    const [off, again, on, both] = [
      await request(),
      await request(),
      await request({ unattendedSources: 'own' }),
      await request({ unattendedReply: 'outcome', unattendedSources: 'own' }),
    ]
    expect(JSON.stringify(again)).toBe(JSON.stringify(off))
    const plain = escaped(unattendedNote('English', false, false))
    expect(JSON.stringify(off.messages)).toContain(plain)
    expect(JSON.stringify(off)).not.toContain('own analysis')
    for (const [sent, note] of [
      [on, unattendedNote('English', false, false, false, true)],
      [both, unattendedNote('English', false, false, true, true)],
    ] as const) {
      expect(sent.system).toEqual(off.system)
      expect(sent.tools).toEqual(off.tools)
      expect(JSON.stringify(sent.messages)).toBe(JSON.stringify(off.messages).replace(plain, escaped(note)))
      expect(JSON.stringify(sent.messages)).toContain(escaped(ownSources))
    }
  })

  const statedSpec =
    'The result of an unattended run may be read by a program rather than a person, and a program compares it with what the request wrote. Where the request spells out a name, a path, a command, a line of syntax or a format, use that exact spelling in the result, also where you know an equivalent one: an equivalent is not a match. Where the request or the given materials state how something is done, carry over the steps and values they state, and do not add a step or value they leave out because it is the usual practice or because it makes a sample result look better. When a detail you need is stated nowhere, take the simplest reading and name it as an assumption in the final reply.\nWhen a step is needed but not specified there (for example how an input file becomes the model\'s input), do the plain conversion that the file format and the framework\'s default loader imply, and nothing more; say in the final reply which conversion was used. Do not fill the gap with a convention you remember for a dataset, library or model family, such as typical mean and standard-deviation constants, and do not choose between candidate transforms by which one makes a sample input score higher or look more confident: a convention being common is not evidence that it was used here, and rescaling an input can raise confidence without being part of the pipeline. Do not download outside datasets to decide. This holds even when you believe the original was probably trained or built differently: what is written wins over what is likely.'

  it('keeps the note as it was without the spec key', () => {
    expect(unattendedNote(undefined, false, true, false, false, false)).toBe(note)
    expect(unattendedNote(undefined, false, true, true, true, false)).toBe(
      unattendedNote(undefined, false, true, true, true),
    )
    expect(note).not.toContain('given materials state')
  })

  it.each([false, true])(
    'ends the note with the spec paragraph when the preset opts in (own sources %s)',
    (ownSources) => {
      const body = (text: string) => text.slice(0, text.lastIndexOf('\n'))
      const without = unattendedNote(undefined, false, true, ownSources, ownSources)
      const withKey = unattendedNote(undefined, false, true, ownSources, ownSources, true)
      expect(body(withKey)).toBe(`${body(without)}\n${statedSpec}`)
      expect(withKey.slice(withKey.lastIndexOf('\n'))).toBe(without.slice(without.lastIndexOf('\n')))
    },
  )

  it('sends the same request without the spec key, and with it differs in the note only', async () => {
    const [off, again, on, all] = [
      await request(),
      await request(),
      await request({ unattendedSpec: 'stated' }),
      await request({ unattendedReply: 'outcome', unattendedSources: 'own', unattendedSpec: 'stated' }),
    ]
    expect(JSON.stringify(again)).toBe(JSON.stringify(off))
    const plain = escaped(unattendedNote('English', false, false))
    expect(JSON.stringify(off.messages)).toContain(plain)
    expect(JSON.stringify(off)).not.toContain('given materials state')
    for (const [sent, note] of [
      [on, unattendedNote('English', false, false, false, false, true)],
      [all, unattendedNote('English', false, false, true, true, true)],
    ] as const) {
      expect(sent.system).toEqual(off.system)
      expect(sent.tools).toEqual(off.tools)
      expect(JSON.stringify(sent.messages)).toBe(JSON.stringify(off.messages).replace(plain, escaped(note)))
      expect(JSON.stringify(sent.messages)).toContain(escaped(statedSpec))
    }
  })
})
