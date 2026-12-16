import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defineConfig } from 'vitest/config';

// Hermetic HOME for every test file: without this, tests read the developer's
// real ~/.klyro (saved model, update cache, keychain fallback file) and pass
// locally while failing on a clean CI runner — and vice-versa. Point the
// config/credential resolution soft-envs at a throwaway dir here, on top of
// whatever HOME the machine has.
const hermeticHome = fs.mkdtempSync(path.join(os.tmpdir(), 'klyro-test-home-'));
process.env.KLYRO_CONFIG_DIR = path.join(hermeticHome, '.klyro');
process.env.KLYRO_CONFIG = path.join(hermeticHome, '.klyro', 'settings.json');
process.env.KLYRO_CREDENTIALS_FILE = path.join(hermeticHome, '.klyro', 'credentials.json');
process.env.KLYRO_UPDATE_CACHE = path.join(hermeticHome, '.klyro', 'update-cache.json');
// The update gate is fail-closed in CI (never phone home). Tests that exercise
// the real path stub fetch and opt in via KLYRO_UPDATE_CHECK=1 themselves
// (see src/cli/update.test.ts); the suite keeps the gate closed by default so
// a stray code path cannot hit registry.npmjs.org from CI.
delete process.env.KLYRO_UPDATE_CHECK;

export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.ts'],
    globals: false,
    environment: 'node',
    testTimeout: 10_000,
    // Tests touch the same fs fixtures; serialize for safety.
    fileParallelism: false,
  },
});
