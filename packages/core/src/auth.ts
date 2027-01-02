// JWT verification shared by Kozou's authenticated surfaces (the REST API
// today; other transports can reuse it the same way). Pure over
// (Authorization header, config): verifies the token, resolves the database
// role to assume, and returns the claims. The caller then opens a
// transaction, runs `SET LOCAL ROLE <role>`, and exposes the claims to
// PostgreSQL so the schema author's own row-level-security policies decide
// what each request can see — kozou authenticates and switches role; it
// never writes policies.
//
// Transport-neutral: failures are thrown as KozouAuthError with a `kind`
// ('unauthorized' | 'forbidden') and each transport maps the kind to its own
// error shape (the REST layer maps to its 401/403 JSON bodies). This module
// is exported as `@kozou/core/auth` — a separate entry point so that
// browser-side consumers of `@kozou/core` never load jose.
//
// No node:http and no pg here, so this unit-tests with a signed token alone.

import {
  importSPKI,
  importJWK,
  jwtVerify,
  createRemoteJWKSet,
  SignJWT,
  errors as joseErrors,
  type JWTPayload,
  type JWTVerifyOptions,
  type JWTVerifyGetKey,
} from 'jose';

export type AuthErrorKind = 'unauthorized' | 'forbidden';

/** Which check refused a request, for the server's own log — never for the
 *  caller. The token-level reasons are exactly what the generic "Invalid or
 *  expired token." hides from the client; returning one would tell a
 *  token-guesser which check it got past. So an 'unauthorized' reason must
 *  not change anything the client receives. A 'forbidden' reason may choose
 *  the wording of a 403, whose message already says what it is about.
 *
 *  'unauthorized':
 *  - `no_token` — no Authorization header (and no anonRole to fall back on)
 *  - `malformed_header` — a header that is not `Bearer <token>`
 *  - `malformed_token` — not a well-formed JWT
 *  - `algorithm_not_allowed` — signed with an algorithm outside `jwt.algorithms`
 *  - `unknown_key` — no JWKS key matches the token (usually: its `kid` is not
 *    published)
 *  - `ambiguous_key` — more than one JWKS key matches, so none is chosen (a
 *    token without `kid` against several keys, or a repeated `kid`): a fault
 *    in the key set, not in one token
 *  - `jwks_unavailable` — the JWKS answered with something unusable: a
 *    timeout, a non-200 response, a body that is not JSON, or a malformed key
 *    set. A JWKS that cannot be connected to at all (refused, DNS, TLS) is not
 *    a KozouAuthError: the fetch error propagates as thrown.
 *  - `bad_signature` — the signature does not verify against the key
 *  - `expired` — `exp` is in the past
 *  - `not_yet_valid` — `nbf` is in the future
 *  - `issuer_mismatch` / `issuer_missing` — `iss` not accepted / absent
 *  - `audience_mismatch` / `audience_missing` — `aud` not accepted / absent
 *  - `claims_invalid` — another registered claim is malformed (a time claim
 *    that is not a number)
 *  - `other_token_error` — any other verifier refusal (an unrecognised
 *    critical header parameter, say)
 *
 *  'forbidden':
 *  - `role_missing` — no role claim and no defaultRole
 *  - `role_unreadable` — a role claim that is not a non-empty string
 *  - `role_not_allowed` — a role outside `allowedRoles`
 *
 *  Stability: reasons may be added in a minor release; within a major, none
 *  is renamed, removed, or given a different meaning. Handle a value you do
 *  not recognise.
 *
 *  A token can fail several checks at once; the reason names the first one
 *  the verifier ran. With jose 6.2.3 that is the signature before any claim,
 *  then an absent `iss` or `aud` before a wrong one, then `nbf`, then `exp` —
 *  a description of current behaviour, not part of the contract above. */
export type AuthFailureReason =
  | 'no_token'
  | 'malformed_header'
  | 'malformed_token'
  | 'algorithm_not_allowed'
  | 'unknown_key'
  | 'ambiguous_key'
  | 'jwks_unavailable'
  | 'bad_signature'
  | 'expired'
  | 'not_yet_valid'
  | 'issuer_mismatch'
  | 'issuer_missing'
  | 'audience_mismatch'
  | 'audience_missing'
  | 'claims_invalid'
  | 'other_token_error'
  | 'role_missing'
  | 'role_unreadable'
  | 'role_not_allowed';

