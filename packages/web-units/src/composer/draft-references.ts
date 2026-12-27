import type { ComposerSkill } from '../skill-picker.js'
import type { ComposerDraftReferences } from './contracts.js'
import { type DraftMention, type MentionToken, mentionTokens } from './file-mentions.js'
import { parseSkillMentions } from './skill-mentions.js'

function referencedFiles(tokens: readonly MentionToken[]): ComposerDraftReferences['files'] {
  if (!tokens.length) return []
  const seen = new Set<string>()
  return tokens.flatMap(({ mention: { path, name, directory, label } }) => {
    if (seen.has(path)) return []
    seen.add(path)
    return [{ path, name, directory, ...(label !== name ? { label } : {}) }]
  })
}

export function parseDraftReferences(
  draft: string,
  files: readonly DraftMention[],
  skills: readonly ComposerSkill[],
) {
  const fileTokens = files.length && draft.includes('@') ? mentionTokens(draft, files) : []
  const matches =
    skills.length && draft.includes('$')
      ? parseSkillMentions(
          draft,
          skills.map((skill) => skill.name),
        )
      : undefined
  const references: ComposerDraftReferences = {
    files: referencedFiles(fileTokens),
    skills: matches ? skills.filter((skill) => matches.matchedNames.has(skill.name)) : [],
  }
  return { draft, files, skills, fileTokens, skillTokens: matches?.tokens ?? [], references }
}
