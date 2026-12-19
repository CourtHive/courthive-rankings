// End-to-end-shape test for the pointsAuthority pipeline shipped 2026-05-20.
//
// Models Tennis Europe's production rank list (see
// ExampleTennisEuropeRankList.json), which sums three authority buckets
// per entry — Points (TE-internal circuit), ITF, Pro (ATP/WTA) — into
// Totalpoints. The defining trait of that list: 5 of the top-10 entries
// have Points: "0" — players who never played a TE-circuit event are
// still ranked highly because their ITF and Pro points carry them. This
// spec asserts that pattern emerges from the rankings pipeline whenever
// awards from multiple authorities flow through one rank-list policy.
//
// Path under test: IngestService.ingest (3x, one per authority) →
// PointAwardRepository.bulkInsert (captured) → AggregateService.aggregate
// (with authorityFilter + authorityWeights) → scaleEngine.generateRankingList
// (stubbed to return a per-person sum so we can assert on what reached it).
//
// Architectural note: `findByPolicyAndWindow` filters on a single
// (policy_name, policy_version) pair, so a federated rank list ingests
// under one shared policyName (e.g. "TE Hybrid 2026") with per-award
// pointsAuthority set by the issuing profile. The factory side supports
// this directly via AwardProfile.pointsAuthority (shipped 2026-05-21) —
// a single TE-Hybrid policy can mint awards stamped with whichever
// authority the matched profile declares. This spec scripts that output
// directly via the ComputeService mock so the per-profile factory logic
// is exercised in its own factory tests, not redundantly here.

import { AggregateService } from './aggregate.service';
import { ComputeService } from '../compute/compute.service';
import { IngestService } from '../ingest/ingest.service';
import { IngestionRunRepository } from '../../storage/IngestionRunRepository';
import { ObservedPersonRepository } from '../../storage/ObservedPersonRepository';
import { PoliciesService } from '../policies/policies.service';
import { PointAwardInsert, PointAwardRepository } from '../../storage/PointAwardRepository';
import { TournamentRecordRepository } from '../../storage/TournamentRecordRepository';
import type { Mocked } from 'vitest';

vi.mock('competition-factory', async (importActual) => ({
  // the award window is the factory's own definition (common/awardWindow.ts), so it is the real one here
  tools: ((await importActual()) as any).tools,
  scaleEngine: {
    generateRankingList: vi.fn(),
    getTournamentPointAwards: vi.fn(),
  },
  // IngestService extracts match results (R5); these records carry no matchUps.
  matchUpGovernor: { allTournamentMatchUps: vi.fn(() => ({ matchUps: [] })) },
  // PoliciesService destructures POLICY_TYPE_RANKING_POINTS at module load.
  policyConstants: { POLICY_TYPE_RANKING_POINTS: 'rankingPoints' },
  // PoliciesService falls back to BASIC at runtime; this spec wires its
  // own resolvePolicy mock, but the destructure still needs the symbol.
  fixtures: { policies: {} },
}));

import { scaleEngine } from 'competition-factory';

const POLICY_NAME = 'TE Hybrid 2026';
const POLICY_VERSION = '2026.01';
const TE = 'TENNIS_EUROPE';
const ITF = 'ITF';
const ATP = 'ATP';

// Four players mirror the TE production-list pattern.
const PERSON_ITF_ONLY = '00000000-0000-0000-0000-000000000001';
const PERSON_ITF_AND_ATP = '00000000-0000-0000-0000-000000000002';
const PERSON_TE_HEAVY = '00000000-0000-0000-0000-000000000003';
const PERSON_TE_ONLY = '00000000-0000-0000-0000-000000000004';

