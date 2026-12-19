// Fast cover for the SQL builder. This is NOT the regression evidence for the
// parameter ceiling — an assertion over a query string cannot fail for a
// wire-protocol reason (architectural standard A11); that lives in
// `src/tests/integration/*.integration.spec.ts` against a real Postgres. What
// this file pins is the property the fix rests on: parameter count is a function
// of COLUMNS, never of rows.

import { describe, expect, it } from 'vitest';

import { buildUnnestInsert, UnnestColumn } from './unnestInsert';

interface Row {
  id: string;
  score: number;
}

const COLUMNS: readonly UnnestColumn<Row>[] = [
  { name: 'id', type: 'uuid', value: (row) => row.id },
  { name: 'score', type: 'numeric', value: (row) => row.score },
];

function rows(count: number): Row[] {
  return Array.from({ length: count }, (_unused, index) => ({ id: `id-${index}`, score: index }));
}

describe('buildUnnestInsert', () => {
  it('binds one parameter per column regardless of row count', () => {
    for (const count of [1, 1000, 9363, 100000]) {
      const { sql, params } = buildUnnestInsert({ table: 't', columns: COLUMNS, rows: rows(count) });
      expect(params).toHaveLength(COLUMNS.length);
      expect(sql.match(/\$\d+/g)).toEqual(['$1', '$2']);
    }
  });

  it('sends column-major arrays whose length is the row count', () => {
    const { params } = buildUnnestInsert({ table: 't', columns: COLUMNS, rows: rows(3) });
    expect(params[0]).toEqual(['id-0', 'id-1', 'id-2']);
    expect(params[1]).toEqual([0, 1, 2]);
  });

  it('casts every array to its declared element type', () => {
    const { sql } = buildUnnestInsert({ table: 't', columns: COLUMNS, rows: rows(2) });
    expect(sql).toContain('unnest($1::uuid[], $2::numeric[]) AS r(id, score)');
    expect(sql).toContain('INSERT INTO t (id, score)');
  });

  it('appends an ON CONFLICT clause verbatim when one is given, and omits it otherwise', () => {
    const conflict = 'ON CONFLICT (id) DO UPDATE SET score = EXCLUDED.score';
    const withClause = buildUnnestInsert({ table: 't', columns: COLUMNS, rows: rows(1), onConflict: conflict });
    expect(withClause.sql).toContain(conflict);
    expect(buildUnnestInsert({ table: 't', columns: COLUMNS, rows: rows(1) }).sql).not.toContain('ON CONFLICT');
  });

  it('calls each value function once per row, in row order', () => {
    const seen: number[] = [];
    const columns: UnnestColumn<Row>[] = [{ name: 'score', type: 'int', value: (row) => (seen.push(row.score), row.score) }];
    buildUnnestInsert({ table: 't', columns, rows: rows(4) });
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it('produces a constant statement, so pg caches one entry per table rather than one per batch size', () => {
    const small = buildUnnestInsert({ table: 't', columns: COLUMNS, rows: rows(2) }).sql;
    const large = buildUnnestInsert({ table: 't', columns: COLUMNS, rows: rows(50000) }).sql;
    expect(small).toBe(large);
  });
});
