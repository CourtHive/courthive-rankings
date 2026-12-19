#!/usr/bin/env node
/**
 * Bulk filesystem ingest for courthive-rankings.
 *
 * Walks a directory of CODES tournament JSON files and POSTs each one
 * to /tournaments/ingest on a running courthive-rankings instance.
 * Used for federation back-fill (e.g., a year of a federation's tournaments).
 *
 * Usage:
 *   node bin/ingest-dir.mjs <dir> [--url http://host:port] [--concurrency N]
 *
 * Auth: sends RANKINGS_SERVICE_TOKEN from the environment as `X-Service-Token`.
 * The ingest route refuses a request without it unless the target service runs
 * with RANKINGS_AUTH_DISABLED=true (local development).
 *
 * Each file is expected to be valid CODES Tournament JSON. Sub-directories
 * are walked recursively. Files not ending in .json are ignored.
 *
 * Resume semantics: writes a checkpoint file `<dir>/.ingest-checkpoint.json`
 * listing the absolute paths of files that have been successfully ingested.
 * Re-running the same directory skips those files. Delete the checkpoint
 * to force a full re-ingest.
 *
 * The pipeline already supersedes prior runs for the same tournamentId
 * (any policyName, policyVersion), so re-ingesting a file is idempotent
 * at the rankings-data layer — the checkpoint just avoids unnecessary
 * HTTP round-trips.
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import process from 'node:process';

const argv = process.argv.slice(2);
const dirArg = argv.find((a) => !a.startsWith('--'));
if (!dirArg) {
  console.error('usage: node bin/ingest-dir.mjs <dir> [--url URL] [--concurrency N]');
  process.exit(2);
}

const flags = Object.fromEntries(
  argv
    .filter((a) => a.startsWith('--'))
    .map((a) => {
      const eq = a.indexOf('=');
      if (eq > 0) return [a.slice(2, eq), a.slice(eq + 1)];
      const idx = argv.indexOf(a);
      const next = argv[idx + 1];
      if (next && !next.startsWith('--')) return [a.slice(2), next];
      return [a.slice(2), 'true'];
    }),
);

const dir = resolve(dirArg);
const baseUrl = flags.url ?? process.env.RANKINGS_URL ?? 'http://localhost:3110';
const concurrency = Math.max(1, Number(flags.concurrency ?? 4));
const checkpointPath = join(dir, '.ingest-checkpoint.json');

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function loadCheckpoint() {
  if (!(await pathExists(checkpointPath))) return new Set();
  try {
    const raw = await readFile(checkpointPath, 'utf8');
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed?.completed) ? parsed.completed : []);
  } catch {
    return new Set();
  }
}

async function saveCheckpoint(completed) {
  await mkdir(dir, { recursive: true });
  const payload = { updatedAt: new Date().toISOString(), completed: [...completed] };
  await writeFile(checkpointPath, JSON.stringify(payload, null, 2), 'utf8');
}

async function* walkJson(root) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkJson(full);
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      yield full;
    }
  }
}

async function ingestOne(file) {
  const raw = await readFile(file, 'utf8');
  let record;
  try {
    record = JSON.parse(raw);
  } catch (err) {
    throw new Error(`parse failed: ${err.message}`);
  }
  if (!record?.tournamentId) {
    throw new Error('missing tournamentId in record');
  }
  if (!record?.endDate) {
    throw new Error('missing endDate in record');
  }

  const serviceToken = process.env.RANKINGS_SERVICE_TOKEN;
  const serviceHeaders = { 'Content-Type': 'application/json', ...(serviceToken && { 'X-Service-Token': serviceToken }) };
  const response = await fetch(`${baseUrl}/tournaments/ingest`, {
    method: 'POST',
    headers: serviceHeaders,
    body: JSON.stringify({
      tournamentRecord: record,
      source: 'filesystem',
      sourceRef: relative(dir, file),
    }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 240)}`);
  }
  return response.json();
}

async function workerPool(items, worker, parallelism) {
  let nextIndex = 0;
  const results = new Array(items.length);
  const workers = Array.from({ length: parallelism }, async () => {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      try {
        results[i] = { ok: true, value: await worker(items[i], i) };
      } catch (err) {
        results[i] = { ok: false, error: err?.message ?? String(err) };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  if (!(await pathExists(dir))) {
    console.error(`directory not found: ${dir}`);
    process.exit(2);
  }

  const completed = await loadCheckpoint();
  console.log(`[ingest-dir] target=${baseUrl} dir=${dir} concurrency=${concurrency}`);
  console.log(`[ingest-dir] checkpoint loaded: ${completed.size} files already ingested`);

  const files = [];
  for await (const f of walkJson(dir)) {
    if (!completed.has(f)) files.push(f);
  }
  console.log(`[ingest-dir] ${files.length} files to ingest`);

  if (files.length === 0) return;

  let done = 0;
  let failed = 0;
  const checkpointInterval = 25;

  const results = await workerPool(files, async (file) => {
    try {
      const out = await ingestOne(file);
      completed.add(file);
      done += 1;
      if (done % 10 === 0) {
        console.log(`[ingest-dir] ${done}/${files.length} ok=${done - failed} fail=${failed}`);
      }
      if (done % checkpointInterval === 0) {
        await saveCheckpoint(completed);
      }
      return out;
    } catch (err) {
      failed += 1;
      console.error(`[ingest-dir] FAIL ${relative(dir, file)}: ${err.message ?? err}`);
      throw err;
    }
  }, concurrency);

  await saveCheckpoint(completed);

  const okCount = results.filter((r) => r.ok).length;
  const errCount = results.length - okCount;
  console.log(`[ingest-dir] done: ${okCount} ok, ${errCount} failed`);
  if (errCount) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[ingest-dir] fatal:', err?.message ?? err);
  process.exit(1);
});
