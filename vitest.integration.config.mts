/**
 * `pnpm test:integration` — the specs that talk to a REAL Postgres.
 *
 * `courthive-rankings` had no database in CI at all (architectural standard
 * A11), which is why a defect in the wire-protocol parameter count of every
 * bulk insert could sit on `main` behind a green suite. These specs each create
 * and drop their own scratch database via `src/tests/integration/harness.ts`.
 *
 * Run locally with a cluster you do not mind writing to:
 *   TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres pnpm test:integration
 */
import { defineConfig, mergeConfig } from 'vitest/config';

import base from './vitest.config.mts';

const config = mergeConfig(
  base,
  defineConfig({
    test: {
      // Each spec owns its scratch database, so files do not contend for rows —
      // but they each run the full migration chain against one server, and the
      // base project is serial already.
      fileParallelism: false,
      // The default 5s cannot cover a migration chain plus a 10,000-row insert.
      // Every `it` also carries its own timeout so a spec is never held to the
      // default if this file is bypassed.
      testTimeout: 60000,
      hookTimeout: 60000,
    },
  }),
);

// Assigned AFTER the merge, deliberately: mergeConfig CONCATENATES arrays rather
// than replacing them, so passing these through `defineConfig` above would
// produce include = [unit, integration] and exclude = [...base excludes,
// 'src/**/*.integration.spec.ts', ...] — i.e. it would run the unit files and
// exclude every integration file, the exact inverse of this project. Falsified
// by reading the collected file count: it must report the integration specs, not
// the unit suite's file count.
config.test.include = ['src/**/*.integration.spec.ts'];
config.test.exclude = ['**/node_modules/**', '**/build/**', '**/dist/**', '**/.claude/**'];

export default config;
