/** Skill import diagnostics kept beside the plugins page catalog so that catalog stays within its line budget. */
export const skillImportDiagnostics = {
  en: {
    'skill.import.unsupportedFile': 'This file format is unsupported: {file}.',
    'skill.import.invalidDocument': 'The Skill document is invalid: {file}.',
    'skill.import.descriptionLength':
      'The {field} in {file} has {actual} characters. Shorten it to {limit} or fewer.',
    'skill.import.sizeLimit': '{file} is {actual} bytes. The limit is {limit} bytes.',
    'skill.import.sizeLimitTotal': 'The source is {actual} bytes. The limit is {limit} bytes.',
    'skill.import.unsupportedField': '{file} declares an unsupported field: {field}.',
    'skill.import.reason.SKILL_DOCUMENT_INVALID':
      'The Skill document is invalid. name (up to 128 characters) and description (up to 2048 characters) are required.',
    'skill.import.reason.SKILL_DESCRIPTION_TOO_LONG': 'Shorten the description in SKILL.md and try again.',
  },
  'zh-CN': {
    'skill.import.unsupportedFile': '不支持该文件格式：{file}。',
    'skill.import.invalidDocument': '技能文档无效：{file}。',
    'skill.import.descriptionLength': '{file} 中的 {field} 有 {actual} 个字符，请缩短到 {limit} 个以内。',
    'skill.import.sizeLimit': '{file} 为 {actual} 字节，上限是 {limit} 字节。',
    'skill.import.sizeLimitTotal': '来源为 {actual} 字节，上限是 {limit} 字节。',
    'skill.import.unsupportedField': '{file} 声明了不支持的字段：{field}。',
    'skill.import.reason.SKILL_DOCUMENT_INVALID':
      '技能文档无效。必须填写 name（最多 128 个字符）和 description（最多 2048 个字符）。',
    'skill.import.reason.SKILL_DESCRIPTION_TOO_LONG': '请缩短 SKILL.md 中的 description 后重试。',
  },
}