/** Authentication/authorization failure, independent of transport. `kind`
 *  is 'unauthorized' for any token problem (missing, malformed, expired,
 *  bad signature, …) and 'forbidden' for a role one; the message is safe
 *  to return to the caller (it never names which verification check
 *  failed). `reason` does name it, so it belongs in the server's log and
 *  never in a response. Every KozouAuthError the authenticator throws
 *  carries one; it is undefined only on an error constructed without it
 *  elsewhere.
 *
 *  `reason` is not enumerable, like `message`: serialising the error as it
 *  stands (`JSON.stringify(err)`, `{ ...err }`) must not hand the client the
 *  one part it is not meant to see. Read it by name. */
export class KozouAuthError extends Error {
  readonly kind: AuthErrorKind;
  declare readonly reason: AuthFailureReason | undefined;

  constructor(kind: AuthErrorKind, message: string, reason?: AuthFailureReason) {
    super(message);
    this.name = 'KozouAuthError';
    this.kind = kind;
    Object.defineProperty(this, 'reason', { value: reason, enumerable: false });
  }
}

export type JwtAlgorithm = 'HS256' | 'RS256';

export type AuthConfig = {
  jwt: {
    /** Shared secret for HS256. Provide exactly one of secret / publicKey / jwksUri. */
    secret?: string;
    /** Verification key for RS256: a PEM (SPKI) string or a JWK JSON string. */
    publicKey?: string;
    /** URL of the provider's JWKS endpoint (Auth0 / Clerk / Supabase, …). The
     *  key is selected by the token's `kid`, fetched once, cached, and
     *  refreshed on rotation. Provide exactly one of secret / publicKey / jwksUri. */
    jwksUri?: string;
    /** Accepted algorithms. Defaults to ['HS256'] or ['RS256'] by key type. */
    algorithms?: JwtAlgorithm[];
    /** Expected `iss`. When set, a mismatch is rejected. A list accepts a
     *  token from any one of the issuers (jose matches any). */
    issuer?: string | string[];
    /** Expected `aud`. When set, a mismatch is rejected. */
    audience?: string | string[];
  };
  /** Claim that names the database role to assume. Default: 'role'. */
  roleClaim?: string;
  /** Allowlist of assumable roles. When set, any other role is forbidden. */
  allowedRoles?: string[];
  /** Role used when the token carries no role claim at all. A claim that is
   *  present but cannot name a role (a list, a number, an empty string, …) is
   *  refused instead of falling back here — it means the role could not be
   *  read, not that the token named none. */
  defaultRole?: string;
  /** Role assumed when a request carries NO Authorization header at all, so
   *  the database's RLS policies decide what an anonymous caller may see.
   *  Unset (default): a request with no token is rejected with 401. A present
   *  but invalid/expired token is always 401 — only a fully absent header is
   *  treated as anonymous (it is not subject to `allowedRoles`). */
  anonRole?: string;
  /** Runtime setting the claims are published under. Default 'request.jwt.claims'. */
  claimsGuc?: string;
};

export type AuthContext = { role: string; claims: JWTPayload };

export type Authenticator = {
  roleClaim: string;
  claimsGuc: string;
  /** Verify a raw `Authorization` header value and resolve the role.
   *  Throws a KozouAuthError: kind 'unauthorized' for any token problem,
   *  'forbidden' for a role one. */
  authenticate(authorizationHeader: string | undefined): Promise<AuthContext>;
};

// Registered JWT claims with temporal / issuer semantics the verifier (and
// the service-token mint) actively control. Naming one of these as the role
// claim cannot work — the role value would be validated as a timestamp or
// overridden by the mint — so it fails fast instead of failing per request.
const RESERVED_ROLE_CLAIMS: ReadonlySet<string> = new Set(['exp', 'nbf', 'iat', 'iss', 'aud']);

function assertUsableRoleClaim(roleClaim: string, context: string): void {
  if (RESERVED_ROLE_CLAIMS.has(roleClaim)) {
    throw new Error(
      `${context}: roleClaim "${roleClaim}" is a registered JWT claim ` +
        '("exp", "nbf", "iat", "iss", "aud") and cannot carry the role.',
    );
  }
}

/** Validate config (throws a plain Error at startup on misconfiguration),
 *  import the key once, and return a verifier closure. `errorContext`
 *  prefixes startup error messages so each consumer's operators see which
 *  surface is misconfigured (e.g. '@kozou/api auth'). */
