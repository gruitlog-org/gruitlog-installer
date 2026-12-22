import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// The installer in the Workers runtime, as on Cloudflare.
export default defineConfig({
  test: {
    projects: [
      {
        // A full install (and an update after it) runs ~40 steps through the fakes.
        test: { name: 'cloudflare', include: ['test/*.test.ts'], testTimeout: 30_000 },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              // The runner of automatic updates: not in wrangler.jsonc (the
              // release's installer descriptor must not carry it - older
              // installers and the bootstrapper refuse one); the installer
              // adds it to its own upload (contract.ts AUTO_UPDATE_RUNNER).
              durableObjects: { AUTO_UPDATE_RUNNER: { className: 'AutoUpdateRunner', useSQLite: true } },
              bindings: {
                INSTALLER_STATE_KEY: 'test-installer-state-key-0123456789abcdef',
                // Served by the fakes in test/fakes.ts — nothing reaches the network.
                RELEASES_INDEX_URL: 'https://releases.test/releases.json',
                CLOUDFLARE_API_BASE: 'https://cf.test/client/v4',
              },
            },
          }),
        ],
      },
    ],
  },
});
