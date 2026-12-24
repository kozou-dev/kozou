// `kozou dev` and `kozou mcp` keep running when the database ends their
// connections, and the next request works. Each case runs the command's own pool
// against a real database and ends the connections the way a shutdown does.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';

import { runInRoleTransaction } from '@kozou/core';
import {
  hsToken,
  named,
  setupDatabase,
  startEndingServer,
  terminateBackends,
  uncaughtDuring,
  waitForBackend,
  type DatabaseHandle,
} from '@kozou/test-utils';

// `mcpCommand` hands its pool to the transport. This keeps the transport out and
// the pool in reach; everything else is the real module.
vi.mock('@kozou/mcp', async (original) => ({
  ...(await original<typeof import('@kozou/mcp')>()),
  startStdioServer: vi.fn(async () => undefined),
}));

import { startStdioServer, type McpExecution } from '@kozou/mcp';
import { surviveConnectionLoss } from '../src/commands/connection-loss.js';
import { startInhouseApi } from '../src/commands/dev.js';
import { mcpCommand } from '../src/commands/mcp.js';
import { loadConfig } from '../src/config.js';

const JWT_SECRET = 'connection-loss-test-secret';

let stderr: string[];
let stdout: string[];

beforeEach(() => {
  stderr = [];
  stdout = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => stderr.push(String(chunk)) > 0);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => stdout.push(String(chunk)) > 0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const losses = (): string[] => stderr.filter((line) => line.includes('lost one or more'));

describe('against a database that ends the connections', () => {
  let db: DatabaseHandle;
  let admin: pg.Client;
  let role: string;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kozou-connection-loss-'));
    db = await setupDatabase();
    admin = new pg.Client({ connectionString: db.connectionString });
    await admin.connect();
    role = (await admin.query<{ role: string }>('SELECT current_user AS role')).rows[0].role;
    await admin.query(`
      CREATE SCHEMA "${db.schema}";
      CREATE TABLE "${db.schema}".orders (id int PRIMARY KEY);
      INSERT INTO "${db.schema}".orders VALUES (1);
      CREATE FUNCTION "${db.schema}".wait(seconds float8) RETURNS int LANGUAGE sql
        AS 'SELECT pg_sleep(seconds); SELECT 1';
      COMMENT ON FUNCTION "${db.schema}".wait(float8) IS '@expose: rpc public';
    `);
  });

  afterAll(async () => {
    await admin?.end();
    await db?.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  async function configFile(applicationName: string, more: string[]): Promise<string> {
    const file = join(dir, `${randomBytes(4).toString('hex')}.yaml`);
    const url = named(db.connectionString, applicationName);
    await writeFile(
      file,
      ['database:', `  url: ${url}`, `  schemas: [${db.schema}]`, ...more, ''].join('\n'),
    );
    return file;
  }

  async function startApi(applicationName: string, more: string[] = []) {
    const config = await loadConfig({ path: await configFile(applicationName, more), env: {} });
    const api = await startInhouseApi(config, 0);
    // Also the check that closing still finishes after a loss.
    onTestFinished(api.close);
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${hsToken(
        { role, exp: Math.floor(Date.now() / 1000) + 600 },
        { secret: JWT_SECRET },
      )}`,
    };
    return {
      orders: (init: RequestInit = { headers }) => fetch(`${api.url}/${db.schema}.orders`, init),
      wait: (seconds: number) =>
        fetch(`${api.url}/rpc/${db.schema}.wait`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ seconds }),
        }),
    };
  }

  it('kozou dev: idle connections', async () => {
    const name = `${db.schema}_dev_idle`;
    const api = await startApi(name);
    const uncaught = await uncaughtDuring(async () => {
      await Promise.all([api.wait(0.2), api.wait(0.2), api.wait(0.2)]);
      await waitForBackend(admin, name, "state = 'idle'", 3);
      expect(await terminateBackends(admin, name)).toBe(3);
      await vi.waitFor(() => expect(losses()).not.toEqual([]));
    });

    expect(uncaught).toEqual([]);
    // One line for the three, with the code and nothing of the connection string.
    expect(losses()).toEqual([
      '[kozou dev] api lost one or more idle database connections (57P01); ' +
        'new ones are opened when needed\n',
    ]);
    expect((await api.orders()).status).toBe(200);
  });

  it('kozou dev with auth: a connection in use', async () => {
    const name = `${db.schema}_dev_auth`;
    const api = await startApi(name, [
      'auth:',
      '  jwt:',
      `    secret: ${JWT_SECRET}`,
      `  allowedRoles: [${role}]`,
    ]);
    // Without a token there is no role to run as, so auth is on.
    expect((await api.orders({})).status).toBe(401);
    let answer: Response | undefined;
    const uncaught = await uncaughtDuring(async () => {
      const pending = api.wait(10);
      await waitForBackend(admin, name, "wait_event = 'PgSleep'");
      expect(await terminateBackends(admin, name)).toBe(1);
      answer = await pending;
    });

    expect(uncaught).toEqual([]);
    expect(answer?.status).toBe(500);
    expect(await answer?.json()).toEqual({
      error: { code: 'internal', message: 'Internal server error.' },
    });
    expect(stderr.join('')).toContain('request failed: terminating connection');
    expect((await api.orders()).status).toBe(200);
  });

  it('kozou mcp --stdio with `call`: idle connections, and nothing on stdout', async () => {
    const name = `${db.schema}_mcp`;
    await mcpCommand({
      stdio: true,
      config: await configFile(name, [
        'server:',
        '  mcp:',
        '    execution:',
        '      enabled: true',
        `      role: ${role}`,
      ]),
    });
    const { execution } = vi.mocked(startStdioServer).mock.lastCall![1] as { execution: McpExecution };
    onTestFinished(() => (execution.pool as pg.Pool).end());
    const call = () =>
      runInRoleTransaction(
        execution.pool,
        { role, claimsGuc: execution.claimsGuc, claims: {} },
        async (client) => (await client.query('SELECT 1 AS one')).rows,
      );
    const uncaught = await uncaughtDuring(async () => {
      await call();
      await waitForBackend(admin, name, "state = 'idle'");
      expect(await terminateBackends(admin, name)).toBe(1);
      await vi.waitFor(() => expect(losses()).not.toEqual([]));
    });

    expect(uncaught).toEqual([]);
    expect(losses()).toHaveLength(1);
    expect(losses()[0]).toMatch(/^\[kozou mcp\] lost /);
    expect(stdout).toEqual([]);
    expect(await call()).toEqual([{ one: 1 }]);
  });
});

describe('surviveConnectionLoss', () => {
  it('covers a connection that is lost right after it is opened', async () => {
    const server = await startEndingServer();
    onTestFinished(server.close);
    const pool = new pg.Pool({ connectionString: server.url });
    onTestFinished(() => pool.end());
    surviveConnectionLoss(pool, '[test]');
    let thrown: unknown;
    const uncaught = await uncaughtDuring(async () => {
      thrown = await runInRoleTransaction(
        pool,
        { role: 'r', claimsGuc: 'request.jwt.claims', claims: {} },
        async () => undefined,
      ).catch((err: unknown) => err);
    });

    expect(uncaught).toEqual([]);
    expect(String(thrown)).toContain('not queryable');
  });

  it('writes one line for the connections lost together, and another one later', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const pool = new EventEmitter();
      surviveConnectionLoss(pool as pg.Pool, '[test]');
      const lose = () => pool.emit('error', Object.assign(new Error('x'), { code: 'ECONNRESET' }));
      for (let i = 0; i < 10; i += 1) lose();
      expect(losses()).toHaveLength(1);
      vi.advanceTimersByTime(1_000);
      lose();
      expect(losses()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('repeats neither the message nor a code that does not look like one', () => {
    const pool = new EventEmitter();
    surviveConnectionLoss(pool as pg.Pool, '[test]');
    pool.emit('error', Object.assign(new Error('user "me:s3cr3t"'), { code: 'me:s3cr3t' }));
    expect(stderr).toEqual([
      '[test] lost one or more idle database connections; new ones are opened when needed\n',
    ]);
  });
});
