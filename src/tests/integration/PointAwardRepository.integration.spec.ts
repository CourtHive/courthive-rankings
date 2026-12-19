// Regression cover for the write-path parameter ceiling on `point_awards`
// (RANKING_LISTS_SCALE_AND_IDENTITY.md defect B1, second half).
//
// `point_awards` had 31 columns (32 since 0019), so the old one-parameter-per-cell form ran out
// of bind parameters at 2,114 awards — an order of magnitude below the entries
// ceiling and reachable from ONE large multi-event tournament, which is why this
// half was the more likely of the two to fire first in production.
//
// As with the entries spec, everything is asserted against rows in a real table.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { PointAwardInsert, PointAwardRepository } from '../../storage/PointAwardRepository';
import { createScratchDatabase, Scratch, seedIngestionRun } from './harness';

// `point_awards` took 31 columns on insert when the old form overflowed (`created_at` defaults); the
// ceiling arithmetic below is that measurement. 0019 added tournament_series_id.
const PARAMETERS_PER_ROW = 31;
// The columns the unnest form binds today: one array parameter each.
const AWARD_COLUMN_COUNT = 32;
const WIRE_PROTOCOL_PARAMETER_LIMIT = 65535;

// 2,114 x 31 = 65,534 — the last row count the old code could write.
const LAST_WORKING_ROW_COUNT = 2114;
// 2,115 x 31 = 65,565 — the first that overflowed.
const FIRST_OVERFLOWING_ROW_COUNT = 2115;
// A large multi-event tournament clears the ceiling several times over.
const TOURNAMENT_SCALE_ROW_COUNT = 10000;

function buildAwards(ingestionRunId: string, count: number): PointAwardInsert[] {
  return Array.from({ length: count }, (_unused, index) => ({
    ingestionRunId,
    // person_id is `text` (migration 0008). The quote/comma/backslash exercise
    // the array-literal escaping the unnest form relies on.
    personId: `person"${index},x\\y`,
    personResolution: index % 4 === 0 ? ('pending' as const) : ('resolved' as const),
    tournamentId: 'T-CEILING',
    tournamentSeriesId: index % 2 === 0 ? 'SERIES-CEILING' : undefined,
    eventId: index % 5 === 0 ? undefined : `E-${index % 12}`,
    drawId: `D-${index % 12}`,
    structureId: index % 7 === 0 ? undefined : `S-${index % 12}`,
    eventType: 'SINGLES',
    drawType: 'SINGLE_ELIMINATION',
    stage: 'MAIN',
    stageSequence: 1,
    ageCategoryCode: 'U18',
    gender: index % 2 === 0 ? 'MALE' : 'FEMALE',
    categoryName: 'Boys 18s',
    ratingType: undefined,
    points: 100 + index,
    positionPoints: 90 + index,
    perWinPoints: 5,
    qualityWinPoints: 3,
    bonusPoints: 1,
    linePoints: 0,
    winCount: index % 6,
    rangeAccessor: 'level',
    startDate: '2026-08-30',
    endDate: '2026-09-05',
    level: (index % 5) + 1,
    profileName: 'HARNESS_PROFILE',
    policyName: 'HARNESS',
    policyVersion: '1.0.0',
    pointsAuthority: index % 3 === 0 ? 'FED' : undefined,
  }));
}

