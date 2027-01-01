import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { RTS_DIR, TowerStore } from '#/features/tower/protocol/index';
import { createGenome, plannedMatches } from '#/features/tower/rts/contracts';
import { RtsRegistry } from '#/features/tower/rts/registry';
import { callRts, type RtsMethod } from '#/features/tower/rts/service';

import { evaluationKey, library } from './fixtures';

const execFileAsync = promisify(execFile);
const repository = join(import.meta.dirname, '../../../../../..');
const tool = (name: string) => join(repository, 'scripts/rts-engine', name);
const windows = process.platform === 'win32' ? '.exe' : '';
const HOST = process.env['RTS_ENGINE_HOST'] ?? join(repository, `third_party/ra-arena/target/release/ra-arena-vera${windows}`);
const JUDGE = process.env['RTS_ENGINE_JUDGE'] ?? join(repository, `third_party/ra-arena/runtime/judge/RaArena${windows}`);
const GAME = process.env['RA2_DIR'];
const ready = GAME !== undefined && existsSync(HOST) && existsSync(JUDGE);

let repo: string;
let store: TowerStore;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'tower-rts-engine-'));
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['-c', 'user.name=Tower Test', '-c', 'user.email=tower-test@example.com', 'commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: repo });
  store = new TowerStore(repo);
  await store.init('session-1');
});

afterEach(() => rm(repo, { recursive: true, force: true }));

const rts = <T>(method: RtsMethod, input: unknown) =>
  callRts(method, input, { store, caller: 'tower', runningAgentIds: new Set(), notify: () => Promise.resolve() }) as Promise<T>;

const engine = (...args: string[]) =>
  execFileAsync(process.execPath, [tool('run-matches.mjs'), '--host', HOST, '--judge', JUDGE, ...args]);

it.runIf(ready)('turns a request into evidence from matches on the real engine', { timeout: 180_000 }, async () => {
  const { engineVersion } = JSON.parse((await engine('--describe')).stdout) as { engineVersion: string };
  const { library: methods, transitionSet } = library();
  const genome = createGenome({
    libraryHash: methods.libraryHash, transitionSetHash: transitionSet.transitionSetHash,
    methods: { win: ['standard-win'], open: ['fast-open'], fight: ['rush'] }, transitions: [],
  });
  await mkdir(store.abs(RTS_DIR), { recursive: true });
  await new RtsRegistry(store).update((state) => {
    state.libraries[methods.libraryHash] = methods;
    state.transitionSets[transitionSet.transitionSetHash] = transitionSet;
    state.genomes[genome.genomeHash] = { genome, lineage: [], repairs: [], proposedAt: '' };
  });
  const key = evaluationKey(genome, {
    engineVersion, engineMode: 'official', fidelity: 'L4', baseline: 'example-wait', botBuild: 'example-build',
    maps: ['XMP02T2.MAP'], opponents: ['native-easy'], seeds: [1],
  });
  await rts('rts.budget', { matches: plannedMatches(key), wallClockMs: 150_000 });
  await rts('rts.request', { key, budget: { matches: plannedMatches(key), wallClockMs: 150_000 }, reason: 'integration' });
  const { claimed } = await rts<{ claimed: { jobId: string; leaseId: string; jobFile: string; resultsDir: string }[] }>('rts.claim', {});
  const [job] = claimed;

  const bot = (id: string, ...args: string[]) => ({ id, command: process.execPath, args: [tool('example-bot.mjs'), ...args] });
  const bots = join(repo, 'bots.json');
  await writeFile(bots, JSON.stringify({
    baseline: bot('example-wait'),
    candidate: bot('example-build', '--build'),
    match: { side: 6, enemySide: 0, maxFrames: 1_200, waypoints: { 'XMP02T2.MAP': [0, 1] } },
  }));
  const { stdout } = await engine('--job', store.abs(job!.jobFile), '--bots', bots, '--game', GAME!);
  const { resultsFile } = JSON.parse(stdout) as { resultsFile: string };
  expect(dirname(store.abs(`.tower/rts/results/${resultsFile}`))).toBe(job!.resultsDir);
  await rts('rts.settle', { jobId: job!.jobId, leaseId: job!.leaseId, resultsFile });

  const { jobs, evidence } = await new RtsRegistry(store).load();
  expect(jobs[job!.jobId]!.status).toBe('settled');
  const { body } = Object.values(evidence)[0]!;
  expect(body.engine).toEqual({ version: engineVersion, mode: 'official' });
  expect(body.pairs).toHaveLength(2);
  expect(body.pairs!.flatMap((pair) => [pair.baseline, pair.candidate])).not.toContain('invalid');
  expect(Object.fromEntries(body.checks!.map((check) => [check.name, check.passed]))).toEqual({
    'replay-verify': true, 'arms-differ': true, binaries: true,
  });
  expect(body.replays).toHaveLength(4);
});
