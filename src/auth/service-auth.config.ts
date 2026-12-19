export interface ServiceAuthConfig {
  token: string;
  disabled: boolean;
}

/**
 * Fail-closed (architectural standard A3). An UNSET token refuses to boot
 * rather than serving the write routes open: the only way to run without a
 * token is to say so, with RANKINGS_AUTH_DISABLED set to the exact string
 * 'true'. NODE_ENV is deliberately not consulted — a development NODE_ENV on a
 * shared host is still a shared host.
 *
 * Kept out of `loadEnv()` on purpose. `loadEnv()` is called from services at
 * runtime (PoliciesService reads it at bootstrap), and a unit spec that
 * exercises one of them must not need a secret to construct it. This is read
 * exactly twice: by main.ts before listen, and by the guard's provider.
 */
export function loadServiceAuthConfig(env: Record<string, string | undefined> = process.env): ServiceAuthConfig {
  const disabled = env.RANKINGS_AUTH_DISABLED === 'true';
  const token = env.RANKINGS_SERVICE_TOKEN ?? '';

  if (disabled) return { token: '', disabled: true };

  if (!token) {
    throw new Error(
      'courthive-rankings: RANKINGS_SERVICE_TOKEN is required. The ingest, reprocess and snapshot ' +
        'routes write published rankings — they must not start unauthenticated. Set the token, ' +
        'or set RANKINGS_AUTH_DISABLED=true to run open on a trusted host (local development).',
    );
  }

  return { token, disabled: false };
}
