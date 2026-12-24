import { describe, expect, it } from 'vitest';

import {
  assertUsableAllowedHosts,
  buildRebindingGuard,
  unusableAllowedHostReason,
  validateRebindingHeaders,
  type GuardedRequest,
} from '../src/net.js';

const asReq = (headers: GuardedRequest['headers']): GuardedRequest => ({ headers });

describe('buildRebindingGuard', () => {
  it('always accepts loopback hostnames (port-agnostic) for a loopback bind', () => {
    const guard = buildRebindingGuard('127.0.0.1');
    expect([...guard.hostnames].sort()).toEqual(['127.0.0.1', '::1', 'localhost']);
    expect(guard.allowedOrigins).toBeUndefined();
  });

  it('accepts exactly the loopback names for a loopback bind spelled as one of them', () => {
    for (const host of ['127.0.0.1', '::1', 'localhost', 'LOCALHOST', '0:0:0:0:0:0:0:1']) {
      expect([...buildRebindingGuard(host).hostnames].sort(), host).toEqual([
        '127.0.0.1',
        '::1',
        'localhost',
      ]);
    }
  });

  it('adds a loopback bind host that the fixed names do not spell', () => {
    // Whether to add the bound host is a question of spelling, not of locality:
    // `127.0.0.2` is loopback, and its clients send `Host: 127.0.0.2`, which
    // none of the fixed names matches.
    expect(buildRebindingGuard('127.0.0.2').hostnames.has('127.0.0.2')).toBe(true);
  });

  it('adds the bound hostname for a specific non-loopback bind', () => {
    const guard = buildRebindingGuard('mcp.internal');
    expect(guard.hostnames.has('mcp.internal')).toBe(true);
    // Loopback names are still accepted.
    expect(guard.hostnames.has('localhost')).toBe(true);
  });

  it('keeps loopback hostnames for a bind-all address (still guards rebinding)', () => {
    // 0.0.0.0 cannot be enumerated, but loopback hostnames stay allowed so the
    // common (Docker-mapped) loopback access works while other hostnames are
    // still refused.
    expect([...buildRebindingGuard('0.0.0.0').hostnames].sort()).toEqual([
      '127.0.0.1',
      '::1',
      'localhost',
    ]);
    for (const host of ['::', '::0', '']) {
      expect([...buildRebindingGuard(host).hostnames].sort(), host).toEqual([
        '127.0.0.1',
        '::1',
        'localhost',
      ]);
    }
  });

  it('accepts a specific IPv6 bind under its own address, however it is written', () => {
    // An address has no brackets as a bind host and has them in a Host header.
    for (const bind of ['fd00::5', 'FD00:0:0::5', 'fd00::5%en0']) {
      const guard = buildRebindingGuard(bind);
      expect(validateRebindingHeaders(asReq({ host: '[fd00::5]:3334' }), guard), bind).toBeNull();
      expect(validateRebindingHeaders(asReq({ host: '[FD00:0::5]' }), guard), bind).toBeNull();
      expect(validateRebindingHeaders(asReq({ host: 'fd00' }), guard), bind).not.toBeNull();
      expect(validateRebindingHeaders(asReq({ host: '[fd00::6]' }), guard), bind).not.toBeNull();
    }
  });

  it('adds allowedHosts hostnames and takes an exact allowedOrigins list', () => {
    const guard = buildRebindingGuard('0.0.0.0', {
      allowedHosts: ['mcp.example.com:3334'],
      allowedOrigins: ['https://app.example.com'],
    });
    expect(guard.hostnames.has('mcp.example.com')).toBe(true);
    expect([...(guard.allowedOrigins ?? [])]).toEqual(['https://app.example.com']);
  });
});

