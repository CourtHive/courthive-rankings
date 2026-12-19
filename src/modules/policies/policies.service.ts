// PoliciesService — which ranking-points policy scores a tournament.
//
// A tournament is scored by its PROVIDER'S OWN policy (the design notes, slice 3;
// 2026-11-27: providers own their policies, and the catalogue is a set of starting templates, not an authority).
//
// The record names its provider by organisation abbreviation
// (`unifiedTournamentId.organisation.organisationId`, e.g. 'BETA'). AMS maps that to the provider and answers with
// the provider's newest ranking-points policy, at `GET /policies/resolved` behind the service token. A provider that
// owns none is scored by the engine's default, `POLICY_RANKING_POINTS_BASIC`.
//
// What this replaced: at boot the service read AMS's PUBLIC catalog into the factory's process-global registry and
// then looked a policy up by `name == organisation abbreviation`. Two things were wrong with that. A provider's own
// policy is private, so it was never in the public catalog and never found (BETA's was scored with BASIC). And a
// record whose organisation was 'ATP' was scored by CourtHive's template of that name, with awards labelled as the
// ATP's own points. A template now reaches scoring only through a provider's copy of it.
//
// Failing closed: when AMS is configured and cannot answer, `resolvePolicy` THROWS. Scoring a provider's tournament
// with the default because a lookup failed would write wrong points under a plausible policy name, and nothing
// downstream could tell. The ingest fails and is retried instead.

import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { fixtures, policyConstants } from 'competition-factory';

import { rollingPeriodDaysFrom } from '../../common/awardWindow';
import { loadEnv } from '../../config/env';

const { POLICY_TYPE_RANKING_POINTS } = policyConstants;

export interface ResolvedPolicy {
  policyName: string;
  policyVersion: string;
  policyDefinitions: Record<string, any>;
  /** Resolved level for the tournament under this policy, if applicable. */
  level?: number;
  /** The AMS policy row that will score the tournament; absent when the engine default does. */
  policyId?: string;
  /** The AMS provider (uuid) that owns that policy; absent when the engine default scores. */
  policyOwnerId?: string;
  /** The award window the policy declares, in days; absent when it declares none. */
  rollingPeriodDays?: number;
}

/** AMS could not say which policy is in force. Ingest must not proceed on a guess. */
export class PolicyResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyResolutionError';
  }
}

interface ResolvedFromAms {
  provider: { providerId: string; organisationAbbreviation: string | null } | null;
  policy: {
    policyId: string;
    providerId: string | null;
    policyType: string;
    name: string;
    version: string;
    definition: Record<string, any>;
  } | null;
}

const DEFAULT_POLICY_NAME = 'BASIC';
const DEFAULT_POLICY_VERSION = '1.0.0';
const FETCH_TIMEOUT_MS = 8000;

