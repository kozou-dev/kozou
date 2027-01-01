// The `@kozou/core/net` entry point: what the server packages share about the
// addresses they bind and the requests they answer.
//
// Separate from the main entry so that the type declarations of `@kozou/core`
// itself never name the global `URL` type, which a consumer compiling without
// DOM or Node typings lacks.

export { isLoopbackHost, isLoopbackUrl } from './loopback.js';
export {
  assertUsableAllowedHosts,
  buildRebindingGuard,
  unusableAllowedHostReason,
  validateRebindingHeaders,
  type GuardedRequest,
  type RebindingGuard,
} from './requestGuard.js';
