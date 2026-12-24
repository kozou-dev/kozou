// The pools behind `kozou dev` (REST) and `kozou mcp` (`call`).
//
// A pool opens connections for as long as the command runs, so PostgreSQL can
// refuse one long after the first one worked. The reason usually goes to stderr,
// and it can repeat a password: in `?user=me?password=pw`, with "?" typed for "&",
// the user is `me?password=pw`. introspect() leaves the reason out for such a
// string, and so do these pools.

import {
  describeWithoutQuoting,
  namesAreSafeToQuote,
} from '@kozou/introspect/internal/connection-errors';
import pg from 'pg';

export function openPool(connectionString: string): pg.Pool {
  return new pg.Pool(
    namesAreSafeToQuote(connectionString)
      ? { connectionString }
      : { connectionString, Client: ClientWithoutReason },
  );
}

type OnConnect = (err: Error | null, client?: pg.Client) => void;

/** Leaves the reason out when it cannot connect. This is not done around the pool,
 *  because there a failed query looks the same. */
class ClientWithoutReason extends pg.Client {
  override connect(): Promise<pg.Client>;
  override connect(callback: OnConnect): void;
  override connect(callback?: OnConnect): Promise<pg.Client> | void {
    if (callback === undefined) {
      return super.connect().catch((err: unknown) => {
        throw withoutReason(err);
      });
    }
    super.connect((err: Error | null, client?: pg.Client) =>
      callback(err && withoutReason(err), client),
    );
  }
}

/** Keeps the fields that decide what the caller is answered (`classifyDatabaseError`).
 *  No `cause`: a logger that prints the whole error prints it too. */
function withoutReason(err: unknown): Error {
  const { code, severity } = err as { code?: string; severity?: string };
  return Object.assign(new Error(describeWithoutQuoting(code)), { code, severity });
}
