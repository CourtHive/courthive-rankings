// buildUnnestInsert — a multi-row INSERT whose bind-parameter count does not
// depend on how many rows are being inserted.
//
// WHY THIS EXISTS. A multi-row `INSERT ... VALUES ($1, $2, …), ($3, $4, …)`
// spends one bind parameter per CELL. The Postgres wire protocol carries the
// parameter count of a Bind message in an **int16**, so past 65,535 the count
// does not raise a clean "too many parameters" — it wraps, and the server reads
// a corrupted message. Measured against Postgres 17 on 2026-09-06, against
// `ranking_entries` at its 7 columns:
//
//      1000 entries (  7000 params): INSERTED OK
//      9362 entries ( 65534 params): INSERTED OK
//      9363 entries ( 65541 params): FAILED  bind message has 5 parameter formats but 0 parameters
//     10000 entries ( 70000 params): FAILED  bind message has 4464 parameter formats but 0 parameters
//     15000 entries (105000 params): FAILED  bind message has 39464 parameter formats but 0 parameters
//
// 4464 = 70000 − 65536, i.e. the overflow showing through in the error text.
// `SnapshotsService.generate` rolls the whole snapshot back when this fires, and
// National rank lists routinely exceed 10,000 players. `point_awards` hits the same
// wall at 31 columns → 2,114 awards, reachable from one large multi-event
// tournament.
//
// THE SHAPE. Send one array per COLUMN and let `unnest()` expand the arrays back
// into rows server-side:
//
//     INSERT INTO ranking_entries (snapshot_id, rank, …)
//     SELECT snapshot_id, rank, …
//     FROM unnest($1::uuid[], $2::int[], …) AS r(snapshot_id, rank, …)
//     ON CONFLICT … DO UPDATE SET …
//
// The parameter count is now the COLUMN count — 7 and 31 — for any number of
// rows. The SQL text is constant too, which retires the reason the old
// PointAwardRepository comment gave for parameterising at all ("one statement
// per batch length is acceptable"): there is now exactly one statement per
// table, so pg's prepared-statement cache sees a single entry instead of one per
// distinct batch size.
//
// WHY NOT COPY FROM STDIN. COPY is the faster instrument above ~100k rows, but
// here it costs more than it returns: it needs a new runtime dependency
// (`pg-copy-streams`), and it cannot express `ON CONFLICT`, so `ranking_entries`
// would need a staging temp table plus a follow-up `INSERT … SELECT` to keep its
// upsert semantics — a second statement, a second failure mode, and a shape that
// no longer matches the awards path. unnest() removes the ceiling outright:
// 12,000 entries insert in ~140 ms against local Postgres 17, which is not the
// bottleneck in a weekly snapshot run. Revisit if a list ever gets large enough
// for the difference to be measurable.
//
// ATOMICITY IS UNCHANGED. This stays ONE statement, so it is still all-or-nothing
// regardless of whether the caller hands over a transaction client or the bare
// pool. Chunking into several statements would have quietly weakened that for any
// caller not already inside a transaction.

export interface UnnestColumn<T> {
  /** Target column name. Also the alias `unnest()` expands the array into. */
  readonly name: string;
  /**
   * Postgres ELEMENT type of the column — `text`, `uuid`, `numeric`, `int`,
   * `bool`, `date`, `jsonb`. Written as `$n::<type>[]`, so an explicit cast
   * replaces the per-column type inference the VALUES form got for free.
   */
  readonly type: string;
  /**
   * One row's value for this column. A `jsonb` column must return an
   * already-serialised JSON string (or null) — node-postgres renders an array
   * element through `JSON.stringify` only for plain objects, and being explicit
   * keeps the null-vs-empty-object distinction in the caller's hands.
   */
  readonly value: (row: T) => unknown;
}

export interface UnnestInsert {
  readonly sql: string;
  /** One array per column, in `columns` order. Length === columns.length. */
  readonly params: unknown[][];
}

export function buildUnnestInsert<T>(args: {
  table: string;
  columns: readonly UnnestColumn<T>[];
  rows: readonly T[];
  /** Appended verbatim, e.g. `ON CONFLICT (a, b) DO UPDATE SET …`. */
  onConflict?: string;
}): UnnestInsert {
  const { table, columns, rows, onConflict } = args;

  const names = columns.map((column) => column.name).join(', ');
  const arrays = columns.map((column, index) => `$${index + 1}::${column.type}[]`).join(', ');

  const sql =
    `INSERT INTO ${table} (${names})\n` +
    `SELECT ${names}\n` +
    `FROM unnest(${arrays}) AS r(${names})` +
    (onConflict ? `\n${onConflict}` : '');

  return { sql, params: columns.map((column) => rows.map((row) => column.value(row))) };
}
