// @vitest-environment node
//
// The built server, over HTTP. There is no database behind it, so a request
// that gets past the name check fails while the schema is read: 500 means
// "answered", 403 means "refused before the schema was read".
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILD_ENTRY = resolve(packageRoot, 'build/index.js');
// Same rule as build.test.ts: skipped locally without a build, never in CI.
const skip = !process.env.CI && !existsSync(BUILD_ENTRY);

function launch(env: Record<string, string>) {
  return spawn(process.execPath, [BUILD_ENTRY], {
    cwd: packageRoot,
    env: { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe.skipIf(skip)('the names the built Admin UI answers to', () => {
  let child: ReturnType<typeof launch>;
  let port: number;

  beforeAll(async () => {
    child = launch({
      // Loopback, spelled in a way that only the bind host accounts for.
      HOST: '127.1',
      ORIGIN: 'https://admin.example.com',
      KOZOU_UI_ALLOWED_HOSTS: 'kozou, admin.internal:3333',
    });
    port = await new Promise<number>((found, failed) => {
      let out = '';
      const read = (chunk: Buffer): void => {
        out += chunk.toString();
        const listening = /Listening on http:\/\/[^\s]*:(\d+)/.exec(out);
        if (listening) found(Number(listening[1]));
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('exit', () => failed(new Error(`the server did not start: ${out}`)));
    });
  }, 30_000);

  afterAll(() => {
    child?.kill('SIGKILL');
  });

  const status = (host: string, path = '/', headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<number>((done, failed) => {
      request({ host: '127.0.0.1', port, path, method, headers: { host, ...headers } }, (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      })
        .on('error', failed)
        .end();
    });

  it.each(['localhost', '127.0.0.1:3333', '127.1', 'admin.example.com', 'kozou:3333', 'admin.internal'])(
    'answers %s',
    async (host) => {
      expect(await status(host)).toBe(500);
    },
  );

  it.each([
    '/',
    '/tables/public.orders',
    '/tables/public.orders/__data.json',
    '/tables/public.orders/1',
    '/views/public.recent_orders',
    '/relation-options?resource=public.orders',
    '/no/such/page',
  ])('refuses GET %s under another name', async (path) => {
    expect(await status('other.example', path)).toBe(403);
    // What a proxy header says does not stand in for the Host header.
    expect(await status('other.example', path, { 'x-forwarded-host': 'localhost' })).toBe(403);
  });

  it('refuses an Origin that names another host', async () => {
    expect(await status('localhost', '/', { origin: 'https://other.example' })).toBe(403);
    expect(await status('localhost', '/', { origin: 'https://admin.example.com' })).toBe(500);
  });

  it.each(['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'])('refuses %s under another name', async (method) => {
    // With the UI's own Origin, because SvelteKit answers a write without it
    // with a 403 of its own, under any name.
    const own = { origin: 'https://admin.example.com' };
    expect(await status('localhost', '/tables/public.orders', own, method)).toBe(500);
    expect(await status('other.example', '/tables/public.orders', own, method)).toBe(403);
  });

  it('does not start with an entry that names no host', async () => {
    const bad = launch({ KOZOU_UI_ALLOWED_HOSTS: 'https://user:s3cr3t-pw@admin.example' });
    onTestFinished(() => void bad.kill('SIGKILL'));
    let err = '';
    bad.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    const code = await new Promise((done) => bad.on('close', done));
    expect(code).not.toBe(0);
    expect(err).toContain('KOZOU_UI_ALLOWED_HOSTS: allowedHosts[0] is not usable');
    expect(err).not.toContain('s3cr3t-pw');
  });
});
