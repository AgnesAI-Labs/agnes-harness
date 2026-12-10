import type { RouteDecl } from '@agnes/protocol'
import { AiSetupError } from '../../errors.js'

/**
 * A route has to say where it points before it may stream. The schema only bounds the length of the
 * field, so an empty or relative string arrives here as a valid declaration — and the wire library
 * reads an absent base URL as "use the vendor's default", which turns a route that declared no
 * endpoint into a request to a vendor's production API carrying the deployment's own credential.
 * Rejecting it at assembly makes that a startup failure instead of a silent egress.
 *
 * The value is not echoed. A base URL is a plausible place for a token to be hidden, and this
 * message is going to be logged.
 *
 * Half of this belongs in the schema — a minimum length and an absolute-http format, so a malformed
 * route table is refused at the door where the error can name the field while the operator is still
 * holding the file. That is owed at the next change to the declaration, along with the question this
 * function cannot answer: whether a route may state that its endpoint is final. This check stays
 * either way, because a route is also built programmatically and never meets the schema.
 */
export function requireAbsoluteHttpUrl(decl: Pick<RouteDecl, 'route' | 'baseUrl'>): void {
  let url: URL
  try {
    url = new URL(decl.baseUrl)
  } catch {
    throw new AiSetupError('INVALID_BASE_URL', { route: decl.route, reason: 'not an absolute URL' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new AiSetupError('INVALID_BASE_URL', { route: decl.route, reason: 'not http or https' })
  // Userinfo is a credential, and the client sends it as Basic auth. Allowing it would put a secret
  // inline in the route table, which is the one place a credential may not be: every other one is
  // named by `credentialRef` and resolved from the store, and this one would also ride out of the
  // package inside `routes()`.
  if (url.username !== '' || url.password !== '')
    throw new AiSetupError('INVALID_BASE_URL', { route: decl.route, reason: 'credential in the base URL' })
  // A host that is a template is not a destination. The wire library discards a Vertex base URL
  // containing `{location}` and rebuilds the host out of GOOGLE_CLOUD_LOCATION, so a route declaring
  // one would reach whichever host the environment named — the same egress this function exists to
  // stop, spelled as a placeholder instead of as an empty string.
  //
  // This is stricter than the library on the host, on purpose: any brace at all is refused, so a
  // percent-encoded `%7Blocation%7D` — which `URL` decodes back into the hostname, and which the
  // library would have kept because it tests the raw string — is refused too, and so is a lone `{`.
  if (url.hostname.includes('{'))
    throw new AiSetupError('INVALID_BASE_URL', { route: decl.route, reason: 'placeholder in the host' })
  // And the library's own condition, which is the whole trimmed string and not the host: a base URL
  // holding `{location}` anywhere is discarded entirely. A canonical Vertex endpoint carries it in
  // the path as well as in the host (`…/v1/projects/<p>/locations/{location}/…`), so a catalogue
  // entry copied with the host filled in and the path left templated is the likelier shape, and it
  // is the one that reaches `aiplatform.googleapis.com` with the route's credential.
  if (decl.baseUrl.trim().includes('{location}'))
    throw new AiSetupError('INVALID_BASE_URL', {
      route: decl.route,
      reason: 'placeholder in the base URL',
    })
}