// Authority-grouped awards per person. Numbers chosen to keep the
// assertions readable rather than to match any specific TE entry verbatim.
const SCRIPTED_AWARDS = {
  TE_TOURNAMENT: [
    { personId: PERSON_TE_HEAVY, points: 1380, pointsAuthority: TE },
    { personId: PERSON_TE_ONLY, points: 540, pointsAuthority: TE },
  ],
  ITF_TOURNAMENT: [
    { personId: PERSON_ITF_ONLY, points: 2568, pointsAuthority: ITF },
    { personId: PERSON_ITF_AND_ATP, points: 2409, pointsAuthority: ITF },
    { personId: PERSON_TE_HEAVY, points: 898, pointsAuthority: ITF },
  ],
  ATP_TOURNAMENT: [{ personId: PERSON_ITF_AND_ATP, points: 160, pointsAuthority: ATP }],
};

function buildAward(personId: string, points: number, pointsAuthority: string, drawId: string) {
  return {
    participantId: personId,
    personId,
    drawId,
    eventType: 'SINGLES',
    points,
    positionPoints: points,
    perWinPoints: 0,
    qualityWinPoints: 0,
    bonusPoints: 0,
    winCount: 1,
    rangeAccessor: '1',
    endDate: '2026-05-15',
    pointsAuthority,
  };
}

function buildTournament(tournamentId: string) {
  return {
    tournamentId,
    endDate: '2026-05-15',
    participants: [],
  };
}

function mockPool() {
  const client: any = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }), release: vi.fn() };
  return { connect: vi.fn().mockResolvedValue(client), _client: client };
}

function mockPolicies(): Mocked<PoliciesService> {
  const base: any = {
    resolvePolicy: vi.fn().mockResolvedValue({
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
      policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 365 } } },
    }),
  };
  return base;
}

function mockCompute(awards: any[]): Mocked<ComputeService> {
  const base: any = { compute: vi.fn().mockReturnValue({ awards }) };
  return base;
}

function mockRuns(runId: string): Mocked<IngestionRunRepository> {
  const base: any = {
    insert: vi.fn().mockResolvedValue({
      ingestionRunId: runId,
      tournamentId: 'T',
      source: 'manual',
      sourceRef: null,
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
      ingestedAt: '2026-05-16T00:00:00Z',
      identityStatus: 'resolved',
      supersededBy: null,
    }),
    supersede: vi.fn().mockResolvedValue(0),
    findActiveByTournament: vi.fn().mockResolvedValue(null),
    listRuns: vi.fn().mockResolvedValue([]),
  };
  return base;
}

function mockRecords(): Mocked<TournamentRecordRepository> {
  const base: any = { insertSnapshot: vi.fn().mockResolvedValue({}), latestForTournament: vi.fn().mockResolvedValue(null) };
  return base;
}

function mockObserved(): Mocked<ObservedPersonRepository> {
  const base: any = {
    bulkUpsert: vi.fn().mockResolvedValue(undefined),
    findById: vi.fn().mockResolvedValue(null),
    birthDatesFor: vi.fn().mockResolvedValue(new Map()),
  };
  return base;
}

function mockAwardsRepo(initial: PointAwardInsert[] = []): Mocked<PointAwardRepository> {
  const captured: PointAwardInsert[] = [...initial];
  const base: any = {
    captured,
    bulkInsert: vi.fn(async (_client: any, awards: PointAwardInsert[]) => {
      captured.push(...awards);
      return awards.length;
    }),
    findByPolicyAndWindow: vi.fn(async (query: any) => {
      const matches = captured.filter((a) => a.policyName === query.policyName && a.policyVersion === query.policyVersion);
      const filtered = query.authorityFilter ? matches.filter((a) => query.authorityFilter.includes(a.pointsAuthority ?? 'UNSPECIFIED')) : matches;
      // Project to PointAwardRow shape — only the fields the aggregator
      // reads back out of the row projection matter for this test.
      return filtered.map((a) => ({
        awardId: 'row-' + (a.drawId ?? 'unknown'),
        ingestionRunId: a.ingestionRunId,
        personId: a.personId,
        personResolution: 'resolved',
        tournamentId: a.tournamentId,
        drawId: a.drawId,
        eventType: a.eventType,
        points: a.points,
        positionPoints: a.positionPoints ?? 0,
        perWinPoints: a.perWinPoints ?? 0,
        qualityWinPoints: a.qualityWinPoints ?? 0,
        bonusPoints: a.bonusPoints ?? 0,
        linePoints: a.linePoints ?? 0,
        winCount: a.winCount ?? 0,
        rangeAccessor: a.rangeAccessor,
        endDate: a.endDate,
        policyName: a.policyName,
        policyVersion: a.policyVersion,
        pointsAuthority: a.pointsAuthority,
      }));
    }),
    findByPersonId: vi.fn(),
    rewriteAfterMerge: vi.fn(),
  };
  return base;
}