describe('PointAwardRepository.bulkInsert — parameter ceiling', () => {
  let scratch: Scratch;
  let pool: Pool;
  let repository: PointAwardRepository;
  let ingestionRunId: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase('awards');
    pool = scratch.pool;
    repository = new PointAwardRepository(pool);
    ingestionRunId = await seedIngestionRun(pool);
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  }, 60000);

  // The control: below the ceiling, so it passed before the fix as well.
  it(`writes ${LAST_WORKING_ROW_COUNT} awards (the last count the old form could bind)`, async () => {
    const inserted = await repository.bulkInsert(pool, buildAwards(ingestionRunId, LAST_WORKING_ROW_COUNT));

    expect(inserted).toBe(LAST_WORKING_ROW_COUNT);
    expect(LAST_WORKING_ROW_COUNT * PARAMETERS_PER_ROW).toBeLessThanOrEqual(WIRE_PROTOCOL_PARAMETER_LIMIT);
  }, 60000);

  it(`writes ${FIRST_OVERFLOWING_ROW_COUNT} awards — one past where the parameter count wrapped`, async () => {
    expect(FIRST_OVERFLOWING_ROW_COUNT * PARAMETERS_PER_ROW).toBeGreaterThan(WIRE_PROTOCOL_PARAMETER_LIMIT);

    const before = await countAwards(pool);
    const inserted = await repository.bulkInsert(pool, buildAwards(ingestionRunId, FIRST_OVERFLOWING_ROW_COUNT));

    expect(inserted).toBe(FIRST_OVERFLOWING_ROW_COUNT);
    expect(await countAwards(pool)).toBe(before + FIRST_OVERFLOWING_ROW_COUNT);
  }, 60000);

  it(`writes ${TOURNAMENT_SCALE_ROW_COUNT} awards and stores the VALUES across all its columns`, async () => {
    const awards = buildAwards(ingestionRunId, TOURNAMENT_SCALE_ROW_COUNT);
    const marker = `MARKER-${Date.now()}`;
    for (const award of awards) award.tournamentId = marker;

    const inserted = await repository.bulkInsert(pool, awards);
    expect(inserted).toBe(TOURNAMENT_SCALE_ROW_COUNT);

    const { rows } = await pool.query(`SELECT * FROM point_awards WHERE tournament_id = $1 ORDER BY points ASC`, [
      marker,
    ]);
    expect(rows).toHaveLength(TOURNAMENT_SCALE_ROW_COUNT);

    // A count is not evidence the payload survived. Sample across the list,
    // including the rows either side of the old ceiling.
    for (const index of [
      0,
      1,
      LAST_WORKING_ROW_COUNT - 1,
      FIRST_OVERFLOWING_ROW_COUNT - 1,
      TOURNAMENT_SCALE_ROW_COUNT - 1,
    ]) {
      const expected = awards[index];
      const actual = rows[index];
      expect(actual.person_id).toBe(expected.personId);
      expect(actual.person_resolution).toBe(expected.personResolution);
      expect(Number(actual.points)).toBe(expected.points);
      expect(Number(actual.position_points)).toBe(expected.positionPoints);
      expect(actual.win_count).toBe(expected.winCount);
      expect(actual.level).toBe(expected.level);
      expect(actual.gender).toBe(expected.gender);
      expect(actual.event_id).toBe(expected.eventId ?? null);
      expect(actual.structure_id).toBe(expected.structureId ?? null);
      expect(actual.tournament_series_id).toBe(expected.tournamentSeriesId ?? null);
      // Defaults applied by the repository, not by the caller.
      expect(actual.points_authority).toBe(expected.pointsAuthority ?? 'UNSPECIFIED');
      expect(Number(actual.line_points)).toBe(0);
      // `date` columns come back as a Date at LOCAL midnight from node-postgres.
      expect(toIsoDay(actual.end_date)).toBe('2026-09-05');
      expect(toIsoDay(actual.start_date)).toBe('2026-08-30');
    }

    // award_id is minted per row inside the column builder; a column-major
    // rewrite that hoisted it would silently collapse 10,000 awards onto one id
    // and violate the primary key — assert the ids are distinct.
    const distinct = await pool.query(
      `SELECT count(DISTINCT award_id)::int AS n FROM point_awards WHERE tournament_id = $1`,
      [marker],
    );
    expect(distinct.rows[0].n).toBe(TOURNAMENT_SCALE_ROW_COUNT);
  }, 60000);

  it('binds one parameter per COLUMN, not per cell — the count no longer tracks row count', async () => {
    const bound: number[] = [];
    const recordingExecutor = {
      query: (sql: string, params: unknown[]) => {
        bound.push(params.length);
        return pool.query(sql, params);
      },
    } as any;

    await repository.bulkInsert(recordingExecutor, buildAwards(ingestionRunId, TOURNAMENT_SCALE_ROW_COUNT));

    expect(bound).toEqual([AWARD_COLUMN_COUNT]);
    expect(bound[0]).toBeLessThan(WIRE_PROTOCOL_PARAMETER_LIMIT);
  }, 60000);
});

async function countAwards(pool: Pool): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM point_awards`);
  return rows[0].n;
}

// node-postgres parses a `date` column into a Date at LOCAL midnight, so reading
// UTC components off it moves the day for any process east of UTC. Read the
// local components — the same trap ams #153 found across six repositories.
function toIsoDay(value: Date | string): string {
  if (!(value instanceof Date)) return String(value).slice(0, 10);
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${value.getFullYear()}-${month}-${day}`;
}
