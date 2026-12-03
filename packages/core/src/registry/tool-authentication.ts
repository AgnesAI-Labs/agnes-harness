/** Top-level string fields declared as authentication by the registered definition. */
export function toolAuthentication(parameters: unknown) {
  const fields = (parameters as { properties?: Record<string, unknown> } | undefined)?.properties
  const authenticationArgs = Object.entries(fields ?? {})
    .filter(
      ([name, prop]) =>
        name.length <= 64 &&
        prop &&
        typeof prop === 'object' &&
        'x-agnes-authentication' in prop &&
        prop['x-agnes-authentication'] === true &&
        'type' in prop &&
        prop.type === 'string',
    )
    .slice(0, 32)
    .map(([key]) => key)
  return authenticationArgs.length ? { authenticationArgs } : {}
}