async function ingestThreeTournaments(awardsRepo: Mocked<PointAwardRepository>) {
  const policies = mockPolicies();
  const records = mockRecords();
  const observed = mockObserved();

  for (const [shortId, awards] of Object.entries(SCRIPTED_AWARDS)) {
    const tournamentId = `T-${shortId}`;
    const drawId = `D-${shortId}`;
    const factoryAwards = awards.map((a) => buildAward(a.personId, a.points, a.pointsAuthority, drawId));
    const service = new IngestService(
      mockPool() as any,
      policies,
      mockCompute(factoryAwards),
      mockRuns(`run-${shortId}`),
      records,
      observed,
      awardsRepo,
      // PersonsClient stub — every call returns `incomplete` so federated
      // rank list tests stay on the source personIds they own.
      { resolve: async () => ({ status: 'incomplete' }) } as any,
      // QualityRankService stub — the unstamped result, as for a policy with
      // no quality-win profiles.
      {
        stamp: async ({ tournamentRecord }: any) => ({
          computeRecords: [tournamentRecord],
          snapshotIds: [],
          stamped: 0,
          supplied: 0,
        }),
      } as any,
      { bulkInsert: async (_client: any, rows: any[]) => rows.length } as any,
    );
    await service.ingest({ tournamentRecord: buildTournament(tournamentId), source: 'manual' });
  }
}

