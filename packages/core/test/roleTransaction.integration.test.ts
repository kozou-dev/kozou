// The role transaction against a real database that ends the connection while a
// query runs. It used to end the process: `pg` also emits `error`, and a pool does
// not listen to a client it has handed out.

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import pg from 'pg';

import { runInRoleTransaction, type RoleTransaction } from '../src/roleTransaction.js';
import { setupDatabase, type DatabaseHandle } from './setup.js';

describe('runInRoleTransaction when the connection is lost', () => {
  let db: DatabaseHandle;
  let admin: pg.Client;
  let pool: pg.Pool;
  let tx: RoleTransaction;

  beforeAll(async () => {
    db = await setupDatabase();
    admin = new pg.Client({ connectionString: db.connectionString });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${db.schema}"; CREATE TABLE "${db.schema}".orders (id int)`);
    const { rows } = await admin.query<{ role: string }>('SELECT current_user AS role');
    tx = { role: rows[0].role, claimsGuc: 'request.jwt.claims', claims: {} };
    pool = new pg.Pool({ connectionString: db.connectionString });
    pool.on('error', () => undefined);
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.end();
    await db?.cleanup();
  });

  it('rejects, writes nothing, drops the client, and works again afterwards', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => void uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    onTestFinished(() => void process.off('uncaughtException', onUncaught));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    const insert = `INSERT INTO "${db.schema}".orders VALUES (1)`;
    let attempts = 0;
    const lost = runInRoleTransaction(pool, tx, async (client) => {
      attempts += 1;
      await client.query(insert);
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const sleeping = client.query('SELECT pg_sleep(10)');
      await Promise.all([
        sleeping,
        admin.query('SELECT pg_terminate_backend($1)', [rows[0].pid]),
      ]);
    });
    await expect(lost).rejects.toThrow('terminating connection due to administrator command');
    // An exception thrown by the socket's last events comes a moment later.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(uncaught).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(1);
    expect(pool.totalCount).toBe(0);

    await runInRoleTransaction(pool, tx, (client) => client.query(insert));
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM "${db.schema}".orders`);
    expect(rows).toEqual([{ n: 1 }]);
  });
});
