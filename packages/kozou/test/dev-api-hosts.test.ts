// The in-house REST server of `kozou dev` answers the loopback names and the ones
// that `api.allowedHosts` adds. No database: introspection is given, and
// `GET /` asks for no connection.

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { RawIntrospection } from '@kozou/core';

vi.mock('@kozou/introspect', async (original) => ({
  ...(await original<typeof import('@kozou/introspect')>()),
  introspect: async (): Promise<RawIntrospection> => ({
    serverVersion: '16.4',
    introspectedAt: '2026-01-01T00:00:00.000Z',
    schemas: ['public'],
    tables: [],
    views: [],
    enums: [],
    functions: [],
  }),
}));

import { startInhouseApi } from '../src/commands/dev.js';
import { loadConfig, type KozouConfig } from '../src/config.js';

const DATABASE_URL = 'postgres://u:p@127.0.0.1:1/x';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kozou-api-hosts-'));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function configFrom(yaml: string, env: NodeJS.ProcessEnv = {}): Promise<KozouConfig> {
  const file = join(dir, `${randomBytes(4).toString('hex')}.yaml`);
  await writeFile(file, `database:\n  url: ${DATABASE_URL}\n${yaml}`);
  return loadConfig({ path: file, env });
}

/** Start the server and return the status it answers each Host with. */
async function start(config: KozouConfig): Promise<(host: string) => Promise<number>> {
  const api = await startInhouseApi(config, 0);
  onTestFinished(api.close);
  return (host) =>
    new Promise((resolve, reject) => {
      request(api.url, { headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on('error', reject)
        .end();
    });
}

describe('kozou dev: the names its REST server answers', () => {
  it('answers the loopback names only, by default', async () => {
    const status = await start(await configFrom(''));
    expect(await status('127.0.0.1:3335')).toBe(200);
    expect(await status('localhost:3335')).toBe(200);
    expect(await status('api.example.com')).toBe(403);
  });

  it('adds the names of api.allowedHosts', async () => {
    const status = await start(await configFrom('api:\n  allowedHosts: [api.example.com]\n'));
    expect(await status('api.example.com')).toBe(200);
    expect(await status('localhost')).toBe(200);
    expect(await status('other.example')).toBe(403);
  });

  it('takes them from KOZOU_API_ALLOWED_HOSTS, in place of those in the file', async () => {
    const config = await configFrom('api:\n  allowedHosts: [api.example.com]\n', {
      KOZOU_API_ALLOWED_HOSTS: 'tunnel.example.com, api.internal:3335',
    });
    const status = await start(config);
    expect(await status('tunnel.example.com')).toBe(200);
    expect(await status('api.internal')).toBe(200);
    expect(await status('api.example.com')).toBe(403);
  });
});