describe('Federated rank list (TE-pattern E2E)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists pointsAuthority on every award inserted from each tournament', async () => {
    const awardsRepo = mockAwardsRepo();
    await ingestThreeTournaments(awardsRepo);

    const inserts = (awardsRepo as any).captured as PointAwardInsert[];
    const expectedCount = SCRIPTED_AWARDS.TE_TOURNAMENT.length + SCRIPTED_AWARDS.ITF_TOURNAMENT.length + SCRIPTED_AWARDS.ATP_TOURNAMENT.length;
    expect(inserts).toHaveLength(expectedCount);

    const authorities = new Set(inserts.map((i) => i.pointsAuthority));
    expect(authorities).toEqual(new Set([TE, ITF, ATP]));

    expect(inserts.filter((i) => i.pointsAuthority === TE)).toHaveLength(2);
    expect(inserts.filter((i) => i.pointsAuthority === ITF)).toHaveLength(3);
    expect(inserts.filter((i) => i.pointsAuthority === ATP)).toHaveLength(1);
  });

  it('reproduces the TE pattern: an ITF-only player outranks a TE-only player at equal weighting', async () => {
    const awardsRepo = mockAwardsRepo();
    await ingestThreeTournaments(awardsRepo);

    // Stub generateRankingList to return entries sorted by summed points
    // per person across whatever pointAwards we hand it. This is a
    // deliberately simple stand-in for the real factory aggregator — the
    // real one applies aggregationRules, but for this test we only care
    // that the awards reach it with the right authorities and weights.
    (scaleEngine as any).generateRankingList.mockImplementation(({ pointAwards }: any) => {
      const totals = new Map<string, number>();
      for (const a of pointAwards) totals.set(a.personId, (totals.get(a.personId) ?? 0) + a.points);
      return [...totals.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([personId, totalPoints], i) => ({ rank: i + 1, personId, totalPoints, countingResults: 0, meetsMinimum: true }));
    });

    const service = new AggregateService(awardsRepo, mockObserved(), { pairRecords: vi.fn().mockResolvedValue([]) } as any);
    const result = await service.aggregate({
      policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 365 } } },
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
      asOfDate: '2026-05-16',
      authorityFilter: [TE, ITF, ATP],
    });

    const ranked = result.entries;
    expect(ranked).toHaveLength(4);
    expect(ranked[0].personId).toEqual(PERSON_ITF_AND_ATP); // 2409 + 160 = 2569
    expect(ranked[1].personId).toEqual(PERSON_ITF_ONLY); // 2568
    expect(ranked[2].personId).toEqual(PERSON_TE_HEAVY); // 1380 + 898 = 2278
    expect(ranked[3].personId).toEqual(PERSON_TE_ONLY); // 540

    // The defining TE-pattern assertion: the player with zero TE-circuit
    // points still ranks ahead of the player who only played TE events.
    const itfOnly = ranked.findIndex((e) => e.personId === PERSON_ITF_ONLY);
    const teOnly = ranked.findIndex((e) => e.personId === PERSON_TE_ONLY);
    expect(itfOnly).toBeLessThan(teOnly);
  });

  it('flips the ordering when authorityWeights down-weight external authorities', async () => {
    const awardsRepo = mockAwardsRepo();
    await ingestThreeTournaments(awardsRepo);

    // the real factory ranks, so the weights are the factory's authority rules at work (7.33.0), not this service's
    const actual: any = await vi.importActual('competition-factory');
    (scaleEngine as any).generateRankingList.mockImplementation(actual.scaleEngine.generateRankingList);

    const service = new AggregateService(awardsRepo, mockObserved(), { pairRecords: vi.fn().mockResolvedValue([]) } as any);
    const result = await service.aggregate({
      policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 365 } } },
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
      asOfDate: '2026-05-16',
      authorityFilter: [TE, ITF, ATP],
      authorityWeights: { [TE]: 1.0, [ITF]: 0.5, [ATP]: 0.5 },
    });

    // Expected weighted totals:
    //   TE_HEAVY:    1380*1.0 + 898*0.5            = 1829
    //   ITF_AND_ATP: 2409*0.5 + 160*0.5            = 1284.5
    //   ITF_ONLY:    2568*0.5                       = 1284
    //   TE_ONLY:     540*1.0                        =  540
    const ranked = result.entries;
    expect(ranked[0].personId).toEqual(PERSON_TE_HEAVY);
    expect(ranked[0].totalPoints).toBeCloseTo(1829, 5);
    expect(ranked[1].personId).toEqual(PERSON_ITF_AND_ATP);
    expect(ranked[1].totalPoints).toBeCloseTo(1284.5, 5);
    expect(ranked[2].personId).toEqual(PERSON_ITF_ONLY);
    expect(ranked[2].totalPoints).toBeCloseTo(1284, 5);
    expect(ranked[3].personId).toEqual(PERSON_TE_ONLY);
    expect(ranked[3].totalPoints).toBeCloseTo(540, 5);

    // The TE-heavy player overtakes the ITF-only player only because the
    // weights down-weighted external authorities. The pipeline must be
    // expressing the consumer's preference, not the source data's bias.
    const teHeavy = ranked.findIndex((e) => e.personId === PERSON_TE_HEAVY);
    const itfOnly = ranked.findIndex((e) => e.personId === PERSON_ITF_ONLY);
    expect(teHeavy).toBeLessThan(itfOnly);
  });

  it('excludes awards whose authority is not in the filter', async () => {
    const awardsRepo = mockAwardsRepo();
    await ingestThreeTournaments(awardsRepo);

    (scaleEngine as any).generateRankingList.mockImplementation(({ pointAwards }: any) => pointAwards);

    const service = new AggregateService(awardsRepo, mockObserved(), { pairRecords: vi.fn().mockResolvedValue([]) } as any);
    await service.aggregate({
      policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 365 } } },
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
      asOfDate: '2026-05-16',
      authorityFilter: [TE],
    });

    const [[generateArgs]] = (scaleEngine as any).generateRankingList.mock.calls;
    const submittedAuthorities = new Set(generateArgs.pointAwards.map((a: any) => a.pointsAuthority));
    expect(submittedAuthorities).toEqual(new Set([TE]));
  });
});
