// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { buildAdminUiGuard, refuseUnknownName } from '../../src/lib/server/known-names.js';

type Settings = Parameters<typeof buildAdminUiGuard>[0];

/** The status a request is refused with, or 'passes'. */
function outcome(settings: Settings, headers: Record<string, string>): number | 'passes' {
  // The URL is what the node adapter builds from ORIGIN: it does not show the
  // name the browser asked for, only the headers do.
  const request = new Request('http://localhost:3333/tables/public.orders', { headers });
  return refuseUnknownName(request, buildAdminUiGuard(settings))?.status ?? 'passes';
}

const settings = (over: Partial<Settings> = {}): Settings => ({
  host: '127.0.0.1',
  origin: undefined,
  allowedHosts: [],
  ...over,
});

describe('the names the Admin UI answers to', () => {
  it.each(['127.0.0.1:3333', 'localhost:3333', 'LOCALHOST', '[::1]:3333'])(
    'answers the loopback name %s with nothing configured',
    (host) => {
      expect(outcome(settings(), { host })).toBe('passes');
    },
  );

  it.each(['other.example', 'other.example:3333', 'localhost.other.example', '192.0.2.7:3333', ''])(
    'refuses the name "%s"',
    (host) => {
      expect(outcome(settings(), { host })).toBe(403);
    },
  );

  it('refuses a request that names no host', () => {
    expect(outcome(settings(), {})).toBe(403);
  });

  it('answers the host it is bound to, but a bind-all address adds no name', () => {
    expect(outcome(settings({ host: '192.0.2.7' }), { host: '192.0.2.7:3333' })).toBe('passes');
    for (const host of ['0.0.0.0', '::', undefined]) {
      expect(outcome(settings({ host }), { host: '0.0.0.0:3333' })).toBe(403);
      expect(outcome(settings({ host }), { host: '192.0.2.7:3333' })).toBe(403);
      expect(outcome(settings({ host }), { host: 'localhost:3333' })).toBe('passes');
    }
  });

  it('answers the hostname of ORIGIN, on any port', () => {
    const own = settings({ host: '0.0.0.0', origin: ' https://admin.example.com:8443 ' });
    expect(outcome(own, { host: 'admin.example.com:8443' })).toBe('passes');
    expect(outcome(own, { host: 'admin.example.com' })).toBe('passes');
    expect(outcome(own, { host: 'other.example' })).toBe(403);
  });

  it.each(['\u3000', '\u00a0', '\n'])('reads ORIGIN past white space around it', (space) => {
    // The node adapter trims it before it parses it, so the server does start.
    const own = settings({ origin: `${space}https://admin.example.com${space}` });
    expect(outcome(own, { host: 'admin.example.com' })).toBe('passes');
  });

  it.each([undefined, '', 'admin.example.com', 'not a url'])(
    'takes no name from an ORIGIN of %s',
    (origin) => {
      expect(outcome(settings({ origin }), { host: 'admin.example.com' })).toBe(403);
      expect(outcome(settings({ origin }), { host: 'localhost' })).toBe('passes');
    },
  );

  it('answers the names that allowedHosts adds', () => {
    const own = settings({ allowedHosts: ['kozou:3333', 'admin.internal'] });
    expect(outcome(own, { host: 'kozou:3333' })).toBe('passes');
    expect(outcome(own, { host: 'admin.internal' })).toBe('passes');
    expect(outcome(own, { host: 'other.example' })).toBe(403);
  });

  it('refuses an Origin header that names another host', () => {
    const own = settings({ origin: 'https://admin.example.com' });
    const host = 'admin.example.com';
    expect(outcome(own, { host, origin: 'https://admin.example.com' })).toBe('passes');
    expect(outcome(own, { host, origin: 'https://other.example' })).toBe(403);
    expect(outcome(own, { host, origin: 'null' })).toBe(403);
  });

  it('refuses to start on an allowedHosts entry that names no host, without quoting it', () => {
    const build = () =>
      buildAdminUiGuard(settings({ allowedHosts: ['kozou', 'https://user:s3cr3t-pw@admin.example'] }));
    expect(build).toThrow(/KOZOU_UI_ALLOWED_HOSTS.*allowedHosts\[1\] is not usable/);
    expect(build).not.toThrow(/s3cr3t-pw/);
  });

  it('says in the refusal how to add the name, and does not repeat the name', async () => {
    const request = new Request('http://localhost:3333/', { headers: { host: 'other.example' } });
    const response = refuseUnknownName(request, buildAdminUiGuard(settings()));
    expect(response?.headers.get('content-type')).toMatch(/^text\/plain/);
    const body = await response!.text();
    for (const remedy of ['ORIGIN', 'server.ui.allowedHosts', 'KOZOU_UI_ALLOWED_HOSTS']) {
      expect(body).toContain(remedy);
    }
    expect(body).not.toContain('other.example');
  });
});
