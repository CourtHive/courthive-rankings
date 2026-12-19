// SnapshotsService persistence-mapping tests.
//
// Regression cover for a silent data loss: the service read `entry.bucketTotals`,
// which the factory aggregator never emitted (it emits `bucketBreakdown`), so
// `ranking_entries.bucket_totals` was written NULL for every entry of every
// bucketed policy. Nothing failed — the column simply stayed empty.

import { SnapshotsService } from './snapshots.service';

function makeService(entries: any[], countingBuckets?: any[]) {
  const client: any = { query: vi.fn().mockResolvedValue(undefined), release: vi.fn() };
  const pool: any = { connect: vi.fn().mockResolvedValue(client) };
  const policies: any = {
    resolvePolicy: vi.fn().mockResolvedValue({
      policyName: 'BASIC',
      policyVersion: '1.0.0',
      policyDefinitions: {
        rankingPoints: countingBuckets ? { aggregationRules: { countingBuckets } } : {},
      },
    }),
  };
  const aggregate: any = {
    aggregate: vi.fn().mockResolvedValue({ entries, derived: [], rollingPeriodDays: 365 }),
  };
  // Mirrors RankingSnapshotRepository per architectural standard A1.
  // `findPrevious` and `supersedeCurrent` are the two halves of a revision
  // (migration 0013): one decides what movement is measured against, the other
  // retires the row being replaced. A double missing either would let the
  // service look correct while writing a snapshot with no predecessor and two
  // live revisions of one date.
  const snapshots: any = {
    insert: vi.fn().mockResolvedValue({ snapshotId: 's-1', revision: 1 }),
    findPrevious: vi.fn().mockResolvedValue(null),
    findCurrent: vi.fn().mockResolvedValue(null),
    supersedeCurrent: vi.fn().mockResolvedValue(null),
    find: vi.fn(),
    list: vi.fn(),
    countList: vi.fn(),
  };
  // Mirrors RankingEntryRepository's real shape per A1 — `applyPriorRanks` is
  // what records movement inside the generate transaction, and a double missing
  // it would let a generation that silently records none look identical.
  const entriesRepo: any = {
    deleteForSnapshot: vi.fn().mockResolvedValue(0),
    applyPriorRanks: vi.fn().mockResolvedValue(0),
    bulkInsert: vi.fn().mockResolvedValue(0),
    findPageInSnapshot: vi.fn(),
    findOneInSnapshot: vi.fn(),
  };
  const awards: any = { findByPersonId: vi.fn() };
  // Mirrors CurrentRankingRepository per architectural standard A1. `applied`
  // is the field that decides whether generate logs a refresh or a skip, so a
  // double returning a bare {} would make a backdated no-op indistinguishable
  // from a real refresh.
  const current: any = {
    applyForSnapshot: vi.fn().mockResolvedValue({ removed: 0, written: 0, applied: true }),
  };
  // Mirrors RankingListRepository per A1: `resolve` is an upsert that returns
  // the STORED list, so it echoes the identity it was handed. The service reads
  // the snapshot's identity columns back off that row rather than off its own
  // arguments — a double that returned a fixed row would make every assertion
  // about which body a snapshot names pass regardless of what was asked for.
  const lists: any = {
    resolve: vi.fn().mockImplementation(async (_client: any, identity: any, opts: any = {}) => ({
      listId: 'l-1',
      policyName: identity.policyName,
      bodyId: identity.bodyId,
      discipline: identity.discipline ?? null,
      levelCode: identity.levelCode ?? null,
      ageCategoryCode: identity.ageCategoryCode ?? null,
      gender: identity.gender ?? null,
      displayName: null,
      cadenceDays: null,
      createdAt: '2026-09-01T00:00:00.000Z',
      endedAt: null,
      derivedFromListId: opts.derivedFromListId ?? null,
      created: false,
    })),
    reopen: vi.fn(),
    setCadence: vi.fn(),
  };

  const service = new SnapshotsService(pool, policies, aggregate, snapshots, entriesRepo, awards, lists, current);
  const warn = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  const log = vi.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
  return { service, entriesRepo, client, warn, log, snapshots, awards, aggregate, lists, current };
}

function bucketedEntry(overrides: any = {}) {
  return {
    personId: 'p-1',
    rank: 1,
    totalPoints: 920,
    meetsMinimum: true,
    countingResults: [{ points: 500 }, { points: 300 }, { points: 120 }],
    droppedResults: [],
    bucketBreakdown: [
      { bucketName: 'Singles', bucketTotal: 800, countingResults: [], droppedResults: [] },
      { bucketName: 'Doubles', bucketTotal: 120, countingResults: [], droppedResults: [] },
    ],
    ...overrides,
  };
}