@Injectable()
export class PoliciesService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PoliciesService.name);

  onApplicationBootstrap(): void {
    const { amsBaseUrl, amsServiceToken, cfsBaseUrl } = loadEnv();
    if (!amsBaseUrl) {
      this.logger.warn(
        cfsBaseUrl
          ? 'AMS_BASE_URL unset — policies moved from CFS to AMS (CFS #988); CFS_BASE_URL is no longer read for them. Every tournament is scored by the engine default.'
          : 'AMS_BASE_URL unset — every tournament is scored by the engine default ranking-points policy.',
      );
      return;
    }
    if (!amsServiceToken) {
      this.logger.error(
        "AMS_BASE_URL is set but AMS_SERVICE_TOKEN is not: a provider's policy cannot be read, and every ingest of a provider's tournament will fail until it is set.",
      );
      return;
    }
    this.logger.log(`Ranking-points policies are resolved per provider from ${amsBaseUrl}/policies/resolved`);
  }

  /**
   * The policy that scores an inbound tournament record.
   *
   * - No AMS configured, or a record that names no organisation: the engine default.
   * - AMS configured: ask it for the provider's policy. A provider it does not know, or one that owns no
   *   ranking-points policy, is scored by the engine default. Any failure to get an answer throws
   *   `PolicyResolutionError`.
   *
   * Level: resolved from `tournamentRecord.tournamentTier` via the chosen policy's `tierToLevel` map, with
   * `tier.numericRank` as a fallback. Mirrors the resolution `getEventRankingPoints` does in the factory.
   */
  async resolvePolicy(tournamentRecord: any): Promise<ResolvedPolicy> {
    const organisation: string | undefined = tournamentRecord?.unifiedTournamentId?.organisation?.organisationId;
    const { amsBaseUrl } = loadEnv();

    const owned = organisation && amsBaseUrl ? await this.fetchProviderPolicy(organisation) : undefined;
    if (!owned?.policy) return this.withLevel(tournamentRecord, this.engineDefault());

    const { policy } = owned;
    const inner = {
      ...policy.definition,
      policyName: policy.definition?.policyName ?? policy.name,
      policyVersion: policy.definition?.policyVersion ?? policy.version,
    };
    return this.withLevel(tournamentRecord, {
      // The row's own identifier and version, not the definition's display name: awards and lists are keyed by
      // these, and a display name is free text a provider may change without publishing a different policy.
      policyName: policy.name,
      policyVersion: policy.version,
      policyDefinitions: { [POLICY_TYPE_RANKING_POINTS]: inner },
      policyId: policy.policyId,
      policyOwnerId: policy.providerId ?? owned.provider?.providerId,
      rollingPeriodDays: declaredRollingPeriodDays(inner),
    });
  }

  private withLevel(tournamentRecord: any, resolved: ResolvedPolicy): ResolvedPolicy {
    const level = resolveLevelFromTier(
      tournamentRecord?.tournamentTier,
      resolved.policyDefinitions[POLICY_TYPE_RANKING_POINTS],
    );
    return { ...resolved, level };
  }

  private engineDefault(): ResolvedPolicy {
    const basic = (fixtures as any)?.policies?.POLICY_RANKING_POINTS_BASIC;
    if (!basic) {
      this.logger.error('policies.service: factory is missing POLICY_RANKING_POINTS_BASIC fixture');
      throw new Error('No default ranking-points policy available from factory fixtures');
    }
    // The factory's export wraps the definition under a `rankingPoints` key.
    const inner = basic[POLICY_TYPE_RANKING_POINTS] ?? basic;
    const definition = {
      ...inner,
      policyName: inner.policyName ?? DEFAULT_POLICY_NAME,
      policyVersion: inner.policyVersion ?? DEFAULT_POLICY_VERSION,
    };
    return {
      policyName: definition.policyName,
      policyVersion: definition.policyVersion,
      policyDefinitions: { [POLICY_TYPE_RANKING_POINTS]: definition },
      rollingPeriodDays: declaredRollingPeriodDays(definition),
    };
  }

  private async fetchProviderPolicy(organisation: string): Promise<ResolvedFromAms> {
    const { amsBaseUrl, amsServiceToken } = loadEnv();
    if (!amsServiceToken) {
      throw new PolicyResolutionError(
        `cannot resolve the ranking-points policy for '${organisation}': AMS_SERVICE_TOKEN is not set`,
      );
    }
    const url =
      `${amsBaseUrl}/policies/resolved?provider=${encodeURIComponent(organisation)}` +
      `&policyType=${encodeURIComponent(POLICY_TYPE_RANKING_POINTS)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let body: ResolvedFromAms;
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { 'x-service-token': amsServiceToken } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      body = (await response.json()) as ResolvedFromAms;
    } catch (err) {
      throw new PolicyResolutionError(
        `cannot resolve the ranking-points policy for '${organisation}' from ${amsBaseUrl}: ${(err as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }

    // An answer that is not shaped like one is not "no policy".
    if (!body || typeof body !== 'object' || !('policy' in body) || !('provider' in body)) {
      throw new PolicyResolutionError(
        `cannot resolve the ranking-points policy for '${organisation}': AMS answered without a provider and a policy field`,
      );
    }
    if (body.policy && body.policy.policyType !== POLICY_TYPE_RANKING_POINTS) {
      throw new PolicyResolutionError(
        `AMS answered '${organisation}' with a ${body.policy.policyType} policy where a ranking-points policy was asked for`,
      );
    }
    return body;
  }
}

/** The award window a policy states, or undefined when it states none (the default then applies). */
function declaredRollingPeriodDays(definition: any): number | undefined {
  return definition?.aggregationRules ? rollingPeriodDaysFrom(definition.aggregationRules) : undefined;
}

/**
 * Map `tournamentTier` to the numeric level the matching ranking policy
 * expects. Prefers `policy.tierToLevel[system][value]`, falls back to
 * `tier.numericRank` so a federation that stamps the level directly on
 * the tier still drives ranking points without every policy enumerating
 * that federation's categories. Mirrors the helper in factory's
 * `getEventRankingPoints`.
 */
export function resolveLevelFromTier(tier: any, policy: any): number | undefined {
  if (!tier?.system || !tier?.value) return undefined;
  const mapped = policy?.tierToLevel?.[tier.system]?.[tier.value];
  return mapped ?? tier.numericRank;
}
