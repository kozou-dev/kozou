import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, it, expect, vi, type MockInstance } from 'vitest';
import {
  runInRoleTransaction,
  type ConnectionPool,
  type PoolClient,
  type RoleTransaction,
} from '../src/roleTransaction.js';

// A recording fake client/pool: no real database. We assert the exact envelope
// (BEGIN / SET LOCAL ROLE / set_config / COMMIT|ROLLBACK), that the role is
// quoted, the claims are bound (never interpolated), and the connection is
// always released.

type Recorded = { text: string; values?: unknown[] };

function makeClient(opts: { failOn?: (text: string) => boolean; failRollback?: boolean } = {}): {
  client: PoolClient;
  calls: Recorded[];
  releases: () => number;
  releaseArgs: () => Array<boolean | Error | undefined>;
} {
  const calls: Recorded[] = [];
  const releaseCalls: Array<boolean | Error | undefined> = [];
  const client: PoolClient = {
    query: ((text: string, values?: unknown[]) => {
      calls.push({ text, values });
      if (text === 'ROLLBACK' && opts.failRollback) {
        return Promise.reject(new Error('rollback failed'));
      }
      if (opts.failOn?.(text)) {
        return Promise.reject(new Error(`raw database detail for ${text}`));
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    }) as PoolClient['query'],
    release: (err?: boolean | Error) => {
      releaseCalls.push(err);
    },
  };
  return {
    client,
    calls,
    releases: () => releaseCalls.length,
    releaseArgs: () => releaseCalls,
  };
}

function poolOf(client: PoolClient): ConnectionPool {
  return { connect: () => Promise.resolve(client) };
}

const TX: RoleTransaction = {
  role: 'app_reader',
  claimsGuc: 'request.jwt.claims',
  claims: { sub: 'ada' },
};

describe('runInRoleTransaction', () => {
  it('runs the work inside the role + claims envelope and commits', async () => {
    const { client, calls, releases } = makeClient();
    const result = await runInRoleTransaction(poolOf(client), TX, async (db) => {
      await db.query('SELECT 1');
      return 42;
    });

    expect(result).toBe(42);
    expect(calls.map((c) => c.text)).toEqual([
      'BEGIN',
      'SET LOCAL ROLE "app_reader"',
      'SELECT set_config($1, $2, true)',
      'SELECT 1',
      'COMMIT',
    ]);
    // Claims are a bound parameter, never interpolated.
    expect(calls[2].values).toEqual(['request.jwt.claims', JSON.stringify({ sub: 'ada' })]);
    expect(releases()).toBe(1);
  });

  it('opens a plain read/write BEGIN by default (writes allowed)', async () => {
    const { client, calls } = makeClient();
    await runInRoleTransaction(poolOf(client), TX, async () => undefined);
    expect(calls[0].text).toBe('BEGIN');
  });

  it('opens BEGIN READ ONLY when the transaction is marked read-only', async () => {
    const { client, calls } = makeClient();
    await runInRoleTransaction(poolOf(client), { ...TX, readOnly: true }, async (db) => {
      await db.query('SELECT 1');
    });
    expect(calls.map((c) => c.text)).toEqual([
      'BEGIN READ ONLY',
      'SET LOCAL ROLE "app_reader"',
      'SELECT set_config($1, $2, true)',
      'SELECT 1',
      'COMMIT',
    ]);
  });

  it('treats readOnly:false the same as the default (read/write)', async () => {
    const { client, calls } = makeClient();
    await runInRoleTransaction(poolOf(client), { ...TX, readOnly: false }, async () => undefined);
    expect(calls[0].text).toBe('BEGIN');
  });

  it('quotes the role identifier (defense in depth)', async () => {
    const { client, calls } = makeClient();
    await runInRoleTransaction(poolOf(client), { ...TX, role: 'weird"role' }, async () => undefined);
    expect(calls[1].text).toBe('SET LOCAL ROLE "weird""role"');
  });

  it('publishes empty claims as {}', async () => {
    const { client, calls } = makeClient();
    await runInRoleTransaction(poolOf(client), { ...TX, claims: {} }, async () => undefined);
    expect(calls[2].values).toEqual(['request.jwt.claims', '{}']);
  });

  it('rolls back and rethrows when the work throws, still releasing', async () => {
    const { client, calls, releases } = makeClient();
    const boom = new Error('boom');
    await expect(
      runInRoleTransaction(poolOf(client), TX, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    expect(calls.map((c) => c.text)).toEqual([
      'BEGIN',
      'SET LOCAL ROLE "app_reader"',
      'SELECT set_config($1, $2, true)',
      'ROLLBACK',
    ]);
    expect(releases()).toBe(1);
  });

  it('maps a role-assumption failure to a generic error without leaking the database detail', async () => {
    const { client, calls, releases } = makeClient({
      failOn: (t) => t.startsWith('SET LOCAL ROLE'),
    });
    await expect(runInRoleTransaction(poolOf(client), TX, async () => 1)).rejects.toThrow(
      'Could not assume the requested role.',
    );

    const thrown = await runInRoleTransaction(poolOf(makeClient({ failOn: (t) => t.startsWith('SET LOCAL ROLE') }).client), TX, async () => 1).catch(
      (e: unknown) => e,
    );
    expect(String((thrown as Error).message)).not.toContain('raw database detail');

    // The transaction is still rolled back and the connection released.
    expect(calls.map((c) => c.text)).toContain('ROLLBACK');
    expect(releases()).toBe(1);
  });

  it('rolls back on COMMIT failure and rethrows the commit error', async () => {
    const { client, calls, releases } = makeClient({ failOn: (t) => t === 'COMMIT' });
    await expect(runInRoleTransaction(poolOf(client), TX, async () => 1)).rejects.toThrow(
      /raw database detail for COMMIT/,
    );
    // A failed COMMIT must still be followed by a ROLLBACK — asserted on the
    // call log so the test is non-vacuous (it would fail if the catch's
    // rollback were skipped for the commit path).
    expect(calls.map((c) => c.text)).toEqual([
      'BEGIN',
      'SET LOCAL ROLE "app_reader"',
      'SELECT set_config($1, $2, true)',
      'COMMIT',
      'ROLLBACK',
    ]);
    expect(releases()).toBe(1);
  });

  it('swallows a ROLLBACK failure, surfaces the original error, and destroys the client', async () => {
    const { client, releases, releaseArgs } = makeClient({ failRollback: true });
    const boom = new Error('original');
    await expect(
      runInRoleTransaction(poolOf(client), TX, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(releases()).toBe(1);
    // A failed rollback leaves the connection in an unknown state: it must be
    // released with an error so the pool discards it instead of reusing it.
    expect(releaseArgs()[0]).toBe(boom);
  });

  it('releases the client cleanly (no error arg) on the success path', async () => {
    const { client, releaseArgs } = makeClient();
    await runInRoleTransaction(poolOf(client), TX, async () => undefined);
    expect(releaseArgs()).toEqual([undefined]);
  });
});

// A client that emits `error` when its connection is lost, as node-postgres does.
// Emitting without a listener throws, as it does in the driver.
describe('runInRoleTransaction with a client that emits its loss', () => {
  const LOSS = new Error('Connection terminated unexpectedly');

  /** `loseOn` answers that query and then loses the connection. */
  function makeEmitter(loseOn?: string) {
    const { client, calls, releaseArgs } = makeClient();
    const emitter = new EventEmitter();
    let lost = false;
    const query = ((text: string, values?: unknown[]) => {
      if (lost) return Promise.reject(new Error('not queryable'));
      const answer = client.query(text, values);
      if (text === loseOn) {
        lost = true;
        emitter.emit('error', LOSS);
        emitter.emit('error', new Error('a second event for the same loss'));
      }
      return answer;
    }) as PoolClient['query'];
    // The pool listens again once it has the client back.
    const release = (err?: boolean | Error): void => {
      client.release(err);
      emitter.on('error', () => undefined);
    };
    const pooled = Object.assign(emitter, { query, release });
    return { pooled, calls, releaseArgs };
  }

  it('listens while the client is in use, and only then', async () => {
    const { pooled, releaseArgs } = makeEmitter();
    const during = await runInRoleTransaction(poolOf(pooled), TX, async () =>
      pooled.listenerCount('error'),
    );
    expect(during).toBe(1);
    // The one that is left is the pool's own.
    expect(pooled.listenerCount('error')).toBe(1);
    expect(releaseArgs()).toEqual([undefined]);
  });

  it('rejects and destroys the client when it is lost between two queries', async () => {
    const { pooled, calls, releaseArgs } = makeEmitter('SELECT 1');
    await expect(
      runInRoleTransaction(poolOf(pooled), TX, (db) => db.query('SELECT 1')),
    ).rejects.toThrow('not queryable');
    expect(calls.map((c) => c.text)).not.toContain('COMMIT');
    expect(releaseArgs()).toEqual([expect.any(Error)]);
    expect(pooled.listenerCount('error')).toBe(1);
  });

  it('returns the result and destroys the client when it is lost after COMMIT', async () => {
    const { pooled, releaseArgs } = makeEmitter('COMMIT');
    await expect(runInRoleTransaction(poolOf(pooled), TX, async () => 42)).resolves.toBe(42);
    expect(releaseArgs()).toEqual([LOSS]);
  });

  it('does not touch the client once it is released', async () => {
    const { pooled } = makeEmitter();
    const { proxy, revoke } = Proxy.revocable(pooled, {
      get: (target, key) =>
        key === 'release'
          ? (err?: boolean | Error) => {
              target.release(err);
              revoke();
            }
          : Reflect.get(target, key),
    });
    await expect(runInRoleTransaction(poolOf(proxy), TX, async () => 42)).resolves.toBe(42);
  });

  it('works with a client that refuses the event', async () => {
    const { client, releaseArgs } = makeClient();
    const refusing = Object.assign(client, {
      on: (event: string) => {
        throw new Error(`unsupported event ${event}`);
      },
      removeListener: () => undefined,
    });
    await expect(runInRoleTransaction(poolOf(refusing), TX, async () => 42)).resolves.toBe(42);
    expect(releaseArgs()).toEqual([undefined]);
  });

  describe('on stderr', () => {
    const LINE = ['[@kozou/core] lost one or more database connections that were in use'];
    let warn: MockInstance<typeof console.warn>;
    // A fresh module each time, because it remembers when it last reported.
    let run: typeof runInRoleTransaction;

    beforeEach(async () => {
      vi.resetModules();
      run = (await import('../src/roleTransaction.js')).runInRoleTransaction;
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['performance'] });
    });

    afterEach(() => {
      vi.useRealTimers();
      warn.mockRestore();
    });

    it.each(['SET LOCAL ROLE "app_reader"', 'SELECT 1', 'COMMIT'])(
      'reports a loss after %s',
      async (loseOn) => {
        const { pooled } = makeEmitter(loseOn);
        await run(poolOf(pooled), TX, (db) => db.query('SELECT 1')).catch(() => undefined);
        expect(warn.mock.calls).toEqual([LINE]);
      },
    );

    it('reports a loss that another error hides from the caller', async () => {
      const { pooled } = makeEmitter('ROLLBACK');
      const boom = new Error('duplicate key');
      await expect(
        run(poolOf(pooled), TX, async () => {
          throw boom;
        }),
      ).rejects.toBe(boom);
      expect(warn.mock.calls).toEqual([LINE]);
    });

    it('writes one line for the connections lost together, and another one later', async () => {
      const lose = () => run(poolOf(makeEmitter('COMMIT').pooled), TX, async () => undefined);
      await Promise.all(Array.from({ length: 10 }, lose));
      expect(warn.mock.calls).toEqual([LINE]);
      vi.advanceTimersByTime(1_000);
      await lose();
      expect(warn.mock.calls).toEqual([LINE, LINE]);
    });
  });
});
