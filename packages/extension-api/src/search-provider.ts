/** Deployment-owned web search; tools never choose a vendor or receive its credentials. */
export interface SearchProvider {
  /**
   * Whether a search can be attempted now (a backend is selected and has what it needs). When it
   * answers false, `web_search` is not offered to the model. Omitted means always ready.
   */
  ready?(): boolean
  search(
    queries: readonly string[],
    options: { signal: AbortSignal; timeoutMs: number },
  ): Promise<SearchResult[]>
}

export interface SearchResult {
  /** Optional backend identity for this result, supplied by the host, never inferred from content. */
  provider?: string
  query: string
  title: string
  url: string
  snippet: string
}
