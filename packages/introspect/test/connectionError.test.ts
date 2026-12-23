// What a failed connection reports. No database: a stand-in server refuses each
// connection by name, the way PostgreSQL does.

import { createServer, type AddressInfo, type Server } from 'node:net';
import { inspect } from 'node:util';

import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { introspect, KozouIntrospectError } from '../src/index.js';
import { namesAreSafeToQuote } from '../src/connectionString.js';

// `pg` drops up to two characters when it takes the rest for a name, and none
// of what is left may be reported.
const PW = 's3cr3t-pw';
const PART = 'cr3t';

type Startup = { user: string; database: string };

const REFUSALS = {
  '3D000': ({ database }: Startup) => `database "${database}" does not exist`,
  '28P01': ({ user }: Startup) => `password authentication failed for user "${user}"`,
  '28000': ({ user, database }: Startup) =>
    `no pg_hba.conf entry for host "127.0.0.1", user "${user}", database "${database}", no encryption`,
};
type Code = keyof typeof REFUSALS;

let server: Server;
let port: number;
let code: Code;
let asked: Startup[];

beforeEach(async () => {
  code = '3D000';
  asked = [];
  server = createServer((socket) => {
    socket.on('error', () => undefined);
    // The first message: length, protocol version, then names and values.
    socket.once('data', (data: Buffer) => {
      const fields = data.subarray(8).toString().split('\0');
      const value = (name: string): string => fields[fields.indexOf(name) + 1] ?? '';
      const startup = { user: value('user'), database: value('database') };
      asked.push(startup);
      const body = Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${REFUSALS[code](startup)}\0\0`);
      const head = Buffer.from('E\0\0\0\0');
      head.writeInt32BE(body.length + 4, 1);
      socket.end(Buffer.concat([head, body]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  // Where `pg` goes when it finds no host or port in the string.
  vi.stubEnv('PGHOST', '127.0.0.1');
  vi.stubEnv('PGPORT', String(port));
  vi.stubEnv('PGUSER', 'os-user');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

async function failure(connection: string | pg.ClientConfig): Promise<KozouIntrospectError> {
  // Not connected. It shows that the string leads to the stand-in or to a socket
  // that does not exist, and never to a PostgreSQL that happens to be running.
  const { host, port: to } = new pg.Client(
    typeof connection === 'string' ? { connectionString: connection } : connection,
  );
  expect(host.startsWith('/') || (host === '127.0.0.1' && to === port), host).toBe(true);

  const thrown = await introspect({ connection }).then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(thrown).toBeInstanceOf(KozouIntrospectError);
  return thrown as KozouIntrospectError;
}

const withoutReason = (errorCode?: string): string =>
  `Failed to connect to PostgreSQL${errorCode === undefined ? '' : ` (${errorCode})`}. The reason ` +
  'is left out because it can repeat part of the connection string, which may not have the form ' +
  'postgres://user:password@host:5432/database?name=value&name=value. Check the scheme and the ' +
  'separators, and percent-encode characters such as "/", "?", "#", "@", "&", "=" and ":" in the ' +
  'user name, the password and the values.';

function expectNothingQuoted(err: KozouIntrospectError, errorCode?: string): void {
  expect(err.message).toBe(withoutReason(errorCode));
  expect(err.pgErrorCode).toBe(errorCode);
  expect(inspect(err, { showHidden: true, depth: Infinity })).not.toContain(PART);
}

describe('a connection string that pg takes part of the password from for a name', () => {
  it.each<[label: string, connection: () => string | pg.ClientConfig]>([
    ['no scheme', () => `user:${PW}@db.example:5432/app`],
    ['no slashes', () => `postgres:user:${PW}@db.example/app`],
    ['one slash', () => `postgres:/user:${PW}@db.example/app`],
    ['a JDBC prefix', () => `jdbc:postgresql://user:${PW}@db.example/app`],
    // Everything before the "/" reads as a host and a port.
    ['a "/" in the password', () => `postgres://127.0.0.1:${port}/${PW}@db.example/app`],
    ['"&" for the "?"', () => `postgres://127.0.0.1:${port}/app&password=${PW}`],
    ['"?" for a "&"', () => `postgres://127.0.0.1:${port}/app?user=me?password=${PW}`],
    ['";" for a "&"', () => `postgres://127.0.0.1:${port}/app?user=me;password=${PW}`],
    ['";" for the ":"', () => `postgres://user;${PW}@127.0.0.1:${port}/app`],
    ['no scheme, in a client config', () => ({ connectionString: `user:${PW}@db.example/app` })],
  ])('is still tried, and the refusal is not quoted: %s', async (_label, connection) => {
    for (const refusal of ['3D000', '28000'] as const) {
      code = refusal;
      const err = await failure(connection());
      expect(JSON.stringify(asked.at(-1))).toContain(PART);
      expectNothingQuoted(err, refusal);
    }
    expect(asked).toHaveLength(2);
  });

  it.each([
    ['only the scheme and its colon left off', `//user:${PW}@db.example/app`],
    ['"&" for the "?" after the host', `postgres://%2Fnowhere%2Fkozou-test&password=${PW}`],
    ['"?" for a "&"', `postgres://127.0.0.1/app?host=/nowhere/kozou-test?password=${PW}`],
    ['a "/" for the ":" of a socket URL', `socket://user/${PW}@/nowhere/kozou-test?db=app`],
  ])('is not quoted by an error from Node.js either: %s', async (_label, connection) => {
    expect(new pg.Client(connection).host).toContain(PART);
    expectNothingQuoted(await failure(connection), 'ENOENT');
  });

  // `pg` refuses these when it reads them, before there is a connection.
  it.each([
    [`postgres://127.0.0.1/app?sslnegotiation=postgres?password=${PW}`, undefined],
    [`postgres://127.0.0.1/app?sslrootcert=/nowhere/ca.pem?password=${PW}`, 'ENOENT'],
  ])('is not quoted by an error from pg either: %s', async (connection, errorCode) => {
    expect(() => new pg.Client(connection)).toThrow(PART);
    const err = await introspect({ connection }).catch((thrown: unknown) => thrown);
    expect(err).toBeInstanceOf(KozouIntrospectError);
    expectNothingQuoted(err as KozouIntrospectError, errorCode);
    expect(asked).toHaveLength(0);
  });
});

describe('a connection string that reads as it was meant', () => {
  it.each<[connection: () => string | pg.ClientConfig, code: Code, reason: string]>([
    [() => `postgres://user:${PW}@127.0.0.1:${port}/app`, '3D000', 'database "app" does not exist'],
    [
      () => `postgresql://user:${PW}@127.0.0.1:${port}/app?application_name=a%40b`,
      '28P01',
      'password authentication failed for user "user"',
    ],
    [
      () => `postgres://user:a%2Fb@c%3Fd@127.0.0.1:${port}/my-app`,
      '28000',
      'no pg_hba.conf entry for host "127.0.0.1", user "user", database "my-app", no encryption',
    ],
    [() => 'postgres:///app', '3D000', 'database "app" does not exist'],
    [() => '', '3D000', 'database "os-user" does not exist'],
    [
      () => ({ host: '127.0.0.1', port, user: 'user', password: PW, database: 'a@b' }),
      '3D000',
      'database "a@b" does not exist',
    ],
  ])('keeps the reason and the cause (%#)', async (connection, refusal, reason) => {
    code = refusal;
    const err = await failure(connection());
    expect(err.message).toBe(`Failed to connect to PostgreSQL: ${reason}`);
    expect(err.pgErrorCode).toBe(refusal);
    expect((err.cause as Error).message).toBe(reason);
  });

  it.each([
    ['/nowhere/kozou-test app', '/nowhere/kozou-test'],
    ['/nowhere/kozou-test@16 app', '/nowhere/kozou-test@16'],
    ['socket:/nowhere/kozou-test?db=app', '/nowhere/kozou-test'],
    [`socket://user:${PW}@/nowhere/kozou-test?db=app`, '/nowhere/kozou-test'],
  ])('keeps the path of a socket that is not there: %s', async (connection, directory) => {
    const err = await failure(connection);
    expect(err.message).toContain(`ENOENT ${directory}/.s.PGSQL.${port}`);
    expect((err.cause as Error).message).toContain(`ENOENT ${directory}/.s.PGSQL.${port}`);
  });

  it('keeps an error from pg about a parameter as it is', async () => {
    const connection = `postgres://user:${PW}@127.0.0.1/app?sslnegotiation=maybe`;
    await expect(introspect({ connection })).rejects.toThrow(/^Invalid sslnegotiation value: "maybe"/);
  });
});

// The advice in the message. In the name of the database it would be wrong.
it('pg decodes the parts that the message says to percent-encode, and not the database', () => {
  const encoded = encodeURIComponent('/?#@&=:');
  const client = new pg.Client(
    `postgres://u${encoded}:p${encoded}@db.example/app%40x?host=h${encoded}`,
  );
  expect([client.user, client.password, client.host, client.database]).toEqual([
    'u/?#@&=:',
    'p/?#@&=:',
    'h/?#@&=:',
    'app%40x',
  ]);
});

// `pg` looks these up in DNS or on a socket, so they are not tried.
describe('namesAreSafeToQuote', () => {
  it.each([
    'postgres://db.example',
    'postgres://user:pw@db.example/',
    'POSTGRES://user:pw@db.example/app',
    'pg://user:pw@db.example/app',
    'postgres://user:p@w&p=w; p,w\\:1@db.example/app',
    'postgres://user%40example.com@db.example/app',
    'postgres://db.example/app?password=p?w=1&user=user',
    'postgres://user:pw@db.example/app_1-$\u00e9',
    'postgres://user:pw@[::1]:5432/app?sslmode=require&options=-c%20search_path%3Dx',
    'postgres://user:pw@db.example/app?host=/cloudsql/project:region:instance',
    'postgres://%2Fvar%2Frun%2Fpostgresql/app',
    '/cloudsql/project:region:instance app',
    'socket:/var/run/postgresql?db=app',
  ])('is true for %s', (connection) => {
    expect(namesAreSafeToQuote(connection)).toBe(true);
  });

  it.each([
    'User_1:pw@db.example/app',
    'postgres//user:pw@db.example/app',
    'postgres:///user:pw',
    'postgres://db.example&password=pw',
    // The host is `user`, and the port is the password or the start of it.
    'postgres://user:12/pw@db.example/app',
    'postgres://user:12#pw@db.example/app',
    'postgres://user:12?pw@db.example/app',
    'postgres://user:12/db.example/app',
    'postgres://user:12#db.example/app',
    'postgres://user:12?db.example/app',
    'postgres://user:12?db.example',
    'postgres://user:12?db.example/app?sslmode=disable',
    // The database is the rest of the password and the host.
    'postgres://user:12/pw;db.example',
    'postgres://user:12/pw db.example',
    'postgres://user:12/pw\\db.example',
    // Another character for the "&" or the ":".
    'postgres://db.example/app?user=user?password=pw',
    'postgres://db.example/app?user=user;password=pw',
    'postgres://db.example/app?user=user,password=pw',
    'postgres://db.example/app?user=user password=pw',
    'postgres://user@pw@db.example/app',
    'postgres://user\\pw@db.example/app',
    'postgres://user pw@db.example/app',
    'postgres://user~pw@db.example/app',
    'postgres://user+p:w@db.example/app',
    'postgres://user$p:w@db.example/app',
    'postgres://db.example/app?password=p@w',
    // `pg` takes the two for the name of one host.
    'postgres://user:pw@db1.example,db2.example/app',
    'socket:/var/run/postgresql?db=app?password=pw',
    'socket://user:p@/w@/var/run/postgresql?db=app',
    'host=db.example password=pw dbname=app',
    '/var/run/postgresql password=pw',
    ' postgres://user:pw@db.example/app',
    '/user:pw@db.example/app',
    'socket:/user:pw@db.example/app',
    'app',
  ])('is false for %s', (connection) => {
    expect(namesAreSafeToQuote(connection)).toBe(false);
  });
});
