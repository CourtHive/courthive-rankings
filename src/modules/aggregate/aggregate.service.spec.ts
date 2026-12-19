// AggregateService unit tests. The factory's scaleEngine is mocked via
// vi.mock so the test stays hermetic and doesn't pull in the real
// factory dist. The awards repository is also mocked.

import { Logger } from '@nestjs/common';

import { AggregateService } from './aggregate.service';
import { ObservedPersonRepository } from '../../storage/ObservedPersonRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import type { Mocked } from 'vitest';

const { deriveRankingList } = vi.hoisted(() => ({ deriveRankingList: vi.fn() }));

vi.mock('competition-factory', async (importActual) => {
  const { tools } = await importActual<typeof import('competition-factory')>();
  return {
    scaleEngine: { generateRankingList: vi.fn() },
    tools: { ...tools, rankings: { ...tools.rankings, deriveRankingList } },
  };
});

// Re-import the mocked module so individual tests can tweak return values.
import { scaleEngine } from 'competition-factory';

function makeRepo(rows: any[] = []): Mocked<PointAwardRepository> {
  const base: any = {
    findByPolicyAndWindow: vi.fn().mockResolvedValue(rows),
    bulkInsert: vi.fn(),
    findByPersonId: vi.fn(),
    rewriteAfterMerge: vi.fn(),
  };
  return base;
}

function makeObserved(dobMap: Map<string, string> = new Map()): Mocked<ObservedPersonRepository> {
  const base: any = {
    bulkUpsert: vi.fn(),
    findById: vi.fn(),
    birthDatesFor: vi.fn().mockResolvedValue(dobMap),
  };
  return base;
}

// Mirrors MatchResultRepository.pairRecords per A1: win counts per ordered pair.
function makeMatchResults(records: any[] = []): any {
  return { pairRecords: vi.fn().mockResolvedValue(records), bulkInsert: vi.fn(), rewriteAfterMerge: vi.fn() };
}

const POLICY_DEFINITIONS = {
  rankingPoints: {
    policyName: 'BASIC',
    policyVersion: '1.0.0',
    aggregationRules: { rollingPeriodDays: 365 },
    pointPoolModel: 'both',
  },
};

