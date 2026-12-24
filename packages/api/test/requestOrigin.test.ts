// The REST server checks the Host and Origin headers of a request, by the rule
// the MCP HTTP server uses. The rule itself is tested in @kozou/core; what is
// tested here is that this server applies it: to every route, before the body
// is read or the database is asked, and only where a request can be answered
// without a token.

import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createApiRequestListener,
  signServiceToken,
  startApiServer,
  type ApiServerHandle,
  type AuthConfig,
  type ConnectionPool,
  type StartApiServerOptions,
} from '../src/index.js';
import { buildResourceLookup } from '../src/schema-lookup.js';
import { col, functionContext, recordingDb, schemaOf } from './helpers.js';

const schema = {
  ...schemaOf([
    {
      name: 'authors',
      columns: [col('id', 'uuid'), col('display_name', 'text')],
      primaryKey: ['id'],
    },
  ]),
  functions: [functionContext('archive_all')],
};

type Reply = { status: number; body: string };

/** Send a request with the headers given as they are: `fetch` does not let a
 *  caller choose the Host header. */
function send(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/authors',
        headers: opts.headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += String(chunk)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/** Write a request as raw text and return the status of the first response.
 *  For shapes Node's client does not send: no Host, an empty one, or a body
 *  that is announced and never sent. */
function sendRaw(port: number, raw: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port }, () => socket.write(raw));
    let text = '';
    socket.on('data', (chunk) => {
      text += String(chunk);
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(text);
      if (match) {
        resolve(Number(match[1]));
        socket.destroy();
      }
    });
    socket.on('error', reject);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error('no response'));
    });
  });
}

const FORBIDDEN_HOST = {
  error: { code: 'forbidden', message: 'Host header is not allowed for this server.' },
};
const FORBIDDEN_ORIGIN = {
  error: { code: 'forbidden', message: 'Origin is not allowed for this server.' },
};

let server: ApiServerHandle | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** Boot a server over a database that answers everything and records it. */
async function boot(
  opts: Partial<StartApiServerOptions> = {},
): Promise<{ port: number; queries: () => number }> {
  const { db, calls } = recordingDb((text) =>
    text.includes('count(*)')
      ? { rows: [{ total: 1 }], rowCount: 1 }
      : { rows: [{ id: 'x', display_name: 'Ada' }], rowCount: 1 },
  );
  server = await startApiServer({ schema, db, host: '127.0.0.1', port: 0, ...opts });
  return { port: server.port, queries: () => calls.length };
}

const JSON_BODY = JSON.stringify({ display_name: 'Ada' });
const ROW = '/authors/00000000-0000-4000-8000-000000000001';

const ROUTES: [string, { method: string; path: string; body?: string }][] = [
  ['the service info', { method: 'GET', path: '/' }],
  ['the OpenAPI document', { method: 'GET', path: '/openapi.json' }],
  ['a list', { method: 'GET', path: '/authors' }],
  ['a row', { method: 'GET', path: ROW }],
  ['a create', { method: 'POST', path: '/authors', body: JSON_BODY }],
  ['an update', { method: 'PATCH', path: ROW, body: JSON_BODY }],
  ['a delete', { method: 'DELETE', path: ROW }],
  ['a function call', { method: 'POST', path: '/rpc/public.archive_all' }],
];

describe('REST server without auth: requests addressed to another name', () => {
  it.each(ROUTES)('refuses %s under another Host, without a query', async (_label, route) => {
    const { port, queries } = await boot();
    const reply = await send(port, {
      ...route,
      headers: { host: `other.example:${port}`, origin: `http://other.example:${port}` },
    });
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual(FORBIDDEN_HOST);
    expect(queries()).toBe(0);
  });

  it.each(ROUTES)('answers %s under its own Host (the control)', async (_label, route) => {
    const { port } = await boot();
    const reply = await send(port, { ...route, headers: { host: `127.0.0.1:${port}` } });
    expect(reply.status).toBeGreaterThanOrEqual(200);
    expect(reply.status).toBeLessThan(300);
  });

  it('refuses a write sent to its own address by a page of another origin', async () => {
    const { port, queries } = await boot();
    for (const origin of ['https://other.example', 'null']) {
      const reply = await send(port, {
        method: 'POST',
        body: JSON_BODY,
        headers: { host: `127.0.0.1:${port}`, origin },
      });
      expect(reply.status, origin).toBe(403);
      expect(JSON.parse(reply.body), origin).toEqual(FORBIDDEN_ORIGIN);
    }
    expect(queries()).toBe(0);
  });

  it('refuses before the body arrives', async () => {
    const { port, queries } = await boot();
    // The announced body never comes, so a server that reads it first does not
    // answer at all.
    const head = (host: string): string =>
      `POST /authors HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 20\r\n\r\n`;
    expect(await sendRaw(port, head('other.example'))).toBe(403);
    expect(queries()).toBe(0);
  });

  it('refuses a request that names no host', async () => {
    const { port, queries } = await boot();
    expect(await sendRaw(port, 'GET /authors HTTP/1.1\r\nHost:\r\n\r\n')).toBe(403);
    expect(await sendRaw(port, 'GET /authors HTTP/1.0\r\n\r\n')).toBe(403);
    expect(queries()).toBe(0);
  });

  it('refuses another Host on a bind-all address too', async () => {
    const { port, queries } = await boot({ host: '0.0.0.0' });
    expect((await send(port, { headers: { host: 'other.example' } })).status).toBe(403);
    expect(queries()).toBe(0);
    expect((await send(port, { headers: { host: `localhost:${port}` } })).status).toBe(200);
  });
});

