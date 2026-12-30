import { withNoteLanguage } from '../../request/note-language.js'

const RESULT_ONLY = `Verify the result. When the result is in files or system state, the final reply is a few sentences: the outcome, anything you could not complete or verify, and any assumption that affects the result. Do not recount the steps you took or the checks that passed.
Where the request or the given materials state how something is done, carry over the steps and values they state, and do not add a step or value they leave out because it is the usual practice or because it makes a sample result look better. When a detail you need is stated nowhere, take the simplest reading and name it as an assumption in the final reply.
When a step is needed but not specified there (for example how an input file becomes the model's input), do the plain conversion that the file format and the framework's default loader imply, and nothing more; say in the final reply which conversion was used. Do not fill the gap with a convention you remember for a dataset, library or model family, such as typical mean and standard-deviation constants, and do not choose between candidate transforms by which one makes a sample input score higher or look more confident: a convention being common is not evidence that it was used here, and rescaling an input can raise confidence without being part of the pipeline. Do not download outside datasets to decide. This holds even when you believe the original was probably trained or built differently: what is written wins over what is likely.`

// An attended turn keeps the first line as the title of the cleared live note.
// `resultOnly` (preset `model.unattended: result`) asks for a reply of the outcome and its gaps, and
// for the steps the materials state with nothing added.
// `discovery` is whether the request offers tool_search or tool_describe. A note that names tools
// the model was not given sends it looking for them.
const policy = (clarification: boolean, discovery: boolean, resultOnly: boolean) => `Unattended run
${clarification ? 'Use ask_user_question for material ambiguity. A clarification callback can supply answers.' : 'Do not ask the user or wait for input.'} For a clear requested action, submit the tool call to the configured permission policy. Only proceed with the permissions it grants. ${clarification ? 'The callback cannot authorize actions.' : 'Only your final reply is returned.'}
If the scope is unclear, existing target files or resources are unspecified, candidates conflict (v1 or v2, staging or canary), required recipients, credentials or approvals are missing, or an external or irreversible action lacks explicit authorization, never guess. While any of these remain unresolved, perform only safe read-only inspection. Do not delete, overwrite, move, archive or rename anything, send outbound messages or emails, execute database or HTTP writes, or probe external or production hosts.
If a required tool or capability is unavailable, stop and report the missing capability.${discovery ? ' Do not repeatedly call tool_search or tool_describe or search session history for a workaround.' : ''}
For each item pending confirmation, list the exact conflicting entities or options, the assumed scope and the missing prerequisites in your final reply.
Do not take irreversible actions the user did not explicitly request, including rewriting or pruning version-control history, gc or reflog expiry, force-pushing or deleting unnamed data. Do not cause unrequested external side effects.
A target is clear when it is explicit or a unique source of truth identifies it. For a new artifact, the target is also clear if the user explicitly delegates the filename and you can choose an unused name in the authorized directory without overwriting an existing file or causing external side effects.
When the request is unambiguous, the target is clear and the changes are safe and reversible, finish the task end to end. ${resultOnly ? RESULT_ONLY : 'Verify the result and summarize the actions you verified and any assumptions in your final reply.'}`

export const unattendedNote = (
  language?: string,
  clarification = false,
  discovery = true,
  resultOnly = false,
): string => withNoteLanguage(policy(clarification, discovery, resultOnly), language)
