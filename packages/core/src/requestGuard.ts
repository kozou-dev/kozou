// Which `Host` and `Origin` headers an HTTP server of this project answers.
// One implementation shared by @kozou/mcp and @kozou/api, so a name that one of
// them accepts is never refused by the other for a reason nobody chose.
//
// Exported from `@kozou/core/net` (see net.ts).

/** The hostnames a server accepts in the `Host` (and, by default, `Origin`)
 *  header. `allowedOrigins`, when set, is an exact Origin allowlist that
 *  replaces the hostname-based Origin check. */
export type RebindingGuard = { hostnames: Set<string>; allowedOrigins?: Set<string> };

/** The part of a request the guard reads. Structural, so that the declarations
 *  of this package do not need the typings of `node:http`; an
 *  `IncomingMessage` fits, also under `exactOptionalPropertyTypes`. */
export type GuardedRequest = {
  headers: { host?: string | undefined; origin?: string | undefined };
};

const BIND_ALL_HOSTS = new Set(['0.0.0.0', '::', '']);
const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '::1'];

/** The hostname portion of a `Host` header value, lowercased (hostnames are
 *  case-insensitive) with the port and any IPv6 brackets removed:
 *  `127.0.0.1:3334` -> `127.0.0.1`, `[::1]:3334` -> `::1`, `LOCALHOST` ->
 *  `localhost`. Configured values go through it too, and those spell an IPv6
 *  address without brackets: more than one colon is an address, not a name and
 *  a port. '' when no hostname can be read. */
function hostnameOf(value: string): string {
  return withoutFinalDot(withoutPort(value.toLowerCase()));
}

function withoutPort(value: string): string {
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? '' : canonicalIpv6(value.slice(1, end));
  }
  const colon = value.indexOf(':');
  if (colon !== value.lastIndexOf(':')) return canonicalIpv6(value);
  return colon === -1 ? value : value.slice(0, colon);
}

/** A single trailing dot names the same host (the absolute form of the FQDN),
 *  so it is stripped on both sides of the comparison: an `advertisedUrl` of
 *  `https://mcp.example.com./mcp` must still match `Host: mcp.example.com`. */
function withoutFinalDot(name: string): string {
  return name.length > 1 && name.endsWith('.') ? name.slice(0, -1) : name;
}

/** One spelling per IPv6 address (`fd00:0:0::5` -> `fd00::5`), so an address
 *  written one way in the configuration matches a client that writes it
 *  another way. A zone (`%en0`) belongs to the interface, not to the address a
 *  client asks for. '' when it is not an address. */
function canonicalIpv6(address: string): string {
  try {
    return new URL(`http://[${address.split('%', 1)[0]}]/`).hostname.slice(1, -1);
  } catch {
    return '';
  }
}

/** The hostname of a configured value: a bind host or an `allowedHosts` entry.
 *  A name outside ASCII comes out in the `xn--` form, because that is what a
 *  browser sends for it. Only configured values are converted. The `Host` of a
 *  request is compared as it arrives, since no browser sends one outside ASCII.
 *  '' when no hostname can be read. */
