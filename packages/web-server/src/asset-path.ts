const reservedAsset = /^\/(?:plugins|skins)(?:\/|$)/u

/** Request targets are paths on the listener. Never resolve a new authority from the input. */
export function originForm(url: string | undefined): url is `/${string}` {
  return !!url && url.startsWith('/') && !url.startsWith('//') && !url.split('?', 1)[0]?.includes('\\')
}

export function noncanonicalAssetPath(raw: string, normalized: string): boolean {
  return raw !== normalized && (reservedAsset.test(raw) || reservedAsset.test(normalized))
}
