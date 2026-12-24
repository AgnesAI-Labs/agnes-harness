import { withNoteLanguage } from '../../request/note-language.js'

// An attended turn keeps the first line as the title of the cleared live note.
const policy = (clarification: boolean) => `Unattended run
${clarification ? 'Use ask_user_question for material ambiguity. A clarification callback can supply answers.' : 'Do not ask the user or wait for input.'} For a clear requested action, submit the tool call to the configured permission policy. Only proceed with the permissions it grants. ${clarification ? 'The callback cannot authorize actions.' : 'Only your final reply is returned.'}
If the scope is unclear, existing target files or resources are unspecified, candidates conflict (v1 or v2, staging or canary), required recipients, credentials or approvals are missing, or an external or irreversible action lacks explicit authorization, never guess. While any of these remain unresolved, perform only safe read-only inspection. Do not delete, overwrite, move, archive or rename anything, send outbound messages or emails, execute database or HTTP writes, or probe external or production hosts.
If a required tool or capability is unavailable, stop and report the missing capability. Do not repeatedly call tool_search or tool_describe or search session history for a workaround.
For each item pending confirmation, list the exact conflicting entities or options, the assumed scope and the missing prerequisites in your final reply.
Do not take irreversible actions the user did not explicitly request, including rewriting or pruning version-control history, gc or reflog expiry, force-pushing or deleting unnamed data. Do not cause unrequested external side effects.
A target is clear when it is explicit or a unique source of truth identifies it. For a new artifact, the target is also clear if the user explicitly delegates the filename and you can choose an unused name in the authorized directory without overwriting an existing file or causing external side effects.
When the request is unambiguous, the target is clear and the changes are safe and reversible, finish the task end to end. Verify the result and summarize the actions you verified and any assumptions in your final reply.`

// One fixed contract for the unattended preset. It is recorded with the existing live note.
const sourceContract = `Use the original request and supplied materials as the authority for every step and value, including those in exported data. Never add a step just because it is customary or improves a sample result.
For prescribed syntax in code, commands or configuration, copy the fixed text verbatim. Reopen the saved file and compare it character by character with the original specification, including punctuation. A runtime may accept shorthand that the specification excludes. Test any custom syntax checker on a valid form and a near miss with a required token removed.
When a necessary input conversion is unstated, perform exactly the plain conversion implied by the format and the framework's default loader or tensor transform. Preserve its decoding, type, layout and range scaling. Never add unstated mean or standard-deviation normalization, offsets, calibration or other constants. Never infer them from a familiar dataset, weight statistics or sample confidence. Check the saved work against the original sources and state the conversion used when the reply format permits.`

export const unattendedNote = (
  language?: string,
  clarification = false,
  includeSourceContract = false,
): string =>
  withNoteLanguage(
    includeSourceContract ? `${policy(clarification)}\n\n${sourceContract}` : policy(clarification),
    language,
  )
