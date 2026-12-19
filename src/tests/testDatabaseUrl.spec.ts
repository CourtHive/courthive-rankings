// The integration suite must refuse to run without TEST_DATABASE_URL, and must
// refuse BEFORE it opens a connection. This spec runs in the unit suite, which
// needs no database, so the refusal is checked on every `pnpm test`.
//
// `pg` is mocked so that constructing a Pool throws: if importing the harness
// with the variable unset ever reached a Pool again, the import would fail for
// that reason instead of the expected one, and the Pool assertion would catch
// it too.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { requireTestDatabaseUrl, TEST_DATABASE_URL_UNSET } from './integration/testDatabaseUrl';

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  return {
    ...actual,
    Pool: vi.fn(function () {
      throw new Error('a pg Pool was constructed');
    }),
  };
});

describe('TEST_DATABASE_URL has no default', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([undefined, '', '   '])('refuses %j and names the variable', (value) => {
    expect(() => requireTestDatabaseUrl({ TEST_DATABASE_URL: value })).toThrow(TEST_DATABASE_URL_UNSET);
  });

  it('returns the URL it is given', () => {
    const url = 'postgres://it@throwaway.invalid:6543/postgres';
    expect(requireTestDatabaseUrl({ TEST_DATABASE_URL: url })).toBe(url);
  });

  it('makes the harness refuse at import, before any Pool exists', async () => {
    vi.stubEnv('TEST_DATABASE_URL', undefined);

    await expect(import('./integration/harness')).rejects.toThrow(TEST_DATABASE_URL_UNSET);

    const { Pool } = await import('pg');
    expect(Pool).not.toHaveBeenCalled();
  });
});