function configuredHostname(value: string): string {
  if (/^\p{ASCII}*$/u.test(value)) return hostnameOf(value);
  // As it was written: the conversion has a lowercasing of its own, which
  // differs from `toLowerCase` for some letters.
  const name = withoutPort(value);
  // The conversion goes through a URL, where these would end the name early.
  if (/[#?\\]/.test(name)) return '';
  try {
    return withoutFinalDot(new URL(`http://${name}/`).hostname);
  } catch {
    return '';
  }
}

/** Build the DNS-rebinding guard for a server bound to `host`. A server that
 *  answers requests without a token has nothing else to tell a web page in the
 *  operator's browser from a client the operator runs: without a Host/Origin
 *  check, such a page could rebind a name it controls to the loopback address
 *  and drive the server. The browser sets `Host` (and `Origin`) honestly from
 *  the page URL and cannot be made to forge them, so refusing a request whose
 *  hostname is not allowed defeats the rebinding vector.
 *
 *  This is *only* a browser-rebinding defence — it is not network access
 *  control. A non-browser client (curl, a LAN process) can send any `Host`, so
 *  reachability of a no-auth server must be constrained by the network (bind /
 *  publish on loopback), not by this header check.
 *
 *  Matching is on the *hostname* (port-agnostic): a rebinding request carries
 *  the hostname of the page while the port is just whatever the server listens
 *  on, and a port-pinned check would break behind Docker port mapping. Loopback
 *  names are always accepted; a specific bound host and any `allowedHosts` are
 *  added. */
export function buildRebindingGuard(
  host: string,
  opts: { allowedHosts?: readonly string[]; allowedOrigins?: readonly string[] } = {},
): RebindingGuard {
  const hostnames = new Set<string>(LOOPBACK_HOSTNAMES);
  // Added whether or not it is loopback: a client of a `127.0.0.2` bind sends
  // `Host: 127.0.0.2`, which none of the fixed names spells. A bind-all address
  // cannot be enumerated and adds nothing.
  const bound = configuredHostname(host);
  if (!BIND_ALL_HOSTS.has(bound)) hostnames.add(bound);
  for (const h of opts.allowedHosts ?? []) hostnames.add(configuredHostname(h));
  const allowedOrigins =
    opts.allowedOrigins && opts.allowedOrigins.length > 0 ? new Set(opts.allowedOrigins) : undefined;
  return { hostnames, allowedOrigins };
}

/** Why an `allowedHosts` entry cannot name a host, or undefined when it can.
 *  Exported so the CLI validates against this same predicate rather than a
 *  second copy of it: the CLI can then report the offending key and the env var
 *  it came from, while the server packages still refuse an embedder's bad
 *  input.
 *
 *  Other keys take a full URL, so a URL or a path lands here by habit — and
 *  would otherwise be accepted, contribute a garbage hostname, and leave every
 *  request refused with nothing said. An entry whose hostname comes out empty
 *  is worse than useless: it would admit a request that carries an empty `Host`
 *  header. */
export function unusableAllowedHostReason(entry: string): string | undefined {
  if (entry.includes('/') || entry.includes('@')) {
    return 'it is a URL or carries a path — this takes a bare hostname, optionally with a port';
  }
  return configuredHostname(entry) === '' ? 'no hostname can be read from it' : undefined;
}

/** Throw on the first `allowedHosts` entry that cannot name a host. An entry is
 *  named by its index, not quoted (issue #303): a URL lands here by habit, and
 *  its userinfo would otherwise be repeated into the startup log. */
export function assertUsableAllowedHosts(entries: readonly string[], prefix: string): void {
  for (const [index, entry] of entries.entries()) {
    const why = unusableAllowedHostReason(entry);
    if (why !== undefined) {
      throw new Error(`${prefix} allowedHosts[${index}] is not usable: ${why}.`);
    }
  }
}

/** Returns a rejection reason when the request's Host/Origin is not allowed by
 *  the guard, or null when the request may proceed. The Host header must be
 *  present and its hostname allowed. A *present* Origin must be allowed too
 *  (exact match when `allowedOrigins` is set, else its hostname must be
 *  allowed); a missing Origin — the usual non-browser client — is fine. */
export function validateRebindingHeaders(req: GuardedRequest, guard: RebindingGuard): string | null {
  // Defense in depth: an empty hostname is refused whatever the guard set
  // holds. `Host:` with no value names nothing, so admitting it could only come
  // from a bad entry in the set — which `assertUsableAllowedHosts` refuses at
  // startup, leaving this reachable only if guard construction regresses.
  const allows = (hostname: string): boolean => hostname !== '' && guard.hostnames.has(hostname);

  const { host, origin } = req.headers;
  if (host === undefined || !allows(hostnameOf(host))) {
    return 'Host header is not allowed for this server.';
  }
  if (origin !== undefined) {
    const accepted =
      guard.allowedOrigins === undefined
        ? allows(originHostname(origin))
        : guard.allowedOrigins.has(origin);
    if (!accepted) return 'Origin is not allowed for this server.';
  }
  return null;
}

/** The hostname of an `Origin` value, spelled the way the guard holds names, or
 *  '' when it has none (`null`, which a sandboxed page sends). */
function originHostname(origin: string): string {
  try {
    return hostnameOf(new URL(origin).hostname);
  } catch {
    return '';
  }
}
