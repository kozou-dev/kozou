// What the operator actually reads when a command dies. The regression these
// cover: for the schema path a KozouConfigError's message is only a count, so a
// CLI that printed the message alone told the operator that something was wrong
// and nothing about what.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { formatCliError } from '../src/cli-error.js';
import { KozouConfigError, loadConfig } from '../src/config.js';

async function writeConfig(lines: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kozou-cli-error-'));
  const file = join(dir, 'kozou.config.yaml');
  await writeFile(file, [...lines, ''].join('\n'), 'utf8');
  return file;
}

describe('formatCliError', () => {
  it('prints every issue the error carries, under the message', () => {
    const err = new KozouConfigError('Invalid kozou config: 2 issue(s)', null, [
      { path: 'server.mcp.http.port', message: 'Too big: expected number to be <=65535' },
      { path: 'database.url', message: 'Required' },
    ]);
    expect(formatCliError(err)).toBe(
      [
        'Invalid kozou config: 2 issue(s)',
        '  server.mcp.http.port — Too big: expected number to be <=65535',
        '  database.url — Required',
      ].join('\n'),
    );
  });

  it('reports the config file as where the config was loaded from', () => {
    const err = new KozouConfigError('Invalid kozou config: 1 issue(s)', '/srv/kozou.config.yaml', [
      { path: 'database.url', message: 'Required' },
    ]);
    const out = formatCliError(err);
    // Last line, and phrased as provenance: environment variables feed the same
    // validation, so this must not read as "the mistake is in this file".
    expect(out.split('\n').at(-1)).toBe('loaded from: /srv/kozou.config.yaml');
  });

  it('omits the location when nothing identifiable fed the config', () => {
    const err = new KozouConfigError('Invalid KOZOU_MCP_HTTP_ENABLED: …', null, []);
    expect(formatCliError(err)).toBe('Invalid KOZOU_MCP_HTTP_ENABLED: …');
  });

  it('names the environment variables that fed the config, next to the file', () => {
    // Without this the operator is sent to a file whose contents refute the
    // message: it says `enabled: true`, the env var turned the endpoint off.
    const err = new KozouConfigError(
      'Invalid kozou config: 1 issue(s)',
      '/srv/kozou.config.yaml',
      [{ path: 'server.mcp.http.auth', message: 'auth is set while the endpoint is disabled' }],
      ['KOZOU_MCP_HTTP_ENABLED'],
    );
    expect(formatCliError(err).split('\n').at(-1)).toBe(
      'loaded from: /srv/kozou.config.yaml, with values from KOZOU_MCP_HTTP_ENABLED',
    );
  });

  it('reports the environment alone when there is no file (the container case)', () => {
    const err = new KozouConfigError(
      'Invalid kozou config: 1 issue(s)',
      null,
      [{ path: 'auth.jwt.algorithms.0', message: 'Invalid option: expected one of "HS256"|"RS256"' }],
      ['KOZOU_JWT_SECRET', 'KOZOU_JWT_ALGORITHMS'],
    );
    expect(formatCliError(err).split('\n').at(-1)).toBe(
      'loaded from: the environment (KOZOU_JWT_SECRET, KOZOU_JWT_ALGORITHMS)',
    );
  });

  it('keeps an issue whose message is empty, and prints no dangling separator', () => {
    // `'anything'.includes('')` is true, so the dedupe below would have dropped
    // this issue and left the operator with the count alone.
    const err = new KozouConfigError('Invalid kozou config: 1 issue(s)', null, [
      { path: 'database.url', message: '' },
    ]);
    expect(formatCliError(err)).toBe('Invalid kozou config: 1 issue(s)\n  database.url');
  });

  it('prints a pathless issue as its message alone', () => {
    const err = new KozouConfigError('Invalid kozou config: 1 issue(s)', null, [
      { path: '', message: 'Required' },
    ]);
    expect(formatCliError(err)).toBe('Invalid kozou config: 1 issue(s)\n  Required');
  });

  it('does not repeat an issue the message already states', () => {
    // Several error sites duplicate their detail into the message so consumers
    // that only report the message stay useful; printing both would stutter.
    const detail = 'KOZOU_UI_CLAIMS must be a JSON object, e.g. {"tenant_id":"acme"}.';
    const err = new KozouConfigError(`Invalid kozou config: ${detail}`, null, [
      { path: 'auth.ui.claims', message: detail },
    ]);
    expect(formatCliError(err)).toBe(`Invalid kozou config: ${detail}`);
  });

  it('passes an ordinary Error through as its message', () => {
    expect(formatCliError(new Error('connection refused'))).toBe('connection refused');
  });

  it('stringifies a non-Error throw rather than printing nothing', () => {
    expect(formatCliError('plain string')).toBe('plain string');
    expect(formatCliError(undefined)).toBe('undefined');
  });
});

