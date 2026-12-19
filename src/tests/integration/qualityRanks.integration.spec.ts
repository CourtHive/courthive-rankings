// Quality-win ranks from our own lists, against a REAL Postgres — R4 of
// the design notes (gap G2).
//
// QualityRankService reads the rank each player held on the national list for
// their event's division, from the newest CURRENT snapshot dated on or before
// the tournament start, and stamps it on a copy of the record. Which snapshot
// is "as of tournament start" is a property of the data -- a later edition, a
// superseded revision, a list split by discipline or not -- so it is asserted
// against published lists, not against a mocked repository.

import { Pool } from 'pg';

import { QualityRankService } from '../../modules/ingest/quality-ranks.service';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { SnapshotsService } from '../../modules/snapshots/snapshots.service';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { RankingListRepository } from '../../storage/RankingListRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { createScratchDatabase, Scratch } from './harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const POLICY = {
  policyName: 'FED',
  policyVersion: '2026',
  policyDefinitions: {
    rankingPoints: { qualityWinProfiles: [{ rankingScaleName: 'FED_JUNIOR', rankingRanges: [] }] },
  },
};

/** Publishes editions of a list through the real generator; only the aggregator is stubbed. */
function publisher(pool: Pool) {
  const state: { entries: any[] } = { entries: [] };
  const service = new SnapshotsService(
    pool,
    { resolvePolicy: vi.fn().mockResolvedValue(POLICY) } as any,
    { aggregate: vi.fn(async () => ({ entries: state.entries, derived: [], rollingPeriodDays: 365 })) } as any,
    new RankingSnapshotRepository(pool),
    new RankingEntryRepository(pool),
    new PointAwardRepository(pool),
    new RankingListRepository(pool),
    new CurrentRankingRepository(pool),
  );
  return {
    async publish(list: Record<string, any>, asOfDate: string, ranked: string[]) {
      state.entries = ranked.map((personId, index) => ({ personId, rank: index + 1, totalPoints: 100 - index }));
      return service.generate({ ...list, asOfDate });
    },
  };
}

function stamper(pool: Pool) {
  return new QualityRankService(
    pool,
    new RankingListRepository(pool),
    new RankingSnapshotRepository(pool),
    new RankingEntryRepository(pool),
  );
}

const B16 = { ageCategoryCode: 'U16', gender: 'MALE', discipline: 'SINGLES' as const };

function participant(participantId: string, personId: string, timeItems?: any[]) {
  return { participantId, participantType: 'INDIVIDUAL', person: { personId }, ...(timeItems ? { timeItems } : {}) };
}

function singlesEvent(eventId: string, ageCategoryCode: string, participantIds: string[]) {
  return {
    eventId,
    eventType: 'SINGLES',
    gender: 'MALE',
    category: { ageCategoryCode },
    entries: participantIds.map((participantId) => ({ participantId })),
  };
}

function record(overrides: Record<string, any> = {}) {
  return {
    tournamentId: 'T-1',
    startDate: '2026-06-10',
    endDate: '2026-06-14',
    participants: [participant('P-a', 'src-a'), participant('P-b', 'src-b'), participant('P-c', 'src-c')],
    events: [singlesEvent('E-16', 'U16', ['P-a', 'P-b', 'P-c'])],
    ...overrides,
  };
}

/** The participant's stamped rank for the scale, read the way the engine reads it. */
function rankOf(rec: any, participantId: string): number | undefined {
  const items = rec.participants.find((p: any) => p.participantId === participantId)?.timeItems ?? [];
  return items.find((i: any) => i.itemType === 'SCALE.RANKING.SINGLES.FED_JUNIOR')?.itemValue;
}

