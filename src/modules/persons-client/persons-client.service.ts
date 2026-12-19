/**
 * PersonsClient — thin HTTP wrapper around courthive-persons.
 *
 * Three concerns:
 *   - Read PERSONS_BASE_URL / PERSONS_DISABLED from env at construction.
 *   - Implement the resolve + attachAlias surface rankings ingest needs.
 *   - Be safe to call from any context — when disabled, methods return
 *     a deterministic `incomplete` stub so callers fall back without
 *     trying to reach the network.
 *
 * The `force: true` option (passed by the one-time backfill script)
 * bypasses the PERSONS_DISABLED env flag — the kill-switch is for
 * runtime services that need to keep going when persons is unreachable;
 * an operator-initiated backfill explicitly wants persons engaged.
 *
 * No bounded retry on initial connect inside HTTP calls — node-fetch
 * style. The IngestService treats `incomplete` / network errors as
 * "fall back to source personId" so a transient persons outage degrades
 * rankings ingest to its pre-2026-06-04 self-sufficient behavior
 * instead of failing the whole tournament.
 */

import { Injectable, Logger } from '@nestjs/common';

import type {
  AliasRow,
  AttachAliasRequest,
  PersonsClientOptions,
  PersonsHealth,
  ResolveRequest,
  ResolveResponse,
} from './persons-client.types';

const DEFAULT_BASE_URL = 'http://localhost:3100';

/**
 * Shared secret presented to courthive-persons as `X-Service-Token`. persons
 * requires it on every route except /health (its punch-list C2 fix).
 *
 * Read at call time rather than captured in the constructor so the secret can
 * be rotated without restarting this process, and omitted entirely when unset
 * so consumers can be deployed BEFORE persons starts enforcing — which is what
 * makes the rollout orderable rather than a simultaneous restart of five
 * services.
 *
 * Sent on `/health` too even though that route is `@Public()`. The header costs
 * nothing against a service we already trust with person fragments, and it
 * means the health probe keeps working if persons ever stops exempting it.
 */
function serviceTokenHeaders(): Record<string, string> {
  const token = process.env.PERSONS_SERVICE_TOKEN;
  return token ? { 'X-Service-Token': token } : {};
}

@Injectable()
export class PersonsClient {
  private readonly logger = new Logger(PersonsClient.name);
  private readonly baseUrl: string;
  private readonly disabled: boolean;
  private readonly forced: boolean;

  constructor(opts: PersonsClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? process.env.PERSONS_BASE_URL ?? DEFAULT_BASE_URL;
    this.disabled = process.env.PERSONS_DISABLED === 'true';
    this.forced = !!opts.force;
    if (this.disabled && !this.forced) {
      this.logger.warn('PERSONS_DISABLED=true — all calls will short-circuit to {status: incomplete}');
    }
  }

  /**
   * Resolve a person identity against courthive-persons. The endpoint runs
   * a ladder: alias hit (strong) → tennisId hit (strong) → exact
   * name+DOB+sex match (medium) → fuzzy (Phase 3 stub) → liberal mint.
   */
  async resolve(req: ResolveRequest): Promise<ResolveResponse> {
    if (this.disabled && !this.forced) {
      return { status: 'incomplete', missingFields: ['persons-service-disabled'] };
    }
    try {
      const res = await this.postJson<ResolveResponse>('/persons/resolve', req);
      return res;
    } catch (e: any) {
      this.logger.warn(`resolve failed: ${e?.message ?? e}`);
      return { status: 'incomplete', missingFields: ['persons-service-unreachable'] };
    }
  }

  /**
   * Attach a (provider, externalId) alias to an existing canonical
   * person. Idempotent on (provider, externalId) UNIQUE in persons.
   */
  async attachAlias(personId: string, req: AttachAliasRequest): Promise<AliasRow | null> {
    if (this.disabled && !this.forced) return null;
    try {
      return await this.postJson<AliasRow>(`/persons/${encodeURIComponent(personId)}/aliases`, req);
    } catch (e: any) {
      this.logger.warn(`attachAlias failed for personId=${personId}: ${e?.message ?? e}`);
      return null;
    }
  }

  async health(): Promise<PersonsHealth> {
    if (this.disabled && !this.forced) return { reachable: false, disabled: true };
    try {
      const res = await fetch(`${this.baseUrl}/health`, { headers: serviceTokenHeaders() });
      return { reachable: res.ok, disabled: false };
    } catch (e: any) {
      return { reachable: false, disabled: false, error: e?.message ?? String(e) };
    }
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...serviceTokenHeaders() },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`POST ${path} → ${res.status}: ${text.slice(0, 240)}`);
    }
    return (await res.json()) as T;
  }
}
