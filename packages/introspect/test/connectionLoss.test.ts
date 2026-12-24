// Losing the connection while the schema is being read is an error to the caller.
// It used to end the process: `pg` also emits `error`, and nobody listened.

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import pg from 'pg';

import {
  named,
  setupDatabase,
  startEndingServer,
  terminateBackends,
  uncaughtDuring,
  waitForBackend,
  type DatabaseHandle,
} from '@kozou/test-utils';

import { introspect, KozouIntrospectError } from '../src/index.js';

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (err: unknown) => err,
  );

describe('introspect when the connection is lost', () => {
  let db: DatabaseHandle;
  let admin: pg.Client;

  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    db = await setupDatabase();
    admin = new pg.Client({ connectionString: db.connectionString });
    await admin.connect();
    await admin.query(`
      CREATE SCHEMA "${db.schema}";
      CREATE TABLE "${db.schema}".orders (id int PRIMARY KEY);
      CREATE VIEW "${db.schema}".recent_orders AS SELECT id FROM "${db.schema}".orders;
    `);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await admin?.end();
    await db?.cleanup();
  });

  it('rejects when it is lost in the middle, and works again afterwards', async () => {
    const name = `${db.schema}_read`;
    const read = () => introspect({ connection: named(db.connectionString, name), schemas: [db.schema] });

    let thrown: unknown;
    const uncaught = await uncaughtDuring(async () => {
      // Reading the view's definition waits for this lock. A client of its own holds
      // it, because pg_stat_activity does not change within a transaction.
      const holder = new pg.Client({ connectionString: db.connectionString });
      await holder.connect();
      try {
        await holder.query(`BEGIN; LOCK TABLE "${db.schema}".orders IN ACCESS EXCLUSIVE MODE`);
        const reading = rejection(read());
        await waitForBackend(admin, name, "wait_event_type = 'Lock'");
        expect(await terminateBackends(admin, name)).toBe(1);
        thrown = await reading;
      } finally {
        await holder.end();
      }
    });

    expect(uncaught).toEqual([]);
    expect(thrown).toBeInstanceOf(KozouIntrospectError);
    expect((thrown as KozouIntrospectError).pgErrorCode).toBe('57P01');
    expect((await read()).views.map((v) => v.name)).toEqual(['recent_orders']);
  });

  it('rejects when it is lost right after connecting', async () => {
    const server = await startEndingServer();
    onTestFinished(server.close);
    let thrown: unknown;
    const uncaught = await uncaughtDuring(async () => {
      thrown = await rejection(introspect({ connection: server.url }));
    });

    expect(uncaught).toEqual([]);
    expect(String(thrown)).toContain('not queryable');
  });
});