export function createAuthenticator(
  config: AuthConfig,
  errorContext = 'kozou auth',
): Authenticator {
  const { jwt } = config;
  const hasSecret = typeof jwt.secret === 'string' && jwt.secret.length > 0;
  const hasPublicKey = typeof jwt.publicKey === 'string' && jwt.publicKey.length > 0;
  const hasJwksUri = typeof jwt.jwksUri === 'string' && jwt.jwksUri.length > 0;
  if ([hasSecret, hasPublicKey, hasJwksUri].filter(Boolean).length !== 1) {
    throw new Error(
      `${errorContext}: configure exactly one of jwt.secret (HS256), ` +
        'jwt.publicKey (RS256), or jwt.jwksUri (remote JWKS).',
    );
  }

  const algorithms = jwt.algorithms ?? (hasSecret ? ['HS256'] : ['RS256']);
  const roleClaim = config.roleClaim ?? 'role';
  assertUsableRoleClaim(roleClaim, errorContext);
  const claimsGuc = config.claimsGuc ?? 'request.jwt.claims';

  const verifyOptions: JWTVerifyOptions = { algorithms };
  if (jwt.issuer !== undefined) verifyOptions.issuer = jwt.issuer;
  if (jwt.audience !== undefined) verifyOptions.audience = jwt.audience;

  // Resolve the key once into a getKey function jose calls per token. A remote
  // JWKS resolves the key by `kid` (fetched + cached); a secret / static public
  // key is imported once and wrapped so the verify call is uniform.
  const getKey: Promise<JWTVerifyGetKey> = hasJwksUri
    ? Promise.resolve(remoteKeySet(jwt.jwksUri as string, errorContext))
    : (hasSecret
        ? Promise.resolve(new TextEncoder().encode(jwt.secret))
        : importPublicKey(jwt.publicKey as string, algorithms[0] ?? 'RS256', errorContext)
      ).then((key): JWTVerifyGetKey => () => Promise.resolve(key));

  return {
    roleClaim,
    claimsGuc,
    async authenticate(header) {
      const token = extractBearer(header);
      if (token === undefined) {
        // Only a fully absent header is anonymous. A present-but-malformed
        // header ("Basic …", "Bearer "} is a failed auth attempt, never
        // silently downgraded to the anonymous role.
        if (header === undefined && config.anonRole !== undefined) {
          return { role: config.anonRole, claims: {} };
        }
        throw new KozouAuthError(
          'unauthorized',
          'Missing or malformed Authorization header.',
          header === undefined ? 'no_token' : 'malformed_header',
        );
      }
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, await getKey, verifyOptions));
      } catch (err) {
        // Any verification failure (signature, expiry, nbf, iss, aud, alg)
        // is 'unauthorized' with a generic message — never leak which check
        // failed. The check is kept as the reason, for the server's log.
        if (err instanceof joseErrors.JOSEError) {
          throw new KozouAuthError(
            'unauthorized',
            'Invalid or expired token.',
            classifyVerifyError(err, hasJwksUri),
          );
        }
        throw err;
      }
      return { role: resolveRole(payload, roleClaim, config), claims: payload };
    },
  };
}

/** Which check a jose verification error stands for. Read from the source of
 *  jose 6.2.3 (the version in the lockfile), not inferred from the class
 *  names: a required claim that is absent is a JWTClaimValidationFailed whose
 *  `reason` is 'missing', and the claim checks run in the order presence of
 *  `iss` then `aud`, value of `iss` then `aud`, then `iat`'s type, `nbf`,
 *  `exp`. A later 6.x that classifies differently can only make a log line
 *  less precise: whether the request is refused rests on JOSEError alone.
 *
 *  Only the class and the claim *name* are read. A claim error also carries
 *  the token's payload, which must not travel any further than this. */
