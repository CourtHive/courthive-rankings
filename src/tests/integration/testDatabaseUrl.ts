// The cluster the integration specs create and drop their scratch databases in.
//
// It has NO default, and that is the point. The harness used to fall back to
// `postgres://postgres:postgres@localhost:5432/postgres` when the variable was
// unset, which on a developer machine is the real local Postgres: an unset
// variable sent a suite that CREATES AND DROPS databases at whatever cluster
// happened to be listening there. Refusing costs one clear error; guessing put
// someone's real databases one forgotten export away from the suite.
//
// Kept apart from `harness.ts` so a unit spec can prove the refusal without
// importing `pg` for real.

export const TEST_DATABASE_URL_UNSET =
  'TEST_DATABASE_URL is not set. The integration specs create and drop databases, so they take their ' +
  'cluster from TEST_DATABASE_URL only and never guess one. Point it at a throwaway Postgres you do not ' +
  'mind writing to, e.g. TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres pnpm test:integration';

/** The admin URL of the throwaway cluster, or a thrown error naming TEST_DATABASE_URL. Never a default. */
export function requireTestDatabaseUrl(env: Record<string, string | undefined> = process.env): string {
  const url = env.TEST_DATABASE_URL?.trim();
  if (!url) throw new Error(TEST_DATABASE_URL_UNSET);
  return url;
}
