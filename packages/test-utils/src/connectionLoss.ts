// Losing a database connection on purpose, for the suites that check that a
// lost connection is an error to its caller and not the end of the process.

import { createServer, type AddressInfo } from 'node:net';

import type { Client } from 'pg';

/** Run `fn` and return what would have ended the process while it ran. vitest leaves
 *  an uncaught exception to any other listener, so the caller has to check these. */
export async function uncaughtDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown): void => void uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    await fn();
    // An exception thrown by the socket's last events comes a moment later.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  return uncaught;
}

/** The connection string with an `application_name`, to find its backends by. */
export function named(connectionString: string, applicationName: string): string {
  const url = new URL(connectionString);
  url.searchParams.set('application_name', applicationName);
  return url.toString();
}

/** Wait until a backend of `applicationName` is in the given condition. */
export async function waitForBackend(
  admin: Client,
  applicationName: string,
  condition: "state = 'idle'" | "wait_event = 'PgSleep'" | "wait_event_type = 'Lock'",
  count = 1,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rowCount } = await admin.query(
      `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND ${condition}`,
      [applicationName],
    );
    if ((rowCount ?? 0) >= count) return;
    if (Date.now() > deadline) throw new Error(`no backend of ${applicationName} with ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** End every backend of `applicationName`, as a database shutdown does, and wait until
 *  they are gone. Returns how many there were. */
export async function terminateBackends(admin: Client, applicationName: string): Promise<number> {
  const { rows } = await admin.query<{ pid: number; signalled: boolean }>(
    `SELECT pid, pg_terminate_backend(pid) AS signalled
       FROM pg_stat_activity WHERE application_name = $1`,
    [applicationName],
  );
  const pids = rows.filter((row) => row.signalled).map((row) => row.pid);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const left = await admin.query('SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1)', [pids]);
    if (left.rowCount === 0) return pids.length;
    if (Date.now() > deadline) throw new Error(`backends of ${applicationName} did not end`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A stand-in for a server that accepts a connection and ends it at once. Both messages
 *  are in one write, short enough for `pg` to get them in one read. The next query then
 *  fails as "not queryable"; with two reads, it would fail with the server's message. */
export async function startEndingServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const message = (type: string, body: Buffer): Buffer => {
    const head = Buffer.from(`${type}\0\0\0\0`);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const reply = Buffer.concat([
    message('R', Buffer.alloc(4)), // authenticated
    message('Z', Buffer.from('I')), // ready for a query
    message('E', Buffer.from('SFATAL\0VFATAL\0C57P01\0Mterminating connection\0\0')),
  ]);
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => socket.end(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    // Without this, PGSSLMODE in the environment could ask for TLS.
    url: `postgres://user:pw@127.0.0.1:${(server.address() as AddressInfo).port}/db?sslmode=disable`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
