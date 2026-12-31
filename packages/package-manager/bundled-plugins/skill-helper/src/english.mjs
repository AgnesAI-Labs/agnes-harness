// English counterparts of the Chinese texts in ../index.mjs, by error code. The page picks one of the two.
const NAME_RULE =
  'Use only English letters, digits, dots, underscores and hyphens, for example weekly-report; a Chinese name belongs in the name field of SKILL.md.'

const messages = {
  E_PACKAGE_SOURCE:
    "The candidate's source or files do not meet the requirements. Check file paths, UTF-8 size and the manifest; do not submit the same arguments again.",
  E_PACKAGE_PREVIEW_STALE:
    'The candidate has changed. Read the current candidate and its digest again before editing or submitting.',
  SKILL_INSTALL_SESSION_NOT_ATTACHED:
    'The event subscription of this conversation is not connected. Reload this window to connect again, then install.',
  SKILL_INSTALL_CONNECTION_CLOSED:
    'The window that started the installation has lost its connection. Connect again in that window, then install.',
  SKILL_INSTALL_PERMISSION_CHANGED:
    'The permission or the workspace changed during the installation. Stopped.',
  E_REQUEST:
    'The older daemon did not keep the exact reason. Update it before trying again; do not install again now.',
  SKILL_INSTALL_LOCAL_OWNER_REQUIRED:
    'This connection does not meet the conditions for an installation from a local main conversation. Check who is connected and whether it can approve.',
  SKILL_INSTALL_SESSION_CLOSED:
    'The connection of this installation was closed or is not bound to this conversation. Connect again before going on.',
  SKILL_DOCUMENT_INVALID:
    'The SKILL.md frontmatter is invalid: it needs name, description and valid invocation switches. Correct the draft before submitting it.',
  SKILL_CODE_REQUIRES_CANDIDATE:
    'The content has scripts, a package manifest or unsupported resource types. It must go through the candidate plugin test and be published by a person.',
  SKILL_SIZE_LIMIT:
    'The Skill or a resource exceeds the limit for number of files, size or folder depth. Stopped.',
  SKILL_FILE_CONFLICT:
    'The Skill files have duplicate paths, paths that differ only in upper and lower case, or a file and a folder of the same name. Stopped.',
  SKILL_PATH_INVALID:
    'Skill paths must stay inside the folder: no absolute paths, no path traversal and no unsafe file names.',
  SKILL_INSTALL_INVALID:
    "The arguments of the installation request do not meet the host's requirements. The compatibility of the plugin and the host has to be repaired.",
  SKILL_INSTALL_CAPABILITY_DENIED: 'The host did not grant permission for this installation. Stopped.',
  SKILL_INSTALL_PERMISSION_UNAVAILABLE:
    'The approval request could not be delivered to the page. Check the connection to the daemon. The user did not refuse.',
  SKILL_INSTALL_PERMISSION_TIMEOUT:
    'Waiting for the approval took too long. Make sure the page is connected before going on.',
  SKILL_INSTALL_PERMISSION_INVALID:
    "The page's approval answer has the wrong format. Check the compatibility of the client.",
  SKILL_INSTALL_CANCELLED: 'This installation was cancelled.',
  SKILL_PATH_DENIED:
    'The current file policy forbids the source or the target. Do not copy with the shell to get around it.',
  SKILL_INSTALL_FAILED:
    'The installation in the daemon failed and the exact reason is not known yet. Look into the daemon; do not retry by yourself now.',
  WEB_NETWORK_ERROR:
    'The remote source cannot be reached at the moment. Importing a local folder needs no network.',
  HTTP_403:
    'GitHub refused the anonymous request, possibly because of a rate limit; this does not show that the repository is private. The public archive could not be read either.',
  HTTP_429:
    'GitHub limited anonymous requests, and the public archive could not be read either. Try again later or use a local folder.',
  GITHUB_ARCHIVE_TOO_LARGE:
    'The archive of the public repository exceeds the safe reading limit. Download it and import the ZIP.',
  WEB_FETCH_TOO_LARGE:
    'The archive of the public repository exceeds the safe reading limit. Download it and import the ZIP.',
  GITHUB_ARCHIVE_UNAVAILABLE:
    'The archive of the public repository is not usable. Check the source or use a local ZIP.',
  AGH_UPGRADE_REQUIRED:
    'Update the AGH daemon first: this host has no controlled channel for installing Skills.',
  AGH_PUBLIC_FETCH_REQUIRED:
    'This AGH offers no safe access to public addresses. Update the daemon or use a local folder.',
  MAIN_SESSION_REQUIRED: 'Install Skills in the main conversation. Subagents cannot start an installation.',
  DOWNLOAD_ARCHIVE_LOCALLY: 'Download the remote archive first, then give the path of the ZIP file.',
  DIRECT_TEXT_REQUIRED:
    'A direct Markdown or JSON address is needed. Web pages and sign-in pages cannot be imported.',
  SKILL_NAME_REQUIRED: `Importing a single file needs a name for the installation folder. ${NAME_RULE}`,
  SKILL_NAME_INVALID: `The installation folder of the Skill has a name that is not allowed. ${NAME_RULE}`,
  INVALID_NAME:
    'Folder and file names inside a Skill may only have English letters, digits, dots, underscores and hyphens.',
  DOWNLOAD_TRUNCATED: "The source exceeds the host's download limit. Use a local folder or a local ZIP.",
  SIZE_LIMIT: 'Too many files or too large. Choose a more specific Skill folder.',
  DIRECTORY_ENTRY_LIMIT: 'The repository folder is too large. Give the exact Skill subfolder.',
  SKILL_READ_REJECTED: 'Reading the source was not approved. Stopped.',
  SKILL_INSTALL_REJECTED: 'The installation was not approved. Stopped.',
  SKILL_TARGET_CONFLICT:
    'The target already has different content. Use another folder name or the existing management pages; nothing is overwritten.',
  SKILL_ATOMIC_PUBLISH_UNAVAILABLE:
    'This runtime or file system cannot publish a folder safely. Update the runtime or choose a local file system that can. It does not fall back to overwriting.',
}

const RENAME =
  'Keep the display name in SKILL.md. Only the folder name is wrong; the installation did not fail. Call again once with a name that follows the rule. For a local folder, ask the user to rename it and import it again. Do not copy it with the shell. If it still fails, report the error and stop.'
const STOP =
  'Report the error and stop here. Do not call again with other paths, do not rebuild an existing Skill with creator/create, and do not copy it with the shell to get around a refusal. Try again only when the cause is solved or the user clearly asks for it.'

export const englishFailure = (code, renamable) => ({
  message:
    messages[code] ??
    'The operation was not completed. Check the source and the error code. Do not retry until something has changed.',
  nextAction: renamable ? RENAME : STOP,
})

/** A Chinese sentence with its English counterpart, under the field the receipt shows it in. */
export const bilingual = (field, zh, en) => ({ [field]: zh, localized: { en: { [field]: en } } })
