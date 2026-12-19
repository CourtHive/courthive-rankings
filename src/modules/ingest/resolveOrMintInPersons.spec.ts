import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveOrMintInPersons } from './resolveOrMintInPersons';
import type { PersonsClient } from '../persons-client';

const RULES_ENV = 'PERSONS_ID_PROVIDER_RULES';

function fakePersons() {
  const resolve = vi.fn().mockResolvedValue({ status: 'minted', personId: 'canonical-1' });
  return { client: { resolve } as unknown as PersonsClient, resolve };
}

const observations = [
  { personId: '1234567', standardFamilyName: 'Testfamily', standardGivenName: 'Una', sex: 'F' },
  { personId: 'ACME0001', standardFamilyName: 'Samplename', standardGivenName: 'Dos', sex: 'M' },
] as any[];

const record = { tournamentId: 't-1', unifiedTournamentId: { organisation: { organisationId: 'ORG' } } };

function sentProviders(resolve: ReturnType<typeof vi.fn>): string[] {
  return resolve.mock.calls.map(([body]) => body.personOtherIds[0].provider);
}

describe('resolveOrMintInPersons provider tags', () => {
  afterEach(() => {
    delete process.env[RULES_ENV];
  });

  it('tags every source ID with the tournament organisation when no rules are set', async () => {
    process.env[RULES_ENV] = '[]';
    const { client, resolve } = fakePersons();
    await resolveOrMintInPersons(client, observations, record);
    expect(sentProviders(resolve)).toEqual(['ORG', 'ORG']);
    expect(resolve.mock.calls[0][0].personOtherIds[0].externalId).toBe('1234567');
  });

  it('applies the configured rules in order', async () => {
    process.env[RULES_ENV] = '[{"pattern":"^\\\\d{3,8}$","provider":"RATINGS"},{"provider":"CLUB"}]';
    const { client, resolve } = fakePersons();
    const summary = await resolveOrMintInPersons(client, observations, record);
    expect(sentProviders(resolve)).toEqual(['RATINGS', 'CLUB']);
    expect(summary.minted).toBe(2);
  });
});
