// Adds or updates third_party/ra-arena, a git subtree with only the paths that
// third_party/ra-arena.keep.json lists.
// Usage: node scripts/sync-ra-arena.mjs <repository> <commit>
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const PREFIX = 'third_party/ra-arena';
const KEEP_FILE = `${PREFIX}.keep.json`;

export function isKept(path, keep) {
  return keep.some((entry) => {
    if (entry.endsWith('/')) return path.startsWith(entry);
    return entry.includes('*') ? matchesGlob(path, entry) : path === entry;
  });
}

export function unusedEntries(paths, keep) {
  return keep.filter((entry) => !paths.some((path) => isKept(path, [entry])));
}

function main([repository, revision]) {
  if (repository === undefined || revision === undefined) {
    throw new Error('usage: node scripts/sync-ra-arena.mjs <repository> <commit>');
  }
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const git = (args, options = {}) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, ...options })?.trim();
  if (git(['status', '--porcelain']) !== '') throw new Error('commit or stash your changes first');
  const keep = JSON.parse(readFileSync(join(root, KEEP_FILE), 'utf8'));

  const scratch = mkdtempSync(join(tmpdir(), 'ra-arena-'));
  let source;
  try {
    const store = (args, options = {}) => git(args, { cwd: scratch, ...options });
    store(['init', '--quiet']);
    store(['fetch', '--quiet', '--no-tags', '--depth', '1', existsSync(repository) ? resolve(repository) : repository, revision]);
    source = store(['rev-parse', 'FETCH_HEAD^{commit}']);
    const paths = store(['ls-tree', '-r', '-z', '--name-only', source]).split('\0').filter(Boolean);
    const unused = unusedEntries(paths, keep);
    if (unused.length > 0) throw new Error(`${KEEP_FILE} lists paths that ${source} does not have: ${unused.join(', ')}`);
    store(['read-tree', source]);
    store(['update-index', '-z', '--force-remove', '--stdin'], { input: paths.filter((path) => !isKept(path, keep)).join('\0') });
    const date = store(['show', '-s', '--format=%cI', source]);
    const identity = (role) => ({
      [`GIT_${role}_NAME`]: 'RA Arena import',
      [`GIT_${role}_EMAIL`]: 'noreply@localhost',
      [`GIT_${role}_DATE`]: date,
    });
    const filtered = store(['commit-tree', store(['write-tree']), '-m', `RA Arena ${source}, filtered by ${KEEP_FILE}`], {
      env: { ...process.env, ...identity('AUTHOR'), ...identity('COMMITTER') },
    });
    store(['update-ref', 'refs/heads/filtered', filtered]);
    git(['fetch', '--quiet', '--no-tags', scratch, 'refs/heads/filtered']);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const action = existsSync(join(root, PREFIX)) ? 'merge' : 'add';
  const message = `build: ${action === 'add' ? 'add' : 'update'} the headless VERA20K engine from RA Arena ${source.slice(0, 12)}`;
  git(['subtree', action, '--squash', `--prefix=${PREFIX}`, '-m', message, 'FETCH_HEAD'], { stdio: 'inherit' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
