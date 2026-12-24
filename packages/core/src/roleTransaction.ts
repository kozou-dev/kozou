// The single role-switching transaction envelope shared by every surface that
// runs queries under an enforced database identity.
//
// The REST layer carries a per-request JWT and assumes the role it names; the
// MCP execution surface assumes a single operator-configured role. Both need
// the exact same envelope — open a dedicated connection, BEGIN, SET LOCAL ROLE,
// publish the claims for row-level security, run the work, COMMIT (or ROLLBACK
// on any error), and always return the connection to the pool. Keeping that
// envelope in one place is what stops the two surfaces from drifting: the
// privilege model (PostgreSQL's own EXECUTE / RLS enforcement) is applied
// identically no matter which surface issued the call.

import { quoteIdent } from './ident.js';

/** Minimal query interface satisfied by both `pg.Pool` and `pg.Client`. */
export type Queryable = {
  query<R extends Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
};

/** A pooled client: a Queryable that can be returned to its pool. A
 *  node-postgres `PoolClient` satisfies this. */
export type PoolClient = Queryable & { release(err?: boolean | Error): void };

/** A connection pool able to hand out dedicated clients. A `pg.Pool` fits. */
export type ConnectionPool = { connect(): Promise<PoolClient> };

/** What a node-postgres client has on top of {@link PoolClient}. Not part of that
 *  type, because a pool that hands out plain clients keeps working. */
type MaybeEmitter = {
  readonly on?: (event: 'error', listener: (err: Error) => void) => unknown;
  readonly removeListener?: (event: 'error', listener: (err: Error) => void) => unknown;
};

/** The database identity a transaction runs under. */
export type RoleTransaction = {
  /** Role assumed for the transaction via `SET LOCAL ROLE`. */
  role: string;
  /** Runtime parameter the claims JSON is published under (e.g.
   *  `request.jwt.claims`) so row-level-security policies can read them. */
  claimsGuc: string;
  /** Claims object published for RLS. Pass `{}` when there are none. */
  claims: unknown;
  /** Open the transaction as `READ ONLY` so the database rejects any data
   *  change for the duration of the work. Set this for read-only operations
   *  (a GET / list / lookup): it makes the read-safe contract hold at the
   *  database level rather than relying on the role's grants, so a SELECT that
   *  reaches a volatile function or a writable/INSTEAD-triggered view cannot
   *  perform a write that then commits. Defaults to a read/write transaction,
   *  which a write operation (insert/update/delete, or a function call that may
   *  mutate) needs. */
  readOnly?: boolean;
};

/** One line covers every connection lost within this time: a database restart ends
 *  all of them at once. */
const REPORT_INTERVAL_MS = 1_000;
let reportedAt = -Infinity;

/** Say that a connection was lost. The caller can see another reason than that, or
 *  none when the work was already done. */
function reportLoss(): void {
  const now = performance.now();
  if (now - reportedAt < REPORT_INTERVAL_MS) return;
  reportedAt = now;
  console.warn('[@kozou/core] lost one or more database connections that were in use');
}

/** Call `onLoss` when `client` emits that its connection is lost. Returns how to stop
 *  listening. */
function listenForLoss(client: PoolClient & MaybeEmitter, onLoss: (err: Error) => void): () => void {
  if (typeof client.on !== 'function' || typeof client.removeListener !== 'function') {
    return () => undefined;
  }
  try {
    client.on('error', onLoss);
  } catch {
    // Not an event this client knows, so it does not emit it either.
    return () => undefined;
  }
  return () => client.removeListener?.('error', onLoss);
}

/**
 * Run `work` on a dedicated pooled client inside a transaction that has assumed
 * `tx.role` and published `tx.claims`, so PostgreSQL's privileges and the
 * targets' own row-level-security policies apply to every query the callback
 * issues. Commits on success, rolls back on any error, and always returns the
 * client to the pool.
 *
 * The role is quoted as an identifier (it has no bound-parameter form); the
 * claims are always a bound parameter, never interpolated into SQL.
 *
 * If the connection is lost on the way, the call rejects like it does for any other
 * failed query, and the client is released as broken. Nothing is retried: when the
 * connection is lost during COMMIT, the database may or may not have committed.
 */
export async function runInRoleTransaction<T>(
  pool: ConnectionPool,
  tx: RoleTransaction,
  work: (db: Queryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  // A node-postgres client emits `error` when its connection is lost, on top of
  // failing the query. A pool listens only while the client is idle, and an `error`
  // event without a listener ends the process.
  let lost: Error | undefined;
  const stopListening = listenForLoss(client, (err) => {
    if (lost !== undefined) return;
    lost = err;
    reportLoss();
  });
  // When set, the connection could not be cleanly rolled back, so it is
  // released as broken (destroyed) rather than returned to the pool.
  let unclean: Error | undefined;
  try {
    // A read-only operation opens the transaction READ ONLY so PostgreSQL
    // rejects any write for its duration; SET LOCAL ROLE and publishing the
    // claims are catalog/session changes, not data writes, so they remain
    // allowed inside a READ ONLY transaction.
    await client.query(tx.readOnly === true ? 'BEGIN READ ONLY' : 'BEGIN');
    try {
      await client.query(`SET LOCAL ROLE ${quoteIdent(tx.role)}`);
    } catch {
      // Don't surface the database's role error: the role is constrained by
      // the caller's allowlist, so a failure here is not a client-facing detail.
      throw new Error('Could not assume the requested role.');
    }
    await client.query('SELECT set_config($1, $2, true)', [tx.claimsGuc, JSON.stringify(tx.claims)]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Rollback failed: the connection's transaction state is unknown, so
      // flag it to be destroyed on release instead of reused from the pool.
      unclean = err instanceof Error ? err : new Error(String(err));
    }
    throw err;
  } finally {
    // The client is the pool's again once it is released, so it is not touched after.
    stopListening();
    client.release(unclean ?? lost);
  }
}