describe('formatCliError on the errors loadConfig actually throws', () => {
  it('turns "N issue(s)" into something the operator can act on', async () => {
    // The reproduction from the report: a port the schema refuses. Before this,
    // the whole message was "Invalid kozou config: 1 issue(s)".
    const file = await writeConfig([
      'database:',
      '  url: postgres://u:p@db:5432/app',
      'server:',
      '  mcp:',
      '    http:',
      '      port: 99999',
    ]);

    let thrown: unknown;
    try {
      await loadConfig({ path: file, env: {} });
    } catch (err) {
      thrown = err;
    }
    const out = formatCliError(thrown);
    expect(out).toContain('Invalid kozou config: 1 issue(s)');
    expect(out).toContain('server.mcp.http.port');
    expect(out).toContain('65535');
    expect(out).toContain(`loaded from: ${file}`);
  });

  it('names DATABASE_URL when no url reached the loader at all', async () => {
    // The first error a new adopter meets: no `database` block, no env var. The
    // schema's own message must be what they read — before, the `database`
    // section had no prefault, so it failed at the object level and printed
    // "expected object, received undefined" with DATABASE_URL never mentioned.
    const file = await writeConfig(['server:', '  ui:', '    port: 3333']);
    let thrown: unknown;
    try {
      await loadConfig({ path: file, env: {} });
    } catch (err) {
      thrown = err;
    }
    const out = formatCliError(thrown);
    expect(out).toContain('database.url — database.url is required (set DATABASE_URL');
  });

  it('does not call a present-but-wrong url "required"', async () => {
    const file = await writeConfig(['database:', '  url: [a, b]']);
    let thrown: unknown;
    try {
      await loadConfig({ path: file, env: {} });
    } catch (err) {
      thrown = err;
    }
    const out = formatCliError(thrown);
    expect(out).toContain('database.url — database.url must be a connection string');
    expect(out).not.toContain('is required');
  });

  it('never attributes an environment fault to the config file', async () => {
    const file = await writeConfig(['database:', '  url: postgres://u:p@db:5432/app']);

    let thrown: unknown;
    try {
      await loadConfig({ path: file, env: { KOZOU_MCP_HTTP_ENABLED: 'yes' } });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(KozouConfigError);
    // The file was read (it is where database.url came from) but says nothing
    // about this variable, so pointing at it sends the operator to the wrong
    // place — including through the location line this formatter now prints.
    expect((thrown as KozouConfigError).filePath).toBeNull();
    const out = formatCliError(thrown);
    expect(out).toContain('KOZOU_MCP_HTTP_ENABLED');
    expect(out).not.toContain('loaded from:');
    expect(out).not.toContain(file);
  });
});

describe('the CLI entry point, run as a process', () => {
  // cli.ts is a process-exit shell with no harness of its own (vitest coverage
  // excludes it). Asserting on its *source* — that it mentions formatCliError,
  // that it lacks the old expression — proved worthless: printing only the first
  // line of the formatted text, wrapping the message in String(), or a prettier
  // reflow all satisfy such assertions while restoring the original defect. So
  // run the thing and read its stderr instead. That also covers the two
  // properties no source check can see: the channel and the exit code.
  //
  // Runs the TypeScript entry point through tsx rather than dist/cli.js: a stale
  // build would otherwise fail (or pass) for reasons that have nothing to do
  // with the working tree.
  const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

  function runInspect(config: string, extraEnv: NodeJS.ProcessEnv = {}) {
    return spawnSync(process.execPath, ['--import', 'tsx', CLI, 'inspect', '--config', config], {
      encoding: 'utf8',
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, DATABASE_URL: '', ...extraEnv },
    });
  }

  it('prints the issue paths and reasons, on stderr, exit 1', async () => {
    const file = await writeConfig([
      'database:',
      '  url: postgres://u:p@db:5432/app',
      'server:',
      '  mcp:',
      '    http:',
      '      port: 99999',
    ]);
    const run = runInspect(file);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Invalid kozou config: 1 issue(s)');
    expect(run.stderr).toContain('server.mcp.http.port');
    expect(run.stderr).toContain('65535');
    expect(run.stderr.trimEnd().split('\n').at(-1)).toBe(`loaded from: ${file}`);
  });

  // Issue #299. The config schema passes both OAuth URLs through as strings, so
  // the refusal comes from @kozou/mcp at startup — which is where it has to be
  // proved not to print the credential. A regression here does not fail fast:
  // the server would start, print the URL in its startup line, and serve it in
  // the metadata, so the run is bounded and killed instead.
  describe('a credential in the OAuth URLs (`kozou mcp --http`)', () => {
    const PASSWORD = 'hunter2';

    function runMcpHttp(config: string) {
      return spawnSync(
        process.execPath,
        ['--import', 'tsx', CLI, 'mcp', '--http', '--port', '0', '--config', config],
        {
          encoding: 'utf8',
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { ...process.env, DATABASE_URL: '' },
          timeout: 15_000,
        },
      );
    }

    async function oauthConfig(
      resource: string,
      issuer: string,
      key = 'secret: cli-error-test-secret-0123456789abcdef',
    ): Promise<string> {
      return writeConfig([
        'database:',
        '  url: postgres://u:p@db:5432/app',
        'server:',
        '  mcp:',
        '    http:',
        '      auth:',
        `        resource: ${resource}`,
        '        authorizationServers:',
        `          - ${issuer}`,
        '        jwt:',
        `          ${key}`,
      ]);
    }

    // It used to be found only once the server was listening, by a rejection
    // that nothing caught, and Node.js printed the whole line of the key.
    it('refuses a jwt.publicKey that cannot be one without printing it, exit 1', async () => {
      const run = runMcpHttp(
        await oauthConfig(
          'https://mcp.example.com/mcp',
          'https://as.example.com',
          `publicKey: ${PASSWORD}`,
        ),
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('@kozou/mcp auth: jwt.publicKey is neither a PEM public key nor JSON');
      expect(run.stderr).not.toContain('listening');
      expect(run.stderr + run.stdout).not.toContain(PASSWORD);
    });

    it('refuses one in auth.resource without printing it, exit 1', async () => {
      const run = runMcpHttp(
        await oauthConfig(`https://user:${PASSWORD}@mcp.example.com/mcp`, 'https://as.example.com'),
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('auth.resource must not carry userinfo');
      expect(run.stderr + run.stdout).not.toContain(PASSWORD);
    });

    it('refuses one in auth.authorizationServers without printing it, exit 1', async () => {
      const run = runMcpHttp(
        await oauthConfig('https://mcp.example.com/mcp', `https://user:${PASSWORD}@as.example.com`),
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('auth.authorizationServers[0] must not carry userinfo');
      expect(run.stderr + run.stdout).not.toContain(PASSWORD);
    });

    // Issue #304: an issuer identifier has no query or fragment, and a
    // regression would publish either in the metadata.
    it.each([
      ['a query', `https://as.example.com/realms/kozou?token=${PASSWORD}`],
      ['a fragment', `https://as.example.com/realms/kozou#${PASSWORD}`],
    ])('refuses %s in auth.authorizationServers without printing it, exit 1', async (_label, issuer) => {
      const run = runMcpHttp(await oauthConfig('https://mcp.example.com/mcp', issuer));
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(
        'auth.authorizationServers[0] must not carry a query or fragment',
      );
      expect(run.stderr + run.stdout).not.toContain(PASSWORD);
    });
  });

  // Issue #303. Both refusals come from the config check, so `kozou inspect`
  // reaches them with no database; the run proves what reaches stderr, from a
  // file and from the environment variable that feeds the same check.
  describe('a credential in a value the config check refuses (`kozou inspect`)', () => {
    const DB = ['database:', '  url: postgres://u:p@db:5432/app'];
    const httpConfig = (lines: string[]): Promise<string> =>
      writeConfig([...DB, 'server:', '  mcp:', '    http:', ...lines]);

    it.each([
      ['a token in the query', 'https://mcp.example.com/mcp?token=s3cr3t-token', 's3cr3t-token'],
      // No `@` after it, so the password reads as a port and there is no
      // userinfo to refuse first.
      ['a password that reads as a port', 'https://user:40961/mcp?t=1', '40961'],
    ])('refuses an advertisedUrl with %s without printing it, exit 1', async (_label, url, secret) => {
      const run = runInspect(await httpConfig([`      advertisedUrl: "${url}"`]));
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('advertisedUrl must not carry a query or fragment');
      expect(run.stderr + run.stdout).not.toContain(secret);
    });

    it('refuses one from KOZOU_MCP_HTTP_ADVERTISED_URL without printing it, exit 1', async () => {
      const run = runInspect(await writeConfig(DB), {
        KOZOU_MCP_HTTP_ADVERTISED_URL: 'https://mcp.example.com/mcp?token=s3cr3t-token',
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('advertisedUrl must not carry a query or fragment');
      expect(run.stderr + run.stdout).not.toContain('s3cr3t-token');
    });

    // With no scheme, what comes before the first colon can parse as the protocol.
    it('refuses an advertisedUrl with a user name and no scheme without printing it, exit 1', async () => {
      const url = 's3cr3t-user:s3cr3t-pw@mcp.example.com/mcp';
      for (const run of [
        runInspect(await httpConfig([`      advertisedUrl: "${url}"`])),
        runInspect(await writeConfig(DB), { KOZOU_MCP_HTTP_ADVERTISED_URL: url }),
      ]) {
        expect(run.status).toBe(1);
        expect(run.stderr).toContain('advertisedUrl must be http or https, written with the scheme');
        expect(run.stderr + run.stdout).not.toContain('s3cr3t');
      }
    });

    it('refuses a KOZOU_UI_CLAIMS that is not JSON without printing it, exit 1', async () => {
      const run = runInspect(await writeConfig(DB), {
        KOZOU_JWT_SECRET: 'cli-error-test-secret-0123456789abcdef',
        KOZOU_UI_CLAIMS: '{"api_key": s3cr3t}',
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('KOZOU_UI_CLAIMS is not valid JSON');
      expect(run.stderr + run.stdout).not.toContain('s3cr3t');
    });

    it('refuses an allowedHosts entry carrying one, by index, without printing it, exit 1', async () => {
      const run = runInspect(
        await httpConfig([
          '      allowedHosts:',
          '        - tunnel.example.com',
          '        - "https://user:s3cr3t-pw@mcp.example.com"',
        ]),
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('server.mcp.http.allowedHosts[1] is not usable');
      expect(run.stderr + run.stdout).not.toContain('s3cr3t-pw');
    });

    it('refuses one from KOZOU_MCP_HTTP_ALLOWED_HOSTS without printing it, exit 1', async () => {
      const run = runInspect(await writeConfig(DB), {
        KOZOU_MCP_HTTP_ALLOWED_HOSTS: 'https://user:s3cr3t-pw@mcp.example.com',
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('server.mcp.http.allowedHosts[0] is not usable');
      expect(run.stderr + run.stdout).not.toContain('s3cr3t-pw');
    });
  });

  // A YAML mistake in the config file. The error ends the process; the warning
  // does not go through formatCliError at all, so only a run shows what reaches
  // stderr. That run goes on to a database nothing listens on, and dies there.
  describe('a credential next to a YAML mistake in the config file (`kozou inspect`)', () => {
    it('refuses a repeated key without printing the line, exit 1', async () => {
      const run = runInspect(
        await writeConfig([
          'database:',
          '  url: postgres://u:s3cr3t-old@db:5432/app',
          '  url: postgres://u:s3cr3t-new@db:5432/app',
        ]),
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(
        'Failed to parse kozou config: a mapping key appears more than once at line 3, column 3',
      );
      expect(run.stderr + run.stdout).not.toContain('s3cr3t');
    });

    it('warns about an unknown tag without printing the line', async () => {
      const file = await writeConfig([
        'database:',
        '  url: postgres://u:s3cr3t-pw@127.0.0.1:1/app',
        'auth:',
        '  jwt:',
        '    secret: !secret s3cr3t-jwt',
      ]);
      // An inherited NODE_NO_WARNINGS or NODE_OPTIONS=--no-warnings would hide
      // the line under test.
      const run = runInspect(file, { NODE_NO_WARNINGS: '', NODE_OPTIONS: '' });
      expect(run.stderr).toContain('YAMLWarning: a tag (`!name`) is not supported');
      expect(run.stderr).toContain(`at line 5, column 13 of ${file}`);
      expect(run.stderr + run.stdout).not.toContain('s3cr3t');
    });
  });

  // Issues #306 and #307, run the way the issues report them: `kozou mcp
  // --http`, from a config file and from the environment variable that feeds
  // the same value. The #307 refusal ends the process. The #306 warning does
  // not, so that run is stopped once the DNS-rebinding guard line is complete:
  // it is the last line startHttpServer writes, and the CLI writes nothing
  // after startHttpServer returns.
  describe('a credential in a value printed at startup (`kozou mcp --http`)', () => {
    const DB = ['database:', '  url: postgres://u:p@db:5432/app'];
    const JWT_SECRET = 'cli-error-test-secret-0123456789abcdef';
    const LAST_STARTUP_LINE = /DNS-rebinding guard: accepting Host names [^\n]*\n/;

    async function runMcpHttp(
      config: string,
      extraEnv: NodeJS.ProcessEnv = {},
    ): Promise<{ started: boolean; status: number | null; output: string }> {
      // The KOZOU_* variables of whoever runs the tests are dropped: they
      // override the config file, so an inherited KOZOU_MCP_HTTP_ADVERTISED_URL
      // would replace the value under test and let a regression pass, and an
      // inherited KOZOU_MCP_HTTP_ENABLED or KOZOU_JWT_JWKS_URI would fail a run
      // that is correct.
      const inherited = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('KOZOU_')),
      );
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', CLI, 'mcp', '--http', '--port', '0', '--config', config],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { ...inherited, DATABASE_URL: '', ...extraEnv },
        },
      );
      let output = '';
      let closed = false;
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      // `close`, not `exit`: it fires once both streams are drained, so a
      // refusal's last line is in `output` when the status is read.
      const status = new Promise<number | null>((resolve) =>
        child.once('close', (code) => {
          closed = true;
          resolve(code);
        }),
      );
      const deadline = Date.now() + 20_000;
      while (!LAST_STARTUP_LINE.test(output) && !closed) {
        if (Date.now() > deadline) {
          child.kill('SIGKILL');
          throw new Error(`kozou mcp --http neither finished starting nor exited:\n${output}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const started = LAST_STARTUP_LINE.test(output);
      if (!closed) child.kill('SIGTERM');
      return { started, status: await status, output };
    }

    const httpConfig = (lines: string[]): Promise<string> =>
      writeConfig([...DB, 'server:', '  mcp:', '    http:', ...lines]);
    const oauthConfig = (jwt: string[]): Promise<string> =>
      httpConfig([
        '      auth:',
        '        resource: https://mcp.example.com/mcp',
        '        authorizationServers:',
        '          - https://as.example.com',
        ...(jwt.length === 0 ? [] : ['        jwt:', ...jwt.map((line) => `          ${line}`)]),
      ]);

    // Issue #307: a token can sit in the path, as in `https://host/<token>/mcp`.
    it('refuses an advertisedUrl whose path carries a token without printing it, exit 1', async () => {
      const run = await runMcpHttp(
        await httpConfig(['      advertisedUrl: "https://mcp.example.com/mcp/s3cr3t-path"']),
      );
      expect(run.status).toBe(1);
      expect(run.output).toContain('advertisedUrl must have the path /mcp exactly');
      expect(run.output).not.toContain('s3cr3t-path');
    });

    it('refuses one from KOZOU_MCP_HTTP_ADVERTISED_URL without printing it, exit 1', async () => {
      const run = await runMcpHttp(await writeConfig(DB), {
        KOZOU_MCP_HTTP_ADVERTISED_URL: 'https://tunnel.example.com/s3cr3t-path/mcp',
      });
      expect(run.status).toBe(1);
      expect(run.output).toContain('advertisedUrl must have the path /mcp exactly');
      expect(run.output).not.toContain('s3cr3t-path');
    });

    // Issue #306: the server starts, and the warning that it accepts an issuer
    // it does not advertise is printed on every start.
    it('starts with auth.jwt.issuer carrying userinfo, a query and a fragment, and prints none of them', async () => {
      const run = await runMcpHttp(
        await oauthConfig([
          `secret: ${JWT_SECRET}`,
          'issuer: "https://u:s3cr3t-pw@as.example.com/?token=s3cr3t-query#frag=s3cr3t-fragment"',
        ]),
      );
      expect(run.started).toBe(true);
      expect(run.output).toContain(
        'auth.jwt.issuer names an issuer that auth.authorizationServers does not advertise',
      );
      for (const secret of ['s3cr3t-pw', 's3cr3t-query', 's3cr3t-fragment']) {
        expect(run.output).not.toContain(secret);
      }
    });

    it('starts with KOZOU_JWT_ISSUER, inherited by the MCP surface, and does not print it', async () => {
      const run = await runMcpHttp(await oauthConfig([]), {
        KOZOU_JWT_SECRET: JWT_SECRET,
        KOZOU_JWT_ISSUER: 'https://as.example.com/?api_key=s3cr3t-key',
      });
      expect(run.started).toBe(true);
      expect(run.output).toContain(
        'auth.jwt.issuer names an issuer that auth.authorizationServers does not advertise',
      );
      expect(run.output).not.toContain('s3cr3t-key');
    });

    it('starts with an extra auth.jwt.audience entry and does not print it', async () => {
      const run = await runMcpHttp(
        await oauthConfig([
          `secret: ${JWT_SECRET}`,
          'audience:',
          '  - https://mcp.example.com/mcp',
          '  - "https://other.example.com/?k=s3cr3t-aud"',
        ]),
      );
      expect(run.started).toBe(true);
      expect(run.output).toContain('auth.jwt.audience[1] names an audience');
      expect(run.output).not.toContain('s3cr3t-aud');
    });
  });

  it('names the environment variable that fed a failing config', async () => {
    // The report's case: the file says `enabled: true`, the env turned it off,
    // and the refusal is about the combination. Naming the file alone sent the
    // operator to a file whose contents refute the message.
    const file = await writeConfig([
      'database:',
      '  url: postgres://u:p@db:5432/app',
      'server:',
      '  mcp:',
      '    http:',
      '      enabled: true',
      '      auth:',
      '        resource: https://mcp.example.com/mcp',
      '        authorizationServers:',
      '          - https://as.example.com',
      '        jwt:',
      '          jwksUri: https://as.example.com/jwks',
    ]);
    const run = runInspect(file, { KOZOU_MCP_HTTP_ENABLED: 'false' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('server.mcp.http.auth');
    expect(run.stderr).toContain(`loaded from: ${file}, with values from KOZOU_MCP_HTTP_ENABLED`);
  });
});
