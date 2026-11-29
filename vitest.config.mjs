import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

export const TEST_ADMIN_KEY = 'test-admin-key-0123456789abcdefghijklmnop';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          bindings: {
            ADMIN_KEY: TEST_ADMIN_KEY,
            IP_HASH_SALT: 'test-salt',
            DEFAULT_TIMEZONE: 'America/New_York',
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.js'],
      setupFiles: ['./test/apply-migrations.js'],
    },
  };
});
