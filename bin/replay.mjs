#!/usr/bin/env node
/**
 * Chronological replay for courthive-rankings — the back-fill quality wins need.
 *
 * A quality-win bonus depends on the rank the opponent held when the tournament
 * started (decision D1), and since R4 ingest reads that rank from our own
 * published lists. So a back-fill cannot ingest a year of records in any order
 * and generate the lists at the end: every tournament would read either no
 * list or one published after it was played. It has to replay time:
 *
 *   for each publication date B (anchor, anchor + cadence, …):
 *     ingest every record that ended in (previous B, B], in end-date order
 *     generate every list in --lists as of B
 *
 * A tournament ingested in a window reads the editions generated at earlier
 * boundaries — the newest one on or before its own start.
 *
 * Usage:
 *   node bin/replay.mjs <dir> --lists lists.json [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *                            [--cadence-days 7] [--url http://host:port] [--concurrency N] [--dry-run]
 *
 *   <dir>           CODES tournament JSON files, walked recursively (as ingest-dir.mjs).
 *   --lists         JSON array of POST /rankings/snapshots bodies WITHOUT asOfDate, e.g.
 *                   [{ "bodyId": "FED", "ageCategoryCode": "U16", "gender": "MALE", "discipline": "SINGLES" }].
 *                   A source list publishes its derived lists itself; do not list those.
 *   --from          The first publication date. Default: the earliest record end date.
 *   --to            Stop after this publication date. Default: the first boundary on or after
 *                   the latest record end date.
 *   --cadence-days  Days between publication dates. Default 7.
 *   --dry-run       Print the windows and their record counts; send nothing.
 *
 * Resume: re-run with --from set to the boundary that failed. Records that ended
 * before that window are skipped. Re-ingesting a record is safe — the pipeline
 * supersedes the prior run for the same tournament — and regenerating a dated
 * list supersedes its previous revision.
 *
 * The replay STOPS at the first failure. A window with a missing tournament
 * would publish a list every later window reads ranks from, so carrying on would
 * spread one gap through the rest of the year.
 *
 * Auth: sends RANKINGS_SERVICE_TOKEN from the environment as `X-Service-Token`.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';

const DAY_MS = 86_400_000;

const argv = process.argv.slice(2);
// The directory comes first; everything after it is a flag.
const dirArg = argv[0]?.startsWith('--') ? undefined : argv[0];
const flags = Object.fromEntries(
  argv
    .filter((a) => a.startsWith('--'))
    .map((a) => {
      const eq = a.indexOf('=');
      if (eq > 0) return [a.slice(2, eq), a.slice(eq + 1)];
      const next = argv[argv.indexOf(a) + 1];
      if (next && !next.startsWith('--')) return [a.slice(2), next];
      return [a.slice(2), 'true'];
    }),
);

if (!dirArg || !flags.lists) {
  console.error('usage: node bin/replay.mjs <dir> --lists lists.json [--from D] [--to D] [--cadence-days N] [--dry-run]');
  process.exit(2);
}

const dir = resolve(dirArg);
const baseUrl = flags.url ?? process.env.RANKINGS_URL ?? 'http://localhost:3110';
const cadenceDays = Number(flags['cadence-days'] ?? 7);
const concurrency = Math.max(1, Number(flags.concurrency ?? 4));
const dryRun = flags['dry-run'] === 'true';

if (!Number.isInteger(cadenceDays) || cadenceDays < 1) {
  console.error(`--cadence-days must be a positive integer, got ${flags['cadence-days']}`);
  process.exit(2);
}

/** YYYY-MM-DD arithmetic in UTC, so no timezone moves a boundary by a day. */
const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

async function* walkJson(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) yield* walkJson(full);
    else if (entry.isFile() && entry.name.endsWith('.json')) yield full;
  }
}

/** Every record's file and dates. A record without an end date cannot be placed in time, so the replay refuses it. */
async function loadRecords() {
  const records = [];
  for await (const file of walkJson(dir)) {
    const record = JSON.parse(await readFile(file, 'utf8'));
    const endDate = record?.endDate?.slice(0, 10);
    if (!record?.tournamentId || !isDate(endDate)) {
      throw new Error(`${relative(dir, file)}: a replay needs tournamentId and endDate (got ${record?.endDate})`);
    }
    records.push({ file, tournamentId: record.tournamentId, startDate: record.startDate?.slice(0, 10), endDate });
  }
  return records.sort(
    (a, b) =>
      a.endDate.localeCompare(b.endDate) ||
      (a.startDate ?? '').localeCompare(b.startDate ?? '') ||
      a.tournamentId.localeCompare(b.tournamentId),
  );
}

async function post(path, body) {
  const token = process.env.RANKINGS_SERVICE_TOKEN;
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { 'X-Service-Token': token }) },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`POST ${path}: HTTP ${response.status}: ${text.slice(0, 240)}`);
  }
  return response.json();
}

async function ingest(entry) {
  const tournamentRecord = JSON.parse(await readFile(entry.file, 'utf8'));
  return post('/tournaments/ingest', { tournamentRecord, source: 'filesystem', sourceRef: relative(dir, entry.file) });
}

/** Run `worker` over `items`, `parallelism` at a time; rejects on the first failure. */
async function inParallel(items, worker, parallelism) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallelism, items.length) }, async () => {
      while (next < items.length) await worker(items[next++]);
    }),
  );
}

async function main() {
  if (!(await stat(dir).catch(() => null))) throw new Error(`directory not found: ${dir}`);
  const lists = JSON.parse(await readFile(resolve(flags.lists), 'utf8'));
  if (!Array.isArray(lists) || !lists.length) throw new Error('--lists must be a non-empty JSON array');
  if (lists.some((l) => l?.asOfDate)) throw new Error('--lists entries must not carry asOfDate; the replay sets it');

  const records = await loadRecords();
  if (!records.length) throw new Error(`no records under ${dir}`);

  const from = flags.from ?? records[0].endDate;
  const lastEnd = records.at(-1).endDate;
  if (!isDate(from) || (flags.to && !isDate(flags.to))) throw new Error('--from and --to are YYYY-MM-DD');

  // Records that ended before the first window were ingested by an earlier run.
  const skipped = records.filter((r) => r.endDate <= addDays(from, -cadenceDays)).length;
  let pending = records.slice(skipped);

  console.log(
    `[replay] target=${baseUrl} records=${records.length} (skipping ${skipped} before ${from}) ` +
      `lists=${lists.length} cadence=${cadenceDays}d${dryRun ? ' DRY RUN' : ''}`,
  );

  for (let boundary = from; ; boundary = addDays(boundary, cadenceDays)) {
    if (flags.to && boundary > flags.to) break;

    const window = pending.filter((r) => r.endDate <= boundary);
    pending = pending.slice(window.length);
    console.log(`[replay] ${boundary}: ingest ${window.length}, then generate ${lists.length} list(s)`);

    if (!dryRun) {
      try {
        await inParallel(window, ingest, concurrency);
        // Sequential: every list of one date commits before the next window's
        // ingests read ranks from it.
        for (const list of lists) await post('/rankings/snapshots', { ...list, asOfDate: boundary });
      } catch (err) {
        console.error(`[replay] FAILED in the window ending ${boundary}: ${err.message ?? err}`);
        console.error(`[replay] resume with --from ${boundary}`);
        process.exit(1);
      }
    }

    if (!flags.to && boundary >= lastEnd) break;
  }
  console.log('[replay] done');
}

main().catch((err) => {
  console.error('[replay] fatal:', err?.message ?? err);
  process.exit(1);
});
