// What `kozou dev` and `kozou mcp` write when PostgreSQL refuses a connection after
// startup. No database: introspection is given, and a stand-in server accepts or
// refuses each connection of the command's own pool, the way PostgreSQL does.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildSchemaContext, type RawIntrospection } from '@kozou/core';
import { hsToken } from '@kozou/test-utils';

const raw: RawIntrospection = {
  serverVersion: '16.4',
  introspectedAt: '2026-01-01T00:00:00.000Z',
  schemas: ['public'],
  tables: [],
  views: [],
  enums: [],
  functions: [
    {
      schema: 'public',
      name: 'ping',
      argumentSignature: '',
      arguments: [],
      returns: { kind: 'void', typeName: 'void', returnsSet: false },
      volatility: 'volatile',
      security: 'invoker',
      owner: { oid: 10, name: 'owner' },
      publicExecute: true,
      searchPath: null,
      comment: '@expose: rpc public',
    },
  ],
};

vi.mock('@kozou/introspect', async (original) => ({
  ...(await original<typeof import('@kozou/introspect')>()),
  introspect: async () => raw,
}));

// `mcpCommand` hands its pool to the transport. This keeps the transport out and
// the pool in reach.
vi.mock('@kozou/mcp', async (original) => ({
  ...(await original<typeof import('@kozou/mcp')>()),
  startStdioServer: vi.fn(async () => undefined),
}));

import { callTool, startStdioServer, type McpExecution } from '@kozou/mcp';
import { startInhouseApi } from '../src/commands/dev.js';
import { mcpCommand } from '../src/commands/mcp.js';
import { openPool } from '../src/commands/pool.js';
import { loadConfig } from '../src/config.js';

const PW = 's3cr3t-pw';
const JWT_SECRET = 'pool-test-secret';

type Startup = { user: string; database: string };

const REFUSALS = {
  '28P01': ({ user }: Startup) => `password authentication failed for user "${user}"`,
  '3D000': ({ database }: Startup) => `database "${database}" does not exist`,
  '42501': ({ database }: Startup) => `permission denied for database "${database}"`,
};

let server: Server;
let port: number;
/** How the next connection is refused, if it is. */
let refusal: keyof typeof REFUSALS | undefined;
/** What the function fails with, if it does. */
let raised: string | undefined;
let asked: Startup[];
let dir: string;
let stderr: string[];
/** What a test opened. The server cannot close before the connections to it do. */
let opened: (() => Promise<void>)[];

const message = (type: string, body: Buffer | string = ''): Buffer => {
  const head = Buffer.from(`${type}\0\0\0\0`);
  head.writeInt32BE(Buffer.byteLength(body) + 4, 1);
  return Buffer.concat([head, Buffer.from(body)]);
};
const READY = message('Z', 'I');

function answerQueries(socket: Socket): void {
  socket.write(Buffer.concat([message('R', Buffer.alloc(4)), READY]));
  socket.on('data', (data: Buffer) => {
    if (raised !== undefined && data.includes('ping')) {
      socket.write(Buffer.concat([message('E', `SERROR\0VERROR\0CP0001\0M${raised}\0\0`), READY]));
    } else if (data[0] === 'Q'.charCodeAt(0)) {
      socket.write(Buffer.concat([message('C', 'SELECT 0\0'), READY]));
    } else if (data.subarray(-5).equals(message('S'))) {
      const parsed = [message('1'), message('2'), message('n')];
      socket.write(Buffer.concat([...parsed, message('C', 'SELECT 0\0'), READY]));
    }
  });
}

