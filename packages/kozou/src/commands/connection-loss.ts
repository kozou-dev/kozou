// What the pools behind `kozou dev` (REST) and `kozou mcp` (`call`) do when the
// database goes away: a restart, a failover, or an idle connection closed by an
// administrator or something in between.
//
// `pg` reports a lost connection as an `error` event, and Node.js ends the
// process when an `error` event has no listener. The pool itself recovers: it
// drops the connection and opens another when one is needed.

import type { Pool } from 'pg';

/** One line covers every connection lost within this time: a restart closes all
 *  of them at once. */
const REPORT_INTERVAL_MS = 1_000;

/** Keep the process running when `pool` loses a connection, and say so on stderr
 *  (stdout carries the protocol in `kozou mcp --stdio`). */
export function surviveConnectionLoss(pool: Pool, logPrefix: string): void {
  let reportedAt = -Infinity;
  // Idle connections. Nobody is waiting on one, so this line is the only sign.
  pool.on('error', (err) => {
    const now = performance.now();
    if (now - reportedAt < REPORT_INTERVAL_MS) return;
    reportedAt = now;
    process.stderr.write(
      `${logPrefix} lost one or more idle database connections${describeCode(err)}; ` +
        'new ones are opened when needed\n',
    );
  });
  // Connections in use. The pool stops listening to one before it hands it over,
  // and whoever gets it can only start listening a moment later. Nothing to report
  // here: the query that is running, or the next one, fails, and that is reported.
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
  });
}

/** The SQLSTATE or the system error code, if any. Neither the message nor the error
 *  itself is printed: the message can name parts of the connection string, and the
 *  pool attaches the client, with its settings, to the error. */
function describeCode(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : '';
}
