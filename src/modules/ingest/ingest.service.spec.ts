// IngestService unit tests. All repositories + the factory wrapper are
// mocked. No real Postgres connection, no real factory call.
//
// Identity model: the pipeline trusts personId on each participant
// as-is — no resolver service is consulted. Tournament records carry
// person.birthDate / sex / names, captured into persons_observed for
// the aggregator's use.

import { mocksEngine } from 'competition-factory';

import { ComputeService } from '../compute/compute.service';
import { IngestService } from './ingest.service';
import { IngestionRunRepository } from '../../storage/IngestionRunRepository';
import { ObservedPersonRepository } from '../../storage/ObservedPersonRepository';
import { PoliciesService } from '../policies/policies.service';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { TournamentRecordRepository } from '../../storage/TournamentRecordRepository';
import type { Mock, Mocked } from 'vitest';

function mockPool() {
  const client: any = {
    query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    release: vi.fn(),
  };
  return {
    connect: vi.fn().mockResolvedValue(client),
    _client: client,
  };
}

function mockPolicies(overrides: Partial<Mocked<PoliciesService>> = {}): Mocked<PoliciesService> {
  const base: any = {
    resolvePolicy: vi.fn().mockResolvedValue({
      policyName: 'BASIC',
      policyVersion: '1.0.0',
      policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 365 } } },
    }),
  };
  return Object.assign(base, overrides);
}

function mockCompute(awards: any[] = []): Mocked<ComputeService> {
  const base: any = {
    compute: vi.fn().mockReturnValue({ awards }),
  };
  return base;
}

function mockRuns(overrides: Partial<Mocked<IngestionRunRepository>> = {}): Mocked<IngestionRunRepository> {
  const base: any = {
    insert: vi.fn().mockResolvedValue({
      ingestionRunId: 'run-1',
      tournamentId: 'T-1',
      source: 'manual',
      sourceRef: null,
      policyName: 'BASIC',
      policyVersion: '1.0.0',
      ingestedAt: '2026-05-16T00:00:00Z',
      identityStatus: 'resolved',
      supersededBy: null,
    }),
    supersede: vi.fn().mockResolvedValue(0),
    findActiveByTournament: vi.fn().mockResolvedValue(null),
    listRuns: vi.fn().mockResolvedValue([]),
  };
  return Object.assign(base, overrides);
}

function mockRecords(overrides: Partial<Mocked<TournamentRecordRepository>> = {}): Mocked<TournamentRecordRepository> {
  const base: any = {
    insertSnapshot: vi.fn().mockResolvedValue({}),
    latestForTournament: vi.fn().mockResolvedValue(null),
  };
  return Object.assign(base, overrides);
}

function mockObserved(overrides: Partial<Mocked<ObservedPersonRepository>> = {}): Mocked<ObservedPersonRepository> {
  const base: any = {
    bulkUpsert: vi.fn().mockResolvedValue(undefined),
    findById: vi.fn().mockResolvedValue(null),
    birthDatesFor: vi.fn().mockResolvedValue(new Map()),
  };
  return Object.assign(base, overrides);
}

function mockAwards(overrides: Partial<Mocked<PointAwardRepository>> = {}): Mocked<PointAwardRepository> {
  const base: any = {
    bulkInsert: vi.fn().mockResolvedValue(0),
    findByPolicyAndWindow: vi.fn().mockResolvedValue([]),
    findByPersonId: vi.fn().mockResolvedValue([]),
    rewriteAfterMerge: vi.fn().mockResolvedValue(0),
  };
  return Object.assign(base, overrides);
}

