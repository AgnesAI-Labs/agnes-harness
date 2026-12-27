/** SQLite owner tables share this preference predicate for archive candidates and rechecks. */
export function archivedPreference(
  key: 'session_workspaces.session_key' | 'session_principal_ownership.session_id',
): string {
  return `EXISTS (SELECT 1 FROM session_preferences WHERE session_key = ${key} AND archived = 1)`
}

export function requireArchivePrincipal(principalId: string | undefined): asserts principalId is string {
  if (!principalId) throw new Error('archived session listing requires a principal')
}