function classifyVerifyError(err: joseErrors.JOSEError, remoteJwks: boolean): AuthFailureReason {
  if (err instanceof joseErrors.JWTExpired) return 'expired';
  if (err instanceof joseErrors.JWTClaimValidationFailed) {
    const missing = err.reason === 'missing';
    if (err.claim === 'iss') return missing ? 'issuer_missing' : 'issuer_mismatch';
    if (err.claim === 'aud') return missing ? 'audience_missing' : 'audience_mismatch';
    if (err.claim === 'nbf' && err.reason === 'check_failed') return 'not_yet_valid';
    return 'claims_invalid';
  }
  if (err instanceof joseErrors.JWSSignatureVerificationFailed) return 'bad_signature';
  if (err instanceof joseErrors.JOSEAlgNotAllowed) return 'algorithm_not_allowed';
  if (err instanceof joseErrors.JWKSNoMatchingKey) return 'unknown_key';
  if (err instanceof joseErrors.JWKSMultipleMatchingKeys) return 'ambiguous_key';
  if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid) {
    return 'jwks_unavailable';
  }
  if (err instanceof joseErrors.JWSInvalid || err instanceof joseErrors.JWTInvalid) {
    return 'malformed_token';
  }
  // jose throws its base class itself only from the remote key set, for a
  // non-200 response or a body that is not JSON. Every subclass overrides
  // `code`, so this matches the base class alone.
  if (remoteJwks && err.code === joseErrors.JOSEError.code) return 'jwks_unavailable';
  return 'other_token_error';
}

function extractBearer(header: string | undefined): string | undefined {
  // Linear parse (no regex) to avoid backtracking on adversarial input:
  // split on the first space into "<scheme> <token>".
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  const space = trimmed.indexOf(' ');
  if (space === -1) return undefined;
  if (trimmed.slice(0, space).toLowerCase() !== 'bearer') return undefined;
  const token = trimmed.slice(space + 1).trim();
  return token.length > 0 ? token : undefined;
}

/** The getKey function for a remote JWKS. A URL that cannot be read throws here,
 *  so at startup. One with a user name or a password is refused only when a
 *  token has to be verified: a server with an `anonRole` still answers the
 *  requests that carry none. Neither error repeats any part of the URL. */
function remoteKeySet(jwksUri: string, errorContext: string): JWTVerifyGetKey {
  let url: URL;
  try {
    url = new URL(jwksUri);
  } catch {
    // The parser's error is not passed on. It names no setting, and it carries
    // the value as `input`.
    throw new Error(
      `${errorContext}: jwt.jwksUri cannot be read as a URL. Give the whole address of the ` +
        'key set, e.g. https://idp.example.com/.well-known/jwks.json.',
    );
  }
  if (url.username !== '' || url.password !== '') {
    // The condition on which fetch refuses a URL, with a message that quotes
    // all of it, each time a token needs the key set.
    return async () => {
      throw new Error(
        `${errorContext}: jwt.jwksUri has a user name or a password in it (the part before ` +
          '"@"), and a key set cannot be fetched from such a URL. Give the address without ' +
          'them, e.g. https://idp.example.com/.well-known/jwks.json.',
      );
    };
  }
  return createRemoteJWKSet(url);
}

// Not `async`: a value that cannot be a key has to make createAuthenticator
// throw, before the server that uses the key listens. As a rejection it would
// come after, with nothing to catch it.
function importPublicKey(
  publicKey: string,
  algorithm: JwtAlgorithm,
  errorContext: string,
): Promise<CryptoKey | Uint8Array> {
  const trimmed = publicKey.trim();
  // The only PEM that importSPKI reads. A private key or a certificate is
  // refused below, with the other values that cannot be a public key.
  if (trimmed.startsWith('-----BEGIN PUBLIC KEY-----')) {
    return importSPKI(trimmed, algorithm);
  }
  let jwk: Record<string, unknown>;
  try {
    jwk = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // The parser's error is not passed on. Its message quotes the value, and
    // Node.js prints the whole line of it if the error is never caught.
    throw new Error(
      `${errorContext}: jwt.publicKey is neither a PEM public key nor JSON. Give the key ` +
        'itself, as PEM (from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----) or as a ' +
        'JWK, e.g. {"kty":"RSA","n":"...","e":"AQAB"}.',
    );
  }
  return importJWK(jwk, algorithm);
}

/** How to name an unusable claim value in a refusal: by shape, never by value.
 *  The claim that got mapped here can hold directory data (a group list), which
 *  has no business in an error message. */
function shapeOf(claimed: unknown): string {
  if (claimed === null) return 'null';
  if (Array.isArray(claimed)) return 'a list';
  if (typeof claimed === 'string') return 'an empty string';
  if (typeof claimed === 'object') return 'an object';
  // A verified payload is JSON, so only a number or a boolean is left.
  return `a ${typeof claimed}`;
}

