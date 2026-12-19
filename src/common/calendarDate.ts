// Calendar days, named by intent.
//
// `x.toISOString().slice(0, 10)` is banned by `no-restricted-syntax` in
// `eslint.config.mjs` because it spells four different intentions identically
// and the reader cannot tell which was meant:
//
//   1. a `date` COLUMN's calendar day
//   2. an INSTANT's calendar day in some named timezone
//   3. "today" — whose today?
//   4. a genuine UTC calendar day
//
// Getting 1 wrong is the expensive one: node-postgres builds a `date` column
// into a JS Date at the process's LOCAL midnight, so reading UTC components off
// it moves the day for any process EAST of UTC. Measured on real Postgres,
// `'2005-03-14'::date` reads back as `2005-03-13` under `Europe/Berlin` and
// `Pacific/Auckland` and correctly under `UTC` and `America/New_York` — which is
// why it survived every green board this ecosystem has ever run. courthive-ams
// found it on a FERPA-protected date of birth (ams #153).
//
// **Intent 1 is handled at the driver and needs nothing from this file.**
// `config/postgres-pool.ts` registers a type parser for OID 1082 so a `date`
// column arrives as the `YYYY-MM-DD` string Postgres sent. `dateColumnToIso`
// below is the second line of defence for a caller that built its own pool.
//
// Intent 2 has no helper here yet because this service has no per-venue dates;
// when it does, the form is `Intl.DateTimeFormat('en-CA', { timeZone })` —
// `en-CA`'s short date IS `YYYY-MM-DD`. courthive-ingest's `localDay` is the
// reference.
//
// The names deliberately echo TC39 Temporal's concepts (`PlainDate`, `Instant`,
// `ZonedDateTime`). Factory migrates to Temporal in October; when this service
// eventually follows, these become type changes rather than renames. See
// the design notes for why the two are not coupled.

/**
 * Intent 4 — the calendar day of an instant **in UTC**, said out loud.
 *
 * Use only where UTC is the deliberate answer: a cache heuristic, a window
 * boundary already anchored at `T00:00:00Z`, a machine-facing stamp. If a human
 * is going to read the result as "today", it probably wants a timezone instead,
 * and that is a decision to make rather than to inherit from the server's
 * `TZ`.
 */
export function utcDay(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

/**
 * Intent 1, defensively — a `date` column that reached you as a JS Date.
 *
 * Takes LOCAL components, never UTC ones, because node-postgres built the Date
 * at local midnight. Returns strings untouched, which is what the type parser
 * in `config/postgres-pool.ts` makes the normal case.
 *
 * A repository reading through the app's pool does not need this. A script or
 * one-off tool that constructs its own `pg` client does — or, better, registers
 * the same type parser (`pg.types.setTypeParser(1082, (v) => v)`).
 */
export function dateColumnToIso(value: unknown): string | null {
  if (value == null) return null;
  if (!(value instanceof Date)) return String(value);
  const year = value.getFullYear();
  const month = `${value.getMonth() + 1}`.padStart(2, '0');
  const day = `${value.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}