function makeService(
  parts: Partial<{
    pool: any;
    policies: PoliciesService;
    compute: ComputeService;
    runs: IngestionRunRepository;
    records: TournamentRecordRepository;
    observed: ObservedPersonRepository;
    awards: PointAwardRepository;
  }> = {},
) {
  const pool = parts.pool ?? mockPool();
  const policies = parts.policies ?? mockPolicies();
  const compute = parts.compute ?? mockCompute();
  const runs = parts.runs ?? mockRuns();
  const records = parts.records ?? mockRecords();
  const observed = parts.observed ?? mockObserved();
  const awards = parts.awards ?? mockAwards();
  // PersonsClient stub: every call returns `incomplete` so the tests keep
  // exercising the pre-persons-integration code path (source IDs survive
  // through to the repositories). Individual tests that want to exercise
  // the canonical-UUID rewrite path can pass an override.
  const persons = (parts as any).persons ?? {
    resolve: async () => ({ status: 'incomplete' }),
    attachAlias: async () => null,
    health: async () => ({ reachable: false, disabled: true }),
  };
  // Mirrors QualityRankService.stamp's shape per architectural standard A1:
  // the unstamped result, one compute record and no snapshots -- what the real
  // service returns for a policy with no quality-win profiles.
  const qualityRanks = (parts as any).qualityRanks ?? {
    stamp: vi.fn(async ({ tournamentRecord }: any) => ({
      computeRecords: [tournamentRecord],
      snapshotIds: [],
      stamped: 0,
      supplied: 0,
    })),
  };
  // Mirrors MatchResultRepository.bulkInsert per A1: resolves to the row count.
  const matchResults = (parts as any).matchResults ?? {
    bulkInsert: vi.fn(async (_client: any, rows: any[]) => rows.length),
  };
  const service = new IngestService(
    pool as any,
    policies,
    compute,
    runs,
    records,
    observed,
    awards,
    persons as any,
    qualityRanks as any,
    matchResults as any,
  );
  return { service, pool, policies, compute, runs, records, observed, awards, qualityRanks, matchResults };
}

function makeTournament(overrides: any = {}) {
  return {
    tournamentId: 'T-1',
    endDate: '2026-05-15',
    participants: [
      {
        person: {
          personId: 'src-1',
          standardFamilyName: 'A',
          standardGivenName: 'X',
          birthDate: '2010-01-01',
          sex: 'MALE',
        },
      },
      {
        person: {
          personId: 'src-2',
          standardFamilyName: 'B',
          standardGivenName: 'Y',
          birthDate: '2011-02-02',
          sex: 'FEMALE',
        },
      },
    ],
    ...overrides,
  };
}