/** The role the token names, or undefined when it carries no role claim at all.
 *
 *  Absent means "this token names no role", which is exactly what `defaultRole`
 *  answers. Present-but-unreadable is a different question and must not borrow
 *  that answer: falling through would run the request under the default role
 *  while the claim the operator mapped is discarded, and `allowedRoles` would
 *  vet the default rather than anything the token said. An IdP mapper that
 *  emits a group list instead of a single role name is the ordinary way to get
 *  here, so this fails closed and says which shape arrived.
 */
function readRoleClaim(payload: JWTPayload, roleClaim: string): string | undefined {
  // An own-property test, not `in`: a verified payload is a JSON.parse object,
  // so `in` answers for `Object.prototype` members too. A roleClaim named after
  // one ("toString", "constructor", "__proto__", …) would then read as present
  // on every token, refusing every request while naming a claim the token does
  // not carry. A payload that really does carry such a claim has it as an own
  // property, so it still resolves.
  if (!Object.prototype.hasOwnProperty.call(payload, roleClaim)) return undefined;
  const claimed = payload[roleClaim];
  if (typeof claimed === 'string' && claimed.length > 0) return claimed;
  throw new KozouAuthError(
    'forbidden',
    `Token's "${roleClaim}" claim is ${shapeOf(claimed)}, not a role name.`,
    'role_unreadable',
  );
}

function resolveRole(payload: JWTPayload, roleClaim: string, config: AuthConfig): string {
  const role = readRoleClaim(payload, roleClaim) ?? config.defaultRole;
  if (role === undefined || role.length === 0) {
    throw new KozouAuthError(
      'forbidden',
      'Token does not specify a role and no default role is configured.',
      'role_missing',
    );
  }
  if (config.allowedRoles !== undefined && !config.allowedRoles.includes(role)) {
    throw new KozouAuthError('forbidden', `Role "${role}" is not permitted.`, 'role_not_allowed');
  }
  return role;
}

export type ServiceTokenOptions = {
  /** HS256 shared secret used to sign. Must match the verifier's secret. */
  secret: string;
  /** Claim that names the database role. Default: 'role'. */
  roleClaim?: string;
  /** Role to assume. When omitted, no role claim is set and the verifier
   *  falls back to its configured defaultRole. */
  role?: string;
  /** `iss` to set; required when the verifier expects a matching issuer. */
  issuer?: string;
  /** `aud` to set; required when the verifier expects a matching audience. */
  audience?: string | string[];
  /** Extra claims merged into the payload (flat, shallow) — for RLS
   *  policies that read `request.jwt.claims` beyond the role, e.g. a
   *  tenant id. The role claim is always controlled by `role`/`roleClaim`
   *  (a colliding key here is dropped, even when no role is set); `iat`
   *  is always set by the mint; `iss`/`aud` win when `issuer`/`audience`
   *  are given. */
  claims?: Record<string, unknown>;
};

/**
 * Mint an HS256 service token for a trusted same-host caller — the bundled
 * Admin UI under `kozou dev`, which has no end user to obtain a token from.
 * The token is signed with the same HS256 secret the API verifies against
 * and carries the role claim the authenticator reads, so the caller runs
 * under that role with the schema author's own RLS policies applied.
 *
 * No `exp` is set: the token lives only for the lifetime of the dev process
 * that mints it and is passed in-process to the UI, never persisted. Minting
 * needs the shared secret, so it is HS256-only — an RS256 deployment must
 * supply a token from its identity provider instead.
 */
export async function signServiceToken(
  opts: ServiceTokenOptions,
  errorContext = 'kozou signServiceToken',
): Promise<string> {
  if (typeof opts.secret !== 'string' || opts.secret.length === 0) {
    throw new Error(`${errorContext}: a non-empty HS256 secret is required.`);
  }
  const roleClaim = opts.roleClaim ?? 'role';
  assertUsableRoleClaim(roleClaim, errorContext);
  // Extra claims first, so the explicit settings below always win. The
  // role claim is reserved unconditionally: dropping a colliding key even
  // when no `role` is set keeps the role decision in `role`/`defaultRole`
  // (a claims entry must not smuggle one in).
  const payload: JWTPayload = { ...(opts.claims ?? {}) };
  delete payload[roleClaim];
  if (typeof opts.role === 'string' && opts.role.length > 0) {
    payload[roleClaim] = opts.role;
  }
  let jwt = new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuedAt();
  if (opts.issuer !== undefined) jwt = jwt.setIssuer(opts.issuer);
  if (opts.audience !== undefined) jwt = jwt.setAudience(opts.audience);
  return jwt.sign(new TextEncoder().encode(opts.secret));
}
