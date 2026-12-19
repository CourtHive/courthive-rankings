/**
 * resolveOrMintInPersons — second phase of the rankings ingest.
 *
 * After the factory has emitted FactoryPointAward[] and we've collected
 * observed persons from the tournament record, we walk every observed
 * person and consult courthive-persons. The result is a Map<sourceId,
 * canonicalId> that the caller uses to rewrite the personId fields on
 * awards + observations before they hit Postgres.
 *
 * Why we rewrite: the rankings schema was widened to TEXT person_id
 * specifically so different shapes can coexist, but cross-tournament
 * rollups only work cleanly when the same human carries the same key.
 * The persons-issued canonical UUID is that key. Future merges in
 * persons propagate via the SSE merge-subscriber.
 *
 * Resolution semantics (matches the plumbing doc 2026-06-03):
 *   - `resolved` | `minted` → use response.personId as canonical
 *   - `candidate` → log + keep source ID (manual triage queue handles it)
 *   - `incomplete` → keep source ID (persons can't resolve us — happens
 *     when persons is disabled or unreachable, or when name+DOB+sex are
 *     incomplete and the alias is novel)
 *
 * Provider tagging: each source ID is sent as a `personOtherIds` alias whose
 * provider comes from PERSONS_ID_PROVIDER_RULES (see
 * config/person-id-providers.ts), falling back to the tournament's
 * organisation. persons matches aliases by (provider, externalId), so a
 * deployment's rules must not change once it has resolved people.
 */

import { Logger } from '@nestjs/common';

import { PersonsClient } from '../persons-client';
import {
  PERSON_ID_PROVIDER_RULES_ENV,
  parsePersonIdProviderRules,
  providerForPersonId,
} from '../../config/person-id-providers';
import type { ResolveStatus } from '../persons-client';
import type { ObservedPersonUpsert } from '../../storage/ObservedPersonRepository';

export interface ResolveSummary {
  resolved: number;
  minted: number;
  candidate: number;
  incomplete: number;
  /** Source personId → canonical personId (only entries with a resolve/mint result). */
  map: Map<string, string>;
}

export async function resolveOrMintInPersons(
  persons: PersonsClient,
  observations: ObservedPersonUpsert[],
  tournamentRecord: any,
  logger?: Logger,
): Promise<ResolveSummary> {
  const summary: ResolveSummary = {
    resolved: 0,
    minted: 0,
    candidate: 0,
    incomplete: 0,
    map: new Map(),
  };

  const tournamentId: string | undefined = tournamentRecord?.tournamentId;
  const sourceTag = `rankings-ingest:${tournamentId ?? 'unknown'}`;
  const organisationId: string | undefined = tournamentRecord?.unifiedTournamentId?.organisation?.organisationId;
  const rules = parsePersonIdProviderRules(process.env[PERSON_ID_PROVIDER_RULES_ENV]);

  for (const obs of observations) {
    if (!obs.personId) continue;

    const provider = providerForPersonId(obs.personId, rules, organisationId);

    const body = {
      standardFamilyName: obs.standardFamilyName,
      standardGivenName: obs.standardGivenName,
      birthDate: obs.birthDate,
      sex: obs.sex,
      nationalityCode: obs.nationalityCode,
      personOtherIds: [{ provider, externalId: obs.personId }],
      source: sourceTag,
    };

    const resp = await persons.resolve(body);
    bumpCounter(summary, resp.status);
    if ((resp.status === 'resolved' || resp.status === 'minted') && resp.personId) {
      summary.map.set(obs.personId, resp.personId);
    }
  }

  if (logger) {
    logger.log(
      `resolveOrMintInPersons: resolved=${summary.resolved} minted=${summary.minted} ` +
        `candidate=${summary.candidate} incomplete=${summary.incomplete} ` +
        `(${summary.map.size} canonical UUIDs available for rewrite)`,
    );
  }

  return summary;
}

function bumpCounter(summary: ResolveSummary, status: ResolveStatus): void {
  if (status === 'resolved') summary.resolved += 1;
  else if (status === 'minted') summary.minted += 1;
  else if (status === 'candidate') summary.candidate += 1;
  else if (status === 'incomplete') summary.incomplete += 1;
}

/** Apply a source→canonical map to a list of objects with a `personId` field. */
export function rewritePersonIds<T extends { personId?: string }>(items: T[], map: Map<string, string>): T[] {
  if (!map.size) return items;
  return items.map((item) => {
    if (!item.personId) return item;
    const canonical = map.get(item.personId);
    return canonical && canonical !== item.personId ? { ...item, personId: canonical } : item;
  });
}