describe('IngestService.ingest', () => {
  it('happy path — computes awards, captures observed persons, writes in tx', async () => {
    const compute = mockCompute([
      {
        participantId: 'pa-1',
        personId: 'src-1',
        drawId: 'D-1',
        eventType: 'SINGLES',
        points: 100,
        positionPoints: 100,
        perWinPoints: 0,
        qualityWinPoints: 0,
        bonusPoints: 0,
        winCount: 1,
        rangeAccessor: 'finalist',
        endDate: '2026-05-15',
      },
      {
        participantId: 'pa-2',
        personId: 'src-2',
        drawId: 'D-1',
        eventType: 'SINGLES',
        points: 50,
        positionPoints: 50,
        perWinPoints: 0,
        qualityWinPoints: 0,
        bonusPoints: 0,
        winCount: 0,
        rangeAccessor: 'semifinalist',
        endDate: '2026-05-15',
      },
    ]);
    const { service, runs, awards, records, observed } = makeService({ compute });

    const result = await service.ingest({ tournamentRecord: makeTournament(), source: 'manual' });

    expect(result).toEqual({
      ingestionRunId: 'run-1',
      awardCount: 2,
      observedPersonsCount: 2,
    });
    expect(runs.insert).toHaveBeenCalled();
    expect(runs.supersede).toHaveBeenCalledWith(expect.anything(), 'run-1', 'T-1', 'BASIC', '1.0.0');
    expect(records.insertSnapshot).toHaveBeenCalled();

    // observed persons captured from participants
    const [, observations] = (observed.bulkUpsert as Mock).mock.calls[0];
    expect(observations).toHaveLength(2);
    expect(observations).toContainEqual(expect.objectContaining({ personId: 'src-1', birthDate: '2010-01-01' }));
    expect(observations).toContainEqual(expect.objectContaining({ personId: 'src-2', sex: 'FEMALE' }));

    // awards keyed by personId from the source
    const [, inserts] = (awards.bulkInsert as Mock).mock.calls[0];
    expect(inserts).toHaveLength(2);
    expect(inserts[0].personId).toBe('src-1');
    expect(inserts[1].personId).toBe('src-2');
  });

  it('computes from the stamped copies, stores the record as received, and records the rank snapshots', async () => {
    // QualityRankService (R4) returns copies of the record with ranks stamped
    // on: one per singles division when a player spans two. Each is computed
    // once; the stored record is the original, and the run names the
    // snapshots the ranks came from.
    const award = (personId: string, drawId: string) => ({
      participantId: `pa-${personId}`,
      personId,
      drawId,
      eventType: 'SINGLES',
      points: 10,
      positionPoints: 10,
      perWinPoints: 0,
      qualityWinPoints: 25,
      bonusPoints: 0,
      winCount: 1,
      rangeAccessor: '2',
      endDate: '2026-05-15',
    });
    const compute = mockCompute();
    (compute.compute as Mock)
      .mockReturnValueOnce({ awards: [award('src-1', 'D-16')] })
      .mockReturnValueOnce({ awards: [award('src-1', 'D-18')] });
    const tournamentRecord = makeTournament();
    const copies = [
      { ...tournamentRecord, events: ['u16'] },
      { ...tournamentRecord, events: ['u18'] },
    ];
    const qualityRanks = {
      stamp: vi
        .fn()
        .mockResolvedValue({ computeRecords: copies, snapshotIds: ['snap-16', 'snap-18'], stamped: 3, supplied: 0 }),
    };
    const { service, runs, awards, records } = makeService({ compute, qualityRanks } as any);

    const result = await service.ingest({ tournamentRecord, source: 'manual' });

    expect((compute.compute as Mock).mock.calls.map(([args]) => args.tournamentRecord)).toEqual(copies);
    expect(result.awardCount).toBe(2);
    const [, inserts] = (awards.bulkInsert as Mock).mock.calls[0];
    expect(inserts.map((i: any) => [i.drawId, i.qualityWinPoints])).toEqual([
      ['D-16', 25],
      ['D-18', 25],
    ]);
    expect((runs.insert as Mock).mock.calls[0][1]).toMatchObject({ qualityRankSnapshotIds: ['snap-16', 'snap-18'] });
    expect((records.insertSnapshot as Mock).mock.calls[0][1].record).toBe(tournamentRecord);
    expect(qualityRanks.stamp).toHaveBeenCalledWith(expect.objectContaining({ policyName: 'BASIC', tournamentRecord }));
  });

  it('writes who beat whom in the same transaction, under canonical ids (R5)', async () => {
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      drawProfiles: [{ drawSize: 4, eventType: 'SINGLES' }],
      completeAllMatchUps: true,
    });
    const persons = {
      resolve: async (body: any) => ({ status: 'resolved', personId: `canon-${body.personOtherIds[0].externalId}` }),
    };
    const { service, matchResults, pool } = makeService({ persons } as any);

    await service.ingest({ tournamentRecord, source: 'manual' });

    const [client, rows] = (matchResults.bulkInsert as Mock).mock.calls[0];
    expect(client).toBe(pool._client); // inside the ingest transaction
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({ ingestionRunId: 'run-1', tournamentId: tournamentRecord.tournamentId });
      expect(row.winnerPersonId).toMatch(/^canon-/);
      expect(row.loserPersonId).toMatch(/^canon-/);
    }
  });

  it('supersedes prior runs on re-ingest of the same tournament', async () => {
    const compute = mockCompute([]);
    const { service, runs } = makeService({ compute });
    await service.ingest({ tournamentRecord: makeTournament(), source: 'manual' });
    expect(runs.supersede).toHaveBeenCalledWith(expect.anything(), 'run-1', 'T-1', 'BASIC', '1.0.0');
  });

  it('stamps the owning provider on the ingestion run from the organisation abbreviation', async () => {
    const { service, runs } = makeService({ compute: mockCompute([]) });
    const tournamentRecord = makeTournament({
      unifiedTournamentId: { organisation: { organisationId: 'BETA', organisationName: 'Tennis Europe' } },
    });
    await service.ingest({ tournamentRecord, source: 'manual' });
    expect(runs.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ providerId: 'BETA', providerName: 'Tennis Europe' }),
    );
  });

  it('falls back to the abbreviation as provider name when the organisation has no name', async () => {
    const { service, runs } = makeService({ compute: mockCompute([]) });
    const tournamentRecord = makeTournament({
      unifiedTournamentId: { organisation: { organisationId: 'ACME' } },
    });
    await service.ingest({ tournamentRecord, source: 'manual' });
    expect(runs.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ providerId: 'ACME', providerName: 'ACME' }),
    );
  });

  it('ingests provider-less when the record carries no organisation', async () => {
    const { service, runs } = makeService({ compute: mockCompute([]) });
    await service.ingest({ tournamentRecord: makeTournament(), source: 'manual' });
    expect(runs.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ providerId: undefined, providerName: undefined }),
    );
  });

  it('throws when tournamentRecord.tournamentId is missing', async () => {
    const { service } = makeService();
    await expect(service.ingest({ tournamentRecord: { endDate: '2026-05-15' }, source: 'manual' })).rejects.toThrow(
      /tournamentId/,
    );
  });

  it('throws when tournamentRecord.endDate is missing', async () => {
    const { service } = makeService();
    await expect(service.ingest({ tournamentRecord: { tournamentId: 'T-1' }, source: 'manual' })).rejects.toThrow(
      /endDate/,
    );
  });

  it('drops awards without a personId (pair/team awards not attributed)', async () => {
    const compute = mockCompute([
      {
        participantId: 'pa-1',
        drawId: 'D-1',
        eventType: 'DOUBLES',
        points: 50,
        positionPoints: 50,
        perWinPoints: 0,
        qualityWinPoints: 0,
        bonusPoints: 0,
        winCount: 0,
        rangeAccessor: 'final',
        endDate: '2026-05-15',
      },
      {
        participantId: 'pa-2',
        personId: 'src-1',
        drawId: 'D-1',
        eventType: 'DOUBLES',
        points: 100,
        positionPoints: 100,
        perWinPoints: 0,
        qualityWinPoints: 0,
        bonusPoints: 0,
        winCount: 1,
        rangeAccessor: 'final',
        endDate: '2026-05-15',
      },
    ]);
    const { service, awards } = makeService({ compute });
    await service.ingest({ tournamentRecord: makeTournament(), source: 'manual' });
    const inserts = (awards.bulkInsert as Mock).mock.calls[0][1];
    expect(inserts).toHaveLength(1);
    expect(inserts[0].personId).toBe('src-1');
  });

  it('forwards the resolved level from PoliciesService to compute()', async () => {
    const compute = mockCompute([]);
    const policies = mockPolicies({
      resolvePolicy: vi.fn().mockResolvedValue({
        policyName: 'BETA Ranking Points 2026',
        policyVersion: '1.0',
        policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 365 } } },
        level: 1,
      }),
    } as any);
    const { service } = makeService({ compute, policies });
    await service.ingest({ tournamentRecord: makeTournament(), source: 'manual' });
    expect(compute.compute).toHaveBeenCalledWith(expect.objectContaining({ level: 1 }));
  });

  it('records which policy scored the run, whose it is and the window it declared', async () => {
    const policies = mockPolicies({
      resolvePolicy: vi.fn().mockResolvedValue({
        policyName: 'BETA_RANKING_POINTS',
        policyVersion: '1.1.0',
        policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 730 } } },
        policyId: 'policy-beta',
        policyOwnerId: 'provider-uuid',
        rollingPeriodDays: 730,
      }),
    } as any);
    const { service, runs } = makeService({ policies });
    await service.ingest({ tournamentRecord: makeTournament(), source: 'manual' });
    expect((runs.insert as Mock).mock.calls[0][1]).toMatchObject({
      policyName: 'BETA_RANKING_POINTS',
      policyVersion: '1.1.0',
      policyId: 'policy-beta',
      policyOwnerId: 'provider-uuid',
      rollingPeriodDays: 730,
    });
  });

  it('writes nothing when the policy cannot be resolved', async () => {
    const policies = mockPolicies({
      resolvePolicy: vi.fn().mockRejectedValue(new Error('cannot resolve the ranking-points policy')),
    } as any);
    const { service, runs } = makeService({ policies });
    await expect(service.ingest({ tournamentRecord: makeTournament(), source: 'manual' })).rejects.toThrow(
      /cannot resolve/,
    );
    expect(runs.insert).not.toHaveBeenCalled();
  });

  it('passes level=undefined to compute() when PoliciesService did not resolve a level', async () => {
    const compute = mockCompute([]);
    const { service } = makeService({ compute });
    await service.ingest({ tournamentRecord: makeTournament(), source: 'manual' });
    expect(compute.compute).toHaveBeenCalledWith(expect.objectContaining({ level: undefined }));
  });

  it('deduplicates observed persons within a single tournament', async () => {
    const tournament = makeTournament({
      participants: [
        { person: { personId: 'p1', birthDate: '2010-01-01' } },
        { person: { personId: 'p1', birthDate: '2010-01-01' } }, // duplicate
        { person: { personId: 'p2', birthDate: '2011-02-02' } },
      ],
    });
    const { service, observed } = makeService();
    const result = await service.ingest({ tournamentRecord: tournament, source: 'manual' });
    expect(result.observedPersonsCount).toBe(2);
    const observations = (observed.bulkUpsert as Mock).mock.calls[0][1];
    expect(observations.map((o: any) => o.personId)).toEqual(['p1', 'p2']);
  });
});
