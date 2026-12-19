/**
 * Vitest replaces jest for the service specs.
 *
 * Jest cannot survive the move to NestJS 12: `@nestjs/common@12` is ESM-only
 * ("type": "module", a single `./index.js` entry, and no `require` condition
 * anywhere in its exports map), so a CommonJS jest dies on the first Nest import
 * — before any individual package's compatibility matters.
 *
 * This lands on Nest 11 deliberately, so the runner change is verified against the
 * existing baseline before any dependency bump rides along with it. Same order the
 * factory (#4732 -> #4733) and competition-factory-server (#938 -> #939) migrations
 * used.
 */
import { defineConfig, configDefaults } from 'vitest/config';
import swc from 'unplugin-swc';

export default defineConfig({
  test: {
    // The specs were written against jest's injected globals — describe/it/expect and
    // the hooks are used bare in all seven files. Keeping them global confines this
    // migration to the jest.* -> vi.* surface instead of rewriting every file.
    globals: true,
    environment: 'node',
    // Anchored at the source root per architectural standard A9, so a sibling
    // worktree or a build output can never be collected as a second copy of the suite.
    include: ['src/**/*.spec.ts'],
    // `*.integration.spec.ts` talks to a real Postgres and is run by
    // `pnpm test:integration` (vitest.integration.config.mts). Excluded here so
    // the default suite stays dependency-free and fast — a developer without a
    // cluster still gets a green `pnpm test`.
    exclude: [
      ...configDefaults.exclude,
      '**/build/**',
      '**/.claude/**',
      'src/**/*.integration.spec.ts',
    ],
    setupFiles: ['dotenv/config'],
    // Two specs mock `competition-factory` at module scope, and the ingest and
    // aggregate suites share process-wide module state through it. Serial execution
    // is what jest gave them; nothing here is slow enough to be worth racing.
    fileParallelism: false,
  },
  plugins: [
    // Nest resolves constructor injection from `design:paramtypes`, and esbuild —
    // Vite's default TS transform — cannot emit decorator metadata. swc can, so the
    // specs transform through swc instead, mirroring tsconfig.json's
    // experimentalDecorators + emitDecoratorMetadata.
    swc.vite({
      module: { type: 'es6' },
      jsc: {
        target: 'es2021',
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
    }),
  ],
});