describe('SnapshotsService.generate — entry persistence mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('derives bucketTotals from bucketBreakdown when the aggregator supplies only the breakdown', async () => {
    const { service, entriesRepo } = makeService([bucketedEntry()]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts).toHaveLength(1);
    expect(inserts[0].bucketTotals).toEqual({ Singles: 800, Doubles: 120 });
  });

  it('prefers bucketTotals when the aggregator supplies it directly', async () => {
    const entry = bucketedEntry({ bucketTotals: { Singles: 800, Doubles: 120 } });
    const { service, entriesRepo } = makeService([entry]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts[0].bucketTotals).toEqual({ Singles: 800, Doubles: 120 });
  });

  it('stores the COUNT of counting results, not the awards themselves', async () => {
    const { service, entriesRepo } = makeService([bucketedEntry()]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts[0].countingResults).toEqual(3);
  });

  it('leaves bucketTotals undefined for an unbucketed policy rather than storing {}', async () => {
    const entry = bucketedEntry({ bucketBreakdown: undefined });
    const { service, entriesRepo } = makeService([entry]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts[0].bucketTotals).toBeUndefined();
  });

  it('labels an unnamed bucket by position rather than keying on undefined', async () => {
    const entry = bucketedEntry({
      bucketBreakdown: [{ bucketTotal: 250, countingResults: [], droppedResults: [] }],
    });
    const { service, entriesRepo } = makeService([entry]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts[0].bucketTotals).toEqual({ 'bucket-0': 250 });
    expect(Object.keys(inserts[0].bucketTotals)).not.toContain('undefined');
  });

  it('warns when a bucketed policy yields entries carrying neither totals nor a breakdown', async () => {
    // The regression this whole file exists for, one level up: if the aggregator
    // stops emitting BOTH shapes, the column silently empties again. That must be
    // loud, so assert the detector can actually report dirty.
    const entry = bucketedEntry({ bucketBreakdown: undefined, bucketTotals: undefined });
    const { service, entriesRepo, warn } = makeService([entry], [{ bucketName: 'Singles' }]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts[0].bucketTotals).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('bucket_totals missing for 1/1 entries');
  });

  it('stays quiet when a bucketed policy resolves its totals', async () => {
    const { service, warn } = makeService([bucketedEntry()], [{ bucketName: 'Singles' }]);

    await service.generate({ asOfDate: '2026-09-01' });

    expect(warn).not.toHaveBeenCalled();
  });

  it('stays quiet for an unbucketed policy with no totals', async () => {
    const entry = bucketedEntry({ bucketBreakdown: undefined });
    const { service, warn } = makeService([entry]);

    await service.generate({ asOfDate: '2026-09-01' });

    expect(warn).not.toHaveBeenCalled();
  });

  it('rolls back and releases the client when the entry insert fails', async () => {
    const { service, entriesRepo, client } = makeService([bucketedEntry()]);
    entriesRepo.bulkInsert.mockRejectedValue(new Error('insert exploded'));

    await expect(service.generate({ asOfDate: '2026-09-01' })).rejects.toThrow('insert exploded');

    const issued = client.query.mock.calls.map((call: any[]) => call[0]);
    expect(issued).toContain('BEGIN');
    expect(issued).toContain('ROLLBACK');
    expect(issued).not.toContain('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('still rethrows the original error when the ROLLBACK itself fails', async () => {
    const { service, entriesRepo, client } = makeService([bucketedEntry()]);
    entriesRepo.bulkInsert.mockRejectedValue(new Error('insert exploded'));
    client.query.mockImplementation((sql: string) =>
      sql === 'ROLLBACK' ? Promise.reject(new Error('rollback exploded')) : Promise.resolve(undefined),
    );

    await expect(service.generate({ asOfDate: '2026-09-01' })).rejects.toThrow('insert exploded');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

describe('SnapshotsService read paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('list pages the snapshot repository and reports the unpaged total', async () => {
    const { service, snapshots } = makeService([]);
    snapshots.list.mockResolvedValue([{ snapshotId: 's-1' }]);
    snapshots.countList.mockResolvedValue(240);

    await expect(service.list({} as any)).resolves.toEqual({
      data: [{ snapshotId: 's-1' }],
      pagination: { limit: 100, offset: 0, total: 240 },
    });
    expect(snapshots.list).toHaveBeenCalledTimes(1);
  });

  it('list never returns every header ever written, however the caller asks', async () => {
    // B4: every filter on this route is optional and it is @Public() through
    // the CFS proxy, so an unclamped `limit` is the whole table.
    const { service, snapshots } = makeService([]);
    snapshots.list.mockResolvedValue([]);
    snapshots.countList.mockResolvedValue(0);

    await service.list({} as any, { limit: 100000 as any });
    expect(snapshots.list).toHaveBeenCalledWith(expect.objectContaining({ limit: 500, offset: 0 }));
  });

  it('get returns the snapshot with a PAGE of its entries', async () => {
    const { service, snapshots, entriesRepo } = makeService([]);
    snapshots.find.mockResolvedValue({ snapshotId: 's-1', entryCount: 20805 });
    entriesRepo.findPageInSnapshot.mockResolvedValue([{ personId: 'p-1', rank: 1 }]);

    await expect(service.get('s-1')).resolves.toEqual({
      snapshot: { snapshotId: 's-1', entryCount: 20805 },
      entries: [{ personId: 'p-1', rank: 1 }],
      // `total` is the header's own entryCount — written in the same
      // transaction as the body, so no second count query.
      pagination: { limit: 500, offset: 0, total: 20805 },
    });
  });

  it('get clamps an oversized page rather than serving the whole list', async () => {
    // The defect this replaces: a real national Boys' 18 list is about 20,000 entries,
    // ~8 MB of JSON, unbounded, on a public route.
    const { service, snapshots, entriesRepo } = makeService([]);
    snapshots.find.mockResolvedValue({ snapshotId: 's-1', entryCount: 20805 });
    entriesRepo.findPageInSnapshot.mockResolvedValue([]);

    const result = await service.get('s-1', { limit: 999999 as any });
    expect(entriesRepo.findPageInSnapshot).toHaveBeenCalledWith('s-1', { limit: 1000, offset: 0 });
    expect(result.pagination.limit).toBe(1000);
  });

  it('get throws NotFound for an unknown snapshot', async () => {
    const { service, snapshots } = makeService([]);
    snapshots.find.mockResolvedValue(undefined);

    await expect(service.get('missing')).rejects.toThrow('snapshot not found: missing');
  });

  it('getPersonInSnapshot returns the entry alongside the awards that fed it', async () => {
    const { service, snapshots, entriesRepo, awards } = makeService([]);
    snapshots.find.mockResolvedValue({ snapshotId: 's-1' });
    entriesRepo.findOneInSnapshot.mockResolvedValue({ personId: 'p-1', rank: 1 });
    awards.findByPersonId.mockResolvedValue([{ awardId: 'a-1' }]);

    await expect(service.getPersonInSnapshot('s-1', 'p-1')).resolves.toEqual({
      snapshot: { snapshotId: 's-1' },
      entry: { personId: 'p-1', rank: 1 },
      tournamentResults: [{ awardId: 'a-1' }],
    });
  });

  it('getPersonInSnapshot throws NotFound for an unknown snapshot', async () => {
    const { service, snapshots } = makeService([]);
    snapshots.find.mockResolvedValue(undefined);

    await expect(service.getPersonInSnapshot('missing', 'p-1')).rejects.toThrow('snapshot not found: missing');
  });

  it('getPersonInSnapshot throws NotFound when the person is absent from the snapshot', async () => {
    const { service, snapshots, entriesRepo } = makeService([]);
    snapshots.find.mockResolvedValue({ snapshotId: 's-1' });
    entriesRepo.findOneInSnapshot.mockResolvedValue(undefined);

    await expect(service.getPersonInSnapshot('s-1', 'ghost')).rejects.toThrow('person ghost not in snapshot s-1');
  });

  it('falls back to positional rank and a zero count when the aggregator omits them', async () => {
    const entry = {
      personId: 'p-1',
      totalPoints: 0,
      meetsMinimum: false,
      bucketBreakdown: undefined,
    };
    const { service, entriesRepo } = makeService([entry]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts[0].rank).toEqual(1);
    expect(inserts[0].countingResults).toEqual(0);
  });

  it('sums buckets sharing a name and treats a missing bucketTotal as zero', async () => {
    const entry = bucketedEntry({
      bucketBreakdown: [
        { bucketName: 'Singles', bucketTotal: 400 },
        { bucketName: 'Singles', bucketTotal: 100 },
        { bucketName: 'Doubles' },
      ],
    });
    const { service, entriesRepo } = makeService([entry]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts[0].bucketTotals).toEqual({ Singles: 500, Doubles: 0 });
  });

  it('does not warn on a bucketed policy that produced no entries at all', async () => {
    const { service, entriesRepo, warn } = makeService([], [{ bucketName: 'Singles' }]);

    await service.generate({ asOfDate: '2026-09-01' });

    const [, inserts] = entriesRepo.bulkInsert.mock.calls[0];
    expect(inserts).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });
});

