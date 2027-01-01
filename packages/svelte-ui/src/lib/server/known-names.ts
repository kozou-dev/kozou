// Which names the Admin UI answers to, by the rule the MCP and REST servers use
// (@kozou/core/net).
//
// The Admin UI has no login. It reads the schema and the rows itself, with its
// own token when the REST backend asks for one, and returns them to whoever
// loads the page. SvelteKit compares the origin of a form post, not the name a
// page is asked for under, and the URL a route sees does not show that name:
// the node adapter builds it from ORIGIN.

import {
  assertUsableAllowedHosts,
  buildRebindingGuard,
  validateRebindingHeaders,
  type RebindingGuard,
} from '@kozou/core/net';

/** The loopback names, the host the server is bound to, the hostname of ORIGIN
 *  (the address the operator says the UI is opened at) and `allowedHosts`.
 *  `host` is the HOST variable: the node adapter binds every interface when it
 *  is unset, which adds no name. Throws on an entry that names no host. */
export function buildAdminUiGuard(settings: {
  host: string | undefined;
  origin: string | undefined;
  allowedHosts: readonly string[];
}): RebindingGuard {
  assertUsableAllowedHosts(
    settings.allowedHosts,
    '[@kozou/svelte-ui] KOZOU_UI_ALLOWED_HOSTS:',
  );
  // Trimmed as the adapter trims it. An ORIGIN that is not a URL is the
  // adapter's to refuse at startup.
  const own = URL.parse(settings.origin?.trim() ?? '')?.hostname;
  return buildRebindingGuard(settings.host ?? '0.0.0.0', {
    allowedHosts: own ? [own, ...settings.allowedHosts] : settings.allowedHosts,
  });
}

/** The 403 for a request to a name the server does not know, or undefined when
 *  the request may proceed. A person may be reading it in a browser, so it says
 *  what to set. */
export function refuseUnknownName(request: Request, guard: RebindingGuard): Response | undefined {
  const rejection = validateRebindingHeaders(
    {
      headers: {
        host: request.headers.get('host') ?? undefined,
        origin: request.headers.get('origin') ?? undefined,
      },
    },
    guard,
  );
  if (rejection === null) return undefined;
  return new Response(
    `${rejection}\n\n` +
      'If this is the address you open the Admin UI at, set ORIGIN to its URL (KOZOU_ORIGIN in ' +
      'the Compose stacks). For any further name, add it to server.ui.allowedHosts or ' +
      'KOZOU_UI_ALLOWED_HOSTS.\n',
    { status: 403 },
  );
}
