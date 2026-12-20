import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    tailwindcss(),
    sveltekit({
      adapter: adapter(),
      preprocess: vitePreprocess(),
      // `paths.origin` is deliberately left unset. This package is built once
      // in CI and shipped as `build/` (npm and the container image), so the
      // public origin of each deployment is unknown at build time. When it is
      // unset, adapter-node reads the `ORIGIN` environment variable at runtime
      // (`kozou dev` passes ORIGIN -> KOZOU_ORIGIN -> http://localhost:<ui port>).
      // Setting it here would bake one value into every install and make
      // adapter-node ignore the user's `ORIGIN` with only a warning.
    }),
  ],
  test: {
    environment: 'jsdom',
    include: ['test/**/*.{test,spec}.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/lib/**/*.ts'],
      // `src/lib/server/adapter.ts` used to be excluded here; it is now
      // unit-tested (test/server/adapter.test.ts) by mocking the adapter
      // class and driving `KOZOU_ADAPTER_URL` via `process.env`.
      exclude: ['src/lib/components/ui/**'],
      reporter: ['text', 'lcov'],
      // Enforce DoD #6 from Step 6. Branches/functions stay
      // unmetered for v0.1; the tighter gates reactivate in v0.1.1
      // along with the other deferred items.
      thresholds: {
        lines: 90,
      },
    },
  },
});