describe('AggregateService.aggregate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads awards from the policy/version window and passes them to generateRankingList', async () => {
    const rows = [
      {
        awardId: 'a-1',
        ingestionRunId: 'r-1',
        personId: 'p-1',
        personResolution: 'resolved',
        tournamentId: 'T-1',
        drawId: 'D-1',
        eventType: 'SINGLES',
        ageCategoryCode: 'U14',
        gender: 'M',
        points: 100,
        positionPoints: 100,
        perWinPoints: 0,
        qualityWinPoints: 0,
        bonusPoints: 0,
        linePoints: 0,
        winCount: 1,
        rangeAccessor: 'finalist',
        endDate: '2026-05-15',
        policyName: 'BASIC',
        policyVersion: '1.0.0',
      },
    ];
    const repo = makeRepo(rows);
    (scaleEngine as any).generateRankingList.mockReturnValue([
      { rank: 1, personId: 'p-1', totalPoints: 100, countingResults: 1, meetsMinimum: true },
    ]);

    const service = new AggregateService(repo, makeObserved(), makeMatchResults());
    const result = await service.aggregate({
      policyDefinitions: POLICY_DEFINITIONS,
      policyName: 'BASIC',
      policyVersion: '1.0.0',
      asOfDate: '2026-05-16',
      ageCategoryCode: 'U14',
      gender: 'M',
    });

    expect(repo.findByPolicyAndWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        policyName: 'BASIC',
        policyVersion: '1.0.0',
        ageCategoryCode: 'U14',
        gender: 'M',
      }),
    );
    expect((scaleEngine as any).generateRankingList).toHaveBeenCalledWith(
      expect.objectContaining({
        aggregationRules: POLICY_DEFINITIONS.rankingPoints.aggregationRules,
        asOfDate: '2026-05-16',
        pointPoolModel: 'both',
        categoryFilter: { ageCategoryCodes: ['U14'], genders: ['M'] },
      }),
    );
    expect(result.entries).toHaveLength(1);
    expect(result.rollingPeriodDays).toBe(365);
  });

  describe('head-to-head (R5)', () => {
    async function comparatorFor(rules: any, records: any[], list: { discipline?: string } = {}) {
      (scaleEngine as any).generateRankingList.mockReturnValue([]);
      const matchResults = makeMatchResults(records);
      const service = new AggregateService(makeRepo([]), makeObserved(), matchResults);
      await service.aggregate({
        policyDefinitions: { rankingPoints: { aggregationRules: { rollingPeriodDays: 365, ...rules } } },
        policyName: 'FED',
        policyVersion: '2026',
        asOfDate: '2026-05-16',
        bodyId: 'FED',
        ...list,
      });
      const [args] = (scaleEngine as any).generateRankingList.mock.calls[0];
      return { headToHead: args.headToHead, matchResults };
    }

    it('ranks the player who won more of their meetings ahead (negative = A first)', async () => {
      const { headToHead, matchResults } = await comparatorFor({ tiebreakCriteria: ['headToHead'] }, [
        { winnerPersonId: 'p-a', loserPersonId: 'p-b', wins: 2 },
        { winnerPersonId: 'p-b', loserPersonId: 'p-a', wins: 1 },
      ]);

      expect(headToHead('p-a', 'p-b')).toBeLessThan(0);
      expect(headToHead('p-b', 'p-a')).toBeGreaterThan(0);
      expect(headToHead('p-a', 'p-never-met')).toBe(0);
      // Read over the same pool as the awards: window, scope, policy, singles.
      expect(matchResults.pairRecords).toHaveBeenCalledWith({
        policyName: 'FED',
        policyVersion: '2026',
        fromEndDate: '2025-05-16',
        toEndDate: '2026-05-16',
        providerIds: ['FED'],
        eventType: 'SINGLES',
      });
    });

    it('reads nothing when the policy does not break ties by head-to-head, or the list is doubles', async () => {
      const notAsked = await comparatorFor({ tiebreakCriteria: ['highestSingleResult'] }, []);
      expect(notAsked.headToHead).toBeUndefined();
      expect(notAsked.matchResults.pairRecords).not.toHaveBeenCalled();

      vi.clearAllMocks();
      const doubles = await comparatorFor({ tiebreakCriteria: ['headToHead'] }, [], { discipline: 'DOUBLES' });
      expect(doubles.headToHead).toBeUndefined();
      expect(doubles.matchResults.pairRecords).not.toHaveBeenCalled();
    });
  });

  describe('derived rankings', () => {
    const U16_FROM_U18 = {
      name: 'U16-from-U18',
      category: { ageCategoryCodes: ['U16'] },
      derivedFrom: { ageCategoryCodes: ['U18'] },
      filter: { ageRange: { max: 16 } },
    };

    async function aggregateWith(derivedRankings: any[], list: { ageCategoryCode?: string; gender?: string }) {
      const service = new AggregateService(makeRepo([]), makeObserved(), makeMatchResults());
      return service.aggregate({
        policyDefinitions: {
          rankingPoints: { aggregationRules: { rollingPeriodDays: 365 }, derivedRankings },
        },
        policyName: 'FED2',
        policyVersion: '2026',
        asOfDate: '2026-05-16',
        ...list,
      });
    }

    beforeEach(() => {
      (scaleEngine as any).generateRankingList.mockReturnValue([
        { rank: 1, personId: 'p-1', totalPoints: 50, countingResults: [], meetsMinimum: true },
      ]);
      deriveRankingList.mockReturnValue([{ rank: 1, personId: 'p-1', totalPoints: 50 }]);
    });

    it('derives a list whose source is the list being generated, keyed by its target category', async () => {
      const result = await aggregateWith([U16_FROM_U18], { ageCategoryCode: 'U18' });

      expect(deriveRankingList).toHaveBeenCalledWith(
        expect.objectContaining({ filter: { ageRange: { max: 16 } }, asOfDate: '2026-05-16' }),
      );
      expect(result.derived).toEqual([
        { name: 'U16-from-U18', ageCategoryCode: 'U16', entries: [{ rank: 1, personId: 'p-1', totalPoints: 50 }] },
      ]);
    });

    it('does not apply a spec to a list that is not its source', async () => {
      // Before R3 every declared spec ran against every list: a U14 generation
      // computed a "U16" from U14 entries, harmless only while it was discarded.
      const result = await aggregateWith([U16_FROM_U18], { ageCategoryCode: 'U14' });

      expect(deriveRankingList).not.toHaveBeenCalled();
      expect(result.derived).toEqual([]);
    });

    it('does not apply a gendered spec to the other gender', async () => {
      const girlsOnly = { ...U16_FROM_U18, derivedFrom: { ageCategoryCodes: ['U18'], genders: ['FEMALE'] } };

      expect((await aggregateWith([girlsOnly], { ageCategoryCode: 'U18', gender: 'MALE' })).derived).toEqual([]);
      expect((await aggregateWith([girlsOnly], { ageCategoryCode: 'U18', gender: 'FEMALE' })).derived).toHaveLength(1);
    });

    it('derives from an EMPTY source too, so the two lists publish in step', async () => {
      (scaleEngine as any).generateRankingList.mockReturnValue([]);
      deriveRankingList.mockReturnValue([]);

      const result = await aggregateWith([U16_FROM_U18], { ageCategoryCode: 'U18' });

      expect(result.derived).toEqual([{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: [] }]);
    });

    it('skips a spec with no single target category, and says so', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const twoTargets = { ...U16_FROM_U18, category: { ageCategoryCodes: ['U14', 'U16'] } };

      const result = await aggregateWith([twoTargets, { ...U16_FROM_U18, category: {} }], { ageCategoryCode: 'U18' });

      expect(result.derived).toEqual([]);
      expect(deriveRankingList).not.toHaveBeenCalled();
      // A2: a list the policy declares and nobody can find must be visible.
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('NOT published'));
      warn.mockRestore();
    });
  });

  it('forwards authorityFilter to the awards query, and both authority rules to the factory', async () => {
    const rows = [
      {
        awardId: 'a-1',
        ingestionRunId: 'r-1',
        personId: 'p-1',
        personResolution: 'resolved',
        tournamentId: 'T-1',
        drawId: 'D-1',
        eventType: 'SINGLES',
        points: 100,
        positionPoints: 80,
        perWinPoints: 20,
        qualityWinPoints: 0,
        bonusPoints: 0,
        linePoints: 0,
        winCount: 1,
        rangeAccessor: '1',
        endDate: '2026-05-15',
        policyName: 'BASIC',
        policyVersion: '1.0.0',
        pointsAuthority: 'ATP',
      },
      {
        awardId: 'a-2',
        ingestionRunId: 'r-1',
        personId: 'p-1',
        personResolution: 'resolved',
        tournamentId: 'T-2',
        drawId: 'D-2',
        eventType: 'SINGLES',
        points: 50,
        positionPoints: 50,
        perWinPoints: 0,
        qualityWinPoints: 0,
        bonusPoints: 0,
        linePoints: 0,
        winCount: 0,
        rangeAccessor: '2',
        endDate: '2026-05-10',
        policyName: 'BASIC',
        policyVersion: '1.0.0',
        pointsAuthority: 'ITF',
      },
    ];
    const repo = makeRepo(rows);
    (scaleEngine as any).generateRankingList.mockReturnValue([]);

    const service = new AggregateService(repo, makeObserved(), makeMatchResults());
    await service.aggregate({
      policyDefinitions: POLICY_DEFINITIONS,
      policyName: 'BASIC',
      policyVersion: '1.0.0',
      asOfDate: '2026-05-16',
      authorityFilter: ['ATP', 'ITF'],
      authorityWeights: { ATP: 1.0, ITF: 0.5 },
    });

    expect(repo.findByPolicyAndWindow).toHaveBeenCalledWith(
      expect.objectContaining({ authorityFilter: ['ATP', 'ITF'] }),
    );

    const [[generateArgs]] = (scaleEngine as any).generateRankingList.mock.calls;
    // the factory applies the rank list's authority rules (7.33.0); this service no longer weights awards itself
    expect(generateArgs.authorityFilter).toEqual(['ATP', 'ITF']);
    expect(generateArgs.authorityWeights).toEqual({ ATP: 1.0, ITF: 0.5 });

    // so the awards reach the factory as stored, unweighted
    const submittedAwards = generateArgs.pointAwards;
    expect(submittedAwards).toHaveLength(2);
    const itfAward = submittedAwards.find((a: any) => a.pointsAuthority === 'ITF');
    expect(itfAward).toMatchObject({ points: 50, positionPoints: 50 });
  });

  // Which providers the award pool is drawn from. The SQL these arguments
  // produce is covered against a real Postgres in
  // src/tests/integration/providerScopedAwards.integration.spec.ts — asserting
  // it here would only compare the query against the string its author wrote
  // (architectural standard A11). What is worth pinning here is the DEFAULTING
  // rule, which is pure logic and has three distinct branches.
  describe('provider scope', () => {
    async function scopeFor(args: Record<string, any>) {
      const repo = makeRepo([]);
      const service = new AggregateService(repo, makeObserved(), makeMatchResults());
      await service.aggregate({
        policyDefinitions: POLICY_DEFINITIONS,
        policyName: 'FED',
        policyVersion: '1.0.0',
        asOfDate: '2026-09-01',
        ...args,
      });
      return repo.findByPolicyAndWindow.mock.calls[0][0];
    }

    it('scopes the pool to a named body', async () => {
      expect((await scopeFor({ bodyId: 'FED-SOUTH' })).providerIds).toEqual(['FED-SOUTH']);
    });

    it('lets an explicit providerIds override the body — a body may aggregate its sections', async () => {
      const query = await scopeFor({
        bodyId: 'FED',
        providerIds: ['FED-SOUTH', 'FED-NORTH'],
      });
      expect(query.providerIds).toEqual(['FED-SOUTH', 'FED-NORTH']);
    });

    it('leaves the pool unscoped when neither is given, as every pre-0010 caller expects', async () => {
      expect((await scopeFor({})).providerIds).toBeUndefined();
    });

    it('forwards the discipline split', async () => {
      expect((await scopeFor({ discipline: 'DOUBLES' })).discipline).toBe('DOUBLES');
    });
  });

  it('throws when policyDefinitions lacks the rankingPoints key', async () => {
    const repo = makeRepo([]);
    const service = new AggregateService(repo, makeObserved(), makeMatchResults());
    await expect(
      service.aggregate({
        policyDefinitions: {},
        policyName: 'X',
        policyVersion: '1',
        asOfDate: '2026-05-16',
      }),
    ).rejects.toThrow(/rankingPoints/);
  });
});
