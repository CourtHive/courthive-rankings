// scripts/check-public-history.sh, run the way .husky/pre-push runs it: in a real repository, with the
// hook's arguments and its stdin. The guard is only worth having if it REFUSES, so most cases here are
// pushes it must block.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'check-public-history.sh');
const ZERO = '0'.repeat(40);

// .husky/pre-push runs this spec (as part of `pnpm test`) INSIDE a git hook, where git exports GIT_DIR,
// GIT_INDEX_FILE and others. Inherited, they point every git call below at the repository being pushed,
// not the temp repository: the spec then commits into, and orphans a branch in, the real checkout. So no
// GIT_* variable reaches these calls, and beforeEach refuses to go on unless git resolves to the temp repo.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: GIT_ENV }).trim();
}

function commit(file: string): string {
  writeFileSync(path.join(repo, file), file);
  git('add', file);
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', file);
  return git('rev-parse', 'HEAD');
}

function runGuard(root: string, url: string, lines: string[]) {
  return spawnSync('sh', [SCRIPT, 'origin', url], {
    cwd: repo,
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    env: { ...GIT_ENV, PUBLIC_HISTORY_ROOT: root },
  });
}

describe('check-public-history.sh', () => {
  let publicRoot: string;
  let publicTip: string;
  let oldTip: string;

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'public-history-'));
    git('init', '-q', '-b', 'main');
    // Fail closed before the first commit if git is still aimed anywhere but the temp repository.
    const gitDir = realpathSync(git('rev-parse', '--absolute-git-dir'));
    if (gitDir !== realpathSync(path.join(repo, '.git')))
      throw new Error(`git resolves to ${gitDir}, not the temp repository`);
    publicRoot = commit('root');
    publicTip = commit('feature');
    // A second, unrelated history in the same repository: what an archive branch looks like locally.
    git('checkout', '-q', '--orphan', 'old');
    git('rm', '-rq', '--cached', '.');
    oldTip = commit('old-history');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const PUBLIC_URL = 'git@github.com:CourtHive/example.git';

  it('allows a push built on the public root', () => {
    const result = runGuard(publicRoot, PUBLIC_URL, [`refs/heads/feature ${publicTip} refs/heads/feature ${ZERO}`]);
    expect(result.status).toBe(0);
  });

  it('refuses a push built on unrelated (archived) history, under a new branch name', () => {
    const result = runGuard(publicRoot, PUBLIC_URL, [`refs/heads/old ${oldTip} refs/heads/old ${ZERO}`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/not built on this repository's public history/);
  });

  it('refuses the whole push when any one ref is old history', () => {
    const result = runGuard(publicRoot, PUBLIC_URL, [
      `refs/heads/feature ${publicTip} refs/heads/feature ${ZERO}`,
      `refs/heads/old ${oldTip} refs/heads/old ${ZERO}`,
    ]);
    expect(result.status).toBe(1);
  });

  it('refuses when the clone does not contain the public root at all', () => {
    const result = runGuard('1'.repeat(40), PUBLIC_URL, [`refs/heads/feature ${publicTip} refs/heads/feature ${ZERO}`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/does not contain the public root commit/);
  });

  it('allows a branch deletion', () => {
    const result = runGuard(publicRoot, PUBLIC_URL, [`(delete) ${ZERO} refs/heads/old ${oldTip}`]);
    expect(result.status).toBe(0);
  });

  it.each(['git@github.com:CourtHive/example-archive.git', 'https://github.com/CourtHive/example-archive'])(
    'does not check pushes to the private archive (%s)',
    (url) => {
      const result = runGuard(publicRoot, url, [`refs/heads/old ${oldTip} refs/heads/old ${ZERO}`]);
      expect(result.status).toBe(0);
    },
  );
});
