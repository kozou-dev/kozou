import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..', '..');
const SERVER_BUNDLE = resolve(packageRoot, '.svelte-kit/output/server/index.js');
const CLIENT_VERSION = resolve(
  packageRoot,
  '.svelte-kit/output/client/_app/version.json',
);
const BUILD_ENTRY = resolve(packageRoot, 'build/index.js');
const BUILD_HANDLER = resolve(packageRoot, 'build/handler.js');
const BUILD_ADAPTER = resolve(packageRoot, 'build/adapter-node.js');

// vite + SvelteKit + adapter-node build are exercised in a separate
// step (`pnpm --filter @kozou/svelte-ui run build` in CI / locally).
// These cases assert the expected artifacts once that step has run.
// Locally they are skipped, not failed, when the build has not run; in
// CI the build always runs first, so a missing artifact fails here
// instead of skipping silently (for example if a SvelteKit release moves
// its output).
const skip = !process.env.CI && !existsSync(BUILD_ENTRY);

describe('@kozou/svelte-ui build smoke', () => {
  it.skipIf(skip)(
    'emits the expected server + client artifacts and the adapter-node entry points',
    () => {
      expect(existsSync(SERVER_BUNDLE)).toBe(true);
      expect(existsSync(CLIENT_VERSION)).toBe(true);
      expect(existsSync(BUILD_ENTRY)).toBe(true);
      expect(existsSync(BUILD_HANDLER)).toBe(true);
    },
  );

  // The build must not bake in a public origin (`paths.origin`): it ships
  // once to every user, and adapter-node ignores the runtime `ORIGIN` env var
  // (with only a warning) whenever a build-time origin is present. Read the
  // value in a plain Node process, outside the jsdom test environment.
  it.skipIf(skip)('leaves the build-time origin unset so ORIGIN is read at runtime', () => {
    const script = `const m = await import(${JSON.stringify(
      pathToFileURL(BUILD_ADAPTER).href,
    )}); process.stdout.write(JSON.stringify({ hasOrigin: 'origin' in m, type: typeof m.origin, value: String(m.origin) }));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    expect(JSON.parse(out)).toEqual({ hasOrigin: true, type: 'undefined', value: 'undefined' });
  });
});