describe('REST server without auth: requests that keep working', () => {
  it('answers the loopback names, on any port and in any spelling', async () => {
    const { port } = await boot();
    for (const host of [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
      'localhost',
      '[::1]',
      'LOCALHOST:8080',
      'localhost.:8080',
    ]) {
      expect((await send(port, { headers: { host } })).status, host).toBe(200);
    }
  });

  it('answers the name it is bound to, when that is not one of those', async () => {
    // `127.1` is the short form of 127.0.0.1: a specific bind host that works on
    // every machine and is not one of the names above.
    const { port } = await boot({ host: '127.1' });
    expect((await send(port, { headers: { Host: `127.1:${port}` } })).status).toBe(200);
    expect((await send(port, { headers: { Host: 'other.example' } })).status).toBe(403);
  });

  it('answers a client that sends no Origin (curl, the Admin UI server)', async () => {
    const { port } = await boot();
    const reply = await send(port, {
      method: 'POST',
      body: JSON_BODY,
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(reply.status).toBe(201);
    // `fetch` is what the Admin UI server calls this API with.
    expect((await fetch(`http://127.0.0.1:${port}/authors`)).status).toBe(200);
  });

  it('answers a page served from this machine', async () => {
    const { port } = await boot();
    for (const origin of [
      'http://localhost:3333',
      'http://127.0.0.1:5173',
      'http://[::1]:3333',
      'https://localhost',
    ]) {
      const reply = await send(port, {
        method: 'POST',
        body: JSON_BODY,
        headers: { host: `localhost:${port}`, origin },
      });
      expect(reply.status, origin).toBe(201);
    }
  });
});

describe('REST server allowedHosts', () => {
  it('adds the names a proxy forwards, for Host and Origin alike', async () => {
    const { port } = await boot({ allowedHosts: ['api.example.com', 'api.internal:3335'] });
    const write = (host: string, origin?: string): Promise<Reply> =>
      send(port, {
        method: 'POST',
        body: JSON_BODY,
        headers: { host, ...(origin === undefined ? {} : { origin }) },
      });
    expect((await write('api.example.com')).status).toBe(201);
    expect((await write('api.example.com', 'https://api.example.com')).status).toBe(201);
    // Matched on the name alone, so the port in an entry does not narrow it.
    expect((await write('api.internal')).status).toBe(201);
    expect((await write('localhost')).status).toBe(201);
    expect((await write('other.example')).status).toBe(403);
    expect((await write('api.example.com', 'https://other.example')).status).toBe(403);
  });

  it('takes a name outside ASCII, which a browser sends in its xn-- form', async () => {
    const { port } = await boot({ allowedHosts: ['b\u00fccher.example'] });
    const headers = { host: 'xn--bcher-kva.example', origin: 'https://xn--bcher-kva.example' };
    expect((await send(port, { headers })).status).toBe(200);
  });

  it.each([
    ['a URL', 'https://user:s3cr3t-pw@api.example.com', /it is a URL or carries a path/],
    ['no hostname', ':3335', /no hostname can be read from it/],
  ])('refuses to start with %s, and names the entry by its index', async (_label, entry, why) => {
    const attempt = boot({ allowedHosts: ['api.example.com', entry], logPrefix: '[test]' });
    await expect(attempt).rejects.toThrow(why);
    await expect(attempt).rejects.toThrow('[test] allowedHosts[1] is not usable');
    await expect(attempt).rejects.not.toThrow(/s3cr3t/);
  });
});

describe('REST server with auth', () => {
  const secret = 'request-origin-test-secret-0123456789';

  /** A pool whose clients answer every statement, and a count of how many were
   *  taken from it. */
  function fakePool(): { pool: ConnectionPool; taken: () => number } {
    let taken = 0;
    const { db } = recordingDb((text) =>
      text.includes('count(*)')
        ? { rows: [{ total: 1 }], rowCount: 1 }
        : { rows: [{ id: 'x' }], rowCount: 1 },
    );
    const pool: ConnectionPool = {
      connect: async () => {
        taken += 1;
        return { query: db.query, release: () => {} };
      },
    };
    return { pool, taken: () => taken };
  }

  it('checks the headers when a request without a token can be answered (anonRole)', async () => {
    const { pool, taken } = fakePool();
    const { port } = await boot({ pool, auth: { jwt: { secret }, anonRole: 'web_anon' } });
    const refused = await send(port, { headers: { host: 'other.example' } });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toEqual(FORBIDDEN_HOST);
    expect(taken()).toBe(0);
    // The control: the same request under its own name runs as the role.
    expect((await send(port, { headers: { host: 'localhost' } })).status).toBe(200);
    expect(taken()).toBe(1);
  });

  it('follows an anonRole that is set or cleared on the auth object after startup', async () => {
    // The authenticator reads the same object for every request, so the two
    // cannot disagree about whether a request without a token is answered.
    const { pool, taken } = fakePool();
    const auth: AuthConfig = { jwt: { secret } };
    const { port } = await boot({ pool, auth });
    const status = async (host: string): Promise<number> =>
      (await send(port, { headers: { host } })).status;
    expect(await status('other.example')).toBe(401);
    auth.anonRole = 'web_anon';
    expect(await status('other.example')).toBe(403);
    expect(taken()).toBe(0);
    expect(await status('localhost')).toBe(200);
    delete auth.anonRole;
    expect(await status('other.example')).toBe(401);
  });

  it('refuses an unusable allowedHosts entry even when every request needs a token', async () => {
    const { pool } = fakePool();
    const attempt = boot({ pool, auth: { jwt: { secret } }, allowedHosts: [':3335'] });
    await expect(attempt).rejects.toThrow('allowedHosts[0] is not usable');
  });

  it('leaves the headers alone when every request needs a token', async () => {
    const { pool, taken } = fakePool();
    const { port } = await boot({ pool, auth: { jwt: { secret }, allowedRoles: ['app'] } });
    const headers = { host: 'api.example.com', origin: 'https://app.example.com' };
    expect((await send(port, { headers })).status).toBe(401);
    expect(taken()).toBe(0);
    const token = await signServiceToken({ secret, role: 'app' });
    const reply = await send(port, { headers: { ...headers, authorization: `Bearer ${token}` } });
    expect(reply.status).toBe(200);
  });
});

describe('createApiRequestListener', () => {
  it('does not check the headers: the server it is mounted on knows its names', async () => {
    const { db } = recordingDb(() => ({ rows: [{ id: 'x' }], rowCount: 1 }));
    const http = createServer(
      createApiRequestListener({ db, lookup: buildResourceLookup(schema) }),
    );
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = http.address() as { port: number };
      const reply = await send(port, { headers: { host: 'embedder.example' } });
      expect(reply.status).toBe(200);
    } finally {
      await new Promise((resolve) => http.close(resolve));
    }
  });
});

describe('REST server startup line about the accepted names', () => {
  async function bootStderr(opts: Partial<StartApiServerOptions> = {}): Promise<string> {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      await boot({ logPrefix: '[test]', ...opts });
    } finally {
      spy.mockRestore();
    }
    return writes.join('');
  }

  it('lists the names, and says how to add one', async () => {
    const out = await bootStderr({ allowedHosts: ['api.example.com'] });
    expect(out).toContain(
      '[test] accepting requests for the Host names 127.0.0.1, localhost, ::1, api.example.com',
    );
    expect(out).toContain('allowedHosts');
  });

  it('says nothing when the headers are not checked', async () => {
    const out = await bootStderr({
      pool: { connect: async () => Promise.reject(new Error('unused')) },
      auth: { jwt: { secret: 'request-origin-test-secret-0123456789' } },
    });
    expect(out).not.toContain('Host names');
  });
});