// Snapshot list identity (defect B2) and replace-not-union regeneration (B3).
//
// These are the argument-shaping and call-ordering halves of the fix. What the
// database DOES with the resulting statements — that two bodies occupy two
// rows, that a NULLS NOT DISTINCT index makes a category-less snapshot
// idempotent, that the delete and the insert share a transaction — is covered
// against a real Postgres in src/tests/integration/, because a mock cannot
// disagree with the SQL its own author wrote (architectural standard A11).
describe('SnapshotsService.generate — list identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defaults the body to the resolved policy name', async () => {
    const { service, snapshots } = makeService([]);

    await service.generate({ asOfDate: '2026-09-01' });

    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({ bodyId: 'BASIC' });
  });

  it('carries body, discipline and level onto the snapshot header', async () => {
    const { service, snapshots } = makeService([]);

    await service.generate({
      asOfDate: '2026-09-01',
      bodyId: 'FED-SOUTH',
      discipline: 'DOUBLES',
      levelCode: '4.0',
      ageCategoryCode: 'U16',
      gender: 'FEMALE',
    });

    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({
      bodyId: 'FED-SOUTH',
      discipline: 'DOUBLES',
      levelCode: '4.0',
      ageCategoryCode: 'U16',
      gender: 'FEMALE',
    });
  });

  it('scopes the award pool to the body only when the caller named one', async () => {
    const { service, aggregate } = makeService([]);

    await service.generate({ asOfDate: '2026-09-01' });
    expect(aggregate.aggregate.mock.calls[0][0].bodyId).toBeUndefined();

    await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED-SOUTH' });
    expect(aggregate.aggregate.mock.calls[1][0].bodyId).toBe('FED-SOUTH');
  });

  it('resolves the list on the transaction client, before the snapshot is written', async () => {
    const { service, lists, snapshots, client } = makeService([]);

    await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED-SOUTH' });

    // Same client as the snapshot, so a crash cannot commit one without the
    // other; and first, because the snapshot has to name a list that exists.
    expect(lists.resolve.mock.calls[0][0]).toBe(client);
    expect(lists.resolve.mock.invocationCallOrder[0]).toBeLessThan(snapshots.insert.mock.invocationCallOrder[0]);
    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({ listId: 'l-1' });
  });

  it('takes the snapshot identity from the resolved list, not from the arguments', async () => {
    const { service, snapshots, lists } = makeService([]);
    // A list whose stored identity is NOT what this call asked for. Only the
    // stored one may reach the snapshot: the two are denormalised copies of one
    // fact and the database refuses a snapshot that disagrees with its list.
    lists.resolve.mockResolvedValueOnce({
      listId: 'l-stored',
      policyName: 'BASIC',
      bodyId: 'FED-SOUTH',
      discipline: 'SINGLES',
      levelCode: null,
      ageCategoryCode: 'U16',
      gender: 'FEMALE',
      displayName: 'Federation South - Girls 16s',
      createdAt: '2026-09-01T00:00:00.000Z',
      endedAt: null,
      derivedFromListId: null,
      created: false,
    });

    await service.generate({ asOfDate: '2026-09-01', bodyId: 'ASKED-FOR-SOMETHING-ELSE' });

    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({
      listId: 'l-stored',
      bodyId: 'FED-SOUTH',
      discipline: 'SINGLES',
      ageCategoryCode: 'U16',
      gender: 'FEMALE',
    });
  });

  it('reopens a retired list rather than publishing under a closed one — and says so', async () => {
    const { service, lists, warn, client } = makeService([]);
    lists.resolve.mockResolvedValueOnce({
      listId: 'l-ended',
      policyName: 'BASIC',
      bodyId: 'BASIC',
      discipline: null,
      levelCode: null,
      ageCategoryCode: null,
      gender: null,
      displayName: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-08-01T00:00:00.000Z',
      derivedFromListId: null,
      created: false,
    });

    await service.generate({ asOfDate: '2026-09-01' });

    expect(lists.reopen).toHaveBeenCalledWith(client, 'l-ended');
    // A2: the recovery is visible. An admin ending the wrong list and a cron
    // nobody told about a retirement look identical from the database.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('was ended at'));
  });

  it('leaves a live list alone', async () => {
    const { service, lists, warn } = makeService([]);

    await service.generate({ asOfDate: '2026-09-01' });

    // Control for the two assertions above: they must not fire on every run.
    expect(lists.reopen).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('retires the revision it replaces BEFORE inserting its successor, on the same client', async () => {
    // Supersedes the assertion this test used to make. B3 -- regeneration
    // leaving people who dropped off still on the list -- was fixed by deleting
    // the body before reinserting it; migration 0013 replaced that mechanism
    // with a new snapshot_id per revision, so there is no body to delete and
    // the defect is structurally impossible rather than prevented by ordering.
    //
    // The ordering that now matters is the other one, and it is just as
    // load-bearing: `ranking_snapshots_list_as_of_current` admits one live row
    // per (list, date), and a partial unique index cannot be deferred to
    // commit, so inserting before superseding fails on the transient second
    // live row.
    const { service, entriesRepo, snapshots, client } = makeService([]);

    await service.generate({ asOfDate: '2026-09-01' });

    expect(snapshots.supersedeCurrent).toHaveBeenCalledWith(client, 'l-1', '2026-09-01');
    expect(snapshots.supersedeCurrent.mock.invocationCallOrder[0]).toBeLessThan(
      snapshots.insert.mock.invocationCallOrder[0],
    );
    // Nothing deletes a body any more: the id the entries land on is one
    // statement old.
    expect(entriesRepo.deleteForSnapshot).not.toHaveBeenCalled();
    // And all of it inside the transaction, not around it.
    const queries = client.query.mock.calls.map(([sql]: [string]) => sql);
    expect(queries[0]).toBe('BEGIN');
    expect(queries[queries.length - 1]).toBe('COMMIT');
  });

  it('takes the next revision number from the row it superseded', async () => {
    const { service, snapshots } = makeService([]);
    snapshots.supersedeCurrent.mockResolvedValue({ snapshotId: 's-0', revision: 3, entryCount: 9 });

    await service.generate({ asOfDate: '2026-09-01' });

    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({ revision: 4 });
  });

  it('records what movement was measured against, and measures it, when a predecessor exists', async () => {
    const { service, snapshots, entriesRepo } = makeService([]);
    snapshots.insert.mockResolvedValue({ snapshotId: 's-1', revision: 1, movementIntervalDays: 7 });
    snapshots.findPrevious.mockResolvedValue({
      snapshotId: 's-prior',
      asOfDate: '2026-08-25',
      policyVersion: '1.0.0',
    });

    await service.generate({ asOfDate: '2026-09-01' });

    expect(snapshots.findPrevious).toHaveBeenCalledWith(expect.anything(), 'l-1', '2026-09-01');
    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({
      priorSnapshotId: 's-prior',
      priorAsOfDate: '2026-08-25',
      // The policy-version boundary is RECORDED, not compared at read time --
      // nothing else in the schema says a rules revision was crossed.
      priorPolicyVersion: '1.0.0',
    });
    expect(entriesRepo.applyPriorRanks).toHaveBeenCalledWith(expect.anything(), 's-1', 's-prior');
  });

  it('records no movement, rather than a wrong one, for a list with no predecessor', async () => {
    const { service, snapshots, entriesRepo } = makeService([]);

    await service.generate({ asOfDate: '2026-09-01' });

    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({
      priorSnapshotId: undefined,
      priorAsOfDate: undefined,
      priorPolicyVersion: undefined,
    });
    expect(entriesRepo.applyPriorRanks).not.toHaveBeenCalled();
  });

  it('carries the list cadence onto the snapshot, and the caller argument onto the list', async () => {
    // The expectation a cadence gap is measured against is copied onto the row
    // at generation, so re-cadencing a list later cannot reclassify a delta
    // that has already been published.
    const { service, snapshots, lists } = makeService([]);
    lists.resolve.mockResolvedValue({
      listId: 'l-1',
      policyName: 'BASIC',
      bodyId: 'BASIC',
      discipline: null,
      levelCode: null,
      ageCategoryCode: null,
      gender: null,
      displayName: null,
      cadenceDays: 7,
      createdAt: '2026-09-01T00:00:00.000Z',
      endedAt: null,
      derivedFromListId: null,
      created: false,
    });

    await service.generate({ asOfDate: '2026-09-01', cadenceDays: 7 });

    expect(lists.resolve.mock.calls[0][2]).toMatchObject({ cadenceDays: 7 });
    expect(snapshots.insert.mock.calls[0][1]).toMatchObject({ cadenceDays: 7 });
  });
});
