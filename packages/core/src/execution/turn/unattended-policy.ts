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

const autonomous = (outcomeReply: boolean) => `Unattended run
Do not ask or wait. Complete and verify clear tasks within granted permissions.${outcomeReply ? ' When the result is in files or system state, keep the final reply to a few concise sentences: the outcome, any blockers, and any assumptions that affect the result—do not recount steps or passed checks.' : ' Then report verified results and blockers in the final reply.'} Match any explicitly spelled filename, path, flag value, field name, command, or syntax literally—an equivalent form is not a match. When a needed input conversion is unspecified, use only the plain format/default-loader conversion and never add remembered dataset or library constants (rescaling can raise sample confidence without being part of the pipeline—what is written wins over what is likely). Stay read-only for ambiguous scope, targets or missing approvals, and require explicit authorization for irreversible actions or external effects.`

export const unattendedNote = (
  language?: string,
  clarification = false,
  dv = false,
  outcomeReply = false,
): string =>
  withNoteLanguage(dv && !clarification ? autonomous(outcomeReply) : policy(clarification), language)
