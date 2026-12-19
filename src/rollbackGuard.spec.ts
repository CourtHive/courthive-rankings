import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Repo-wide guard: no `client.query('ROLLBACK')` may be left unguarded.
 *
 * An `await` that rejects inside a `catch` block exits the block by throwing THAT
 * rejection, so this shape silently replaces the error the caller should see:
 *
 *     } catch (err) {
 *       await client.query('ROLLBACK');   // if this rejects…
 *       throw err;                        // …this never runs
 *     }
 *
 * Measured against a real Postgres: benign when the failure IS the connection
 * (both messages are identical), but in a race — a real failure, then the
 * connection dying before the rollback — `duplicate key value violates unique
 * constraint` is replaced by `Client has encountered a connection error and is
 * not queryable`, and the root cause is gone.
 *
 * This is a REPO-WIDE guard rather than a per-call-site test on purpose. A fix
 * applied per-module is a fix that comes undone in the next module; this fails on
 * the first re-introduction anywhere under src/.
 *
 * It applies ONLY to a ROLLBACK inside a `catch`. A ROLLBACK on a deliberate
 * early-abort path (`if (!rows[0]) { await client.query('ROLLBACK'); return false; }`)
 * must stay unguarded: there is no original error for it to mask, so swallowing a
 * failure there would hide the only problem there is. Guarding those too was the
 * first version of this change, and it was wrong.
 */
// This spec lives at src/ root, so __dirname IS the source root.
const SRC = __dirname;
const ROLLBACK = /\.query\((['"`])ROLLBACK\1\)/;
const GUARDED = /\.query\((['"`])ROLLBACK\1\)\s*\.catch\(/;
// Comments describing the rule are not violations of it. Without this the guard
// matches its OWN documentation above and fails on a clean tree — which it did,
// on first run.
const COMMENT = /^\s*(\/\/|\*|\/\*)/;
const CATCH = /catch\s*\(/;
const OTHER_OPENER = /\bif\s*\(|\belse\b/;

/**
 * True when the nearest enclosing opener above `index` is a `catch`.
 *
 * Comment lines are skipped, and that is not incidental: the comment explaining
 * why the early-abort ROLLBACK below is deliberately unguarded contains the text
 * `.catch()`, which this walk matched as an enclosing catch block — so the guard
 * failed on correct code because of the prose describing it.
 */
function insideCatch(lines: string[], index: number): boolean {
  for (let i = index - 1; i >= Math.max(0, index - 8); i--) {
    if (COMMENT.test(lines[i])) continue;
    if (CATCH.test(lines[i])) return true;
    if (OTHER_OPENER.test(lines[i])) return false;
  }
  return false;
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'node_modules' ? [] : tsFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('ROLLBACK is never left unguarded', () => {
  const files = tsFiles(SRC);

  // CONTROL. A guard that reports "clean" over an empty file list is a claim
  // about the walker, not about the code.
  it('walked a plausible number of source files', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it('finds at least one ROLLBACK in real code, so the pattern itself still matches', () => {
    const withRollback = files.filter((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .some((line) => !COMMENT.test(line) && ROLLBACK.test(line)),
    );
    expect(withRollback.length).toBeGreaterThan(0);
  });

  it('has no unguarded ROLLBACK inside a catch block anywhere under src/', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (COMMENT.test(line)) return;
        if (!ROLLBACK.test(line) || GUARDED.test(line)) return;
        if (!insideCatch(lines, i)) return; // early-abort path — correctly unguarded
        offenders.push(`${file}:${i + 1}  ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