beforeEach(async () => {
  refusal = undefined;
  raised = undefined;
  asked = [];
  opened = [];
  server = createServer((socket) => {
    socket.on('error', () => undefined);
    // The first message: length, protocol version, then names and values.
    socket.once('data', (data: Buffer) => {
      const fields = data.subarray(8).toString().split('\0');
      const value = (name: string): string => fields[fields.indexOf(name) + 1] ?? '';
      const startup = { user: value('user'), database: value('database') };
      asked.push(startup);
      if (refusal === undefined) return answerQueries(socket);
      const reason = REFUSALS[refusal](startup);
      socket.end(message('E', `SFATAL\0VFATAL\0C${refusal}\0M${reason}\0\0`));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  vi.stubEnv('PGSSLMODE', 'disable');
  // For a URL that names no user.
  vi.stubEnv('PGUSER', 'os-user');
  dir = await mkdtemp(join(tmpdir(), 'kozou-pool-'));
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => stderr.push(String(chunk)) > 0);
});

afterEach(async () => {
  await Promise.all(opened.map((close) => close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

async function configFile(url: string, more: object = {}): Promise<string> {
  const file = join(dir, 'kozou.config.yaml');
  // JSON is YAML too.
  await writeFile(file, JSON.stringify({ database: { url }, ...more }));
  return file;
}

async function callOverRest(url: string, more: object = {}): Promise<unknown> {
  const config = await loadConfig({ path: await configFile(url, more), env: {} });
  const api = await startInhouseApi(config, 0);
  opened.push(api.close);
  stderr = [];
  const token = hsToken(
    { role: 'app', exp: Math.floor(Date.now() / 1000) + 600 },
    { secret: JWT_SECRET },
  );
  const response = await fetch(`${api.url}/rpc/public.ping`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  return [response.status, await response.text()];
}

async function callOverMcp(url: string): Promise<unknown> {
  const mcp = { execution: { enabled: true, role: 'app' } };
  await mcpCommand({ stdio: true, config: await configFile(url, { server: { mcp } }) });
  const { execution } = vi.mocked(startStdioServer).mock.lastCall![1] as { execution: McpExecution };
  opened.push(() => (execution.pool as pg.Pool).end());
  stderr = [];
  const result = await callTool({ function: 'public.ping' }, await buildSchemaContext({ raw }), execution);
  return [result.isError === true, (result.content[0] as { text: string }).text];
}

const restError = (status: number, code: string, text: string): unknown => [
  status,
  JSON.stringify({ error: { code, message: text } }),
];
const REST = {
  worked: [204, ''],
  failed: restError(500, 'internal', 'Internal server error.'),
  denied: restError(403, 'forbidden', 'Permission denied.'),
};

const withoutReason = (code: string): string =>
  `Failed to connect to PostgreSQL (${code}). The reason is left out because it can repeat part of ` +
  'the connection string, which may not have the form ' +
  'postgres://user:password@host:5432/database?name=value&name=value. Check the scheme and the ' +
  'separators, and percent-encode characters such as "/", "?", "#", "@", "&", "=" and ":" in the ' +
  'user name, the password and the values.';

describe.each([
  {
    command: 'kozou dev',
    call: callOverRest,
    prefix: '[kozou dev] api request failed: ',
    queryPrefix: '[kozou dev] api request failed: ',
    ...REST,
    logsDenied: true,
  },
  {
    command: 'kozou dev with auth',
    call: (url: string) =>
      callOverRest(url, { auth: { jwt: { secret: JWT_SECRET }, allowedRoles: ['app'] } }),
    prefix: '[@kozou/api] request failed: ',
    // The role is assumed by then, so the request handler writes it.
    queryPrefix: '[kozou dev] api request failed: ',
    ...REST,
    logsDenied: true,
  },
  {
    command: 'kozou mcp with `call`',
    call: callOverMcp,
    prefix: '[kozou mcp call] public.ping failed: ',
    queryPrefix: '[kozou mcp call] public.ping failed: ',
    worked: [false, expect.stringContaining('"ok":')],
    failed: [true, 'The function call failed.'],
    denied: [true, 'Permission denied.'],
    logsDenied: false,
  },
])('$command', ({ call, prefix, queryPrefix, worked, failed, denied, logsDenied }) => {
  // `pg` takes the password for a part of the user, and of the database.
  const misreadUser = () => `postgres://127.0.0.1:${port}/app?user=me?password=${PW}`;
  const misreadDatabase = () => `postgres://127.0.0.1:${port}/app&password=${PW}`;

  it.each([
    ['28P01', misreadUser],
    ['3D000', misreadDatabase],
  ] as const)('does not repeat a password that pg took for a name: %s', async (code, url) => {
    refusal = code;
    expect(await call(url())).toEqual(failed);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked)).toContain(PW);
    expect(stderr).toEqual([`${prefix}${withoutReason(code)}\n`]);
  });

  it('answers a missing privilege as before', async () => {
    refusal = '42501';
    expect(await call(misreadDatabase())).toEqual(denied);
    expect(JSON.stringify(asked)).toContain(PW);
    expect(stderr).toEqual(logsDenied ? [`${prefix}${withoutReason('42501')}\n`] : []);
  });

  it('keeps the reason for a connection string that reads as it was meant', async () => {
    refusal = '28P01';
    expect(await call(`postgres://user:${PW}@127.0.0.1:${port}/app`)).toEqual(failed);
    expect(stderr).toEqual([`${prefix}password authentication failed for user "user"\n`]);
  });

  it('works with a connection string that only might be misread', async () => {
    expect(await call(misreadUser())).toEqual(worked);
    expect(stderr).toEqual([]);
  });

  it('reports a failed query as before', async () => {
    raised = 'out of stock';
    expect(await call(misreadUser())).toEqual(failed);
    expect(stderr).toEqual([`${queryPrefix}out of stock\n`]);
  });
});

describe('the client of a pool whose connection string may be misread', () => {
  function newClient(): pg.Client {
    const pool = openPool(`postgres://127.0.0.1:${port}/app?user=me?password=${PW}`);
    opened.push(() => pool.end());
    return new (pool as unknown as { Client: typeof pg.Client }).Client(pool.options);
  }

  it('leaves the reason out without a callback too', async () => {
    refusal = '28P01';
    await expect(newClient().connect()).rejects.toMatchObject({
      message: withoutReason('28P01'),
      code: '28P01',
      severity: 'FATAL',
    });
  });

  it('passes itself to the callback, as pg does', async () => {
    const client = newClient();
    opened.push(() => client.end());
    const args = await new Promise((resolve) => {
      client.connect((...given: unknown[]) => resolve(given));
    });
    expect(args).toEqual([null, client]);
  });
});