describe('QualityRankService — ranks as of tournament start, from our lists', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('quality_ranks');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  // Canonical ids: what the lists are keyed by after persons resolution.
  const canonicalIds = new Map([
    ['src-a', 'person-a'],
    ['src-b', 'person-b'],
    ['src-c', 'person-c'],
  ]);

  it('stamps the rank held in the newest edition on or before the start — not one published after it', async () => {
    const lists = publisher(scratch.pool);
    const before = await lists.publish(B16, '2026-06-01', ['person-b', 'person-a']);
    await lists.publish(B16, '2026-06-15', ['person-a', 'person-b']); // after the start: must not be read

    const source = record();
    const result = await stamper(scratch.pool).stamp({ tournamentRecord: source, ...POLICY, canonicalIds });

    const [copy] = result.computeRecords;
    expect(rankOf(copy, 'P-b')).toBe(1);
    expect(rankOf(copy, 'P-a')).toBe(2);
    expect(rankOf(copy, 'P-c')).toBeUndefined(); // unranked: no stamp, the policy decides
    expect(result).toMatchObject({ snapshotIds: [before.snapshotId], stamped: 2, supplied: 0 });
    // The item is dated as the edition, and `createdAt` with it, so the
    // engine's newest-by-createdAt pick cannot prefer it wrongly.
    const item = copy.participants[1].timeItems[0];
    expect(item).toMatchObject({ itemDate: '2026-06-01', createdAt: '2026-06-01' });
    // The stored record is the source as received.
    expect(source.participants.every((p: any) => !p.timeItems)).toBe(true);
  });

  it('reads the CURRENT revision of an edition, not a superseded one', async () => {
    const lists = publisher(scratch.pool);
    await lists.publish(B16, '2026-06-01', ['person-a', 'person-b']);
    const regenerated = await lists.publish(B16, '2026-06-01', ['person-b', 'person-a']);

    const result = await stamper(scratch.pool).stamp({ tournamentRecord: record(), ...POLICY, canonicalIds });

    expect(rankOf(result.computeRecords[0], 'P-b')).toBe(1);
    expect(result.snapshotIds).toEqual([regenerated.snapshotId]);
  });

  it('falls back to a list not split by discipline', async () => {
    const lists = publisher(scratch.pool);
    const { discipline: _omitted, ...undivided } = B16;
    await lists.publish(undivided, '2026-06-01', ['person-c']);

    const result = await stamper(scratch.pool).stamp({ tournamentRecord: record(), ...POLICY, canonicalIds });

    expect(rankOf(result.computeRecords[0], 'P-c')).toBe(1);
  });

  it('reads only the NATIONAL list — a section list of the same division is not D1', async () => {
    const lists = publisher(scratch.pool);
    await lists.publish({ ...B16, bodyId: 'FED-SOUTH' }, '2026-06-01', ['person-a']);

    const source = record();
    const result = await stamper(scratch.pool).stamp({ tournamentRecord: source, ...POLICY, canonicalIds });

    expect(result).toMatchObject({ computeRecords: [source], snapshotIds: [], stamped: 0 });
  });

  it('leaves a division that arrived with ranks exactly as supplied — none of ours added, none removed', async () => {
    // The federation's official list reaches a run as ranks in the record.
    // That is the input, and the run does not modify it (2026-10-21).
    const lists = publisher(scratch.pool);
    await lists.publish(B16, '2026-06-01', ['person-b', 'person-c']);
    const official = { itemType: 'SCALE.RANKING.SINGLES.FED_JUNIOR', itemValue: 400, itemDate: '2026-06-01' };
    const source = record({
      participants: [participant('P-a', 'src-a', [official]), participant('P-b', 'src-b'), participant('P-c', 'src-c')],
    });

    const result = await stamper(scratch.pool).stamp({ tournamentRecord: source, ...POLICY, canonicalIds });

    expect(result).toMatchObject({ computeRecords: [source], snapshotIds: [], stamped: 0, supplied: 1 });
    // P-b and P-c are ranked on OUR list but unranked on the supplied one:
    // they stay unranked, or the run would rank people the federation did not.
    expect(rankOf(result.computeRecords[0], 'P-b')).toBeUndefined();
    expect(source.participants[0].timeItems).toEqual([official]);
  });

  it('stamps only the divisions that arrived without ranks, and splits the compute for a player in both', async () => {
    const lists = publisher(scratch.pool);
    await lists.publish({ ...B16, ageCategoryCode: 'U18' }, '2026-06-01', ['person-c', 'person-b']);
    const official = { itemType: 'SCALE.RANKING.SINGLES.FED_JUNIOR', itemValue: 7, itemDate: '2026-06-01' };
    const source = record({
      participants: [participant('P-a', 'src-a', [official]), participant('P-b', 'src-b'), participant('P-c', 'src-c')],
      // U16 arrived ranked (P-a); U18 did not. P-b plays both.
      events: [singlesEvent('E-16', 'U16', ['P-a', 'P-b']), singlesEvent('E-18', 'U18', ['P-b', 'P-c'])],
    });

    const result = await stamper(scratch.pool).stamp({ tournamentRecord: source, ...POLICY, canonicalIds });

    expect(result.supplied).toBe(1);
    const [u16, u18] = result.computeRecords;
    expect(u16.events.map((e: any) => e.eventId)).toEqual(['E-16']);
    // The supplied division's copy carries only what was supplied: P-b gets no
    // U18 rank where the U16 matches would read it.
    expect([rankOf(u16, 'P-a'), rankOf(u16, 'P-b')]).toEqual([7, undefined]);
    expect([rankOf(u18, 'P-b'), rankOf(u18, 'P-c')]).toEqual([2, 1]);
  });

  it('computes per division when a player is entered in two', async () => {
    const lists = publisher(scratch.pool);
    await lists.publish(B16, '2026-06-01', ['person-a', 'person-b']);
    await lists.publish({ ...B16, ageCategoryCode: 'U18' }, '2026-06-01', ['person-b', 'person-a']);
    const doubles = { eventId: 'E-D', eventType: 'DOUBLES', entries: [] };
    const source = record({
      events: [singlesEvent('E-16', 'U16', ['P-a', 'P-b']), singlesEvent('E-18', 'U18', ['P-a', 'P-b']), doubles],
    });

    const result = await stamper(scratch.pool).stamp({ tournamentRecord: source, ...POLICY, canonicalIds });

    // One copy per singles division, one for the rest: every event exactly once.
    const eventIds = result.computeRecords.map((r: any) => r.events.map((e: any) => e.eventId));
    expect(eventIds).toEqual([['E-16'], ['E-18'], ['E-D']]);
    const [u16, u18] = result.computeRecords;
    expect([rankOf(u16, 'P-a'), rankOf(u16, 'P-b')]).toEqual([1, 2]);
    expect([rankOf(u18, 'P-a'), rankOf(u18, 'P-b')]).toEqual([2, 1]);
    expect(result.snapshotIds).toHaveLength(2);
  });

  it('stamps nothing for a policy without quality wins, or a record without a start date', async () => {
    const lists = publisher(scratch.pool);
    await lists.publish(B16, '2026-06-01', ['person-a']);
    const service = stamper(scratch.pool);

    const source = record();
    const noProfiles = await service.stamp({
      tournamentRecord: source,
      ...POLICY,
      policyDefinitions: { rankingPoints: {} },
      canonicalIds,
    });
    expect(noProfiles).toEqual({ computeRecords: [source], snapshotIds: [], stamped: 0, supplied: 0 });

    const undated = record({ startDate: undefined });
    const noStart = await service.stamp({ tournamentRecord: undated, ...POLICY, canonicalIds });
    expect(noStart.computeRecords).toEqual([undated]);
    expect(noStart.stamped).toBe(0);
  });
});
