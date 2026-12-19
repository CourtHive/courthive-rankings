// Typed environment loader. Centralized so every module reads from the
// same shape and missing required vars fail fast at boot rather than
// surfacing as obscure pg connection errors later.

import 'dotenv/config';

export interface AppEnv {
  databaseUrl: string;
  port: number;
  nodeEnv: 'development' | 'production' | 'test';
  /**
   * Base URL of the AMS instance that hosts policies. A tournament is scored by its provider's OWN ranking-points
   * policy, which AMS resolves at `/policies/resolved` behind the service token. When unset, every tournament is
   * scored by the engine's default ranking-points policy.
   */
  amsBaseUrl?: string;
  /**
   * The shared secret AMS expects in `x-service-token` (its AMS_SERVICE_TOKEN). Required whenever AMS_BASE_URL is
   * set: without it a provider's policy cannot be read, and ingest fails rather than score with the default.
   */
  amsServiceToken?: string;
  /** Set only to name the move when a deployment still points the catalog at CFS. Not fetched. */
  cfsBaseUrl?: string;
}

export function loadEnv(): AppEnv {
  const nodeEnv = (process.env.NODE_ENV ?? 'development') as AppEnv['nodeEnv'];
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const port = Number(process.env.PORT ?? 3110);
  const amsBaseUrl = process.env.AMS_BASE_URL?.replace(/\/$/, '') || undefined;
  const amsServiceToken = process.env.AMS_SERVICE_TOKEN || undefined;
  const cfsBaseUrl = process.env.CFS_BASE_URL?.replace(/\/$/, '') || undefined;

  if (!databaseUrl && nodeEnv !== 'test') {
    // Tests use repository mocks and never connect to a real Postgres,
    // so an unset DATABASE_URL there is acceptable.
    throw new Error('courthive-rankings: DATABASE_URL is required');
  }

  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`courthive-rankings: invalid PORT '${process.env.PORT}'`);
  }

  return { databaseUrl, port, nodeEnv, amsBaseUrl, amsServiceToken, cfsBaseUrl };
}