describe('validateRebindingHeaders', () => {
  const HOST = 'Host header is not allowed for this server.';
  const ORIGIN = 'Origin is not allowed for this server.';

  it('refuses an empty Host even when the guard set holds the empty string', () => {
    // `assertUsableAllowedHosts` keeps such an entry out of a configured server,
    // so this is the case that stays reachable only if guard construction
    // regresses — asserted here rather than assumed, since the request-path
    // test cannot produce it.
    const guard = buildRebindingGuard('127.0.0.1', { allowedHosts: [''] });
    expect(guard.hostnames.has('')).toBe(true);
    expect(validateRebindingHeaders(asReq({ host: '' }), guard)).toBe(HOST);
  });

  it('refuses a missing Host header', () => {
    const guard = buildRebindingGuard('127.0.0.1');
    expect(validateRebindingHeaders(asReq({}), guard)).toBe(HOST);
  });

  it('allows an allowed Host', () => {
    const guard = buildRebindingGuard('127.0.0.1');
    for (const host of ['localhost:3334', 'LOCALHOST', 'localhost.:80', '[::1]:3334', '[0:0::1]']) {
      expect(validateRebindingHeaders(asReq({ host }), guard), host).toBeNull();
    }
  });

  it('takes a configured name outside ASCII in the form a browser sends', () => {
    const name = 'b\u00fccher.example';
    for (const guard of [
      buildRebindingGuard('0.0.0.0', { allowedHosts: [`${name.toUpperCase()}:8443`] }),
      buildRebindingGuard(`${name}.`),
    ]) {
      const host = 'xn--bcher-kva.example';
      expect(validateRebindingHeaders(asReq({ host, origin: `https://${host}` }), guard)).toBeNull();
      expect(validateRebindingHeaders(asReq({ host: 'xn--other.example' }), guard)).toBe(HOST);
    }
  });

  it('converts a configured name as it was written, like the URL of a page', () => {
    // A capital sigma that ends a word: lowercased first, it becomes another
    // letter, and so another name.
    const name = '\u039f\u03a3-test.example';
    const host = new URL(`https://${name}`).hostname;
    const otherName = new URL(`https://${name.toLowerCase()}`).hostname;
    expect(otherName).not.toBe(host);
    const guard = buildRebindingGuard('0.0.0.0', { allowedHosts: [`${name}:8443`] });
    expect(validateRebindingHeaders(asReq({ host, origin: `https://${host}` }), guard)).toBeNull();
    expect(validateRebindingHeaders(asReq({ host: otherName }), guard)).toBe(HOST);
  });

  it('drops one final dot from a configured name, in either spelling of it', () => {
    for (const name of ['b\u00fccher.example', 'xn--bcher-kva.example']) {
      const once = buildRebindingGuard('0.0.0.0', { allowedHosts: [`${name}.`] });
      const twice = buildRebindingGuard('0.0.0.0', { allowedHosts: [`${name}..`] });
      expect(once.hostnames).toContain('xn--bcher-kva.example');
      expect(twice.hostnames).not.toContain('xn--bcher-kva.example');
    }
  });

  it('does not convert the Host of a request: a browser never sends one outside ASCII', () => {
    // U+00BA becomes an "o" in the conversion of an internationalized name.
    const guard = buildRebindingGuard('127.0.0.1');
    expect(validateRebindingHeaders(asReq({ host: 'l\u00bacalh\u00bast' }), guard)).toBe(HOST);
  });

  it('refuses a Host that only resembles an allowed one', () => {
    const guard = buildRebindingGuard('127.0.0.1');
    for (const host of [
      'localhost.example.com',
      'example-localhost',
      'sub.localhost',
      '127.0.0.1.example.com',
      '127.0.0.2',
      '[::2]',
      '[::1',
      '[localhost]',
      'a:b:c',
      ':3334',
    ]) {
      expect(validateRebindingHeaders(asReq({ host }), guard), host).toBe(HOST);
    }
  });

  it('allows an Origin whose hostname is allowed, on any scheme and port', () => {
    const guard = buildRebindingGuard('127.0.0.1', { allowedHosts: ['api.example.com', 'fd00::5'] });
    for (const origin of [
      'http://localhost:3333',
      'http://127.0.0.1:5173',
      'http://[::1]:3333',
      'https://api.example.com',
      'https://api.example.com.',
      'http://[fd00::5]:8080',
    ]) {
      expect(validateRebindingHeaders(asReq({ host: 'localhost', origin }), guard), origin).toBeNull();
    }
  });

  it('refuses any other Origin, and one without a hostname', () => {
    const guard = buildRebindingGuard('127.0.0.1');
    for (const origin of [
      'https://other.example',
      'http://localhost.other.example',
      'null',
      '',
      'localhost',
      'http://localhost, http://other.example',
    ]) {
      expect(validateRebindingHeaders(asReq({ host: 'localhost', origin }), guard), origin).toBe(
        ORIGIN,
      );
    }
  });

  it('takes allowedOrigins as the whole list, matched exactly', () => {
    const guard = buildRebindingGuard('127.0.0.1', { allowedOrigins: ['https://app.example.com'] });
    const check = (origin: string): string | null =>
      validateRebindingHeaders(asReq({ host: 'localhost', origin }), guard);
    expect(check('https://app.example.com')).toBeNull();
    expect(check('https://app.example.com:8443')).toBe(ORIGIN);
    expect(check('http://localhost')).toBe(ORIGIN);
  });
});

describe('unusableAllowedHostReason', () => {
  it('accepts what names a host', () => {
    for (const entry of [
      'mcp.internal',
      'mcp.internal:3334',
      'localhost.',
      '192.168.1.10',
      '[fd00::5]:3334',
      'fd00::5',
      'b\u00fccher.example:3334',
    ]) {
      expect(unusableAllowedHostReason(entry), entry).toBeUndefined();
    }
  });

  it('says why an entry cannot', () => {
    for (const entry of ['https://mcp.internal', 'mcp.internal/mcp', 'user@mcp.internal']) {
      expect(unusableAllowedHostReason(entry), entry).toMatch(/is a URL or carries a path/);
    }
    for (const entry of [
      '',
      ':3334',
      '[]',
      '[mcp.internal]',
      'mcp.internal:3334:1',
      'b\u00fccher example',
      'b\u00fccher#example',
    ]) {
      expect(unusableAllowedHostReason(entry), entry).toBe('no hostname can be read from it');
    }
  });
});

describe('assertUsableAllowedHosts', () => {
  it('names the first unusable entry by its index, without quoting it', () => {
    const check = (): void =>
      assertUsableAllowedHosts(['ok.example', 'https://user:s3cr3t-pw@mcp.internal'], '[test]');
    expect(check).toThrow('[test] allowedHosts[1] is not usable: it is a URL');
    expect(check).not.toThrow(/s3cr3t/);
    expect(() => assertUsableAllowedHosts(['ok.example'], '[test]')).not.toThrow();
  });
});
